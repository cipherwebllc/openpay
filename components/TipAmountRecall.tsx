'use client';

import { useLayoutEffect } from 'react';
import type { Address } from 'viem';
import type { BatchPaymentParams } from '@/lib/batchTransferCalls';
import { findUnsettledTipAmount } from '@/lib/circleRecheck';
import { hasAnyResumeState } from '@/lib/crossChain/resumePresence';

/**
 * 結果の分からない USDC ガスレスのチップがこの端末にあれば、その額を親に知らせる。何も表示しない。mount したときに 1 回だけ調べる
 * (例外は safeDynamic が受け止める)。
 * 額は URL に無く、開き直すと先頭のボタンに戻るので、選び直さないと「確認中」の案内が出ない (hooks/useCircleRecheck はいまの
 * 額だけを調べる)。
 */
export function TipAmountRecall(props: {
  chainId: number;
  sender: Address;
  amounts: readonly string[];
  decimals: number;
  paymentOf: (amountWei: bigint) => BatchPaymentParams;
  onFound: (amount: string) => void;
}) {
  // layout effect: 画面に出たときには選び終えている (出てから選ぶと、その間に押した額を上書きする)。
  useLayoutEffect(() => {
    const { chainId, sender, amounts, decimals, paymentOf, onFound } = props;
    // 選んだ額の中断した別チェーン払いが、お客様が額に触れる前に画面を止める・続きの署名を求めるのを避ける。
    if (hasAnyResumeState(sender)) return;
    const amount = findUnsettledTipAmount(chainId, sender, amounts, decimals, paymentOf);
    if (amount) onFound(amount);
    // 額・見積もりが後から変わっても調べ直さない (口座・チェーンが替わったときは、親が key で作り直す)。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}
