// @handle 個別 API。NEXT_PUBLIC_ENABLE_HANDLES OFF で 404 (inert)。
//
// GET    /api/handle/{handle}  → 予約可否 (public・dashboard の即時チェック用)
// DELETE /api/handle/{handle}  → 解放 (SIWE・所有者のみ)

import { NextResponse } from 'next/server';
import { rejectCrossOriginWrite } from '@/lib/net/crossOriginWrite';
import { env } from '@/lib/env';
import { isKvConfigured } from '@/lib/kv';
import { requireSession } from '../../auth/siwe/_session';
import { validateHandle } from '@/lib/handle';
import { resolveHandle, releaseHandle } from '@/lib/handleStore';
import { checkClientIpPrefixRateLimit } from '@/lib/net/clientRateLimit';
import { checkClientIpBucketRateLimit } from '@/lib/net/clientRateLimit';
import { invalidateTipHandleCard } from '@/lib/tipHandleCard';

export const runtime = 'nodejs';
export const maxDuration = 10;

function notFound() {
  return NextResponse.json({ ok: false, error: 'not_found' }, { status: 404 });
}

function rateLimited(): NextResponse {
  return NextResponse.json({ ok: false, error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '60' } });
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ handle: string }> },
) {
  if (!env.enableHandles) return notFound();
  // Invalid/reserved handles must not spend the shared KV budget, even on the limiter.
  const { handle: raw } = await params;
  const validated = validateHandle(raw);
  if (!validated.ok) {
    return NextResponse.json({ ok: true, available: false, reason: validated.reason });
  }
  // IP 固定窓 (公開・無認証の予約可否 read)。@handle 空間の総当り列挙と、それによる KV read
  // 圧力が予約/公開の本体機能へ波及するのを入口で止める。dashboard の入力中チェック
  // (1 handle あたり数回) の遥か上の上限。
  if (!(await checkClientIpPrefixRateLimit(req, (ipPrefix) => `handleavail:${ipPrefix}`, 60, 60))) {
    return NextResponse.json(
      { ok: false, error: 'rate_limited' },
      { status: 429 },
    );
  }
  if (!isKvConfigured()) {
    return NextResponse.json({ ok: true, available: false, reason: 'unavailable' });
  }
  const resolved = await resolveHandle(validated.handle);
  if (!resolved.ok) {
    // KV エラーは「空き」と誤答せず unavailable を返す (outage 中の誤予約防止)。
    return NextResponse.json({ ok: true, available: false, reason: 'unavailable' });
  }
  return NextResponse.json({
    ok: true,
    available: resolved.record === null,
    reason: resolved.record ? 'taken' : undefined,
  });
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ handle: string }> },
) {
  if (!env.enableHandles) return notFound();
  const csrf = rejectCrossOriginWrite(req, { json: false });
  if (csrf) return csrf;
  // SIWE は誰でも無料で取れるので、書き込みごとの KV/外部 fetch をサーバに使わせる連打を IP で止める
  // (兄弟の SIWE 書き込み route と同じ形・第 7 回レビュー C9)。
  if (!(await checkClientIpBucketRateLimit(req, 'handle-write', 30, 60))) return rateLimited();
  const session = await requireSession();
  if (!session.ok) return session.response;
  const { handle: raw } = await params;
  const validated = validateHandle(raw, { allowReserved: true });
  if (!validated.ok) {
    return NextResponse.json({ ok: false, error: 'invalid_format' }, { status: 400 });
  }
  const status = await releaseHandle({
    handle: validated.handle,
    owner: session.address,
  });
  switch (status) {
    case 'released':
      // チップのリンクの handle= の写し (lib/tipHandleCard.ts) を捨てる (手放した handle のアバターを次の表示から出さない)。
      invalidateTipHandleCard(validated.handle);
      return NextResponse.json({ ok: true });
    case 'not_found':
      return NextResponse.json({ ok: false, error: 'not_found' }, { status: 404 });
    case 'forbidden':
      return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 });
    case 'kv_unavailable':
      return NextResponse.json({ ok: false, error: 'unavailable' }, { status: 503 });
    case 'kv_error':
    default:
      return NextResponse.json({ ok: false, error: 'kv_error' }, { status: 502 });
  }
}
