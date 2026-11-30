// POST /api/handle: store が listing: 'delisted' (運営が AI 向けの検索の掲載を外した印・外部の監査 M-05) を返したとき、
// 保存は成功のまま (200 / 201)、応答に listing: 'delisted' がそのまま載ること。mock の書き方は handle-route.test.ts と同じ。
import { describe, it, expect, vi, beforeEach } from 'vitest';

const OWNER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';

const h = vi.hoisted(() => ({ rateLimitAllowed: true }));

vi.mock('@/lib/relay/relayGuards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/relay/relayGuards')>()),
  checkReadRateLimit: vi.fn(async () => h.rateLimitAllowed),
}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, enableHandles: true } };
});
vi.mock('@/lib/kv', () => ({ isKvConfigured: () => true }));
vi.mock('@/lib/siweSession', () => ({
  requireSession: async () => ({ ok: true, address: OWNER }),
}));

const store = vi.hoisted(() => ({
  reserveOrUpdateHandle: vi.fn(),
  listHandlesForOwner: vi.fn(),
  listHandleRecordsForOwner: vi.fn(),
  resolveHandle: vi.fn(),
  releaseHandle: vi.fn(),
}));
vi.mock('@/lib/handleStore', () => store);

import { POST } from '@/app/api/handle/route';

const CFG = { to: OWNER, methods: [{ token: 'jpyc', chain: 'polygon' }] };
const STORE = {
  chain: 'polygon',
  mode: 'storefront',
  feePayer: 'merchant',
  menu: [{ id: 'a', name: 'A', price: '500' }],
  agentListing: true,
};
const record = (updatedAt: number) => ({ owner: OWNER, config: CFG, createdAt: 1, updatedAt });
const postReq = (body: unknown) =>
  new Request('http://localhost/api/handle', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.rateLimitAllowed = true;
});

describe('POST /api/handle: listing: delisted', () => {
  it('更新 (updated) → 200 で updatedAt と listing: delisted を返す', async () => {
    store.reserveOrUpdateHandle.mockResolvedValue({ status: 'updated', record: record(201), listing: 'delisted' });
    const res = await POST(postReq({ handle: 'alice', config: CFG, storefront: STORE, expectedUpdatedAt: 200 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      handle: 'alice',
      status: 'updated',
      updatedAt: 201,
      listing: 'delisted',
    });
  });

  it('新規 (created) → 201 で listing: delisted を返す', async () => {
    store.reserveOrUpdateHandle.mockResolvedValue({ status: 'created', record: record(1), listing: 'delisted' });
    const res = await POST(postReq({ handle: 'alice', config: CFG, storefront: STORE }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      ok: true,
      handle: 'alice',
      status: 'created',
      updatedAt: 1,
      listing: 'delisted',
    });
  });

  it('対照: listing が無ければ応答にも listing の欄は無い', async () => {
    store.reserveOrUpdateHandle.mockResolvedValue({ status: 'updated', record: record(201) });
    const res = await POST(postReq({ handle: 'alice', config: CFG, storefront: STORE, expectedUpdatedAt: 200 }));
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('listing');
  });
});
