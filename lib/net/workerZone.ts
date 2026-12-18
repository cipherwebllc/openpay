import 'server-only';
// Cloudflare の別のゾーンの Worker から来た要求の、呼び出し元の Worker のゾーン (CF-Worker ヘッダ)。
//
// 別のゾーンの Worker の要求は、CF-Connecting-IP が Cloudflare の決めた 1 つの IP (下の定数) になる (Cloudflare の文書
// 「CF-Connecting-IP in Worker subrequests」)。そのため IP ごとの回数の制限 (アプリの /64 の枠と Cloudflare の rule) を、
// open-pay.jp を呼ぶ全部の Worker が分け合っている (Appfav Tools の依頼・2026-12-18 の裁定の 3)。ゾーンごとに数える前に、
// 本番で次の 2 つを確かめるため、今はログに残すだけ (回数の制限は変えない):
//   - Appfav Tools の Worker の要求に、CF-Worker: appfav.net が Vercel まで届くか。
//   - Worker の側で CF-Worker を書いても、Cloudflare が本当のゾーンで置き換えるか (Appfav Tools の Worker で試す)。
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

/**
 * 別のゾーンの Worker から来た要求の CF-Worker をログに残す (logger.record = 本番の log level でも落とさない)。
 * それ以外の要求では何もしない。ログの量は、この IP に掛かる Cloudflare の回数の制限 (全部の Worker で 10 秒に 50 回) で上が決まる。
 */
export function logCrossZoneWorker(req: Request, route: string): void {
  const seen = observeCrossZoneWorker(req);
  if (seen === null) return;
  logger.record('net.cross_zone_worker', { route, cfWorker: seen.cfWorker });
}
