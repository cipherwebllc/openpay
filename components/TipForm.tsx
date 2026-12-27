'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import dynamic from 'next/dynamic';
import { useLocale, useTranslations } from 'next-intl';
import type { StandardPaymentParams } from '@/hooks/useStandardPayment';
import type { TipStandardApi, TipStandardState } from './TipStandardEngine';
import { formatUnits, type Address } from 'viem';
import { useAccount } from 'wagmi';
import { useSwitchChainWithFeedback } from '@/hooks/useSwitchChainWithFeedback';
import { ConnectButton } from './ConnectButton';
import { ExternalImage } from './ExternalImage';
import { SmartAccountFallbackBanner } from './SmartAccountFallbackBanner';
import { breakdownRow } from './PaymentBreakdownRows';
import { OnrampCta } from './checkout/onrampCtaLazy';
import { PaymentStatusPanel } from './checkout/paymentStatusPanelLazy';
import { TipSuccessPanel } from './checkout/tipSuccessPanelLazy';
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
// Arc standard 分岐のヘッドレス engine。Arc 選択時だけ読み込む (bundle 予算・副作用ゼロの preview)。
const TipStandardEngine = dynamic(
  () => import('./TipStandardEngine').then((m) => m.TipStandardEngine),
  { ssr: false },
);
const SignReassurance = dynamic(
  () => import('./SignReassurance').then((m) => m.SignReassurance),
  // 額が入って初めて出る。loading が無いと、読み込む間フォーム全体が隠れ、額の欄のフォーカスが外れて入力が途切れる。
  { loading: () => null },
);
// 記録があるときだけ読み込む。読めなくても、額を選んでおかないだけで、チップは送れる。
const TipAmountRecall = safeDynamic('TipAmountRecall', () => import('./TipAmountRecall').then((m) => m.TipAmountRecall));
import { useAttemptUndo } from '@/hooks/useAttemptUndo';
import { useCircleRecheck } from '@/hooks/useCircleRecheck';
import { hasCirclePending } from '@/lib/circlePendingPresence';
import { safeDynamic } from './safeDynamic';
import { useCircleUnsettled } from '@/hooks/useCircleUnsettled';
import { useBatchPayment } from '@/hooks/useBatchPayment';
import { useJpycEip3009Payment } from '@/hooks/useJpycEip3009Payment';
import { usePaymentRoute } from '@/hooks/usePaymentRoute';
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useGasQuote } from '@/hooks/useGasQuote';
import { useGasQuoteCircle } from '@/hooks/useGasQuoteCircle';
import { useErc20BalanceAndChain } from '@/hooks/useErc20BalanceAndChain';
import { logRelayFailure } from '@/lib/relay/logRelayFailure';
import { useTipAmount } from '@/hooks/useTipAmount';
import {
  effectiveGasAmount as deriveEffectiveGasAmount,
  paymentBreakdown,
  gasReimbursementValue,
  networkFeeEquivalentValue,
} from '@/lib/paymentMoney';
import { blockExplorerUrl, chainForSlug } from '@/lib/chains';
import { env } from '@/lib/env';
import { primeChimeAudio } from '@/lib/successChime';
import { isGasCongestedError } from '@/lib/gasCeiling';
import { circleErrorKey } from '@/lib/circleErrorKey';
import { isIncompatibleSmartAccountError } from '@/lib/accountDetection';
import { logger } from '@/lib/logger';
import { resolvePaymasterMode } from '@/lib/pimlico';
import { isRelayRoute } from '@/lib/paymentRoute';
import { recoverFeeValue } from '@/lib/relay/recoverFee';
import { relayErrorKey } from '@/lib/relay/relayErrorMessage';
import { isFallbackSafeRelayError } from '@/lib/relay/relayResponseError';
import { isUserRejection } from '@/lib/walletErrors';
import { deriveTipGuards } from '@/lib/paymentFlowGuards/tip';
import { isForeignSettlement } from '@/lib/paymentFlowGuards/restoredSettlement';
import { unkeyedSettlementScreen } from '@/lib/paymentFlowGuards/settlementScreen';
import { DEFAULT_CHAIN_FOR_SYMBOL, deploymentForSlug } from '@/lib/tokens';
import {
  DEFAULT_TIP_PRESETS,
  offOriginCallbackHosts,
  parseTipPreset,
  type TipParams,
} from '@/lib/url';
import { useOrigin } from '@/hooks/useOrigin';
import type { ExecuteResult } from '@/hooks/useCrossChainPayment';
import { hasSavedResume } from '@/lib/crossChain/resumePresence';
import { useCrossChainSession } from '@/hooks/useCrossChainSession';
import { formatTokenAmount } from '@/lib/format';
import { appendPayerReceipt, buildPayerReceipt } from '@/lib/payerReceipt';
import {
  buildJpycRelaySignPreview,
  buildJpycRecoverSignPreview,
} from '@/lib/signPreview';
import { ShieldCheck, ChevronDown } from 'lucide-react';
import { tipFormTheme, HEADER_SHEEN } from '@/lib/tipFormTheme';

const DEFAULT_THEME_COLOR = '#2563eb';
const TIP_MESSAGE_MIN_WEI = 10n ** 18n;

// このチップの画面が別のページの中 (iframe) で開かれているか (第 10 回レビュー H-R・user 裁定 Q7-2)。/create の
// 「サイトに埋め込む」の iframe の URL は直接のリンクと同じで印が無い (components/tip-embed-generator/snippets.ts・
// TipEmbedGenerator の tipUrl。既に貼られた埋め込みにも印は無い) ので、開いた window が最上位でないかで決める。
function isInsideFrame(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    // 何の波及を断つか: 親が別の origin のとき window.top の参照を拒むブラウザで、チップの画面が描けなくなること。
    // 投げうるのは枠の中だけ (最上位の window.top は自分自身) なので、埋め込みとして扱う。
    return true;
  }
}
const noopSubscribe = () => () => {};

export function TipForm({
  params,
  preview = false,
  recipientFromHandleConfig = false,
  avatarUrl,
}: {
  params: TipParams;
  preview?: boolean;
  /**
   * 受け取る人のアバター画像 (https)。ヘッダーの丸 (既定は表示名の頭文字) をこの画像にする。読み込めないときは頭文字に戻す。
   * 渡すのは @handle のページ (components/ReceiveMethodPicker・同じページの上に出しているプロフのアバター) と、
   * /tip/[address] の handle= がプロフのチップの受取先と一致したとき (lib/tipHandleCard.ts) だけ。URL に画像の URL は
   * 載せない。見た目だけで、送る先・金額・送信には使わない。
   */
  avatarUrl?: string;
  /**
   * 受取先 (params.to) が URL でなく handle の設定から来た (@handle のページ・components/ReceiveMethodPicker だけが true を渡す)。
   * 既定は false = 受取先は URL で決まる (/tip/[address]・/create の見本)。使うのは、復元した前の支払いの確定がこの画面の
   * チップかの判定 (下の foreignSettlement) で受取先を比べるかどうかだけで、送る先・金額・送信の制御には使わない。
   */
  recipientFromHandleConfig?: boolean;
}) {
  const t = useTranslations('TipForm');
  const tc = useTranslations('CircleErrors');
  const locale = useLocale();
  // parseTipParams は chain を常に解決するが、型上は optional。安全側で default に倒す。
  const chainSlug = params.chain ?? DEFAULT_CHAIN_FOR_SYMBOL[params.token];
  const deployment = deploymentForSlug(params.token, chainSlug);
  const requiredChain = chainForSlug(chainSlug);
  const paymasterMode = resolvePaymasterMode(deployment);
  const isErc20Paymaster = paymasterMode === 'erc20';
  // JPYC ガス無料化: JPYC ガスレスは recover を除き常に無徴収 (relay free / 非 relay
  // sponsorship free のいずれも OpenPay が gas を全額負担)。USDC は従来どおり。
  const isJpyc = deployment.symbol === 'jpyc';
  // ネイティブガストークン symbol (Polygon=POL / Kaia=KAIA / Base etc=ETH)。
  // gasInfoJpyc / gasInfoUsdc tooltip の {nativeToken} で使用。
  const nativeToken = requiredChain.nativeCurrency.symbol;
  const rawPresets =
    params.presets && params.presets.length > 0
      ? params.presets
      : DEFAULT_TIP_PRESETS[params.token];
  // URL preset の構文解釈は lib/url/tip.ts の単一パーサへ委譲する。決済額 state には
  // amount だけを渡すため、ラベル追加は金額計算・内訳・送信ロジックへ波及しない。
  const parsedPresets = useMemo(
    () =>
      rawPresets.flatMap((preset) => {
        const parsed = parseTipPreset(preset);
        return parsed ? [parsed] : [];
      }),
    [rawPresets],
  );
  const presetAmounts = useMemo(
    () => parsedPresets.map((preset) => preset.amount),
    [parsedPresets],
  );
  const themeColor = params.color ?? DEFAULT_THEME_COLOR;
  const themed = params.theme
    ? tipFormTheme(themeColor, params.theme)
    : undefined;
  const creatorName = params.name ?? '';
  const creatorMessage = params.message ?? '';
  // 読み込めなかったアバターの URL。URL が変われば自動で再試行になる (失敗の印を URL ごとに持つ)。
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
  const showAvatar = !!avatarUrl && failedAvatarUrl !== avatarUrl;

  const { address, isConnected } = useAccount();
  // 切り替えの失敗を画面に知らせ、記録に残す (hooks/useSwitchChainWithFeedback.ts)。
  const { switchChain, isPending: isSwitching, failed: switchFailed } = useSwitchChainWithFeedback('tip');

  // F7: thanksUrl が現在の origin と host が異なる第三者ホストなら、送信成功後に開くリンク先に
  // なり得るため、送信前に payer (ファン) へ明示開示する (block はしない — Discord/Patreon 等の
  // 正当な off-origin リンクが存在する)。origin 未確定は空配列。第三者 webhook (送信成功時の外部
  // POST) は退役済み (2026-10 user 裁定 R1・#655 の CSP で全滅していた) なので開示の対象に無い。
  const origin = useOrigin();
  const offOriginHosts = useMemo(
    () =>
      origin
        ? offOriginCallbackHosts([params.thanksUrl], new URL(origin).host)
        : [],
    [origin, params.thanksUrl],
  );

  // 決済経路の単一情報源 (Phase 1.1)。散在していた useRelay / useRecover / isCircle を
  // この 1 値から導出する。引数は現行どおりに算出した値で、resolver に聞くのは hooks/usePaymentRoute.ts。判定の優先順位・短絡は
  // resolvePaymentRoute が現行ロジックをそのまま再現する (挙動不変)。/pay・/checkout と同型だが、
  // Arc のみ standard、gas=customer 固定。split 非対応のため disableRelay は false、経路を固定しないので pinnedRoute は null。
  // ⚠️ chain は TipForm の現行どおり deployment.chainId で聞く (walletChainId: undefined。PaymentForm/CheckoutForm は
  // useAccount() の chainId ?? deployment.chainId だが、TipForm は chainId を読まないため差異あり)。
  //   - JPYC ガスレスを EIP-3009 relay に倒すか (flag ON + JPYC + relay 対応 chain)。OFF / 非対応 /
  //     USDC は 'pimlico-7702' で従来挙動 (Pimlico fallback)。relay は smart account / gas quote 不要で
  //     顧客が署名するだけ・自前 relayer がガス負担 (memory:jpyc-eip3009)。
  //   - recover: forwarder 設定済 chain は gas 相当額を JPYC 回収 (tip は customer 上乗せ固定)。
  //     未設定は free (OpenPay 負担)。
  //   - USDC ガスレスが Circle に解決される場合は Circle Paymaster (permit + surcharge 込み quote)。
  const { route, isStandard, useRelay, useRecover, isCircle } = usePaymentRoute({
    deployment,
    walletChainId: undefined,
    standardRequested: params.mode === 'standard',
    disableRelay: false,
    pinnedRoute: null,
  });
  // useStandardPayment は TipStandardEngine (next/dynamic) 内でだけ mount する。engine が
  // 読み込まれるまでは isRestoring=true で送信を塞ぐ (preview は engine を mount しない)。
  const [standard, setStandard] = useState<TipStandardState>(() => ({
    isRestoring: !preview,
    isPending: false,
    isUnknown: false,
    isSuccess: false,
    isMerchantError: false,
    isFeeError: false,
    hasActiveIntent: false,
    restoredFromStorage: false,
    error: null,
    merchantTxHash: undefined,
    blockNumber: undefined,
    lastSubmittedParams: null,
  }));
  const standardApiRef = useRef<TipStandardApi | null>(null);
  const [standardReady, setStandardReady] = useState(false);
  const onStandardApi = useCallback((api: TipStandardApi) => {
    standardApiRef.current = api;
    setStandardReady(true);
  }, []);
  const submittedByThisFormRef = useRef<StandardPaymentParams | null>(null);
  // 通常決済 (Arc) の二度押しの印 (同期)。最後に engine の mutate を呼んだ押下が見ていた standard (engine から届いた状態の
  // object) を持つ。
  // 何の波及を断つか: 送信のボタンを止める standard.isPending は、engine (別の component) の effect から setStandard を経て
  // 届くので、engine の hook が送信中になってから TipForm が描き直すまでに 1 描画ぶんの間がある。その間の 2 回目の押下は、
  // まだ押せるままのボタンから engine の mutate に届き、ウォレットへの要求がもう 1 つ出る (useStandardPayment は送信中の
  // mutate を新しい試みとして受ける)。両方を承認すると二重送金になる。relay・ガスレスは hook の中に試み中の印があるが、
  // 通常決済の hook は engine の向こうにあるので、印は TipForm に置く。
  // 立てる: onSubmit が engine の mutate を呼ぶ直前 (同期)。
  // 下りる: engine から次の状態が届いて描き直したとき。setStandard に届くのは毎回新しい object なので、印と一致しなくなる
  // (下ろす処理を別に持たない = 下ろし忘れる道が無い)。engine が状態を届け直すのは、送信中になった・ウォレットが断った・
  // 送信が失敗した・receipt の結果が出た・engine を作り直した (経路の切り替え・unmount の後の mount) のどれでも同じ。
  // 届いた状態が送信中なら、そこからは今までどおり canSubmit がボタンを止める (ウォレットの確認が出ている間の払い直しは、
  // 今までもこの画面からはできない)。
  // 印が残るのは「押したのに engine の状態が何も変わらない」間だけで、それは engine の mutate が何も始めなかったとき
  // (保存した試み・確認中・別の画面の要求が出たまま。同じ状態からもう一度押しても同じく何も始まらない) なので、払える押下は
  // 止めない。
  const standardPressedOnRef = useRef<TipStandardState | null>(null);
  // 出所を持たない復元 intent を現在のチップへ誤帰属させない。mutate に渡した同一 snapshot のみ採用。
  const ownsStandardAttempt = isStandard && !standard.restoredFromStorage &&
    submittedByThisFormRef.current !== null && standard.lastSubmittedParams === submittedByThisFormRef.current;
  const restoredStandardPayment = isStandard && standard.restoredFromStorage;
  const showTipMessageComposer = env.enableTipMessage && isRelayRoute(route);
  // 埋め込み (iframe) の中のチップは、復旧の枠を保存できなくても今までどおりガスレスで送る (user 裁定 Q7-2・受容台帳:
  // third-party の storage を拒むブラウザで埋め込みのチップを使えなくする影響の方が大きい)。直接開いたページは確かめる
  // (保存できない端末では送らない)。server の描画と hydration は false (= 確かめる側) で、hydration の後に決まる。
  const embedded = useSyncExternalStore(noopSubscribe, isInsideFrame, () => false);
  const relay = useJpycEip3009Payment(deployment, { skipIntentStorageCheck: embedded });

  // relay 時は smart account / batch / gas quote とも skip (enabled=!useRelay)。
  const paymentEnabled = !preview && !useRelay && !isStandard;
  const { data: saData, error: saError } = useSmartAccount(
    deployment,
    paymentEnabled,
  );
  const gasless = useBatchPayment(deployment, paymentEnabled);
  const gasQuote = useGasQuote(deployment, paymentEnabled);
  // USDC ガスレスが Circle に解決される場合は Circle Paymaster (route 由来)。
  const circleQuote = useGasQuoteCircle(
    deployment,
    paymentEnabled && isCircle,
  );
  // 表示・readiness・error は circle のときは circleQuote を本線にする。
  const activeQuote = isCircle ? circleQuote : gasQuote;
  const circlePermitAmount = isCircle ? circleQuote.data?.permitAmount : undefined;

  // プリセット + カスタム金額の選択ステートマシン (NativeTipForm と共有・挙動不変)。
  // amountWei の精度ガード連鎖・amountStr 導出・各ハンドラは hooks/useTipAmount.ts に集約。
  const {
    selectedPreset,
    customAmount,
    customSelected,
    amountStr,
    amountWei,
    amountPrecisionError,
    selectPreset,
    selectCustom,
    changeCustomAmount,
  } = useTipAmount({ presets: presetAmounts, decimals: deployment.decimals });
  const [privateTipMessage, setPrivateTipMessage] = useState('');
  const canAttachPrivateTipMessage = amountWei >= TIP_MESSAGE_MIN_WEI;
  // PayPay 風 大型成功 overlay (dismiss するまで全画面)
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  const [crossChainLocked, setCrossChainLocked] = useState(false);
  const [recordScan, setRecordScan] = useState(false);
  // 別チェーン払いの記録の最初の確認が終わった口座 (切断すると空に戻る)。
  const [scannedAccount, setScannedAccount] = useState<string>();
  const onRecordScanChange = useCallback((scanning: boolean) => {
    setRecordScan(scanning);
    if (!scanning) setScannedAccount(address);
  }, [address]);
  // PaymentForm と同型: Arc の回復 scan (CrossChainHint の mount 時) が終わるまで直接送信を待たせる。
  const arcRecoveryScope = `${address}:${params.chain}:${params.to}:${amountWei}`;
  const [arcScannedScope, setArcScannedScope] = useState('');
  // A-1: この宛先・受取人に別チェーン払いの中断記録があれば、子の走査報告まで直接送信を待たせる (PaymentForm と同型)。
  const resumeStored = useMemo(
    () => params.token === 'usdc' && !!address &&
      hasSavedResume({ account: address, destChainId: requiredChain.id, recipient: params.to }),
    [params.token, address, requiredChain.id, params.to],
  );
  const [crossChainResult, setCrossChainResult] = useState<ExecuteResult>();
  const crossChainSession = useCrossChainSession(address);

  // recover: relay かつ forwarder 設定済 chain (gas 相当額を JPYC 回収・tip は customer 上乗せ固定)。
  // 未設定は free (OpenPay 負担)。relayGasEquiv は amountWei 確定後に算出する (CDX-3: 実スケジュール
  // recoverFeeValue を使う。チップは gasMode=customer 固定でフロアのみ — bps を適用しないため
  // bps>0 でも常にフロア = 従来挙動と一致)。
  // recover 時に回収する利用料 (= 実 settle で feeReceiver へ分割される額)。CDX-3: 実スケジュール
  // recoverFeeValue を使う。チップは gasMode=customer 固定で、recoverFeeValue は customer に bps を
  // 適用せず常にフロア (= 2 JPYC) を返す → bps>0 でもフロアのまま従来挙動と一致。free (非 recover) は 0n。
  const relayGasEquiv = useRecover
    ? recoverFeeValue(amountWei, 'customer', deployment.chainId)
    : 0n;

  // Arc はウォレットが USDC ガスを直接負担。その他のチップは既存の gasless 見積。
  const gasAmount = isStandard ? undefined : activeQuote.data?.gasAmount;
  // breakdown/会計に使う gas 相当額: relay は固定の回収額 (recover=fee / free=0)、非 relay は
  // paymaster quote (circle / erc20)。relay は quote を持たないため effective で切り替える。
  // money 計算は route 駆動の純関数 (lib/paymentMoney) に一元化済 (Phase 1.2・式は不変)。
  const effectiveGasAmount: bigint | undefined = deriveEffectiveGasAmount(
    route,
    { isJpyc, relayGasEquiv, gasAmount },
  );
  // チップの gasMode は常に customer。Arc standard は額面全額を送り、ガスは wallet が別途扱う。
  const breakdown = useMemo(
    () =>
      paymentBreakdown({
        totalWei: amountWei,
        token: params.token,
        payMode: isStandard ? 'standard' : 'gasless',
        gasMode: 'customer',
        effectiveGasAmount,
      }),
    [amountWei, params.token, effectiveGasAmount, isStandard],
  );

  // gas 軸:
  //   ERC20 Paymaster (USDC): paymaster が顧客 USDC から actualGas を別途徴収。
  //   Sponsorship (JPYC・非 relay): Pimlico が立替、運営は徴収 JPYC で精算 (fee transfer に内包)。
  //   EIP-3009 relay (JPYC): recover は forwarder が gas 相当を feeReceiver へ分割回収。
  const totalCustomerOutflow = breakdown.customerPays;
  // JPYC ガス無料化: JPYC は gas を一切徴収しないため 0 (OpenPay 全額負担)。relay / circle は
  // 元々 0。残る testnet USDC sponsorship fallback (非商用・非 JPYC) のみ従来どおり回収。
  // 現行の余分な `!useRelay` ガードは relay⟹JPYC (resolveJpycGaslessProvider が JPYC のみ relay 化)
  // のため !isJpyc に内包され、shared 関数 (gasReimbursementValue) と reachable 入力で byte 一致。
  const gasReimbursement = gasReimbursementValue(route, {
    isJpyc,
    paymasterMode,
    gasAmount,
  });
  // 記録用ネットワーク手数料相当額 (会計分離・on-chain transfer とは別)。relay=回収額/0、
  // 非 relay sponsorship=立替回収 / USDC erc20=paymaster 徴収分。circle は receipt 由来の
  // circlePaymasterNetUsdc を使うため null。standard も未計測額を架空の 0 とせず null。
  const networkFeeEquivalent: bigint | null = networkFeeEquivalentValue(
    route,
    effectiveGasAmount,
  );

  const fmt = (wei: bigint) => formatTokenAmount(wei, deployment);

  const { balance, balanceLoading, insufficientBalance, wrongChain } = useErc20BalanceAndChain(
    deployment,
    requiredChain,
    totalCustomerOutflow,
    crossChainSession.running,
  );

  // ガスレスで送る中身。送るときと、前に送ったチップを探すときに同じものを使う。
  const gaslessParams = {
    tokenAddress: deployment.address,
    merchant: params.to,
    merchantAmount: breakdown.merchantReceives,
    feeReceiver: env.feeReceiver,
    // 利用手数料 (サービス料) と gas 立替回収を分離。feeReceiver への on-chain transfer は
    // useBatchPayment が両者を合算する (挙動不変)。会計記録は分離フィールドで残す。
    feeAmount: breakdown.feeAmount,
    gasReimbursement,
    saleAmount: amountWei,
    networkFeeEquivalent: networkFeeEquivalent ?? undefined,
    circlePermitAmount,
  };
  const circleContent = `${address}:${requiredChain.id}:${params.to}:${amountWei}`;
  const circleUnsettled = useCircleUnsettled(gasless, circleContent);
  // 前に送ったチップの記録がこの端末にあるか (読み込み直した後・別のタブで送ったものも)。
  const circleRecord = useCircleRecheck(
    deployment.chainId,
    address,
    circleContent,
    !preview && params.token === 'usdc' && amountWei > 0n ? gaslessParams : null,
    gasless.isPending,
  );
  const circlePaymentUnsettled = circleUnsettled || circleRecord !== 'none';
  const circleReady = !isStandard && !useRelay && !wrongChain && saData?.provider === 'circle';
  const circleRecheckReady = circleRecord === 'found' && circleReady;
  // 開き直したとき、結果の分からないチップの額を、お客様の代わりに選んでおく (TipAmountRecall)。選んだ口座とチェーンを持つ。
  // 'touched' = お客様が額に触れた・送った。その後は選ばない。送る・確かめ直す押下は、自動で選んだ印を消さない (amountStarted)。
  // 何の波及を断つか: お客様が選んでいない額の、新しい送金。自動で選んだ額では、額に触れるまで確かめ直しだけを通す (押している
  // 途中で額が替わっても、確かめ直す間に記録が片づいても、新しい署名を求めない)。
  const [amountPick, setAmountPick] = useState('');
  const amountTouched = () => setAmountPick('touched');
  const amountStarted = useCallback(() => setAmountPick((pick) => pick || 'touched'), []);
  const amountRecalled = amountPick !== '' && amountPick !== 'touched';
  const recallScope = `${address}:${deployment.chainId}`;
  if (amountRecalled && amountPick !== recallScope) {
    // 口座・チェーンが替わったら、前の口座の記録で選んだ額を残さない。描画の中で戻し、新しい口座の部品に前の額を渡さない。
    setAmountPick('');
    selectPreset(presetAmounts[0]);
  }

  // 額が無い間は支払えないので待たせない (待たせると、打ちはじめの「0」等で入力欄が閉じる)。
  const resumeSaved = resumeStored && amountWei > 0n;
  // 再送封鎖・flow pending・送信可否は /tip 専用の policy (route 限定ロック・完了後の次のチップ) に置く
  // (R14・式は移動のみ)。
  const {
    relayAmbiguous,
    gaslessAmbiguous,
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
  } = deriveTipGuards({
    isStandard,
    useRelay,
    standard,
    relay,
    gasless,
    ownsStandardAttempt,
    crossChainLocked,
    crossChainResult,
    params,
    address,
    preview,
    arcScannedScope,
    arcRecoveryScope,
    resumeSaved,
    activeQuote,
    isConnected,
    wrongChain,
    saData,
    standardReady,
    breakdown,
    insufficientBalance,
    balanceLoading,
    circleRecheckReady,
    amountRecalled,
  });

  // 額の欄 (preset のボタン・カスタム額の欄) とメッセージの欄を閉じる条件。送信の途中 (flowPending) に加えて、混雑 (429) で
  // 断られた署名を hook が保持している間 (下の「同じ内容で再試行」が出ている間) も閉じる。
  // 何の波及を断つか: 断られた後に額やメッセージを変えてから再試行を押し、画面に出ている内容と違う内容 (変える前の額・
  // メッセージ) が送られること。再試行は今の入力を読まず、保持した署名済みの payload をそのまま送り直す
  // (hooks/useJpycEip3009Payment の retryRelay)。断られた後は送信の途中ではないので、flowPending だけでは欄が開いていた。
  // /pay の額の欄と同じ考え方 (送り直せるのが同じ内容だけの間は入力を閉じる)。再試行のボタンを出す条件と同じ値で閉じ、
  // 成功・失敗で保持が外れると (relay.error が 429 でなくなると) 戻る。
  // 記録を調べている間だけのロックでは、額の欄を閉じない (支払うボタンは閉じたまま)。閉じると 1 文字打つたびにフォーカスが外れる。
  // ただし、最初の確認が終わるまでは額のボタンを閉じ、欄も自分で打っている間のほかは閉じる。先に額を替えると、その額の中断を見つけられない。
  const firstScanPending = flowPending && scannedAccount !== address;
  const inputsLocked = directFlowPending || (crossChainLocked && !recordScan) || (firstScanPending && !customSelected) || relayIpRateLimited !== null;

  // 決済結果を mode 中立に正規化 (relay は txHash のみ・blockNumber/userOpHash 無し)。
  const directFlowSuccess = isStandard
    ? ownsStandardAttempt && standard.isSuccess
    : useRelay
    ? !!(relay.data?.success && relay.data.txHash)
    : !!gasless.data?.success;
  const directFlowTxHash = isStandard ? standard.merchantTxHash : useRelay ? relay.data?.txHash : gasless.data?.txHash;
  const flowSuccess = directFlowSuccess || !!crossChainResult;
  const flowTxHash = crossChainResult ? crossChainResult.mintTxHash : directFlowTxHash;
  const flowUserOpHash = crossChainResult
    ? undefined
    : isStandard || useRelay
      ? undefined
      : gasless.data?.userOpHash;
  const flowBlockNumber: bigint | undefined = isStandard
    ? standard.blockNumber
    : useRelay
    ? undefined
    : crossChainResult
      ? undefined
      : gasless.data?.blockNumber;
  // reload で復元した relay の支払い・この画面から最後に送った支払いと別の Pimlico の intent (第 10 回レビュー A-1) の
  // 確定は、今の画面のチップとして扱わない (控え・お礼・完了の overlay を出さない)。
  const restoredPayment =
    (useRelay && relay.restoredIntent != null) ||
    (!isStandard && !useRelay && gasless.settledOtherIntent);
  // 復元した前の支払いの確定が、この画面のチップでないと証明できたか (第 10 回レビュー H-S)。完了の欄の題だけを差し替え、
  // 読み込み直しの案内と「読み込み直す」を足す (hash の行・控えは同じ)。お礼・overlay・控え・送信のボタンの止めの条件は
  // 上の restoredPayment のままで、ここでは変えない。通常決済 (Arc) は ownsStandardAttempt と「以前の送信の確認」の欄で
  // 既に分けてあるので対象にしない。
  // 返す値は意図して非対称 (lib/paymentFlowGuards/restoredSettlement): 比べられない欄は一致。何の波及を断つか: 同じチップを
  // 読み直しただけの人に「この画面の支払いではありません」と出して、もう一度送らせること (二重払い)。
  // 額は比べない (null): チップの額は選んだ・打った額で、読み込み直すと既定に戻る。比べるのは URL で決まる受取先・別の token の
  // address・注文リンクの鍵 (付けるのは /checkout だけ) だけ。
  // 受取先を比べるのは /tip/[address] (受取先が URL にある) だけ。@handle のページは受取先が handle の設定で決まり、払った後に
  // 変えられるので比べない (null)。何の波及を断つか: クリエイターが受取先を変えた後に、同じクリエイターへのチップを読み直した
  // 人へ「この画面の支払いではありません」と出して、もう一度送らせること。
  // preview (/create の見本) は払う画面でないので今までどおり。cross-chain の結果があるとき、欄の hash はこの mount で送った
  // cross-chain の送金のものなので、題を差し替えない。
  const foreignSettlement =
    !preview &&
    restoredPayment &&
    !crossChainResult &&
    isForeignSettlement(
      unkeyedSettlementScreen(recipientFromHandleConfig ? null : params.to, params.token, null),
      useRelay
        // チップの relay は注文に束縛しない (order を渡さない)。
        ? { kind: 'relay', bound: false, record: relay.restoredIntent }
        : { kind: 'gasless', record: gasless.variables },
    );
  // relay 202: broadcast 済だが未確定 (success でも error でもない)。送信ボタンに「送信中」を
  // 出してフィードバックの空白を防ぐ (再送は settledNoRetry で既に禁止)。
  const relayPending =
    useRelay && !!relay.data && !relay.data.success && !!relay.data.pending;
  // 未接続時に最下部 CTA からウォレット選択セクションへ誘導するためのアンカー。
  const walletSectionRef = useRef<HTMLElement | null>(null);

  // gas congested はチェーン別の早期 abort なので、生のエラーメッセージ
  // (デバッグ向け詳細) ではなく i18n された案内文に差し替える。
  // gasQuote の失敗も同様に i18n 化 (詳細は logger 経由で Sentry へ)。
  const saFallback = !isStandard && !useRelay && isIncompatibleSmartAccountError(saError);
  // 送信は成立したがチェーン上で revert したケース (gasless/relay: data.success===false・relay は
  // pending を除外)。success overlay も error も出ず無反応に見える穴を明示メッセージで塞ぐ。
  const revertedNoFeedback =
    (isStandard && standard.isMerchantError && !standard.error) ||
    (!isStandard && !useRelay && !!gasless.data && !gasless.data.success) ||
    (useRelay && !!relay.data && !relay.data.success && !relay.data.pending);
  // お客様がウォレットで署名を拒否した (自分で取り消した) のは失敗ではない。「ガスレス送金を完了
  // できませんでした」を出さずに送信前の画面へ戻し、Sentry にも送らない (ConnectButton と同じ扱い)。
  // 拒否の件数は useJpycEip3009Payment が payment.sign_rejected (info) で数えている。
  const relayError = relay.error && !isUserRejection(relay.error) ? relay.error : null;
  // relay の error は code 文字列 (rate_limited 等) なので friendly i18n に差し替える。
  const flowError = isStandard
    ? standard.isUnknown ? null : standard.error
    : relayAmbiguous || gaslessAmbiguous
    ? null
    : useRelay
      ? relayError
      : gasless.error;
  // Circle の経路 (USDC ガスレス) の error は、場面の符号 (circleCode) から locale の文を出す (lib/circleErrorKey.ts・第 10 回
  // レビュー PR-39c)。符号の無い error は今までどおり message をそのまま出す。
  const circleKey = circleErrorKey(flowError);
  // USDC ガスレスの結果を出している間は、新しく送るための案内を並べない (見積もりは成功と revert、残高は成功だけ)。
  // 成功した後は、額を選び直しても送れないので結果のまま。失敗 (revert) の後に額を変えたら、新しい額への案内を出す。
  const circleResult =
    !isStandard && gasless.data?.provider === 'circle' && (gasless.data.success || gasless.variables?.saleAmount === amountWei)
      ? gasless.data
      : undefined;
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
      (!isStandard && !useRelay && activeQuote.error && !recheck && !circleResult ? t('errorGasQuote') : null) ??
      (amountPrecisionError
        ? t('errorAmountPrecision', { decimals: deployment.decimals })
        : null) ??
      (revertedNoFeedback ? t('errorReverted') : null));

  // ウォレットでの取り消しは失敗として数えない (Sentry の *.failed 通知を鳴らさない)。
  useEffect(() => {
    if (gasless.error && !isUserRejection(gasless.error))
      logger.error('tip.failed', { error: gasless.error });
  }, [gasless.error]);

  useEffect(() => {
    if (relayError) logRelayFailure('tip.relay.failed', relayError);
  }, [relayError]);

  useEffect(() => {
    if (saError) logger.error('tip.smart-account.init-failed', { error: saError });
  }, [saError]);

  useEffect(() => {
    if (activeQuote.error)
      logger.error('tip.gas-quote.failed', { error: activeQuote.error });
  }, [activeQuote.error]);

  // userOpHash ごとに 1 回限りの成功処理 (控え・ログ)。gasQuote の refetchInterval (30s)
  // で breakdown が再計算 → effect 再実行 → 二重記録を防ぐ gate。
  const notifiedUserOpHashRef = useRef<string | null>(null);
  // 送信時点の確定スナップショット。控えが live state (amountStr) を読むと、送信後にユーザが
  // 額を変えたとき、実際に送ったチップと異なる額を記録してしまう。onSubmit でここに固定する。
  // payer も同じ (第 9 回レビュー A-4): 確定を待つ間に拡張機能で別のウォレットへ切り替えても、送った時点の接続先を
  // 控えの支払者にする (控えは pending → confirmed の昇格しか受けないので、後から直らない)。ガスレスは結果にある、払った口座を
  // 先に使う。通常決済は従来どおり
  // submittedByThisFormRef の customer を使う。
  const submittedRef = useRef<{ amount: string; payer: Address | undefined } | null>(null);
  // 成功 overlay の表示額は送信時点を固定 (送信後に金額編集しても overlay が live 値で
  // ぶれないように・Codex P2)。onSubmit で fmt(totalCustomerOutflow) を保存。
  const submittedAmountDisplayRef = useRef<string | null>(null);
  // ガス代の分からないまま確定した (onSubmit で空にした)。支払った額を、内訳と完了画面に推測で出さない。
  const amountHidden = circleResult?.success && submittedAmountDisplayRef.current === '';
  const undoAttemptRef = useAttemptUndo(relay, gasless);

  const onCrossChainAttemptStart = useCallback(
    (attemptAmount: bigint) => {
      amountStarted();
      preloadPaymentParts(TipSuccessPanel);
      // cross-chain の network gas は native token の別払い。控えには execute 開始時点の
      // USDC 額を固定し、後続の preset 変更から切り離す。
      submittedRef.current = {
        amount: formatUnits(attemptAmount, deployment.decimals),
        payer: address,
      };
      submittedAmountDisplayRef.current = formatTokenAmount(
        attemptAmount,
        deployment,
      );
      setCrossChainLocked(true);
      setRecordScan(false);
    },
    [amountStarted, deployment, address],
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
  const onCrossChainSuccess = useCallback((result: ExecuteResult) => {
    setCrossChainResult(result);
    setCrossChainLocked(false);
    if (result.path === 'gateway' && result.settlement === 'hashless' && submittedRef.current) {
      appendPayerReceipt(buildPayerReceipt({ gatewayTransferSpecHash: result.transferSpecHash,
        chainId: result.destChainId, asset: params.token, tokenAddress: deployment.address,
        amount: submittedRef.current.amount, merchantAddress: params.to, merchantName: params.name,
        payerAddress: submittedRef.current.payer, paymentMode: 'cross-chain', gasMode: 'customer', memo: params.message,
        sourceRoute: '/tip', locale }));
    }
  }, [params.token, params.to, params.name, params.message, deployment.address, locale]);

  useEffect(() => {
    // mode 中立: relay (txHash のみ) / gasless (userOpHash + blockNumber) 双方を flow* で扱う。
    if (!flowSuccess || !flowTxHash) return;
    // 元の name/message は許可済み intent metadata に保存しない。reload 復元 hash から
    // 現在 URL の控えを生成して別 tip へ誤帰属させる波及を断ち、hash 表示だけ残す。
    if (restoredPayment) {
      // 別の Pimlico の intent の確定は、その intent 自体の受取先・金額 (useBatchPayment の recoveredIntent) で控えを残す。
      // 今のチップの名前・メッセージは付けない (第 10 回レビュー A-1 の Codex 第 2 回 MUST 2・/pay /checkout と同じ規則)。
      // recoveredIntent が無い (帰属を確かめられない) ときと relay の復元は、今までどおり控えを書かない。
      const recovered = !isStandard && !useRelay ? gasless.recoveredIntent : null;
      if (recovered) {
        appendPayerReceipt(
          buildPayerReceipt({
            txHash: flowTxHash,
            userOpHash: flowUserOpHash ?? null,
            chainId: deployment.chainId,
            asset: params.token,
            tokenAddress: deployment.address,
            amount: formatUnits(recovered.merchantAmount, deployment.decimals),
            merchantAddress: recovered.merchant,
            merchantName: null,
            // 確認を待つ間に接続先が替わっても、払った口座を残す。
            payerAddress: gasless.data?.payer ?? address,
            paymentMode: 'gasless',
            gasMode: 'customer',
            memo: null,
            sourceRoute: '/tip',
            locale,
          }),
        );
      }
      return;
    }
    // dedup 鍵: gasless は userOpHash、relay は txHash。
    const dedupKey = flowUserOpHash ?? flowTxHash;
    if (notifiedUserOpHashRef.current === dedupKey) return;
    notifiedUserOpHashRef.current = dedupKey;
    // 送信時スナップショット優先 (live state drift を排除)。万一未設定なら live に fallback。
    const sent = submittedRef.current ?? { amount: amountStr, payer: address };
    logger.info('tip.success', {
      mode: crossChainResult ? 'cross-chain' : isStandard ? 'standard' : useRelay ? 'relay' : 'gasless',
      userOpHash: flowUserOpHash,
      txHash: flowTxHash,
      creator: params.to,
      amount: sent.amount,
      token: params.token,
    });
    // 顧客向け電子レシート (支払い控え) を支払い側ブラウザに保存。/tip は usePaymentHistory
    // 非経由のためここで直接 append (明細なし → 仮想 1 行)。dedupe は receiptId 任せ。
    appendPayerReceipt(
      buildPayerReceipt({
        gatewayTransferSpecHash: crossChainResult?.path === 'gateway' ? crossChainResult.transferSpecHash : undefined,
        txHash: flowTxHash,
        userOpHash: flowUserOpHash ?? null,
        chainId: crossChainResult?.destChainId ?? deployment.chainId,
        asset: params.token,
        tokenAddress: deployment.address,
        amount: sent.amount,
        merchantAddress: params.to,
        merchantName: params.name ?? null,
        payerAddress: crossChainResult
          ? sent.payer
          : isStandard
            ? submittedByThisFormRef.current?.customer
            : ((useRelay ? undefined : gasless.data?.payer) ?? sent.payer),
        paymentMode: crossChainResult ? 'cross-chain' : isStandard ? 'standard' : 'gasless',
        gasMode: 'customer',
        memo: params.message ?? null,
        sourceRoute: '/tip',
        locale,
      }),
    );
  }, [
    isStandard,
    flowSuccess,
    flowTxHash,
    flowUserOpHash,
    useRelay,
    crossChainResult,
    restoredPayment,
    gasless.recoveredIntent,
    gasless.data?.payer,
    params.to,
    params.token,
    params.name,
    params.message,
    amountStr,
    address,
    deployment.chainId,
    deployment.address,
    deployment.decimals,
    locale,
  ]);

  function onSubmit() {
    if (preview || !canSubmit) return;
    // 通常決済の二度押し (standardPressedOnRef の注記): この描画が見ている engine の状態からは、もう mutate を呼んである。
    // 断った押下は何も変えない (控えの snapshot・engine の試みを上書きしない)。
    if (isStandard && standardPressedOnRef.current === standard) return;
    amountStarted();
    // 完了画面のチャイムを iOS でも鳴らせるよう、この gesture 内で AudioContext を解錠。
    primeChimeAudio();
    preloadPaymentParts(TipSuccessPanel);
    // 送信時点の値を固定 (控えはこのスナップショットを使い、後続の編集による drift を排除する)。
    const previous = submittedRef.current;
    const previousAmountDisplay = submittedAmountDisplayRef.current;
    if (isStandard) undoAttemptRef.current = null;
    else undoAttemptRef.current ??= () => {
      submittedRef.current = previous;
      submittedAmountDisplayRef.current = previousAmountDisplay;
    };
    submittedRef.current = { amount: amountStr, payer: address };
    submittedAmountDisplayRef.current = recheck && !activeQuote.data ? '' : fmt(totalCustomerOutflow);
    if (isStandard) {
      const snapshot: StandardPaymentParams = {
        chainId: deployment.chainId,
        tokenAddress: deployment.address,
        merchant: params.to,
        merchantAmount: breakdown.merchantReceives,
        feeReceiver: env.feeReceiver,
        feeAmount: 0n,
        customer: address,
        tip: true,
        chainSlug,
        mode: 'standard',
      };
      submittedByThisFormRef.current = snapshot;
      standardPressedOnRef.current = standard;
      // engine 未到達なら canSubmit が false なので到達しない (standardReady ゲート)。
      standardApiRef.current?.mutate(snapshot);
      return;
    }
    if (useRelay) {
      // JPYC EIP-3009 relay: 顧客が署名するだけ・自前 relayer がガス負担。tip は customer 固定
      // (recover 時 forwarder が gas 相当を回収・free 時 OpenPay 負担)。value=tip 額。
      relay.mutate({
        merchant: params.to,
        value: amountWei,
        gasMode: 'customer',
        ...(showTipMessageComposer &&
          canAttachPrivateTipMessage &&
          privateTipMessage.trim().length > 0
          ? { tipMessage: privateTipMessage }
          : {}),
      });
      return;
    }
    gasless.mutate(recheck ? { ...gaslessParams, recoverOnly: true } : gaslessParams);
  }

  const explorerBase = blockExplorerUrl(deployment.chainId);
  const approvalCheckUrl =
    isErc20Paymaster && address && explorerBase
      ? `${explorerBase}/tokenapprovalchecker?search=${address}`
      : undefined;

  // PayPay 風 大型成功 overlay の payload (Phase 1.4)。tip は経路が gasless / relay の 1 系統 (mode
  // 中立化済の flow* を使う) なので overlay も元から 1 個。共通 PaymentSuccessOverlay へ寄せても挙動は
  // 不変。amountDisplay は submit 時点の固定値 (送信後の金額編集で overlay がぶれない・Codex P2)、
  // txHash/userOpHash/blockNumber は flow* (relay は userOpHash/blockNumber 無し)。tip は店舗アドレス
  // explorer link を出さないため merchantAddress は渡さない (= 従来どおり省略)。未成功は null。
  const successOverlayPayload: PaymentSuccessOverlayPayload | null =
    !restoredPayment && flowSuccess && flowTxHash && submittedAmountDisplayRef.current !== ''
      ? {
          amountDisplay:
            submittedAmountDisplayRef.current ?? fmt(totalCustomerOutflow),
          txHash: flowTxHash,
          userOpHash: flowUserOpHash,
          blockNumber: flowBlockNumber,
          explorerBase,
        }
      : null;

  // 「署名安心 UX」(plans/sign-reassurance-ux.md・P2+P4)。standard ではこのパネルを表示せず、
  // (a) relay free / (a') relay recover / (c) Circle USDC の 3 kind のみ (計画 §3.3)。
  //   (a) relay free (forwarder 未設定): jpyc-relay-free フルパネル。preview は relay.mutate に
  //       渡す変数 (params.to / amountWei) と同一ソース。testnet 等 forwarder 無し chain 用。
  //   (a') relay recover (forwarder 設定済・本番): jpyc-relay-recover フルパネル (P4)。tip は gas=
  //       customer 固定なのでウォレットは amountWei+fee を出す。照合表で内訳を説明する。forwarder
  //       無しなら build が null → free 経路へ倒れる。
  //   (c) Circle (USDC gasless): usdc-permit。permitCap は circle quote の permitAmount を
  //       formatUnits (未取得なら省略)。tip は split 非対応のため transferCount は出さない。
  // 署名内容は不変・表示のみ。Pimlico 7702 経路はスコープ外。
  const showRelayFree =
    useRelay && !useRecover && amountWei > 0n;
  const recoverPreview =
    useRelay && useRecover && amountWei > 0n
      ? buildJpycRecoverSignPreview({
          value: amountWei,
          merchant: params.to,
          storeName: params.name ?? undefined,
          decimals: deployment.decimals,
          displaySymbol: deployment.displaySymbol,
          chainId: deployment.chainId,
          gasMode: 'customer',
        })
      : null;
  const signReassurance: SignReassuranceProps | null = showRelayFree
    ? {
        kind: 'jpyc-relay-free',
        preview: buildJpycRelaySignPreview({
          value: amountWei,
          merchant: params.to,
          storeName: params.name ?? undefined,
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
      : isCircle && amountWei > 0n
      ? {
          kind: 'usdc-permit',
          amountHuman: formatUnits(amountWei, deployment.decimals),
          symbol: deployment.displaySymbol,
          permitCapHuman:
            circlePermitAmount !== undefined
              ? formatUnits(circlePermitAmount, deployment.decimals)
              : undefined,
          awaiting: gasless.isPending,
        }
      : null;

  return (
    <div
      className={
        themed
          ? `space-y-4 ${themed.rootClassName}`
          : 'space-y-4'
      }
      style={themed?.rootStyle}
      data-tip-theme={params.theme}
      data-tip-preview={preview || undefined}
    >
      <header
        className={
          themed
            ? `rounded-2xl p-5 text-white shadow-sm ${themed.headerClassName}`
            : 'rounded-2xl p-5 text-white shadow-sm'
        }
        style={
          themed?.headerStyle ?? {
            backgroundColor: themeColor,
            backgroundImage: HEADER_SHEEN,
          }
        }
      >
        <div className="flex items-center gap-3">
          {/* イニシャル円 = 「誰に送るか」の視覚アンカー。装飾なので読み上げ対象外 (名前は隣の見出しで読む)。
              bg-white/20 は着色ヘッダー用・ring-black/10 は outline 等の白地でも
              円の輪郭が残るための保険。アバターがあれば同じ円に画像を入れる (@handle のページだけ)。 */}
          {showAvatar ? (
            <span
              aria-hidden
              className="h-11 w-11 flex-shrink-0 select-none overflow-hidden rounded-full bg-white/20 ring-1 ring-black/10"
            >
              {/* 任意の第三者 https 画像 (プロフのアバターと同じ URL)。開いた直後に画面内なので lazy にしない。 */}
              <ExternalImage
                src={avatarUrl}
                alt=""
                referrerPolicy="no-referrer"
                loading={undefined}
                decoding="async"
                className="h-full w-full object-cover"
                onError={() => setFailedAvatarUrl(avatarUrl ?? null)}
              />
            </span>
          ) : (
            creatorName && (
              <span
                aria-hidden
                className="grid h-11 w-11 flex-shrink-0 select-none place-items-center rounded-full bg-white/20 text-lg font-bold ring-1 ring-black/10"
              >
                {[...creatorName][0]}
              </span>
            )
          )}
          <div className="min-w-0">
            <p className="text-xs uppercase tracking-wider opacity-80">
              {t('header')}
            </p>
            <p className="mt-1 text-xl font-bold leading-tight">
              {creatorName
                ? t('headerNamed', { name: creatorName })
                : t('headerGeneric')}
            </p>
          </div>
        </div>
        {creatorMessage && (
          <p className="mt-2 whitespace-pre-wrap text-sm opacity-90">
            {creatorMessage}
          </p>
        )}
        <p className="mt-3 text-xs opacity-70">
          {requiredChain.name} · {deployment.displaySymbol}
        </p>
      </header>

      <section
        className={
          themed
            ? `rounded-2xl border border-slate-200 bg-white p-4 ${themed.amountClassName}`
            : 'rounded-2xl border border-slate-200 bg-white p-4'
        }
        // night 等の地色は inline style で確実に適用する (bg-white との Tailwind クラス競合は
        // stylesheet 順に依存し、負けると淡ラベルだけ残るコントラスト破綻になる)。
        style={themed?.amountStyle}
      >
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          {t('amountTitle')}
        </p>
        <div
          className={`mt-3 grid gap-2 ${
            // ラベル付き preset は 12 字までありモバイル 3 列だとほぼ必ず truncate する。
            // ラベルを使うときだけ 2 列で表示幅を確保 (ラベル無しは現行 3 列を完全維持)。
            parsedPresets.some((p) => p.label) ? 'grid-cols-2' : 'grid-cols-3'
          }`}
        >
          {parsedPresets.map((preset) => {
            const active =
              !customSelected && selectedPreset === preset.amount;
            return (
              <button
                key={preset.amount}
                type="button"
                onClick={() => {
                  amountTouched();
                  selectPreset(preset.amount);
                }}
                disabled={inputsLocked || firstScanPending}
                className={`rounded-xl border ${
                  preset.label ? 'px-2 py-2' : 'px-2 py-3'
                } text-center text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? 'border-transparent text-white shadow-sm'
                    : themed
                      ? // bg/text はテーマ側が必ず与える (bg-white 等をここに残すと
                        // night の bg-slate-950 と class 競合し stylesheet 順で白が
                        // 勝つ実害があった)。border は共通・テーマ側で上書き可。
                        `border-slate-200 hover:border-slate-300 ${themed.inactivePillClassName}`
                      : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                }`}
                style={
                  active
                    ? themed?.activePillStyle ?? { backgroundColor: themeColor }
                    : undefined
                }
              >
                {preset.label ? (
                  <span className="flex flex-col items-center gap-0.5">
                    <span className="max-w-full truncate text-xs font-normal leading-tight opacity-80">
                      {preset.label}
                    </span>
                    <span className="leading-tight">
                      {preset.amount} {deployment.displaySymbol}
                    </span>
                  </span>
                ) : (
                  <>
                    {preset.amount} {deployment.displaySymbol}
                  </>
                )}
              </button>
            );
          })}
        </div>
        <div className="mt-3">
          <label className="block">
            <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              {t('amountCustom')}
            </span>
            <input
              type="text"
              inputMode="decimal"
              value={customAmount}
              disabled={inputsLocked}
              onFocus={() => {
                amountTouched();
                selectCustom();
              }}
              onChange={(e) => {
                amountTouched();
                changeCustomAmount(e.target.value);
              }}
              placeholder={
                params.token === 'jpyc'
                  ? t('amountCustomPlaceholderJpyc')
                  : t('amountCustomPlaceholderUsdc')
              }
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-lg font-semibold placeholder:text-slate-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              style={{ borderColor: customSelected ? themeColor : undefined }}
            />
          </label>
        </div>
      </section>

      {showTipMessageComposer && (
        <section
          className={
            themed
              ? `rounded-2xl border border-slate-200 bg-white p-4 ${themed.sectionClassName}`
              : 'rounded-2xl border border-slate-200 bg-white p-4'
          }
          style={themed?.sectionStyle}
        >
          <label className="block">
            <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              {t('privateTipMessageLabel')}
            </span>
            <textarea
              value={privateTipMessage}
              onChange={(event) => setPrivateTipMessage(event.target.value)}
              placeholder={t('privateTipMessagePlaceholder')}
              maxLength={300}
              rows={3}
              disabled={inputsLocked || !canAttachPrivateTipMessage}
              // スマホは 16px (16px 未満だと iOS が入力時に画面を拡大する)・placeholder は白地で AA。
              className="mt-2 w-full resize-y rounded-lg border border-slate-300 bg-white px-3 py-2 text-base placeholder:text-slate-500 focus:border-brand focus:outline-none disabled:cursor-not-allowed disabled:bg-slate-50 disabled:opacity-70 sm:text-sm"
            />
          </label>
          {!canAttachPrivateTipMessage && (
            <p className="mt-1 text-xs text-amber-700">
              {t('privateTipMessageMinimum')}
            </p>
          )}
          <p className="mt-1 text-xs text-slate-500">
            {t('privateTipMessagePrivacy')}
          </p>
        </section>
      )}

      <section
        className={
          themed
            ? `rounded-2xl border border-slate-200 bg-white p-4 text-sm ${themed.sectionClassName}`
            : 'rounded-2xl border border-slate-200 bg-white p-4 text-sm'
        }
        style={themed?.sectionStyle}
      >
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          {t('breakdownTitle')}
        </p>
        <dl className="mt-2 space-y-1.5">
          {breakdownRow({ label: t('creatorRow'), value: fmt(breakdown.merchantReceives) })}
          {/* fee=0 のとき手数料行は非表示 (Phase 1 alpha)。 */}
          {breakdown.feeAmount > 0n &&
            breakdownRow({ label: t('feeRow'), value: fmt(breakdown.feeAmount) })}
          {/* relay は gas quote 非取得。recover=固定回収額 / free=OpenPay 立替 (無料)。
              非 relay は従来 paymaster quote (USDC erc20 / JPYC sponsorship)。 */}
          {breakdownRow(
            isStandard
              ? { label: t('gasRow'), tooltip: t('gasInfoUsdcArc'), value: t('gasRowUsdcArc') }
              : useRecover
                ? {
                  label: t('gasRow'),
                  tooltip: t('gasInfoJpycRecover'),
                  value: fmt(relayGasEquiv),
                }
                : useRelay || isJpyc
                  // JPYC ガスレス (relay free / 非 relay sponsorship free) は無徴収。中立ラベル。
                  ? {
                    label: t('gasRowFree'),
                    tooltip: t('gasInfoJpycRelay'),
                    value: t('gasRowRelayFree'),
                  }
                  : {
                    label: t('gasRow'),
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
          <div className="my-1 border-t border-slate-200" />
          {breakdownRow({
            label: t('customerRow'),
            value: amountHidden ? '—' : fmt(totalCustomerOutflow),
            strong: true,
          })}
        </dl>
        <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
          {isStandard
            ? t('gasInfoUsdcArc')
            : useRecover
            ? t('gaslessHintJpycRecover')
            : useRelay || isJpyc
              ? t('gaslessHintJpycRelay')
              : isErc20Paymaster
                ? t('gaslessHintUsdc')
                : t('gaslessHintJpyc')}
        </p>
        {approvalCheckUrl && (
          <p className="mt-2 text-[11px]">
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

      {saFallback && (
        <SmartAccountFallbackBanner
          delegateAddress={saError.delegateAddress}
          nativeToken={nativeToken}
          reason={
            saError.i18nKey === 'errorPristineNoBootstrap'
              ? 'pristine'
              : 'incompatible'
          }
          canFallbackToStandard={false}
        />
      )}

      <section
        ref={walletSectionRef}
        className={
          themed
            ? `space-y-2 rounded-2xl border border-slate-200 bg-white p-4 ${themed.sectionClassName}`
            : 'space-y-2 rounded-2xl border border-slate-200 bg-white p-4'
        }
        style={themed?.sectionStyle}
      >
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          {t('walletSection')}
        </p>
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
          <p className="text-xs text-slate-500">
            {t('balanceLabel')}{' '}
            <span className="font-mono">{fmt(balance)}</span>
          </p>
        )}

        {insufficientBalance && !recheck && !circleResult?.success && (
          <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
            <p>
              {t('insufficientBalance', {
                amount: fmt(totalCustomerOutflow),
              })}
            </p>
            <OnrampCta token={params.token} namespace="TipForm" />
          </div>
        )}

        {/* 別チェーン払いの中断の走査 (下の hint・いまの額で探す) が終わってから調べる。先に額を替えると、中断を見つけられない。 */}
        {amountPick === '' && circleReady && address &&
          arcScannedScope === arcRecoveryScope && !flowPending && !inputsLocked && !settledNoRetry &&
          hasCirclePending(deployment.chainId, address) && (
          <TipAmountRecall
            key={recallScope}
            chainId={deployment.chainId}
            sender={address}
            amounts={presetAmounts}
            decimals={deployment.decimals}
            // ガス代はお客様の負担なので、記録の見分けに見積もりは入らない。チップの受取は額と同じ。
            paymentOf={(saleAmount) => ({ ...gaslessParams, saleAmount, merchantAmount: saleAmount })}
            onFound={(amount) => {
              if (amount === amountStr) return; // もう選ばれている額は、替えない
              setAmountPick(recallScope);
              selectPreset(amount);
            }}
          />
        )}
        {/* Cross-chain hint: USDC かつ params.crossChain !== false の時のみ
            mounting (hint 内部でも guard あり)。fan が dest chain で USDC 不足
            だが他 chain / Gateway に balance がある時、Circle Gateway / CCTP V2
            経由の代替 path を提示する。JPYC は Gateway 非対応のため自動 skip
            (token guard で early return)。PaymentForm と同型実装。 */}
        {/* Arc (standard) でも mount する: 他チェーン → Arc の forwarding (flag 連動・enabled で制御) と、
            burn 後の回復パネル (flag 非依存) のため。 */}
        {!preview && params.token === 'usdc' && crossChainSession.key && (
          <CrossChainHint
            key={crossChainSession.key}
            token={params.token}
            enabled={params.crossChain !== false}
            targetChainId={requiredChain.id}
            recipient={params.to}
            requiredAtomic={amountWei}
            feeReceiver={env.feeReceiver}
            displayDecimals={deployment.decimals}
            tokenAddress={deployment.address}
            // この hint は非 standard 専用。直接送金がガスレスなのは smart account が
            // 実際に構築済 (saData あり) の時のみ。pristine/未対応 fallback・init 失敗・
            // 取得中は gasless 不可なので「ガス代要」表示にする。
            directIsGasless={!isStandard && !!saData}
            // 前に始めた別チェーン払いの続き (crossChainLocked) は通し、新しい送金は送金の直前で止める。
            newTransferBlocked={circlePaymentUnsettled || amountRecalled}
            executionDisabled={directFlowPending || directSettledNoRetry || ((circlePaymentUnsettled || amountRecalled) && !crossChainLocked)}
            paymentCompleted={!!crossChainResult}
            onAttemptStart={onCrossChainAttemptStart}
            onExecutingChange={onCrossChainExecutingChange}
            onRecordScanChange={onRecordScanChange}
            onSuccess={onCrossChainSuccess}
            suspended={crossChainSession.suspended}
            onRunningChange={crossChainSession.onRunningChange}
          />
        )}
      </section>

      {/* F7: off-origin コールバック開示 (送信前・payer 向け)。thanksUrl が第三者ホストを
          指すとき、送信後に開けるリンク先を明示する (情報提供のみ・送信は妨げない)。 */}
      {!flowSuccess && offOriginHosts.length > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800">
          <p>{t('offOriginCallbackNote', { host: offOriginHosts.join('、') })}</p>
        </div>
      )}

      {/* 署名安心パネル/ヒント (送信ボタン直上)。relay free=フルパネル / Circle USDC=usdc-permit。
          recover/Pimlico 7702 はスコープ外で出さない。表示専用で決済ロジックには触れない。
          チップは折りたたみ既定 (CTA 前のスクロール量を 1 画面分減らす引き算)。署名/確認
          待ち中はウォレット照合が本番になるため強制展開する (checkout/pay は常時展開のまま)。
          手数料の重複開示 (旧 RecoverFeeNotice) は撤去 — 金額の単一ソースは直上の明細。 */}
      {signReassurance && !recheck && !circleResult?.success &&
        (signReassurance.awaiting ? (
          <SignReassurance {...signReassurance} />
        ) : (
          <details className="group">
            <summary className="flex cursor-pointer select-none items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900 transition hover:bg-emerald-100/70 [&::-webkit-details-marker]:hidden">
              <ShieldCheck
                className="h-4 w-4 flex-shrink-0 text-emerald-600"
                aria-hidden
              />
              <span className="min-w-0 flex-1 group-open:hidden">
                {t('reassuranceSummaryClosed')}
              </span>
              <span className="hidden min-w-0 flex-1 group-open:inline">
                {t('reassuranceSummaryOpen')}
              </span>
              <ChevronDown
                className="h-4 w-4 flex-shrink-0 text-emerald-600 transition-transform group-open:rotate-180"
                aria-hidden
              />
            </summary>
            <div className="mt-2">
              <SignReassurance {...signReassurance} />
            </div>
          </details>
        ))}

      <button
        type="button"
        // 未接続時 (builder プレビュー除く): 押せない「ウォレットを接続」を解消し、
        // タップでウォレット選択へスクロール (#266 CheckoutForm と同型・送信不変)。
        onClick={
          !preview && !isConnected
            ? () =>
                  walletSectionRef.current?.scrollIntoView({
                    behavior: 'smooth',
                    block: 'center',
                  })
            : onSubmit
        }
        disabled={(preview || isConnected) && !canSubmit}
        className={
          themed
            ? `w-full rounded-xl px-4 py-3 text-base font-semibold text-white shadow-sm transition disabled:cursor-not-allowed disabled:opacity-50 ${themed.submitClassName}`
            : 'w-full rounded-xl px-4 py-3 text-base font-semibold text-white shadow-sm transition disabled:cursor-not-allowed disabled:opacity-50'
        }
        style={themed?.submitStyle ?? { backgroundColor: themeColor }}
      >
        {preview
          ? t('btnSend', { amount: fmt(totalCustomerOutflow) })
          : isStandard && relayAmbiguous
          ? t('responseUnknownTitle')
          : flowPending || relayPending
          ? t('btnSending')
          : recheck
          ? t('responseUnknownRetryButton')
          : !isConnected
            ? t('btnConnect')
            : wrongChain
              ? t('btnSwitchChain')
              : !isStandard && !useRelay && !saData
                ? t('btnSaInit')
                : amountHidden
                ? t('successTitle')
                : amountRecalled && !settledNoRetry
                ? t('btnSelectAmount')
                : !gasQuoteReady
                  ? t('btnGasQuoteLoading')
                  : breakdown.merchantReceives === 0n
                    ? t('btnSelectAmount')
                    : t('btnSend', { amount: fmt(totalCustomerOutflow) })}
      </button>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
          <p className="font-semibold">{t('errorTitle')}</p>
          <p className="mt-1 break-words">{error}</p>
        </div>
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

      {/* 前に送った USDC ガスレスのチップの結果が分からない (読み込み直した後も)。確かめ直すのは上の「送る」のボタンなので、
          ここには置かない。確かめ直せない経路・準備中でも、送り直す前に知らせるため出す。 */}
      {circleRecord === 'found' && !settledNoRetry && (
        <PaymentStatusPanel
          title={t('responseUnknownTitle')}
          body={t('responseUnknownBody')}
          titleWithIcon
        />
      )}

      {/* 支払い記録を保存できない端末では gasless だけを止める (relay 経路は使える)。
          「支払い確認中」とは別文言 — 送信済みかもしれない状態ではないため。
          確認中の支払いを送り直す前に保存できないとき (gaslessResendBlocked) は上の「確認中」の欄と並んで出る。
          そのときは本文だけを「ブラウザの設定か別のブラウザ」の案内から「送り直せません」に替える。 */}
      {gaslessStoreUnavailable && (
        <PaymentStatusPanel
          title={t('pendingStoreUnavailableTitle')}
          body={t(gaslessResendBlocked ? 'pendingStoreUnavailableResendBody' : 'pendingStoreUnavailableBody')}
          titleWithIcon
        />
      )}

      {/* relay ambiguity latch 中は Pay を封鎖し、同一 payload の
          再確認だけを許可する。 */}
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

      {/* relay IP rate limit: idem 確認前の 429 なので main Pay / 再署名を封鎖し、保持済みの
          同一署名 payload の再 POST だけを許可する。
          この欄が出ている間は額とメッセージの欄が閉じている (上の inputsLocked) ので、額を変えたい人の行き先
          (読み込み直す) を本文の後ろに 1 行で案内する。チップの画面だけ (/pay・/checkout の同じ欄には出さない)。 */}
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
          hint={t('ipRateLimitedChangeAmountHint')}
          actionLabel={t('ipRateLimitedRetryButton')}
          actionDisabled={relay.isPending}
          onAction={relay.retryRelay}
        />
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

      {!preview && restoredStandardPayment && standard.merchantTxHash && (
        <PaymentStatusPanel
          title={t('previousTransactionTitle')}
          body={t('previousTransactionBody')}
          identifier={standard.merchantTxHash}
          explorerHref={`${blockExplorerUrl(standard.lastSubmittedParams!.chainId)}/tx/${standard.merchantTxHash}`}
          explorerLabel={t('pendingExplorerLink')}
          showSpinner={standard.isPending || standard.isUnknown}
          actionLabel={standard.isUnknown ? t('responseUnknownRetryButton') : undefined}
          onAction={standard.isUnknown ? () => standardApiRef.current?.retryReceipt() : undefined}
        />
      )}
      {!preview && isStandard && standard.isUnknown && !restoredStandardPayment && (
        <PaymentStatusPanel
          title={t('responseUnknownTitle')}
          body={t('responseUnknownBody')}
          identifier={standard.merchantTxHash}
          actionLabel={t('responseUnknownRetryButton')}
          onAction={() => standardApiRef.current?.retryReceipt()}
        />
      )}
      {!preview && isStandard && (
        <TipStandardEngine onState={setStandard} onApi={onStandardApi} />
      )}
      {flowSuccess && (flowTxHash || crossChainResult?.path === 'gateway') && (
        <TipSuccessPanel
          title={t(foreignSettlement ? 'foreignSettlementTitle' : 'successTitle')}
          reload={
            foreignSettlement
              ? { body: t('foreignSettlementBody'), label: t('foreignSettlementReload') }
              : undefined
          }
          thanks={restoredPayment ? undefined : params.thanks}
          thanksUrl={restoredPayment ? undefined : params.thanksUrl}
          openLinkLabel={t('openLink')}
          userOpHash={flowUserOpHash}
          txHash={flowTxHash ?? undefined}
          receiptId={crossChainResult?.path === 'gateway' ? `gateway:${crossChainResult.destChainId}:${crossChainResult.transferSpecHash.toLowerCase()}` : undefined}
          blockNumber={flowBlockNumber}
          userOpLabel={t('successUserOp')}
          txLabel={t('successTx')}
          blockLabel={t('successBlock')}
        />
      )}

      {/* PayPay 風 大型成功 overlay。dismiss 後は上記の従来 panel (thanks 含む) を表示。共通
          PaymentSuccessOverlay へ集約 (payload で表示値を確定・挙動不変)。 */}
      <PaymentSuccessOverlay
        dismissed={overlayDismissed}
        payload={successOverlayPayload}
        onDismiss={() => setOverlayDismissed(true)}
      />

      <p className="pt-2 text-center text-[10px] text-slate-500">
        {t('poweredBy')}{' '}
        <a
          href="https://github.com/cipherwebllc/openpay"
          target="_blank"
          rel="noreferrer"
          className="underline hover:text-slate-600"
        >
          OpenPay
        </a>
      </p>
    </div>
  );
}
