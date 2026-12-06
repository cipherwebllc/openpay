'use client';

// ドラッグハンドル (grip) + ▲▼ 移動ボタン + 行内容 (children) を並べる行シェル。
// @handle プロフの SNS / リンク集、モバイルオーダーの SNS の 3 リストで共有する。
// 並べ替えの状態/挙動は useDragReorderList が持ち、この component は見た目 + i18n ラベルのみ。
// ⚠️ 既定の形では、grip <span> は onDrop を持つ外側 <div> の直接の子であること (ドロップ先を
// grip.parentElement で辿るテストがあるため、この親子関係を崩さない)。押しやすい大きさの形 (ReorderControls) では
// grip は 1 段深いが、drop と dragover は外側の <div> まで伝わる (grip は必ず onDrop を持つ要素の中に置く)。その行は
// data-reorder-row で辿る。

import { ChevronDown, ChevronUp, GripVertical } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ReorderRowProps } from '@/hooks/useDragReorderList';

type ReorderLabels = { dragToReorder: string; moveUp: string; moveDown: string };

/**
 * 並べ替えの操作 (つまみ + 上へ・下へ) を、指で押しやすい大きさで出す。行の左に縦に置く形 (stack) と、カードの下の帯に
 * 横に置く形 (inline) がある。つまみ (ドラッグ) はマウスの画面だけ (スマホでは上へ・下へのボタンで動かす)。
 */
export function ReorderControls({
  index,
  length,
  moveItem,
  drag,
  labels,
  layout = 'stack',
}: Pick<ReorderRowProps, 'index' | 'length' | 'moveItem' | 'drag'> & {
  labels: ReorderLabels;
  layout?: 'stack' | 'inline';
}) {
  const button =
    layout === 'stack'
      ? 'flex h-[22px] w-9 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30 disabled:hover:bg-transparent'
      : 'flex h-11 w-10 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30 disabled:hover:bg-transparent';
  return (
    <span className="flex shrink-0 items-center">
      <span
        {...drag}
        role="button"
        aria-label={labels.dragToReorder}
        title={labels.dragToReorder}
        className="hidden shrink-0 cursor-grab select-none px-0.5 text-slate-300 hover:text-slate-500 sm:block"
      >
        <GripVertical className="h-4 w-4" />
      </span>
      <span className={layout === 'stack' ? 'flex flex-col' : 'flex'}>
        <button
          type="button"
          onClick={() => moveItem(index, index - 1)}
          disabled={index === 0}
          aria-label={labels.moveUp}
          title={labels.moveUp}
          className={button}
        >
          <ChevronUp className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => moveItem(index, index + 1)}
          disabled={index >= length - 1}
          aria-label={labels.moveDown}
          title={labels.moveDown}
          className={button}
        >
          <ChevronDown className="h-4 w-4" aria-hidden />
        </button>
      </span>
    </span>
  );
}

export function ReorderableRow({
  index,
  length,
  moveItem,
  drag,
  drop,
  labels,
  touch = false,
  children,
}: ReorderRowProps & {
  /** i18n ラベル。呼び出し側の namespace の既存キー (dragToReorder/moveUp/moveDown) を渡す。 */
  labels: ReorderLabels;
  /** 指で押しやすい大きさの操作にする (既定は今までの小さな ▲▼)。 */
  touch?: boolean;
  children: ReactNode;
}) {
  if (touch) {
    return (
      <div className="flex items-center gap-1.5" data-reorder-row {...drop}>
        <ReorderControls index={index} length={length} moveItem={moveItem} drag={drag} labels={labels} />
        {children}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2" {...drop}>
      <span
        {...drag}
        role="button"
        aria-label={labels.dragToReorder}
        title={labels.dragToReorder}
        className="shrink-0 cursor-grab select-none text-slate-300 hover:text-slate-500"
      >
        <GripVertical className="h-4 w-4" />
      </span>
      <span className="flex shrink-0 flex-col">
        <button
          type="button"
          onClick={() => moveItem(index, index - 1)}
          disabled={index === 0}
          aria-label={labels.moveUp}
          title={labels.moveUp}
          className="leading-none text-slate-300 hover:text-slate-600 disabled:opacity-30"
        >
          ▲
        </button>
        <button
          type="button"
          onClick={() => moveItem(index, index + 1)}
          disabled={index >= length - 1}
          aria-label={labels.moveDown}
          title={labels.moveDown}
          className="leading-none text-slate-300 hover:text-slate-600 disabled:opacity-30"
        >
          ▼
        </button>
      </span>
      {children}
    </div>
  );
}
