import { NextResponse } from 'next/server';
import { storePrivateJson } from '@/app/api/store/_shared';
import { isAdminSession } from '@/lib/adminAuth';
import { logger } from '@/lib/logger';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { requireScreenSession } from '@/lib/net/screenWallet';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';
import { readAdminShopsSnapshot } from '@/lib/shops/adminSnapshot';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

// 運営の画面 (/admin/shops) の一覧: AI 向けのお店の検索の掲載の枠と、運営が外した掲載 (外部の監査 M-05)。
// 公開の flag (Shops API) を見ない: 検索を止めている間も、運営は枠を見て片づけられる (takedown と同じ)。
// 持ち主のアドレスを返すので、運営だけ・private, no-store。
export async function GET(req: Request): Promise<NextResponse> {
  // セッションと KV の読み取りの増幅を抑える (既存の limiter は自分の障害を隔離する)。
  if (!(await checkIpRateLimit('admin-shops-read', hashIpBucket(clientIp(req)), 30, 60))) {
    return storePrivateJson({ ok: false, error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }
  const session = await requireScreenSession(req);
  if (!session.ok) {
    session.response.headers.set('Cache-Control', 'private, no-store');
    session.response.headers.set('Vary', 'Cookie');
    return session.response;
  }
  if (!isAdminSession(session)) {
    // 運営でない人の到達は異常ではない (Sentry に送らない)。
    logger.info('admin.shops.forbidden', { wallet: session.address, signer: session.signer ?? null });
    return storePrivateJson({ ok: false, error: 'forbidden' }, 403);
  }
  const snapshot = await readAdminShopsSnapshot();
  if (!snapshot) return storePrivateJson({ ok: false, error: 'storage_unavailable' }, 503);
  return storePrivateJson({ ok: true, ...snapshot });
}
