'use client';

import { useEffect, useRef, useState } from 'react';
import type { Address } from 'viem';
import type { BatchPaymentParams } from '@/lib/batchTransferCalls';
import { hasCirclePending, PENDING_KEY_PREFIX } from '@/lib/circlePendingPresence';

const RETRY_MS = 5_000;
const RECHECK_MS = 60_000;

/**
 * いまの内容で前に送った USDC ガスレスの支払いの、結果が分からない記録がこの端末にあるか。読み込み直した後も分かる。
 * 支払いの経路・ウォレットの準備・見積もりは見ない (どの状態でも、送った支払いがあることは変わらない)。
 *
 * - 'found': ある。
 * - 'reading': 記録を読んでいる途中。まだ無いとは言えないので、別のチェーンからの支払いだけを止める。
 * - 'none': 無い。
 *
 * content は params の中身を表す文字列。payment が null なら調べない。busy は自分の試みの途中 (その間は読み直さない)。
 */
export function useCircleRecheck(
  chainId: number,
  sender: Address | undefined,
  content: string,
  payment: BatchPaymentParams | null,
  busy: boolean,
): 'none' | 'reading' | 'found' {
  const [result, setResult] = useState<{ content: string; turn: number; found: boolean }>();
  const latest = useRef(payment);
  latest.current = payment;
  const present = !!payment && !!sender && hasCirclePending(chainId, sender);

  // 別のタブが記録を書いた・消したとき、前面に戻ったとき (待つ間に確定・期限切れになりうる) に読み直す。
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const reread = () => setTurn((n) => n + 1);
    const onStorage = ({ key }: StorageEvent) => {
      if (!key || key.startsWith(PENDING_KEY_PREFIX)) reread();
    };
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', reread);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', reread);
    };
  }, []);

  useEffect(() => {
    if (busy || present === false || !sender) return;
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    void import('@/lib/circleRecheck')
      .then(({ hasUnsettledCirclePayment }) => {
        const found = hasUnsettledCirclePayment(chainId, sender, latest.current!);
        if (!live) return;
        setResult({ content, turn, found });
        // 別のタブの記録は、最後の送信から 30 分で外れる。開いたままでも外れるように読み直す。
        if (found) retry = setTimeout(() => setTurn((n) => n + 1), RECHECK_MS);
      })
      // 読めないときは「無い」と言わずに、少し後で読み直す (通信や storage が戻れば止めたままにしない)。
      .catch(() => {
        if (live) retry = setTimeout(() => setTurn((n) => n + 1), RETRY_MS);
      });
    return () => {
      live = false;
      clearTimeout(retry);
    };
  }, [busy, present, sender, chainId, content, turn]);

  if (present === false) return 'none';
  if (result?.content === content) {
    if (result.found) return 'found';
    // 読み直しのきっかけの後は、前の「無い」を使わない (「ある」は読み終わるまで使う)。
    if (present && result.turn === turn) return 'none';
  }
  return 'reading';
}
