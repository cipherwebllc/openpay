'use client';

import { ChevronRight } from 'lucide-react';

// 会計バー (スマホの下部) の「押せない理由」(受取先が未設定 等)。直す欄があるときは押せる案内にして、その欄へ
// 画面を動かして入力できるようにする (決済QR とレジで共通)。2026-12-13 に本番のレジを通した結果: ウォレット
// 未接続のスマホでは理由の文字と押せないボタンだけが出て、受取先の欄 (商品・金額の下・最初の画面の外) へ導く
// ものが無かった。押せる名前は見えている文字だけ (aria-label を付けない・掟 8)。
export function NotReadyHint({ text, onJump }: { text: string; onJump?: (() => void) | undefined }) {
  if (!onJump) return <div className="truncate text-sm font-medium text-slate-500">{text}</div>;
  return (
    <button
      type="button"
      onClick={onJump}
      className="inline-flex min-h-11 max-w-full items-center gap-1 text-sm font-semibold text-brand underline underline-offset-2 hover:text-brand-dark"
    >
      <span className="truncate">{text}</span>
      {/* 欄は上にも下にもある (レジの商品は上・受取先は下) ので向きを持たない「そこへ」の印。 */}
      <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />
    </button>
  );
}

/** 見出し (id) の section の最初の入力欄 (受取先の欄 = 入力欄は受取先の 1 つが先頭)。 */
export function firstInputUnder(headingId: string): HTMLInputElement | null {
  return document.getElementById(headingId)?.closest('section')?.querySelector('input') ?? null;
}

/**
 * 押せない理由の欄へ画面を動かし、入力できるようにする。target は入力欄か、入力欄の無い所の見出し
 * (見出しは tabIndex={-1} が要る)。focus はクリックの中で同期して呼ぶ (iPhone は利用者の操作の中でないと
 * キーボードを出さない)。
 */
export function jumpToField(target: HTMLElement | null): void {
  // 欄がまだ描かれていない (保存した設定を読み込む前) ときは何もしない (理由の文字はそのまま残る)。
  if (!target) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // 欄を画面の中ほどへ (下部の会計バーとナビに隠れない)。focus は自前の scroll と競合しないよう scroll させない。
  target.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
  target.focus({ preventScroll: true });
}
