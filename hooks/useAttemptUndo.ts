'use client';

import { useEffect, useRef } from 'react';

type PaymentHookState = { isPending: boolean; stoppedAttempt?: Error | null };

// フォームが押下のたびに上書きする値 (金額・支払者・経路の固定) を、何も送らずに止めた試み (stoppedAttempt・口座が
// 替わった、確かめる支払いが無かった) では押す前に戻す。
// 何の波及を断つか: 送っていない試みの値が残って別の支払いの控えに付くこと・経路の固定が外れず通常決済へ切り替えられない
// こと・同じ画面で前に送った、結果がまだ分からない支払いの値を失うこと (消すのではなく戻す理由)。
// 押下は ref に戻し方を `??=` で入れる (試み中の二度押しは送られないので、最初の押下の戻し方を残す)。通常決済の押下は null に
// する (後から届いた停止で、通常決済の値を戻さない)。
export function useAttemptUndo(relay: PaymentHookState, gasless: PaymentHookState) {
  const undoRef = useRef<(() => void) | null>(null);
  const relayStopped = relay.stoppedAttempt;
  const gaslessStopped = gasless.stoppedAttempt;
  const pending = relay.isPending || gasless.isPending;
  useEffect(() => {
    if (!relayStopped) return;
    undoRef.current?.();
    undoRef.current = null;
  }, [relayStopped]);
  useEffect(() => {
    if (!gaslessStopped) return;
    undoRef.current?.();
    undoRef.current = null;
  }, [gaslessStopped]);
  // 止まらずに終わった試みの戻し方は捨てる。pending を描かずに終わった試み (未接続などですぐ失敗した) の分だけは残るが、何も
  // 送っていないので、次の試みが止まったときに戻る先がその前の値になるだけ。
  useEffect(() => {
    if (!pending) undoRef.current = null;
  }, [pending]);
  return undoRef;
}
