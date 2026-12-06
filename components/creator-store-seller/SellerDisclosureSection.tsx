'use client';

// 販売者情報 (購入者向け開示) の表示部品。下書き・保存済み表示・保存 mutation は親
// (SignedInSellerPanel) が持ち、ここは描画と入力の中継だけを行う — wallet 切替時に親が
// sessionAddress を key に remount して入力値ごと破棄する境界の内側に留めるため、state を持たせない。

import { useTranslations } from 'next-intl';
import { ChevronDown } from 'lucide-react';
import { errorCode, errorDetailKey } from './request';
import { inputClass, type MutationView, type SellerDisclosure, type SellerForm } from './shared';

type Props = {
  seller: SellerDisclosure | null;
  sellerForm: SellerForm;
  sellerSaved: boolean;
  isLicense: boolean;
  updateSeller: (patch: Partial<SellerForm>) => void;
  saveSeller: MutationView<SellerForm>;
};

export function SellerDisclosureSection({ seller, sellerForm, sellerSaved, isLicense, updateSeller, saveSeller }: Props) {
  const t = useTranslations('CreatorStoreSeller');
  const sellerComplete = seller !== null;
  const SellerDisclosure = sellerComplete ? 'details' : 'div';
  const savedOnRequest = seller?.identityOnRequest === true;
  // 選んでいる間はいつも「連絡先と追加事項はそのまま表示される」を出す (新規でも、外して戻したときでも)。
  // 保存済みの選択を外している途中は、氏名・名称の欄に何を入れるかを出す。
  const switchingOff = seller !== null && savedOnRequest && !sellerForm.identityOnRequest;
  const identityNote = sellerForm.identityOnRequest
    ? t('sellerIdentityOnRequestReview')
    : switchingOff
      ? t('sellerIdentityOffReview')
      : null;

  return (
    <section
      aria-labelledby="creator-store-seller-disclosure-heading"
      className={`rounded-2xl border border-slate-200 bg-slate-50/70 px-4 sm:px-5 ${sellerComplete ? 'py-1.5 has-[details[open]]:pb-4 sm:has-[details[open]]:pb-5' : 'py-4 sm:py-5'}`}
    >
      <SellerDisclosure className="group/seller">
        {sellerComplete ? (
          <>
            {/* 開閉の印は、ほかの畳んだ行 (見た目・SNS・リンク) と同じ右端の矢印。 */}
            <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold text-slate-800 [&::-webkit-details-marker]:hidden">
              <span id="creator-store-seller-disclosure-heading">{t('sellerHeading')}</span>{' '}
              <span className="rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-800">
                {t('sellerRegistered')}
              </span>{' '}
              {/* 名前の途中で折り返さない (狭い画面では名前ごと次の行へ)。 */}
              <span className="inline-block min-w-0 flex-1 text-sm font-normal text-slate-600">{seller.name}</span>
              <ChevronDown className="h-4 w-4 shrink-0 text-slate-400 transition-transform group-open/seller:rotate-180" aria-hidden />
            </summary>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">
              {t('sellerIntro')}
            </p>
          </>
        ) : (
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3
                id="creator-store-seller-disclosure-heading"
                className="text-sm font-semibold text-slate-800"
              >
                {t('sellerHeading')}
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                {t('sellerIntro')}
              </p>
            </div>
            <span className="rounded-full px-2.5 py-1 text-xs font-semibold bg-amber-100 text-amber-800">
              {t('sellerUnregistered')}
            </span>
          </div>
        )}

        <form
          className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            saveSeller.mutate(sellerForm);
          }}
        >
          <label
            htmlFor="creator-store-seller-name"
            className="block text-sm font-medium text-slate-700"
          >
            {sellerForm.identityOnRequest ? t('sellerDisplayNameLabel') : t('sellerNameLabel')}
            <input
              id="creator-store-seller-name"
              type="text"
              required
              maxLength={60}
              value={sellerForm.name}
              onChange={(event) => updateSeller({ name: event.target.value })}
              className={inputClass}
            />
          </label>
          <label
            htmlFor="creator-store-seller-contact"
            className="block text-sm font-medium text-slate-700"
          >
            {t('sellerContactLabel')}
            <input
              id="creator-store-seller-contact"
              type="text"
              required
              maxLength={200}
              value={sellerForm.contact}
              onChange={(event) =>
                updateSeller({ contact: event.target.value })
              }
              className={inputClass}
            />
          </label>
          <div className="sm:col-span-2">
            <label
              htmlFor="creator-store-seller-identity-on-request"
              className="flex min-h-11 items-start gap-3 text-sm font-medium text-slate-700"
            >
              <input
                id="creator-store-seller-identity-on-request"
                type="checkbox"
                aria-describedby={
                  identityNote
                    ? 'creator-store-seller-identity-on-request-hint creator-store-seller-identity-on-request-note'
                    : 'creator-store-seller-identity-on-request-hint'
                }
                checked={sellerForm.identityOnRequest}
                onChange={(event) => {
                  const on = event.target.checked;
                  // 名前の欄の意味 (氏名・名称 ⇔ 表示名) が変わるので、保存済みと同じ形に戻すとき以外は空にして
                  // 入れ直してもらう (実名が表示名として出たり、活動名が氏名・名称として出たりしないように)。
                  updateSeller({
                    identityOnRequest: on,
                    name: seller !== null && on === savedOnRequest ? seller.name : '',
                  });
                }}
                className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300 text-brand focus:ring-brand/30"
              />
              <span>{t('sellerIdentityOnRequestLabel')}</span>
            </label>
            <p
              id="creator-store-seller-identity-on-request-hint"
              className="mt-1 text-xs leading-relaxed text-slate-500"
            >
              {t('sellerIdentityOnRequestHint')}
            </p>
            {/* 切り替えで出る注意を読み上げる (中身だけを出し入れし、領域は置いたままにする)。 */}
            <div aria-live="polite">
              {identityNote ? (
                <p
                  id="creator-store-seller-identity-on-request-note"
                  className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-950"
                >
                  {identityNote}
                </p>
              ) : null}
            </div>
          </div>
          <div className="sm:col-span-2">
            <label
              htmlFor="creator-store-seller-disclosure"
              className="block text-sm font-medium text-slate-700"
            >
              {t('sellerDisclosureLabel')}
            </label>
            <textarea
              id="creator-store-seller-disclosure"
              aria-describedby="creator-store-seller-disclosure-hint"
              rows={4}
              maxLength={1000}
              value={sellerForm.disclosure}
              onChange={(event) =>
                updateSeller({ disclosure: event.target.value })
              }
              className={inputClass}
            />
            <p
              id="creator-store-seller-disclosure-hint"
              className="mt-1 text-xs leading-relaxed text-slate-500"
            >
              {sellerForm.identityOnRequest
                ? t('sellerDisclosureHintOnRequest')
                : t('sellerDisclosureHint')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
            <button
              type="submit"
              disabled={saveSeller.isPending}
              className={`${isLicense ? 'min-h-11 ' : ''}rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {saveSeller.isPending ? t('saving') : t('saveSeller')}
            </button>
            {sellerSaved ? (
              <p className="text-sm font-medium text-emerald-700">
                {t('sellerSaved')}
              </p>
            ) : null}
            {saveSeller.isError ? (
              <p className="text-sm text-red-600">
                {(() => {
                  const detailKey = errorDetailKey(saveSeller.error);
                  return detailKey
                    ? t(detailKey)
                    : t('requestError', {
                        error: errorCode(saveSeller.error),
                      });
                })()}
              </p>
            ) : null}
          </div>
        </form>
      </SellerDisclosure>
    </section>
  );
}
