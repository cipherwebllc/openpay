'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { AlertTriangle, Copy, Loader2, Share2, X } from 'lucide-react';
import { useAccount, useSwitchChain } from 'wagmi';
import { ConnectButton } from '@/components/ConnectButton';
import { formatUnits } from 'viem';
import { hostedPurchaseFeeValue } from '@/lib/x402/hostedPurchaseWire';
import { STORE_REPORT_EMAIL } from '@/lib/x402/storeMeta';
import { demoHost } from '@/lib/store/demoHost';
import type { Address } from 'viem';
import { licensePurchaseErrorCode, type StoreLicenseProduct } from '@/lib/licenseUi';
import { env } from '@/lib/env';
import { CreatorStoreDeliveryBadge } from '@/components/CreatorStoreDeliveryBadge';
import { CreatorStoreLicenseDetails } from '@/components/CreatorStoreLicenseDetails';
import { CreatorStorePurchaseConfirmation } from '@/components/CreatorStorePurchaseConfirmation';
import { CreatorStorePurchaseState } from '@/components/CreatorStorePurchaseState';
import { CreatorStoreRepurchaseNotice } from '@/components/CreatorStoreRepurchaseNotice';
import { CreatorStoreUsageTerms } from '@/components/CreatorStoreUsageTerms';
import { CreatorStoreProductGallery } from '@/components/CreatorStoreProductGallery';
import {
  useHostedStorePurchase,
  type HostedStorePurchaseQuote,
} from '@/hooks/useHostedStorePurchase';
import { useModalFocus } from '@/hooks/useModalFocus';
import { useSiweSession } from '@/hooks/useSiweSession';
import { useStoreAlreadyPurchased } from '@/hooks/useStoreAlreadyPurchased';
import { useStoreCacheScope } from '@/hooks/useStoreCacheScope';
import { buildHostedPurchaseSignPreview } from '@/lib/x402/hostedPurchaseWire';
import type { StoreUsageTerms } from '@/lib/store/usageTerms';
import { storeProductShareText } from '@/lib/storeProductLink';

export type CreatorStorePurchaseFlowProps = {
  open: boolean;
  product: StoreLicenseProduct & {
    protectedDelivery?: boolean;
    id: string;
    title: string;
    description?: string;
    imageUrl?: string;
    galleryUrls?: readonly string[];
    details?: string;
    specs?: readonly { label: string; value: string }[];
    demoUrl?: string;
    usage?: StoreUsageTerms;
    priceJpyc: string;
    merchant: Address;
    usdcEnabled?: true;
  };
  sellerDisclosureHref: string;
  onClose: () => void;
  /**
   * 開始画面に商品の画像・説明・仕様・利用条件・「実際に試す」を出すか (既定 true)。
   * 商品ページ (?product=) から開くときは同じ内容がページ本体にあるので false で重複を省く。
   * 金額・支払い方法・署名前の最終確認 (利用許諾の行を含む) は常に出す。
   */
  showProductDetails?: boolean;
};

// 購入済みの確認をはさんだ押下。prepare =「購入内容を確認する」・purchase =「支払って購入を確定する」。
type RepurchaseAction = 'prepare' | 'purchase';

// 確認の段と「もう一度購入する」の承諾は、どの購入の試みのものかに結び付ける (第 10 回レビュー H-K・Codex P2-1)。
// 試み = epoch (画面を開いてから閉じるまでの、同じ商品・同じウォレット・同じ session の間) と quote (その試みの見積もり)。
// quote は購入 hook の prepare が返して state に置く object そのもの (prepare のたびに新しく作られ、intentSalt を持つ)。
// 文字列 (scope・intentSalt) で比べないのは、同じ値へ戻った・同じ値の見積もりが届いたときに古い承諾を生き返らせないため。
type RepurchaseState =
  | {
      step: 'asking';
      epoch: number;
      quote: HostedStorePurchaseQuote | null;
      action: RepurchaseAction;
    }
  // quote が null の承諾 =「購入内容を確認する」で承諾し、その押下で始めた準備がまだ見積もりを返していない。
  | { step: 'accepted'; epoch: number; quote: HostedStorePurchaseQuote | null };

export function CreatorStorePurchaseFlow({
  open,
  product,
  sellerDisclosureHref,
  onClose,
  showProductDetails = true,
}: CreatorStorePurchaseFlowProps) {
  const t = useTranslations('CreatorStorePurchase');
  const locale = useLocale();
  const { address } = useAccount();
  const { switchChainAsync, isPending: isSwitchingChain } = useSwitchChain();
  const {
    isSignedIn,
    mismatch,
    sessionAddress,
    signIn,
    isSigningIn,
    signInError,
  } = useSiweSession();
  useStoreCacheScope(sessionAddress);
  const [paymentRail, setPaymentRail] = useState<'jpyc' | 'usdc'>('jpyc');
  const isLicense = env.enableLicenseNftUi && product.productKind === 'license';
  const selectedPaymentRail =
    !isLicense && product.usdcEnabled === true ? paymentRail : 'jpyc';
  const buyer = useHostedStorePurchase({
    resourceId: product.id,
    title: product.title,
    merchant: product.merchant,
    priceJpyc: product.priceJpyc,
    sessionAddress,
    rail: selectedPaymentRail,
  });
  const [flowError, setFlowError] = useState<Error | null>(null);
  const [previewNowSec, setPreviewNowSec] = useState(() =>
    Math.floor(Date.now() / 1000),
  );

  // absolute server deadline を「quote取得時から10分」と誇張しない。review を開いたまま、
  // または閉じて再開した場合も、表示期限を現在時刻へ追随させる。
  useEffect(() => {
    if (!open || buyer.quote === null || buyer.phase !== 'review') return;
    const refreshPreviewClock = () => {
      setPreviewNowSec(Math.floor(Date.now() / 1000));
    };
    refreshPreviewClock();
    const interval = window.setInterval(refreshPreviewClock, 30_000);
    return () => window.clearInterval(interval);
  }, [open, buyer.quote, buyer.phase]);

  // reopen の最初の paint でも、停止中の ticker 値をそのまま見せない。
  const effectivePreviewNowSec = Math.max(
    previewNowSec,
    Math.floor(Date.now() / 1000),
  );
  const signPreview = useMemo(
    () =>
      buyer.quote?.rail === 'jpyc'
        ? buildHostedPurchaseSignPreview(
            buyer.quote,
            undefined,
            effectivePreviewNowSec,
          )
        : null,
    [buyer.quote, effectivePreviewNowSec],
  );

  const visible = open && !(product.productKind === 'license' && !env.enableLicenseNftUi);
  // aria-modal を名乗るので実挙動も揃える (D1): 開いたら dialog へ focus・Tab は中だけ・閉じたら購入ボタンへ戻す。
  // Escape は閉じるボタンと同じ。ただし署名・送信の途中は Escape では閉じない (誤打で進行中の購入を隠さない)。
  const dialogRef = useRef<HTMLDivElement>(null);
  const purchaseInFlight = buyer.phase === 'signing' || buyer.phase === 'submitting';
  useModalFocus(dialogRef, { open: visible, onEscape: purchaseInFlight ? undefined : onClose });

  // 第 10 回レビュー H-K: 支払いの応答を失って読み直すと、購入 hook の「購入の途中」の印 (memory) が消え、
  // 確定した後の再購入は仕様なので server も止めない = 払えたことを知らずにもう一度払える。
  // server がこの買い手の購入の記録を返したときだけ、署名へ進む前に確認を 1 段はさむ。
  // 分からないとき (未ログイン・読み込み中・読み取りの失敗) は knownPurchase が null で、今までどおり進む。
  const knownPurchase = useStoreAlreadyPurchased({
    resourceId: product.id,
    sessionAddress: isSignedIn ? sessionAddress : null,
    enabled: visible,
    refreshKey: buyer.quote?.intentSalt ?? null,
  });
  // 画面の開閉・商品・ウォレット・session のどれかが変わるたびに epoch を 1 つ進める。同じ値へ戻っても戻さないので、
  // A → B → A と切り替えた・閉じて開き直した後に、前の承諾は生き返らない (確認はどこにも保存しない)。
  // 前の描画の値と比べて描画中に更新する (React の「前の描画の情報を保存する」形。effect を待つ 1 描画の窓を作らない)。
  const attemptContext = `${visible ? 'open' : 'closed'}:${product.id}:${address?.toLowerCase() ?? ''}:${sessionAddress?.toLowerCase() ?? ''}`;
  const [attemptEpoch, setAttemptEpoch] = useState({
    context: attemptContext,
    epoch: 0,
  });
  if (attemptEpoch.context !== attemptContext) {
    setAttemptEpoch({
      context: attemptContext,
      epoch: attemptEpoch.epoch + 1,
    });
  }
  const epoch = attemptEpoch.epoch;
  const [repurchase, setRepurchase] = useState<RepurchaseState | null>(null);
  // 今の試み (同じ epoch・同じ見積もり) のものだけを使う。ほかは無かったことにする。
  const repurchaseNow =
    repurchase !== null &&
    repurchase.epoch === epoch &&
    repurchase.quote === buyer.quote
      ? repurchase
      : null;
  // 確認の段を出している間だけ値を持つ (action = 確認の後に進める押下)。
  const repurchaseAsking =
    knownPurchase !== null && repurchaseNow?.step === 'asking'
      ? repurchaseNow
      : null;
  // 承諾が確認を省くのは、承諾した試みの見積もりへの「支払って購入を確定する」だけ。
  const purchaseAccepted =
    repurchaseNow?.step === 'accepted' && repurchaseNow.quote !== null;
  const showRepurchaseNotice = repurchaseAsking !== null;
  const repurchaseTriggerRef = useRef<HTMLElement | null>(null);

  // 確認の段を閉じたら、押したボタンへ focus を戻す (下の画面は隠すだけで外さないので同じ要素が残る)。
  // 戻せないとき (ボタンが disabled になった・画面が変わった) は dialog 自身へ置き、背後へ落とさない。
  useEffect(() => {
    if (showRepurchaseNotice) return;
    const trigger = repurchaseTriggerRef.current;
    if (trigger === null) return;
    repurchaseTriggerRef.current = null;
    if (trigger.isConnected) trigger.focus();
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus();
  }, [showRepurchaseNotice]);

  if (!visible) return null;

  const closeAndResetReview = () => {
    buyer.reset();
    setFlowError(null);
    onClose();
  };

  const signInForPurchase = () => {
    setFlowError(null);
    void signIn(t('signInStatement')).catch((error: unknown) => {
      setFlowError(
        error instanceof Error ? error : new Error(String(error)),
      );
    });
  };

  // onQuote = この押下で始めた準備が返した見積もりを受け取る (承諾をその見積もりに結び付ける)。
  const prepareReview = (
    onQuote?: (quote: HostedStorePurchaseQuote) => void,
  ) => {
    setFlowError(null);
    void buyer.prepare().then(onQuote, (error: unknown) => {
      setFlowError(
        error instanceof Error ? error : new Error(String(error)),
      );
    });
  };

  const confirmPurchase = () => {
    setFlowError(null);
    void buyer.purchase().catch((error: unknown) => {
      setFlowError(
        error instanceof Error ? error : new Error(String(error)),
      );
    });
  };

  const switchToRequiredChain = () => {
    if (buyer.requiredChainId === null) return;
    setFlowError(null);
    void switchChainAsync({ chainId: buyer.requiredChainId }).catch(
      (error: unknown) => {
        setFlowError(
          error instanceof Error ? error : new Error(String(error)),
        );
      },
    );
  };

  const retrySignedPayment = () => {
    setFlowError(null);
    void buyer.retry().catch((error: unknown) => {
      setFlowError(
        error instanceof Error ? error : new Error(String(error)),
      );
    });
  };

  const startOver = () => {
    buyer.reset();
    setFlowError(null);
  };

  const runRepurchaseAction = (action: RepurchaseAction) => {
    if (action === 'prepare') prepareReview();
    else confirmPurchase();
  };

  // 購入済みと分かっていれば、進めずに確認の段を出す。例外は、承諾した試みの見積もりへの
  // 「支払って購入を確定する」だけ (「購入内容を確認する」は新しい試みを始めるので、承諾があってももう一度確認する)。
  // それ以外は action をそのまま実行する (今までどおり)。
  const requestRepurchaseChecked = (action: RepurchaseAction) => {
    if (knownPurchase === null || (action === 'purchase' && purchaseAccepted)) {
      runRepurchaseAction(action);
      return;
    }
    repurchaseTriggerRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setRepurchase({ step: 'asking', epoch, quote: buyer.quote, action });
  };

  // 「もう一度購入する」: はさんだ押下を今までどおり 1 回進め、承諾をこの試みに結び付ける。
  const continueRepurchase = (asking: RepurchaseState & { step: 'asking' }) => {
    if (asking.action === 'purchase') {
      // 確認した見積もりの署名まで (署名を断って最終確認へ戻っても、同じ見積もりならもう聞かない)。
      setRepurchase({ step: 'accepted', epoch, quote: asking.quote });
      confirmPurchase();
      return;
    }
    // 見積もりはまだ無い。この押下で始めた準備が返した見積もりにだけ結び付ける (ほかの準備が後から届けた
    // 見積もりには結び付けない)。準備が失敗したら quote は null のままで、次の押下はもう一度確認する。
    // 結び付けるのはこの承諾 (この押下の epoch)。準備が返した時点で hook の見積もりはその quote に替わっているので、
    // 間にできた別の state があっても、それは別の見積もり (または別の epoch) のもので、もう照合から外れている。
    const accepted: RepurchaseState = { step: 'accepted', epoch, quote: null };
    setRepurchase(accepted);
    prepareReview((quote) => setRepurchase({ ...accepted, quote }));
  };

  const cancelRepurchase = () => {
    setRepurchase(null);
  };

  // 署名中・送信中は wrong chain になっても確認 UI (isSubmitting で操作不可) を出し続ける。
  // start view に落ちると rail/prepare が押せ、進行中の購入を捨てて 2 回目の署名へ進めてしまう。
  const showConfirmation =
    buyer.quote !== null &&
    (buyer.quote.rail === 'usdc' || signPreview !== null) &&
    ((buyer.phase === 'review' && !buyer.isWrongChain) ||
      buyer.phase === 'signing' ||
      buyer.phase === 'submitting');
  const showState =
    buyer.phase === 'indeterminate' ||
    buyer.phase === 'indeterminate-exhausted' ||
    buyer.phase === 'provisioning' ||
    buyer.phase === 'ready' ||
    buyer.phase === 'needs-support' ||
    buyer.phase === 'failed-prebroadcast';
  const displayedError = flowError ?? buyer.error ?? signInError;
  const licenseError = isLicense ? licensePurchaseErrorCode(displayedError) : null;
  const licenseErrorMessage = licenseError ? t(`licenseErrors.${licenseError}`) : null;

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-[70] overflow-y-auto bg-slate-950/55 px-3 py-6 outline-none backdrop-blur-sm sm:px-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="creator-store-purchase-dialog-heading"
      tabIndex={-1}
    >
      <div className="mx-auto w-full max-w-2xl">
        <div className="mb-3 flex items-center justify-between gap-3">
          <p
            id="creator-store-purchase-dialog-heading"
            className="rounded-full bg-white px-4 py-2 text-sm font-bold text-slate-800 shadow-lg"
          >
            {t('dialogLabel')}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-11 items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-bold text-slate-700 shadow-lg hover:bg-slate-100"
          >
            <X className="h-4 w-4" aria-hidden />
            {t('close')}
          </button>
        </div>

        {repurchaseAsking && knownPurchase ? (
          <CreatorStoreRepurchaseNotice
            purchasedAt={knownPurchase.purchasedAt}
            libraryHref={`/${locale}/store/library`}
            onContinue={() => continueRepurchase(repurchaseAsking)}
            onCancel={cancelRepurchase}
          />
        ) : null}
        {/* 確認の段の間は下の画面を隠すだけで外さない (入力と focus の戻り先を保つ・隠れた要素は Tab の対象外)。 */}
        <div hidden={showRepurchaseNotice}>
        {showConfirmation && buyer.quote ? (
          <>
            {displayedError ? (
              <ErrorNotice message={licenseErrorMessage ?? t('signatureError')} />
            ) : null}
            {buyer.quote.rail === 'usdc' ? (
              <CreatorStorePurchaseConfirmation
                rail="usdc"
                product={{
                  title: product.title,
                  ...(product.description
                    ? { description: product.description }
                    : {}),
                  ...(product.usage ? { usage: product.usage } : {}),
                }}
                priceJpyc={buyer.quote.priceJpyc}
                paidUsdc={buyer.quote.paidUsdc}
                merchant={buyer.quote.merchant}
                quoteRate={formatUnits(
                  BigInt(buyer.quote.payment.quote.rateScaled),
                  6,
                )}
                quoteFetchedAt={buyer.quote.payment.quote.rateFetchedAt}
                quoteExpiresAt={buyer.quote.payment.quote.fxQuoteExpiresAt}
                sellerDisclosureHref={sellerDisclosureHref}
                supportHref={sellerDisclosureHref}
                isSubmitting={
                  buyer.phase === 'signing' || buyer.phase === 'submitting'
                }
                onBack={closeAndResetReview}
                onConfirm={() => requestRepurchaseChecked('purchase')}
              />
            ) : signPreview ? (
              <CreatorStorePurchaseConfirmation
                rail="jpyc"
                      product={{
                  ...(isLicense ? { productKind: product.productKind, license: product.license, sellerRole: buyer.sellerRole ?? product.sellerRole, sellerName: product.sellerName } : {}),
                  title: product.title,
                  ...(product.description
                    ? { description: product.description }
                    : {}),
                  ...(product.usage ? { usage: product.usage } : {}),
                }}
                priceJpyc={buyer.quote.merchantValueJpyc}
                feeJpyc={buyer.quote.feeValueJpyc}
                totalJpyc={buyer.quote.totalValueJpyc}
                sellerDisclosureHref={sellerDisclosureHref}
                supportHref={sellerDisclosureHref}
                signPreview={signPreview}
                isSubmitting={
                  buyer.phase === 'signing' || buyer.phase === 'submitting'
                }
                onBack={closeAndResetReview}
                onConfirm={() => requestRepurchaseChecked('purchase')}
              />
            ) : null}
          </>
        ) : showState ? (
          <div className="rounded-3xl bg-white p-5 shadow-2xl sm:p-7">
            {licenseErrorMessage ? <ErrorNotice message={licenseErrorMessage} /> : null}
            <CreatorStorePurchaseState
              productKind={isLicense ? 'license' : undefined}
              paymentStatus={buyer.paymentStatus}
              accessStatus={buyer.accessStatus}
              ownershipReadBack={
                buyer.phase === 'ready' && buyer.content !== null
              }
              libraryHref={`/${locale}/store/library`}
              supportHref={sellerDisclosureHref}
              autoChecking={buyer.isAutoCheckingPayment}
              {...(buyer.paymentStatus === 'confirmed' &&
              buyer.quote?.rail === 'usdc'
                ? { payment: buyer.quote.payment }
                : {})}
            />
            {buyer.canRetrySignedPayment ? (
              <button
                type="button"
                disabled={buyer.isBusy}
                onClick={retrySignedPayment}
                className="mt-4 min-h-11 w-full rounded-xl border border-slate-300 px-5 py-3 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('retrySignedPayment')}
              </button>
            ) : null}
            {buyer.phase === 'failed-prebroadcast' ? (
              <button
                type="button"
                onClick={startOver}
                className="mt-4 min-h-11 w-full rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-brand-dark"
              >
                {t('reviewAgain')}
              </button>
            ) : null}
          </div>
        ) : buyer.phase === 'review' && buyer.isWrongChain ? (
          <div className="rounded-3xl border border-amber-200 bg-white p-6 text-center shadow-2xl sm:p-8">
            <AlertTriangle
              className="mx-auto h-9 w-9 text-amber-600"
              aria-hidden
            />
            <h2 className="mt-3 text-xl font-black text-slate-900">
              {t('switchNetworkHeading', {
                network: buyer.quote?.rail === 'usdc' ? 'Base' : 'Polygon',
              })}
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">
              {t('switchNetworkBody', {
                asset: buyer.quote?.rail === 'usdc' ? 'USDC' : 'JPYC',
                network: buyer.quote?.rail === 'usdc' ? 'Base' : 'Polygon',
              })}
            </p>
            <button
              type="button"
              disabled={isSwitchingChain}
              onClick={switchToRequiredChain}
              className="mt-5 min-h-11 rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSwitchingChain
                ? t('switchingNetwork')
                : t('switchNetwork', {
                    network:
                      buyer.quote?.rail === 'usdc' ? 'Base' : 'Polygon',
                  })}
            </button>
            {displayedError ? (
              <p className="mt-3 text-xs text-red-600">
                {t('switchNetworkError')}
              </p>
            ) : null}
          </div>
        ) : (
          // ショーケース調 (plans/store-showcase-polish.md P3): 画像をフルブリードで
          // 主役化し、見出しの重複 (dialogLabel/購入の準備/商品名) を整理 — 商品名を
          // 主見出しに昇格し「購入の準備」は eyebrow へ。説明全文をここで表示する
          // (プロフカードの line-clamp-2 の受け皿)。金額開示・CTA・通報は不変。
          <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white text-center shadow-2xl">
            {showProductDetails ? (
              <CreatorStoreProductGallery
                key={product.id}
                imageUrl={product.imageUrl}
                galleryUrls={product.galleryUrls}
                labelledBy="creator-store-purchase-product-title"
              />
            ) : null}
            <div className="p-6 sm:p-8">
            <p className="text-xs font-bold uppercase tracking-[0.16em] text-brand">
              {t('startHeading')}
            </p>
            <h2
              id="creator-store-purchase-product-title"
              className="mt-1.5 text-xl font-black text-slate-900"
            >
              {product.title}
            </h2>
            {showProductDetails ? (
              <>
                {product.description ? (
                  <p className="mx-auto mt-3 max-w-prose whitespace-pre-wrap break-words text-left text-sm leading-relaxed text-slate-600">
                    {product.description}
                  </p>
                ) : null}
                {product.details ? (
                  <p className="mx-auto mt-5 max-w-prose whitespace-pre-line break-words text-left text-sm leading-relaxed text-slate-700">
                    {product.details}
                  </p>
                ) : null}
                {product.specs?.length ? (
                  <section className="mx-auto mt-5 max-w-prose text-left">
                    <h3 className="text-sm font-bold text-slate-900">{t('specsHeading')}</h3>
                    <dl className="mt-2 grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] text-sm">
                      {product.specs.map(({ label, value }, index) => (
                        <div key={index} className="contents">
                          <dt className="break-words border-b border-slate-200 py-2 pr-3 font-medium text-slate-700">{label}</dt>
                          <dd className="break-words border-b border-slate-200 py-2 text-slate-600">{value}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                ) : null}
                <CreatorStoreUsageTerms usage={product.usage} />
                {product.demoUrl ? (
                  <a href={product.demoUrl} target="_blank" rel="noopener noreferrer nofollow" className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-xl border border-brand px-4 py-2 text-sm font-bold text-brand hover:bg-blue-50">
                    {t('tryDemo')} <span aria-hidden="true">↗</span>
                    {/* 遷移先を読めるようにホスト名を併記 (出品者が指定した外部 URL・OpenPay の管理外)。 */}
                    <span className="font-normal text-slate-500">{demoHost(product.demoUrl)}</span>
                  </a>
                ) : null}
              </>
            ) : null}
            <CreatorStoreDeliveryBadge protectedDelivery={product.protectedDelivery} />
            <CreatorStoreLicenseDetails product={product} />
            {!isLicense && product.usdcEnabled === true ? (
              <fieldset className="mx-auto mt-5 max-w-md text-left">
                <legend className="text-sm font-bold text-slate-800">
                  {t('paymentMethodHeading')}
                </legend>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <label className={`cursor-pointer rounded-xl border p-3 transition-colors ${
                    selectedPaymentRail === 'jpyc'
                      ? 'border-brand bg-blue-50 ring-1 ring-brand/20'
                      : 'border-slate-200 hover:border-slate-300'
                  }`}>
                    <span className="flex items-center gap-2 text-sm font-bold text-slate-900">
                      <input
                        type="radio"
                        name={`store-payment-rail-${product.id}`}
                        value="jpyc"
                        checked={selectedPaymentRail === 'jpyc'}
                        disabled={buyer.isBusy}
                        onChange={() => {
                          setPaymentRail('jpyc');
                          setFlowError(null);
                        }}
                      />
                      {t('paymentMethodJpyc')}
                    </span>
                    <span className="mt-1 block text-xs text-slate-500">
                      {t('paymentMethodJpycHint')}
                    </span>
                  </label>
                  <label className={`cursor-pointer rounded-xl border p-3 transition-colors ${
                    selectedPaymentRail === 'usdc'
                      ? 'border-brand bg-blue-50 ring-1 ring-brand/20'
                      : 'border-slate-200 hover:border-slate-300'
                  }`}>
                    <span className="flex items-center gap-2 text-sm font-bold text-slate-900">
                      <input
                        type="radio"
                        name={`store-payment-rail-${product.id}`}
                        value="usdc"
                        checked={selectedPaymentRail === 'usdc'}
                        disabled={buyer.isBusy}
                        onChange={() => {
                          setPaymentRail('usdc');
                          setFlowError(null);
                        }}
                      />
                      {t('paymentMethodUsdc')}
                    </span>
                    <span className="mt-1 block text-xs text-slate-500">
                      {t('paymentMethodUsdcHint')}
                    </span>
                  </label>
                </div>
              </fieldset>
            ) : null}
            {/* 買い手の意思決定基準は合計 (2026-07-31 user 裁定)。式は購入 hook の
                server quote 照合と同一関数 = 表示と実請求の乖離なし。 */}
            {selectedPaymentRail === 'usdc' ? (
              <>
                <p className="mt-4 text-lg font-black text-slate-900">
                  {t('usdcProductPrice', { price: product.priceJpyc })}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  {t('usdcQuoteNotice')}
                </p>
              </>
            ) : (
              <>
                <p className="mt-2 text-lg font-black text-slate-900">
                  {t('payTotal', {
                    total: formatUnits(
                      BigInt(product.priceJpyc) * 10n ** 18n +
                        hostedPurchaseFeeValue(
                          BigInt(product.priceJpyc) * 10n ** 18n,
                        ),
                      18,
                    ),
                  })}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  {t('priceBreakdown', {
                    price: product.priceJpyc,
                    fee: formatUnits(
                      hostedPurchaseFeeValue(
                        BigInt(product.priceJpyc) * 10n ** 18n,
                      ),
                      18,
                    ),
                  })}
                </p>
              </>
            )}
            {!address ? (
              <div className="mt-5 space-y-3">
                <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-950">
                  {t('walletRequired')}
                </p>
                {/* @handle プロフはヘッダー (AppShell) を持たない専用レイアウトのため、
                    接続導線を購入フロー内に置く (TipForm と同じ部品・2026-07-30 本番実害)。 */}
                <div className="flex justify-center">
                  <ConnectButton />
                </div>
              </div>
            ) : !isSignedIn ? (
              <button
                type="button"
                disabled={isSigningIn}
                onClick={signInForPurchase}
                className="mt-5 min-h-11 rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isSigningIn
                  ? t('signingIn')
                  : mismatch
                    ? t('reSignIn')
                    : t('signInAndReview')}
              </button>
            ) : (
              <button
                type="button"
                disabled={buyer.isBusy}
                onClick={() => requestRepurchaseChecked('prepare')}
                className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
              >
                {buyer.phase === 'loading-quote' ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                ) : null}
                {buyer.phase === 'loading-quote'
                  ? t('loadingQuote')
                  : t('reviewPurchase')}
              </button>
            )}
            {displayedError ? (
              <ErrorNotice
                message={
                  licenseErrorMessage ?? (isSigningIn || signInError
                    ? t('signInError')
                    : t('prepareError'))
                }
              />
            ) : null}
            {/* 商品ディープリンクのシェア (2026-08-05 user 提案)。購入前の閲覧者が
                そのまま拡散できるバイラル導線。コピー/X/ネイティブ共有 — 失敗は
                ページ本体へ波及させない (掟 13・HandleShareButton と同じ握り方)。 */}
            <ProductShareRow
              productId={product.id}
              productTitle={product.title}
              copyLabel={t('shareCopy')}
              copiedLabel={t('shareCopied')}
              xLabel={t('shareOnX')}
              nativeLabel={t('shareMore')}
            />
            {/* 通報導線 (Store 統合 P2・go-live 条件 G1): UGC を横断掲載する前提として、
                権利侵害等を運営へ知らせる最小導線 (mailto・商品 ID 自動挿入)。 */}
            <p className="mt-4 text-[11px]">
              <a
                href={`mailto:${STORE_REPORT_EMAIL}?subject=${encodeURIComponent(
                  `[OpenPay Store 通報] ${product.id}`,
                )}`}
                className="text-slate-400 underline-offset-2 hover:text-slate-600 hover:underline"
              >
                {t('reportProduct')}
              </a>
            </p>
            </div>
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

function productShareUrl(productId: string): string {
  if (typeof window === 'undefined') return '';
  // 現在のプロフィール URL に ?product= だけを付けた正規ディープリンク
  // (from=store 等の一時パラメータは共有 URL に持ち込まない)。
  return `${window.location.origin}${window.location.pathname}?product=${encodeURIComponent(productId)}`;
}

function ProductShareRow({
  productId,
  productTitle,
  copyLabel,
  copiedLabel,
  xLabel,
  nativeLabel,
}: {
  productId: string;
  productTitle: string;
  copyLabel: string;
  copiedLabel: string;
  xLabel: string;
  nativeLabel: string;
}) {
  const [copied, setCopied] = useState(false);
  const url = productShareUrl(productId);
  const shareText = storeProductShareText(productTitle);
  const canNativeShare =
    typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  if (!url) return null;

  const copyUrl = async () => {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard の許可拒否は X/ネイティブ共有の代替導線が残るため黙殺で害がない。
    }
  };

  const shareNative = async () => {
    if (!navigator.share) return;
    try {
      await navigator.share({ title: shareText, text: shareText, url });
    } catch {
      // ユーザ取消 (AbortError) は正常系。共有失敗を購入フローへ波及させない。
    }
  };

  const itemClass =
    'inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 transition-colors hover:border-brand/40 hover:text-brand';

  return (
    <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
      <button type="button" onClick={() => void copyUrl()} className={itemClass}>
        <Copy className="h-3.5 w-3.5" aria-hidden />
        {copied ? copiedLabel : copyLabel}
      </button>
      <a
        href={`https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText)}&url=${encodeURIComponent(url)}`}
        target="_blank"
        rel="noopener noreferrer"
        className={itemClass}
      >
        <span
          className="flex h-3.5 w-3.5 items-center justify-center text-[11px] font-bold"
          aria-hidden
        >
          X
        </span>
        {xLabel}
      </a>
      {canNativeShare ? (
        <button
          type="button"
          onClick={() => void shareNative()}
          className={itemClass}
        >
          <Share2 className="h-3.5 w-3.5" aria-hidden />
          {nativeLabel}
        </button>
      ) : null}
    </div>
  );
}

function ErrorNotice({ message }: { message: string }) {
  return (
    <p
      role="alert"
      className="mb-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-800"
    >
      {message}
    </p>
  );
}
