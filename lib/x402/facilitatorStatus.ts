import 'server-only';

// x402 facilitator の署名済み payment を read-only で解決する共有 helper。
// settle/冪等 claim/broadcast は一切行わず、relay status と同じ
// settled / unused / indeterminate 語彙で response-unknown を分類する。
//
// `x402fac:idem:` の txHash は broadcast 直後にも記録されるため、それ単独は支払い成立の
// 根拠にしない。authorizationState と receipt 内の nonce-bound Settled event を on-chain
// で照合し、pending/reverted tx や別決済の receipt・署名の token 直送が有料リソース/注文の
// 解錠へ波及するのを断つ。

import {
  createPublicClient,
  getAddress,
  type Address,
  type Hex,
} from 'viem';
import { chainObjectForId, transportForChain } from '@/lib/chains';
import { logger } from '@/lib/logger';
import {
  findAuthorizationUsedTransactionHash,
  jpycAddressFor,
  readAuthorizationUsed,
} from '@/lib/relay/relayProvider';
import { configuredJpycForwarderFor } from '@/lib/relay/forwarderConfig';
import {
  buildForwarderNonce,
  type ForwarderSettleParams,
} from '@/lib/relay/forwarderIntent';
import { recoverReceiveWithAuthorizationSigner } from '@/lib/relay/forwarderSettle';
import { feeReceiverFor } from '@/lib/relay/forwarderSettleService';
import { AUTHORIZATION_LOOKUP_WINDOW_SEC } from '@/lib/relay/validityWindow';
import { readIdempotency } from '@/lib/relay/relayGuards';
import { claimNonceLookupNarrowSearch } from '@/lib/relay/statusLookupBudget';
import { parseFacilitatorRequest } from '@/lib/x402/facilitatorSettle';
import { hasMatchingForwarderSettlement } from '@/lib/relay/settlementReceipt';
import {
  readSettleBinding,
  settleBindingTokenMatches,
} from '@/lib/x402/facilitatorSettleBinding';

export type FacilitatorPaymentStatus =
  | {
      ok: true;
      chainId: number;
      payer: Address;
      state: 'settled';
      txHash: Hex | null;
    }
  | {
      ok: true;
      chainId: number;
      payer: Address;
      state: 'unused' | 'indeterminate';
    }
  | {
      ok: false;
      error:
        | 'invalid_payload'
        | 'fee_receiver_mismatch'
        | 'fee_value_mismatch'
        | 'signature_invalid'
        | 'signature_mismatch'
        | 'unsupported_chain';
    };

async function receiptMatchesSettlement(
  chainId: number,
  txHash: Hex,
  forwarder: Address,
  payer: Address,
  nonce: Hex,
  merchant: Address,
  merchantValue: bigint,
  feeReceiver: Address,
  feeValue: bigint,
  requireSameHash = false,
): Promise<boolean> {
  const chain = chainObjectForId(chainId);
  if (!chain) return false;
  const client = createPublicClient({
    chain,
    transport: transportForChain(chainId),
  });
  const receipt = await client.getTransactionReceipt({ hash: txHash });
  // reservationToken の matched だけが求める (token なしの解決は従来どおり見ない)。RPC が別の取引のレシートを
  // 返しても、記録した取引の hash で matched と答えないようにする。
  if (requireSameHash && receipt.transactionHash.toLowerCase() !== txHash.toLowerCase()) {
    return false;
  }
  if (receipt.status !== 'success') return false;

  return hasMatchingForwarderSettlement(
    receipt.logs,
    forwarder,
    payer,
    nonce,
    { merchant, merchantValue, feeReceiver, feeValue },
  );
}

async function receiptMatchesSettlementOrFalse(
  chainId: number,
  txHash: Hex,
  forwarder: Address,
  payer: Address,
  nonce: Hex,
  merchant: Address,
  merchantValue: bigint,
  feeReceiver: Address,
  feeValue: bigint,
  requireSameHash = false,
): Promise<boolean> {
  try {
    return await receiptMatchesSettlement(
      chainId,
      txHash,
      forwarder,
      payer,
      nonce,
      merchant,
      merchantValue,
      feeReceiver,
      feeValue,
      requireSameHash,
    );
  } catch {
    return false;
  }
}

// 署名・fee を確かめ済みの支払い (token の有無で共通)。
type StatusRequestContext = {
  chainId: number;
  params: ForwarderSettleParams;
  token: Address;
  forwarder: Address;
  nonce: Hex;
  base: { ok: true; chainId: number; payer: Address };
};

export async function resolveFacilitatorPaymentStatus(
  raw: unknown,
): Promise<FacilitatorPaymentStatus> {
  const validated = await validateStatusRequest(raw);
  if (!validated.ok) return validated;
  return resolveValidatedPaymentStatus(validated.ctx);
}

// 本文の形・チェーン・fee (server 権威)・署名を確かめる。KV・RPC は読まない。
async function validateStatusRequest(
  raw: unknown,
): Promise<
  | { ok: true; ctx: StatusRequestContext }
  | Extract<FacilitatorPaymentStatus, { ok: false }>
> {
  const parsed = parseFacilitatorRequest(raw);
  if (!parsed.ok) return { ok: false, error: 'invalid_payload' };

  const { chainId, params, signature, expectedFeeValue } = parsed.parsed;
  const token = jpycAddressFor(chainId);
  const forwarder = configuredJpycForwarderFor(chainId);
  const expectedFeeReceiver = feeReceiverFor(chainId);
  if (!token || !forwarder || !expectedFeeReceiver) {
    return { ok: false, error: 'unsupported_chain' };
  }
  if (getAddress(params.feeReceiver) !== getAddress(expectedFeeReceiver)) {
    return { ok: false, error: 'fee_receiver_mismatch' };
  }
  if (params.feeValue !== expectedFeeValue) {
    return { ok: false, error: 'fee_value_mismatch' };
  }

  let signer: Address;
  try {
    signer = await recoverReceiveWithAuthorizationSigner(
      params,
      chainId,
      token,
      forwarder,
      signature,
    );
  } catch {
    return { ok: false, error: 'signature_invalid' };
  }
  if (getAddress(signer) !== params.from) {
    return { ok: false, error: 'signature_mismatch' };
  }

  const base = { ok: true as const, chainId, payer: params.from };
  const nonce = buildForwarderNonce(params, chainId, forwarder);
  return { ok: true, ctx: { chainId, params, token, forwarder, nonce, base } };
}

// 確かめ済みの支払いを、冪等の記録とオンチェーン (authorizationState・レシート・実行した取引の探索) で解決する。
// reservationToken の無い status の解決そのもの。
async function resolveValidatedPaymentStatus({
  chainId,
  params,
  token,
  forwarder,
  nonce,
  base,
}: StatusRequestContext): Promise<Extract<FacilitatorPaymentStatus, { ok: true }>> {
  // 小分けの探索を関門が断ったか (下の catch で、障害の警告と分ける)。
  let searchRefused = false;
  try {
    const idem = await readIdempotency(
      'x402fac:idem:',
      chainId,
      params.from,
      nonce,
    );
    if (idem.state === 'indeterminate') {
      return { ...base, state: 'indeterminate' };
    }

    const used = await readAuthorizationUsed(
      chainId,
      token,
      params.from,
      nonce,
    );
    if (!used) {
      // hash 有り + unused は broadcast 済み tx の未確定/revert を区別できない。unused と断定して
      // 新 payment を許すと二重払いへ波及するため、hash が消えるまでは indeterminate に閉じる。
      return {
        ...base,
        state: idem.state === 'hash' ? 'indeterminate' : 'unused',
      };
    }

    if (
      idem.state === 'hash' &&
      (await receiptMatchesSettlementOrFalse(
        chainId,
        idem.txHash,
        forwarder,
        params.from,
        nonce,
        params.merchant,
        params.merchantValue,
        params.feeReceiver,
        params.feeValue,
      ))
    ) {
      return { ...base, state: 'settled', txHash: idem.txHash };
    }

    // relayer replacement 後は broadcast 直後に保存した hash と、authorization を実際に
    // 消費した tx hash が異なりうる。旧 hash の不成立が 30 分の回復不能へ波及するのを断つため、
    // その場合だけ署名 nonce の AuthorizationUsed event から実行 tx を再解決する。
    // 署名が使われうる時刻 (facilitator が受け付ける有効窓の上限 20 分 + 時計のずれの余裕) に絞れるようにする
    // (RPC の範囲制限)。
    // その小分けの探索 (1 回で最大 60 回の RPC) は、始める前に署名つきの照会の予算を通す (2026-12 の監査 R2-H-05・
    // relay status の署名つきの照会と同じ鍵 = lib/relay/statusLookupBudget.ts の 'signed')。自分の署名を
    // cancelAuthorization で使用済みにすれば、同じ本文の送り直しで毎回この探索を起こせるため。facilitator がこの署名を
    // 送った記録 (idem の hash) が残っているあいだは、別の予算 ('relayed') を使う (置き換え・先回りの後の復旧を、
    // 使用済みにした署名による 'signed' の予算の使い切りで止めない)。断られたら finder は元のエラーを投げ、下の catch で
    // indeterminate に戻る (探索を足す前と同じ応答)。KV が無い・予算の往復が失敗か遅いときは探す (関門の fail-open)。
    const txHash = await findAuthorizationUsedTransactionHash(chainId, token, params.from, nonce, {
      validAfter: params.validAfter,
      validBefore: params.validBefore,
      maxWindowSec: AUTHORIZATION_LOOKUP_WINDOW_SEC,
      allowNarrowSearch: async () => {
        const allowed = await claimNonceLookupNarrowSearch(
          chainId,
          params.from,
          nonce,
          idem.state === 'hash' ? 'relayed' : 'signed',
        );
        searchRefused = !allowed;
        return allowed;
      },
    });
    if (
      !txHash ||
      !(await receiptMatchesSettlementOrFalse(
        chainId,
        txHash,
        forwarder,
        params.from,
        nonce,
        params.merchant,
        params.merchantValue,
        params.feeReceiver,
        params.feeValue,
      ))
    ) {
      return { ...base, state: 'indeterminate' };
    }
    return { ...base, state: 'settled', txHash };
  } catch (error) {
    // status の KV/RPC/receipt 障害は payment の真実を変えない。既存 verify/settle の応答や
    // 呼出元の本処理へ波及させず、read-only 回復だけを indeterminate として再試行可能に保つ。
    // 関門が断ったときは、Sentry に送らず log にだけ残す (理由は app/api/relay/jpyc/status/route.ts の catch と
    // 同じ・呼び出し元の route はどれも checkFacilitatorStatusRateLimit を通る)。
    if (searchRefused) logger.record('x402.facilitator.status.search_refused', { chainId, error });
    else logger.warn('x402.facilitator.status.indeterminate', { chainId, error });
    return { ...base, state: 'indeterminate' };
  }
}

export type FacilitatorReservationMatch = 'matched' | 'unmatched';

export type FacilitatorReservationStatus =
  | (Extract<FacilitatorPaymentStatus, { ok: true }> & {
      reservation: FacilitatorReservationMatch;
    })
  | Extract<FacilitatorPaymentStatus, { ok: false }>;

// 本文に reservationToken があるときの status。本文の形・チェーン・fee・署名を token なしと同じに確かめた後、
// オンチェーンの解決より先に、この token の記録を照合する (x402-jpyc-gateway の依頼: matched の場面で冪等の
// 記録・authorizationState・実行した取引の探索を読まずに済ませ、速く・失敗しうる読み取りを減らす)。
// matched の条件: 署名済みの本文から求めた支払い (chainId・from・nonce) の記録が、この token のもので、
// 記録した取引のレシートが成功し (hash も一致)、その中にこの nonce に結びついた Settled がある。そのときは
// state を settled、txHash を記録した取引にする。それ以外 (記録がない・token が違う・別の取引で確定・revert・
// 未確定・30 分の期限切れ・KV や RPC の失敗) は token なしと同じ解決の答えに reservation: 'unmatched' を付ける
// (回答を渡さない側に倒す)。どちらの順でも答えは同じで、変わるのは読む順と回数だけ。
export async function resolveFacilitatorReservationStatus(
  raw: unknown,
  reservationToken: unknown,
): Promise<FacilitatorReservationStatus> {
  const validated = await validateStatusRequest(raw);
  if (!validated.ok) return validated;
  const { ctx } = validated;

  const txHash = await boundSettlementTxHash(ctx, reservationToken);
  if (txHash !== null) {
    return { ...ctx.base, state: 'settled', txHash, reservation: 'matched' };
  }
  const status = await resolveValidatedPaymentStatus(ctx);
  return { ...status, reservation: 'unmatched' };
}

// この token の settle が送った取引で決済されていれば、その取引の hash を返す (なければ null)。
// 呼ぶのは validateStatusRequest が本文の署名・fee を確かめた後だけ。
async function boundSettlementTxHash(
  { chainId, params, forwarder, nonce }: StatusRequestContext,
  reservationToken: unknown,
): Promise<Hex | null> {
  if (typeof reservationToken !== 'string' || reservationToken.length === 0) return null;

  // 記録の KV が読めないときは unmatched (渡さない側) に倒し、問い合わせ自体は 200 で返す。
  // 呼出側は数秒おいて聞き直せるので、ここでは観測のログだけ残す。
  const binding = await readSettleBinding({ chainId, from: params.from, nonce });
  if (binding.state === 'unavailable') {
    logger.warn('x402.facilitator.status.binding_unavailable', { chainId });
    return null;
  }
  if (binding.state !== 'found') return null;
  if (!settleBindingTokenMatches(binding.token, reservationToken)) return null;

  const matches = await receiptMatchesSettlementOrFalse(
    chainId,
    binding.txHash,
    forwarder,
    params.from,
    nonce,
    params.merchant,
    params.merchantValue,
    params.feeReceiver,
    params.feeValue,
    true,
  );
  return matches ? binding.txHash : null;
}
