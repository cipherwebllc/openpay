'use client';

// 店員用リンク (?t=<token>) の取り込みを担う client hook。厨房 / ホールのボードと呼出モニターで共用する。
// ?t= を一度開けば localStorage に保持し、以降は SIWE 無し (資金鍵不要) で受注を読める。
//
// URL のトークンを保存してよいのは、次のときだけ (どれも「未サインインが確定している間」に限る):
//  (a) 保存済みのトークンが無い (または形の合わない保存値)・URL のトークンと同じ
//  (b) 保存済みと違うが、利用者が確認のカードで「切り替える」を押した
//  (c) 保存済みと違うが、保存済みのトークンが無効 (読み取りが 401 invalid_token) と確かめられた
//      (店員用リンクを再発行したお店が新しいリンクを開く、正しい使い方を止めないため)
// それ以外は保存せず、保留 (pendingToken) のまま持つ:
//  - 保存済みと違って有効: 未サインインのお店の端末で第三者の店員用リンクを開かせるだけで、端末の表示が
//    その人のお店の注文に切り替わるのを防ぐ (切り替えるかどうかは画面のカードで人が決める)。
//  - サインイン中・サインインの判定がまだ決まらない間: この間に保存すると、サインアウトした後に確認を
//    通らずその人のお店の注文が出る抜け道になる。未サインインが確定したら上の (a)〜(c) の道に入る。
//    サインイン中は SIWE が優先で token モードに入らないので、呼出側はカードを出さない。
// 保留は state にだけ持つ。?t= は開いた時点で URL から外すので、選ぶ前に再読込・画面を離れたら保留は消え、
// 保存済みのトークンが残る (切り替えない側に倒れる)。

import { useCallback, useEffect, useRef, useState } from 'react';
import { env } from '@/lib/env';
import { isOrderTokenLike } from '@/lib/orderToken';
import {
  clearStoredOrderToken,
  getStoredOrderToken,
  setStoredOrderToken,
} from '@/lib/orderTokenClient';

/**
 * feed / calls の読み取りが「トークンが無効」で失敗したか。HTTP の 401 と error の invalid_token の両方を見る
 * (fetchOrderFeed / fetchOrderCalls が Error に status を持たせる)。
 */
export function isInvalidOrderTokenError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === 'invalid_token' &&
    (error as Error & { status?: unknown }).status === 401
  );
}

// URL から ?t= を全部外す (履歴/スクショ/肩越しでのトークン露出を減らす)。トークンを採るかどうかに
// かかわらず外す: `t` が複数ある URL (採らない) でも、アドレス欄にトークンを残さない。
function stripTokenFromUrl(): void {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has('t')) {
      url.searchParams.delete('t');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
  } catch {
    /* history/URL API 不可環境 (sandboxed iframe 等) の失敗を画面の表示へ波及させない。 */
  }
}

export function useOrderStaffToken(
  initialToken: string | undefined,
  // 未サインインが確定しているか (サインイン中・判定がまだ決まらない間は false)。false の間は保存しない。
  signedOutConfirmed: boolean,
) {
  // いま使っているトークン (= 保存済みのトークン)。
  const [token, setToken] = useState<string | null>(null);
  // URL のトークン (まだ保存していない)。未サインインの確定か、切り替えの確認を待っている。無ければ null。
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const signedOutRef = useRef(signedOutConfirmed);
  signedOutRef.current = signedOutConfirmed;

  const adopt = useCallback((next: string) => {
    setStoredOrderToken(next);
    setToken(next);
    setPendingToken(null);
  }, []);

  // URL のトークン (link) を、いまの保存値と突き合わせて扱いを決める。保存値は毎回 localStorage から
  // 読み直す (別のタブ = もう一方の画面が保存を変えていることがある)。
  const reconcile = useCallback(
    (link: string | null) => {
      const stored = getStoredOrderToken();
      if (link === null || link === stored) {
        // リンクなし・保存済みと同じ: 保存済みをそのまま使う (前の保留があれば消す)。
        setToken(stored);
        setPendingToken(null);
        return;
      }
      if (!signedOutRef.current) {
        // サインイン中・判定がまだ決まらない: 保存せず保留のまま持つ。
        setToken(stored);
        setPendingToken(link);
        return;
      }
      if (!stored || !isOrderTokenLike(stored)) {
        // 保存済みなし。形の合わない保存値は無効と同じに扱う (server は形の合わないトークンを必ず断る)。
        adopt(link);
        return;
      }
      // 保存済みと違う: 上書きせず、保存済みのまま確認を待つ。
      setToken(stored);
      setPendingToken(link);
    },
    [adopt],
  );

  useEffect(() => {
    stripTokenFromUrl();
    if (!env.enableOrderToken) return;
    // 形の合わないトークンは保存も保留もしない (リンクなしと同じ)。
    reconcile(initialToken !== undefined && isOrderTokenLike(initialToken) ? initialToken : null);
  }, [initialToken, reconcile]);

  // 保留の間に状況が変わったら決め直す: 未サインインが確定した・使っているトークンが変わった
  // (失効で破棄した / 別のタブの保存値を読み直した)。
  useEffect(() => {
    if (pendingToken !== null) reconcile(pendingToken);
  }, [pendingToken, signedOutConfirmed, token, reconcile]);

  /** 「切り替える」: URL のトークンを保存して、そのお店の受注を読む。 */
  const switchToPending = useCallback(() => {
    if (pendingToken !== null) adopt(pendingToken);
  }, [pendingToken, adopt]);

  /** 「いまのお店のまま使う」: 保存済みのトークンのまま。URL のトークンは捨てる。 */
  const keepCurrent = useCallback(() => setPendingToken(null), []);

  /**
   * いま使っているトークン (token) での読み取りが無効 (401 invalid_token) だったとき。
   * 保存値が、その 401 を受けたトークンと同じときだけ動く。違えば、別のタブが保存を変えた後に届いた
   * 古い 401 なので、新しい保存値を壊さずに読み直す。同じなら、未サインインが確定していて保留があれば
   * 確認なしでそれに切り替え、そうでなければ保存を破棄して token モードを抜ける (保留は持ったまま)。
   */
  const discardInvalidToken = useCallback(() => {
    if (getStoredOrderToken() !== token) {
      reconcile(pendingToken);
      return;
    }
    if (pendingToken !== null && signedOutRef.current) {
      adopt(pendingToken);
      return;
    }
    clearStoredOrderToken();
    setToken(null);
  }, [token, pendingToken, reconcile, adopt]);

  return { token, pendingToken, switchToPending, keepCurrent, discardInvalidToken };
}
