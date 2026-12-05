import 'server-only';

import {
  createPublicClient,
  getAddress,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from 'viem';
import { base } from 'viem/chains';
import { transportForChain } from '@/lib/chains';
import { kvGet } from '@/lib/kv';
import {
  findFinalizedAuthorizationCancel,
  type AuthorizationCancelClient,
  type AuthorizationCancelEvidence,
} from '@/lib/x402/authorizationCancel';
import { authorizationExpiredUnused } from '@/lib/x402/authorizationExpiry';
import {
  legacyBillingPaymentKey,
  paymentClaimKey,
} from '@/lib/paymentClaim';

export const STORE_USDC_CHAIN_ID = 8453;
export const STORE_USDC_ADDRESS = getAddress(
  '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
);
export const STORE_USDC_FINALITY_CONFIRMATIONS = 15n;

const USDC_EVENTS_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);
const AUTHORIZATION_STATE_ABI = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);

export type StoreUsdcOnchainIntent = {
  intentSalt: Hex;
  chainId: number;
  payer: Address;
  merchant: Address;
  nonce: Hex;
  usdcQuoteAtomic: string;
  anchorBlock: string;
};

export type StoreUsdcPublicClient = {
  getTransactionReceipt: (args: { hash: Hex }) => Promise<{
    status: 'success' | 'reverted';
    blockNumber: bigint;
    /** receipt が属するブロックの hash。confirmed の前に同じ番号の正規ブロックと照合する (B6)。 */
    blockHash: Hex;
    /** receipt 自身の tx hash (viem は必ず返す)。終端の証明は、頼んだ hash の receipt であることを確かめる。 */
    transactionHash?: Hex;
    logs: readonly {
      address: Address;
      data: Hex;
      topics: readonly Hex[];
      transactionHash?: Hex | null;
    }[];
  }>;
  getBlock: (args: { blockTag: 'safe' | 'finalized' } | { blockNumber: bigint }) => Promise<{
    number: bigint | null;
    hash?: Hex | null;
    timestamp?: bigint;
  }>;
  getBlockNumber: () => Promise<bigint>;
  readContract: (args: {
    address: Address;
    abi: typeof AUTHORIZATION_STATE_ABI;
    functionName: 'authorizationState';
    args: readonly [Address, Hex];
    /** 期限切れ未使用の証明 (authorizationExpiredUnused) は finalized の hash に固定して読む (EIP-1898)。 */
    blockHash?: Hex;
    requireCanonical?: true;
  }) => Promise<boolean>;
  getLogs: (args: {
    address: Address;
    event: (typeof USDC_EVENTS_ABI)[1];
    args: { authorizer: Address; nonce: Hex };
    fromBlock: bigint;
    toBlock: bigint;
  }) => Promise<readonly { transactionHash: Hex | null }[]>;
};

// budget = deadline 付き (cron) の呼び出しだけ retry なし・timeoutMs と絶対期限 deadlineAt で呼ぶ (第 7 回レビュー B4
// follow-up)。transport は RPC ごとに deadlineAt までの残り時間から signal を作る (本文受信まで効く)。
export type StoreUsdcRpcBudget = { timeoutMs: number; deadlineAt: number };
function baseClient(budget?: StoreUsdcRpcBudget): StoreUsdcPublicClient {
  return createPublicClient({
    chain: base,
    transport: budget === undefined
      ? transportForChain(base.id)
      : transportForChain(base.id, { timeout: budget.timeoutMs, retryCount: 0, deadline: budget.deadlineAt }),
  }) as unknown as StoreUsdcPublicClient;
}

/** deadline 付き reconcile の全 RPC が使う、retry なし・予算 (timeout と絶対期限) を絞った Base client。各 RPC の直前に作る。 */
export function storeUsdcBoundedClient(budget: StoreUsdcRpcBudget): StoreUsdcPublicClient {
  return baseClient(budget);
}

export function storeUsdcAuthorizationExpiredUnused(input: {
  payer: Address;
  nonce: Hex;
  validBefore: bigint;
  txHash?: Hex;
  client?: StoreUsdcPublicClient;
}): Promise<boolean> {
  return authorizationExpiredUnused({
    ...input,
    token: STORE_USDC_ADDRESS,
    client: input.client ?? baseClient(),
  });
}

/**
 * [fromBlock, toBlock] の、Base USDC の取り消し (cancelAuthorization) の探索の結果。
 *   evidence   = finalized・canonical な AuthorizationCanceled(payer, nonce) の在りか (決済状態の真実は on-chain の event だけ)
 *   unfinalized = 取り消しの log はあるが、まだ finalized でない (いまは証明しない。待てば証明できうる)
 * どちらでもない (evidence: null・unfinalized: false) は「取り消されていない」ではなく「このページでは証明できない」
 * (log が無い・読めない・同じ tx に AuthorizationUsed がある・保存済みの支払い tx が成功している)。
 */
export type StoreUsdcAuthorizationCancelSearch = {
  evidence: AuthorizationCancelEvidence | null;
  unfinalized: boolean;
};

// Base の USDC (FiatTokenV2_2・実装 0x2Ce6311ddAE708829bc0784C967b7d77D19FD779 の検証済み source を 2026-12-05 に確認) は、
// cancelAuthorization も transferWithAuthorization も「nonce が未使用」を確かめてから同じ印 (authorizationState) を立てる。
// だから同じ nonce で取り消しと使用は両立せず、finalized・canonical な取り消しがあれば、その署名の支払いは二度と通らない。
// proxy なので実装は替わりうる: 替わっても event の形が同じなら探索はそのまま動き、形が変われば log が見つからず
// 「証明できない」(= 今までどおり pending のまま) に倒れる。
// USDC は forwarder を通さず token へ直接 transferWithAuthorization するので、forwarder の Settled の検査は無い (省く)。
export async function findStoreUsdcAuthorizationCancel(input: {
  payer: Address;
  nonce: Hex;
  fromBlock: bigint;
  toBlock: bigint;
  txHash?: Hex;
  client?: StoreUsdcPublicClient;
}): Promise<StoreUsdcAuthorizationCancelSearch> {
  let unfinalized = false;
  const evidence = await findFinalizedAuthorizationCancel({
    // 実物は viem の public client。型だけが違う (StoreUsdcPublicClient の getLogs は AuthorizationUsed 用に絞ってある)。
    client: (input.client ?? baseClient()) as unknown as AuthorizationCancelClient,
    token: STORE_USDC_ADDRESS,
    payer: input.payer,
    nonce: input.nonce,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    ...(input.txHash ? { txHash: input.txHash } : {}),
    onUnfinalizedLog: () => { unfinalized = true; },
  });
  return evidence ? { evidence, unfinalized: false } : { evidence: null, unfinalized };
}

/** finalized・canonical な「nonce は使われたが、お店への見積もりどおりの送金が無い」取引の在りか。 */
export type StoreUsdcAuthorizationUseEvidence = { blockNumber: string; blockHash: Hex; transactionHash: Hex };

/**
 * evidence があれば、その署名の nonce は別の用途で使い切られていて、この購入が支払われることは二度と無い。
 * evidence が無いときの retry: true = いまは証明できないが、待てば証明できうる (finalized 前・読み取りの障害)。
 * false = この取引は証拠にならない (nonce の使用の log が無い・送金がある・revert・旧フォーク・保存済みの支払い tx が成功)。
 */
export type StoreUsdcAuthorizationUsedElsewhere = {
  evidence: StoreUsdcAuthorizationUseEvidence | null;
  retry: boolean;
};

// transferWithAuthorization は「nonce が未使用」を確かめてから印を立てるので、同じ (payer, nonce) の AuthorizationUsed は
// 正規のチェーンに 1 つしか載らない。その 1 つが finalized で、お店への見積もりどおりの Transfer を伴わないなら、この購入の
// 支払いは存在しえない (例: 購入者が同じ nonce で自分宛ての別の署名を作って自分で送った)。取り消しの証明
// (findFinalizedAuthorizationCancel) と同じ基準で確かめる: 頼んだ hash の成功した receipt・finalized 以下・同じ番号の
// 正規ブロックと hash が一致・finalized の hash の再確認・保存済みの支払い tx が成功していない。safe や確認数では終端にしない。
// 限界: 別々のノードの応答が混ざり、古い高さの「正規ブロック」として旧フォークの hash が返る場合は見分けられない
// (取り消しの証明・JPYC の receipt の確定の確認と同じ形の照合。同じ高さの矛盾だけは finalized の hash と直接比べて断つ)。
export async function proveStoreUsdcAuthorizationUsedElsewhere(input: {
  intent: StoreUsdcOnchainIntent;
  txHash: Hex;
  /** 保存済みの支払い tx (settle の応答で記録した hash)。成功していれば矛盾なので証拠にしない。 */
  storedTxHash?: Hex;
  client?: StoreUsdcPublicClient;
}): Promise<StoreUsdcAuthorizationUsedElsewhere> {
  const no = { evidence: null, retry: false } as const;
  const later = { evidence: null, retry: true } as const;
  if (input.intent.chainId !== STORE_USDC_CHAIN_ID) return no;
  const txHash = input.txHash.toLowerCase();
  const storedTxHash = input.storedTxHash?.toLowerCase();
  // 保存済みの支払い tx そのものを、その支払いが無い証拠にはしない (呼出側の走査は保存済みの hash を候補にしない)。
  if (storedTxHash === txHash) return no;
  try {
    const client = input.client ?? baseClient();
    const receipt = await client.getTransactionReceipt({ hash: input.txHash });
    // 頼んだ hash の receipt を読めていない (別の tx の receipt・hash が無い) のは読み取りの障害 → 次の回に確かめる。
    if (receipt.transactionHash?.toLowerCase() !== txHash) return later;
    if (receipt.status !== 'success') return no;
    const events = exactUsdcEvents({
      logs: receipt.logs,
      payer: input.intent.payer,
      merchant: input.intent.merchant,
      nonce: input.intent.nonce,
      value: BigInt(input.intent.usdcQuoteAtomic),
    });
    // nonce の使用の log が無い取引は証拠にならない。見積もりどおりの送金がある取引は支払い (終端にしない)。
    if (!events.authorization || events.transfer) return no;
    // 「見積もりどおりの送金が無い」を、log が欠けた receipt から決めつけない: FiatToken の署名つき送金は、nonce の使用の
    // log と一緒に payer からの Transfer を必ず出す。payer からの Transfer が 1 つも読めない receipt は、log が欠けている
    // (読み取りの障害) とみなして次の回に確かめる。
    if (!events.payerTransfer) return later;
    const finalized = await client.getBlock({ blockTag: 'finalized' });
    // hash の無い finalized は使わない (下の照合が「無い同士の一致」で通ってしまう)。
    if (typeof finalized.number !== 'bigint' || typeof finalized.hash !== 'string') return later;
    // 確定前 (finalized より後) の使用は判定しない (reorg で消えうる)。
    if (receipt.blockNumber > finalized.number) return later;
    if (receipt.blockNumber === finalized.number) {
      // 同じ高さなら、receipt のブロックは finalized のブロックそのもの (番号で読み直さない)。hash が違う応答の組は、
      // 旧フォークの receipt か混ざった応答で、ここでは見分けない → 証拠にせず次の回に確かめる (次の回は finalized が
      // 先へ進み、下の「古い高さ」の照合になる)。
      if (receipt.blockHash !== finalized.hash) return later;
    } else {
      const canonical = await client.getBlock({ blockNumber: receipt.blockNumber });
      if (typeof canonical.hash !== 'string') return later;
      // 旧フォークの receipt (同じ番号の正規ブロックと hash が違う) は証拠にならない。
      if (canonical.hash !== receipt.blockHash) return no;
      const stillFinal = await client.getBlock({ blockNumber: finalized.number });
      if (stillFinal.hash !== finalized.hash) return later;
    }
    // 保存済みの支払い tx が成功していれば (同じ nonce の使用は 1 つだけ) 矛盾なので証拠にしない。
    // 取り消しの証明と同じく、確かに無い receipt と、同じ hash の revert だけを両立するとみなす。
    if (input.storedTxHash) {
      try {
        const stored = await client.getTransactionReceipt({ hash: input.storedTxHash });
        // 別の tx の receipt (hash が違う) は、保存済みの支払い tx を読めていない → 次の回に確かめる。
        if (stored.transactionHash?.toLowerCase() !== storedTxHash) return later;
        if (stored.status !== 'reverted') return no;
      } catch (error) {
        if (!(error instanceof TransactionReceiptNotFoundError)) return later;
      }
    }
    return {
      evidence: { blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash, transactionHash: input.txHash },
      retry: false,
    };
  } catch {
    // RPC の読み取り障害を「使い切られた」と解釈して終端・rail の解放へ波及させない (証明しない = 保持のまま)。
    return later;
  }
}

/**
 * そのブロックの時刻が time (unix 秒) 以上か。読めない・時刻が無いときは false (= まだ、と扱う)。
 * 取り消しの探索の前に使う: 支払い (transferWithAuthorization) は block の時刻が validBefore より前のブロックにしか
 * 採掘されない (FiatToken の `now < validBefore`)。ページの最後のブロックの時刻が validBefore 以上なら、支払いの log は
 * そのページより後ろには無い。
 */
export async function storeUsdcBlockReachedTime(input: {
  blockNumber: bigint;
  time: bigint;
  client?: StoreUsdcPublicClient;
}): Promise<boolean> {
  try {
    const block = await (input.client ?? baseClient()).getBlock({ blockNumber: input.blockNumber });
    return typeof block.timestamp === 'bigint' && block.timestamp >= input.time;
  } catch {
    return false;
  }
}

export async function readStoreUsdcAnchorBlock(
  client?: StoreUsdcPublicClient,
): Promise<bigint | null> {
  try {
    return await (client ?? baseClient()).getBlockNumber();
  } catch {
    return null;
  }
}

export type StoreUsdcOnchainVerification =
  | { ok: true; state: 'confirmed'; blockNumber: bigint }
  /**
   * pending の理由は呼び出し側の分岐に使う:
   *   'receipt'   = receipt が読めない (欠落/一時障害)
   *   'finality'  = 正規チェーンとの一致を確認できた (または高さ不足で照合先に無く判別不能な) receipt が
   *                 safe 未到達・確認数不足 (同じ hash を待てばよい)
   *   'canonical' = receipt のブロックが今の正規チェーンに無い (旧フォーク)。高さに関係なく、同じ hash を待っても
   *                 解決しない — 保存済み hash なら replacement 探索へ進み、走査中の候補なら採らずに飛ばす。
   *   'unverified' = 高さが足りず、照合先のノードに同じ番号のブロックがまだ無い (旧フォークか未到達か判別不能)。
   *                 'finality' (正規と一致を確認済み) と混同しない — 保存済み hash の待ちで replacement 探索を止めない。
   */
  | { ok: true; state: 'pending'; reason: 'receipt' | 'finality' | 'canonical' | 'unverified' }
  | {
      ok: false;
      reason:
        | 'chain_mismatch'
        | 'receipt_reverted'
        | 'transfer_missing'
        | 'authorization_missing'
        | 'transaction_consumed'
        | 'rpc_unavailable';
      /**
       * transfer_missing のときだけ付く: 同じ receipt に USDC の AuthorizationUsed(payer, nonce) がある (= この購入の nonce が、
       * お店への見積もりどおりの送金でない取引で使われた)。確定は見ていない — 終端の証明は
       * proveStoreUsdcAuthorizationUsedElsewhere が別に行う。
       */
      authorizationUsed?: true;
    };

function exactUsdcEvents(input: {
  logs: readonly {
    address: Address;
    data: Hex;
    topics: readonly Hex[];
  }[];
  payer: Address;
  merchant: Address;
  nonce: Hex;
  value: bigint;
}): { transfer: boolean; authorization: boolean; payerTransfer: boolean } {
  const tokenLogs = input.logs.filter((log) =>
    isAddressEqual(log.address, STORE_USDC_ADDRESS),
  );
  const transfers = parseEventLogs({
    abi: USDC_EVENTS_ABI,
    eventName: 'Transfer',
    logs: tokenLogs as never,
    strict: true,
  });
  const authorizations = parseEventLogs({
    abi: USDC_EVENTS_ABI,
    eventName: 'AuthorizationUsed',
    logs: tokenLogs as never,
    strict: true,
  });
  return {
    transfer: transfers.some(
      ({ args }) =>
        isAddressEqual(args.from, input.payer) &&
        isAddressEqual(args.to, input.merchant) &&
        args.value === input.value,
    ),
    authorization: authorizations.some(
      ({ args }) =>
        isAddressEqual(args.authorizer, input.payer) &&
        args.nonce.toLowerCase() === input.nonce.toLowerCase(),
    ),
    // payer からの USDC の送金 (宛先・額は問わない) が 1 つでもあるか。
    payerTransfer: transfers.some(({ args }) => isAddressEqual(args.from, input.payer)),
  };
}

async function hasRequiredFinality(
  client: StoreUsdcPublicClient,
  receiptBlock: bigint,
): Promise<boolean | 'unavailable'> {
  try {
    const safe = await client.getBlock({ blockTag: 'safe' });
    if (safe.number !== null && safe.number >= receiptBlock) return true;
  } catch {
    // safe tag 非対応/一時障害時も、15 confirmations の独立条件で判定できる。
  }
  try {
    const latest = await client.getBlockNumber();
    return latest >= receiptBlock &&
      latest - receiptBlock + 1n >= STORE_USDC_FINALITY_CONFIRMATIONS;
  } catch {
    return 'unavailable';
  }
}

/**
 * receipt のブロックが**今の**正規チェーンに属するか (同じ番号の正規ブロックの hash と一致するか)。
 * hasRequiredFinality は高さしか見ないので、RPC が旧フォークの成功 receipt (同じ番号・別 hash) を返すと
 * safe 到達や 15 confirmations を満たしたまま confirmed にできてしまう (第 7 回レビュー B6)。license の
 * reconcile (lib/license/reconcile.ts) と同じ照合を confirmed の前に置く。不一致は terminal にしない
 * (正当な購入を失敗化しない) — pending 'canonical' として返し、保存済み hash なら reconcile が同じ nonce の
 * replacement を正規チェーンで探し、走査の候補なら採らずに飛ばす。
 */
async function receiptIsCanonical(
  client: StoreUsdcPublicClient,
  receipt: { blockNumber: bigint; blockHash: Hex },
): Promise<boolean | 'unavailable'> {
  try {
    const canonical = await client.getBlock({ blockNumber: receipt.blockNumber });
    return canonical.hash === receipt.blockHash;
  } catch {
    return 'unavailable';
  }
}

/** entitlement 発行前の Base receipt 7 条件。global claim の確定 CAS は finalizer 内で再検査する。 */
export async function verifyStoreUsdcOnchain(input: {
  intent: StoreUsdcOnchainIntent;
  txHash: Hex;
  client?: StoreUsdcPublicClient;
}): Promise<StoreUsdcOnchainVerification> {
  if (input.intent.chainId !== STORE_USDC_CHAIN_ID) {
    return { ok: false, reason: 'chain_mismatch' };
  }
  const client = input.client ?? baseClient();
  let receipt: Awaited<ReturnType<StoreUsdcPublicClient['getTransactionReceipt']>>;
  try {
    receipt = await client.getTransactionReceipt({ hash: input.txHash });
  } catch {
    return { ok: true, state: 'pending', reason: 'receipt' };
  }
  if (receipt.status !== 'success') {
    return { ok: false, reason: 'receipt_reverted' };
  }
  const events = exactUsdcEvents({
    logs: receipt.logs,
    payer: input.intent.payer,
    merchant: input.intent.merchant,
    nonce: input.intent.nonce,
    value: BigInt(input.intent.usdcQuoteAtomic),
  });
  if (!events.transfer) {
    return { ok: false, reason: 'transfer_missing', ...(events.authorization ? { authorizationUsed: true as const } : {}) };
  }
  if (!events.authorization) {
    return { ok: false, reason: 'authorization_missing' };
  }
  const finality = await hasRequiredFinality(client, receipt.blockNumber);
  if (finality === 'unavailable') {
    return { ok: false, reason: 'rpc_unavailable' };
  }
  // 条件7 (B6): receipt が今の正規チェーンのブロックに属すること。高さの判定 (finality 待ちの早期 return) より
  // **前**に置く — 旧フォークの保存済み receipt が高さの条件を満たさないまま (safe の応答が停滞する等) だと
  // 'finality' で同じ hash を待ち続け、正規チェーンで確定済みの replacement の探索へ進めない (Codex 3 回目 P2)。
  // 'finality' を返すのは正規チェーンと一致を確認できた receipt だけ。
  const canonical = await receiptIsCanonical(client, receipt);
  if (canonical === 'unavailable') {
    // 高さが足りない receipt のブロックは、照合先のノードにまだ無いことがある (旧フォークか未到達か判別不能)
    // → 'unverified' (通常の finality 待ちとは別の理由・採らない・terminal にしない)。高さを満たしているのに
    // 照会できないのは読み取り障害 → rpc_unavailable (呼び出し側は保留候補として次回も再検証する)。
    return finality
      ? { ok: false, reason: 'rpc_unavailable' }
      : { ok: true, state: 'pending', reason: 'unverified' };
  }
  // 通常の finality 待ちと区別する (同じ hash を待ち続けると、同じ nonce の replacement が正規チェーンで
  // 支払い済みでも、古い receipt を返し続ける RPC のせいに解錠できない)。高さに関係なく・terminal にはしない。
  if (!canonical) return { ok: true, state: 'pending', reason: 'canonical' };
  if (!finality) return { ok: true, state: 'pending', reason: 'finality' };

  const [claim, legacyBilling] = await Promise.all([
    kvGet(paymentClaimKey(STORE_USDC_CHAIN_ID, input.txHash)),
    kvGet(legacyBillingPaymentKey(STORE_USDC_CHAIN_ID, input.txHash)),
  ]);
  if (!claim.ok || !legacyBilling.ok) {
    return { ok: false, reason: 'rpc_unavailable' };
  }
  if (
    legacyBilling.value !== null ||
    claim.value !== null &&
    claim.value !== `r:store:${input.intent.intentSalt}`
  ) {
    return { ok: false, reason: 'transaction_consumed' };
  }
  return { ok: true, state: 'confirmed', blockNumber: receipt.blockNumber };
}

export async function readStoreUsdcAuthorizationState(input: {
  payer: Address;
  nonce: Hex;
  client?: StoreUsdcPublicClient;
}): Promise<boolean | 'unavailable'> {
  try {
    return await (input.client ?? baseClient()).readContract({
      address: STORE_USDC_ADDRESS,
      abi: AUTHORIZATION_STATE_ABI,
      functionName: 'authorizationState',
      args: [input.payer, input.nonce],
    });
  } catch {
    return 'unavailable';
  }
}

export async function findStoreUsdcAuthorizationTransactions(input: {
  payer: Address;
  nonce: Hex;
  fromBlock: bigint;
  toBlock: bigint;
  client?: StoreUsdcPublicClient;
  // deadline 付き (cron) のページ取得の RPC 予算。client を渡す呼出 (テスト) はそのまま使う。
  budget?: StoreUsdcRpcBudget;
}): Promise<Hex[] | 'unavailable'> {
  try {
    const logs = await (input.client ?? baseClient(input.budget)).getLogs({
      address: STORE_USDC_ADDRESS,
      event: USDC_EVENTS_ABI[1],
      args: { authorizer: input.payer, nonce: input.nonce },
      fromBlock: input.fromBlock,
      toBlock: input.toBlock,
    });
    return [
      ...new Set(
        logs.flatMap((log) =>
          log.transactionHash ? [log.transactionHash.toLowerCase() as Hex] : [],
        ),
      ),
    ];
  } catch {
    return 'unavailable';
  }
}
