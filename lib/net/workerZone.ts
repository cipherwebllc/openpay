import 'server-only';
// Cloudflare の別のゾーンの Worker から来た要求の、呼び出し元の Worker のゾーン (CF-Worker ヘッダ)。
//
// 別のゾーンの Worker の要求は、CF-Connecting-IP が Cloudflare の決めた 1 つの IP (下の定数) になる (Cloudflare の文書
// 「CF-Connecting-IP in Worker subrequests」)。そのため IP ごとの回数の制限 (アプリの /64 の枠と Cloudflare の rule) を、
// open-pay.jp を呼ぶ全部の Worker が分け合う (Appfav Tools の依頼・2026-12-18 の裁定の 3。Cloudflare の rule は、出品者の
// Worker の中継への要求だけ外してある = docs/DEPLOY_CHECKLIST.md §14.9c)。中継の verify / settle だけは、
// ゾーンごとに数える (crossZoneWorkerZone・lib/x402/dualRailRelay.ts の rateLimit・#1299)。requirements はログに残すだけ。
// 2026-12-18 に本番で確かめたこと: CF-Worker は Vercel まで届く。Worker が自分で書いた値は、Cloudflare が本当のゾーンで
// 置き換える。
import { logger } from '@/lib/logger';
import { clientIp } from './ipHash';

/** Cloudflare が別のゾーンの Worker の要求に付ける接続元の IP (clientIp と同じ正規の書き方)。 */
export const CF_CROSS_ZONE_WORKER_IP = '2a06:98c0:3600::103';
const RAW_LOG_MAX = 200;

export type WorkerZoneObservation = {
  /** CF-Worker の値 (前後の空白を落とし、長さを切る)。無ければ null。 */
  cfWorker: string | null;
};

/** 別のゾーンの Worker から来た要求なら、その CF-Worker を返す。そうでなければ null。 */
export function observeCrossZoneWorker(req: Request): WorkerZoneObservation | null {
  if (clientIp(req) !== CF_CROSS_ZONE_WORKER_IP) return null;
  const raw = req.headers.get('cf-worker');
  return { cfWorker: raw === null ? null : raw.trim().slice(0, RAW_LOG_MAX) };
}

// ゾーン名の形 (小文字の英数字・点・ハイフン)。KV のキーに使うので、これに合わない値は数え先にしない。
const ZONE_RE = /^[a-z0-9.-]{1,253}$/;

/**
 * 回数の制限の数え先にする、呼び出し元の Worker のゾーン。別のゾーンの Worker の要求でなければ null。
 * CF-Worker は Cloudflare が付け、Worker が自分で書いた値は本当のゾーンで置き換える (2026-12-18 に本番で確認:
 * workers.dev の Worker が CF-Worker: spoof-test.example を付けて送り、届いたのは dwebxr.workers.dev)。
 * clientIp が Cloudflare を通った要求だけでこの IP を返すので、Cloudflare を通らない名乗りも数え先にならない。
 * ヘッダが無い・ゾーン名の形でないときも null = 今までどおり IP の枠で数える
 * (Cloudflare の仕様が変わって値の形が変わっても、全部の Worker が分け合う今の枠に戻るだけ)。
 */
export function crossZoneWorkerZone(req: Request): string | null {
  const seen = observeCrossZoneWorker(req);
  if (seen === null || seen.cfWorker === null) return null;
  const zone = seen.cfWorker.toLowerCase();
  return ZONE_RE.test(zone) ? zone : null;
}

/**
 * 別のゾーンの Worker から来た要求の CF-Worker をログに残す (logger.record = 本番の log level でも落とさない)。
 * それ以外の要求では何もしない。ログの量の上は、この IP に掛かる Cloudflare の回数の制限 (全部の Worker で 10 秒に 50 回) で決まる
 * (その制限から外した出品者の Worker の分は入らない = docs/DEPLOY_CHECKLIST.md §14.9c)。
 */
export function logCrossZoneWorker(req: Request, route: string): void {
  const seen = observeCrossZoneWorker(req);
  if (seen === null) return;
  logger.record('net.cross_zone_worker', { route, cfWorker: seen.cfWorker });
}
