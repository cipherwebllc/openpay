'use client';

// 出品一覧の表示部品。一覧 query・販売切替・編集読込の mutation は親 (SignedInSellerPanel) が持ち、
// ここは描画と操作の中継だけを行う (state なし)。

import { useTranslations } from 'next-intl';
import { ExternalLink, PackageOpen, Pencil } from 'lucide-react';
import { env } from '@/lib/env';
import { storeProductPath } from '@/lib/storeProductLink';
import { ProductEmbedCard } from './ProductEmbedCard';
import { ProductShareButton } from './ProductShareButton';
import { errorCode, errorMessageKey, isProductConflict } from './request';
import type { MutationView, ProductSummary } from './shared';

type Props = {
  products: ProductSummary[];
  maxProducts: number;
  atLimit: boolean;
  editingId: string | null;
  sellerComplete: boolean;
  handle: string | null;
  origin: string;
  locale: string;
  toggleSale: MutationView<{ id: string; saleActive: boolean }>;
  /** 切り替えの失敗をここに出さない (編集中の商品の版の違いは、読み込み直すボタンと一緒にフォームの下に出す)。 */
  hideToggleError: boolean;
  loadProduct: Pick<MutationView<string>, 'isPending'>;
  /** 「編集」を押した (読み込むか、編集中の同じ商品ならフォームを開くだけかは親が決める)。 */
  onEdit: (id: string) => void;
  /**
   * 商品を保存している間は、ほかの商品の編集を始めさせない (保存が終わったときに、後から開いた商品の入力を消さない)。
   * 販売の切り替えも止める (保存と切り替えを並べない)。
   */
  saving: boolean;
  productsQuery: { isFetching: boolean; refetch: () => Promise<unknown> };
};

// 保護配布先を保存済みで、提供中の商品だけ (server も同じ条件で 409 を返す)。
function canTestDelivery(product: ProductSummary): boolean {
  return env.enableStoreDeliveryTicketUi && Boolean(product.deliveryUrl) && product.contentAvailable;
}

export function ProductListSection({
  products, maxProducts, atLimit, editingId, sellerComplete, handle, origin, locale,
  toggleSale, hideToggleError, loadProduct, onEdit, saving, productsQuery,
}: Props) {
  const t = useTranslations('CreatorStoreSeller');

  return (
    <section aria-labelledby="creator-store-products-heading">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h3
            id="creator-store-products-heading"
            className="text-sm font-semibold text-slate-800"
          >
            {t('productsHeading')}
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            {t('productsCount', {
              count: products.length,
              max: maxProducts,
            })}
          </p>
        </div>
        {atLimit && !editingId ? (
          <p className="text-xs font-medium text-amber-700">
            {t('productLimitReached', { max: maxProducts })}
          </p>
        ) : null}
      </div>

      {products.length === 0 ? (
        // ガイドへのリンクはカードの見出しの下に 1 つある (ここで繰り返さない)。足す操作はすぐ下の「新しい商品」。
        <p className="mt-3 flex items-center gap-2 rounded-xl border border-dashed border-slate-300 px-4 py-3 text-sm text-slate-500">
          <PackageOpen className="h-5 w-5 shrink-0 text-slate-400" aria-hidden />
          {t('emptyProducts')}
        </p>
      ) : (
        <ul className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          {products.map((product) => {
            // 販売の切り替え・編集の読み込み・保存は 1 つずつ (どれかの途中は、どの商品の切り替えと編集も押せない)。並ぶと、
            // サーバが処理する順やフォームに入る順で販売の状態が決まる (止めた商品が、遅れて届いた読み込みや前の値の保存で
            // 販売中に戻る)。切り替えは商品ごとでなく全体で 1 つにする: 2 つ並ぶと isPending は後の 1 つしか見ない。
            const listWriteBusy = toggleSale.isPending || loadProduct.isPending || saving;
            const cannotStart =
              !product.saleActive &&
              (!sellerComplete || !product.contentAvailable);
            // 販売中・提供中・公開 handle ありの商品だけの公開ページ URL。共有ボタンとサイトに貼るカードが同じ値を使う。
            // 掲載先 handle が別の商品は、今の handle のプロフには出ない (app/[locale]/[handle]/page.tsx の scopedHosted)
            // ので、その商品が開かないリンクを外のサイトへ出さないよう導線を出さない (掲載先の handle の編集中に出る)。
            const shareUrl =
              product.saleActive &&
              product.contentAvailable &&
              handle &&
              origin &&
              (!product.handle || product.handle === handle)
                ? `${origin}${storeProductPath(handle, product.id, locale)}`
                : null;
            return (
              <li
                key={product.id}
                className="rounded-xl border border-slate-200 bg-white p-4"
              >
                <div className="flex items-start gap-3">
                  <span
                    aria-hidden
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-xl"
                  >
                    {product.emoji ?? '📦'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <h4 className="break-words text-sm font-semibold text-slate-800">
                      {product.title}
                    </h4>
                    {env.enableLicenseNftUi && product.productKind === 'license' ? (
                      <div className="mt-2 text-sm text-indigo-900">
                        <p className="font-semibold">{t('licenseProduct')}</p>
                        <p>{t('licenseRegistrationLabel', { state: t(product.registration?.status === 'registered' ? 'licenseRegistrationRegistered' : product.registration?.status === 'failed' ? 'licenseRegistrationFailed' : 'licenseRegistrationPending') })}</p>
                        {product.registration?.status !== 'registered' ? <p className="mt-1 text-xs">{t('licenseRegistrationHint')}</p> : null}
                      </div>
                    ) : null}
                    {product.desc ? (
                      <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500">
                        {product.desc}
                      </p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                      <span className="rounded-full bg-brand/10 px-2 py-0.5 font-semibold text-brand-dark">
                        {t('priceValue', { price: product.priceJpyc })}
                      </span>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">
                        {t(`contentKinds.${product.contentKind}`)}
                      </span>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">
                        {t(`labels.${product.label}`)}
                      </span>
                      {!product.contentAvailable ? (
                        <span className="rounded-full bg-red-100 px-2 py-0.5 font-semibold text-red-700">
                          {t('contentUnavailable')}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-3">
                  {env.enableLicenseNftUi && product.productKind === 'license' ? (
                    <>
                      <button type="button" disabled={listWriteBusy || cannotStart || (!product.saleActive && product.registration?.status !== 'registered')} onClick={() => toggleSale.mutate({ id: product.id, saleActive: !product.saleActive })} className="min-h-11 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50">
                        {t(product.saleActive ? 'licensePause' : 'licensePublish')}
                      </button>
                      <button type="button" disabled={productsQuery.isFetching} onClick={() => void productsQuery.refetch()} className="min-h-11 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700">{t('licenseRefresh')}</button>
                    </>
                  ) : <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-700">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-brand"
                      checked={product.saleActive}
                      disabled={listWriteBusy || cannotStart}
                      onChange={(event) =>
                        toggleSale.mutate({
                          id: product.id,
                          saleActive: event.target.checked,
                        })
                      }
                    />
                    <span>
                      {product.saleActive
                        ? t('saleActive')
                        : t('saleInactive')}
                    </span>
                  </label>}
                  <button
                    type="button"
                    disabled={listWriteBusy || !product.contentAvailable}
                    onClick={() => onEdit(product.id)}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:border-brand hover:text-brand disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden />
                    {t('editProduct')}
                  </button>
                  {canTestDelivery(product) ? (
                    // 出品者だけの確認 (購入せずに保護配布先へ)。SIWE cookie を送る same-origin の遷移で、押したときだけ発行する。
                    <a
                      href={`/api/store/products/${product.id}/delivery-test`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:border-brand hover:text-brand"
                    >
                      {t('deliveryTestLink')}
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    </a>
                  ) : null}
                  {shareUrl ? (
                    <ProductShareButton
                      license={env.enableLicenseNftUi && product.productKind === 'license'}
                      url={shareUrl}
                      copyLabel={t('copyShareLink')}
                      copiedLabel={t('shareLinkCopied')}
                    />
                  ) : null}
                </div>
                {canTestDelivery(product) ? (
                  <p className="mt-2 text-xs leading-relaxed text-slate-500">
                    {t('deliveryTestHint')}
                  </p>
                ) : null}
                {cannotStart && !sellerComplete ? (
                  <p className="mt-2 text-xs leading-relaxed text-amber-700">
                    {t('sellerRequiredForSale')}
                  </p>
                ) : null}
                {!product.contentAvailable ? (
                  <p className="mt-2 text-xs leading-relaxed text-red-700">
                    {t('contentUnavailableHint')}
                  </p>
                ) : null}
                {shareUrl ? (
                  <ProductEmbedCard
                    url={shareUrl}
                    title={product.title}
                    imageUrl={product.imageUrl}
                    emoji={product.emoji}
                    priceJpyc={product.priceJpyc}
                    usdcEnabled={product.usdcEnabled === true}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {toggleSale.isError && !hideToggleError ? (
        <p className="mt-3 text-sm text-red-600">
          {(() => {
            if (isProductConflict(toggleSale.error)) return t('toggleConflictError');
            const messageKey = errorMessageKey(toggleSale.error);
            return messageKey
              ? t(messageKey)
              : t('requestError', {
                  error: errorCode(toggleSale.error),
                });
          })()}
        </p>
      ) : null}
    </section>
  );
}
