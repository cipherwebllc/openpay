'use client';

// ライブラリの 1 行。操作は右のボタン 1 つで、行のどこを押しても同じ (ボタンの当たり判定を行全体に広げる)。
// 中身はその行のすぐ下に開く。

import { useId, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

export function LibraryRow({
  emoji,
  title,
  meta,
  status,
  openable,
  open,
  onToggle,
  children,
}: {
  emoji?: string;
  title: string;
  meta: ReactNode;
  /** いつもと違うときだけ出す短い状態 (例「NFT 発行待ち」)。 */
  status?: string | null;
  /** 内容を開けるか。開けない行は「詳細」で理由を見せる。 */
  openable: boolean;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const t = useTranslations('CreatorStoreLibrary');
  const id = useId();
  const panelId = `${id}panel`;
  return (
    <li>
      <div className={`relative flex items-center gap-3 px-4 py-4 transition-colors sm:gap-4 sm:px-5 ${open ? '' : '[@media(hover:hover)]:hover:bg-slate-50'}`}>
        <span
          aria-hidden
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-xl"
        >
          {emoji ?? '✦'}
        </span>
        <div className="min-w-0 flex-1">
          <h3 id={`${id}title`} className={`break-words text-sm font-semibold leading-snug text-slate-900 [overflow-wrap:anywhere] sm:text-base ${open ? '' : 'line-clamp-2'}`}>
            {title}
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            {meta}
            {status ? <span className="block font-medium text-amber-800">{status}</span> : null}
          </p>
        </div>
        <button
          type="button"
          id={`${id}button`}
          // 「開く」が並ぶので、名前に題を足す (どちらも見えている文字)。
          aria-labelledby={`${id}button ${id}title`}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
          className={`min-h-11 shrink-0 rounded-xl px-4 text-sm font-semibold transition-colors after:absolute after:inset-0 after:content-[''] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand ${
            open || !openable ? 'bg-slate-100 text-slate-700' : 'bg-brand/10 text-brand'
          }`}
        >
          {t(open ? 'close' : openable ? 'open' : 'why')}
        </button>
      </div>
      {open ? (
        <div id={panelId} className="px-4 pb-5 sm:pl-20 sm:pr-5">
          {children}
        </div>
      ) : null}
    </li>
  );
}
