'use client';

// PaymentForm / CheckoutForm の決済結果を LocalStorage 履歴に append する責務を
// 集約する hook。 useBatchPayment (gasless) と useStandardPayment (通常決済)
// の 5 つの状態遷移 — gasless success/revert/error、standard success、
// merchant-error、fee-error — を 1 箇所で観測する。
//
// 重複対策は lib/history.ts 側 (id dedupe) に任せ、ここでは StrictMode の
// 二重 effect / react-query onSuccess 再呼出を素朴に許容する。
//
// 履歴の行は /history に「受取」として出て、集計・会計 CSV に入る。払った側のブラウザが書くのは、受取先が自分の
// とき (paidToSelf) だけ。他店への支払いは「支払い」の控え (saveReceiptFor) だけを残す (お店の側の行は、お店の端末が
// 書く: lib/storeDeviceSaleHistory・lib/orderFeedHistoryRecorder)。控えは paidToSelf の外で、書く条件を変えない。

import { useEffect, useMemo, useRef } from 'react';
import type { Address, Hex } from 'viem';
import {
  appendHistory,
  buildHistoryEntry,
  type CircleVerification,
  type HistoryEntry,
  type HistoryLineItem,
  type HistoryProvider,
} from '@/lib/history';
import {
  appendPayerReceipt,
  payerReceiptFromHistoryEntry,
} from '@/lib/payerReceipt';
import type { GasMode, PayMode } from '@/lib/fee';
import type { ChainSlug } from '@/lib/chains';
import type { TokenSymbol } from '@/lib/tokens';
import type { TaxCategory } from '@/lib/tax';

export type AppendPaymentHistoryCtx = {
  chainId: number;
  chainSlug: ChainSlug;
  asset: TokenSymbol;
  tokenAddress: Address;
  payMode: PayMode;
  gasMode: GasMode | null;
  merchant: Address;
  merchantAmount: bigint;
  customer: Address | undefined;
  feeReceiver: Address;
  /** OpenPay 利用手数料 (サービス料) のみ。alpha / 将来とも 0n。 */
  feeAmount: bigint;
  /** 売上総額 (gross・請求額)。手数料 / ガス / split 控除前で GMV 集計の基礎。
   * sale を伴わない leg は null。 */
  saleAmount: bigint | null;
  /** ネットワーク手数料相当額 (非 circle の gasless 経路)。standard / circle は null
   * (circle は result 由来の circlePaymasterNetUsdc を使う)。 */
  networkFeeEquivalent: bigint | null;
  /** 店舗名。/pay の URL の store (任意) から流す。無ければ ''。会計 CSV の取引先にも使われる。 */
  storeName: string;
  /** 顧客控えだけに出す店名 (/checkout の store)。店舗側履歴の storeName (= 会計 CSV の取引先) は変えない。 */
  receiptMerchantName?: string | null;
  note: string;
  /** 異通貨建て決済の anchor (FX 換算 QR のみ非 null)。元の価格建て金額 (人間可読)・
   *  建てトークン・適用 FX レート。通常決済は省略 (= null)。全 sale leg 横断で同一値。 */
  anchorAmount?: string | null;
  anchorSymbol?: TokenSymbol | null;
  fxRateUsdcJpy?: string | null;
  /** v5 記帳補助メタ (商品名/メモ/税率/税区分/管理番号/売上明細)。sale leg のみ記録。
   *  手数料徴収 leg (standard-fee) には付けない (anchor と同じ「sale だけ」規約)。 */
  productName?: string | null;
  memo?: string | null;
  taxRate?: number | null;
  taxCategory?: TaxCategory | null;
  receiptNo?: string | null;
  /** 顧客控えだけに保存する注文束縛キー。店舗履歴の receiptNo とは独立。 */
  orderId?: string;
  /** 店舗のインボイス登録番号 (URL の inv)。顧客控えだけに保存する (店舗履歴の schema は変えない)。 */
  invoiceNo?: string | null;
  lineItems?: HistoryLineItem[] | null;
  /** 顧客向け電子レシート (PayerReceipt) を保存する際の発生元 route / locale。
   *  sale 成功 leg のみで使用。store 側 HistoryEntry には影響しない (受領控え専用)。 */
  sourceRoute?: string;
  locale?: string;
};

// その行の支払いの売上の受取先 (c.merchant) が、払った人 (c.customer) と同じアドレスか (大文字小文字を無視)。
// 払った人が分からない (未接続) ときは「自分ではない」。渡すのは、その行を書くのに使う ctx (別の intent の確定は
// その intent の ctx)。手数料の leg (standard-fee) も、行の merchant 欄 (= feeReceiver) ではなく同じ ctx で決める。
function paidToSelf(c: AppendPaymentHistoryCtx): boolean {
  return !!c.customer && c.customer.toLowerCase() === c.merchant.toLowerCase();
}

// sale 成功 leg の HistoryEntry から顧客向け電子レシート (PayerReceipt) を保存する。
// dedupe (receiptId = txHash || userOpHash) は payerReceipt 側が担保。
function saveReceiptFor(entry: HistoryEntry, ctx: AppendPaymentHistoryCtx): void {
  appendPayerReceipt(
    payerReceiptFromHistoryEntry(entry, {
      sourceRoute: ctx.sourceRoute,
      locale: ctx.locale,
      orderId: ctx.orderId,
      merchantName: ctx.receiptMerchantName,
      invoiceNo: ctx.invoiceNo,
    }),
  );
}

// submit 時点で固定したい amount field のみを抜き出した snapshot。tx 完了前に
// 親コンポーネントの state (gas quote refetch / variable amount 編集) が変動しても、
// 履歴 entry には mutate() 呼出時の値を記録するために使う。
type SubmittedAmounts = {
  merchantAmount: bigint;
  feeAmount: bigint;
  // standard / gasless とも、呼出側が商品小計 (gross) を確定できる経路では設定する。
  // 未設定の旧呼出側は standard なら merchantAmount+feeAmount、gasless なら ctx へ fallback。
  saleAmount?: bigint | null;
  networkFeeEquivalent?: bigint | null;
};

export type GaslessSnapshot = {
  data?: {
    // relay の pending (authorizationState 既使用) では txHash 不明 → null 許容。
    txHash: Hex | null;
    // EIP-3009 relay は ERC-4337 を経由しない (userOp 無し)・Gelato は receipt block を
    // 返さないため、relay 経路では両者 null。useBatchPayment 経路は常に非 null。
    userOpHash: Hex | null;
    blockNumber: bigint | null;
    success: boolean;
    // relay 経路で broadcast 済だが未確定 (receipt timeout 等)。status='pending' で記録。
    pending?: boolean;
    // 監査次元 (useBatchPayment の BatchPaymentResult 由来)。circle 経路のみ非 null。
    provider?: HistoryProvider;
    // 払った口座 (useBatchPayment)。あれば ctx の接続先より優先する (確認を待つ間に口座が替わりうる)。
    payer?: Address;
    circlePaymasterAddress?: string;
    circlePaymasterNetUsdc?: string;
    circleVerification?: CircleVerification;
  };
  error: Error | null;
  // react-query useMutation の variables (= mutate() に渡された params)。
  // 完了時 (data/error) effect で参照することで amount drift を避ける。
  variables?: SubmittedAmounts;
  // 確定したのが、画面から最後に送った支払いとは別の Pimlico の intent か (useBatchPayment の settledOtherIntent)。
  settledOtherIntent?: boolean;
  // そのときの intent 自体の受取先・金額 (保存した params)。帰属を確かめられないときは null (useBatchPayment の recoveredIntent)。
  recoveredIntent?: RecoveredGaslessIntent | null;
};

// 別の intent の確定の、intent 自体の受取先・金額 (useBatchPayment の BatchPaymentParams のうち履歴に使う欄)。
type RecoveredGaslessIntent = {
  merchant: Address;
  merchantAmount: bigint;
  feeReceiver: Address;
  feeAmount: bigint;
  saleAmount?: bigint;
  networkFeeEquivalent?: bigint;
};

// 別の Pimlico の intent の確定 (reload の後や別の画面で「同じ送信内容を再確認」した支払い) を記録する ctx。受取先・金額は
// その intent 自体のもので、今の画面にしか無い文脈 (店名・メモ・商品名・税・管理番号・明細・注文・インボイス・控えの店名・
// FX の anchor・手数料の負担の形) は付けない (第 10 回レビュー A-1 の Codex 第 2 回 MUST 2: 店 A への支払いを店 B・注文 B と
// して残さない)。chain・token は今の画面のもの (useBatchPayment が記録の chain・token と同じと確かめたときだけ intent を渡す)、
// 顧客 (払った口座が結果にあれば、記録ではそちらを使う)・発生元の route・表示の locale も今の画面のもの。
function recoveredHistoryCtx(
  ctx: AppendPaymentHistoryCtx,
  intent: RecoveredGaslessIntent,
): AppendPaymentHistoryCtx {
  return {
    chainId: ctx.chainId,
    chainSlug: ctx.chainSlug,
    asset: ctx.asset,
    tokenAddress: ctx.tokenAddress,
    payMode: ctx.payMode,
    gasMode: null,
    merchant: intent.merchant,
    merchantAmount: intent.merchantAmount,
    customer: ctx.customer,
    feeReceiver: intent.feeReceiver,
    feeAmount: intent.feeAmount,
    saleAmount: intent.saleAmount ?? null,
    networkFeeEquivalent: intent.networkFeeEquivalent ?? null,
    storeName: '',
    note: '',
    sourceRoute: ctx.sourceRoute,
    locale: ctx.locale,
  };
}

type StandardSnapshot = {
  data?: {
    merchantTxHash: Hex;
    feeTxHash?: Hex;
    blockNumber: bigint;
    // fee tx 自身の確定 block (手数料 leg の履歴に使う・店舗送金の block とは別)。
    feeBlockNumber?: bigint;
  };
  phase: string;
  merchantTxHash?: Hex;
  feeTxHash?: Hex;
  error: Error | null;
  // useStandardPayment.lastSubmittedParams を経由。submit 時点の amount snapshot。
  lastSubmittedParams?: SubmittedAmounts | null;
  // phase が 'success' 以外でも merchant receipt 単独で取得できる block number。
  // fee-error 時の merchant 着金記録に使う。
  merchantBlockNumber?: bigint;
  // sessionStorage から receipt/fee retry 状態を復元した attempt。復元だけで新しい wallet
  // fee 操作が失敗したわけではないため、hash 無し fee-error 履歴を再生成しない判定に使う。
  restoredFromStorage?: boolean;
};

export function usePaymentHistory(
  ctx: AppendPaymentHistoryCtx,
  gasless: GaslessSnapshot,
  standard: StandardSnapshot,
): void {
  const gaslessData = gasless.data;
  const gaslessError = gasless.error;
  const gaslessVariables = gasless.variables;
  const standardData = standard.data;
  const standardPhase = standard.phase;
  const standardMerchantTxHash = standard.merchantTxHash;
  const standardFeeTxHash = standard.feeTxHash;
  const standardError = standard.error;
  const standardSubmittedParams = standard.lastSubmittedParams;
  const standardMerchantBlockNumber = standard.merchantBlockNumber;
  const standardRestoredFromStorage =
    standard.restoredFromStorage === true;
  // gasless/relay の throw 系エラーは txHash を持たないため id dedupe が効かず、ctx 変化で
  // effect が再実行されると重複 append される (Codex A2 P3)。Error オブジェクト identity で
  // 1 回に絞る (react-query は次の mutation まで同一 Error 参照を保持する)。
  const appendedErrorRef = useRef<Error | null>(null);
  // gasless の確定を記録する ctx。別の intent の確定は recoveredHistoryCtx で書き、帰属を確かめられなければ書かない (null・
  // 画面には hash が出る)。
  const gaslessSettledOtherIntent = gasless.settledOtherIntent === true;
  const recoveredIntent = gasless.recoveredIntent ?? null;
  const gaslessPayer = gaslessData?.payer;
  const gaslessCtx = useMemo(() => {
    const base = !gaslessSettledOtherIntent
      ? ctx
      : recoveredIntent
        ? recoveredHistoryCtx(ctx, recoveredIntent)
        : null;
    return base && gaslessPayer ? { ...base, customer: gaslessPayer } : base;
  }, [ctx, gaslessPayer, gaslessSettledOtherIntent, recoveredIntent]);

  // R: gas quote 30s refetch / variable-amount /pay の編集で receipt 到達時に
  //    ctx.merchantAmount / ctx.feeAmount が drift する race を回避するため、
  //    submitted snapshot (mutation.variables / lastSubmittedParams) があれば
  //    それを優先する。snapshot 不在時は ctx fallback (e.g. 旧 test 互換)。
  //    別の intent の確定では fallback も intent のもの (gaslessCtx) にする (今の画面の金額を混ぜない)。
  const gaslessAmountsCtx = gaslessCtx ?? ctx;
  const gaslessMerchantAmount =
    gaslessVariables?.merchantAmount ?? gaslessAmountsCtx.merchantAmount;
  const gaslessFeeAmount = gaslessVariables?.feeAmount ?? gaslessAmountsCtx.feeAmount;
  const gaslessSaleAmount = gaslessVariables?.saleAmount ?? gaslessAmountsCtx.saleAmount;
  const gaslessNetworkFee =
    gaslessVariables?.networkFeeEquivalent ?? gaslessAmountsCtx.networkFeeEquivalent;
  const standardMerchantAmount =
    standardSubmittedParams?.merchantAmount ?? ctx.merchantAmount;
  const standardFeeAmount =
    standardSubmittedParams?.feeAmount ?? ctx.feeAmount;
  // standard は gas 概念が無い。売上総額は submit snapshot の saleAmount (商品小計) を最優先。
  // 顧客上乗せモバイル注文では merchantAmount=商品小計・feeAmount=顧客負担手数料なので、
  // merchantAmount+feeAmount は店舗売上を過大にする。saleAmount 未送信の旧呼出側だけ従来式、
  // snapshot 自体が無い旧 test は ctx.saleAmount へ fallback する。
  const standardSaleAmount =
    standardSubmittedParams?.saleAmount ??
    (standardSubmittedParams
      ? standardSubmittedParams.merchantAmount + standardSubmittedParams.feeAmount
      : ctx.saleAmount);

  // 異通貨建ての anchor (ctx.anchor*) は各 sale leg の buildHistoryEntry で直接読む
  // (手数料徴収 leg = standard-fee は sale ではないため付けない)。

  // gasless 成功 (revert / pending 含む)。data.success===false (チェーン上 revert) は
  // status='reverted'、relay の未確定は status='pending' で記録 → Explorer で追跡可能。
  // pending かつ txHash 無し (authorizationState 既使用 = 既に処理済) は、元の submission が
  // 既に記録済のため重複記録しない。
  useEffect(() => {
    if (!gaslessData || !gaslessCtx) return;
    if (gaslessData.pending && !gaslessData.txHash) return;
    const status = gaslessData.pending
      ? ('pending' as const)
      : gaslessData.success
        ? ('success' as const)
        : ('reverted' as const);
    const entry = buildHistoryEntry({
      flow: 'batch',
      status,
      chainId: gaslessCtx.chainId,
      chainSlug: gaslessCtx.chainSlug,
      asset: gaslessCtx.asset,
      tokenAddress: gaslessCtx.tokenAddress,
      payMode: 'gasless',
      gasMode: gaslessCtx.gasMode,
      merchant: gaslessCtx.merchant,
      merchantAmount: gaslessMerchantAmount,
      customer: gaslessCtx.customer,
      feeReceiver: gaslessCtx.feeReceiver,
      feeAmount: gaslessFeeAmount,
      saleAmount: gaslessSaleAmount,
      // circle はネットワーク手数料を検証ステータス付きで circlePaymasterNetUsdc に
      // 持つため networkFeeEquivalent は null (表示/集計は networkFeeEquivalentOf が coalesce)。
      networkFeeEquivalent:
        gaslessData.provider === 'circle' ? null : gaslessNetworkFee,
      txHash: gaslessData.txHash,
      userOpHash: gaslessData.userOpHash,
      blockNumber: gaslessData.blockNumber,
      errorMessage: null,
      storeName: gaslessCtx.storeName,
      note: gaslessCtx.note,
      provider: gaslessData.provider ?? null,
      circlePaymasterAddress: gaslessData.circlePaymasterAddress ?? null,
      circlePaymasterNetUsdc: gaslessData.circlePaymasterNetUsdc ?? null,
      circleVerification: gaslessData.circleVerification ?? null,
      anchorAmount: gaslessCtx.anchorAmount ?? null,
      anchorSymbol: gaslessCtx.anchorSymbol ?? null,
      fxRateUsdcJpy: gaslessCtx.fxRateUsdcJpy ?? null,
      productName: gaslessCtx.productName ?? null,
      memo: gaslessCtx.memo ?? null,
      taxRate: gaslessCtx.taxRate ?? null,
      taxCategory: gaslessCtx.taxCategory ?? null,
      receiptNo: gaslessCtx.receiptNo ?? null,
      lineItems: gaslessCtx.lineItems ?? null,
    });
    if (paidToSelf(gaslessCtx)) appendHistory(entry);
    // 顧客向け電子レシート: 成功 / relay pending のみ控えを残す (reverted は控えない)。
    if (status !== 'reverted') saveReceiptFor(entry, gaslessCtx);
  }, [
    gaslessData,
    gaslessMerchantAmount,
    gaslessFeeAmount,
    gaslessSaleAmount,
    gaslessNetworkFee,
    gaslessCtx,
  ]);

  // gasless: throw 系エラー (paymaster reject / RPC 障害 / 残高不足 等)。
  // tx hash が無い時の dedupe 規則は buildHistoryEntry の id 生成 (秒+msg seed) に依存。
  useEffect(() => {
    if (!gaslessError) return;
    if (appendedErrorRef.current === gaslessError) return;
    appendedErrorRef.current = gaslessError;
    // 判定は印の後 (その失敗が届いたときの会計で 1 回だけ決める。後から会計が変わっても書き足さない)。
    if (!paidToSelf(ctx)) return;
    appendHistory(
      buildHistoryEntry({
        flow: 'batch',
        status: 'error',
        chainId: ctx.chainId,
        chainSlug: ctx.chainSlug,
        asset: ctx.asset,
        tokenAddress: ctx.tokenAddress,
        payMode: 'gasless',
        gasMode: ctx.gasMode,
        merchant: ctx.merchant,
        merchantAmount: gaslessMerchantAmount,
        customer: ctx.customer,
        feeReceiver: ctx.feeReceiver,
        feeAmount: gaslessFeeAmount,
        saleAmount: gaslessSaleAmount,
        // throw 系エラーは tx 未確定で provider 不明。ctx/variables が circle 経路で
        // null を渡すため、非 circle の試行値のみが入る。
        networkFeeEquivalent: gaslessNetworkFee,
        txHash: null,
        userOpHash: null,
        blockNumber: null,
        errorMessage: gaslessError.message,
        storeName: ctx.storeName,
        note: ctx.note,
        anchorAmount: ctx.anchorAmount ?? null,
        anchorSymbol: ctx.anchorSymbol ?? null,
        fxRateUsdcJpy: ctx.fxRateUsdcJpy ?? null,
        productName: ctx.productName ?? null,
        memo: ctx.memo ?? null,
        taxRate: ctx.taxRate ?? null,
        taxCategory: ctx.taxCategory ?? null,
        receiptNo: ctx.receiptNo ?? null,
        lineItems: ctx.lineItems ?? null,
      }),
    );
  }, [
    gaslessError,
    gaslessMerchantAmount,
    gaslessFeeAmount,
    gaslessSaleAmount,
    gaslessNetworkFee,
    ctx,
  ]);

  // standard 成功: merchant tx は必ず append。fee tx は feeTxHash があれば
  // 2 件目として append (会計上 「店舗着金 X + 手数料 Y」を分離記録)。
  useEffect(() => {
    if (!standardData) return;
    const entry = buildHistoryEntry({
      flow: 'standard-merchant',
      status: 'success',
      chainId: ctx.chainId,
      chainSlug: ctx.chainSlug,
      asset: ctx.asset,
      tokenAddress: ctx.tokenAddress,
      payMode: 'standard',
      gasMode: null,
      merchant: ctx.merchant,
      merchantAmount: standardMerchantAmount,
      customer: ctx.customer,
      feeReceiver: ctx.feeReceiver,
      feeAmount: standardFeeAmount,
      saleAmount: standardSaleAmount,
      // standard は OpenPay が gas に touch しない (顧客 wallet が native で別建て負担)。
      networkFeeEquivalent: null,
      txHash: standardData.merchantTxHash,
      userOpHash: null,
      blockNumber: standardData.blockNumber,
      errorMessage: null,
      storeName: ctx.storeName,
      note: ctx.note,
      anchorAmount: ctx.anchorAmount ?? null,
      anchorSymbol: ctx.anchorSymbol ?? null,
      fxRateUsdcJpy: ctx.fxRateUsdcJpy ?? null,
      productName: ctx.productName ?? null,
      memo: ctx.memo ?? null,
      taxRate: ctx.taxRate ?? null,
      taxCategory: ctx.taxCategory ?? null,
      receiptNo: ctx.receiptNo ?? null,
      lineItems: ctx.lineItems ?? null,
    });
    const self = paidToSelf(ctx);
    if (self) appendHistory(entry);
    // 顧客向け電子レシート (店舗着金確定 = sale 成功)。
    saveReceiptFor(entry, ctx);
    if (self && standardData.feeTxHash) {
      appendHistory(
        buildHistoryEntry({
          flow: 'standard-fee',
          status: 'success',
          chainId: ctx.chainId,
          chainSlug: ctx.chainSlug,
          asset: ctx.asset,
          tokenAddress: ctx.tokenAddress,
          payMode: 'standard',
          gasMode: null,
          merchant: ctx.feeReceiver,
          merchantAmount: standardFeeAmount,
          customer: ctx.customer,
          feeReceiver: ctx.feeReceiver,
          feeAmount: standardFeeAmount,
          // 手数料徴収 leg は売上ではないため saleAmount=null (GMV に二重計上しない)。
          saleAmount: null,
          networkFeeEquivalent: null,
          txHash: standardData.feeTxHash,
          userOpHash: null,
          // A9: 手数料 tx 自身の block (店舗送金の block を流用しない)。取れていなければ空。
          blockNumber: standardData.feeBlockNumber ?? null,
          errorMessage: null,
          storeName: ctx.storeName,
          note: ctx.note,
        }),
      );
    }
  }, [
    standardData,
    standardMerchantAmount,
    standardFeeAmount,
    standardSaleAmount,
    ctx,
  ]);

  // standard merchant-error: merchant 送金が失敗 (fee は未送信)。
  // wallet が tx 送信したが revert したケースは merchantTxHash あり、
  // wallet がそもそも sign 拒否したケースは merchantTxHash なし。
  //
  // errorMessage は実 Error.message のみを保存し、ない場合は null。
  // 「失敗した phase」自体は HistoryEntry.flow ('standard-merchant') と
  // .status ('error') で識別できるため、UI / CSV に phase 名を error 文と
  // して埋め込む必要はない (むしろ店主にとって意味不明な文字列になる)。
  useEffect(() => {
    if (standardPhase !== 'merchant-error' || !paidToSelf(ctx)) return;
    appendHistory(
      buildHistoryEntry({
        flow: 'standard-merchant',
        status: 'error',
        chainId: ctx.chainId,
        chainSlug: ctx.chainSlug,
        asset: ctx.asset,
        tokenAddress: ctx.tokenAddress,
        payMode: 'standard',
        gasMode: null,
        merchant: ctx.merchant,
        merchantAmount: standardMerchantAmount,
        customer: ctx.customer,
        feeReceiver: ctx.feeReceiver,
        feeAmount: standardFeeAmount,
        saleAmount: standardSaleAmount,
        networkFeeEquivalent: null,
        txHash: standardMerchantTxHash ?? null,
        userOpHash: null,
        blockNumber: null,
        errorMessage: standardError?.message ?? null,
        storeName: ctx.storeName,
        note: ctx.note,
        anchorAmount: ctx.anchorAmount ?? null,
        anchorSymbol: ctx.anchorSymbol ?? null,
        fxRateUsdcJpy: ctx.fxRateUsdcJpy ?? null,
        productName: ctx.productName ?? null,
        memo: ctx.memo ?? null,
        taxRate: ctx.taxRate ?? null,
        taxCategory: ctx.taxCategory ?? null,
        receiptNo: ctx.receiptNo ?? null,
        lineItems: ctx.lineItems ?? null,
      }),
    );
  }, [
    standardPhase,
    standardMerchantTxHash,
    standardError,
    standardMerchantAmount,
    standardFeeAmount,
    standardSaleAmount,
    ctx,
  ]);

  // standard fee-error: merchant 確定済 (着金 OK) + fee tx だけ失敗。
  // 会計上は「fee 未収」の状態として明示記録 (retry UI が出る)。
  //
  // R: useStandardPayment.data は phase==='success' でのみ undefined 以外を返す
  //    設計のため、fee-error 時に通常の "standard success" effect は走らない。
  //    結果として店主視点で「お金を受け取った」事実が履歴に残らない欠陥が出る。
  //    ここで merchant receipt 単独 (merchantTxHash + merchantBlockNumber) が
  //    揃っていれば merchant-success 行を 1 件補完で append し、その後 fee-error
  //    行を append する。merchant 着金は確定済 = 会計上必ず計上すべき事象。
  useEffect(() => {
    if (standardPhase !== 'fee-error') return;
    const self = paidToSelf(ctx);
    if (standardMerchantTxHash && standardMerchantBlockNumber !== undefined) {
      const entry = buildHistoryEntry({
        flow: 'standard-merchant',
        status: 'success',
        chainId: ctx.chainId,
        chainSlug: ctx.chainSlug,
        asset: ctx.asset,
        tokenAddress: ctx.tokenAddress,
        payMode: 'standard',
        gasMode: null,
        merchant: ctx.merchant,
        merchantAmount: standardMerchantAmount,
        customer: ctx.customer,
        feeReceiver: ctx.feeReceiver,
        feeAmount: standardFeeAmount,
        saleAmount: standardSaleAmount,
        networkFeeEquivalent: null,
        txHash: standardMerchantTxHash,
        userOpHash: null,
        blockNumber: standardMerchantBlockNumber,
        errorMessage: null,
        storeName: ctx.storeName,
        note: ctx.note,
        anchorAmount: ctx.anchorAmount ?? null,
        anchorSymbol: ctx.anchorSymbol ?? null,
        fxRateUsdcJpy: ctx.fxRateUsdcJpy ?? null,
        productName: ctx.productName ?? null,
        memo: ctx.memo ?? null,
        taxRate: ctx.taxRate ?? null,
        taxCategory: ctx.taxCategory ?? null,
        receiptNo: ctx.receiptNo ?? null,
        lineItems: ctx.lineItems ?? null,
      });
      if (self) appendHistory(entry);
      // fee は失敗したが店舗着金は確定 = 顧客にとっては支払い成立。控えを残す。
      saveReceiptFor(entry, ctx);
    }
    // fee-awaiting の reload は「merchant 確定・fee はまだ未送信」であり、新しい失敗ではない。
    // mount ごとに hash 無し error 行を増殖させる波及を断ち、明示 retry 後の失敗だけを記録する。
    if (standardRestoredFromStorage || !self) return;
    appendHistory(
      buildHistoryEntry({
        flow: 'standard-fee',
        status: 'error',
        chainId: ctx.chainId,
        chainSlug: ctx.chainSlug,
        asset: ctx.asset,
        tokenAddress: ctx.tokenAddress,
        payMode: 'standard',
        gasMode: null,
        merchant: ctx.feeReceiver,
        merchantAmount: standardFeeAmount,
        customer: ctx.customer,
        feeReceiver: ctx.feeReceiver,
        feeAmount: standardFeeAmount,
        saleAmount: null,
        networkFeeEquivalent: null,
        txHash: standardFeeTxHash ?? null,
        userOpHash: null,
        blockNumber: null,
        errorMessage: standardError?.message ?? null,
        storeName: ctx.storeName,
        note: ctx.note,
      }),
    );
  }, [
    standardPhase,
    standardMerchantTxHash,
    standardMerchantBlockNumber,
    standardFeeTxHash,
    standardError,
    standardMerchantAmount,
    standardFeeAmount,
    standardSaleAmount,
    standardRestoredFromStorage,
    ctx,
  ]);
}
