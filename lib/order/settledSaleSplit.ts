// forwarder の Settled (着金額と利用料) から、お客様が払った注文の額・負担者を料金の式で出す純関数。お店の端末の履歴
// (lib/orderFeedHistory.ts・client) と、受注の登録 (app/api/order/notify・server) が共有する。
// 'use client' の module (lib/history など) を import しない: server の route がその export を呼ぶと、build も vitest も通るのに
// 本番の実行時だけ例外になり、入金済みの注文の保存を巻き込む (柵: tests/app/api/routeClientBoundary.test.ts)。

import { env } from '../env';
import type { GasMode } from '../fee';
import { mobileOrderFeeValue } from '../mobileOrderFee';
import { recoverFeeValue } from '../relay/recoverFee';

/** 経路で変わる欄 (負担者・利用料・売上総額・ネットワーク手数料相当額)。 */
export type OrderSaleSplit = {
  gasMode: GasMode | null;
  feeAmount: bigint | null;
  saleAmount: bigint | null;
  networkFeeEquivalent: bigint | null;
};

const UNKNOWN_SPLIT: OrderSaleSplit = {
  gasMode: null,
  feeAmount: null,
  saleAmount: null,
  networkFeeEquivalent: null,
};

/** 経路の候補が 2 つ以上あるとき: どの候補でも同じ欄だけを残し、候補で変わる欄は null にする。 */
function sharedSplit([first, ...rest]: readonly [OrderSaleSplit, ...OrderSaleSplit[]]): OrderSaleSplit {
  const shared = <K extends keyof OrderSaleSplit>(key: K): OrderSaleSplit[K] | null =>
    rest.every((s) => s[key] === first[key]) ? first[key] : null;
  return {
    gasMode: shared('gasMode'),
    feeAmount: shared('feeAmount'),
    saleAmount: shared('saleAmount'),
    networkFeeEquivalent: shared('networkFeeEquivalent'),
  };
}

/**
 * forwarder の Settled (着金額 amount・利用料 feeValue) から、経路で変わる欄を決める。feeValue が、払った側の式
 * (hooks/useRelayGaslessSnapshot.ts: feeKind ありはモバイル注文の利用料・無しは回収) にちょうど合うかで経路を決める。
 *   - 利用料の flag が ON の build: 受注フィードの注文はモバイル注文の画面を通り、画面は必ず feeKind を付ける (払った側の行は
 *     利用料の欄に F)。よって利用料の式を先に見て、1 つでも合えば回収の式は候補にしない。利用料の式の 2 つ以上に合うとき
 *     (事前 3% のお店が負担とお客様が負担が、1,100 wei 以下の額で重なる) は、どちらでも同じ欄だけを埋める。利用料の式に
 *     合わず回収の式に合えば回収。どれにも合わなければ 4 欄とも null (推測で売上総額を作らない)。
 *     限界: feeKind の無い手作りの /checkout の URL の回収が、利用料の式にも合う額 (回収 1% の build の店頭 1%・回収 3% の
 *     build の事前 3%・額がフロアと同じ) だと、利用料として書く (払った側は利用料 0・ネットワーク手数料相当額 F)。
 *   - 利用料の flag が OFF の build: 回収の式に合えば回収・合わなければ 4 欄とも null。
 */
export function settledSaleSplit(amount: bigint, feeValue: bigint, chainId: number): OrderSaleSplit {
  const gross = amount + feeValue;
  // ガス相当額の回収 (feeKind の無い会計・利用料の flag が OFF の build)。/checkout の回収はお店の負担に固定
  // (lib/paymentMoney.ts の effectiveGasMode)。払った側はネットワーク手数料相当額の欄に入れ、利用料は 0。
  const recover: OrderSaleSplit | null =
    feeValue === recoverFeeValue(gross, 'merchant', chainId)
      ? { gasMode: 'merchant', feeAmount: 0n, saleAmount: gross, networkFeeEquivalent: feeValue }
      : null;
  if (!env.enableMobileOrderFee) return recover ?? UNKNOWN_SPLIT;
  // モバイル注文の利用料 (lib/mobileOrderFee.ts・払う額の一律 %)。
  const mobile: OrderSaleSplit[] = [];
  // お店が負担 (storefront 1%・preorder 3%): 利用料 = 注文額 (= 着金額 + 利用料) の %。
  for (const kind of ['storefront', 'preorder'] as const) {
    if (feeValue === mobileOrderFeeValue(gross, kind)) {
      mobile.push({ gasMode: 'merchant', feeAmount: feeValue, saleAmount: gross, networkFeeEquivalent: null });
    }
  }
  // お客様が負担 (preorder・feePayer=customer): 利用料 = 注文額 (= 着金額) の 3%。
  if (feeValue === mobileOrderFeeValue(amount, 'preorder')) {
    mobile.push({ gasMode: 'customer', feeAmount: feeValue, saleAmount: amount, networkFeeEquivalent: null });
  }
  const [first, ...rest] = mobile;
  if (first) return sharedSplit([first, ...rest]);
  return recover ?? UNKNOWN_SPLIT;
}
