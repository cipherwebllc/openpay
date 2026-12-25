// ガスレスの支払い 1 回ぶんの中身 (useBatchPayment の mutate の引数) と、そこから組む送金・見分ける hash。
// 送るとき (hooks/useBatchPayment) と、前に送った支払いを探すとき (lib/circleRecheck) が同じものを使う。

import { encodeFunctionData, erc20Abi, keccak256, toHex, type Address, type Hex } from 'viem';

export type BatchPaymentParams = {
  tokenAddress: Address;
  merchant: Address;
  merchantAmount: bigint;
  feeReceiver: Address;
  // OpenPay 利用手数料 (サービス料) のみ。alpha / 将来とも 0n。
  feeAmount: bigint;
  // ネットワーク手数料の立替回収分 (JPYC sponsorship のみ > 0)。feeReceiver への on-chain
  // transfer は feeAmount + gasReimbursement の合算。erc20 / circle は paymaster が顧客から
  // 直接徴収するため 0。sponsorship 収支突合 (reconcileSponsorshipGas) もこの値で行う。
  gasReimbursement?: bigint;
  // --- 履歴 / KV log の会計記録用 (on-chain transfer には影響しない) ---
  // 売上総額 (gross・請求額)。GMV 集計の基礎として log に残す。
  saleAmount?: bigint;
  // ネットワーク手数料相当額 (非 circle の gasless 経路の記録値・raw)。circle は receipt 由来の
  // circlePaymasterNetUsdc を検証ステータス付きで使うため未指定 (表示/集計側で coalesce)。
  networkFeeEquivalent?: bigint;
  // 主受取人 (merchant) に加えて、追加の受取人 N 人へ同一トークンを transfer。
  // calcSplitBreakdown が計算した primary 以外の entries を渡す想定。
  // 各 amount > 0 を assertion (split で 0 になる極小ケースは UI 側で弾く前提)。
  extraRecipients?: ReadonlyArray<{ to: Address; amount: bigint }>;
  // --- Circle Paymaster (USDC ガスレス) 経路用 (provider==='circle' のときのみ) ---
  // permit allowance の上限 (gas 実費 + per-chain surcharge を賄う額)。useGasQuoteCircle
  // (chunk5) が算定して渡す。Circle 経路で未指定なら送信を拒否する (過少 → AA revert、
  // 過大 → 過剰 allowance のため、必ず quote 由来の確定値を要求する)。
  circlePermitAmount?: bigint;
  // ガス代の負担と、分け方の割合 (主受取人以外)。送金の中身には使わない: ガス代がお店の負担のとき、着金の額は見積もりで動くので、
  // 同じ支払いかを請求額 (saleAmount) と割合で見分ける (lib/circlePending の computePaymentHash)。
  gasMode?: 'customer' | 'merchant';
  splits?: ReadonlyArray<{ to: Address; percent: number }>;
  // 請求の見出し (注文番号など)。同じ店・同じ額の別の請求と見分ける。hash に入れるだけで、そのままの形では保存も送信もしない。
  billRef?: string;
  // 保存した記録から戻した中身だけが持つ、見出しの hash (billHashOf)。
  billHash?: Hex;
  // 1 回の「支払う」操作で固定の冪等試行 ID (retry で不変)。未指定なら mutationFn が
  // 採番する (同一試行内の crash recovery は callHash スキャンで担保される)。
  paymentAttemptId?: string;
  // true なら、前に送った USDC ガスレスの支払いの結果を確かめるだけ。確かめる支払いが無くても、新しい支払いは始めない。
  recoverOnly?: boolean;
  // true なら、着金の額が分からない (ガス代がお店の負担で、読み込み直した後に、見積もりが無いか請求額を超えたまま確かめ直した)。推測の額を記録しない。
  amountUnknown?: boolean;
};

// merchant (+split +fee) への ERC20 transfer calls を組む。両 provider で共有。
// 空 batch (何も transfer しない) は弾く (gas だけ払う UserOp / account error を防ぐ)。
export function buildTransferCalls(
  params: BatchPaymentParams,
): Array<{ to: Address; data: Hex }> {
  const transfer = (to: Address, amount: bigint) => ({
    to: params.tokenAddress,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer' as const,
      args: [to, amount],
    }),
  });
  const calls: Array<{ to: Address; data: Hex }> = [];
  if (params.merchantAmount > 0n) {
    calls.push(transfer(params.merchant, params.merchantAmount));
  }
  for (const r of params.extraRecipients ?? []) {
    if (r.amount <= 0n) {
      throw new Error(
        `split 受取人 ${r.to} の配分額が 0 です (UI 側で防がれているはず)`,
      );
    }
    calls.push(transfer(r.to, r.amount));
  }
  // feeReceiver へは 利用手数料 (サービス料・0) + gas 立替回収 (JPYC sponsorship のみ) を
  // 1 件に合算して送る。erc20 / circle は gasReimbursement=0 のため transfer は載らない。
  const feeReceiverTotal = params.feeAmount + (params.gasReimbursement ?? 0n);
  if (feeReceiverTotal > 0n) {
    calls.push(transfer(params.feeReceiver, feeReceiverTotal));
  }
  if (calls.length === 0) {
    throw new Error('送金額が 0 です。金額を入力してください。');
  }
  return calls;
}

// 同じ支払いかを見分ける hash。お店の負担のときは送金の中身を使わないので、送金を組まない (見積もりが請求額を超えて着金が 0 に
// なると組めないが、前に送った支払いは確かめられる)。
export function circlePaymentHash(
  params: BatchPaymentParams,
  computePaymentHash: typeof import('@/lib/circlePending').computePaymentHash,
): Hex {
  const byBill = params.gasMode === 'merchant' && params.saleAmount !== undefined;
  return computePaymentHash(byBill ? [] : buildTransferCalls(params), params);
}

/** 請求の見出しの hash。見出しが無ければ (空白だけも) null。記録に残るので、作り方を変えない (変えると、前の版で送った支払いが、
 * 同じ請求でも別の請求に見える)。 */
export function billHashOf({ billRef, billHash }: Pick<BatchPaymentParams, 'billRef' | 'billHash'>): Hex | null {
  return billHash ?? (billRef?.trim() ? keccak256(toHex(billRef)) : null);
}
