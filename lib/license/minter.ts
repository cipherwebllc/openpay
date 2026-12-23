import 'server-only';

import { randomUUID } from 'node:crypto';
import {
  createWalletClient, encodeFunctionData, isAddressEqual, keccak256, parseAbi, parseEventLogs,
  parseTransaction, recoverTransactionAddress, zeroAddress, type Hex, type TransactionReceipt, type TransactionSerialized,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { kvGet, kvSetNxGet } from '@/lib/kv';
import { logger } from '@/lib/logger';
import { buildForwarderNonce } from '@/lib/relay/forwarderIntent';
import { getPurchaseIntent } from '@/lib/x402/purchaseIntent';
import { getHostedProduct } from '@/lib/x402/hostedStore';
import { sendReverifyAlert } from '@/lib/x402/reverify';
import { licenseNftEnabled } from './config';
import { licenseMinterPrivateKey } from './minterKey';
import { computeLicensePaymentKey } from './paymentKey';
import { confirmLicenseRegistration } from './registration';
import { repairLicenseIndexes } from './repair';
import { licenseRpc, licenseTransport } from './rpc';
import type { LicenseJob, LicenseMintJob } from './jobs';
import { LICENSE_ACTIVE_SUBMISSION, LICENSE_WORKER_LOCK, licenseDueMembers, quarantineLicenseJob, readLicenseJob, saveLicenseJob } from './workerStore';

export const LICENSE_ABI = parseAbi([
  'function registerLicense(uint256 id,uint64 maxSupply,bool transferable,string uri,bytes32 definitionHash)',
  'function mintFor(address to,uint256 id,bytes32 paymentKey)',
  'function licenseOf(uint256 id) view returns ((uint64 maxSupply,uint64 minted,bool transferable,bool exists,bytes32 definitionHash))',
  'function paymentKeyOf(bytes32 key) view returns ((uint256 id,address to))',
  'event LicenseRegistered(uint256 indexed id,uint64 maxSupply,bool transferable,bytes32 definitionHash)',
  'event LicenseMinted(uint256 indexed id,address indexed to,bytes32 indexed paymentKey)',
  'error ERC1155InvalidReceiver(address receiver)',
]);
const PAYMENT_ABI = parseAbi([
  'function authorizationState(address authorizer,bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer,bytes32 indexed nonce)',
  'event Settled(address indexed from,bytes32 indexed nonce,address indexed merchant,uint256 merchantValue,address feeReceiver,uint256 feeValue)',
]);
const MAX_GAS = 600_000n;
const MAX_TX_COST = 10n ** 17n; // 0.1 POL。見積り超過を切り詰めて送信せず、運営修復へ回す。
const MIN_RESERVE = 10n ** 17n;
const FINALITY_WAIT_DELAY = 60_000;
const SHORT_FINALITY_WAITS = 5;
const MAX_SCAN_ATTEMPTS = 10;
const ALERT_RETRY_DELAY = 3_600_000;
const ALERT_SEND_BUDGET = 5_000; // sendReverifyAlert の時間切れと同じ。
export const licenseBackoff = (attempts: number) => Math.min(3_600_000, 300_000 * 2 ** Math.min(10, Math.max(0, attempts - 1)));
class Deadline extends Error {}
// lane = needs_repair を保存する回に送信枠 (worker:active) を返すか。'release' は関所 (processJob の ownNonceSettled) の
// 戻り値だけを渡す。既定 ('keep') は枠を保持する (自分の送信の nonce の結果が確定したと言えない)。
class Repair extends Error {
  constructor(message: string, readonly lane: 'keep' | 'release' = 'keep') { super(message); }
}
// 関所が、決め手を読んだ後に finalized の head が変わったのを見つけた。修復待ちにせず、枠を保持して次の run で読み直す。
class HeadChanged extends Error {}
class LostLease extends Error {}

function callData(job: LicenseJob): Hex {
  const d = job.license;
  return job.kind === 'mint'
    ? encodeFunctionData({ abi: LICENSE_ABI, functionName: 'mintFor', args: [job.payer, BigInt(d.tokenId), job.paymentKey] })
    : encodeFunctionData({ abi: LICENSE_ABI, functionName: 'registerLicense', args: [BigInt(d.tokenId), BigInt(d.supply), d.transferable, 'https://open-pay.jp/api/license/metadata/' + job.productId, d.definitionHash] });
}

/** EOA を relay と分離する。誤設定による同一 nonce 空間への送信を拒否する。 */
function minterAccount() {
  const key = licenseMinterPrivateKey();
  if (!key) throw new Error('minter_key_unavailable');
  const relay = process.env.RELAYER_PRIVATE_KEY;
  if (relay && relay.toLowerCase() === key.toLowerCase()) throw new Repair('minter_must_differ_from_relayer');
  return privateKeyToAccount(key);
}

async function processJob(member: string, token: string, deadline: number): Promise<void> {
  const check = () => { if (Date.now() >= deadline) throw new Deadline(); };
  const step = async <T>(action: () => Promise<T>): Promise<T> => { check(); return action(); };
  const read = await step(() => readLicenseJob(member));
  // 破損 due が先頭を占め続ける波及を断つ。原本/恒久 index は残して運営修復を待つ。
  if (read === 'corrupt') await step(() => quarantineLicenseJob(member, token));
  if (typeof read === 'string') throw new Error('job_' + read);
  let { job, raw } = read;
  if (job.nextAttemptAt > Date.now() || (job.lease && job.lease.until > Date.now()) ||
    (['minted', 'registered', 'needs_repair'].includes(job.status) && !job.alertPending)) return;
  const save = async (next: LicenseJob, lane: 'take' | 'keep' | 'release' = 'keep') => {
    check();
    if (!await saveLicenseJob(member, raw, next, token, lane)) throw new LostLease();
    job = next; raw = JSON.stringify(next);
  };
  // ここに来る needs_repair は、前に知らせられなかったジョブ。先に due の後ろへ回してから知らせる: 知らせられないまま
  // 先頭に残すと、1 回に見る 20 件を占めて隣の発行と登録が進まなくなる (配送の途中で締め切りが来ても、回した時刻は残る)。
  // 印 (alertPending) は届くまで残し、その時刻以降の回でまた知らせる。配送の時間が残っていない回は、知らせないまま
  // 後ろへ回さないように、何も変えずに次回以降に任せる。
  if (job.status === 'needs_repair' && deadline - Date.now() < ALERT_SEND_BUDGET) return;
  await save({ ...job, lease: { token, until: Date.now() + 55_000 },
    ...(job.status === 'needs_repair' ? { nextAttemptAt: Date.now() + ALERT_RETRY_DELAY } : {}) });
  // needs_repair は運営の修復を待つ終端で、通知の webhook は任意。保存できた回を warn (Sentry の rule) に残し、
  // 発行が黙って止まる波及を断つ。lane = この回に送信枠を返したか ('keep' のまま枠を持つジョブは後続の送信を止める)。
  // 載せるのは member・種別・固定の理由だけ (RPC の本文・鍵・署名は載せない)。
  const warnRepair = (lane: 'keep' | 'release') => logger.warn('license.job_needs_repair', { member, kind: job.kind, lastError: job.lastError, lane });
  const reschedule = async (reason: string, repair = false, lane: 'keep' | 'release' = 'keep') => {
    // 確定待ちが実障害の attempt 10 修復・通知境界へ波及しないよう、両待機理由を永続 finalityWaitAttempts で別計数する。
    // 待機中は attempts を増減せず、実障害を挟んでも待機回数を保持し、最初の 5 回だけ 60 秒、その後は既存 backoff を使う。
    const finalityWait = !repair && (reason === 'receipt_not_finalized' || reason === 'submission_unconfirmed');
    const finalityWaitAttempts = (job.finalityWaitAttempts ?? 0) + (finalityWait ? 1 : 0);
    const attempts = job.attempts + (finalityWait ? 0 : 1);
    const delay = finalityWait
      ? finalityWaitAttempts <= SHORT_FINALITY_WAITS ? FINALITY_WAIT_DELAY : licenseBackoff(finalityWaitAttempts - SHORT_FINALITY_WAITS)
      : licenseBackoff(attempts);
    // 不明な送信は attempt 10 でも submitted のまま hash を追う。新しい nonce で再 mint しない。
    const status = job.submission && !repair ? 'submitted' : repair || attempts >= 10 ? 'needs_repair' : 'retryable';
    // submitted のまま attempt 10 に届いたジョブ (送信の結果を確かめられない・登録の確認が通らない) は needs_repair の warn の
    // 対象外で、通知が任意の webhook だけだと、枠を持ったまま発行と登録が黙って止まる。その回に 1 回だけ warn を残す。
    // 印 (stalledWarnedAt) は同じ CAS で保存し、毎回は出さない。載せるのは member・種別・固定の理由・回数だけ。
    const stalled = status === 'submitted' && attempts >= 10 && job.stalledWarnedAt === undefined;
    await save({ ...job, status, attempts, ...(finalityWait ? { finalityWaitAttempts } : {}), lastError: reason, nextAttemptAt: Date.now() + delay,
      ...(attempts >= 10 || repair ? { alertPending: job.alertedAt === undefined } : {}), ...(stalled ? { stalledWarnedAt: Date.now() } : {}) }, lane);
    if (status === 'needs_repair') warnRepair(lane);
    if (stalled) logger.warn('license.job_submission_stalled', { member, kind: job.kind, lastError: job.lastError, attempts });
  };
  const alert = async () => {
    if (!job.alertPending) return;
    const url = process.env.ALERT_WEBHOOK_URL;
    // 通知の停止は記録済み義務と隣のジョブへ波及させない。失敗は次回の due に残す。
    if (!url || !await step(() => sendReverifyAlert(url, 'OpenPay license needs repair: ' + member + ' (' + job.lastError + ')'))) return;
    await save({ ...job, alertPending: false, alertedAt: Date.now() });
  };
  const rescheduleScan = async (reason: string, repair = false, nextBlock?: string) => {
    // funding 等の過去の失敗で復旧走査の予算まで尽きる波及を断つ。未発見は pending のまま待つ。
    const scanAttempts = (job.scanAttempts ?? 0) + 1;
    const needsRepair = repair || scanAttempts >= MAX_SCAN_ATTEMPTS;
    await save({ ...job, scanAttempts, status: needsRepair ? 'needs_repair' : job.submission ? 'submitted' : 'pending',
      lastError: reason, nextAttemptAt: Date.now() + licenseBackoff(scanAttempts),
      ...(nextBlock !== undefined ? { scanFromBlock: nextBlock } : {}),
      ...(needsRepair ? { alertPending: job.alertedAt === undefined } : {}) });
    if (needsRepair) warnRepair('keep');
  };
  let scanning = false;
  try {
    if (job.status === 'needs_repair') { await alert(); return; }
    const rpc = licenseRpc(job.license.tokenChainId, deadline);
    const head = await step(() => rpc.getBlock({ blockTag: 'finalized' }));
    const canonicalReceipt = async (hash: Hex): Promise<TransactionReceipt | null> => {
      const receipt = await step(() => rpc.getTransactionReceipt({ hash }));
      if (receipt.blockNumber > head.number) return null;
      const block = await step(() => rpc.getBlock({ blockNumber: receipt.blockNumber }));
      if (receipt.transactionHash !== hash || block.hash !== receipt.blockHash) throw new Repair('receipt_reorg_or_mismatch');
      return receipt;
    };
    // 最初に読んだ finalized の head と同じ番号の block の hash が、今も同じか。
    const headUnchanged = async () => (await step(() => rpc.getBlock({ blockNumber: head.number }))).hash === head.hash;
    const stableHead = async () => {
      if (!await headUnchanged()) throw new Repair('finality_changed');
    };
    // 送信枠 (worker:active) を、義務が未解決のまま返してよいかを決める唯一の関所。枠の役目は「結果が未確定の署名済み tx の
    // nonce を、ほかのジョブが使い回さないように隔離する」ことなので、返してよいのは、このジョブ自身の送信 (submission) の
    // nonce の結果が finalized で確定したと言えるときだけ。license の検証 (発行できたか・登録を確かめられたか) の成否とは別。
    // 呼ぶのは決め手を読んだ直後だけ: (a) 自分の送信の hash で complete に入り、canonicalReceipt が receipt を返した後
    // (成功でも revert でも nonce は使用済み)、(b) finalized の nonce が署名の nonce を越えたのを読んだ後 (この署名はもう
    // 取り込まれない)。scan の道 (自分の送信の receipt を直接読めず、ログから hash を見つけた回) では、見つけた hash が自分の
    // 送信と言えないので返さない (rescheduleScan と同じく保持・次の run で自分の hash を直接読めれば返す)。
    // 決め手を読んだ後に head の hash が変わっていないことを確かめる。決め手の読み取りが別のノード・別の fork に当たった
    // 「検出できる不整合」を断つためで、確かめた後に起きる本物の finalized の巻き戻しまでは防げない。変わっていたら
    // HeadChanged (needs_repair にせず、枠を保持したまま次の run で読み直す)。
    // 義務が済んだ成功 (minted / registered) の回の 'release' はここを通らない (この関所より前からの挙動)。
    const ownNonceSettled = async (): Promise<'keep' | 'release'> => {
      if (scanning) return 'keep';
      if (!await headUnchanged()) throw new HeadChanged();
      return 'release';
    };

    if (job.kind === 'mint') {
      const mint = job;
      const intent = await step(() => getPurchaseIntent(mint.intentSalt));
      // 壊れた outbox/intent の組合せを、別決済の mint 証拠として利用しない。
      if (!intent || typeof intent === 'string' || intent.state !== 'settled' || intent.txHash !== mint.txHash ||
        intent.resourceId !== mint.productId || intent.metadata.license?.definitionHash !== mint.license.definitionHash ||
        !isAddressEqual(intent.claim.payer, mint.payer) || Object.keys(intent.claim).length !== Object.keys(mint.payment).length ||
        Object.entries(intent.claim).some(([key, value]) => mint.payment[key as keyof typeof mint.payment] !== value) ||
        computeLicensePaymentKey({ paymentChainId: BigInt(intent.chainId), paymentToken: intent.token, payer: intent.claim.payer, authorizationNonce: intent.claim.nonce }) !== mint.paymentKey) throw new Repair('payment_identity_mismatch');
      const c = intent.claim;
      if (buildForwarderNonce({ from: c.payer, merchant: c.merchant, merchantValue: BigInt(c.merchantValue), feeReceiver: c.feeReceiver, feeValue: BigInt(c.feeValue), validAfter: BigInt(c.validAfter), validBefore: BigInt(c.validBefore), intentSalt: mint.intentSalt }, c.chainId, c.forwarder) !== c.nonce) throw new Repair('payment_nonce_mismatch');
      const receipt = await canonicalReceipt(mint.txHash);
      if (!receipt) {
        await save({ ...job, status: job.submission ? 'submitted' : 'awaiting_finality', nextAttemptAt: Date.now() + 300_000 }); return;
      }
      const used = parseEventLogs({ abi: PAYMENT_ABI, eventName: 'AuthorizationUsed', logs: receipt.logs.filter((l) => isAddressEqual(l.address, c.token)), strict: true });
      const settled = parseEventLogs({ abi: PAYMENT_ABI, eventName: 'Settled', logs: receipt.logs.filter((l) => isAddressEqual(l.address, c.forwarder)), strict: true });
      if (receipt.status !== 'success' || !used.some(({ args }) => isAddressEqual(args.authorizer, c.payer) && args.nonce === c.nonce) ||
        !settled.some(({ args }) => isAddressEqual(args.from, c.payer) && args.nonce === c.nonce && isAddressEqual(args.merchant, c.merchant) && args.merchantValue === BigInt(c.merchantValue) && isAddressEqual(args.feeReceiver, c.feeReceiver) && args.feeValue === BigInt(c.feeValue)) ||
        !await step(() => rpc.readContract({ address: c.token, abi: PAYMENT_ABI, functionName: 'authorizationState', args: [c.payer, c.nonce], blockNumber: head.number }))) throw new Repair('payment_tuple_mismatch');
      if (mint.paymentBlock && (mint.paymentBlock.blockHash !== receipt.blockHash || mint.paymentBlock.blockNumber !== receipt.blockNumber.toString())) throw new Repair('payment_reorg');
      await stableHead();
      await save({ ...mint, status: mint.submission ? 'submitted' : 'pending', paymentBlock: { blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash } });
    }

    const d = job.license;
    const registered = await step(() => rpc.readContract({ address: d.contract, abi: LICENSE_ABI, functionName: 'licenseOf', args: [BigInt(d.tokenId)], blockNumber: head.number }));
    if (registered.exists && (registered.definitionHash !== d.definitionHash || registered.maxSupply !== BigInt(d.supply) || registered.transferable !== d.transferable)) throw new Repair('definition_mismatch');
    if (job.kind === 'mint' && !registered.exists) throw new Error('registration_pending');

    const complete = async (hash: Hex) => {
      const receipt = await canonicalReceipt(hash);
      if (!receipt) { await reschedule('receipt_not_finalized'); return; }
      // ここから receipt は finalized・canonical。自分の送信の hash で入った回 (scan でない道) なら、成功でも revert でも、
      // その nonce は使用済み (枠を返すかは関所が決める)。scan で見つけた hash の不一致は下の catch が rescheduleScan へ回す。
      if (receipt.status !== 'success') throw new Repair('transaction_reverted', await ownNonceSettled());
      if (job.kind === 'register') {
        const confirmed = await step(() => confirmLicenseRegistration(job.productId, hash, rpc));
        if (confirmed === 'conflict') throw new Repair('registration_receipt_mismatch', await ownNonceSettled());
        // 確認の保留 (CAS の衝突・RPC・storage) は license の検証の話で、nonce は上の receipt で確定している。確認のやり直しは
        // 続けたまま枠だけ先に返す (返さないと、出品者の編集が続く間、ほかの全部の発行と登録が止まる)。job は submitted のまま
        // submission を持つので、この先も新しい署名の道 (下の送信) には入らない。後の run で RPC が食い違い、receipt も
        // 登録も読めず finalized の nonce も進んでいないと答えた回は、下の `job.submission` の分岐が、保存済みの同じ
        // 署名済み tx を出し直す (枠が空なら 'take' で取り直す・ほかのジョブが枠を持っていれば CAS が負けて何もしない)。
        // 出し直すのは同じ bytes・同じ nonce なので、新しい署名にも、枠を返した後にほかのジョブが取った nonce との衝突にもならない。
        if (confirmed !== 'registered') { await reschedule('registration_' + confirmed, false, await ownNonceSettled()); return; }
        await save({ ...job, status: 'registered', alertPending: false, mintTxHash: hash, mintBlock: { blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash } }, 'release');
      } else {
        const mint = job;
        const matches = parseEventLogs({ abi: LICENSE_ABI, eventName: 'LicenseMinted', logs: receipt.logs.filter((l) => isAddressEqual(l.address, d.contract)), strict: true })
          .some(({ args }) => args.id === BigInt(d.tokenId) && isAddressEqual(args.to, mint.payer) && args.paymentKey === mint.paymentKey);
        const record = await step(() => rpc.readContract({ address: d.contract, abi: LICENSE_ABI, functionName: 'paymentKeyOf', args: [mint.paymentKey], blockNumber: head.number }));
        if (!matches || record.id !== BigInt(d.tokenId) || !isAddressEqual(record.to, mint.payer)) throw new Repair('mint_receipt_mismatch', await ownNonceSettled());
        await stableHead();
        await save({ ...mint, status: 'minted', alertPending: false, mintTxHash: hash, mintBlock: { blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash } }, 'release');
      }
    };

    // 消費済み key は job の保存時点にかかわらず再 mint しない。replacement の event も探索する。
    let consumed = false;
    if (job.kind === 'mint') {
      const mint = job;
      const record = await step(() => rpc.readContract({ address: d.contract, abi: LICENSE_ABI, functionName: 'paymentKeyOf', args: [mint.paymentKey], blockNumber: head.number }));
      consumed = !isAddressEqual(record.to, zeroAddress);
      if (consumed && (record.id !== BigInt(d.tokenId) || !isAddressEqual(record.to, mint.payer))) throw new Repair('consumed_key_mismatch');
    }
    if (job.submission) {
      const s = job.submission;
      const tx = parseTransaction(s.serializedTransaction);
      if (tx.chainId !== d.tokenChainId || tx.nonce !== s.nonce || !tx.to || !isAddressEqual(tx.to, d.contract) || tx.data !== callData(job) || (tx.value ?? 0n) !== 0n ||
        !isAddressEqual(await step(() => recoverTransactionAddress({ serializedTransaction: s.serializedTransaction as TransactionSerialized })), s.signer)) throw new Repair('signed_transaction_mismatch');
      let receipt: TransactionReceipt | null = null;
      try { receipt = await step(() => rpc.getTransactionReceipt({ hash: s.hash })); } catch (error) {
        // RPC 障害/未採掘 hash が、新 nonce の発行へ波及しない。下で同じ署名だけ再送する。
        if (error instanceof Deadline) throw error;
      }
      // complete の再試行で attempt 10 に届いた回の通知 (alertPending) を、この return で飛ばさない。
      if (receipt) { await complete(s.hash); await alert(); return; }
    }
    if (consumed || (job.kind === 'register' && registered.exists)) {
      scanning = true;
      let fromBlock: bigint;
      const cursor = job.scanFromBlock ?? job.submission?.fromBlock;
      if (job.kind === 'mint') {
        // 復元で submission が消えても mint は確認済み payment より前には存在しない。
        // 古い genesis 起点の cursor も支払いブロックで下限を付け、数か月の再走査へ波及させない。
        const paymentBlock = BigInt(job.paymentBlock!.blockNumber); // 上で canonical receipt を検証・保存済み。
        fromBlock = cursor !== undefined && BigInt(cursor) > paymentBlock ? BigInt(cursor) : paymentBlock;
      } else if (job.submission) {
        fromBlock = BigInt(job.scanFromBlock ?? job.submission.fromBlock);
      } else {
        let search = job.scanSearch;
        if (!search) {
          const product = await step(() => getHostedProduct(job.productId));
          if (product === 'storage') throw new Error('product_storage_unavailable');
          // 欠損/不一致の商品を block 0 と解釈し、無関係な全履歴の探索へ波及させない。
          if (!product || product.createdAt < 0 || product.license?.definitionHash !== d.definitionHash) throw new Repair('registration_product_missing_or_mismatch');
          search = { createdAt: product.createdAt, low: '0', high: head.number.toString(), anchor: { blockNumber: head.number.toString(), blockHash: head.hash } };
          await save({ ...job, scanSearch: search });
        } else {
          // 複数 run にまたがる範囲を別の finalized 履歴へ持ち越し、イベントを飛ばす波及を断つ。
          const savedAnchor = search.anchor;
          const anchor = await step(() => rpc.getBlock({ blockNumber: BigInt(savedAnchor.blockNumber) }));
          if (anchor.hash !== savedAnchor.blockHash) throw new Repair('scan_anchor_changed');
        }
        // archive state は不要。作成時刻を秒に切り下げ、その時刻以上の最初のブロックを探す。
        // 同秒/ブロック境界の登録を飛ばさないよう、その一つ前 (最低 0) を安全な下限にする。
        const createdAt = BigInt(Math.floor(search.createdAt / 1000));
        let low = BigInt(search.low); let high = BigInt(search.high);
        while (low < high) {
          const mid = (low + high) / 2n;
          const block = await step(() => rpc.getBlock({ blockNumber: mid }));
          if (block.timestamp >= createdAt) high = mid;
          else low = mid + 1n;
          // deadline が探索のやり直しループへ波及しないよう、各 probe の進捗を同じ lease/CAS で保存する。
          search = { ...search, low: low.toString(), high: high.toString() };
          await save({ ...job, scanSearch: search });
        }
        const creationBlock = low > 0n ? low - 1n : 0n;
        fromBlock = cursor !== undefined && BigInt(cursor) > creationBlock ? BigInt(cursor) : creationBlock;
        await stableHead();
        await save({ ...job, scanFromBlock: fromBlock.toString() });
      }
      const toBlock = fromBlock + 1999n < head.number ? fromBlock + 1999n : head.number;
      if (fromBlock > head.number) { await rescheduleScan('event_not_found', true); await alert(); return; }
      const logs = job.kind === 'mint'
        ? await step(() => rpc.getLogs({ address: d.contract, event: LICENSE_ABI[5], args: { paymentKey: (job as LicenseMintJob).paymentKey }, fromBlock, toBlock }))
        : await step(() => rpc.getLogs({ address: d.contract, event: LICENSE_ABI[4], args: { id: BigInt(d.tokenId) }, fromBlock, toBlock }));
      const hash = logs.find((l) => l.transactionHash)?.transactionHash;
      if (hash) { await complete(hash); await alert(); return; }
      // 空振りの cursor 更新だけで永久に due を占有する波及を断つ。消費済みでも 10 回で修復・通知する。
      await rescheduleScan('event_not_found', false, (toBlock + 1n).toString());
      await alert(); return;
    }
    if (job.submission) {
      const s = job.submission;
      const finalizedNonce = await step(() => rpc.getTransactionCount({ address: s.signer, blockNumber: head.number }));
      // finalized の nonce が署名の nonce を越えた = この署名はもう取り込まれない (置き換え済み・license は finalized に無い)。
      if (finalizedNonce > s.nonce) throw new Repair('nonce_replaced_without_license', await ownNonceSettled());
      await save({ ...job, status: 'submitted' }, 'take');
      await step(() => rpc.sendRawTransaction({ serializedTransaction: s.serializedTransaction }));
      await reschedule('submission_unconfirmed'); return;
    }
    const active = await step(() => kvGet(LICENSE_ACTIVE_SUBMISSION));
    if (!active.ok) throw new LostLease();
    // 未解決の署名は pending nonce に現れない場合がある。別ジョブへの nonce 再利用を隔離する。
    if (active.value !== null && active.value !== member) return;
    const account = minterAccount();
    const wallet = createWalletClient({ account, chain: rpc.chain, transport: licenseTransport(d.tokenChainId, deadline) });
    const data = callData(job);
    if (job.kind === 'mint') {
      const mint = job;
      await step(() => rpc.simulateContract({ account, address: d.contract, abi: LICENSE_ABI, functionName: 'mintFor', args: [mint.payer, BigInt(d.tokenId), mint.paymentKey] }));
    } else {
      await step(() => rpc.simulateContract({ account, address: d.contract, abi: LICENSE_ABI, functionName: 'registerLicense', args: [BigInt(d.tokenId), BigInt(d.supply), d.transferable, 'https://open-pay.jp/api/license/metadata/' + job.productId, d.definitionHash] }));
    }
    const nonce = await step(() => rpc.getTransactionCount({ address: account.address, blockTag: 'pending' }));
    const prepared = await step(() => wallet.prepareTransactionRequest({ account, chain: rpc.chain, to: d.contract, data, value: 0n, nonce }));
    const gas = prepared.gas;
    const fee = prepared.maxFeePerGas ?? prepared.gasPrice;
    if (gas === undefined || fee === undefined || gas > MAX_GAS || gas * fee > MAX_TX_COST) throw new Error('gas_budget_exceeded');
    if (await step(() => rpc.getBalance({ address: account.address })) < gas * fee + MIN_RESERVE) throw new Error('minter_funding_low');
    const serializedTransaction = await step(() => wallet.signTransaction(prepared));
    const hash = keccak256(serializedTransaction);
    // broadcast より先に nonce/署名/hash と恒久送信枠を同一 CAS で記録。応答消失でも再利用しない。
    await save({ ...job, status: 'submitted', submission: { serializedTransaction, hash, nonce, signer: account.address, fromBlock: head.number.toString() }, nextAttemptAt: Date.now() + FINALITY_WAIT_DELAY }, 'take');
    await step(() => rpc.sendRawTransaction({ serializedTransaction }));
  } catch (error) {
    // 期限切れ/lease 喪失で stale worker が追記や送信を続ける波及を断つ。
    if (error instanceof Deadline || error instanceof LostLease || Date.now() >= deadline) return;
    // RPC の本文/鍵/署名を永続エラーや通知へ漏らさず、失敗したジョブだけ再試行する。
    const repair = error instanceof Repair;
    // HeadChanged は関所が見つけた検出できる不整合で、修復待ちにしない (固定の理由で再試行・枠は保持)。
    const reason = repair ? error.message : error instanceof HeadChanged ? 'finalized_head_changed' : 'rpc_or_funding_failure';
    if (scanning) await rescheduleScan(reason, repair);
    // 関所を通った Repair だけ、needs_repair の保存と同じ CAS で送信枠を返す (Lua は枠の持ち主が自分のときだけ消す)。
    // 返さないと、修復待ちの 1 件が枠を持ったまま、後続の全部の mint と登録を止める。ほかは従来どおり保持する。
    else await reschedule(reason, repair, repair ? error.lane : 'keep');
  }
  await alert();
}

export type LicenseWorkerResult = { ok: true; skipped?: 'disabled' | 'locked'; processed: number; failed: number } | { ok: false; error: 'storage_unavailable' };

// KV コマンド予算 (Upstash・2026-09-26 / 09-29): index 修復は 3 本の Lua で 1 回約 27 コマンドを使う。
// 修復は取りこぼしを拾う安全網で、通常の購入・登録は due index へ直接入る (stock.ts / product.ts)。各 UTC 時の最初の
// run だけ行う。cron は 15 分ごと (vercel.json) なので窓も 15 分: 開始が数分遅れても修復を落とさず、:15 の run とは重ならない。
// 修復を毎時より減らさない: repair.ts は恒久 index を 1 回 50 件ずつ巡るので、間隔を空けると index が大きいとき
// 取りこぼしの発見が規約の 7 日 (licenseTermsTemplate) を超えうる (2026-09-29 コードレビュー)。
// 購入時は after() で即時に発行を試みる (app/api/paid/hosted/[id]/route.ts)。支払いの確定待ち・lock の競合・
// 他の送信中なら次の cron (最大 15 分) に回る。権利 (lib/license/rights.ts) は発行を待たない。
const REPAIR_WINDOW_MINUTES = 15;
export function isLicenseRepairRun(nowMs: number): boolean {
  return new Date(nowMs).getUTCMinutes() < REPAIR_WINDOW_MINUTES;
}

/** cron と after() が同じロックを使う。receipt 待ちはせず、due を次 run へ引き継ぐ。 */
export async function runLicenseWorker(options: { member?: string; deadline?: number } = {}): Promise<LicenseWorkerResult> {
  if (!licenseNftEnabled()) return { ok: true, skipped: 'disabled', processed: 0, failed: 0 };
  const started = Date.now();
  const deadline = Math.min(options.deadline ?? started + 40_000, started + 40_000);
  const token = randomUUID();
  const lock = await kvSetNxGet(LICENSE_WORKER_LOCK, token, 55);
  if (!lock.ok) return { ok: false, error: 'storage_unavailable' };
  if (lock.value !== null) return { ok: true, skipped: 'locked', processed: 0, failed: 0 };
  let processed = 0; let failed = 0;
  try {
    if (Date.now() >= deadline) return { ok: true, processed, failed };
    if (!options.member && isLicenseRepairRun(started) && !await repairLicenseIndexes()) return { ok: false, error: 'storage_unavailable' };
    if (Date.now() >= deadline) return { ok: true, processed, failed };
    let members: string[];
    if (options.member) members = [options.member];
    else {
      const active = await kvGet(LICENSE_ACTIVE_SUBMISSION);
      if (!active.ok) return { ok: false, error: 'storage_unavailable' };
      if (Date.now() >= deadline) return { ok: true, processed, failed };
      const due = await licenseDueMembers(Date.now());
      if (due === 'storage') return { ok: false, error: 'storage_unavailable' };
      // 古い due 20 件が送信枠待ちでも、その後ろの未解決 hash を先に回復して starvation を防ぐ。
      members = [...new Set([...(active.value ? [active.value] : []), ...due])].slice(0, 20);
    }
    for (const member of members) {
      if (Date.now() >= deadline) break;
      try { await processJob(member, token, deadline); processed++; } catch {
        // 破損/KV 障害が隣の義務の処理を止めない。原本と恒久 index を修復用に保持する。
        failed++; logger.warn('license.worker_job_failed', { member });
      }
    }
    return { ok: true, processed, failed };
  } finally {
    // 自動失効のみ。遅延した run が次の所有者の lock を消す波及を作らない。
  }
}
