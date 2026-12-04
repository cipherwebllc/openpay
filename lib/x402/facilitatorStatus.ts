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
import { buildForwarderNonce } from '@/lib/relay/forwarderIntent';
import { recoverReceiveWithAuthorizationSigner } from '@/lib/relay/forwarderSettle';
import { feeReceiverFor } from '@/lib/relay/forwarderSettleService';
import { AUTHORIZATION_LOOKUP_WINDOW_SEC } from '@/lib/relay/validityWindow';
import { readIdempotency } from '@/lib/relay/relayGuards';
import { claimNonceLookupNarrowSearch } from '@/lib/relay/statusLookupBudget';
import { parseFacilitatorRequest } from '@/lib/x402/facilitatorSettle';
import { hasMatchingForwarderSettlement } from '@/lib/relay/settlementReceipt';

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
): Promise<boolean> {
  const chain = chainObjectForId(chainId);
  if (!chain) return false;
  const client = createPublicClient({
    chain,
    transport: transportForChain(chainId),
  });
  const receipt = await client.getTransactionReceipt({ hash: txHash });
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
    );
  } catch {
    return false;
  }
}

export async function resolveFacilitatorPaymentStatus(
  raw: unknown,
): Promise<FacilitatorPaymentStatus> {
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
      allowNarrowSearch: () =>
        claimNonceLookupNarrowSearch(chainId, params.from, nonce, idem.state === 'hash' ? 'relayed' : 'signed'),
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
    logger.warn('x402.facilitator.status.indeterminate', {
      chainId,
      error,
    });
    return { ...base, state: 'indeterminate' };
  }
}
