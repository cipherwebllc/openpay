// 画面の内容で前に送った USDC ガスレスの支払いのうち、結果を確かめ直すべきものがあるか。記録があるときだけ、
// hooks/useCircleRecheck が遅延読み込みする。

import type { Address } from 'viem';
import { circlePaymentHash, type BatchPaymentParams } from './batchTransferCalls';
import { computePaymentHash, findUnsettled } from './circlePending';

/** localStorage を読めなければ throw。 */
export function hasUnsettledCirclePayment(
  chainId: number,
  sender: Address,
  params: BatchPaymentParams,
): boolean {
  const callHash = circlePaymentHash(params, computePaymentHash);
  return findUnsettled({ chainId, sender, callHash, now: Date.now() }) !== undefined;
}
