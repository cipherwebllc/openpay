// 署名済み JPYC EIP-3009 intent の read-only 解決 endpoint。
// relay POST の処理・冪等 claim・broadcast は一切呼ばず、KV と on-chain state/log の読み取りだけで
// response-unknown を settled / unused / indeterminate に分類する。

import { NextResponse } from 'next/server';
import {
  createPublicClient,
  getAddress,
  isAddress,
  isAddressEqual,
  isHex,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
} from 'viem';
import { chainObjectForId, transportForChain, type TransportOptions } from '@/lib/chains';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import {
  jpycAddressFor,
  PROVIDER,
  readAuthorizationUsed,
  readAuthorizationExpiry,
  findAuthorizationUsedTransactionHash,
  SUPPORTED_CHAINS,
} from '@/lib/relay/relayProvider';
import { checkIpRateLimit, readIdempotency } from '@/lib/relay/relayGuards';
import { MAX_BODY_BYTES, anonymizeIp, isDec, isUint256Dec } from '@/lib/relay/relayRoute';
import { readTextBodyCapped } from '@/lib/httpBodyCap';
import { jpycForwarderFor } from '@/lib/relay/forwarderConfig';
import { feeReceiverFor } from '@/lib/relay/forwarderSettleService';
import { AUTHORIZATION_LOOKUP_WINDOW_SEC } from '@/lib/relay/validityWindow';
import { claimNonceLookupNarrowSearch } from '@/lib/relay/statusLookupBudget';
import { readRelayTxHint } from '@/lib/relay/relayTxHint';
import {
  buildForwarderNonce,
  type ForwarderSettleParams,
} from '@/lib/relay/forwarderIntent';
import { recoverReceiveWithAuthorizationSigner } from '@/lib/relay/forwarderSettle';
import { hasMatchingForwarderSettlement } from '@/lib/relay/settlementReceipt';
import {
  recoverTransferAuthorizationSigner,
  type Eip3009Authorization,
} from '@/lib/jpycEip3009';

export const runtime = 'nodejs';
export const maxDuration = 15;

type ParsedIntent = {
  chainId: number;
  from: Address;
  nonce: Hex;
  forwarder?: Address;
  settlement?: ForwarderSettleParams;
  transfer?: Pick<Eip3009Authorization, 'to' | 'value'>;
  // 署名の有効期限 (tx 探しを、署名が使われうる時刻のブロックに絞るため)。再読み込み後の照会 (nonce だけ) は
  // validBefore を送ったときだけ持つ (validAfter は知らないので、validBefore − 照会の窓で下限を作る)。
  // allowNarrowSearch: 署名なしの照会の、小分けの探索を始める前の関門 ('unsigned' の予算)。署名つきの照会の関門は
  // POST が idem を読んだ後に作る (下の signed)。
  validity?: { validAfter: bigint; validBefore: bigint; allowNarrowSearch?: () => Promise<boolean> };
  // 署名つきの照会 (POST が署名を確かめる形)。小分けの探索の関門を、署名つきの予算で引く (下の POST)。
  signed?: true;
  // nonce lookup が任意で送る署名の期限。unused のとき「期限切れ未使用の証明」(expiry) をチェーンで取るためだけに使う。
  expiryValidBefore?: bigint;
  verifySignature: () => Promise<Address>;
};

type StatusBody =
  | { ok: true; state: 'settled'; txHash: Hex | null }
  // expiry: 署名の期限切れをチェーンで観測した結果。'expired' = finalized の時刻が validBefore を過ぎ、その番号で
  // nonce が未使用 (以後どのブロックでも成立しない) / 'live' = finalized の時刻がまだ期限前。証明が取れないときは付けない。
  | { ok: true; state: 'unused'; expiry?: 'expired' | 'live' }
  | { ok: true; state: 'indeterminate' };

const json = (body: StatusBody) => NextResponse.json(body, { status: 200 });

// 期限切れ未使用の証明 (finalized → hash 固定の state → canonical hash) にかける上限。used/settled の経路とは別で、
// unused かつ hash 記録が無い分岐でだけ読む。
const EXPIRY_PROOF_TIMEOUT_MS = 3_000;

// 署名の期限切れは端末の時計でなくチェーンで証明する (端末の時計が進んでいると、まだ有効な署名を期限切れと
// 誤って二重払いの防止を外す・第 7 回レビュー A6)。この付帯読み取り (finality/archive の RPC) が遅い・失敗しても
// status 本体の unused 応答へ波及させない: 上限で打ち切り、証明なしの従来の unused を返す (クライアントは端末の
// 時計に戻らず期限まで unknown のまま = 安全側)。
async function expiryProofOrUndefined(
  parsed: ParsedIntent & { expiryValidBefore: bigint },
  token: Address,
): Promise<'expired' | 'live' | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'unknown'>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), EXPIRY_PROOF_TIMEOUT_MS);
  });
  try {
    const observed = await Promise.race([
      readAuthorizationExpiry(parsed.chainId, token, parsed.from, parsed.nonce, parsed.expiryValidBefore),
      timeout,
    ]);
    return observed === 'unknown' ? undefined : observed;
  } catch (error) {
    logger.warn('relay.jpyc.status.expiry_unreadable', { chainId: parsed.chainId, error });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function hasExpiryValidBefore(parsed: ParsedIntent): parsed is ParsedIntent & { expiryValidBefore: bigint } {
  return parsed.expiryValidBefore !== undefined;
}

export async function POST(req: Request): Promise<NextResponse> {
  // Client が relay を選び得る既存 flag と実 provider の双方に相乗りする。OFF/未構成時は endpoint
  // 自体を公開せず、別の relay 環境であることを 404 で表す。
  if (!env.enableJpycEip3009 || PROVIDER === null) {
    return NextResponse.json({ ok: false, error: 'not_found' }, { status: 404 });
  }

  const ip = clientIp(req);
  if (!(await checkIpRateLimit('relay-status', hashIpBucket(ip), 30, 60))) {
    logger.warn('relay.jpyc.status.rate_limited', {
      ipPrefix: anonymizeIp(ip ?? ''),
    });
    return NextResponse.json(
      { ok: false, error: 'ip_rate_limited' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }

  const raw = await readBody(req);
  if (!raw) {
    return NextResponse.json({ ok: false, error: 'invalid_payload' }, { status: 400 });
  }
  const parsed = parseIntent(raw);
  if (!parsed) {
    return NextResponse.json({ ok: false, error: 'invalid_payload' }, { status: 400 });
  }

  let signer: Address;
  try {
    signer = await parsed.verifySignature();
  } catch {
    return NextResponse.json({ ok: false, error: 'signature_invalid' }, { status: 400 });
  }
  if (getAddress(signer) !== parsed.from) {
    return NextResponse.json({ ok: false, error: 'signature_mismatch' }, { status: 400 });
  }

  // 小分けの探索を関門が断ったか (下の catch で、障害の警告と分ける)。
  let searchRefused = false;
  try {
    const idem = await readIdempotency(
      'relay:idem:',
      parsed.chainId,
      parsed.from,
      parsed.nonce,
    );
    if (idem.state === 'indeterminate') return json({ ok: true, state: 'indeterminate' });
    const token = jpycAddressFor(parsed.chainId);
    if (!token) {
      return NextResponse.json(
        { ok: false, error: 'unsupported_chain' },
        { status: 400 },
      );
    }
    const used = await readAuthorizationUsed(
      parsed.chainId,
      token,
      parsed.from,
      parsed.nonce,
    );
    if (!used) {
      // broadcast 済み hash がある場合、unused を新しい支払いの許可に使うと二重払いへ
      // 波及しうる。未確定/置換を区別できない間は既存 indeterminate に閉じる。
      if (idem.state === 'hash') return json({ ok: true, state: 'indeterminate' });
      // 署名の期限が分かるときだけ、期限切れ未使用の証明をチェーンで取る (端末の時計には委ねない)。
      const expiry = hasExpiryValidBefore(parsed) ? await expiryProofOrUndefined(parsed, token) : undefined;
      return json({ ok: true, state: 'unused', ...(expiry ? { expiry } : {}) });
    }

    if (idem.state === 'hash' && await receiptMatchesIntent(parsed, token, idem.txHash)) {
      return json({ ok: true, state: 'settled', txHash: idem.txHash });
    }

    // 冪等の記録 (30 分) が消えた後は、中継が残した 7 日の控えで tx を読む (lib/relay/relayTxHint.ts)。無料枠の RPC は
    // 下の getLogs を範囲の制限で拒むが、receipt は直接読める。used を確かめた後の手がかりで、unused の判定には使わない。
    // 控えが無い・読めない・receipt が意図と合わないときは、今までどおり下で探す。
    if (idem.state === 'missing') {
      const hinted = await readRelayTxHint(parsed.chainId, parsed.from, parsed.nonce);
      if (hinted && await receiptMatchesIntent(parsed, token, hinted, TX_HINT_RECEIPT_TRANSPORT)) {
        // 控えで解けたことの記録 (info・NEXT_PUBLIC_LOG_LEVEL=info のときだけ出る)。本番の効き目は、Sentry の
        // relay.jpyc.status.indeterminate (100 ブロックの RpcRequestError)・AuthorizationLookupIncomplete が止まることで見る
        // (関門が断った照会は Sentry に出ない・log の relay.jpyc.status.search_refused で見る)。
        logger.info('relay.jpyc.status.settled_by_tx_hint', { chainId: parsed.chainId });
        return json({ ok: true, state: 'settled', txHash: hinted });
      }
    }

    // KV hash は別 authorization の置換 tx の可能性がある。対象 nonce の実行 tx を再解決し、
    // こちらも receipt を照合してから返す。used/cancelled フラグだけでは決済成功としない。
    // 有効期限が分かれば、RPC の範囲制限で 1 回の検索が拒まれても署名が使われうる時刻に絞って探せる
    // (有効窓の上限は中継が受け付ける 20 分 + 時計のずれの余裕)。
    // 署名つきの照会の小分けの探索 (1 回で最大 60 回の RPC) も、始める前に関門を通す (2026-12 の監査 R2-H-05)。
    // 自分の署名を cancelAuthorization で使用済みにすれば、同じ本文の送り直しで毎回この探索を起こせる (中継の記録も
    // 7 日の控えも無いので、ここまで進む)。予算と重複の鍵は署名なしの照会と分ける ('signed'・理由は
    // lib/relay/statusLookupBudget.ts の冒頭)。中継がこの署名を送った記録 (idem の hash) が残っているあいだは、
    // さらに別の予算 ('relayed') を使う: 置き換え・先回りの後の復旧を、使用済みにした署名による 'signed' の予算の
    // 使い切りで止めない。断られたら finder は元のエラーを投げ、下の catch で indeterminate に戻る (RPC が範囲を
    // 拒んだときに探索を足す前と同じ応答)。署名は上で確かめてある。
    const claimNarrowSearch = parsed.signed
      ? () =>
        claimNonceLookupNarrowSearch(
          parsed.chainId,
          parsed.from,
          parsed.nonce,
          idem.state === 'hash' ? 'relayed' : 'signed',
        )
      : parsed.validity?.allowNarrowSearch;
    const txHash = await findAuthorizationUsedTransactionHash(
      parsed.chainId,
      token,
      parsed.from,
      parsed.nonce,
      parsed.validity && {
        ...parsed.validity,
        maxWindowSec: AUTHORIZATION_LOOKUP_WINDOW_SEC,
        allowNarrowSearch: claimNarrowSearch && (async () => {
          const allowed = await claimNarrowSearch();
          searchRefused = !allowed;
          return allowed;
        }),
      },
    );
    if (!txHash || !(await receiptMatchesIntent(parsed, token, txHash))) {
      return json({ ok: true, state: 'indeterminate' });
    }
    return json({ ok: true, state: 'settled', txHash });
  } catch (error) {
    // KV/RPC の一過性障害を HTTP error にすると client の停止条件が分岐する。解決不能だけを
    // ok:true indeterminate に閉じ込め、既存 relay 送金処理へ波及させない。
    const detail = { chainId: parsed.chainId, ipPrefix: anonymizeIp(ip ?? ''), error };
    // 関門が断ったのは予定どおりの動きなので、最初の広い検索のエラーは Sentry に送らず log にだけ残す (1 回の照会に 1 行・
    // IP の limiter が正常なら IP ごとに 1 分 30 行まで)。関門が許した探索の失敗と、関門を通らない失敗は警告にする。
    if (searchRefused) logger.record('relay.jpyc.status.search_refused', detail);
    else logger.warn('relay.jpyc.status.indeterminate', detail);
    return json({ ok: true, state: 'indeterminate' });
  }
}

/**
 * 控えの receipt の読み取りは 1 回だけ・2 秒まで (RPC の再試行や Retry-After で止まらず、端末の照会の期限 10 秒・route の
 * 15 秒のうちに今の経路 (getLogs) へ進めるようにする)。
 */
const TX_HINT_RECEIPT_TRANSPORT: TransportOptions = { timeout: 2_000, retryCount: 0 };

const AUTHORIZATION_TRANSFER_EVENTS = parseAbi([
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

// transport を渡すのは控え (relay:txhint:) の照会だけ。省略は従来どおりの transport (再試行・期限は viem の既定)。
async function receiptMatchesIntent(
  parsed: ParsedIntent,
  token: Address,
  txHash: Hex,
  transportOptions?: TransportOptions,
): Promise<boolean> {
  try {
    const chain = chainObjectForId(parsed.chainId);
    if (!chain) return false;
    const client = createPublicClient({ chain, transport: transportForChain(parsed.chainId, transportOptions) });
    const receipt = await client.getTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') return false;

    if (parsed.forwarder) {
      return hasMatchingForwarderSettlement(
        receipt.logs,
        parsed.forwarder,
        parsed.from,
        parsed.nonce,
        parsed.settlement,
      );
    }

    const logs = receipt.logs.filter((log) => isAddressEqual(log.address, token));
    const used = parseEventLogs({
      abi: AUTHORIZATION_TRANSFER_EVENTS,
      eventName: 'AuthorizationUsed',
      logs,
      strict: true,
    }).some(({ args }) =>
      isAddressEqual(args.authorizer, parsed.from) &&
      args.nonce.toLowerCase() === parsed.nonce.toLowerCase(),
    );
    if (!used) return false;

    // free 経路の nonce は分割 commitment ではないため、同じ JPYC receipt 内の Transfer も
    // 必須。署名付き照会は宛先/額まで照合し、nonce-only は authorizer 自身の送金を確認する。
    return parseEventLogs({
      abi: AUTHORIZATION_TRANSFER_EVENTS,
      eventName: 'Transfer',
      logs,
      strict: true,
    }).some(({ args }) =>
      isAddressEqual(args.from, parsed.from) &&
      (!parsed.transfer || (
        isAddressEqual(args.to, parsed.transfer.to) && args.value === parsed.transfer.value
      )),
    );
  } catch (error) {
    // 旧 KV hash の receipt 不在/RPC 障害が、正しい AuthorizationUsed tx の回復まで
    // 巻き込むのを断つ。証拠を読めない hash は成功扱いせず、呼出元で再解決/indeterminate。
    logger.warn('relay.jpyc.status.receipt_unreadable', {
      chainId: parsed.chainId,
      txHash,
      error,
    });
    return false;
  }
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  // 認証なしの入口なので、上限を大きく超える body は最後まで読まない。失敗の理由は従来どおり区別しない (400 invalid_payload)。
  const bodyRead = await readTextBodyCapped(req, MAX_BODY_BYTES);
  if (!bodyRead.ok) return null;
  try {
    const value: unknown = JSON.parse(bodyRead.text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseIntent(raw: Record<string, unknown>): ParsedIntent | null {
  if (raw.lookup === 'nonce') {
    if (
      typeof raw.chainId !== 'number' ||
      !Number.isInteger(raw.chainId) ||
      !(raw.chainId in SUPPORTED_CHAINS) ||
      !isAddress(raw.from as string) ||
      typeof raw.nonce !== 'string' ||
      !/^0x[0-9a-fA-F]{64}$/.test(raw.nonce) ||
      // 任意の署名の期限 (10 進文字列)。与えるなら形式は署名付き照会の validBefore と同じ (不正は 400)。
      (raw.validBefore !== undefined && !isDec(raw.validBefore))
    ) {
      return null;
    }
    const chainId = raw.chainId;
    const from = getAddress(raw.from as string);
    const nonce = raw.nonce as Hex;
    const expiryValidBefore = raw.validBefore === undefined ? undefined : BigInt(raw.validBefore as string);
    // 第 9 回レビュー A-3: validBefore があれば tx 探しにも窓を渡す (無いと直近 10,000 ブロックの 1 回の検索が RPC の
    // 範囲制限で拒まれたとき throw → 期限まで indeterminate のままで、決済済みが完了にならない)。validAfter は照会に
    // 無いので、署名が使われうる最も早い時刻 (validBefore − 照会の窓) を下限にする。探索は validAfter + 1 から探すので、
    // 1 を引いて validBefore − 照会の窓 のブロックも含める (広がりすぎは maxWindowSec が止める)。validBefore は署名なしの
    // 値で、期限は探索のヒントであり、成功の証拠ではない (最初の広い検索は validity を使わない・見つけた tx は
    // receiptMatchesIntent で照合する)。小分けの探索は誰でも起こせるので、始める前にチェーン単位の予算を通す
    // (lib/relay/statusLookupBudget.ts・鍵に validBefore は入れない)。
    const lookupFloorSec = BigInt(AUTHORIZATION_LOOKUP_WINDOW_SEC) + 1n;
    const validity = expiryValidBefore === undefined
      ? undefined
      : {
        validAfter: expiryValidBefore > lookupFloorSec ? expiryValidBefore - lookupFloorSec : 0n,
        validBefore: expiryValidBefore,
        allowNarrowSearch: () => claimNonceLookupNarrowSearch(chainId, from, nonce),
      };
    return {
      chainId,
      from,
      nonce,
      forwarder: jpycForwarderFor(raw.chainId) ?? undefined,
      expiryValidBefore,
      validity,
      // nonce は 32-byte random/forwarder commitment で列挙不能、route は rate-limit 済みかつ
      // read-only。リロード後に署名を再保存せず結果照会できるよう signer は from に固定する。
      verifySignature: async () => from,
    };
  }
  if (
    typeof raw.chainId !== 'number' ||
    !Number.isInteger(raw.chainId) ||
    !(raw.chainId in SUPPORTED_CHAINS) ||
    !isAddress(raw.from as string) ||
    !isDec(raw.validAfter) ||
    !isDec(raw.validBefore) ||
    typeof raw.signature !== 'string' ||
    !isHex(raw.signature)
  ) {
    return null;
  }
  const chainId = raw.chainId;
  const from = getAddress(raw.from as string);
  const validAfter = BigInt(raw.validAfter);
  const signature = raw.signature as Hex;
  const token = jpycAddressFor(chainId);
  if (!token) return null;

  const forwarder = jpycForwarderFor(chainId);
  if (forwarder) {
    if (
      !isAddress(raw.merchant as string) ||
      !isDec(raw.merchantValue) ||
      !isDec(raw.feeValue) ||
      typeof raw.intentSalt !== 'string' ||
      !/^0x[0-9a-fA-F]{64}$/.test(raw.intentSalt)
    ) {
      return null;
    }
    // 下の buildForwarderNonce はこの 4 つを uint256 として符号化する。2^256 以上は viem が投げ、try の外なので 500 に
    // なっていた (2026-11-24 外部の接続元が境界の値を試した)。入らない値は成立しえない照会なので、不正な形と同じ 400 にする。
    if (
      !isUint256Dec(raw.merchantValue) ||
      !isUint256Dec(raw.feeValue) ||
      !isUint256Dec(raw.validAfter) ||
      !isUint256Dec(raw.validBefore)
    ) {
      return null;
    }
    const feeReceiver = feeReceiverFor(chainId);
    if (!feeReceiver) return null;
    const params: ForwarderSettleParams = {
      from,
      merchant: getAddress(raw.merchant as string),
      merchantValue: BigInt(raw.merchantValue),
      feeReceiver,
      feeValue: BigInt(raw.feeValue),
      validAfter,
      validBefore: BigInt(raw.validBefore),
      intentSalt: raw.intentSalt as Hex,
    };
    return {
      chainId,
      from,
      nonce: buildForwarderNonce(params, chainId, forwarder),
      forwarder,
      settlement: params,
      validity: { validAfter: params.validAfter, validBefore: params.validBefore },
      signed: true,
      verifySignature: () =>
        recoverReceiveWithAuthorizationSigner(
          params,
          chainId,
          token,
          forwarder,
          signature,
        ),
    };
  }

  if (
    !isAddress(raw.to as string) ||
    !isDec(raw.value) ||
    typeof raw.nonce !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(raw.nonce)
  ) {
    return null;
  }
  const auth: Eip3009Authorization = {
    from,
    to: getAddress(raw.to as string),
    value: BigInt(raw.value),
    validAfter,
    validBefore: BigInt(raw.validBefore),
    nonce: raw.nonce as Hex,
  };
  return {
    chainId,
    from,
    nonce: auth.nonce,
    transfer: auth,
    validity: { validAfter: auth.validAfter, validBefore: auth.validBefore },
    signed: true,
    verifySignature: () =>
      recoverTransferAuthorizationSigner(auth, chainId, token, signature),
  };
}
