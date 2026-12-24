'use client';

import { useEffect, useRef } from 'react';

// 口座が替わって止めた試み (支払いの hook の stoppedAttempt) が届くたびに 1 回だけ、フォームがその試みのために固定した
// 値 (支払者・金額・経路) を消す。何の波及を断つか: 送っていない試みの値が残り、後で確定した別の支払いの控えに付くこと・
// 経路の固定が外れず通常決済へ切り替えられないこと。支払いの hook ごとに呼ぶ (まとめて見ると、片方が消えたときに
// もう片方の古い試みで、進行中の試みの値を消してしまう)。
export function useOnStoppedAttempt(stopped: Error | null | undefined, onStop: () => void): void {
  const onStopRef = useRef(onStop);
  onStopRef.current = onStop;
  useEffect(() => {
    if (stopped) onStopRef.current();
  }, [stopped]);
}
