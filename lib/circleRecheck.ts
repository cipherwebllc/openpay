// 画面の内容で前に送った USDC ガスレスの支払いのうち、結果を確かめ直すべきものがあるか。記録があるときだけ、
// hooks/useCircleRecheck と components/TipAmountRecall から遅延読み込みする。

import { parseUnits, type Address } from 'viem';
import { circlePaymentHash, type BatchPaymentParams } from './batchTransferCalls';
import { computePaymentHash, findUnsettled } from './circlePending';
import { exceedsTokenPrecision } from './url';

/** localStorage を読めなければ throw。 */
export function hasUnsettledCirclePayment(
  chainId: number,
  sender: Address,
  params: BatchPaymentParams,
): boolean {
  const callHash = circlePaymentHash(params, computePaymentHash);
  return findUnsettled({ chainId, sender, callHash, now: Date.now() }) !== undefined;
}

/** チップの額の候補のうち、結果の分からないもの (複数あれば、記録が最後に変わったもの)。無ければ undefined。localStorage を読めなければ throw。 */
export function findUnsettledTipAmount(
  chainId: number,
  sender: Address,
  amounts: readonly string[],
  decimals: number,
  paymentOf: (amountWei: bigint) => BatchPaymentParams,
): string | undefined {
  let latest: { amount: string; updatedAt: number } | undefined;
  for (const amount of amounts) {
    // token の桁に収まらない額は送れない (hooks/useTipAmount)。丸めた額で探さない。
    if (exceedsTokenPrecision(amount, decimals)) continue;
    const callHash = circlePaymentHash(paymentOf(parseUnits(amount, decimals)), computePaymentHash);
    const found = findUnsettled({ chainId, sender, callHash, now: Date.now() });
    if (found && found.updatedAt > (latest?.updatedAt ?? 0)) latest = { amount, updatedAt: found.updatedAt };
  }
  return latest?.amount;
}
