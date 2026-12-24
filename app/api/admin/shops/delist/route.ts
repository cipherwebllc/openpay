import { NextResponse } from 'next/server';
import { rejectCrossOriginWrite } from '@/lib/net/crossOriginWrite';
import { storePrivateJson } from '@/app/api/store/_shared';
import { isAdminSession } from '@/lib/adminAuth';
import { delistAgentShops } from '@/lib/handleStore';
import { readJsonBodyCapped } from '@/lib/httpBodyCap';
import { logger } from '@/lib/logger';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { requireScreenSession } from '@/lib/net/screenWallet';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';
import { ADMIN_SHOPS_BODY_MAX_BYTES, parseDelistInput } from '@/lib/shops/adminShopsInput';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

// 運営が AI 向けのお店の検索の掲載を外す (外部の監査 M-05)。外したお店には印が付き、店主が保存し直しても枠に戻らない。
// お店のページと注文は止めない。公開の flag を見ない (takedown と同じ: 検索を止めている間も片づけられる)。
export async function POST(req: Request): Promise<NextResponse> {
  // 別のサイトのフォームや兄弟の origin に、運営の cookie で掲載を外させない。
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
  // セッションと KV の増幅を抑える。500 件 = 25 件ずつ 20 回でこの枠に収まる。
  if (!(await checkIpRateLimit('admin-shops-delist', hashIpBucket(clientIp(req)), 30, 60))) {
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
  const input = parseDelistInput(body.value);
  if (!input.ok) return storePrivateJson({ ok: false, error: input.error }, 400);

  const at = Date.now();
  const result = await delistAgentShops({
    handles: input.handles,
    by: session.address,
    reason: input.reason,
    ...(input.note ? { note: input.note } : {}),
    at,
  });
  // 外れたか分からない (EVAL の失敗・応答の形の違い)。運営は一覧を読み直し、まだ掲載中に残っているものを選び直す
  // (同じ内容の送り直しは、その間に handle が別の人に渡っていれば別の人のお店を外しうる)。
  if (!result.ok) return storePrivateJson({ ok: false, error: 'storage_unavailable' }, 503);

  const count = (kind: string) => result.results.filter((r) => r.result === kind).length;
  // 稀な運営の操作: warn は既定の水準を越えて残り、Sentry の audit の event になる。持ち主のアドレスは入れない。
  // メモ (自由記入) も入れない: 運営が店主のアドレスなどを貼ると、ログと Sentry に残るため。メモは KV の記録だけに残す。
  logger.warn('admin.shops.delist', {
    wallet: session.address,
    reason: input.reason,
    hasNote: input.note !== undefined,
    count: input.handles.length,
    delisted: count('delisted'),
    marked: count('marked'),
    slotFreed: count('slot_freed'),
    notFound: count('not_found'),
    handles: input.handles.join(','),
    at,
  });
  return storePrivateJson({ ok: true, results: result.results });
}
