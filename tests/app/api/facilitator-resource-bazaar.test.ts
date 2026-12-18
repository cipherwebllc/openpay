// 掲載の Bazaar メタの窓口 (GET / PUT / DELETE /api/facilitator/resources/:id/bazaar) の配線。
// 検査の中身は tests/lib/x402/bazaarMeta.test.ts。ここは flag・owner の確かめ・KV の失敗・応答の形を見る。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';

const h = vi.hoisted(() => ({
  enabled: true,
  session: { ok: true, address: '' } as { ok: boolean; address: string; response?: Response },
  resourceGet: { ok: true, value: null } as { ok: boolean; value?: string | null },
  ipAllowed: true,
  walletAllowed: true,
  body: { ok: true, value: {} } as { ok: boolean; value?: unknown; reason?: string },
  read: vi.fn(),
  save: vi.fn(),
  del: vi.fn(),
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (t, p) => (p === 'enableX402Facilitator' ? h.enabled : (t as Record<string | symbol, unknown>)[p]),
    }),
  };
});
vi.mock('@/lib/net/crossOriginWrite', () => ({ rejectCrossOriginWrite: () => null }));
vi.mock('@/lib/relay/relayGuards', () => ({ checkIpRateLimit: async () => h.ipAllowed }));
vi.mock('@/lib/net/ipHash', () => ({ clientIp: () => '1.1.1.1', hashIpBucket: () => 'bucket' }));
vi.mock('@/lib/siweSession', () => ({ requireSession: async () => h.session }));
vi.mock('@/lib/x402/resourceRequestGuards', () => ({
  checkResourceWalletRateLimit: async () => h.walletAllowed,
  RESOURCE_RATE_LIMIT_WINDOW_SEC: 60,
}));
vi.mock('@/lib/httpBodyCap', () => ({ readJsonBodyCapped: async () => h.body }));
vi.mock('@/lib/kv', () => ({ kvGet: async () => h.resourceGet }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), record: vi.fn() } }));
vi.mock('@/lib/x402/bazaarMeta', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/bazaarMeta')>()),
  readBazaarMeta: h.read,
  saveBazaarMeta: h.save,
  deleteBazaarMeta: h.del,
}));

import { DELETE, GET, PUT } from '@/app/api/facilitator/resources/[id]/bazaar/route';

const ctx = { params: Promise.resolve({ id: 'res-1' }) };
const url = 'https://open-pay.jp/api/facilitator/resources/res-1/bazaar';
const put = () => new Request(url, { method: 'PUT', body: '{}' });
const del = () => new Request(url, { method: 'DELETE' });

function resource(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 'res-1',
    merchant: OWNER,
    url: 'https://seller.example/api',
    active: true,
    usdc: { payTo: OWNER, priceUsd: '0.01' },
    ...over,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.enabled = true;
  h.session = { ok: true, address: OWNER };
  h.resourceGet = { ok: true, value: resource() };
  h.ipAllowed = true;
  h.walletAllowed = true;
  h.body = { ok: true, value: { description: 'Bazaar text', tags: ['web'] } };
  h.read.mockResolvedValue({ ok: true, meta: null });
  h.save.mockResolvedValue(true);
  h.del.mockResolvedValue(true);
});

describe('flag と owner', () => {
  it('flag OFF → 3 つとも 404 (KV を読まない)', async () => {
    h.enabled = false;
    expect((await GET(new Request(url), ctx)).status).toBe(404);
    expect((await PUT(put(), ctx)).status).toBe(404);
    expect((await DELETE(del(), ctx)).status).toBe(404);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.del).not.toHaveBeenCalled();
  });

  it('サインインしていない → requireSession の応答をそのまま返す', async () => {
    h.session = { ok: false, address: '', response: new Response(null, { status: 401 }) };
    expect((await PUT(put(), ctx)).status).toBe(401);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('他人の掲載 → 403 (読まない・書かない・消さない)', async () => {
    h.session = { ok: true, address: OTHER };
    expect((await GET(new Request(url), ctx)).status).toBe(403);
    expect((await PUT(put(), ctx)).status).toBe(403);
    expect((await DELETE(del(), ctx)).status).toBe(403);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.del).not.toHaveBeenCalled();
  });

  it('owner の判定は大文字小文字を区別しない', async () => {
    h.session = { ok: true, address: OWNER.toUpperCase().replace('0X', '0x') };
    expect((await PUT(put(), ctx)).status).toBe(200);
  });

  it.each([
    ['無い', null],
    ['無効化済み', resource({ active: false })],
  ])('掲載が%s → 404', async (_label, value) => {
    h.resourceGet = { ok: true, value };
    expect((await PUT(put(), ctx)).status).toBe(404);
    expect((await GET(new Request(url), ctx)).status).toBe(404);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('掲載を読めない (KV の失敗) → 503 (404 と取り違えない)', async () => {
    h.resourceGet = { ok: false };
    const res = await PUT(put(), ctx);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'storage_unavailable' });
  });
});

describe('PUT', () => {
  it('検査を通った値に updatedAt を付けて保存し、保存した値を返す', async () => {
    const res = await PUT(put(), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.bazaar).toMatchObject({ discoverable: true, description: 'Bazaar text', tags: ['web'] });
    expect(typeof body.bazaar.updatedAt).toBe('number');
    expect(h.save).toHaveBeenCalledWith('res-1', body.bazaar);
  });

  it('USDC 面の無い掲載 → 409 (中継で使われないメタを置かない)', async () => {
    h.resourceGet = { ok: true, value: resource({ usdc: undefined }) };
    const res = await PUT(put(), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'usdc_not_enabled' });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('検査で断った理由を 400 で返す', async () => {
    h.body = { ok: true, value: { tags: [] } };
    const res = await PUT(put(), ctx);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_tags' });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('本文が大きすぎる → 413・JSON でない → 400', async () => {
    h.body = { ok: false, reason: 'too_large' };
    expect((await PUT(put(), ctx)).status).toBe(413);
    h.body = { ok: false, reason: 'invalid_json' };
    expect((await PUT(put(), ctx)).status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('IP とウォレットの回数の制限 → 429', async () => {
    h.ipAllowed = false;
    expect((await PUT(put(), ctx)).status).toBe(429);
    h.ipAllowed = true;
    h.walletAllowed = false;
    expect((await PUT(put(), ctx)).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('保存できない → 503', async () => {
    h.save.mockResolvedValue(false);
    expect((await PUT(put(), ctx)).status).toBe(503);
  });
});

describe('GET と DELETE', () => {
  it('GET: 未登録は null・登録済みはその値・読めなければ 503', async () => {
    expect(await (await GET(new Request(url), ctx)).json()).toEqual({ bazaar: null });
    const meta = { discoverable: false, updatedAt: 1 };
    h.read.mockResolvedValue({ ok: true, meta });
    expect(await (await GET(new Request(url), ctx)).json()).toEqual({ bazaar: meta });
    h.read.mockResolvedValue({ ok: false });
    expect((await GET(new Request(url), ctx)).status).toBe(503);
  });

  it('DELETE: 消して { ok: true }・消せなければ 503・回数の制限は 429', async () => {
    const res = await DELETE(del(), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.del).toHaveBeenCalledWith('res-1');
    h.del.mockResolvedValue(false);
    expect((await DELETE(del(), ctx)).status).toBe(503);
    h.ipAllowed = false;
    expect((await DELETE(del(), ctx)).status).toBe(429);
  });
});
