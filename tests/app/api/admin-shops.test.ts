// 運営の AI 向けのお店の検索の掲載を外す・戻す API 3 本 (外部の監査 M-05): GET /api/admin/shops・POST delist・POST relist。
// SIWE のセッション・KV 側の store・一覧の作成は mock し、認可・回数制限・本文の検証・応答の形・ログの中身を実 route で見る。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  session: { address: '0x000000000000000000000000000000000000ad11', signer: 'eoa' as 'eoa' | 'contract' | undefined },
  signedIn: true,
  sessionReads: 0,
  rateLimitOk: true,
  delist: vi.fn(),
  relist: vi.fn(),
  snapshot: vi.fn(),
}));

vi.mock('@/lib/siweSession', () => ({
  requireSession: vi.fn(async () => {
    h.sessionReads += 1;
    if (!h.signedIn) {
      return { ok: false as const, response: NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 }) };
    }
    return { ok: true as const, address: h.session.address, ...(h.session.signer ? { signer: h.session.signer } : {}) };
  }),
}));
vi.mock('@/lib/relay/relayGuards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/relay/relayGuards')>()),
  checkIpRateLimit: vi.fn(async () => h.rateLimitOk),
}));
vi.mock('@/lib/handleStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/handleStore')>()),
  delistAgentShops: h.delist,
  relistAgentShops: h.relist,
}));
vi.mock('@/lib/shops/adminSnapshot', () => ({ readAdminShopsSnapshot: h.snapshot }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET } from '@/app/api/admin/shops/route';
import { POST as DELIST } from '@/app/api/admin/shops/delist/route';
import { POST as RELIST } from '@/app/api/admin/shops/relist/route';
import { logger } from '@/lib/logger';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';

const ADMIN = '0x000000000000000000000000000000000000ad11';
const OWNER = '0x00000000000000000000000000000000000000aa';
const ORIGIN = 'https://test.local';

const get = (headers: Record<string, string> = {}) => new Request(`${ORIGIN}/api/admin/shops`, { headers });
const post = (path: 'delist' | 'relist', body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}/api/admin/shops/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const SNAPSHOT = {
  max: 500,
  count: 1,
  listed: [{ handle: 'alice', name: 'アリスの店', itemCount: 2, minPrice: '9.5', maxPrice: '500', updatedAt: 1 }],
  delisted: [{ handle: 'bob', owner: OWNER, at: 2, by: ADMIN, reason: 'flood', note: null, currentlyListed: false }],
};

async function expectPrivate(res: Response) {
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(res.headers.get('vary')).toBe('Cookie');
}

beforeEach(() => {
  vi.clearAllMocks();
  h.session.address = ADMIN;
  h.session.signer = 'eoa';
  h.signedIn = true;
  h.sessionReads = 0;
  h.rateLimitOk = true;
  process.env.ADMIN_WALLETS = ADMIN;
  h.snapshot.mockResolvedValue(SNAPSHOT);
  h.delist.mockResolvedValue({ ok: true, results: [{ handle: 'alice', result: 'delisted' }] });
  h.relist.mockResolvedValue({ ok: true, results: [{ handle: 'alice', result: 'relisted' }] });
});
afterEach(() => {
  delete process.env.ADMIN_WALLETS;
});

// 3 本に共通の認可・回数制限。
const ROUTES = [
  ['GET /api/admin/shops', () => GET(get()), 'admin-shops-read'],
  ['POST /api/admin/shops/delist', () => DELIST(post('delist', { handles: ['alice'], reason: 'flood' })), 'admin-shops-delist'],
  ['POST /api/admin/shops/relist', () => RELIST(post('relist', { handles: ['alice'] })), 'admin-shops-relist'],
] as const;

describe('画面のウォレットとサインイン中の本人の照合', () => {
  const stranger = { 'x-openpay-wallet': OWNER };
  it.each([
    ['delist', () => DELIST(post('delist', { handles: ['alice'], reason: 'flood' }, stranger))],
    ['relist', () => RELIST(post('relist', { handles: ['alice'] }, stranger))],
    ['一覧', () => GET(get(stranger))],
  ])('%s: 違えば 401 session_mismatch (private, no-store) で store を呼ばない', async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: 'session_mismatch' });
    await expectPrivate(res);
    expect(h.delist).not.toHaveBeenCalled();
    expect(h.relist).not.toHaveBeenCalled();
    expect(h.snapshot).not.toHaveBeenCalled();
  });
});

describe.each(ROUTES)('%s: 認可と回数制限', (_name, call, scope) => {
  it('未サインイン → 401 (private, no-store・Vary: Cookie が 401 にも付く)・store を呼ばない', async () => {
    h.signedIn = false;
    const res = await call();
    expect(res.status).toBe(401);
    await expectPrivate(res);
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.delist).not.toHaveBeenCalled();
    expect(h.relist).not.toHaveBeenCalled();
  });

  it('運営でない → 403 forbidden (private, no-store)・store を呼ばない', async () => {
    h.session.address = '0x0000000000000000000000000000000000009999';
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: 'forbidden' });
    await expectPrivate(res);
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.delist).not.toHaveBeenCalled();
    expect(h.relist).not.toHaveBeenCalled();
  });

  it.each([
    ['スマートウォレットの署名 (contract)', 'contract' as const],
    ['署名の種類の無い古いセッション', undefined],
  ])('許可リストのアドレスでも %s は 403', async (_label, signer) => {
    h.session.signer = signer;
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: 'forbidden' });
    expect(h.delist).not.toHaveBeenCalled();
    expect(h.relist).not.toHaveBeenCalled();
  });

  it('ADMIN_WALLETS が空・未設定 → 全員 403 (fail-closed)', async () => {
    process.env.ADMIN_WALLETS = '';
    expect((await call()).status).toBe(403);
    delete process.env.ADMIN_WALLETS;
    expect((await call()).status).toBe(403);
    expect(h.delist).not.toHaveBeenCalled();
  });

  it('回数制限 → 429 + Retry-After: 60 (セッションを読む前・private, no-store)', async () => {
    h.rateLimitOk = false;
    const res = await call();
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.json()).toEqual({ ok: false, error: 'rate_limited' });
    await expectPrivate(res);
    expect(h.sessionReads).toBe(0);
    expect(vi.mocked(checkIpRateLimit).mock.calls[0][0]).toBe(scope);
    expect(vi.mocked(checkIpRateLimit).mock.calls[0].slice(2)).toEqual([30, 60]);
  });
});

describe('GET /api/admin/shops', () => {
  it('運営には一覧と持ち主のアドレスを返す (private, no-store)', async () => {
    const res = await GET(get());
    expect(res.status).toBe(200);
    await expectPrivate(res);
    expect(await res.json()).toEqual({ ok: true, ...SNAPSHOT });
  });

  it('持ち主のアドレスは運営にだけ返る: 未サインイン・運営でない人の応答には現れない', async () => {
    h.signedIn = false;
    expect(JSON.stringify(await (await GET(get())).json())).not.toContain(OWNER);
    h.signedIn = true;
    h.session.address = '0x0000000000000000000000000000000000009999';
    expect(JSON.stringify(await (await GET(get())).json())).not.toContain(OWNER);
    expect(h.snapshot).not.toHaveBeenCalled();
  });

  it('KV を読めない (snapshot が null) → 503 storage_unavailable (空の一覧にしない)', async () => {
    h.snapshot.mockResolvedValue(null);
    const res = await GET(get());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'storage_unavailable' });
    await expectPrivate(res);
  });

  it('運営でない人の到達は info で記録し、warn (Sentry) にしない', async () => {
    h.session.address = '0x0000000000000000000000000000000000009999';
    await GET(get());
    expect(logger.info).toHaveBeenCalledWith('admin.shops.forbidden', { wallet: h.session.address, signer: 'eoa' });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe.each([
  ['delist', DELIST, (body: unknown, headers?: Record<string, string>) => post('delist', body, headers)],
  ['relist', RELIST, (body: unknown, headers?: Record<string, string>) => post('relist', body, headers)],
] as const)('POST /api/admin/shops/%s: 要求の検査', (kind, handler, make) => {
  const valid = kind === 'delist' ? { handles: ['alice'], reason: 'flood' } : { handles: ['alice'] };
  const store = () => (kind === 'delist' ? h.delist : h.relist);

  it('別の origin (cross-site・Origin が違う) → 403 cross_site_request で、セッションも store も読まない', async () => {
    for (const headers of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }] as Record<string, string>[]) {
      const res = await handler(make(valid, headers));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'cross_site_request' });
      await expectPrivate(res);
    }
    expect(h.sessionReads).toBe(0);
    expect(store()).not.toHaveBeenCalled();
  });

  it('JSON でない content-type → 415 で store を呼ばない', async () => {
    const res = await handler(make(JSON.stringify(valid), { 'content-type': 'text/plain' }));
    expect(res.status).toBe(415);
    expect(store()).not.toHaveBeenCalled();
  });

  it('本文の誤りは 400 (EVAL を呼ばない): JSON でない・handles が 0 件 / 26 件 / 形が違う', async () => {
    const cases: [unknown, string][] = [
      ['{not json', 'invalid_json'],
      [[], 'invalid_body'],
      [{ ...valid, handles: [] }, 'invalid_handles'],
      [{ ...valid, handles: Array.from({ length: 26 }, (_, i) => `shop_${i}`) }, 'invalid_handles'],
      [{ ...valid, handles: ['Alice'] }, 'invalid_handles'],
    ];
    for (const [body, error] of cases) {
      const res = await handler(make(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error });
      await expectPrivate(res);
    }
    expect(store()).not.toHaveBeenCalled();
  });

  it('本文が 16 KiB を超える → 413 too_large (store を呼ばない)', async () => {
    const res = await handler(make({ ...valid, note: 'x'.repeat(17 * 1024) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: 'too_large' });
    await expectPrivate(res);
    expect(store()).not.toHaveBeenCalled();
  });

  it('handles は重複を除いて store に渡る', async () => {
    await handler(make({ ...valid, handles: ['bob', 'alice', 'bob', 'alice'] }));
    expect(store().mock.calls[0][0]).toMatchObject({ handles: ['bob', 'alice'] });
  });

  it('store が失敗 (kv_unavailable / kv_error) → 503 storage_unavailable (成功に見せない・private, no-store)', async () => {
    for (const reason of ['kv_unavailable', 'kv_error']) {
      store().mockResolvedValueOnce({ ok: false, reason });
      const res = await handler(make(valid));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: 'storage_unavailable' });
      await expectPrivate(res);
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/shops/delist', () => {
  it('成功: 結果をそのまま返し (private, no-store)、reason・note・by を store に渡す', async () => {
    const before = Date.now();
    const res = await DELIST(post('delist', { handles: ['alice', 'bob'], reason: 'content', note: '  転載の疑い ' }));
    expect(res.status).toBe(200);
    await expectPrivate(res);
    expect(await res.json()).toEqual({ ok: true, results: [{ handle: 'alice', result: 'delisted' }] });
    const arg = h.delist.mock.calls[0][0];
    expect(arg).toMatchObject({ handles: ['alice', 'bob'], by: ADMIN, reason: 'content', note: '転載の疑い' });
    expect(arg.at).toBeGreaterThanOrEqual(before);
    expect(arg.at).toBeLessThanOrEqual(Date.now());
  });

  it('note が無ければ store に note を渡さない', async () => {
    await DELIST(post('delist', { handles: ['alice'], reason: 'flood', note: '   ' }));
    expect(h.delist.mock.calls[0][0]).not.toHaveProperty('note');
  });

  it('reason が無い・知らない・note が 121 字 → 400', async () => {
    const bad: [unknown, string][] = [
      [{ handles: ['alice'] }, 'invalid_reason'],
      [{ handles: ['alice'], reason: 'spam' }, 'invalid_reason'],
      [{ handles: ['alice'], reason: 'flood', note: 'あ'.repeat(121) }, 'invalid_note'],
      [{ handles: ['alice'], reason: 'flood', note: 'a\nb' }, 'invalid_note'],
    ];
    for (const [body, error] of bad) {
      const res = await DELIST(post('delist', body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error });
    }
    expect(h.delist).not.toHaveBeenCalled();
  });

  it('logger.warn の中身: 件数と結果の内訳・handle・運営のアドレス。持ち主のアドレスは入らない', async () => {
    h.delist.mockResolvedValue({
      ok: true,
      results: [
        { handle: 'sh_a1', result: 'delisted' },
        { handle: 'sh_a2', result: 'marked' },
        { handle: 'sh_a3', result: 'slot_freed' },
        { handle: 'sh_a4', result: 'not_found' },
        { handle: 'sh_a5', result: 'delisted' },
      ],
    });
    await DELIST(post('delist', { handles: ['sh_a1', 'sh_a2', 'sh_a3', 'sh_a4', 'sh_a5'], reason: 'other', note: 'メモ' }));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [event, payload] = vi.mocked(logger.warn).mock.calls[0] as [string, Record<string, unknown>];
    expect(event).toBe('admin.shops.delist');
    expect(payload).toMatchObject({
      wallet: ADMIN,
      reason: 'other',
      hasNote: true,
      count: 5,
      delisted: 2,
      marked: 1,
      slotFreed: 1,
      notFound: 1,
      handles: 'sh_a1,sh_a2,sh_a3,sh_a4,sh_a5',
    });
    expect(typeof payload.at).toBe('number');
    // メモの中身は欄ごとログに入らない (note は無く、有無だけ hasNote)。
    expect(payload).not.toHaveProperty('note');
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('メモ');
    // 持ち主 (店主) のアドレスは route が受け取らず、ログにも入らない。入るアドレスは運営のものだけ。
    const addresses = JSON.stringify(payload).match(/0x[0-9a-fA-F]{4,}/g) ?? [];
    expect(addresses).toEqual([ADMIN]);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(OWNER);
  });

  it('メモに店主のアドレス (0x の 40 桁) を貼られても、logger.warn の引数のどこにも無い・メモは store (KV の記録) には渡る・メモ無しは hasNote: false', async () => {
    h.delist.mockResolvedValue({ ok: true, results: [{ handle: 'alice', result: 'delisted' }] });
    const pasted = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
    await DELIST(post('delist', { handles: ['alice'], reason: 'content', note: `持ち主 ${pasted} の転載` }));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
    expect(logged.toLowerCase()).not.toContain(pasted.toLowerCase().slice(2));
    expect(logged).not.toContain('転載');
    expect((vi.mocked(logger.warn).mock.calls[0][1] as Record<string, unknown>).hasNote).toBe(true);
    expect(h.delist.mock.calls[0][0]).toMatchObject({ note: `持ち主 ${pasted} の転載` });

    vi.mocked(logger.warn).mockClear();
    await DELIST(post('delist', { handles: ['alice'], reason: 'flood' }));
    expect((vi.mocked(logger.warn).mock.calls[0][1] as Record<string, unknown>).hasNote).toBe(false);
  });

  it('失敗・本文の誤りでは warn を出さない', async () => {
    await DELIST(post('delist', { handles: [], reason: 'flood' }));
    h.delist.mockResolvedValueOnce({ ok: false, reason: 'kv_error' });
    await DELIST(post('delist', { handles: ['alice'], reason: 'flood' }));
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/shops/relist', () => {
  it('成功: 結果をそのまま返し (private, no-store)、handles だけを store に渡す', async () => {
    h.relist.mockResolvedValue({
      ok: true,
      results: [
        { handle: 'sh_a', result: 'relisted' },
        { handle: 'sh_b', result: 'index_full' },
        { handle: 'sh_c', result: 'unmarked' },
        { handle: 'sh_d', result: 'not_marked' },
      ],
    });
    const res = await RELIST(post('relist', { handles: ['sh_a', 'sh_b', 'sh_c', 'sh_d'], reason: 'ignored' }));
    expect(res.status).toBe(200);
    await expectPrivate(res);
    expect(await res.json()).toEqual({
      ok: true,
      results: [
        { handle: 'sh_a', result: 'relisted' },
        { handle: 'sh_b', result: 'index_full' },
        { handle: 'sh_c', result: 'unmarked' },
        { handle: 'sh_d', result: 'not_marked' },
      ],
    });
    expect(h.relist).toHaveBeenCalledWith({ handles: ['sh_a', 'sh_b', 'sh_c', 'sh_d'] });
  });

  it('logger.warn の中身: 結果の内訳と handle・運営のアドレス。持ち主のアドレスは入らない', async () => {
    h.relist.mockResolvedValue({
      ok: true,
      results: [
        { handle: 'sh_a', result: 'relisted' },
        { handle: 'sh_b', result: 'index_full' },
        { handle: 'sh_c', result: 'unmarked' },
        { handle: 'sh_d', result: 'not_marked' },
        { handle: 'sh_e', result: 'relisted' },
      ],
    });
    await RELIST(post('relist', { handles: ['sh_a', 'sh_b', 'sh_c', 'sh_d', 'sh_e'] }));
    const [event, payload] = vi.mocked(logger.warn).mock.calls[0] as [string, Record<string, unknown>];
    expect(event).toBe('admin.shops.relist');
    expect(payload).toMatchObject({
      wallet: ADMIN,
      count: 5,
      relisted: 2,
      unmarked: 1,
      indexFull: 1,
      notMarked: 1,
      handles: 'sh_a,sh_b,sh_c,sh_d,sh_e',
    });
    expect(payload).not.toHaveProperty('changed');
    expect(JSON.stringify(payload).match(/0x[0-9a-fA-F]{4,}/g)).toEqual([ADMIN]);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(OWNER);
  });
});
