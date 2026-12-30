// CSV 24時間パス (都度 100 JPYC の前払い) の利用権ストア (server 専用・KV)。ゲート対象は会計CSV
// ダウンロードのみ (履歴の閲覧/決済受取/QR/レジ/チップは無料)。店主が 100 JPYC を FEE_RECEIVER へ
// 送金 → txHash を /api/csv-pass/subscribe に自己申告 → on-chain 検証 (from=SIWE wallet 束縛) →
// **支払い tx の block timestamp + 24時間** をパス期限として決定論的に付与する。設計: plans/csv-pass.md。
//
// D5: NEXT_PUBLIC_ENABLE_CSV_PASS は既定 OFF のまま維持する (inert)。
// CSV は店主自身の localStorage 履歴からブラウザ内で生成される。利用権は UI の
// ダウンロード操作を制御するだけで、データや CSV の security boundary (保護境界) ではない。
// クライアント側で回避可能な任意協力の仕組みであり、server に保護対象の CSV はない。
// 点灯前にはこの制約を前提に公開文言・法務と課金方針の明示承認が必要。docs/ENV.md の env 表を参照。
//
// bypass: アルファ全開放 (ALPHA_ENTITLEMENT_BYPASS・既定 ON) 中は常に active=true = 課金しない。
// 技術上の点灯条件 (点灯承認ではない) = NEXT_PUBLIC_ENABLE_CSV_PASS=1 + ALPHA_ENTITLEMENT_BYPASS=0 + FEE_RECEIVER 設定済。
// 値 = expiresAt(ms) の素の数値文字列・KV TTL = ceil((expiresAt-now)/1000) で自然失効 (timedGrant 共有)。

import type { Address } from 'viem';
import { kvGet } from './kv';
import { entitlementBypass } from './alphaBypass';
import { grantTimedMax, parseExpiresAt } from './timedGrant';
import { logger } from './logger';

export {
  CSV_PASS_PRICE_JPYC,
  csvPassPriceWei,
  CSV_PASS_GRANT_HOURS,
  CSV_PASS_GRANT_MS,
} from './csvPassConstants';

export type CsvPassStatus = {
  active: boolean;
  expiresAt: number | null;
  bypass: boolean;
};

function csvPassKey(wallet: string): string {
  return `csvpass:exp:${wallet.toLowerCase()}`;
}

/**
 * 支払い tx 起点の DETERMINISTIC + ATOMIC なパス付与。targetExpiresAtMs は呼出側 (subscribe route) が
 * 「支払い tx の block timestamp + 24時間」で算出する (now() を使わない)。共有プリミティブ
 * grantTimedMax が current と target の max を原子的に SET する (再購入は新しい支払い時刻起点の
 * target で max 合成・合算しない・crash-retry でも同 target なので二重付与しない)。
 */
export async function grantCsvPass(
  wallet: string,
  targetExpiresAtMs: number,
  nowMs: number = Date.now(),
): Promise<{ ok: boolean; expiresAt: number }> {
  return grantTimedMax(csvPassKey(wallet), targetExpiresAtMs, nowMs);
}

/**
 * KV から CSV パス状態 (csvpass:exp) を読む。bypass 中は KV を読まず常に active=true (expiresAt=null)。
 *
 * KV 読み**失敗** (障害・ok:false) は「未付与 (ok:true で value 無し)」と峻別し、
 * **fail-open (active=true)** に倒す (a1 延滞ゲートと同方針・Codex P1)。
 * fail-closed にすると障害中に paywall + 購入 CTA が出て、既保持者に不要な 100 JPYC を
 * 払わせうる (grant は max 非合算なのでほぼ無駄になる)。失われるのは障害中の CSV 無料開放のみで、
 * 誤課金より遥かに安い。真の未付与 (読み成功・key 無し/期限切れ) は従来どおり締まる。
 */
export async function getCsvPassStatus(
  wallet: Address | string,
  nowMs: number = Date.now(),
): Promise<CsvPassStatus> {
  if (entitlementBypass()) {
    return { active: true, expiresAt: null, bypass: true };
  }
  const res = await kvGet(csvPassKey(wallet));
  if (!res.ok) {
    // 有効なパスが眠っている可能性を否定できない (誤って買わせない)。
    logger.warn('csvpass.status.kv-degraded', { reason: res.reason });
    return { active: true, expiresAt: null, bypass: false };
  }

  const expiresAt = parseExpiresAt(res.value);
  return {
    active: expiresAt !== null && expiresAt > nowMs,
    expiresAt,
    bypass: false,
  };
}
