'use client';

// 店員用リンク (?t=<token>) の取り込みを担う client hook。厨房 / ホールのボードと呼出モニターで共用する。
// - ?t= を一度開けば localStorage に保持し、以降は SIWE 無し (資金鍵不要) で受注を読める。
// - **保存済みのトークンがあり、URL のトークンと違うとき**は上書きせず、確認待ち (pendingToken) にする。
//   未サインインのお店の端末で第三者の店員用リンクを開かせるだけで、端末の表示がその人のお店の注文に
//   切り替わるのを防ぐ (切り替えるかどうかは画面のカードで人が決める)。
// - 確認待ちの間、端末は保存済みのトークンのまま。保存済みのトークンがもう無効 (読み取りが 401) と
//   分かったら、呼出側が discardInvalidToken() を呼び、確認なしで URL のトークンに切り替える
//   (店員用リンクを再発行したお店が新しいリンクを開く、正しい使い方を止めないため)。
// - **サインイン済みでも、保存済みと違う URL のトークンを確認なしに保存しない。** この hook はサインインの
//   状態を見ない: 保存するのは「切り替える」を押したとき・保存済みが無効と確かめられたとき・保存済みが
//   無い / 同じときだけ。サインイン中は SIWE が優先で token モードに入らないので、呼出側はカードを出さず、
//   URL のトークンは保留のまま (サインイン中に保存すると、サインアウトした後に確認を通らずその人の
//   お店の注文が出る抜け道になる)。同じ画面でサインアウトしたら token モードに入り、そこで確認のカードか、
//   保存済みが無効なら切り替え、の通常の道を通る。画面を離れたら保留は消え、保存済みのトークンは残る。

import { useCallback, useEffect, useState } from 'react';
import { env } from '@/lib/env';
import {
  clearStoredOrderToken,
  getStoredOrderToken,
  setStoredOrderToken,
} from '@/lib/orderTokenClient';

/** feed / calls の読み取りが「トークンが無効 (401 invalid_token)」で失敗したか。 */
export function isInvalidOrderTokenError(error: unknown): boolean {
  return error instanceof Error && error.message === 'invalid_token';
}

// 取り込んだら URL から ?t= を除去 (履歴/スクショ/肩越しでのトークン露出を減らす)。トークンは
// state / localStorage に持っているので再読込・再訪でも機能は続く。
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

export function useOrderStaffToken(initialToken: string | undefined) {
  const [token, setToken] = useState<string | null>(null);
  // URL のトークン (保存済みと違うので、切り替えの確認を待っている)。確認待ちでなければ null。
  const [pendingToken, setPendingToken] = useState<string | null>(null);

  useEffect(() => {
    if (!env.enableOrderToken) return;
    if (!initialToken) {
      setToken(getStoredOrderToken());
      return;
    }
    const stored = getStoredOrderToken();
    if (stored && stored !== initialToken) {
      // 保存済みと違う: 上書きせず、保存済みのまま確認を待つ。
      setToken(stored);
      setPendingToken(initialToken);
    } else {
      setStoredOrderToken(initialToken);
      setToken(initialToken);
    }
    // 確認待ち (サインイン中の保留を含む) でも URL からは外す。保留は state に持つので同じ画面の間は
    // 失わず、選ぶ前に再読込・画面を離れたら保存済みのお店のまま = 切り替えない側に倒れる。
    stripTokenFromUrl();
  }, [initialToken]);

  const adopt = useCallback((next: string) => {
    setStoredOrderToken(next);
    setToken(next);
    setPendingToken(null);
  }, []);

  /** 「切り替える」: URL のトークンを保存して、そのお店の受注を読む。 */
  const switchToPending = useCallback(() => {
    if (pendingToken !== null) adopt(pendingToken);
  }, [pendingToken, adopt]);

  /** 「いまのお店のまま使う」: 保存済みのトークンのまま。URL のトークンは捨てる。 */
  const keepCurrent = useCallback(() => setPendingToken(null), []);

  /**
   * いま使っているトークンが無効 (rotate/revoke 済み) と分かったとき。確認待ちの URL のトークンがあれば
   * 確認なしでそれに切り替え、無ければ保存を破棄して token モードを抜ける (サインイン要求へ)。
   */
  const discardInvalidToken = useCallback(() => {
    if (pendingToken !== null) {
      adopt(pendingToken);
      return;
    }
    clearStoredOrderToken();
    setToken(null);
  }, [pendingToken, adopt]);

  return { token, pendingToken, switchToPending, keepCurrent, discardInvalidToken };
}
