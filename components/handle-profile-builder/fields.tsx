// HandleProfileBuilder と各節 (handle-profile-builder/*) が共有する入力欄の部品・class・更新関数の型。
// 状態は持たない (下書きとその更新は親の HandleProfileBuilder が持ち、各節は props で受け取る)。

import type { ReactNode } from 'react';
import type { ReorderRowProps } from '@/hooks/useDragReorderList';
import type { HandleProfileDraft } from '@/hooks/useHandleProfileDraft';

/** 下書きの一部を書き換える (親の setSettings に patch を重ねる)。 */
export type DraftUpdate = (patch: Partial<HandleProfileDraft>) => void;
/** 親が持つ並べ替え (useDragReorderList) のうち、行に spread する props を作る部分。 */
export type RowReorder = { rowProps: (index: number, length: number) => ReorderRowProps };
/** 並べ替えハンドル/▲▼ の i18n ラベル (socials/links 共通)。 */
export type ReorderLabels = { dragToReorder: string; moveUp: string; moveDown: string };

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="block">
      <span className="text-sm font-medium text-slate-700">{label}</span>
      <div className="mt-1">{children}</div>
      {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </label>
  );
}

export function FieldGroup({
  label,
  children,
  hint,
  hideLabel = false,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  /** 見出しを目に見せない (任意のまとまりの見出しと同じ言葉を 2 回出さない・読み上げには残す)。 */
  hideLabel?: boolean;
}) {
  return (
    <fieldset className="block">
      <legend className={hideLabel ? 'sr-only' : 'text-sm font-medium text-slate-700'}>{label}</legend>
      <div className="mt-1">{children}</div>
      {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </fieldset>
  );
}

// 入力欄の見た目 (受取欄の AddressInput と同じ基準)。高さ 44px・スマホは 16px (16px 未満だと iOS が入力時に
// 画面を拡大する)・placeholder は白地で AA。複数行の欄は高さを固定しない textareaClass を使う。
export const inputClass =
  'h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-base placeholder:text-slate-500 focus:border-brand focus:outline-none sm:text-sm';
export const textareaClass =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base placeholder:text-slate-500 focus:border-brand focus:outline-none sm:text-sm';
/** アイコンだけの操作 (行の削除など)。押せる大きさは 44px。 */
export const iconButtonClass =
  'flex h-11 w-10 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-red-600';
/** 「＋ 〜を追加」。押せる高さは 44px。 */
export const addButtonClass =
  'inline-flex min-h-11 items-center text-sm font-medium text-brand hover:underline';
