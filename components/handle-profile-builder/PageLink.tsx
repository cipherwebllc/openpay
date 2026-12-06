'use client';

// 「あなたのページ」の先頭: 編集中の @handle のリンクと公開の状態 (公開中・最終更新・未公開の変更)、共有の操作
// (URL をコピー・開く・QR・X) を 1 か所にまとめる。同じ @handle と同じ操作を、状態の帯・一覧の行・公開後の文・
// プレビューの下に繰り返さない (公開した直後にまず使うのは共有なので、スマホでも最初の画面に置く)。
// 状態は持たない (編集対象・公開の基準・コピー済みの表示・QR の開閉は親の HandleProfileBuilder が持つ)。

import { Check, Copy, ExternalLink, QrCode } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { RelativePublishedTime } from '@/lib/handlePublish';

// 共有の操作のボタン。高さ 44px (スマホで押しやすい大きさ)。
const ACTION =
  'inline-flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2 text-[13px] font-semibold text-slate-700 transition hover:border-slate-300 hover:bg-slate-50 sm:text-sm';

export function PageLink({
  handle,
  host,
  publicHandleUrl,
  relativeUpdatedAt,
  isDirty,
  xShareHref,
  linkCopy,
  onShowQr,
}: {
  handle: string;
  /** 表示用のホスト名 (https:// は付けない)。 */
  host: string;
  publicHandleUrl: string;
  relativeUpdatedAt: RelativePublishedTime | null;
  isDirty: boolean;
  xShareHref: string;
  linkCopy: { copied: boolean; copy: (value: string) => Promise<boolean> };
  onShowQr: () => void;
}) {
  const t = useTranslations('HandleProfile');
  const tc = useTranslations('HandleClaim');
  return (
    <div className="mb-4">
      <p
        data-testid="published-status"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-slate-500"
      >
        <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700">
          <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden />
          {tc('barStatusLive')}
        </span>
        {relativeUpdatedAt ? (
          <span>
            {tc('lastUpdated')}{' '}
            <time dateTime={relativeUpdatedAt.dateTime}>{relativeUpdatedAt.label}</time>
          </span>
        ) : null}
        {isDirty && (
          <span className="rounded-full bg-amber-50 px-2 py-0.5 font-semibold text-amber-800 ring-1 ring-amber-200">
            {tc('unpublishedChanges')}
          </span>
        )}
      </p>
      <p className="mt-1.5 break-all text-lg font-semibold leading-snug tracking-tight text-slate-900">
        <span className="font-medium text-slate-400">{host}/</span>@{handle}
      </p>
      <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-[1.5fr_1fr_1fr_1fr]">
        <button
          type="button"
          onClick={() => void linkCopy.copy(publicHandleUrl)}
          className="col-span-3 inline-flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-3 text-sm font-semibold text-white transition hover:bg-slate-700 sm:col-span-1"
        >
          {linkCopy.copied ? (
            <Check className="h-4 w-4 shrink-0" aria-hidden />
          ) : (
            <Copy className="h-4 w-4 shrink-0" aria-hidden />
          )}
          {/* コピーした結果は、ボタンの文字の入れ替わりで読み上げる。 */}
          <span aria-live="polite">{linkCopy.copied ? t('copied') : t('copyUrl')}</span>
        </button>
        <a href={publicHandleUrl} target="_blank" rel="noopener noreferrer" className={ACTION}>
          <ExternalLink className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
          {tc('open')}
        </a>
        <button type="button" onClick={onShowQr} className={ACTION}>
          <QrCode className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
          {tc('showQr')}
        </button>
        <a href={xShareHref} target="_blank" rel="noopener noreferrer" className={ACTION}>
          {t('shareOnX')}
        </a>
      </div>
    </div>
  );
}
