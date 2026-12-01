'use client';

// 店舗側の利用状況の計測 (Vercel Web Analytics のカスタムイベント・lib/agentTrack.ts と同じ書き方)。
// 知りたいのは「作成画面を開いた人のうち、何人が QR を出し、何人が初めての入金まで進んだか」。
// 送るのは決まった値の組み合わせ (タブ・画面・トークンとチェーン・決済の方式・入金の確かめ方) だけで、
// アドレス・金額・取引ハッシュ・店名は型の上で入らない。送るページの URL は lib/analyticsUrl.ts がクエリと # 以降を落とす。
// 公表はプライバシーポリシー 3-3 の Vercel の行 (機能の利用状況)。プロパティは 3 つまで (保存を確かめた数)。

import { track } from '@vercel/analytics';
import type { ChainSlug } from '@/lib/chains';
import type { CreateTab } from '@/lib/createTab';
import type { TokenSymbol } from '@/lib/tokens';

/** QR を出す画面: 作成画面の「決済QR」タブ (QrGenerator) か「レジ」タブ (RegisterMode)。 */
export type MerchantSurface = 'qr' | 'register';
/** 受け取るトークンとチェーン (例: jpyc_polygon)。 */
export type MerchantPay = `${TokenSymbol}_${ChainSlug}`;
/** QR の決済の方式: ガスレス・通常決済・お店がガス代を肩代わりして送る。 */
export type MerchantRail = 'gasless' | 'standard' | 'store';
/** 入金をどう確かめたか: 会計の印 (bill)・受取先の残高の変化 (balance)・お店の端末の送信の完了 (store)。 */
export type MerchantPaidSignal = 'bill' | 'balance' | 'store';

type MerchantEvents = {
  create_tab: { tab: CreateTab };
  qr_shown: { surface: MerchantSurface; pay: MerchantPay; rail: MerchantRail };
  qr_first: { surface: MerchantSurface };
  paid_seen: { surface: MerchantSurface; signal: MerchantPaidSignal; pay: MerchantPay };
  paid_first: { surface: MerchantSurface };
};

export function trackMerchant<K extends keyof MerchantEvents>(name: K, data: MerchantEvents[K]): void {
  try {
    // 掟 13: 計測の失敗を QR の表示・タブの切り替えへ波及させない隔離。
    track(name, data);
  } catch {
    // 付帯処理の失敗で本来の操作を止めない。
  }
}

export function merchantPay(token: TokenSymbol, chain: ChainSlug): MerchantPay {
  return `${token}_${chain}`;
}

// この端末で初めて QR を出した・初めて入金を確かめたかの印。端末の中だけに置き、送らない (送るのは
// qr_first・paid_first というイベントの名前だけ)。lib/storage.ts の safeGet/safeSet は失敗をエラー監視へ送るので使わない
// (プライベートブラウズ等で QR を出すたびに警告が出る)。
const FIRST_KEY = 'openpay:analytics-first:v1';

/**
 * この端末で初めてなら印を残して true。印を読めない・書けないときは false (毎回「初めて」と数えないため)。
 */
export function markFirst(kind: 'qr' | 'paid'): boolean {
  try {
    const raw = window.localStorage.getItem(FIRST_KEY);
    let seen: Record<string, unknown> = {};
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) seen = parsed as Record<string, unknown>;
      } catch {
        // 壊れた印は作り直す (下で書き直す)。
      }
    }
    if (seen[kind] === true) return false;
    window.localStorage.setItem(FIRST_KEY, JSON.stringify({ ...seen, [kind]: true }));
    return true;
  } catch {
    // localStorage を使えない (プライベートブラウズ・容量・設定)。初めてと数えない。
    return false;
  }
}
