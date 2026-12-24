import { NextResponse } from 'next/server';
import { rejectCrossOriginWrite } from '@/lib/net/crossOriginWrite';
import { storePrivateJson } from '@/app/api/store/_shared';
import { isAdminSession } from '@/lib/adminAuth';
import { relistAgentShops } from '@/lib/handleStore';
import { readJsonBodyCapped } from '@/lib/httpBodyCap';
import { logger } from '@/lib/logger';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { requireScreenSession } from '@/lib/net/screenWallet';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';
import { ADMIN_SHOPS_BODY_MAX_BYTES, parseRelistInput } from '@/lib/shops/adminShopsInput';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

// 運営が外した掲載を戻す (外部の監査 M-05)。外したときから record が変わっていないお店は、外したときの summary の写しで
// その場で枠に戻す (外す前と同じ状態)。変わっていたら印だけ外し、お店は店主が次に保存したときに検索に戻る。満杯なら戻さず
// 印をそのままにする。公開の flag を見ない (takedown と同じ)。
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
  const session = await requireScreenSession(req);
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
    notMarked: count('not_marked'),
    handles: input.handles.join(','),
    at: Date.now(),
  });
  return storePrivateJson({ ok: true, results: result.results });
}
