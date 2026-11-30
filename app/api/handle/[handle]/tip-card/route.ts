// GET /api/handle/{handle}/tip-card?to=0x… — チップのリンクを作る画面 (/create のチップ) が、入れた @handle のプロフの
// アバターをそのリンクに出せるかを確かめる (public・サインイン不要)。NEXT_PUBLIC_ENABLE_HANDLES OFF で 404 (inert)。
//
// - 照合はチップのページと同じ matchTipHandleCard (lib/tipHandleCard.ts) だけ。読みは handle ごとの共有キャッシュ
//   (1 時間・保存/解放で捨てる) を通るので、同じ handle は何回呼んでも KV を読まない。
// - 一致したときだけ名前とアバターを返す。違うときに記録の受取先は返さない。どれも /@handle のページで既に公開の情報。
// - KV の IP 制限は置かない: 判定 (INCR + EXPIRE NX の 2 コマンド) が、守る読み (0〜1 コマンド) より高い
//   (`GET /api/discovery/{id}` と同じ理由・DEPLOY_CHECKLIST §14.9c)。形式の違う handle・address は KV に触る前に 400。
//   回数の制限は open-pay.jp の入口の Cloudflare の `api-per-ip` (`/api/` は対象)。
// - Cache-Control: no-store (保存の直後に確かめ直したとき、CDN の古い答えを返さない。origin は KV 0 なので要らない)。
import { NextResponse } from 'next/server';
import { isAddress } from 'viem';
import { env } from '@/lib/env';
import { decodeHandleSegment, validateHandle } from '@/lib/handle';
import { matchTipHandleCard } from '@/lib/tipHandleCard';
import type { TipHandleCardResponse } from '@/lib/tipHandle';

export const runtime = 'nodejs';
export const maxDuration = 10;

function json(body: TipHandleCardResponse, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ handle: string }> },
) {
  if (!env.enableHandles) return json({ ok: false, error: 'not_found' }, 404);
  const { handle: raw } = await params;
  // decodeHandleSegment: 壊れた %xx は投げずにそのまま (形式の検査で 400 になる)。
  const validated = validateHandle(decodeHandleSegment(raw), { allowReserved: true });
  if (!validated.ok) return json({ ok: false, error: 'invalid_handle' }, 400);
  const to = new URL(req.url).searchParams.get('to') ?? '';
  if (!isAddress(to, { strict: false })) return json({ ok: false, error: 'invalid_to' }, 400);

  const result = await matchTipHandleCard(validated.handle, to);
  if (result === 'unavailable') return json({ ok: false, error: 'unavailable' }, 503);
  if (result.status === 'match') {
    return json({
      ok: true,
      status: 'match',
      ...(result.name ? { name: result.name } : {}),
      ...(result.avatar ? { avatar: result.avatar } : {}),
    });
  }
  return json({ ok: true, status: result.status });
}
