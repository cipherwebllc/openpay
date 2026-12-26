'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { formatUnits, parseUnits } from 'viem';
import { useAccount } from 'wagmi';
import { useSwitchChainWithFeedback } from '@/hooks/useSwitchChainWithFeedback';
import { ConnectButton } from './ConnectButton';
import { PayStepStrip } from './PayStepStrip';
import { breakdownRow } from './PaymentBreakdownRows';
import { OnrampCta } from './checkout/onrampCtaLazy';
import { SmartAccountFallbackBanner } from './SmartAccountFallbackBanner';
import { RelayFallbackBanner } from './RelayFallbackBanner';
import { AlertCircle } from 'lucide-react';
import { PayerReceiptCompletion } from './checkout/payerReceiptCompletionLazy';
import { PaymentStatusPanel } from './checkout/paymentStatusPanelLazy';
import { PaymentResultPanel } from './checkout/paymentResultPanelLazy';
import type { SignReassuranceProps } from './SignReassurance';
import {
  PaymentSuccessOverlay,
  preloadPaymentParts,
  type PaymentSuccessOverlayPayload,
} from './PaymentSuccessOverlay';

// First Load JS から外すための遅延ロード (bundle 予算)。いずれも client 専用で
// 条件付き表示 (cross-chain hint = USDC 接続時 / success overlay・受領控え = 決済成功後 /
// payment status = 送信後の pending・unknown 時) のため SSR 不要。挙動は静的 import と同一。
const CrossChainHint = dynamic(
  () => import('./CrossChainHint').then((m) => m.CrossChainHint),
  { ssr: false },
);
// 請求の情報の無い /pay を開いたときだけの案内。
const PayEmptyLanding = dynamic(
  () => import('./PayEmptyLanding').then((m) => m.PayEmptyLanding),
);
const loadSignReassurance = () => import('./SignReassurance').then((m) => m.SignReassurance);
const SignReassurance = dynamic(
  loadSignReassurance,
  // 額が入って初めて出る。loading が無いと、読み込む間フォーム全体が隠れ、額の欄のフォーカスが外れて入力が途切れる。
  { loading: () => null },
);
import { useAttemptUndo } from '@/hooks/useAttemptUndo';
import { useCircleRecheck } from '@/hooks/useCircleRecheck';
import { useCircleUnsettled } from '@/hooks/useCircleUnsettled';
import { useBatchPayment } from '@/hooks/useBatchPayment';
import { useStandardPayment } from '@/hooks/useStandardPayment';
import { useStdBillMark } from '@/hooks/useStdBillMark';
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useGasQuote } from '@/hooks/useGasQuote';
import { useGasQuoteCircle } from '@/hooks/useGasQuoteCircle';
import { useJpycEip3009Payment } from '@/hooks/useJpycEip3009Payment';
import { usePaymentRoute } from '@/hooks/usePaymentRoute';
import { jpycForwarderFor } from '@/lib/relay/forwarderConfig';
import type { PaymentRoute } from '@/lib/paymentRoute';
import { recoverFeeValue } from '@/lib/relay/recoverFee';
import { relayErrorKey } from '@/lib/relay/relayErrorMessage';
import {
  isFallbackSafeRelayError,
  isIntentStorageUnavailableError,
} from '@/lib/relay/relayResponseError';
import { isUserRejection } from '@/lib/walletErrors';
import { derivePayGuards } from '@/lib/paymentFlowGuards/pay';
import { isForeignSettlement } from '@/lib/paymentFlowGuards/restoredSettlement';
import { unkeyedSettlementScreen } from '@/lib/paymentFlowGuards/settlementScreen';
import { useErc20BalanceAndChain } from '@/hooks/useErc20BalanceAndChain';
import { logRelayFailure } from '@/lib/relay/logRelayFailure';
import { type GasMode } from '@/lib/fee';
import {
  effectiveGasMode,
  isMerchantGasAbsorb,
  effectivePayMode,
  effectiveGasAmount as deriveEffectiveGasAmount,
  paymentBreakdown,
  paymentSplitBreakdown,
  gasReimbursementValue,
  networkFeeEquivalentValue,
  minimumAmountWei as deriveMinimumAmountWei,
} from '@/lib/paymentMoney';
import { blockExplorerUrl, chainForSlug } from '@/lib/chains';
import { env } from '@/lib/env';
import { primeChimeAudio } from '@/lib/successChime';
import { isGasCongestedError } from '@/lib/gasCeiling';
import { circleErrorKey } from '@/lib/circleErrorKey';
import { isIncompatibleSmartAccountError } from '@/lib/accountDetection';
import { logger } from '@/lib/logger';
import {
  usePaymentHistory,
  type AppendPaymentHistoryCtx,
} from '@/hooks/usePaymentHistory';
import { useRelayGaslessSnapshot } from '@/hooks/useRelayGaslessSnapshot';
import { useRelayHealth } from '@/hooks/useRelayHealth';
import { useGaslessUnsupportedWallet } from '@/hooks/useGaslessUnsupportedWallet';
import type { ExecuteResult } from '@/hooks/useCrossChainPayment';
import { resolvePaymasterMode } from '@/lib/pimlico';
import {
  counterpartSymbol,
  DEFAULT_CHAIN_FOR_SYMBOL,
  deploymentForSlug,
  displaySymbolFor,
} from '@/lib/tokens';
import {
  DECIMAL_PATTERN,
  exceedsTokenPrecision,
  parsePayParams,
  splitSupportedForToken,
  type PayParams,
} from '@/lib/url';
import { readBillKeyParam } from '@/lib/url/billKey';
import { formatRemaining, isExpired, secondsRemaining } from '@/lib/fx';
import { formatTokenAmount, shortAddress } from '@/lib/format';
import {
  buildJpycRelaySignPreview,
  buildJpycRecoverSignPreview,
} from '@/lib/signPreview';
import { appendPayerReceipt, buildPayerReceipt, payerReceiptSale } from '@/lib/payerReceipt';
import { buildCheckoutLineItems } from '@/lib/checkoutLineItems';
import type { BatchPaymentParams } from '@/lib/batchTransferCalls';
import { hasSavedResume } from '@/lib/crossChain/resumePresence';
import { useCrossChainSession } from '@/hooks/useCrossChainSession';
import { RecoverFeeNotice } from './RecoverFeeNotice';

type PaymentAttemptSnapshot = {
  // 支払った額が分からないとき (読み込み直した後に、見積もりの無いまま確かめ直した) は空。大きな完了画面を出さない。
  amountDisplay: string;
  amountHuman: string;
  historyCtx: AppendPaymentHistoryCtx;
  // ガスレスで新しく送ったときの内容と引数。確かめ直すときに同じ引数を使う (今の見積もりで額を作り直さない)。
  gasless?: { content: string; params: BatchPaymentParams };
};

function snapshotHistoryCtx(
  ctx: AppendPaymentHistoryCtx,
): AppendPaymentHistoryCtx {
  return {
    ...ctx,
    // 入力変更で再生成される明細参照が attempt の履歴・控えへ波及しないよう、
    // line item も値として固定する。
    lineItems: ctx.lineItems?.map((item) => ({ ...item })) ?? null,
  };
}

export function PaymentForm() {
  const search = useSearchParams();
  const parsed = useMemo(() => parsePayParams(search), [search]);
  const t = useTranslations('PaymentForm');
  const tu = useTranslations('UrlErrors');

  if (!parsed.ok) {
    // bare /pay (query 一切なし) は誤訪問の可能性が高いので friendly landing を出す。
    // それ以外 (URL が半壊) は QR 生成側のバグなので赤エラーで原因を merchant に表示。
    if (parsed.errorKind === 'empty') return <PayEmptyLanding />;
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-red-700">
        <h2 className="font-semibold">{t('urlInvalidTitle')}</h2>
        <p className="mt-2 text-sm">{tu(parsed.urlError.code, parsed.urlError.values)}</p>
      </div>
    );
  }

  return <PaymentDetails params={parsed.params} />;
}

function PaymentDetails({ params }: { params: PayParams }) {
  const t = useTranslations('PaymentForm');
  const tc = useTranslations('CircleErrors');
  const locale = useLocale();
  const [modeOverride, setModeOverride] = useState<'standard' | null>(null);
  const attemptRouteRef = useRef<PaymentRoute | null>(null);
  // parsePayParams は chain を常に解決するが、型上は optional。安全側で default に倒す。
  const chainSlug = params.chain ?? DEFAULT_CHAIN_FOR_SYMBOL[params.token];
  const deployment = deploymentForSlug(params.token, chainSlug);
  const requiredChain = chainForSlug(chainSlug);
  const paymasterMode = resolvePaymasterMode(deployment);

  const { address, isConnected, chainId } = useAccount();
  // 切り替えの失敗を画面に知らせ、記録に残す (hooks/useSwitchChainWithFeedback.ts)。
  const { switchChain, isPending: isSwitching, failed: switchFailed } = useSwitchChainWithFeedback('payment');
  // sessionStorage に broadcast 済み standard intent が残る場合、元 URL が gasless でも
  // standard の receipt 復元を本線に固定する。storage 読込中は下の readiness で全経路を止める。
  const standard = useStandardPayment();

  // relay は単発 transfer のみ。split 指定時は relay を外し、Pimlico の 7702 経路 (USDC は erc20 / Circle) で
  // 受取人ごとに送る。JPYC と split の組み合わせは下の splitBlock で送信させない。
  const hasSplit = !!params.split && params.split.length > 0;

  // 決済経路 (hooks/usePaymentRoute.ts)。isStandard / useRelay / useRecover / isCircle は route の 1 値から出る。
  // 経路の決め方 (relay・recover・Circle) の説明は hook の頭。
  //   - standardRequested: params.mode='standard' か SA fallback の override。
  //   - PaymentForm は split 決済に対応するため disableRelay=hasSplit を渡す (現行 useRelay の
  //     `!hasSplit` ガード相当。split は Phase 1 relay 非対応なので非 relay 経路へ倒す)。
  const { route, isStandard, useRelay, useRecover, isCircle, relayCapable } = usePaymentRoute({
    deployment,
    walletChainId: chainId,
    standardRequested:
      params.mode === 'standard' ||
      modeOverride === 'standard' ||
      standard.hasAttempt,
    disableRelay: hasSplit,
    // submit gesture で選ばれた経路を attempt 単位で固定する。relay POST と degraded banner の
    // click が競合しても、進行中 attempt が standard へ差し替わる窓を作らない。
    pinnedRoute: attemptRouteRef.current,
  });
  // 分配 (split) つきの QR を払えない組み合わせ (2026-10-11 user 承認)。送信可否 (derivePayGuards) で
  // お金が動く前に止め、下の案内で理由を出す。
  //   - jpyc: JPYC の relay は 1 件の送金だけで分配を送れず、分配を送れる Pimlico の sponsorship 経路は
  //     利用料を取れない (開示している JPYC ガスレスの利用料と食い違う)。/create も JPYC では分配を出さない。
  //     手で作った URL・旧 QR も同じく止める。
  //   - standard: 通常決済 (useStandardPayment) は主受取人への送金 (+ 利用料) だけで、分配を黙って無視して
  //     全額を主受取人へ送ってしまう。手で作った mode=standard&split の URL もここで止める。
  const splitBlock: 'jpyc' | 'standard' | null = !hasSplit
    ? null
    : !splitSupportedForToken(params.token)
      ? 'jpyc'
      : isStandard
        ? 'standard'
        : null;
  const splitBlocked = splitBlock !== null;
  const isErc20Paymaster = !isStandard && paymasterMode === 'erc20';
  const relay = useJpycEip3009Payment(deployment);
  // B1 Layer B: relay 経路でのみ relayer の事前 (preflight) 健全性を polling する。degraded なら
  // 署名 *前* に「通常決済へ切替」を先回り案内する (Layer A は submit 失敗 *後* の reactive な導線)。
  // fail-open (読込中/error は degraded:false) なので advisory に徹し決済実行には影響しない。
  const relayHealth = useRelayHealth({
    chainId: deployment.chainId,
    enabled: useRelay,
  });
  // つないだウォレットが 7702 でない contract の口座 (ガスレスの署名が通らない) か。案内だけに使い、送信の可否 (canSubmit) は
  // 変えない。読み込み中・読めないときは false (hooks/useGaslessUnsupportedWallet.ts)。見分けるのは、通常決済でなければ relay に
  // なる場合 (relayCapable) で、通常決済に切り替えた後も同じ口座の結果を保ち、通常決済の説明の文を選ぶのに使う。
  // split つきの QR は relay を外す (disableRelay) ので対象外。USDC も対象外。
  const unsupportedWallet = useGaslessUnsupportedWallet(address, deployment.chainId, relayCapable, 'pay');

  // 確定モデル (2026-06-12): JPYC recover 決済は店舗が常に手数料を吸収する固定 (gasMode=merchant)。
  // 旧 QR が gas=customer を載せていても無視し merchant に倒す (発行済 QR の audience は極小で
  // user-approved)。recover 以外は URL の gas をそのまま使う (USDC の負担者トグルは不変)。
  // money 計算は route 駆動の純関数 (lib/paymentMoney) に一元化済 (Phase 1.2・式は不変)。
  const effectiveGas: GasMode = effectiveGasMode(route, params.gas);

  // Smart Account は gasless (非 relay) のみ必要 — standard / relay では enabled=false で skip。
  const { data: saData, error: saError } = useSmartAccount(
    deployment,
    !isStandard && !useRelay,
  );

  // 全フックを常に call し、mode で送信先を分岐 (条件付きフックは禁止)。relay 経路は
  // smart account / gas quote 不要なので enabled=false で skip する。
  const gasless = useBatchPayment(deployment, !isStandard && !useRelay);
  const gasQuote = useGasQuote(deployment, !isStandard && !useRelay);
  // USDC ガスレスが Circle Paymaster に解決される場合は surcharge 込みの quote +
  // permit allowance を Circle 専用フックから取る (route 由来。provider は flag/allowlist/fee で決まる)。
  const circleQuote = useGasQuoteCircle(deployment, !isStandard && isCircle);
  // 表示・readiness・error は circle のときは circleQuote を本線にする。
  const activeQuote = isCircle ? circleQuote : gasQuote;
  // Circle 経路で useBatchPayment に渡す permit allowance 上限 (未取得なら undefined)。
  const circlePermitAmount = isCircle ? circleQuote.data?.permitAmount : undefined;

  const fixedAmount = params.amount ?? '';
  const isFixed = fixedAmount.length > 0;
  const [inputAmount, setInputAmount] = useState('');
  const amountStr = isFixed ? fixedAmount : inputAmount;
  // 成功時の大型 overlay (PayPay 風) を 1 度ユーザが閉じたら以降は inline panel のみ
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  const [crossChainLocked, setCrossChainLocked] = useState(false);
  const [recordScan, setRecordScan] = useState(false);
  // 額を打ち終えて「支払う」を押すまでに説明を出せるよう、額が入る前に読んでおく (失敗しても、出すときに読み直す)。
  useEffect(() => { void loadSignReassurance().catch(() => undefined); }, []);
  const arcRecoveryScope = `${address}:${params.chain}:${params.to}:${amountStr}`;
  const [arcScannedScope, setArcScannedScope] = useState('');
  // A-1: この請求の宛先・受取人に別チェーン払いの中断記録があるか (同期で読む・遅延ロードの子より先に決まる)。
  // あれば子の走査報告まで直接送金を閉じる (pay.ts の recordScanning)。hydration 中は address が
  // 未確定なので読まない (server と同じ false)。
  const resumeStored = useMemo(
    () => params.token === 'usdc' && !!address &&
      hasSavedResume({ account: address, destChainId: requiredChain.id, recipient: params.to }),
    [params.token, address, requiredChain.id, params.to],
  );
  const [crossChainResult, setCrossChainResult] = useState<ExecuteResult>();
  const crossChainSession = useCrossChainSession(address);
  const directAttemptSnapshotRef = useRef<PaymentAttemptSnapshot | null>(null);
  const undoAttemptRef = useAttemptUndo(relay, gasless);
  const crossChainAttemptSnapshotRef =
    useRef<PaymentAttemptSnapshot | null>(null);

  // 動的 QR の UI 上の期限目安。exp 付き QR (FX 換算で生成) のみカウントダウン +
  // この正規 /pay 画面内で block する。exp は未署名なのでサーバ強制の有効期限ではない。
  // exp 無し (通常 QR) では nowMs=0 のまま・expired=false で従来挙動。
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    if (params.expiresAt === undefined) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [params.expiresAt]);
  // nowMs は effect (client) で初めて実時刻になる。計測前 (nowMs=0) は expired=false に
  // 固定し、submit は下記 canSubmit の (expiresAt undefined || nowMs>0) で計測後に限定する
  // ことで「既に期限切れの QR を初回フレームで送信される」窓を塞ぐ。SSR/hydration では
  // 両者 nowMs=0 で一致 (countdown も nowMs>0 まで非表示) なので mismatch しない。
  const timeMeasured = nowMs > 0;
  const expired = timeMeasured && isExpired(params.expiresAt, nowMs);
  const remainingSeconds = secondsRemaining(params.expiresAt, nowMs);
  // 顧客への文脈表示 (元の円価格 + レート)。anchor token は QR token の counterpart。
  const anchorDisplay = displaySymbolFor(counterpartSymbol(params.token));

  // 画面上の期限目安を過ぎた QR に顧客が遭遇したことを 1 度だけ観測
  // (logger.warn → Sentry alertable)。
  // 3 分窓が摩擦を生んでいないか / 店主の再生成運用が回っているかの運用シグナル。
  const expiryLoggedRef = useRef(false);
  useEffect(() => {
    if (expired && !expiryLoggedRef.current) {
      expiryLoggedRef.current = true;
      logger.warn('pay.qr_expired', {
        chainId: deployment.chainId,
        asset: params.token,
      });
    }
  }, [expired, deployment.chainId, params.token]);

  const amountWei = useMemo(() => {
    if (!amountStr || !DECIMAL_PATTERN.test(amountStr)) return 0n;
    // 精度超過は parseUnits が黙って丸めて表示額と実送金額が乖離するため弾く (0n=送信 block)。
    if (exceedsTokenPrecision(amountStr, deployment.decimals)) return 0n;
    return parseUnits(amountStr, deployment.decimals);
  }, [amountStr, deployment.decimals]);
  // 決済QR の値引き (plans/discount-common.md)。amount (= 支払額) に含まれる値引きで、parse 済み (金額ありの QR だけ)。
  // 請求額は amountWei のまま。控え・履歴の「小計 → 値引き → 合計」にだけ使う (値引き前 = 支払額 + 値引き)。
  const discountWei = params.discount ? parseUnits(params.discount, deployment.decimals) : 0n;
  const listAmountHuman = discountWei > 0n ? formatUnits(amountWei + discountWei, deployment.decimals) : null;
  // 精度超過を UI で明示するためのフラグ (amountWei は 0n になるが理由を伝える)。
  const amountPrecisionError =
    !!amountStr &&
    DECIMAL_PATTERN.test(amountStr) &&
    exceedsTokenPrecision(amountStr, deployment.decimals);

  // relayGasEquiv (= recover 時の利用料) は amountWei 確定後に算出する (CDX-3: 実スケジュール
  // recoverFeeValue を使い、bps>0 で会計サマリと実 settle 額を一致させる)。
  // recover 時に回収する利用料 (= 実 settle で feeReceiver へ分割される額)。CDX-3: 実スケジュール
  // recoverFeeValue(billAmount, effectiveGas) を使う。billAmount は relay.mutate に渡す amountWei、
  // effectiveGas は recover で強制される 'merchant'。これにより会計サマリ・merchant net・履歴
  // スナップショットが実 settle 額と一致する。bps=0 では floor (= 2 JPYC) になり従来挙動と完全一致。
  // free (非 recover) は 0n。
  const relayGasEquiv = useRecover
    ? recoverFeeValue(amountWei, effectiveGas, deployment.chainId)
    : 0n;

  const fmt = (wei: bigint) => formatTokenAmount(wei, deployment);

  const isMerchantGas = isMerchantGasAbsorb(route, effectiveGas);
  // 「店主がガスを負担」表示が実態に合うのは、実際に gas コストが発生する経路のみ
  // (recover relay、または非 relay の paymaster 見積)。free relay (OpenPay 全額負担)
  // では gas コストが無く merchant が負担するものが無いため、旧 gas=merchant QR でも
  // 負担者バナーを出さない。会計上の金額計算 (isMerchantGas) は不変。
  // JPYC ガス無料化 (2026-06-05) の名残: JPYC のガスレスは recover (forwarder 設定) を除き
  // 無徴収 (OpenPay が gas を全額負担)。relay free 経路と、relay の無いときの Pimlico sponsorship 経路が
  // これに当たる。JPYC の split は sponsorship で利用料 0 になるため splitBlock で送信させない (2026-10-11)。
  // USDC は従来どおり (顧客が paymaster に gas を支払う)。
  const isJpyc = deployment.symbol === 'jpyc';
  // 「店主がガスを負担」表示が実態に合うのは、実際に gas コストが店主に転嫁される経路
  // のみ (USDC で gas=merchant、または JPYC recover)。JPYC の無料経路 (relay free /
  // sponsorship free) では gas コストが無いため、旧 gas=merchant QR でも負担者バナーを
  // 出さない。会計金額計算は effectiveGasAmount=0 で自然に「控除なし」になる。
  const merchantGasActive = isMerchantGas && !(isJpyc && !useRecover);
  // 通常決済の会計の印 (K4b・URL に会計の印 `bk` があるときだけ・hooks/useStdBillMark.ts)。対象は JPYC・金額のある
  // QR・分配なし (お店の端末が照合する会計と同じ形: lib/qrSaleHistory.ts の readQrStdBill)。付けるのは onSubmit の通常決済の
  // 分岐で、受取先へ送る transfer だけ (経路を通常決済へ切り替えた後も)。
  const takeStdBillMark = useStdBillMark(isJpyc && isFixed && !hasSplit, params);

  // gas 見積 (gasless mode のみ):
  //   ERC20 Paymaster (USDC): paymaster が顧客 USDC から actualGas を別途徴収。
  //   Sponsorship (JPYC): Pimlico が POL gas を立替、運営が全額負担 (無徴収)。
  //   standard mode: 顧客 wallet が gas を自前で算定・支払うため OpenPay 側で見積らない。
  const gasAmount = !isStandard ? activeQuote.data?.gasAmount : undefined;
  // breakdown/会計に使う gas 相当額: relay は固定の回収額 (recover=fee / free=0)、
  // JPYC 非 relay (sponsorship) は無徴収のため 0、USDC は paymaster quote。
  //
  // 【不変条件: USDC erc20/circle の gas=merchant は二重徴収ではない】
  // merchant 着金から gas 見積を控除するが、その控除分は顧客の手元に残り、
  // 顧客がそれで paymaster の実 gas pull を賄う (= 控除は顧客への前補填)。
  // ネットで 顧客支出 = amount・店主受領 = amount − gas となり、
  // JPYC recover (控除分を feeReceiver へ送って立替者を補償) と等価。
  // gasMode の約束 (店主吸収: 顧客は請求額のみ・店主は amount−gas) は USDC でも成立。
  // 残る差は gas 見積と実 pull 額の僅差のみ (standard tier で有界)。
  // money 計算は route 駆動の純関数 (lib/paymentMoney) に一元化済 (Phase 1.2・式は不変)。
  const effectiveGasAmount: bigint | undefined = deriveEffectiveGasAmount(
    route,
    { isJpyc, relayGasEquiv, gasAmount },
  );

  const effectiveMode = effectivePayMode(route, params.mode);
  const breakdown = useMemo(
    () =>
      paymentBreakdown({
        totalWei: amountWei,
        token: params.token,
        payMode: effectiveMode,
        gasMode: effectiveGas,
        effectiveGasAmount,
      }),
    [amountWei, params.token, effectiveMode, effectiveGas, effectiveGasAmount],
  );

  // 同じ店・同じ額の別の請求 (レシート番号・商品名が違う QR) と見分ける値 (lib/circlePending の computePaymentHash)。
  const billRef = `${params.receiptNo ?? ''}\n${params.productName ?? ''}`;

  // 顧客支払額: calcBreakdown が gasMode を考慮済 (customer なら +gas、merchant なら amount のまま)。分配 (split) は受取人の側の
  // 分け方なので、顧客の支払額は変わらない。
  const totalCustomerOutflow = breakdown.customerPays;

  // JPYC ガス無料化: JPYC は recover (forwarder) 以外 gas を一切徴収しないため、JPYC の
  // gasReimbursement は常に 0 (OpenPay が全額負担)。mainnet USDC は erc20 で 0 (paymaster が
  // 顧客から直接徴収)。残るのは testnet の USDC sponsorship fallback (非商用・非 JPYC) のみで、
  // ここは従来どおり gas 相当を回収する。circle は二重徴収回避で 0。
  const gasReimbursement = gasReimbursementValue(route, {
    isJpyc,
    paymasterMode,
    gasAmount,
  });

  // 記録用ネットワーク手数料相当額 (会計分離・on-chain transfer とは別)。非 circle の
  // gasless 経路は gas 見積を計上する: JPYC sponsorship は立替回収 (= feeReceiver へ送る
  // gasReimbursement と同額)、USDC erc20 は paymaster が顧客 USDC から直接徴収する gas。
  // circle は receipt 由来の circlePaymasterNetUsdc を検証ステータス付きで使うため null、
  // standard は OpenPay が gas に touch しないため null。
  const networkFeeEquivalent = networkFeeEquivalentValue(
    route,
    effectiveGasAmount,
  );

  // 運営の赤字防止: merchant が 0 になるケースは送信を block (fee>0 の Phase 2 で
  // 主に効く。fee=0 の現状で発火するのは gasless/merchant かつ amount < gas のみ)。
  //   gasless / customer:  amount < fee → merchant = 0
  //   gasless / merchant:  amount < fee + gas → merchant = 0 (gasQuote load 完了必須)
  //   standard:            amount < fee → merchant = 0
  // relay は固定 fee で見積待ちが無いので即判定可 (activeQuote ではなく useRelay で gate)。
  const merchantUnderflow =
    amountWei > 0n &&
    (isStandard || !isMerchantGas || useRelay || activeQuote.data !== undefined) &&
    breakdown.merchantReceives === 0n;
  const minimumAmountWei = deriveMinimumAmountWei({
    feeAmount: breakdown.feeAmount,
    isMerchantGas,
    effectiveGasAmount,
  });

  const { balance, balanceLoading, insufficientBalance, wrongChain } = useErc20BalanceAndChain(
    deployment,
    requiredChain,
    totalCustomerOutflow,
    crossChainSession.running,
  );

  // ガスレスで送る中身。送るときと、前に送った支払いを探すときに同じものを使う (通常決済の経路でも、ガスレスで払った場合の中身)。
  // recipients[0] は主受取人 (params.to)、それ以降が split。gas は breakdown と同じ effectiveGasAmount を使う (JPYC は無料経路で 0 の
  // ため、受取人の按分が gas で目減りしない)。split つきの QR は通常決済では送信させない (splitBlock)。
  const gaslessBreakdown = paymentSplitBreakdown({
    totalWei: amountWei,
    token: params.token,
    primary: params.to,
    splits: params.split ?? [],
    payMode: 'gasless',
    gasMode: effectiveGas,
    effectiveGasAmount,
  });
  const [primary, ...extras] = gaslessBreakdown.recipients;
  const splitBreakdown = hasSplit && !isStandard ? gaslessBreakdown : null;
  const gaslessParams: BatchPaymentParams = {
    tokenAddress: deployment.address,
    merchant: primary.to,
    merchantAmount: primary.amount,
    feeReceiver: env.feeReceiver,
    feeAmount: gaslessBreakdown.feeAmount,
    gasReimbursement,
    saleAmount: amountWei,
    networkFeeEquivalent: networkFeeEquivalent ?? undefined,
    circlePermitAmount,
    gasMode: effectiveGas,
    billRef,
    ...(hasSplit
      ? { extraRecipients: extras.map((e) => ({ to: e.to, amount: e.amount })), splits: params.split }
      : {}),
  };
  const circleContent = JSON.stringify([
    address, requiredChain.id, deployment.address, params.to, `${amountWei}`, effectiveGas, params.split, billRef,
  ]);
  const circleUnsettled = useCircleUnsettled(gasless, circleContent);
  // 前に送った支払いの記録がこの端末にあるか (読み込み直した後・別のタブで送ったものも)。
  const circleRecord = useCircleRecheck(
    deployment.chainId,
    address,
    circleContent,
    params.token === 'usdc' && amountWei > 0n ? gaslessParams : null,
    gasless.isPending,
  );

  const circlePaymentUnsettled = circleUnsettled || circleRecord !== 'none';
  const circleRecheckReady =
    circleRecord === 'found' && !isStandard && !useRelay && !wrongChain && saData?.provider === 'circle';

  // 額が無い間は支払えないので待たせない (待たせると、打ちはじめの「0」等で入力欄が閉じる)。
  const resumeSaved = resumeStored && amountWei > 0n;
  // 再送封鎖・flow pending・送信可否は /pay 専用の policy (FX 期限を含む) に置く (R14・式は移動のみ)。
  const {
    relayAmbiguous,
    gaslessAmbiguous,
    gaslessSettledElsewhere,
    gaslessStoreUnavailable,
    gaslessResendBlocked,
    relayIpRateLimited,
    directFlowPending,
    flowPending,
    gasQuoteReady,
    directSettledNoRetry,
    settledNoRetry,
    recheck,
    canSubmit,
  } = derivePayGuards({
    isStandard,
    useRelay,
    standard,
    relay,
    gasless,
    crossChainLocked,
    crossChainResult,
    params,
    address,
    arcScannedScope,
    arcRecoveryScope,
    resumeSaved,
    activeQuote,
    isConnected,
    wrongChain,
    saData,
    breakdown,
    insufficientBalance,
    balanceLoading,
    merchantUnderflow,
    expired,
    timeMeasured,
    splitBlocked,
    circleRecheckReady,
  });
  // USDC ガスレスの結果を出している間は、新しく払うための案内を並べない (見積もりと着金の不足は成功と revert、残高と期限は成功だけ)。
  // 失敗 (revert) の後に金額を打ち替えたら、新しい金額への案内を出す。
  const circleResult = !isStandard && gasless.data?.provider === 'circle' && gasless.variables?.saleAmount === amountWei
    ? gasless.data
    : undefined;
  // 期限切れの案内 (QR の再発行を促す) は、前に送った支払いを確かめ直せる間と、成功した後には出さない。
  const showExpired = expired && !recheck && !circleResult?.success;
  // 額の分からないまま確定した (onSubmit の amountUnknown)。見積もりで動く額を、内訳に推測で出さない。
  const amountHidden = circleResult?.success && directAttemptSnapshotRef.current?.amountDisplay === '';
  const standardUnknownTxHash = standard.isFeeUnknown
    ? standard.feeTxHash
    : standard.merchantTxHash;
  // 未接続時に最下部 CTA からウォレット選択セクションへ誘導するためのアンカー。
  const walletSectionRef = useRef<HTMLElement | null>(null);

  // お客様がウォレットで署名を拒否した (自分で取り消した) のは失敗ではない。「ガスレス決済を完了
  // できませんでした」や通常決済への切替を出さずに送信前の画面へ戻し、Sentry にも送らない
  // (ConnectButton と同じ扱い)。拒否の件数は useJpycEip3009Payment が payment.sign_rejected (info)
  // で数えている。switchToStandard の二重払い防止は生の relay.error で判定する (拒否は fallback-safe
  // なので、取り消したあとも通常決済へ切り替えられる)。
  const relayError = relay.error && !isUserRejection(relay.error) ? relay.error : null;
  // gas congested は gasless モード固有の早期 abort。i18n された案内文に
  // 差し替え (standard モードは paymaster を経由しないため対象外)。
  // gasQuote の失敗は Pimlico RPC エラーで生表示するとユーザに技術詳細が
  // 漏れるため、i18n 化した friendly メッセージに置き換える (詳細は logger 経由で Sentry へ)。
  const flowError = relayAmbiguous || gaslessAmbiguous
    ? null
    : isStandard
    ? standard.isUnknown
      ? null
      : standard.error
    : useRelay
      ? relayError
      : gasless.error;
  const saFallback =
    !isStandard && !useRelay && isIncompatibleSmartAccountError(saError);
  // split つきの QR の案内。splitBlock (送信させない組み合わせ) に加え、ガスレスの準備ができていない
  // ウォレット (saFallback) には「通常決済へ切替」を出さず (分配を無視して全額を主受取人へ送るため)、
  // その理由を出す ('wallet' は表示だけ・送信は saData が無いので元から止まる)。
  const splitNotice: 'jpyc' | 'standard' | 'wallet' | null =
    splitBlock ?? (hasSplit && saFallback ? 'wallet' : null);
  // 送信は成立したがチェーン上で revert したケース。gasless/relay は data.success===false、
  // standard は phase=*-error だが receipt 自体は成功 (status=reverted) なので Error が無い。
  // どれも success panel も error も出ず「無反応」に見える穴を、明示メッセージで塞ぐ。
  const revertedNoFeedback =
    (!isStandard && !useRelay && !!gasless.data && !gasless.data.success) ||
    (useRelay &&
      !!relay.data &&
      !relay.data.success &&
      !relay.data.pending) ||
    (isStandard &&
      (standard.isMerchantError || standard.isFeeError) &&
      !standard.error);
  // relay 経路の error は code 文字列 (rate_limited 等) なので friendly i18n に差し替える。
  // Circle の経路 (USDC ガスレス) の error は、場面の符号 (circleCode) から locale の文を出す (lib/circleErrorKey.ts・第 10 回
  // レビュー PR-39c)。符号の無い error は今までどおり message をそのまま出す。
  const circleKey = circleErrorKey(flowError);
  const flowErrorMessage = useRelay
    ? isFallbackSafeRelayError(flowError)
      ? t(relayErrorKey(flowError))
      : undefined
    : circleKey
      ? tc(circleKey)
      : flowError?.message;
  const error = isGasCongestedError(flowError)
    ? t('errorGasCongested')
    : (flowErrorMessage ??
      (isStandard || useRelay || saFallback ? undefined : saError?.message) ??
      (activeQuote.error && !recheck && !circleResult ? t('errorGasQuote') : null) ??
      (amountPrecisionError
        ? t('errorAmountPrecision', { decimals: deployment.decimals })
        : null) ??
      (merchantUnderflow && !recheck && !circleResult
        ? t('errorMerchantUnderflow', { min: fmt(minimumAmountWei) })
        : null) ??
      (revertedNoFeedback ? t('errorReverted') : null));

  // B1 graceful degradation (Layer A): relay が API レベルで失敗 (rate_limited 等の error code) した
  // とき、ガス代自己負担の「通常決済」へ 1 タップで切り替える導線を出す。on-chain revert
  // (relay.data.success===false) は別経路 (revertedNoFeedback)、response-unknown は再送封鎖で
  // 扱うため、ここでは fallback-safe error のみを条件にする。banner の中で friendly 文言を
  // 1 度だけ出し、下の汎用 error ブロックでは重複表示しない。復旧の枠を書けない端末で止めた error は切り替えを案内せず、
  // 汎用 error ブロックに出す (通常決済にも同じ穴がある・user 裁定 Q7-1・lib/relay/relayResponseError)。
  const relayFallbackActive =
    useRelay &&
    !relay.isPending &&
    !relayAmbiguous &&
    isFallbackSafeRelayError(relayError) &&
    !isIntentStorageUnavailableError(relayError);
  // B1 Layer B (preflight): relay 経路で relayer が degraded、かつ顧客がまだ submit していない
  // (relay.error なし・relay.data なし) ときに、署名 *前* に「通常決済へ切替」を先回りで促す。
  // Layer A (relay.error) とは独立に評価する (両方 true にはならない・!relayError が排他)。
  const relayPreflightActive =
    useRelay &&
    relayHealth.degraded &&
    !relay.isPending &&
    !relayAmbiguous &&
    !relayError &&
    !relay.data;
  // 払えないウォレットの署名 *前* の案内 (Layer B と同じ除外・押せるまま)。degraded と同時なら、こちらを 1 枚だけ出す
  // (混雑が直ってもこのウォレットでは払えないため)。署名の後に断られたとき (signature_invalid) は Layer A が同じ形で出す。
  const unsupportedPreflightActive =
    useRelay &&
    unsupportedWallet &&
    !relay.isPending &&
    !relayAmbiguous &&
    !relayError &&
    !relay.data;
  // Layer A の banner 文言 (per-error friendly)。Layer A は汎用 error box を「置換」する (同じ relay
  // error が二重表示になるのを防ぐ) が、Layer B は「additive」に出す (汎用 error box を抑止しない)。
  const relayFallbackMessage = isFallbackSafeRelayError(relayError)
    ? t(relayErrorKey(relayError))
    : '';

  // ウォレットでの取り消しは失敗として数えない (Sentry の *.failed 通知を鳴らさない)。
  useEffect(() => {
    if (gasless.error && !isUserRejection(gasless.error))
      logger.error('payment.failed', { error: gasless.error });
  }, [gasless.error]);

  useEffect(() => {
    if (standard.error && !isUserRejection(standard.error))
      logger.error('payment.standard.failed', { error: standard.error });
  }, [standard.error]);

  useEffect(() => {
    if (saError) logger.error('smart-account.init-failed', { error: saError });
  }, [saError]);

  useEffect(() => {
    if (activeQuote.error) logger.error('payment.gas-quote.failed', { error: activeQuote.error });
  }, [activeQuote.error]);

  useEffect(() => {
    if (gasless.data) {
      logger.info('payment.success', {
        userOpHash: gasless.data.userOpHash,
        txHash: gasless.data.txHash,
      });
    }
  }, [gasless.data]);

  useEffect(() => {
    if (standard.data) {
      logger.info('payment.standard.success', {
        merchantTxHash: standard.data.merchantTxHash,
        feeTxHash: standard.data.feeTxHash,
      });
    }
  }, [standard.data]);

  useEffect(() => {
    if (relayError) logRelayFailure('payment.relay.failed', relayError);
  }, [relayError]);

  useEffect(() => {
    if (relay.data) {
      logger.info('payment.relay.success', {
        txHash: relay.data.txHash,
        success: relay.data.success,
      });
    }
  }, [relay.data]);

  // ローカル履歴 (Phase 2) — gasless / standard 全 5 transition を hook で集約。
  // v5: 記帳補助メタ (店舗名/商品名/メモ/税/管理番号) は QR の URL params (store/pname/
  // memo/tax/taxcat/rcpt) に乗るので決済側の履歴に記録できる。productName があれば
  // 単一明細 (qty 1・単価=支払額) を組み立てて lineItems に入れる (複数明細は checkout)。
  const historyCtx = useMemo(
    () => ({
      chainId: deployment.chainId,
      chainSlug,
      asset: params.token,
      tokenAddress: deployment.address,
      payMode: isStandard ? ('standard' as const) : ('gasless' as const),
      gasMode: isStandard ? null : effectiveGas,
      merchant: params.to,
      merchantAmount: breakdown.merchantReceives,
      customer: address,
      feeReceiver: env.feeReceiver,
      feeAmount: breakdown.feeAmount,
      saleAmount: amountWei,
      networkFeeEquivalent,
      storeName: params.storeName ?? '',
      note: '',
      // 異通貨建て (FX 換算 QR) の anchor。priceRefAmount/fxRate が URL に在るときのみ記録。
      // anchorSymbol は settled token (params.token) の counterpart (= 価格を建てた側)。
      anchorAmount: params.priceRefAmount ?? null,
      anchorSymbol: params.priceRefAmount
        ? counterpartSymbol(params.token)
        : null,
      fxRateUsdcJpy: params.fxRate ?? null,
      // v5 記帳補助メタ (任意項目 QR のみ非 null)。
      productName: params.productName ?? null,
      memo: params.memo ?? null,
      taxRate: params.taxRate ?? null,
      taxCategory: params.taxCategory ?? null,
      receiptNo: params.receiptNo ?? null,
      invoiceNo: params.invoiceNo ?? null,
      // 値引きがあれば 値引き前の 1 行 + 値引き (レジと同じ組み方・税額は値引き後の額から)。
      lineItems: listAmountHuman && params.discount
        ? buildCheckoutLineItems({
            items: [
              {
                name: params.productName || params.storeName || t('discountItemName'),
                qty: 1,
                price: listAmountHuman,
                ...(params.memo ? { memo: params.memo } : {}),
              },
            ],
            discount: params.discount,
            token: params.token,
            decimals: deployment.decimals,
            taxRate: params.taxRate ?? null,
            taxCategory: params.taxCategory ?? null,
          })
        : params.productName
        ? [
            {
              name: params.productName,
              quantity: 1,
              unitPrice: amountStr || '',
              amount: amountStr || '',
              taxRate: params.taxRate ?? null,
              taxCategory: params.taxCategory ?? null,
              memo: params.memo ?? null,
            },
          ]
        : null,
      // 顧客向け電子レシート (PayerReceipt) の発生元 / 表示 locale。
      sourceRoute: '/pay',
      locale,
    }),
    [
      deployment.chainId,
      deployment.address,
      chainSlug,
      params.token,
      effectiveGas,
      params.to,
      isStandard,
      breakdown.merchantReceives,
      breakdown.feeAmount,
      amountWei,
      amountStr,
      listAmountHuman,
      params.discount,
      deployment.decimals,
      t,
      networkFeeEquivalent,
      address,
      params.priceRefAmount,
      params.fxRate,
      params.storeName,
      params.productName,
      params.memo,
      params.taxRate,
      params.taxCategory,
      params.receiptNo,
      params.invoiceNo,
      locale,
    ],
  );
  // relay 成功/失敗/pending を既存の gasless 履歴経路に流す合成 snapshot。relay は userOp/receipt
  // block を持たないため両者 null。amount は mutate() の variables で固定し drift を避ける。
  // recover は hook と同一式で split を再計算: feeAmount(=サービス料) は常に 0、ネットワーク手数料
  // 相当額 = 回収した gas (feeValue)、merchantAmount は customer 上乗せなら満額・merchant 吸収なら
  // 満額−fee、saleAmount は請求額 (value)。free は fee=0・netFee=0。pending は status='pending'。
  const relayHistoryGasless = useRelayGaslessSnapshot(
    relay,
    relay.restoredIntent
      ? relay.restoredIntent.routeKind === 'recover'
      : useRecover,
    relay.restoredIntent?.chainId ?? deployment.chainId,
  );
  const restoredRelayPayment =
    useRelay && relay.restoredIntent != null;
  // 通常決済: hook の restoredFromStorage は利用料の再送 (retryFee) で false に戻るので、復元した試みの印 (restoredAttempt・
  // 新しい mutate でだけ false) も見る (第 10 回レビュー H-U: 復元した別の支払いの利用料を再送した後の完了を、この画面の
  // 店・額で履歴・控えに書かない)。
  const restoredStandardPayment =
    isStandard && (standard.restoredFromStorage || standard.restoredAttempt);
  // 永続化を許可された on-chain metadata だけでは元の product/memo/receipt 文脈を再構成できない。
  // 復元済み hash を現在の /pay URL の履歴・控えへ誤帰属させる波及を断ち、hash の成功表示だけ残す。
  const gaslessForHistory =
    restoredRelayPayment
      ? { error: null }
      : useRelay
        ? relayHistoryGasless
        : gasless.variables?.amountUnknown
          // 着金の額が分からない支払いは、推測の額を履歴・控えに書かず、取引の番号だけを出す。
          ? { error: null }
          : gasless;
  const standardForHistory = restoredStandardPayment
    ? { phase: 'idle', error: null }
    : standard;
  // この画面で送っていない決済 (前の画面で確認待ちになった Pimlico の UserOp を、ここで再照会して確定した等) には、
  // この画面の明細 (値引きを含む) を付けない。金額の違う会計の明細を付けると、控えの 小計 / 値引き / 合計 と
  // インボイスの対価が支払額と食い違う (明細が無ければ控えは支払額の 1 行で組まれる)。
  const unattributedHistoryCtx = useMemo(() => ({ ...historyCtx, lineItems: null }), [historyCtx]);
  // 確定したのが、この画面から最後に送った支払いとは別の Pimlico の intent (「同じ送信内容を再確認」で前の支払いを確定した等)
  // のときは、完了の overlay に最後の送信の金額を出さない (第 10 回レビュー A-1)。履歴・控えは usePaymentHistory が intent 自体の
  // 受取先・金額で書く (今の画面の店・明細と組み合わせない)。
  const gaslessSettledOtherIntent =
    !isStandard && !useRelay && gasless.settledOtherIntent;
  // 復元した前の支払いの確定が、この画面の支払いでないと証明できたか (第 10 回レビュー H-S)。結果の欄の題だけを差し替え、
  // 読み込み直しの案内と「読み込み直す」を足す (hash の行・控えは同じ)。overlay・履歴・支払いのボタンの止めの条件は上の
  // 3 つの印のままで、ここでは変えない。この mount で送った支払いは判定しない。
  // 返す値は意図して非対称 (lib/paymentFlowGuards/restoredSettlement): 比べられない欄は一致。何の波及を断つか: 同じ支払いを
  // 読み直しただけの人に「この画面の支払いではありません」と出して、もう一度払わせること (二重払い)。
  // 額は URL で決まるとき (金額ありの QR) だけ比べる。金額なしの QR は、読み込み直すと入力欄が空に戻るので、今の入力の値を
  // 渡さない (渡すと、同じ支払いを読み直した後に別の額を打っただけで不一致になる)。額を読めない URL (amountWei = 0・
  // この画面からは払えない) も比べない。記録の額の形は、固定額の同じ支払いなら必ず URL の額と同じ: relay は free
  // (受取 = 額・利用料 0) かお店が利用料を負担する recover (受取 + 利用料 = 額)、通常決済とガスレスは saleAmount = 額。
  const settlementScreen = unkeyedSettlementScreen(params.to, params.token, isFixed && amountWei > 0n ? amountWei : null);
  const foreignSettlement =
    (restoredRelayPayment || restoredStandardPayment || gaslessSettledOtherIntent) &&
    isForeignSettlement(
      settlementScreen,
      isStandard
        ? { kind: 'standard', record: standard.lastSubmittedParams }
        : useRelay
          // /pay の relay は注文に束縛しない (order を渡さない)。
          ? { kind: 'relay', bound: false, record: relay.restoredIntent }
          : { kind: 'gasless', record: gasless.variables },
    );
  const settledTitle = t(foreignSettlement ? 'foreignSettlementTitle' : 'successTitle');
  const reloadNotice = { body: t('foreignSettlementBody'), label: t('foreignSettlementReload') };
  const settledReload = foreignSettlement ? reloadNotice : undefined;
  // 通常決済・relay の画面で確かめ直したガスレスの支払いが、この画面の支払いでないと証明できたか (同じ判定。この画面で
  // 送った支払いも比べるが、その内容は必ず一致する)。この画面の支払いが済んで
  // いれば、読み込み直しは案内しない (もう一度払わせない)。
  const foreignElsewhere =
    gaslessSettledElsewhere &&
    isForeignSettlement(settlementScreen, { kind: 'gasless', record: gasless.variables });
  // merchantBlockNumber = お店への送金は確定済み (確定の後の再照会に失敗して data が外れても残る)。
  const paidHere =
    (isStandard ? !!standard.data || standard.merchantBlockNumber !== undefined : !!relay.data?.success) || !!crossChainResult;
  usePaymentHistory(
    directAttemptSnapshotRef.current?.historyCtx ?? unattributedHistoryCtx,
    gaslessForHistory,
    standardForHistory,
  );

  const onCrossChainAttemptStart = useCallback(
    (attemptAmount: bigint) => {
      preloadPaymentParts(PaymentResultPanel);
      const amountHuman = formatUnits(attemptAmount, deployment.decimals);
      const attemptHistoryCtx = snapshotHistoryCtx({
        ...historyCtx,
        merchantAmount: attemptAmount,
        feeAmount: 0n,
        saleAmount: attemptAmount,
        networkFeeEquivalent: null,
        // 値引きのある会計は 値引き前の 1 行 + 値引き のまま (支払額で上書きすると 小計 − 値引き = 合計 が崩れる)。
        // 値引きは金額ありの QR だけなので、試みる額は historyCtx を組んだ支払額と同じ。
        lineItems: params.discount
          ? historyCtx.lineItems
          : historyCtx.lineItems?.map((item) => ({
              ...item,
              unitPrice: amountHuman,
              amount: amountHuman,
            })) ?? null,
      });
      crossChainAttemptSnapshotRef.current = {
        amountDisplay: formatTokenAmount(attemptAmount, deployment),
        amountHuman,
        historyCtx: attemptHistoryCtx,
      };
      setCrossChainLocked(true);
      setRecordScan(false);
    },
    [deployment, historyCtx, params.discount],
  );
  const onCrossChainExecutingChange = useCallback((executing: boolean) => {
    // 切断中の子は請求の記録を見られない。ここでロックを外すと、つなぎ直した直後の描画で直接の支払いが開く。
    // 走査済みの印も消し、記録があれば、つなぎ直した子が走査して報告するまで待たせる。
    if (!address) {
      setArcScannedScope('');
      return;
    }
    setCrossChainLocked(executing);
    setArcScannedScope(arcRecoveryScope);
  }, [address, arcRecoveryScope]);
  const onCrossChainSuccess = useCallback(
    (result: ExecuteResult) => {
      setCrossChainResult(result);
      setCrossChainLocked(false);
      const snapshot = crossChainAttemptSnapshotRef.current;
      if (!snapshot) return;
      const ctx = snapshot.historyCtx;
      // 明細と合計欄 (小計・値引き・消費税) は同一チェーンの控えと同じ組み立て (payerReceiptSale)。明細・値引き・
      // 税率は試みた時点で固定した ctx から取る (完了までに URL が変わっても、明細・小計・値引き額・税額がそろう)。
      const sale = payerReceiptSale({
        asset: params.token,
        gross: snapshot.amountHuman,
        lineItems: ctx.lineItems,
        single: {
          productName: ctx.productName ?? null,
          taxRate: ctx.taxRate ?? null,
          taxCategory: ctx.taxCategory ?? null,
          memo: ctx.memo ?? null,
          name: ctx.storeName?.trim() || null,
        },
      });
      // localStorage 控えの失敗を成立済み cross-chain 決済へ波及させない処理は、
      // appendPayerReceipt 内の既存 no-throw storage 境界に委ねる。
      appendPayerReceipt(
        buildPayerReceipt({
          gatewayTransferSpecHash: result.path === 'gateway' ? result.transferSpecHash : undefined,
          txHash: result.mintTxHash,
          chainId: result.destChainId,
          asset: params.token,
          tokenAddress: deployment.address,
          amount: snapshot.amountHuman,
          merchantAddress: params.to,
          merchantName: params.storeName ?? null,
          // 支払者は試みた時点で固定した ctx の接続先 (第 9 回レビュー A-4)。完了までに別のウォレットへ切り替えても、
          // 切り替えた先を控えの支払者にしない (Gateway の hash の無い控えも同じ。控えは後から支払者を直さない)。
          payerAddress: ctx.customer,
          paymentMode: 'cross-chain',
          gasMode: 'customer',
          ...sale,
          totalAmount: snapshot.amountHuman,
          memo: params.memo ?? null,
          receiptNo: params.receiptNo ?? null,
          anchorAmount: ctx.anchorAmount,
          anchorSymbol: ctx.anchorSymbol
            ? displaySymbolFor(ctx.anchorSymbol)
            : null,
          fxRate: ctx.fxRateUsdcJpy,
          sourceRoute: '/pay',
          locale,
        }),
      );
    },
    [
      deployment.address,
      locale,
      params.memo,
      params.receiptNo,
      params.storeName,
      params.to,
      params.token,
    ],
  );

  function onSubmit() {
    if (!canSubmit) return;
    const previousRoute = attemptRouteRef.current;
    const previousSnapshot = directAttemptSnapshotRef.current;
    if (isStandard) undoAttemptRef.current = null;
    else undoAttemptRef.current ??= () => {
      // 通常決済への切り替えで外れた固定は戻さない。前の relay の固定も戻さない (戻すと、エラーの消えた画面で通常決済へ切り替え
      // られない。結果が分からない・確認待ちの relay を保持している間は、押しても同じ payload の再送か照会になり、ここへは来ない)。
      if (attemptRouteRef.current) attemptRouteRef.current = previousRoute?.kind === 'relay' ? null : previousRoute;
      directAttemptSnapshotRef.current = previousSnapshot;
    };
    attemptRouteRef.current = route;
    // 確かめ直す押下は、この画面で送ったときの引数と値を使う。読み込み直した後で、見積もりが無い・見積もりが請求額を超えている
    // (着金が 0 と出る) ときは、額は分からないままにする。
    const amountUnknown = recheck && (activeQuote.data === undefined || merchantUnderflow);
    // 別の画面で進行中 (busyElsewhere) で止まった押下は、何も送っていないので使わない。
    const sent = recheck && circleUnsettled && circleKey !== 'busyElsewhere' && previousSnapshot?.gasless?.content === circleContent
      ? previousSnapshot.gasless.params
      : undefined;
    const payment = sent ??
      (amountUnknown && isMerchantGas ? { ...gaslessParams, amountUnknown } : gaslessParams);
    if (!sent) {
      directAttemptSnapshotRef.current = {
        amountDisplay: amountUnknown ? '' : fmt(totalCustomerOutflow),
        amountHuman: formatUnits(amountWei, deployment.decimals),
        historyCtx: snapshotHistoryCtx(historyCtx),
        // 確かめ直しただけの引数は、送ったときのものではないので覚えない (記録を読み終わる前の押下も、中で確かめ直しになりうる)。
        ...(!isStandard && !useRelay && circleRecord === 'none' ? { gasless: { content: circleContent, params: payment } } : {}),
      };
    }
    // 完了画面のチャイムを iOS でも鳴らせるよう、この gesture 内で AudioContext を解錠。
    primeChimeAudio();
    preloadPaymentParts(PaymentResultPanel);
    if (isStandard) {
      // standard mode: EOA から merchant transfer + fee transfer の 2 件直列。
      // split つきの QR は standard で送信させない (splitBlock) ため breakdown を直接使う。
      const standardParams = {
        tokenAddress: deployment.address,
        merchant: params.to,
        merchantAmount: breakdown.merchantReceives,
        feeReceiver: env.feeReceiver,
        feeAmount: breakdown.feeAmount,
        chainId: deployment.chainId,
        // 店舗売上 gross は商品小計。顧客上乗せ手数料を merchantAmount に加算しない。
        saleAmount: amountWei,
      };
      // 会計の印 (K4b): 押した瞬間に同期で読む (await を挟まない)。無ければ今までどおり引数 1 つで呼ぶ (bk の無い URL・対象でない会計は、印を足す前と同じ)。
      const stdMark = takeStdBillMark();
      if (stdMark) standard.mutate(standardParams, stdMark);
      else standard.mutate(standardParams);
    } else if (useRelay) {
      // JPYC EIP-3009 relay: 顧客が transferWithAuthorization に署名 → Gelato が gas 負担で submit。
      // fee=0・gas は OpenPay 肩代わりなので、全額 (amountWei) をそのまま merchant へ単発送金。
      // 会計ごとの印 (URL の `bk`) があれば文字列のまま渡す (使うかどうかは hook が決める・lib/url/billKey.ts)。
      const billKey = readBillKeyParam();
      relay.mutate({
        merchant: params.to,
        value: amountWei,
        gasMode: effectiveGas,
        ...(billKey ? { billKey } : {}),
      });
    } else {
      gasless.mutate(recheck ? { ...payment, recoverOnly: true } : payment);
    }
  }

  function switchToStandard() {
    // 進行中/曖昧な relay attempt から standard へ切り替わると二重払いになりうる。
    // fallback-safe な pre-broadcast error のときだけ固定を解き、従来の切替を許可する。
    if (
      relay.isPending ||
      relayAmbiguous ||
      (attemptRouteRef.current?.kind === 'relay' &&
        !isFallbackSafeRelayError(relay.error))
    ) {
      return;
    }
    attemptRouteRef.current = null;
    setModeOverride('standard');
  }

  // ネイティブガストークンの symbol を viem chain 経由で取得 (chain-aware)。
  // Polygon = POL / Kaia = KAIA / Base/Arbitrum/Optimism = ETH を自動 resolve。
  // standard モード説明 + gasInfoJpyc / gasInfoUsdc の tooltip {nativeToken}
  // placeholder の両方で使用する。
  const nativeToken = requiredChain.nativeCurrency.symbol;

  // ERC20 Paymaster の Token Approval Checker リンク (chain 別 explorer)。
  // Etherscan 系 (basescan / arbiscan / optimistic.etherscan / polygonscan) は
  // /tokenapprovalchecker パスを共通で持つ。
  const explorerBase = blockExplorerUrl(deployment.chainId);
  const approvalCheckUrl =
    isErc20Paymaster && address && explorerBase
      ? `${explorerBase}/tokenapprovalchecker?search=${address}`
      : undefined;

  // 「署名安心 UX」(plans/sign-reassurance-ux.md・P1+P2)。経路別に kind を出し分ける
  // (計画 §3.3 経路別コピーマトリクス・署名内容は不変・表示のみ)。Pimlico 7702 経路 (USDC の erc20 など。
  // JPYC の split は splitBlock で送信させない) はスコープ外なので出さない (計画 §2)。
  //   (a) relay free (forwarder 未設定): jpyc-relay-free フルパネル。preview は relay.mutate
  //       ({ merchant: params.to, value: amountWei }) と同一変数から導出し、ウォレットに出る
  //       生の数字 (value) と OpenPay 表示の乖離をゼロにする。testnet 等 forwarder 無し chain 用。
  //   (a') relay recover (forwarder 設定済・本番 Polygon/Kaia): jpyc-relay-recover フルパネル (P4)。
  //       to=forwarder (決済コントラクト)・customer は value+fee をウォレットに出すため、照合表で
  //       内訳を説明する。preview は relay.mutate の変数 (params.to / amountWei / params.gas) と
  //       同一ソース。forwarder 無しなら build が null → free 経路へ倒れる。
  //   (b) standard: 通常の送金確認 1 行ヒント。
  //   (c) Circle (USDC gasless): usdc-permit。permitCap は circle quote の permitAmount を
  //       formatUnits (未取得なら省略)。split があれば transferCount を渡す。
  const showRelayFree =
    useRelay &&
    jpycForwarderFor(chainId ?? deployment.chainId) === null &&
    amountWei > 0n;
  const recoverPreview =
    useRecover && amountWei > 0n
      ? buildJpycRecoverSignPreview({
          value: amountWei,
          merchant: params.to,
          storeName: params.storeName,
          decimals: deployment.decimals,
          displaySymbol: deployment.displaySymbol,
          chainId: chainId ?? deployment.chainId,
          gasMode: effectiveGas,
        })
      : null;
  const signReassurance: SignReassuranceProps | null = showRelayFree
    ? {
        kind: 'jpyc-relay-free',
        preview: buildJpycRelaySignPreview({
          value: amountWei,
          merchant: params.to,
          storeName: params.storeName,
          decimals: deployment.decimals,
          displaySymbol: deployment.displaySymbol,
        }),
        awaiting: relay.isPending,
      }
    : recoverPreview
      ? {
          kind: 'jpyc-relay-recover',
          preview: recoverPreview,
          awaiting: relay.isPending,
        }
      : isStandard
      ? { kind: 'standard' }
      : isCircle && amountWei > 0n
        ? {
            kind: 'usdc-permit',
            amountHuman: formatUnits(amountWei, deployment.decimals),
            symbol: deployment.displaySymbol,
            permitCapHuman:
              circlePermitAmount !== undefined
                ? formatUnits(circlePermitAmount, deployment.decimals)
                : undefined,
            // split の追加受取人 + primary を 1 permit で行うので transferCount = 1 + extras。
            transferCount: hasSplit ? 1 + (params.split?.length ?? 0) : undefined,
            awaiting: gasless.isPending,
          }
        : null;

  // Recover モードの手数料開示に渡す請求額。recover でなければ null で非表示。
  const recoverBillAmount = useRecover && amountWei > 0n ? amountWei : null;

  // PayPay 風 大型成功 overlay の payload (Phase 1.4)。従来は gasless / relay / standard 経路ごとに
  // 3 連で SuccessOverlay を出していたのを、各経路と byte 一致する payload 1 個に集約する。各ガードは
  // 従来の overlay 呼び出しと完全同一 (relay は userOpHash/blockNumber を省き、standard は userOpHash を
  // 省く = undefined)。金額は submit gesture で固定した attempt snapshot だけを読む。未成功または
  // snapshot 不在のときは null とし、成功時の live 入力を控えとして表示しない。
  const directAttemptAmountDisplay =
    directAttemptSnapshotRef.current?.amountDisplay;
  const crossChainAttemptAmountDisplay =
    crossChainAttemptSnapshotRef.current?.amountDisplay;
  const successOverlayPayload: PaymentSuccessOverlayPayload | null =
    crossChainResult?.mintTxHash && crossChainAttemptAmountDisplay
      ? {
          amountDisplay: crossChainAttemptAmountDisplay,
          txHash: crossChainResult.mintTxHash,
          explorerBase: blockExplorerUrl(crossChainResult.destChainId),
          merchantAddress: params.to,
        }
      : !isStandard &&
          !useRelay &&
          gasless.data &&
          gasless.data.success &&
          !gaslessSettledOtherIntent &&
          directAttemptAmountDisplay
      ? {
          amountDisplay: directAttemptAmountDisplay,
          txHash: gasless.data.txHash,
          userOpHash: gasless.data.userOpHash,
          blockNumber: gasless.data.blockNumber,
          explorerBase,
          merchantAddress: params.to,
        }
      : useRelay &&
          relay.data &&
          relay.data.success &&
          relay.data.txHash &&
          directAttemptAmountDisplay
        ? {
            amountDisplay: directAttemptAmountDisplay,
            txHash: relay.data.txHash,
            explorerBase,
            merchantAddress: params.to,
          }
        : isStandard && standard.data && directAttemptAmountDisplay
          ? {
              amountDisplay: directAttemptAmountDisplay,
              txHash: standard.data.merchantTxHash,
              blockNumber: standard.data.blockNumber,
              explorerBase,
              merchantAddress: params.to,
            }
          : null;

  return (
    <div className="space-y-6">
      <header className="rounded-3xl bg-gradient-to-br from-brand to-brand-dark p-6 text-white shadow-lift">
        <p className="text-sm uppercase tracking-wider opacity-80">
          {t('title')}
        </p>
        <p className="mt-1 text-xs opacity-70">{requiredChain.name}</p>
        <div className="mt-4">
          <p className="text-xs opacity-80">{t('amountHeader')}</p>
          {isFixed ? (
            <>
              <p className="mt-1 text-4xl font-bold tracking-tight">
                {fixedAmount} {deployment.displaySymbol}
              </p>
              {/* 決済QR の値引き: 値引き前の額と値引き額 (払う額は上の額のまま)。 */}
              {listAmountHuman && params.discount && (
                <p className="mt-1 text-sm opacity-90">
                  {t('discountLine', {
                    subtotal: listAmountHuman,
                    discount: params.discount,
                    symbol: deployment.displaySymbol,
                  })}
                </p>
              )}
            </>
          ) : (
            <div className="mt-2">
              {/* 記録を調べている間だけのロックでは閉じない (支払うボタンは閉じたまま)。閉じると 1 文字打つたびに入力が途切れる。 */}
              <input
                type="text"
                inputMode="decimal"
                value={inputAmount}
                disabled={directFlowPending || (crossChainLocked && !recordScan) || settledNoRetry}
                onChange={(e) =>
                  setInputAmount(e.target.value.replace(/[^\d.]/g, ''))
                }
                placeholder={deployment.symbol === 'jpyc' ? '1000' : '10.00'}
                className="w-full rounded-lg bg-white/15 px-3 py-2 text-2xl font-bold text-white placeholder:text-white/50 focus:bg-white/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
              />
              <p className="mt-1 text-xs opacity-70">
                {t('amountInputHint', { symbol: deployment.displaySymbol })}
              </p>
            </div>
          )}
        </div>
      </header>

      <RecoverFeeNotice
        billAmount={recoverBillAmount}
        chainId={deployment.chainId}
        gasMode={effectiveGas}
      />

      {/* 動的 QR (FX 換算) の文脈表示: 元の円価格 ≈ 請求トークン額 + 生成時レート + 残り時間。
          refAmt + fxRate が URL に在るときのみ。anchor token は QR token の counterpart。 */}
      {params.priceRefAmount && params.fxRate && (
        <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
          <p className="text-sm font-semibold text-slate-700">
            {t('fxAnchorLine', {
              refAmt: params.priceRefAmount,
              anchorSymbol: anchorDisplay,
              amount: fixedAmount,
              symbol: deployment.displaySymbol,
            })}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {t('fxRateLine', { rate: params.fxRate })}
          </p>
          {params.expiresAt !== undefined &&
            timeMeasured &&
            (expired ? showExpired && (
              <p className="mt-1 text-xs font-medium text-amber-700">
                {t('fxExpiredShort')}
              </p>
            ) : (
              <p className="mt-1 text-xs text-slate-500">
                {t('fxRemaining', { time: formatRemaining(remainingSeconds) })}
              </p>
            ))}
        </div>
      )}

      {/* UI 上の期限目安超過: この画面では支払いをブロックし、再生成を促す。
          未署名 exp のためサーバ強制ではない旨は expiredBody で明示する。 */}
      {showExpired && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-semibold">{t('expiredTitle')}</p>
          <p className="mt-1 text-xs">{t('expiredBody')}</p>
        </div>
      )}

      {/* 分配 (split) つきの QR を払えない組み合わせの案内。送信は derivePayGuards の splitBlocked で止める。 */}
      {splitNotice && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-semibold">
            {splitNotice === 'jpyc'
              ? t('splitBlockedJpycTitle')
              : splitNotice === 'standard'
                ? t('splitBlockedStandardTitle')
                : t('splitBlockedWalletTitle')}
          </p>
          <p className="mt-1 text-xs">
            {splitNotice === 'jpyc'
              ? t('splitBlockedJpycBody')
              : splitNotice === 'standard'
                ? t('splitBlockedStandardBody')
                : t('splitBlockedWalletBody')}
          </p>
        </div>
      )}

      {/* 払えないウォレット (7702 でない contract の口座) と見分けたときは、ガス代が要るとは言い切らない文にする (この口座の
          通常決済は、ウォレットの側でガス代を払う仕組みのことがある・ウォレットの確認画面に出る)。 */}
      {isStandard && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-semibold">{t(unsupportedWallet ? 'standardModeUnsupportedTitle' : 'standardModeTitle')}</p>
          <p className="mt-1 text-xs">
            {params.chain === 'arc'
              ? t('standardModeArcBody')
              : t(unsupportedWallet ? 'standardModeUnsupportedBody' : 'standardModeBody', { nativeToken })}
          </p>
        </div>
      )}

      {/* split つきの QR では「通常決済へ切替」を出さない (上の splitNotice が理由を案内する)。 */}
      {saFallback && !hasSplit && (
        <SmartAccountFallbackBanner
          delegateAddress={saError.delegateAddress}
          nativeToken={nativeToken}
          reason={
            saError.i18nKey === 'errorPristineNoBootstrap'
              ? 'pristine'
              : 'incompatible'
          }
          canFallbackToStandard
          onSwitchToStandard={switchToStandard}
        />
      )}

      <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-card">
        <h2 className="text-sm font-semibold text-slate-700">
          {t('breakdownTitle')}
        </h2>
        <dl className="mt-3 space-y-2 text-sm">
          {splitBreakdown
            ? splitBreakdown.recipients.map((r, i) =>
              breakdownRow(
                {
                  label: t(
                    i === 0 ? 'primaryRecipientRow' : 'splitRecipientRow',
                    { percent: r.percent, addr: shortAddress(r.to) },
                  ),
                  value: amountHidden && isMerchantGas ? '—' : fmt(r.amount),
                },
                r.to,
              ),
            )
            : breakdownRow({
              label: t('merchantRowAfterFee'),
              value: amountHidden && isMerchantGas ? '—' : fmt(breakdown.merchantReceives),
            })}
          {/* fee=0 のとき手数料行は非表示 (Phase 1 alpha)。 */}
          {(splitBreakdown ? splitBreakdown.feeAmount : breakdown.feeAmount) >
            0n &&
            breakdownRow({
              label: t('feeRow'),
              value: fmt(
                splitBreakdown ? splitBreakdown.feeAmount : breakdown.feeAmount,
              ),
            })}
          {/* 分配のため払えない QR (splitBlock) では、ネットワーク手数料の行と下の注記を出さない
              (「OpenPay が負担」等の約束を、払えない状態で見せない)。受取人ごとの内訳は残す。
              払えないウォレット (7702 でない contract の口座) と見分けた通常決済は、ガス代をウォレットの側で払う仕組みのことが
              あるので、通常決済の行と合計と注記で「ウォレット側で gas を払う」と言い切らない (上の枠の文と同じ扱い)。 */}
          {!splitBlocked && breakdownRow(
            isStandard
              ? { label: t('gasRowStandard'), value: t(unsupportedWallet ? 'gasRowStandardValueUnsupported' : 'gasRowStandardValue') }
              : useRecover
                ? {
                  label: isMerchantGas ? t('gasRowMerchant') : t('gasRow'),
                  tooltip: t('gasInfoJpycRecover'),
                  value: fmt(relayGasEquiv),
                }
                : useRelay || isJpyc
                  // JPYC ガスレス (relay free / 非 relay sponsorship free) は無徴収。
                  // 顧客負担ではないため中立ラベル (gasRowFree)。
                  ? {
                    label: t('gasRowFree'),
                    tooltip: t('gasInfoJpycRelay'),
                    value: t('gasRowRelayFree'),
                  }
                  : {
                    label: isMerchantGas ? t('gasRowMerchant') : t('gasRow'),
                    tooltip: isCircle
                      ? t('gasInfoUsdcCircle', { nativeToken })
                      : isErc20Paymaster
                        ? t('gasInfoUsdc', { nativeToken })
                        : t('gasInfoJpyc', { nativeToken }),
                    value:
                      gasAmount !== undefined
                        ? t('gasRowValue', { amount: fmt(gasAmount) })
                        : t('gasRowPending'),
                  },
          )}
          <div className="my-2 border-t border-slate-200" />
          {/* 払えない QR (splitBlock) では手数料の行を出さないので、合計のラベルも手数料に触れない
              「顧客支払額」(既存の customerMerchantGas) にそろえる。 */}
          {breakdownRow({
            label: splitBlocked
              ? t('customerMerchantGas')
              : isStandard
                ? t(unsupportedWallet ? 'customerStandardUnsupported' : 'customerStandard', { nativeToken })
                : isMerchantGas
                  ? t('customerMerchantGas')
                  : t('customerCustomerGas'),
            value: amountHidden && !isMerchantGas ? '—' : fmt(totalCustomerOutflow),
            strong: true,
          })}
        </dl>
        {merchantGasActive && !isStandard && (
          <p className="mt-3 text-xs text-emerald-700">
            {t('merchantGasHint')}
          </p>
        )}
        {!splitBlocked && (
          <p className="mt-4 text-xs text-slate-500">
            {isStandard
              ? t(unsupportedWallet ? 'standardBatchHintUnsupported' : 'standardBatchHint')
              : useRecover
                ? t('gaslessBatchHintJpycRecover')
                : useRelay || isJpyc
                  ? t('gaslessBatchHintJpycRelay')
                  : splitBreakdown
                  ? t('splitBatchHint', {
                      count: splitBreakdown.recipients.length,
                    })
                  : isErc20Paymaster
                    ? t('gaslessBatchHintUsdc')
                    : t('gaslessBatchHintJpyc')}
          </p>
        )}
        {approvalCheckUrl && (
          <p className="mt-2 text-xs">
            <a
              href={approvalCheckUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="text-slate-500 underline hover:text-slate-700"
            >
              {t('approvalCheckLink')} ↗
            </a>
          </p>
        )}
      </section>

      {/* 初回向け 3 ステップ視覚ガイド (未接続時のみ・「アプリ/登録不要」)。 */}
      {!isConnected && <PayStepStrip />}

      <section
          ref={walletSectionRef}
          className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-slate-700">
          {t('walletSection')}
        </h2>
        <ConnectButton />

        {isConnected && wrongChain && (
          <button
            type="button"
            onClick={() => switchChain({ chainId: requiredChain.id })}
            disabled={isSwitching}
            className="w-full rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-600 disabled:opacity-50"
          >
            {isSwitching
              ? t('switchingChain')
              : t('switchChain', { chainName: requiredChain.name })}
          </button>
        )}
        {isConnected && wrongChain && switchFailed && (
          <p role="alert" className="text-xs leading-relaxed text-red-700">
            {t('switchChainFailed', { chainName: requiredChain.name })}
          </p>
        )}

        {isConnected && !wrongChain && balance !== undefined && (
          <div className="text-xs text-slate-500">
            {t('balanceLabel')}{' '}
            <span className="font-mono">{fmt(balance)}</span>
          </div>
        )}

        {insufficientBalance && !recheck && !circleResult?.success && (
          <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
            <p>
              {t('insufficientBalance', {
                amount: fmt(totalCustomerOutflow),
              })}
            </p>
            {balance !== undefined && totalCustomerOutflow > balance && (
              <p className="mt-0.5 font-semibold">
                {t('insufficientShortfall', {
                  amount: fmt(totalCustomerOutflow - balance),
                })}
              </p>
            )}
            <OnrampCta token={params.token} namespace="PaymentForm" />
          </div>
        )}

        {/* Cross-chain hint: USDC かつ params.crossChain !== false の時のみ
            mounting (hint 内部でも guard あり)。target chain で balance 不足
            だが他 chain / Gateway に balance がある時、代替 path を提示する。
            JPYC は Gateway / CCTP V2 非対応のため自動 skip。 */}
        {params.token === 'usdc' && crossChainSession.key && (
          <CrossChainHint
            key={crossChainSession.key}
            token={params.token}
            // この UI の期限目安超過時は代替 cross-chain 経路 (CrossChainHint 内の独自 Pay) も封じる。
            // これがないと main ボタンを block しても cross-chain chooser から支払えてしまう。
            // split つきの QR も封じる: cross-chain は recipient (主受取人) へ全額を 1 件で送り、分配を黙って
            // 無視するため (通常決済への切替を止めたのと同じ理由)。保存済み Gateway の回復は enabled と独立に残る。
            enabled={params.crossChain !== false && !expired && !hasSplit}
            targetChainId={requiredChain.id}
            recipient={params.to}
            requiredAtomic={amountWei}
            feeReceiver={env.feeReceiver}
            displayDecimals={deployment.decimals}
            tokenAddress={deployment.address}
            // 直接送金がガスレスなのは「ガスレスモード かつ smart account が実際に
            // 構築済 (saData あり)」時のみ。pristine/未対応の fallback、init 失敗、
            // 取得中はいずれも gasless 不可なので chooser でも「ガス代要」と表示する。
            directIsGasless={!isStandard && !!saData}
            // 結果の分からない支払いがある間は、新しい別チェーン払いを止める。前に始めた別チェーン払いがあるとき (子がロックを報告して
            // いる) は、その続きを押せるように画面では止めず、新しい送金だけを子の関所で止める (newTransferBlocked)。
            // 通常決済・relay の画面で確かめ直したガスレスの支払いが成功していたときも同じ。
            newTransferBlocked={circlePaymentUnsettled || gaslessSettledElsewhere}
            executionDisabled={directFlowPending || directSettledNoRetry || ((circlePaymentUnsettled || gaslessSettledElsewhere) && !crossChainLocked)}
            paymentCompleted={!!crossChainResult}
            onAttemptStart={onCrossChainAttemptStart}
            onExecutingChange={onCrossChainExecutingChange}
            onRecordScanChange={setRecordScan}
            onSuccess={onCrossChainSuccess}
            suspended={crossChainSession.suspended}
            onRunningChange={crossChainSession.onRunningChange}
          />
        )}
      </section>

      {/* 払えないウォレットの署名前の案内 (支払いボタンの上・ボタンは押せるまま)。 */}
      {unsupportedPreflightActive && (
        <RelayFallbackBanner
          message=""
          nativeToken={nativeToken}
          onSwitchToStandard={switchToStandard}
          unsupportedWallet
        />
      )}

      {/* 署名安心パネル/ヒント (Pay ボタン直上)。経路別に kind を出し分ける (計画 §3.3)。
          relay free=フルパネル / standard=1 行ヒント / Circle USDC=usdc-permit。recover と
          Pimlico 7702 はスコープ外で出さない。署名/確認待ち中は待機表示に置換する。
          表示専用で決済ロジックには触れない。 */}
      {signReassurance && !recheck && !circleResult?.success && <SignReassurance {...signReassurance} />}

      <button
        type="button"
        // 未接続時 (期限切れ・split を払えない QR を除く): 押せない「ウォレットを接続」を解消し、タップで
        // ウォレット選択へスクロール (#266 CheckoutForm と同型・決済フロー不変)。
        onClick={
          !expired && !splitBlocked && !isConnected
            ? () =>
                  walletSectionRef.current?.scrollIntoView({
                    behavior: 'smooth',
                    block: 'center',
                  })
            : onSubmit
        }
        disabled={(expired || splitBlocked || isConnected) && !canSubmit}
        className="w-full rounded-xl bg-brand px-4 py-3 text-base font-semibold text-white shadow hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
      >
        {flowPending
          ? isStandard
            ? phaseLabel(standard.phase, t)
            : t('btnSending')
          : recheck
          ? t('responseUnknownRetryButton')
          : amountHidden
          ? settledTitle
          : showExpired
            ? t('btnExpired')
            : splitBlocked
            ? t('btnSplitBlocked')
            : !isConnected
            ? t('btnConnect')
            : wrongChain
              ? t('btnSwitchChain')
              : !isStandard && !useRelay && !saData
                ? t('btnSaInit')
                : !gasQuoteReady
                  ? t('btnGasQuoteLoading')
                  : breakdown.merchantReceives === 0n
                    ? t('btnEnterAmount')
                    : t('btnPay', { amount: fmt(totalCustomerOutflow) })}
      </button>

      {/* standard receipt RPC が読めない間は broadcast 済み tx の成否が不明。
          main Pay / fee retry は出さず、同じ hash の receipt 再照会のみ許可する。 */}
      {isStandard && standard.isUnknown && (
        <PaymentStatusPanel
          title={t('standardUnknownTitle')}
          body={t('standardUnknownBody')}
          titleWithIcon
          showSpinner
          identifier={standardUnknownTxHash}
          explorerHref={
            standardUnknownTxHash && explorerBase
              ? `${explorerBase}/tx/${standardUnknownTxHash}`
              : undefined
          }
          explorerLabel={t('pendingExplorerLink')}
          actionLabel={t('standardReceiptRetryButton')}
          onAction={() => standard.retryReceipt()}
        />
      )}

      {/* Pimlico receipt RPC が不確定な間は新しい UserOperation を作らず、保持した
          userOpHash の receipt 再照会だけを許可する。文言は relay unknown と共通。 */}
      {gaslessAmbiguous && (
        <PaymentStatusPanel
          title={t('responseUnknownTitle')}
          body={t('responseUnknownBody')}
          titleWithIcon
          showSpinner
          identifier={gasless.pendingUserOpHash}
          actionLabel={t('responseUnknownRetryButton')}
          actionDisabled={gasless.isPending}
          onAction={gasless.retryReceipt}
        />
      )}

      {/* 前に送った USDC ガスレスの支払いの結果が分からない (読み込み直した後も)。確かめ直すのは上の「支払う」のボタンなので、
          ここには置かない。確かめ直せない経路・準備中でも、払い直す前に知らせるため出す。 */}
      {circleRecord === 'found' && !settledNoRetry && (
        <PaymentStatusPanel
          title={t('responseUnknownTitle')}
          body={t('responseUnknownBody')}
          titleWithIcon
        />
      )}

      {/* 支払い記録を保存できない端末では gasless だけを止める (通常送信は使える)。
          「支払い確認中」とは別文言 — 送信済みかもしれない状態ではないため。
          確認中の支払いを送り直す前に保存できないとき (gaslessResendBlocked) は上の「確認中」の欄と並んで出る。
          確認中は通常送信も閉じているので、本文だけを「ブラウザの設定か別のブラウザ」の案内から「送り直せません」に替える。 */}
      {gaslessStoreUnavailable && (
        <PaymentStatusPanel
          title={t('pendingStoreUnavailableTitle')}
          body={t(gaslessResendBlocked ? 'pendingStoreUnavailableResendBody' : 'pendingStoreUnavailableBody')}
          titleWithIcon
        />
      )}

      {/* standard mode: merchant 確定 + fee 失敗のときに retry 用 button を表示。
           merchant への送金は確定済なので顧客に明示的に "あと 1 件 (手数料)" の再送を依頼。 */}
      {isStandard && standard.isFeeError && (
        <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-semibold">{t('standardFeeRetryTitle')}</p>
          <p className="text-xs">{t('standardFeeRetryBody')}</p>
          <button
            type="button"
            onClick={() => {
              preloadPaymentParts(PaymentResultPanel);
              standard.retryFee();
            }}
            className="w-full rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-600"
          >
            {t('standardFeeRetryButton')}
          </button>
        </div>
      )}

      {/* B1 Layer A: relay の API レベル失敗 (rate_limited 等) は「通常決済へ切替」banner で出し、
          下の汎用 error box は抑止する (同じ relay error の二重表示を防ぐ)。それ以外の error は
          従来どおり赤ボックス。 */}
      {relayFallbackActive ? (
        <RelayFallbackBanner
          message={relayFallbackMessage}
          nativeToken={nativeToken}
          onSwitchToStandard={switchToStandard}
          // 署名の後に、server が送り元を復元できなかった (lib/relay/relayErrorMessage.ts の signature_invalid)、または前もって
          // 払えないウォレットと見分けていた (deploy 済みの contract の口座が 65 byte の署名を返すと signature_mismatch になる。
          // どの error でも、このウォレットではガスレスで払えない)。
          unsupportedWallet={relayError.message === 'signature_invalid' || unsupportedWallet}
        />
      ) : (
        error && (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            <p className="flex items-center gap-1.5 font-semibold">
              <AlertCircle className="h-4 w-4 flex-none" aria-hidden />
              {t('errorTitle')}
            </p>
            <p className="mt-1 break-words">{error}</p>
          </div>
        )
      )}

      {/* B1 Layer B (preflight): relayer が degraded なときは署名 *前* に additive banner を出す。
          Layer A と違い汎用 error box を抑止しない (金額精度/店主受取0 など pre-submit 検証エラーを
          隠さない・Codex P1)。relay.error / relay.data があるときは出さない (排他は変数側で担保)。 */}
      {relayPreflightActive && !unsupportedPreflightActive && (
        <RelayFallbackBanner
          message={t('relayDegradedPreflight')}
          nativeToken={nativeToken}
          onSwitchToStandard={switchToStandard}
        />
      )}

      {/* ambiguity latch 中は同一 payload の再確認だけを許可し、standard fallback / 新署名を封鎖。 */}
      {relayAmbiguous && (
        <PaymentStatusPanel
          title={t('responseUnknownTitle')}
          body={
            relay.recoveryState === 'auto'
              ? t('responseUnknownAutoBody')
              : t('responseUnknownBody')
          }
          titleWithIcon
          showSpinner={relay.recoveryState === 'auto'}
          actionLabel={
            relay.recoveryState === 'auto'
              ? undefined
              : t('responseUnknownRetryButton')
          }
          actionDisabled={
            relay.recoveryState === 'auto' ? undefined : relay.isPending
          }
          onAction={
            relay.recoveryState === 'auto'
              ? undefined
              : relay.retrySamePayload
          }
        />
      )}

      {/* relay IP rate limit: idem 確認前の 429 なので main Pay / standard fallback / 再署名を
          封鎖し、保持済みの同一署名 payload の再 POST だけを許可する。 */}
      {relayIpRateLimited && !relayAmbiguous && (
        <PaymentStatusPanel
          title={t('ipRateLimitedTitle')}
          body={
            relayIpRateLimited.retryAfterSeconds === null
              ? t('ipRateLimitedBody')
              : t('ipRateLimitedBodyWithRetryAfter', {
                  seconds: relayIpRateLimited.retryAfterSeconds,
                })
          }
          actionLabel={t('ipRateLimitedRetryButton')}
          actionDisabled={relay.isPending}
          onAction={relay.retryRelay}
        />
      )}

      {crossChainResult && (
        <>
          <PaymentResultPanel
            title={t('successTitle')}
            rows={crossChainResult.mintTxHash ? [{ label: t('successTx'), value: crossChainResult.mintTxHash, copyable: true }] : []}
          />
          <PayerReceiptCompletion
            candidateIds={crossChainResult.path === 'gateway' ? [`gateway:${crossChainResult.destChainId}:${crossChainResult.transferSpecHash.toLowerCase()}`] : [crossChainResult.mintTxHash]}
          />
        </>
      )}

      {/* ガスレスの画面の完了と、通常決済・relay の画面で確かめ直した前のガスレスの支払いの結果。 */}
      {((!isStandard && !useRelay) || gaslessSettledElsewhere) && gasless.data && gasless.data.success && (
        <>
          <PaymentResultPanel
            title={gaslessSettledElsewhere ? t(foreignElsewhere ? 'foreignSettlementTitle' : 'successTitle') : settledTitle}
            reload={gaslessSettledElsewhere ? (foreignElsewhere && !paidHere ? reloadNotice : undefined) : settledReload}
            rows={[
              { label: t('successUserOp'), value: gasless.data.userOpHash, copyable: true },
              { label: t('successTx'), value: gasless.data.txHash, copyable: true },
              { label: t('successBlock'), value: gasless.data.blockNumber.toString() },
            ]}
          />
          {/* 確かめ直した支払いの欄は、結果の hash だけを出す (控えは、保存してあれば控えの一覧で見られる)。 */}
          {!gaslessSettledElsewhere && (
            <PayerReceiptCompletion
              candidateIds={[gasless.data.txHash, gasless.data.userOpHash]}
            />
          )}
        </>
      )}

      {/* relay は userOp/block を持たないため Tx Hash のみ表示 (Explorer link は overlay 側)。 */}
      {useRelay && relay.data && relay.data.success && relay.data.txHash && (
        <>
          <PaymentResultPanel
            title={settledTitle}
            reload={settledReload}
            rows={[{ label: t('successTx'), value: relay.data.txHash, copyable: true }]}
          />
          <PayerReceiptCompletion candidateIds={[relay.data.txHash]} />
        </>
      )}

      {/* relay pending: broadcast 済だが未確定。standard へ fallback させず「確認待ち」を表示
          (再送信は canSubmit の settledNoRetry で禁止)。txHash があれば Explorer で追跡。 */}
      {useRelay && !relayAmbiguous && relay.data?.pending && (
        <PaymentStatusPanel
          title={t('pendingTitle')}
          body={t('pendingBody')}
          titleWithIcon
          showSpinner
          identifier={relay.data.txHash ?? undefined}
          explorerHref={
            relay.data.txHash && explorerBase
              ? `${explorerBase}/tx/${relay.data.txHash}`
              : undefined
          }
          explorerLabel={t('pendingExplorerLink')}
        />
      )}

      {isStandard && standard.data && (
        <>
          <PaymentResultPanel
            title={settledTitle}
            reload={settledReload}
            rows={[
              {
                label: t('standardMerchantTxLabel'),
                value: standard.data.merchantTxHash,
                copyable: true,
              },
              ...(standard.data.feeTxHash
                ? [
                    {
                      label: t('standardFeeTxLabel'),
                      value: standard.data.feeTxHash,
                      copyable: true,
                    },
                  ]
                : []),
              { label: t('successBlock'), value: standard.data.blockNumber.toString() },
            ]}
          />
          <PayerReceiptCompletion candidateIds={[standard.data.merchantTxHash]} />
        </>
      )}

      {/* PayPay 風 大型成功 overlay。dismiss するまで全画面で「決済完了」+ 金額 + 時刻表示。
          gasless / relay / standard の 3 連は共通 PaymentSuccessOverlay へ集約 (payload で mode 差を
          吸収・挙動不変)。 */}
      <PaymentSuccessOverlay
        dismissed={overlayDismissed}
        payload={successOverlayPayload}
        onDismiss={() => setOverlayDismissed(true)}
      />
    </div>
  );
}

// standard mode の phase → 「送信中」ボタンラベルの翻訳。
function phaseLabel(
  phase: ReturnType<typeof useStandardPayment>['phase'],
  t: ReturnType<typeof useTranslations<'PaymentForm'>>,
): string {
  switch (phase) {
    case 'merchant-sending':
      return t('btnStandardMerchantSending');
    case 'merchant-mining':
      return t('btnStandardMerchantMining');
    case 'fee-sending':
      return t('btnStandardFeeSending');
    case 'fee-mining':
      return t('btnStandardFeeMining');
    default:
      return t('btnSending');
  }
}
