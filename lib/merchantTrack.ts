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
/**
 * 入金をどう知ったか: 会計の印で入金を確認した (bill)・受取先の残高が期待額ほど増えたのを検知した (balance。別の入金でも
 * 起きうるので「確認」ではなく「検知」)。お店がガス代を肩代わりして送る会計の入金は数えない (端末の状態は作成画面全体の
 * もので、会計を始めた画面・通貨と結びつけて数えられないため。お店負担の QR を出したことは qr_shown の rail で数える)。
 */
export type MerchantPaidSignal = 'bill' | 'balance';

type MerchantEvents = {
  create_tab: { tab: CreateTab };
  qr_shown: { surface: MerchantSurface; pay: MerchantPay; rail: MerchantRail };
  qr_first: { surface: MerchantSurface };
  paid_seen: { surface: MerchantSurface; signal: MerchantPaidSignal; pay: MerchantPay };
  paid_first: { surface: MerchantSurface };
};

// イベントごとに送ってよい名前。呼び出し側が余分な項目 (自由入力など) を持つ object を渡しても、ここに無い名前は送らない
// (型は余分な名前を持つ変数を通してしまう)。
const ALLOWED_KEYS: { [K in keyof MerchantEvents]: readonly (keyof MerchantEvents[K])[] } = {
  create_tab: ['tab'],
  qr_shown: ['surface', 'pay', 'rail'],
  qr_first: ['surface'],
  paid_seen: ['surface', 'signal', 'pay'],
  paid_first: ['surface'],
};

export function trackMerchant<K extends keyof MerchantEvents>(name: K, data: MerchantEvents[K]): void {
  try {
    // 掟 13: 計測の失敗を QR の表示・タブの切り替えへ波及させない隔離。
    const sent: Record<string, string> = {};
    for (const key of ALLOWED_KEYS[name]) sent[key as string] = String(data[key]);
    track(name, sent);
  } catch {
    // 付帯処理の失敗で本来の操作を止めない。
  }
}

export function merchantPay(token: TokenSymbol, chain: ChainSlug): MerchantPay {
  return `${token}_${chain}`;
}

// このブラウザで初めて QR を出した・初めて入金を知ったかの印。ブラウザの中だけに置き、印そのものは送らない (送るのは
// qr_first・paid_first というイベントの名前と、QR を出した画面 (surface) だけ)。lib/storage.ts の safeGet/safeSet は失敗をエラー監視へ送るので使わない
// (プライベートブラウズ等で QR を出すたびに警告が出る)。
const FIRST_KEY = 'openpay:analytics-first:v1';

/**
 * このブラウザで初めてなら印を残して true。印を読めない・書けないときは false (毎回「初めて」と数えないため)。
 * 限界: 同じブラウザの 2 つのタブがほぼ同時に読み書きすると、両方が初めてと数える・片方の印が消えることがある
 * (統計の目安なので鍵は掛けない)。別のブラウザ・サイトのデータを消した後は、また初めてになる。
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
