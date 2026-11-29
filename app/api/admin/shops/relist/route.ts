import { NextResponse } from 'next/server';
import { rejectCrossOriginWrite } from '@/lib/net/crossOriginWrite';
import { requireSession } from '@/app/api/auth/siwe/_session';
import { storePrivateJson } from '@/app/api/store/_shared';
import { isAdminSession } from '@/lib/adminAuth';
import { relistAgentShops } from '@/lib/handleStore';
import { readJsonBodyCapped } from '@/lib/httpBodyCap';
import { logger } from '@/lib/logger';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';
import { ADMIN_SHOPS_BODY_MAX_BYTES, parseRelistInput } from '@/lib/shops/adminShopsInput';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

// 運営が外した掲載を戻す (外部の監査 M-05)。持ち主が同じで掲載を選んでいるお店は、その場で枠に戻す。
// 満杯なら戻さず印をそのままにする。読んだ後に店主が保存し直していたら何も変えない (changed・読み直してやり直す)。
// 公開の flag を見ない (takedown と同じ)。
export async function POST(req: Request): Promise<NextResponse> {
  // 別のサイトのフォームや兄弟の origin に、運営の cookie で掲載を戻させない。
  const origin = req.headers.get('origin');
  if (origin !== null && origin !== new URL(req.url).origin) {
    return storePrivateJson({ ok: false, error: 'cross_site_request' }, 403);
  }
  const rejected = rejectCrossOriginWrite(req, { json: true });
  if (rejected) {
    rejected.headers.set('Cache-Control', 'private, no-store');
    rejected.headers.set('Vary', 'Cookie');
    return rejected;
  }
  if (!(await checkIpRateLimit('admin-shops-relist', hashIpBucket(clientIp(req)), 30, 60))) {
    return storePrivateJson({ ok: false, error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }
  const session = await requireSession();
  if (!session.ok) {
    session.response.headers.set('Cache-Control', 'private, no-store');
    session.response.headers.set('Vary', 'Cookie');
    return session.response;
  }
  if (!isAdminSession(session)) {
    return storePrivateJson({ ok: false, error: 'forbidden' }, 403);
  }

  const body = await readJsonBodyCapped(req, ADMIN_SHOPS_BODY_MAX_BYTES);
  if (!body.ok) {
    if (body.reason === 'too_large') return storePrivateJson({ ok: false, error: 'too_large' }, 413);
    return storePrivateJson({ ok: false, error: 'invalid_json' }, 400);
  }
  const input = parseRelistInput(body.value);
  if (!input.ok) return storePrivateJson({ ok: false, error: input.error }, 400);

  const result = await relistAgentShops({ handles: input.handles });
  if (!result.ok) return storePrivateJson({ ok: false, error: 'storage_unavailable' }, 503);

  const count = (kind: string) => result.results.filter((r) => r.result === kind).length;
  logger.warn('admin.shops.relist', {
    wallet: session.address,
    count: input.handles.length,
    relisted: count('relisted'),
    unmarked: count('unmarked'),
    indexFull: count('index_full'),
    changed: count('changed'),
    notMarked: count('not_marked'),
    handles: input.handles.join(','),
    at: Date.now(),
  });
  return storePrivateJson({ ok: true, results: result.results });
}
