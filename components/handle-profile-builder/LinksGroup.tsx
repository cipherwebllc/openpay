'use client';

// プロフィールの任意のまとまり「リンク」(並べ方・通常リンク/見出しの行・埋め込み・注目)。状態は持たない —
// 下書きとその更新、並べ替え (useDragReorderList) は親の HandleProfileBuilder が持つ。

import { ChevronRight, Link2, Star, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { ImageField } from '@/components/ImageField';
import { OptionalGroup } from '@/components/OptionalGroup';
import { nextImageOperation } from '@/hooks/useImageUpload';
import { ReorderControls } from '@/components/ReorderableRow';
import {
  isHandleEmbedUrl,
  HANDLE_LINK_LAYOUTS,
  MAX_LINK_IMAGE_URL_LEN,
  MAX_PROFILE_EMBEDS,
  MAX_PROFILE_LINKS,
} from '@/lib/handle';
import type { HandleProfileDraft } from '@/hooks/useHandleProfileDraft';
import {
  addButtonClass,
  iconButtonClass,
  inputClass,
  type DraftUpdate,
  type ReorderLabels,
  type RowReorder,
} from './fields';
import type { ProfileImageUploads } from './imageUploads';

// カードの中の欄の見出し (ほかの欄の見出しと同じ大きさ)。
const cardLabelClass = 'block text-sm font-medium text-slate-700';
// カードの下の帯 (並べ替え・注目・削除)。
const cardFooterClass = 'flex items-center gap-1 border-t border-slate-200/70 px-1.5 py-0.5';

export function LinksGroup({
  draft,
  update,
  linksReorder,
  reorderLabels,
  filledLinks,
  filledLabel,
  hasInsecure,
  images,
}: {
  draft: HandleProfileDraft;
  update: DraftUpdate;
  linksReorder: RowReorder;
  reorderLabels: ReorderLabels;
  filledLinks: number;
  filledLabel: (count: number) => string;
  /** 非 https の SNS・リンク・画像が公開から外れること (注意を出す)。 */
  hasInsecure: boolean;
  /** 画像の欄 (アップロード) の状態。enabled が false なら今の URL の欄のまま。 */
  images: ProfileImageUploads;
}) {
  const t = useTranslations('HandleProfile');
  const tb = useTranslations('HandleProfileBuilder');

  const embedCount = draft.links.reduce(
    (count, link) =>
      link.kind !== 'heading' &&
      link.embed === true &&
      isHandleEmbedUrl(link.url.trim())
        ? count + 1
        : count,
    0,
  );

  // 「注目」は最大 1 本。ある行を ON にしたら他行は自動 OFF (単一 enforce)。同じ行の再クリックで OFF。
  const setFeatured = (index: number, on: boolean) => {
    if (draft.links[index]?.kind === 'heading') return;
    update({
      links: draft.links.map((l, j) =>
        l.kind === 'heading' ? l : { ...l, featured: on && j === index },
      ),
    });
  };

  const setLink = (index: number, patch: Partial<Extract<HandleProfileDraft['links'][number], { url: string }>>) => {
    const next = [...draft.links];
    const current = next[index];
    if (!current || current.kind === 'heading') return;
    next[index] = { ...current, ...patch };
    update({ links: next });
  };
  const removeAt = (index: number) => update({ links: draft.links.filter((_, j) => j !== index) });
  const linkRowCount = draft.links.filter((l) => l.kind !== 'heading').length;
  const filledLayoutChoice = linkRowCount >= 2 || draft.linkLayout !== 'list';

  return (
    <OptionalGroup icon={Link2} title={t('groupLinks')} filled={filledLinks} filledLabel={filledLabel} groupId="handle-group-links">
      {/* まとまりの名前は、上の見出し (「リンク」) をそのまま使う (同じ言葉を読み上げ用にもう 1 つ置かない)。 */}
      <div role="group" aria-labelledby="handle-group-links">
        <div className="space-y-3">
          {draft.links.map((l, i) => {
            const row = linksReorder.rowProps(i, draft.links.length);
            if (l.kind === 'heading') {
              return (
                // 見出しもリンクと同じ形 (カード + 下の帯の操作)。リンクと見分けられるように地の色を変える。
                <div
                  // 画像の欄では行の id を key にする (並べ替え・削除で、アップロード中の欄が行と一緒に動く)。
                  key={images.enabled ? images.linkRowIds[i] : i}
                  {...row.drop}
                  data-reorder-row
                  className="rounded-xl border border-slate-200 bg-slate-50"
                >
                  <div className="p-3">
                    <label className="block">
                      <span className={cardLabelClass}>{tb('headingLabel')}</span>
                      <input
                        type="text"
                        value={l.label}
                        placeholder={tb('headingLabelPlaceholder')}
                        maxLength={40}
                        onChange={(e) => {
                          const next = [...draft.links];
                          next[i] = { ...l, label: e.target.value };
                          update({ links: next });
                        }}
                        className={`${inputClass} mt-1 font-semibold`}
                      />
                    </label>
                  </div>
                  <div className={cardFooterClass}>
                    <ReorderControls
                      index={row.index}
                      length={row.length}
                      moveItem={row.moveItem}
                      drag={row.drag}
                      labels={reorderLabels}
                      layout="inline"
                    />
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => removeAt(i)}
                      className={iconButtonClass}
                      aria-label={tb('removeHeading')}
                      title={tb('removeHeading')}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </button>
                  </div>
                </div>
              );
            }
            const embeddable = isHandleEmbedUrl(l.url.trim());
            return (
              // リンク 1 本 = カード 1 枚。上に中身 (ラベル・URL・埋め込み・絵文字・画像)、下の帯に操作 (並べ替え・注目・削除)。
              <div
                key={images.enabled ? images.linkRowIds[i] : i}
                {...row.drop}
                data-reorder-row
                data-link-row
                className="rounded-xl border border-slate-200 bg-white"
              >
                <div className="space-y-3 p-3">
                  <label className="block">
                    <span className={cardLabelClass}>{tb('linkLabel')}</span>
                    <input
                      type="text"
                      value={l.label}
                      placeholder={t('linkLabelPlaceholder')}
                      maxLength={40}
                      onChange={(e) => setLink(i, { label: e.target.value })}
                      className={`${inputClass} mt-1`}
                    />
                  </label>
                  <label className="block">
                    <span className={cardLabelClass}>{tb('linkUrlLabel')}</span>
                    <input
                      type="url"
                      value={l.url}
                      placeholder="https://"
                      onChange={(e) => {
                        const next = [...draft.links];
                        const nextLink = { ...l, url: e.target.value };
                        // URL が非対応になったら、画面から消えた toggle の stale true が
                        // publish を拒否する波及を断つためここで同時に外す。
                        if (!isHandleEmbedUrl(e.target.value.trim())) {
                          delete nextLink.embed;
                        }
                        next[i] = nextLink;
                        update({ links: next });
                      }}
                      className={`${inputClass} mt-1`}
                    />
                  </label>
                  {/* URL が埋め込みに対応しているときだけ、その URL のすぐ下に出す (下の帯は並べ替え・注目・削除だけ)。 */}
                  {embeddable && (
                    <label className="-mt-2 flex min-h-11 w-fit cursor-pointer items-center gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        checked={l.embed === true}
                        disabled={l.embed !== true && embedCount >= MAX_PROFILE_EMBEDS}
                        onChange={(e) => {
                          const next = [...draft.links];
                          const nextLink = { ...l };
                          if (e.target.checked) nextLink.embed = true;
                          else delete nextLink.embed;
                          next[i] = nextLink;
                          update({ links: next });
                        }}
                        className="h-4 w-4 accent-brand"
                      />
                      <span>{tb('embedToggle')}</span>
                    </label>
                  )}
                  {/* リンクの頭に付ける印 (絵文字か画像) は、欠かせないラベルと URL の下に 1 行でまとめる。 */}
                  <div className="flex items-start gap-3">
                    <label className="w-14 shrink-0">
                      <span className={cardLabelClass}>{t('emojiAria')}</span>
                      <input
                        type="text"
                        value={l.emoji ?? ''}
                        placeholder="🌐"
                        maxLength={8}
                        onChange={(e) => setLink(i, { emoji: e.target.value })}
                        className="mt-2 h-11 w-full rounded-lg border border-slate-300 bg-white px-2 text-center text-base placeholder:text-slate-500 focus:border-brand focus:outline-none sm:text-sm"
                      />
                    </label>
                    <div className="min-w-0 flex-1">
                      {images.enabled ? (
                        // 下書きが丸ごと入れ替わったら作り直す。操作の番号は行の id ごと。
                        <ImageField
                          key={images.session}
                          wallet={images.wallet}
                          id={`handle-link-image-${images.linkRowIds[i]}`}
                          label={tb('linkImageLabel')}
                          urlLabel={tb('imageUrlLabel')}
                          value={l.imageUrl ?? ''}
                          // 行は位置ではなく id で探し、最新の下書きのその行だけを変える (並べ替え・削除・ほかの行の結果と重なっても、
                          // 送り始めた行に入れる・消えた行には入れない)。
                          onChange={(imageUrl) => images.setLinkImage(images.linkRowIds[i], imageUrl)}
                          purpose="link"
                          onBusyChange={images.link(images.linkRowIds[i]).onBusyChange}
                          operation={images.link(images.linkRowIds[i]).operation}
                          urlMaxLength={MAX_LINK_IMAGE_URL_LEN}
                          previewClassName="h-11 w-11 rounded-md"
                        />
                      ) : (
                        // 手入力はこの行の画像の操作の番号を進める (画像の欄から URL の欄へ切り替わる前に始まった
                        // アップロードの結果で、手で入れた値を上書きしない)。
                        <label className="block">
                          <span className={cardLabelClass}>{tb('imageUrlLabel')}</span>
                          <input
                            type="url"
                            value={l.imageUrl ?? ''}
                            placeholder="https://"
                            maxLength={MAX_LINK_IMAGE_URL_LEN}
                            onChange={(e) => {
                              nextImageOperation(images.link(images.linkRowIds[i]).operation);
                              setLink(i, { imageUrl: e.target.value });
                            }}
                            className={`${inputClass} mt-2`}
                          />
                        </label>
                      )}
                    </div>
                  </div>
                </div>
                <div className={cardFooterClass}>
                  <ReorderControls
                    index={row.index}
                    length={row.length}
                    moveItem={row.moveItem}
                    drag={row.drag}
                    labels={reorderLabels}
                    layout="inline"
                  />
                  <span className="flex-1" />
                  <button
                    type="button"
                    onClick={() => setFeatured(i, !l.featured)}
                    aria-pressed={!!l.featured}
                    className={`inline-flex h-9 shrink-0 items-center gap-1 rounded-full border px-3 text-xs font-semibold transition ${
                      l.featured
                        ? 'border-brand bg-brand/10 text-brand'
                        : 'border-slate-200 text-slate-600 hover:border-slate-300'
                    }`}
                  >
                    <Star className={`h-3.5 w-3.5 ${l.featured ? 'fill-current' : ''}`} aria-hidden />
                    {t('featuredToggle')}
                  </button>
                  <button
                    type="button"
                    onClick={() => removeAt(i)}
                    className={iconButtonClass}
                    aria-label={t('removeLink')}
                    title={t('removeLink')}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </div>
              </div>
            );
          })}
          {draft.links.length < MAX_PROFILE_LINKS && (
            <div className="flex flex-wrap gap-x-5">
              <button
                type="button"
                onClick={() => update({ links: [...draft.links, { label: '', url: '' }] })}
                className={addButtonClass}
              >
                ＋ {t('addLink')}
              </button>
              <button
                type="button"
                onClick={() =>
                  update({
                    links: [
                      ...draft.links,
                      { kind: 'heading', label: '' },
                    ],
                  })
                }
                className={addButtonClass}
              >
                ＋ {tb('addHeading')}
              </button>
            </div>
          )}
        </div>
      </div>
      {/* 並び (リスト・2 列) は、リンクが 2 本以上になってから見せる (1 本では違いが出ない)。公開中の値は消さない。 */}
      {filledLayoutChoice ? (
        <fieldset className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <legend className="sr-only">{t('linkLayoutLabel')}</legend>
          <span aria-hidden className="text-sm font-medium text-slate-700">{t('linkLayoutLabel')}</span>
          <div className="inline-flex rounded-xl bg-slate-100 p-1">
            {HANDLE_LINK_LAYOUTS.map((linkLayout) => (
              <label
                key={linkLayout}
                className="flex min-h-9 cursor-pointer items-center rounded-lg px-4 text-sm font-medium text-slate-600 transition has-[:checked]:bg-white has-[:checked]:text-slate-900 has-[:checked]:shadow-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand"
              >
                <input
                  type="radio"
                  name="profile-link-layout"
                  value={linkLayout}
                  checked={draft.linkLayout === linkLayout}
                  onChange={() => update({ linkLayout })}
                  className="sr-only"
                />
                {t(`linkLayouts.${linkLayout}`)}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      {/* 埋め込み対応サービスの一覧は常時表示から畳む (引き算 P2)。画像の扱い (縮める・撮影場所などを消す・OpenPay に
          保存する) の案内は、同じカードのアバター画像の下に 1 回だけ出している (欄ごとに 3 行を繰り返さない)。 */}
      <details className="group/embed text-xs leading-relaxed text-slate-500">
        <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1 font-medium [&::-webkit-details-marker]:hidden">
          <ChevronRight className="h-3.5 w-3.5 transition-transform group-open/embed:rotate-90" aria-hidden />
          {t('embedServicesSummary')}
        </summary>
        <p>{t('embedServicesHint')}</p>
      </details>
      {hasInsecure && (
        <p className="text-xs text-amber-700">{t('insecureDropped')}</p>
      )}
    </OptionalGroup>
  );
}
