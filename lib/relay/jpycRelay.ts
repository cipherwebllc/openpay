// JPYC EIP-3009 relay のオーケストレーション (依存注入で I/O を外出しした純ロジック)。
// /api/relay/jpyc route が実依存 (viem balanceOf / Gelato REST fetch / KV rate-limit) を注入し、
// このコアが「検証 → 署名 recover==from → 残高 → rate-limit → submit → poll」を順に実行する。
// I/O を inject することで viem/fetch を mock せず unit test で全分岐を担保できる。
//
// 背景: memory:jpyc-eip3009 (Polygon は Gelato sponsoredCall、Kaia は自前 relayer)。

import { getAddress, type Address, type Hex } from 'viem';
import { logger } from '@/lib/logger';
import { relayBroadcast } from './relayBroadcast';
import { recheckRevertedAuthorization } from './revertRecheck';
import type { RelayResult, RelayTaskOutcome } from './relayTypes';
import {
  encodeTransferWithAuthorizationCalldata,
  isSplittableSignature,
  recoverTransferAuthorizationSigner,
  validateAuthorization,
  type Eip3009Authorization,
} from '@/lib/jpycEip3009';
import type {
  BudgetCheckResult,
  GasBudgetRefundToken,
} from '@/lib/relay/relayGuards';

export type { RelayResult, RelayTaskOutcome } from './relayTypes';

export type RelayInput = {
  chainId: number;
  auth: Eip3009Authorization;
  signature: Hex;
  // rate-limit 用の識別子 (from は auth.from、ip は呼出元 IP prefix 等)。
  rateLimitKeys: string[];
};

export type RelayDeps = {
  nowSec: () => number;
  maxValue: bigint;
  // chainId → JPYC contract address。未対応 chain は null。
  jpycAddressFor: (chainId: number) => Address | null;
  // 残高照会 (viem balanceOf)。
  getBalance: (
    chainId: number,
    token: Address,
    owner: Address,
  ) => Promise<bigint>;
  // rate-limit。許可なら true。
  checkRateLimit: (keys: string[]) => Promise<boolean>;
  // (任意) 日次グローバル予算 (circuit breaker)。Sybil が fresh EOA を量産して relayer の POL を
  // 枯渇させる griefing を、chain 日次の relay 件数上限で止める。返り値:
  //   allowed  = 予算内で relay を許可するか (fail-open: KV 障害でも true)。
  //   consumed = カウンタを実際に INCR して 1 枠を消費したか (KV INCR 失敗の fail-open allow では
  //              false)。consumed=true なら、INCR した UTC 日付込み refundToken も返す。
  //              consumed=false の枠は後で refundGasBudget (DECR) してはならない — INCR していない
  //              枠を DECR するとカウンタが負に振れて余剰許容枠を与えてしまう (CDX-5)。
  // 未提供ならスキップ。alpha は可用性優先、mainnet は fail-closed 寄りに要見直し。
  checkGasBudget?: (
    chainId: number,
  ) => Promise<BudgetCheckResult<GasBudgetRefundToken>>;
  // (任意) checkGasBudget で実際に消費した (consumed=true) 日次枠を 1 戻す。tx が 1 件も broadcast
  // されなかったことが確実な失敗 ((a) submit throw / (b) poll 'error') でのみ呼び、RPC 不安定日に
  // 正当決済が daily_budget_exceeded で 503 になるのを防ぐ。check が返した token でのみ呼ぶ。
  refundGasBudget?: (refundToken: GasBudgetRefundToken) => Promise<void>;
  // (任意) authorization が既にチェーン上で使用済か (JPYC authorizationState)。true なら
  // submit せず pending を返す: guaranteed-revert を避けつつ、既に処理済かもしれない決済を
  // standard mode に fallback させない (二重支払い防止)。未提供ならスキップ。
  checkAuthorizationUsed?: (
    chainId: number,
    token: Address,
    from: Address,
    nonce: Hex,
  ) => Promise<boolean>;
  // (任意) relay の tx が revert した後の再確認 (第 8 回レビュー A-01・lib/relay/revertRecheck.ts)。店 (受取人) へ
  // 払う経路だけが渡す。revert の receipt のブロックに固定した authorizationState で、使用済みなら true・未使用なら
  // false・固定して読めないときは throw。渡したときは「固定して未使用」のときだけ reverted、それ以外は pending。
  // 未提供 (受取人が OpenPay 自身の利用料・CSV パス) は従来どおり reverted。
  readAuthorizationUsedAtRevert?: (
    chainId: number,
    token: Address,
    from: Address,
    nonce: Hex,
    revertTxHash: Hex,
  ) => Promise<boolean>;
  // (任意) 冪等性: 同一 (chainId,from,nonce) を 1 回だけ claim。重複 POST (network retry /
  // double-click) で二重 broadcast しないための保護。'duplicate' なら submit せず pending を返す
  // (txHash が記録済なら explorer 追跡用に同梱)。KV 設定済で応答不確定なら duplicate に倒す
  // (fail-safe)・KV 未設定のみ first。最終防壁は on-chain _authorizationStates。
  claimIdempotency?: (
    chainId: number,
    from: Address,
    nonce: Hex,
  ) => Promise<{ status: 'first' } | { status: 'duplicate'; txHash: Hex | null }>;
  // (任意) claim 済 authorization に broadcast 済 txHash を記録 (response-loss 後の重複 POST が
  // explorer で追跡できるように)。success/reverted/pending で hash が判れば呼ぶ。
  recordRelayHash?: (
    chainId: number,
    from: Address,
    nonce: Hex,
    txHash: Hex,
  ) => Promise<void>;
  // (任意) claim を解放。broadcast "前" の失敗 (relay_error) 時に呼び、正当な再試行を idem TTL
  // (30分) 待たせない (false tombstone 防止)。tx は出ていないので解放は安全。
  releaseIdempotency?: (
    chainId: number,
    from: Address,
    nonce: Hex,
  ) => Promise<void>;
  // Gelato sponsoredCall (REST)。taskId を返す。
  submitSponsoredCall: (
    chainId: number,
    target: Address,
    data: Hex,
  ) => Promise<{ taskId: string }>;
  // taskId を最終状態まで poll する (route 側で timeout/sleep を内包)。
  pollTask: (taskId: string) => Promise<RelayTaskOutcome>;
};

export async function relayJpycAuthorization(
  input: RelayInput,
  deps: RelayDeps,
): Promise<RelayResult> {
  const { chainId, auth, signature } = input;

  // 1. 対応 chain か (= JPYC address が解決できるか)。
  const jpyc = deps.jpycAddressFor(chainId);
  if (!jpyc) {
    return {
      kind: 'rejected',
      httpStatus: 400,
      reason: 'unsupported_chain',
    };
  }

  // 2. shape / 範囲検証 (value>0・期限・有効窓・上限・nonce 形式)。
  const v = validateAuthorization(auth, deps.nowSec(), {
    maxValue: deps.maxValue,
  });
  if (!v.ok) {
    return { kind: 'rejected', httpStatus: 400, reason: v.reason };
  }

  // 3. 署名 recover == from (無効署名で relay 枠を浪費しない)。
  // 先に署名の形 (65 byte = 0x + 130 文字) を確かめる。viem の recover は 1 文字欠けた署名 (0x + 129 文字) も
  // 受け付けて from を返すことがあり、そのまま進むと relayBroadcast の encodeCalldata (splitSignature) が冪等の claim と
  // 日次予算の確保の後で throw する。claim と予算の枠が戻らないまま 500 になる波及を、claim / rate-limit / 予算より
  // 前のここで断つ。応答は recover が署名を読めないときと同じ (新しいコードを足さない)。
  if (!isSplittableSignature(signature)) {
    return { kind: 'rejected', httpStatus: 400, reason: 'signature_invalid' };
  }
  let signer: Address;
  try {
    signer = await recoverTransferAuthorizationSigner(
      auth,
      chainId,
      jpyc,
      signature,
    );
  } catch {
    return { kind: 'rejected', httpStatus: 400, reason: 'signature_invalid' };
  }
  if (getAddress(signer) !== getAddress(auth.from)) {
    return { kind: 'rejected', httpStatus: 400, reason: 'signature_mismatch' };
  }

  // 4. 残高事前確認 (revert する tx を relay して枠を浪費しない)。
  // RPC 例外は recover 経路 (verifyForwarderSettle) と同じ構造化 503 に正規化する。握らずに
  // 投げると route が非 JSON 500 になり、client が「応答不明」と判定して曖昧 latch (standard
  // fallback も再署名も不可) に閉じ込められる波及を断つ。claim / rate-limit / 予算 / submit の
  // いずれよりも前の read なので、tx は出ておらず fallback は安全。応答には理由コードだけを返し、
  // 例外は運営の観測用に warn (Sentry) へ残す (握った RPC 障害が無音になるのを防ぐ)。
  let balance: bigint;
  try {
    balance = await deps.getBalance(chainId, jpyc, auth.from);
  } catch (error) {
    logger.warn('relay.jpyc.preflight_unavailable', {
      chainId,
      step: 'balanceOf',
      error,
    });
    return { kind: 'rejected', httpStatus: 503, reason: 'preflight_unavailable' };
  }
  if (balance < auth.value) {
    return { kind: 'rejected', httpStatus: 400, reason: 'insufficient_balance' };
  }

  // 5.5 authorization 既使用チェック (任意)。使用済なら submit は確実に revert する。
  // ここで pending を返すことで gas を浪費せず、かつ「既に処理済かもしれない決済」を
  // standard へ fallback させない (二重支払い防止)。
  if (deps.checkAuthorizationUsed) {
    let used: boolean;
    try {
      used = await deps.checkAuthorizationUsed(
        chainId,
        jpyc,
        auth.from,
        auth.nonce,
      );
    } catch (error) {
      // 残高 read と同じく broadcast 前の read だけを正規化する (recoverViaForwarder と同形)。
      logger.warn('relay.jpyc.preflight_unavailable', {
        chainId,
        step: 'authorizationState',
        error,
      });
      return { kind: 'rejected', httpStatus: 503, reason: 'preflight_unavailable' };
    }
    if (used) return { kind: 'pending' };
  }

  const result = await relayBroadcast({
    chainId,
    from: auth.from,
    nonce: auth.nonce,
    rateLimitKeys: input.rateLimitKeys,
    encodeCalldata: () => encodeTransferWithAuthorizationCalldata(auth, signature),
    submit: (data) => deps.submitSponsoredCall(chainId, jpyc, data),
  }, deps);

  // 6. relay の tx が revert したときだけ、同じ authorization が別の tx で使われていないかを revert のブロックに
  // 固定して読み直す (固定して未使用なら reverted・それ以外は pending。readAuthorizationUsedAtRevert を渡した
  // 店宛ての経路だけ。lib/relay/revertRecheck.ts)。
  return recheckRevertedAuthorization(
    result,
    { chainId, token: jpyc, from: auth.from, nonce: auth.nonce, logPrefix: 'relay.jpyc' },
    deps.readAuthorizationUsedAtRevert,
  );
}
