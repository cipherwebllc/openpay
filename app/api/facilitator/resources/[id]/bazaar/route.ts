// x402 facilitator: 中継で USDC を売る掲載の、CDP Bazaar 向けの掲載メタ (lib/x402/bazaarMeta.ts)。
//   GET    → owner が今の登録を読む → { bazaar } (未登録は null)。
//   PUT    → owner が全部を置き換える (説明・tags・出力の例と schema・discoverable) → { bazaar }。
//   DELETE → owner が登録を消す (402 と中継は今までどおりの宣言に戻る) → { ok:true }。
// 登録は、requirements が配る 402 (paymentRequiredHeader) と、中継が CDP に送る wire に載る。CDP は次に成功した精算の後に
// 出品者の 402 を読んで掲載を替える (lib/x402/bazaarMeta.ts)。
// **owner 認可が要**: SIWE セッション === resource.merchant のときだけ。掲載の URL・価格・受取先は変えない (PATCH の役目)。
// flag OFF は 404。
import { NextResponse } from 'next/server';
import { requireSession } from '@/app/api/auth/siwe/_session';
import { env } from '@/lib/env';
import { readJsonBodyCapped } from '@/lib/httpBodyCap';
import { kvGet } from '@/lib/kv';
import { logger } from '@/lib/logger';
import { rejectCrossOriginWrite } from '@/lib/net/crossOriginWrite';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';
import {
  BAZAAR_BODY_MAX_BYTES,
  deleteBazaarMeta,
  parseBazaarMetaInput,
  readBazaarMeta,
  saveBazaarMeta,
} from '@/lib/x402/bazaarMeta';
import { resourceKey, type X402Resource } from '@/lib/x402/registry';
import {
  checkResourceWalletRateLimit,
  RESOURCE_RATE_LIMIT_WINDOW_SEC,
} from '@/lib/x402/resourceRequestGuards';

export const runtime = 'nodejs';
export const maxDuration = 15;

type Params = { params: Promise<{ id: string }> };

function json(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { status });
}

function rateLimited(retryAfterSec: number): NextResponse {
  return NextResponse.json(
    { error: 'rate_limited' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSec) } },
  );
}

// 掲載の作成・編集と同じ IP の枠 (書き込みの連打で KV を使わせない)。
async function writeAllowed(req: Request): Promise<boolean> {
  return checkIpRateLimit('x402-resource-write', hashIpBucket(clientIp(req)), 30, 60);
}

type OwnedResource =
  | { ok: true; resource: X402Resource }
  | { ok: false; response: NextResponse };

// 掲載を読み、owner かを確かめる。getResource は KV の失敗も null にするので、ここは未存在 (404) と KV の失敗 (503) を
// 分けて読む。merchant は掲載の作成後に変わらないので、読んでから書くまでの間に owner が替わることはない。
async function ownedResource(id: string, address: string): Promise<OwnedResource> {
  const got = await kvGet(resourceKey(id));
  if (!got.ok) return { ok: false, response: json(503, { error: 'storage_unavailable' }) };
  let resource: X402Resource | null = null;
  try {
    resource = got.value === null ? null : (JSON.parse(got.value) as X402Resource);
  } catch {
    resource = null;
  }
  if (!resource || resource.active !== true) return { ok: false, response: json(404, { error: 'not_found' }) };
  if (resource.merchant.toLowerCase() !== address.toLowerCase()) {
    return { ok: false, response: json(403, { error: 'forbidden' }) };
  }
  return { ok: true, resource };
}

export async function GET(_req: Request, { params }: Params): Promise<NextResponse> {
  if (!env.enableX402Facilitator) return json(404, { error: 'not_found' });
  const session = await requireSession();
  if (!session.ok) return session.response;
  const { id } = await params;
  const owned = await ownedResource(id, session.address);
  if (!owned.ok) return owned.response;
  const read = await readBazaarMeta(id);
  if (!read.ok) return json(503, { error: 'storage_unavailable' });
  return json(200, { bazaar: read.meta });
}

export async function PUT(req: Request, { params }: Params): Promise<NextResponse> {
  if (!env.enableX402Facilitator) return json(404, { error: 'not_found' });
  const csrf = rejectCrossOriginWrite(req, { json: true });
  if (csrf) return csrf;
  if (!(await writeAllowed(req))) return rateLimited(60);
  const session = await requireSession();
  if (!session.ok) return session.response;
  const { id } = await params;
  const owned = await ownedResource(id, session.address);
  if (!owned.ok) return owned.response;
  // 中継 (USDC 面) で使うメタなので、USDC 面の無い掲載には置かない (置いても使われず、出品者が載ったと誤解する)。
  if (!owned.resource.usdc) return json(409, { error: 'usdc_not_enabled' });
  if (!(await checkResourceWalletRateLimit(session.address))) {
    return rateLimited(RESOURCE_RATE_LIMIT_WINDOW_SEC);
  }

  const body = await readJsonBodyCapped(req, BAZAAR_BODY_MAX_BYTES);
  if (!body.ok) {
    if (body.reason === 'too_large') return json(413, { error: 'payload_too_large' });
    return json(400, { error: 'invalid_json' });
  }
  const parsed = parseBazaarMetaInput(body.value);
  if (!parsed.ok) return json(400, { error: parsed.reason });

  const meta = { ...parsed.input, updatedAt: Date.now() };
  if (!(await saveBazaarMeta(id, meta))) {
    logger.warn('x402.facilitator.bazaar_meta_save_failed', { id, merchant: session.address });
    return json(503, { error: 'storage_unavailable' });
  }
  // logger.record: 出品者が CDP に送る内容を変えた記録を本番に残す (保存 1 回に 1 行・枠は出品者ごとの書き込みの制限)。
  logger.record('x402.facilitator.bazaar_meta_saved', {
    id,
    merchant: session.address,
    discoverable: meta.discoverable,
    hasDescription: meta.description !== undefined,
    tags: meta.tags?.length ?? 0,
    hasOutput: meta.output !== undefined,
  });
  return json(200, { bazaar: meta });
}

export async function DELETE(req: Request, { params }: Params): Promise<NextResponse> {
  if (!env.enableX402Facilitator) return json(404, { error: 'not_found' });
  const csrf = rejectCrossOriginWrite(req, { json: false });
  if (csrf) return csrf;
  if (!(await writeAllowed(req))) return rateLimited(60);
  const session = await requireSession();
  if (!session.ok) return session.response;
  const { id } = await params;
  const owned = await ownedResource(id, session.address);
  if (!owned.ok) return owned.response;
  if (!(await deleteBazaarMeta(id))) {
    logger.warn('x402.facilitator.bazaar_meta_delete_failed', { id, merchant: session.address });
    return json(503, { error: 'storage_unavailable' });
  }
  logger.info('x402.facilitator.bazaar_meta_deleted', { id, merchant: session.address });
  return json(200, { ok: true });
}
