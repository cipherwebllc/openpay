'use client';

import { useEffect, useRef } from 'react';
import {
  markFirst,
  trackMerchant,
  type MerchantPaidSignal,
  type MerchantPay,
  type MerchantRail,
  type MerchantSurface,
} from '@/lib/merchantTrack';

// 決済QR (QrGenerator) とレジ (RegisterMode) の QR の画面の計測 (lib/merchantTrack.ts)。
// - qr_shown / qr_first: QR の画面が出た瞬間に 1 回 (出ている間に設定が変わっても数え直さない)。
// - paid_seen / paid_first: 出ている QR で入金を確かめたら、その表示につき 1 回 (bill・balance)。
//   お店の端末の送信での入金の確認 (store) は、QR を閉じた後に届くこともあるので表示とは別に、会計ごとに 1 回。
// 計測は表示と決済の処理を変えない (読むだけ・送る関数は投げない)。

type Options = {
  surface: MerchantSurface;
  /** QR の画面が出ている (モーダルが開いていて、出せる QR がある)。 */
  visible: boolean;
  pay: MerchantPay;
  rail: MerchantRail;
  /** 出ている QR の入金の確かめ (会計の印・受取先の残高)。まだなら null。 */
  paidSignal: Extract<MerchantPaidSignal, 'bill' | 'balance'> | null;
  /** お店の端末の送信で入金を確認した会計の id (お店がガス代を肩代わりして送る)。まだなら null。端末の中で重ならないように使うだけで、送らない。 */
  storeSaleId: string | null;
};

// お店の端末の状態は作成画面が持つので、タブを切り替えて QR の画面を描き直しても「完了」のまま残る。
// 数えた会計はページを開いている間ここに覚え、描き直しで二度数えない。
const countedStoreSales = new Set<string>();

export function useMerchantQrTracking({ surface, visible, pay, rail, paidSignal, storeSaleId }: Options): void {
  // 開いた瞬間の値で送る (effect の依存に入れずに最新を読む)。下の effect より先に宣言する = 同じ commit で先に走る。
  const latest = useRef({ surface, pay, rail });
  useEffect(() => {
    latest.current = { surface, pay, rail };
  });
  const shownRef = useRef(false);
  const paidRef = useRef(false);

  useEffect(() => {
    if (!visible) {
      shownRef.current = false;
      paidRef.current = false;
      return;
    }
    // StrictMode の effect の二度目の実行・再描画では送らない (ref は残る)。
    if (shownRef.current) return;
    shownRef.current = true;
    const { surface: s, pay: p, rail: r } = latest.current;
    trackMerchant('qr_shown', { surface: s, pay: p, rail: r });
    if (markFirst('qr')) trackMerchant('qr_first', { surface: s });
  }, [visible]);

  useEffect(() => {
    if (!visible || paidSignal === null || paidRef.current) return;
    paidRef.current = true;
    const { surface: s, pay: p } = latest.current;
    trackMerchant('paid_seen', { surface: s, signal: paidSignal, pay: p });
    if (markFirst('paid')) trackMerchant('paid_first', { surface: s });
  }, [visible, paidSignal]);

  useEffect(() => {
    if (storeSaleId === null || countedStoreSales.has(storeSaleId)) return;
    countedStoreSales.add(storeSaleId);
    const { surface: s, pay: p } = latest.current;
    trackMerchant('paid_seen', { surface: s, signal: 'store', pay: p });
    if (markFirst('paid')) trackMerchant('paid_first', { surface: s });
  }, [storeSaleId]);
}
