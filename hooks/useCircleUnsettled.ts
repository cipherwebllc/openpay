'use client';

import { useEffect, useRef, useState } from 'react';
import { circleErrorKey } from '@/lib/circleErrorKey';
import { PaymentNothingToRecheckError } from '@/lib/nothingToRecheck';

const NONE: ReadonlySet<string> = new Set();

/**
 * いまの内容 (口座・チェーン・受取先・金額・請求) で前に押した USDC ガスレスの支払いが、まだ成立しうるか。その間は、別のチェーンからの支払いを
 * 始めさせない (後で両方が成立すると二重払いになる)。
 *
 * 最後の error だけでは決めない: 確かめ直しが手前 (ガス価格の取得など) で失敗すると、error は別のものに替わる。結果が
 * 分かる (確定・revert・送っていない、または確かめる支払いが無いと分かる) まで覚えておく。内容ごとに覚えるので、金額や口座を替えた別の支払いは止めない。
 * 別の画面で進行中 (busyElsewhere) は、この画面からは何も送っていないので覚えず、その error が出ている間だけ止める。
 */
export function useCircleUnsettled(
  { error, data, isPending, stoppedAttempt }: {
    error: Error | null;
    data: unknown;
    isPending: boolean;
    stoppedAttempt?: Error | null;
  },
  content: string,
): boolean {
  const pressed = useRef(content);
  const [unsettled, setUnsettled] = useState(NONE);
  const key = circleErrorKey(error);
  const live = key === 'unconfirmed' || key === 'unconfirmedEarlier';
  const nothingLeft = stoppedAttempt instanceof PaymentNothingToRecheckError;

  // 押したときの内容。
  useEffect(() => {
    if (isPending) pressed.current = content;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 押した瞬間の内容だけを取る (途中で口座が替わっても付け替えない)
  }, [isPending]);

  useEffect(() => {
    const at = pressed.current;
    if (!live && !data && !nothingLeft && key !== 'attemptEnded' && key !== 'sendRejected') return;
    setUnsettled((current) => {
      if (current.has(at) === live) return current;
      const next = new Set(current);
      if (live) next.add(at);
      else next.delete(at);
      return next;
    });
  }, [error, data, key, live, nothingLeft]);

  // error が届いた描画から止める (覚えるのは描画の後)。
  return unsettled.has(content) || ((live || key === 'busyElsewhere') && pressed.current === content);
}
