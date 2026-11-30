'use client';

// チップのリンクを作る画面で、入れた @handle のプロフのアバターをそのリンクに出せるかを確かめる
// (GET /api/handle/{handle}/tip-card?to=)。flag (NEXT_PUBLIC_ENABLE_HANDLES) OFF では何も読まない。
//
// 約束: `match` は「今の入力 (正規化) と今の受取先」で確かめた結果のときだけ返す。入力や受取先が変わった瞬間に
// `checking` (空欄なら `idle`) を返し、前の handle の `match` を残さない (コピーした URL に別の handle が付かないように)。
// 入力は 500 ms 待ってから確かめる。保存から戻した値 (最初の描画の値と、設定の読み込みが終わった描画で入る値) は待たずに
// 確かめる。入力や受取先が変わったら前の結果は捨て、同じ組に戻しても今回の応答までは checking (その間にプロフの受取先が
// 変わっていても古い一致を使わない)。
//
// react-query を使わない: チップの画面 (TipEmbedGenerator) は QueryClient 無しでも描ける作り (flag OFF の受信箱と同じ・
// テストも Provider 無しで描く)。ここは 1 本の GET を確かめるだけなので fetch + AbortController で足りる。

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Address } from 'viem';
import { env } from '@/lib/env';
import { isValidHandleFormat, normalizeHandle } from '@/lib/handle';
import { tipHandleCardPath, type TipHandleCardResponse } from '@/lib/tipHandle';

export const TIP_HANDLE_CHECK_DEBOUNCE_MS = 500;
/** 画面に戻ったときの確かめ直しは、前の確かめからこれだけ経ってから (戻るたびに読まない)。 */
export const TIP_HANDLE_REFOCUS_MS = 30_000;

export type TipHandleCheck =
  | { state: 'idle' | 'invalid' | 'needReceiver' | 'checking' }
  | { state: 'match'; handle: string; receiver: string; name?: string; avatar?: string }
  | { state: 'mismatch' | 'notFound' | 'unavailable'; handle: string };

type CardResult =
  | { status: 'match'; name?: string; avatar?: string }
  | { status: 'mismatch' | 'not_found' };

async function fetchTipHandleCard(handle: string, receiver: string, signal: AbortSignal): Promise<CardResult> {
  const res = await fetch(tipHandleCardPath(handle, receiver), { cache: 'no-store', signal });
  const body = (await res.json().catch(() => null)) as TipHandleCardResponse | null;
  // 503 (KV)・404 (flag OFF)・400・通信の失敗は「確かめられない」にする。
  if (!res.ok || !body || !body.ok) throw new Error('tip_handle_card_unavailable');
  if (body.status === 'match') {
    return {
      status: 'match',
      ...(body.name ? { name: body.name } : {}),
      ...(body.avatar ? { avatar: body.avatar } : {}),
    };
  }
  return { status: body.status };
}

/**
 * 入力の値を、変わってから ms 待った値にする。最初の値と、設定の読み込みが終わった描画 (hydrated が true になった描画) で
 * 入った値は待たない (保存から戻した handle をすぐ確かめる)。
 */
function useSettledValue(value: string, ms: number, hydrated: boolean): string {
  const [settled, setSettled] = useState(value);
  const [seenHydrated, setSeenHydrated] = useState(hydrated);
  const justHydrated = hydrated && !seenHydrated;
  // 描画の途中で前の state を合わせる (React の「props が変わったら state を合わせる」型)。
  if (justHydrated) {
    setSeenHydrated(true);
    if (settled !== value) setSettled(value);
  }
  useEffect(() => {
    if (value === settled) return;
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, settled, ms]);
  return justHydrated ? value : settled;
}

type Outcome = { key: string; run: number; data?: CardResult; failed?: true };

export function useTipHandleCard(
  rawHandle: string,
  receiver: Address | null,
  /** 設定 (localStorage) の読み込みが終わったか。終わった描画で入った handle は待たずに確かめる。既定 true。 */
  { hydrated = true }: { hydrated?: boolean } = {},
): { check: TipHandleCheck; recheck: () => void; rechecking: boolean } {
  const handle = normalizeHandle(rawHandle);
  const settled = useSettledValue(handle, TIP_HANDLE_CHECK_DEBOUNCE_MS, hydrated);
  const typing = handle !== settled;
  const valid = isValidHandleFormat(handle);
  const receiverKey = receiver ? receiver.toLowerCase() : '';
  const enabled = env.enableHandles && !typing && valid && receiverKey !== '';
  const key = enabled ? `${handle}|${receiverKey}` : '';

  // run = 確かめ直しの回数。outcome は「どの key のどの回の結果か」を持ち、今の key と違う結果は使わない。
  const [run, setRun] = useState(0);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // 入力や受取先が変わったら前の結果を捨てる (同じ組に戻しても、今回の応答までは使わない)。
  const [outcomeFor, setOutcomeFor] = useState(key);
  if (outcomeFor !== key) {
    setOutcomeFor(key);
    setOutcome(null);
  }
  // 最後に確かめ始めた時刻 (画面に戻ったときの確かめ直しを 30 秒に 1 回にする)。
  const lastCheckAt = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    lastCheckAt.current = Date.now();
    fetchTipHandleCard(handle, receiverKey, controller.signal).then(
      (data) => {
        // 入力が変わって捨てた読み (abort) は、応答が先に届いていても結果にしない。
        if (controller.signal.aborted) return;
        setOutcome({ key, run, data });
      },
      () => {
        if (controller.signal.aborted) return;
        setOutcome({ key, run, failed: true });
      },
    );
    return () => controller.abort();
  }, [enabled, handle, receiverKey, key, run]);

  // プロフを直して戻ってきた人のために、画面に戻ったら確かめ直す (前の確かめから 30 秒以上経っていれば)。
  useEffect(() => {
    if (!enabled) return;
    const onReturn = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastCheckAt.current < TIP_HANDLE_REFOCUS_MS) return;
      // focus と visibilitychange が続けて来ても 1 回だけ (確かめ始めた時刻をここで進める)。
      lastCheckAt.current = Date.now();
      setRun((n) => n + 1);
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [enabled]);

  const recheck = useCallback(() => {
    if (enabled) setRun((n) => n + 1);
  }, [enabled]);

  // 今の key の結果だけを使う (前の回の結果は、確かめ直しの間も表示に残す)。
  const current = outcome && outcome.key === key ? outcome : null;
  const rechecking = enabled && current !== null && current.run !== run;

  let check: TipHandleCheck;
  if (!env.enableHandles || handle === '') check = { state: 'idle' };
  // 打っている途中 (500 ms 前): 形式どおりなら「確かめています」、まだ形式に届かない (1〜2 文字など) なら説明だけ
  // (赤い形式の誤りは、止まってから出す)。
  else if (typing) check = { state: valid ? 'checking' : 'idle' };
  else if (!valid) check = { state: 'invalid' };
  else if (!receiver) check = { state: 'needReceiver' };
  else if (!current) check = { state: 'checking' };
  // 読み直しに失敗したら、前の結果を使わない (受取先の ENS と同じ方針)。
  else if (current.failed || !current.data) check = { state: 'unavailable', handle };
  else if (current.data.status === 'match') {
    check = {
      state: 'match',
      handle,
      receiver: receiverKey,
      ...(current.data.name ? { name: current.data.name } : {}),
      ...(current.data.avatar ? { avatar: current.data.avatar } : {}),
    };
  } else check = { state: current.data.status === 'mismatch' ? 'mismatch' : 'notFound', handle };

  return { check, recheck, rechecking };
}

/** URL とプレビューに handle= / アバターを付けてよいか: 今の入力と今の受取先で確かめて一致したときだけ。 */
export function tipHandleMatchFor(
  check: TipHandleCheck,
  rawHandle: string,
  receiver: Address | null,
): Extract<TipHandleCheck, { state: 'match' }> | null {
  if (check.state !== 'match' || !receiver) return null;
  if (check.handle !== normalizeHandle(rawHandle)) return null;
  if (check.receiver !== receiver.toLowerCase()) return null;
  return check;
}
