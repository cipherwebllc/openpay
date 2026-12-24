// x402 facilitator 登録 (resources) + discovery route テスト。
// kv を in-memory モック、requireSession (SIWE) をモック、env を stub + resetModules で flag ON。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { getAddress, type Hex } from 'viem';
import {
  merchantResourcesKey,
  resourceKey,
  MAX_RESOURCES_PER_MERCHANT,
  RESOURCES_INDEX,
} from '@/lib/x402/registry';
import { hiddenUrlLedgerKey } from '@/lib/x402/hiddenUrlLedger';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const STRANGER = getAddress('0x9999999999999999999999999999999999999999');
const FORWARDER = getAddress('0x752b7aad0089286eb7b553d84d05233d80c9fcb4');
const FEE_RECEIVER = getAddress('0x428483d2bd5E9f0e9f8E9f8e9F8E9F8E9f8e9F8e');
const JPYC_AMOY = getAddress('0x00000000000000000000000000000000000Ca11a');
const FIRST_PARTY_SELLER = getAddress('0x1234567890123456789012345678901234567890');

const store = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  lists: new Map<string, string[]>(),
  failGet: false,
  failGetTimes: 0, // 最初の n 回の kvGet だけ失敗させる (route の事前の読取だけが null になる場合)
  failLrange: false, // true で kvLrange を fail させ登録数カウントの KV エラー枝を検証
  failSet: false, // true で kvSet を fail させ createResource の保存失敗 (503) を検証
  failEval: false, // true で kvEval を fail させ update/deactivate の storage エラー (503) を検証
  evalResult: null as number | null,
}));
vi.mock('@/lib/kv', () => ({
  isKvConfigured: () => true,
  kvGet: async (k: string) => store.failGet || (store.failGetTimes > 0 && store.failGetTimes-- > 0)
    ? { ok: false as const, reason: 'kv_error' }
    : { ok: true as const, value: store.kv.get(k) ?? null },
  kvSet: async (k: string, v: string) => {
    if (store.failSet) return { ok: false as const, reason: 'kv_error' };
    store.kv.set(k, v);
    return { ok: true as const, value: 'OK' as const };
  },
  kvLpush: async (k: string, v: string) => {
    const a = store.lists.get(k) ?? [];
    a.unshift(v);
    store.lists.set(k, a);
    return { ok: true as const, value: a.length };
  },
  kvLrange: async (k: string, start: number, stop: number) => {
    if (store.failLrange) return { ok: false as const, reason: 'kv_error' };
    const a = store.lists.get(k) ?? [];
    const end = stop < 0 ? a.length : stop + 1;
    return { ok: true as const, value: a.slice(start, end) };
  },
  // CAS_CREATE / CAS_UPDATE / CAS_DEACTIVATE (registry) の Lua セマンティクスを in-memory で再現。
  kvEval: async (script: string, keys: string[], args: string[]) => {
    if (store.evalResult !== null) return { ok: true as const, value: store.evalResult };
    if (store.failEval) return { ok: false as const, reason: 'kv_error' };
    // CAS_CREATE: LLEN(merchant index) cap 判定 + SET(resource) + LPUSH(discovery/merchant index)。
    if (script.includes("redis.call('LLEN'")) {
      const cap = Number(args[2]);
      const merchantList = store.lists.get(keys[2]) ?? [];
      if (merchantList.length >= cap) return { ok: true as const, value: -2 };
      // N-5: hidden URL 台帳 (KEYS[4]) に印があれば hidden 済 JSON (ARGV[4]) で作る。
      const inherited = store.kv.has(keys[3]) || store.kv.has(keys[5]);
      store.kv.set(keys[0], inherited ? args[3] : args[0]);
      // 監査 R2-H-01 の b: 公開中で作る掲載は index (KEYS[2])・hidden で作る掲載 (ARGV[5]='1' = 公開待ち・台帳の継承) は
      // 公開待ちの LIST (KEYS[7])。本物の Lua は tests/lib/x402/registry-lua.test.ts。
      const listKey = inherited || args[4] === '1' ? keys[6] : keys[1];
      const idx = store.lists.get(listKey) ?? [];
      idx.unshift(args[1]);
      store.lists.set(listKey, idx);
      merchantList.unshift(args[1]);
      store.lists.set(keys[2], merchantList);
      return { ok: true as const, value: inherited ? 3 : 1 };
    }
    const raw = store.kv.get(keys[0]);
    if (raw === undefined) return { ok: true as const, value: -1 };
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(raw);
    } catch {
      return { ok: true as const, value: -2 };
    }
    if (typeof o !== 'object' || o === null || typeof o.merchant !== 'string') {
      return { ok: true as const, value: -2 };
    }
    if ((o.merchant as string).toLowerCase() !== args[0].toLowerCase()) {
      return { ok: true as const, value: 0 };
    }
    if (script.includes('o.url=ARGV[2]')) {
      if (o.active === false) return { ok: true as const, value: -3 }; // 削除済は編集不可
      // 公開中の掲載を hidden にした CAS だけ、discovery index (KEYS[6]) から公開待ちの LIST (KEYS[7]) へ移す (監査 R2-H-01 の b・
      // 本物の Lua は tests/app/api/facilitator-resource-url-change-lua.test.ts)。
      const wasVisible = o.hidden !== true;
      if (o.url !== args[1]) {
        delete o.verification;
        if (store.kv.has(keys[3]) || store.kv.has(keys[4])) {
          o.hidden = true;
          delete o.pendingFirstVerification;
        } else if (args[14] === '1' && o.hidden !== true) {
          // B3-3: 確かめていない URL への変更は、公開中の掲載だけ hidden + 印 (本物の Lua は
          // tests/app/api/facilitator-resource-url-change-lua.test.ts)。
          o.hidden = true;
          o.pendingFirstVerification = true;
        }
      }
      const toPending = wasVisible && o.hidden === true;
      if (toPending) o.everPublic = true;
      if (o.url !== args[1] && o.hidden !== true) o.confirmedUrl = args[1];
      o.url = args[1];
      o.description = args[2];
      o.priceJpyc = args[3];
      o.category = args[4];
      o.payTo = args[5];
      if (args[6]) o.docsUrl = args[6];
      else delete o.docsUrl;
      if (args[7]) o.license = args[7];
      else delete o.license;
      if (args[10]) o.title = args[10];
      else delete o.title;
      if (args[11]) o.trigger = args[11];
      else delete o.trigger;
      o.updatedAt = Number(args[8]);
      const enc = JSON.stringify(o);
      store.kv.set(keys[0], enc);
      if (toPending) {
        const waiting = store.lists.get(keys[6]) ?? [];
        if (!waiting.includes(args[13])) waiting.unshift(args[13]);
        store.lists.set(keys[6], waiting);
        store.lists.set(keys[5], (store.lists.get(keys[5]) ?? []).filter((x) => x !== args[13]));
      }
      return { ok: true as const, value: enc };
    }
    // N-5: hidden 済の削除だけ URL 台帳 (KEYS[3]) に印を残す (最初の再検証を待つ新規掲載は残さない)。
    if (
      script.includes("if o.active~=false and o.hidden==true and o.pendingFirstVerification~=true and o.confirmedUrl==o.url then redis.call('SET',KEYS[3]") &&
      o.active !== false && o.hidden === true && o.pendingFirstVerification !== true && o.confirmedUrl === o.url
    ) {
      store.kv.set(keys[2], args[2]);
    }
    if (o.active === false) return { ok: true as const, value: 2 };
    o.active = false;
    store.kv.set(keys[0], JSON.stringify(o));
    return { ok: true as const, value: 1 };
  },
}));

const { mockRequireSession } = vi.hoisted(() => ({
  mockRequireSession: vi.fn(),
}));
vi.mock('@/lib/siweSession', () => ({
  requireSession: mockRequireSession,
}));

const resourceRate = vi.hoisted(() => ({
  allowed: true,
  check: vi.fn(),
}));
const ipRate = vi.hoisted(() => {
  const state = { allowed: true };
  return {
    state,
    check: vi.fn(
      async (_scope: string, hashedIp: string | null) =>
        hashedIp === null || state.allowed,
    ),
  };
});
vi.mock('@/lib/relay/relayGuards', () => ({
  checkReadRateLimit: (...args: unknown[]) => {
    resourceRate.check(...args);
    return Promise.resolve(resourceRate.allowed);
  },
  checkIpRateLimit: ipRate.check,
}));

const mockLoggerWarn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
  },
}));

// モデレーション probe をモック (実 fetch を避ける)。既定 false = ゲート済扱いで通す。
// isPrivateHost は parseResourceInput が使うため false (テスト URL は public 扱い) を返す。
// 新規登録 (POST) も編集 (PATCH) も probeGateDetailed を使う (PATCH は URL が変わるときだけ accepts を照合する)。
type ProbeDetail = { result: 'openpay' | 'foreign' | 'unknown'; accepts: unknown[] };
const { mockFreelyAccessible, mockProbeGateDetailed } = vi.hoisted(() => ({
  mockFreelyAccessible: vi.fn(async () => false),
  mockProbeGateDetailed: vi.fn(
    async (): Promise<ProbeDetail> => ({ result: 'unknown', accepts: [] }),
  ),
}));
vi.mock('@/lib/x402/moderation', () => ({
  isFreelyAccessible: mockFreelyAccessible,
  probeGateDetailed: mockProbeGateDetailed,
  isPrivateHost: () => false,
}));

// 登録の受取先 (payTo) で SDK のゲートが返す 402 の JPYC accept (load() の testnet 設定のカタログと同じ値)。
function openpayAccept(merchant: string = OWNER, overrides: Record<string, unknown> = {}) {
  return {
    scheme: 'exact',
    network: 'eip155:80002',
    maxAmountRequired: '1002000000000000000000',
    resource: 'https://api.example.jp/paid/translate',
    payTo: FORWARDER,
    asset: JPYC_AMOY,
    extra: {
      name: 'JPY Coin', version: '1', decimals: 18, assetTransferMethod: 'eip3009',
      openpay: { mode: 'forwarder-split', forwarder: FORWARDER, merchant, feeReceiver: FEE_RECEIVER },
    },
    ...overrides,
  };
}
function openpayProbe(merchant: string = OWNER): ProbeDetail {
  return { result: 'openpay', accepts: [openpayAccept(merchant)] };
}

type ResourcesMod = {
  GET: (req: Request) => Promise<Response>;
  POST: (req: Request) => Promise<Response>;
};

type RouteCtx = { params: Promise<{ id: string }> };
type IdRouteMod = {
  PATCH: (req: Request, ctx: RouteCtx) => Promise<Response>;
  DELETE: (req: Request, ctx: RouteCtx) => Promise<Response>;
};

function ctx(id: string): RouteCtx {
  return { params: Promise.resolve({ id }) };
}

async function load(flag = '1'): Promise<{
  resources: ResourcesMod;
  idRoute: IdRouteMod;
  discovery: () => Promise<Response>;
}> {
  vi.stubEnv('NEXT_PUBLIC_ENABLE_X402_FACILITATOR', flag);
  vi.stubEnv('NEXT_PUBLIC_JPYC_FORWARDER_AMOY', FORWARDER);
  vi.stubEnv('NEXT_PUBLIC_FEE_RECEIVER_ADDRESS', FEE_RECEIVER);
  vi.stubEnv('NEXT_PUBLIC_ENABLE_USAGE_FEE', '');
  vi.stubEnv('NEXT_PUBLIC_JPYC_TESTNET_ADDRESS', JPYC_AMOY);
  vi.stubEnv('X402_FEE_BPS', '100');
  vi.stubEnv('X402_FEE_FLOOR_JPYC', '2');
  vi.stubEnv('X402_PAY_TO_ADDRESS', FIRST_PARTY_SELLER);
  vi.resetModules();
  const resources = (await import(
    '@/app/api/facilitator/resources/route'
  )) as ResourcesMod;
  const idRoute = (await import(
    '@/app/api/facilitator/resources/[id]/route'
  )) as IdRouteMod;
  const discovery = await import('@/app/api/discovery/route');
  return { resources, idRoute, discovery: discovery.GET as () => Promise<Response> };
}

function getReq(headers?: HeadersInit): Request {
  return new Request('http://x/resources', { headers });
}
function postReq(body: Record<string, unknown>, ip?: string): Request {
  return new Request('http://x/resources', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(ip ? { 'x-vercel-forwarded-for': ip } : {}),
    },
    body: JSON.stringify(body),
  });
}

function patchReq(body: Record<string, unknown>, ip?: string): Request {
  return new Request('http://x/resources/id', {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      ...(ip ? { 'x-vercel-forwarded-for': ip } : {}),
    },
    body: JSON.stringify(body),
  });
}

// validBody で 1 件登録し、採番された id を返す (owner=OWNER でサインイン済前提)。
async function seedOne(resources: ResourcesMod): Promise<string> {
  const res = await resources.POST(postReq(validBody));
  const body = (await res.json()) as { resource: { id: string } };
  return body.resource.id;
}

const validBody = {
  url: 'https://api.example.jp/paid/translate',
  description: 'JP→EN 翻訳 API',
  priceJpyc: '1000',
  category: 'api',
  docsUrl: 'https://docs.example.jp/openapi.json',
  license: 'Commercial use with attribution.',
  attested: true, // 新規登録は正当性表明が必須
};

beforeEach(() => {
  store.kv.clear();
  store.lists.clear();
  store.failGet = false;
  store.failGetTimes = 0;
  store.failLrange = false;
  store.failSet = false;
  store.failEval = false;
  store.evalResult = null;
  mockRequireSession.mockReset();
  resourceRate.allowed = true;
  resourceRate.check.mockReset();
  ipRate.state.allowed = true;
  ipRate.check.mockClear();
  mockLoggerWarn.mockReset();
  mockFreelyAccessible.mockReset();
  mockFreelyAccessible.mockResolvedValue(false); // 既定: ゲート済 (通す)
  mockProbeGateDetailed.mockReset();
  // 登録・編集の既定: 受取先が OWNER の OpenPay の 402 (すぐ公開)。判定不能 (unknown) の扱いは専用の describe で見る。
  mockProbeGateDetailed.mockResolvedValue(openpayProbe());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('x402 facilitator /resources', () => {
  it('atomic URL claim conflict returns 409 url_taken for POST and PATCH', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    // Actual Lua conflict behavior is covered by registry-url-claims-lua.test.ts.
    store.evalResult = -5;
    for (const result of [
      await resources.POST(postReq(validBody)),
      await idRoute.PATCH(patchReq(validBody), ctx(id)),
    ]) {
      expect(result.status).toBe(409);
      expect(await result.json()).toEqual({ error: 'url_taken' });
    }
  });
  it('flag OFF → POST/GET 404', async () => {
    const { resources } = await load('');
    expect((await resources.POST(postReq(validBody))).status).toBe(404);
    expect((await resources.GET(getReq())).status).toBe(404);
    expect(ipRate.check).not.toHaveBeenCalled();
  });

  it('IP rate limit → session lookup 前に 429 + Retry-After', async () => {
    vi.stubEnv('IP_HASH_SECRET', '0123456789abcdef0123456789abcdef');
    const { resources } = await load();
    ipRate.state.allowed = false;

    const res = await resources.POST(postReq(validBody, '203.0.113.20'));

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.json()).toEqual({ error: 'rate_limited' });
    expect(ipRate.check).toHaveBeenCalledWith(
      'x402-resource-write',
      expect.stringMatching(/^[0-9a-f]{64}$/),
      30,
      60,
    );
    expect(mockRequireSession).not.toHaveBeenCalled();
  });

  it('未認証 → 401 (requireSession)', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 }),
    });
    expect((await resources.POST(postReq(validBody))).status).toBe(401);
  });

  it('画面の本人とサインイン中の本人が違えば 401・登録しない (同じなら 201)', async () => {
    const { resources } = await load();
    const owner = getAddress(`0x${'ab'.repeat(20)}`);
    mockRequireSession.mockResolvedValue({ ok: true, address: owner });
    const from = (wallet: string) => {
      const req = postReq({ ...validBody, payTo: OWNER });
      req.headers.set('x-openpay-wallet', wallet);
      return resources.POST(req);
    };
    const mismatch = await from(`0x${'9'.repeat(40)}`);
    expect(mismatch.status).toBe(401);
    expect(await mismatch.json()).toEqual({ ok: false, error: 'session_mismatch' });
    // 一覧も同じ (別の本人の掲載を、この画面に出さない)。
    expect((await resources.GET(getReq({ 'x-openpay-wallet': `0x${'9'.repeat(40)}` }))).status).toBe(401);
    expect(await (await resources.GET(getReq())).json()).toEqual({ resources: [] });
    expect((await from(owner.toLowerCase())).status).toBe(201);
    const own = await resources.GET(getReq({ 'x-openpay-wallet': owner.toLowerCase() }));
    expect(own.status).toBe(200);
    expect((await own.json()).resources).toHaveLength(1);
  });

  it('認証 + 正常 → 201 + resource + paywallSnippet (owner=session)', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const res = await resources.POST(postReq(validBody));
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      resource: {
        merchant: string;
        url: string;
        priceJpyc: string;
        docsUrl?: string;
        license?: string;
        updatedAt?: number;
        active: boolean;
      };
      paywallSnippet: string;
    };
    expect(getAddress(body.resource.merchant)).toBe(OWNER);
    expect(body.resource.url).toBe(validBody.url);
    expect(body.resource.priceJpyc).toBe('1000');
    expect(body.resource.docsUrl).toBe(validBody.docsUrl);
    expect(body.resource.license).toBe(validBody.license);
    expect(body.resource.updatedAt).toEqual(expect.any(Number));
    expect(body.resource.active).toBe(true);
    // 自己完結ゲート: リポ内 import を含まず、verify/settle 転送を含む
    expect(body.paywallSnippet).not.toContain('@/lib');
    expect(body.paywallSnippet).toContain("'verify'");
    expect(body.paywallSnippet).toContain(validBody.url);
  });

  it.each([
    'https://open-pay.jp/api/paid/jpyc-shops/search',
    'http://open-pay.jp/api/paid/stores',
    'https://www.open-pay.jp/api/paid/stores',
    'http://WWW.OPEN-PAY.JP.:8080/api/paid/stores',
  ])('reserved OpenPay origin is rejected before POST probes: %s', async (url) => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const res = await resources.POST(
      postReq({
        ...validBody,
        url,
        payTo: STRANGER,
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_url' });
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
    expect(mockProbeGateDetailed).not.toHaveBeenCalled();
    expect(store.kv.size).toBe(0);
  });

  it('無料公開 URL (probe が 200) → 400 resource_not_gated', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    mockFreelyAccessible.mockResolvedValue(true); // 誰でも無料取得できる = 拒否対象
    const secret = 'Bearer-should-not-leak';
    const url = `https://hooks.example.com/api/webhooks/${secret}?token=${secret}`;
    const res = await resources.POST(postReq({ ...validBody, url }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('resource_not_gated');
    const [, fields] = mockLoggerWarn.mock.calls.find(
      ([event]) => event === 'x402.facilitator.resource_not_gated',
    )!;
    expect(fields).toMatchObject({
      resourceOrigin: 'https://hooks.example.com',
      resourceHash: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(JSON.stringify(fields)).not.toContain(secret);
    expect(fields).not.toHaveProperty('url');
  });

  it('wallet rate limit → probe/body parse 前に 429 + Retry-After', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    resourceRate.allowed = false;

    const res = await resources.POST(postReq(validBody));

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.json()).toEqual({ error: 'rate_limited' });
    expect(resourceRate.check).toHaveBeenCalledWith(
      `x402res:${OWNER.toLowerCase()}`,
      10,
      60,
    );
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
    expect(mockProbeGateDetailed).not.toHaveBeenCalled();
  });

  it('正当性表明なし (attested 欠如) → 400 attestation_required', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const { attested: _omit, ...noAttest } = validBody;
    void _omit;
    const res = await resources.POST(postReq(noAttest));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('attestation_required');
  });

  it('認証 + 不正 url → 400 invalid_url', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const res = await resources.POST(postReq({ ...validBody, url: 'ftp://x' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_url');
  });

  it('GET → owner の登録一覧を返す', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    await resources.POST(postReq(validBody));
    const res = await resources.GET(getReq());
    const body = (await res.json()) as { resources: Array<{ url: string }> };
    expect(body.resources.map((r) => r.url)).toContain(validBody.url);
  });

  it('登録数カウントの KV エラー → 503 (上限 bypass させない)', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    store.failLrange = true;
    expect((await resources.POST(postReq(validBody))).status).toBe(503);
  });

  it('GET 一覧の KV エラー → 503 (空一覧と誤認させない)', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    store.failLrange = true;
    expect((await resources.GET(getReq())).status).toBe(503);
  });

  it('不正 JSON → 400 invalid_json', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const bad = new Request('http://x/resources', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    const res = await resources.POST(bad);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_json');
  });

  it('8KiB 超 body → 413 payload_too_large (rate limit 後・parse 前)', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const res = await resources.POST(
      postReq({ ...validBody, padding: 'x'.repeat(9 * 1024) }),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    expect(resourceRate.check).toHaveBeenCalledOnce();
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
  });

  it('登録上限到達 → 429 too_many_resources', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    // owner の登録 index を上限ぶん埋める (countMerchantResources が上限を返す)。
    store.lists.set(
      merchantResourcesKey(OWNER),
      Array(MAX_RESOURCES_PER_MERCHANT).fill('x'),
    );
    const res = await resources.POST(postReq(validBody));
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('too_many_resources');
  });

  it('境界: 上限 -1 件なら登録できる (201)', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    store.lists.set(
      merchantResourcesKey(OWNER),
      Array(MAX_RESOURCES_PER_MERCHANT - 1).fill('x'),
    );
    expect((await resources.POST(postReq(validBody))).status).toBe(201);
  });

  it('KV 保存失敗 (createResource storage) → 503 storage_unavailable', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    store.failEval = true; // createResource は CAS_CREATE (kvEval) で原子保存する
    const res = await resources.POST(postReq(validBody));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('storage_unavailable');
  });
});

describe('x402 facilitator /resources/[id] PATCH (編集)', () => {
  it('flag OFF → 404 (session 不要で弾く)', async () => {
    const { idRoute } = await load('');
    const res = await idRoute.PATCH(patchReq(validBody), ctx('id1'));
    expect(res.status).toBe(404);
  });

  it('IP rate limit → session/owner lookup 前に 429 + Retry-After', async () => {
    vi.stubEnv('IP_HASH_SECRET', '0123456789abcdef0123456789abcdef');
    const { idRoute } = await load();
    ipRate.state.allowed = false;

    const res = await idRoute.PATCH(
      patchReq(validBody, '203.0.113.21'),
      ctx('id1'),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.json()).toEqual({ error: 'rate_limited' });
    expect(ipRate.check).toHaveBeenCalledWith(
      'x402-resource-write',
      expect.stringMatching(/^[0-9a-f]{64}$/),
      30,
      60,
    );
    expect(mockRequireSession).not.toHaveBeenCalled();
  });

  it('未認証 → 401', async () => {
    const { idRoute } = await load();
    mockRequireSession.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 }),
    });
    expect((await idRoute.PATCH(patchReq(validBody), ctx('id1'))).status).toBe(401);
  });

  it('owner が編集 → 200 + 更新後 resource', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const res = await idRoute.PATCH(
      patchReq({ ...validBody, description: '更新後', priceJpyc: '2000' }),
      ctx(id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resource: { description: string; priceJpyc: string } };
    expect(body.resource.description).toBe('更新後');
    expect(body.resource.priceJpyc).toBe('2000');
  });

  it('編集は公開カタログに反映される', async () => {
    const { resources, idRoute, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    await idRoute.PATCH(patchReq({ ...validBody, priceJpyc: '3000' }), ctx(id));
    const body = (await (await discovery()).json()) as {
      items: Array<{ resource: string; priceJpyc: string }>;
    };
    expect(body.items.find((i) => i.resource === validBody.url)?.priceJpyc).toBe('3000');
  });

  it('他人の掲載 → 403 (owner-auth)', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    mockRequireSession.mockResolvedValue({ ok: true, address: STRANGER });
    resourceRate.check.mockClear();
    expect((await idRoute.PATCH(patchReq(validBody), ctx(id))).status).toBe(403);
    expect(resourceRate.check).not.toHaveBeenCalled();
  });

  it('存在しない id → 404', async () => {
    const { idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    expect((await idRoute.PATCH(patchReq(validBody), ctx('nope'))).status).toBe(404);
  });

  it('不正 url → 400 invalid_url', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const res = await idRoute.PATCH(patchReq({ ...validBody, url: 'ftp://x' }), ctx(id));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_url');
  });

  it('不正 JSON → 400 invalid_json', async () => {
    const { idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const bad = new Request('http://x/resources/id', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    const res = await idRoute.PATCH(bad, ctx('id1'));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_json');
  });

  it('owner の 8KiB 超 PATCH body → 413 (probe 前)', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    resourceRate.check.mockClear();
    mockFreelyAccessible.mockClear();
    const res = await idRoute.PATCH(
      patchReq({ ...validBody, padding: 'x'.repeat(9 * 1024) }),
      ctx(id),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    expect(resourceRate.check).toHaveBeenCalledOnce();
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
  });

  it('soft-delete 済の編集 → 404 (監査データ保護)', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    await idRoute.DELETE(new Request('http://x'), ctx(id));
    const res = await idRoute.PATCH(patchReq({ ...validBody, priceJpyc: '9999' }), ctx(id));
    expect(res.status).toBe(404);
  });

  it('編集で無料公開 URL に差し替え → 400 resource_not_gated', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    mockFreelyAccessible.mockResolvedValue(true); // 差し替え先が誰でも無料取得できる
    const res = await idRoute.PATCH(patchReq(validBody), ctx(id));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('resource_not_gated');
  });

  it.each([
    'https://open-pay.jp/api/paid/demo',
    'http://open-pay.jp/api/paid/demo',
    'https://www.open-pay.jp/api/paid/demo',
    'http://WWW.OPEN-PAY.JP.:8080/api/paid/demo',
  ])('reserved OpenPay origin is rejected before PATCH probes: %s', async (url) => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    mockFreelyAccessible.mockClear();
    mockProbeGateDetailed.mockClear();

    const res = await idRoute.PATCH(
      patchReq({ ...validBody, url }),
      ctx(id),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_url' });
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
    expect(mockProbeGateDetailed).not.toHaveBeenCalled();
    expect(JSON.parse(store.kv.get(resourceKey(id))!).url).toBe(validBody.url);
  });

  it('owner の PATCH wallet rate limit → probe 前に 429 + Retry-After', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    resourceRate.check.mockClear();
    mockFreelyAccessible.mockClear();
    mockProbeGateDetailed.mockClear();
    resourceRate.allowed = false;

    const res = await idRoute.PATCH(patchReq(validBody), ctx(id));

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(resourceRate.check).toHaveBeenCalledWith(
      `x402res:${OWNER.toLowerCase()}`,
      10,
      60,
    );
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
    expect(mockProbeGateDetailed).not.toHaveBeenCalled();
  });

  it('非 owner の PATCH は moderation probe を実行しない (SSRF 踏み台化防止)', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    mockFreelyAccessible.mockClear();
    mockRequireSession.mockResolvedValue({ ok: true, address: STRANGER });
    mockFreelyAccessible.mockResolvedValue(true); // 呼ばれたら probe された証拠
    const res = await idRoute.PATCH(patchReq(validBody), ctx(id));
    expect(res.status).toBe(403); // owner-auth が probe より先に弾く
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
  });

  it('編集の CAS が KV エラー → 503 storage_unavailable (未存在と誤魔化さない)', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    store.failEval = true;
    const res = await idRoute.PATCH(patchReq({ ...validBody, priceJpyc: '2000' }), ctx(id));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('storage_unavailable');
  });
});

describe('x402 facilitator /resources/[id] DELETE (無効化)', () => {
  it('flag OFF → 404', async () => {
    const { idRoute } = await load('');
    expect((await idRoute.DELETE(new Request('http://x'), ctx('id1'))).status).toBe(404);
  });

  it('未認証 → 401', async () => {
    const { idRoute } = await load();
    mockRequireSession.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 }),
    });
    expect((await idRoute.DELETE(new Request('http://x'), ctx('id1'))).status).toBe(401);
  });

  it('owner が無効化 → 200 {ok} + 公開カタログから消える', async () => {
    const { resources, idRoute, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const res = await idRoute.DELETE(new Request('http://x'), ctx(id));
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    const body = (await (await discovery()).json()) as { items: Array<{ resource: string }> };
    expect(body.items.map((i) => i.resource)).not.toContain(validBody.url);
  });

  it('冪等: 2 回目も 200', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    await idRoute.DELETE(new Request('http://x'), ctx(id));
    expect((await idRoute.DELETE(new Request('http://x'), ctx(id))).status).toBe(200);
  });

  it('他人の掲載 → 403', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    mockRequireSession.mockResolvedValue({ ok: true, address: STRANGER });
    expect((await idRoute.DELETE(new Request('http://x'), ctx(id))).status).toBe(403);
  });

  it('存在しない id → 404', async () => {
    const { idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    expect((await idRoute.DELETE(new Request('http://x'), ctx('nope'))).status).toBe(404);
  });

  it('無効化の CAS が KV エラー → 503 storage_unavailable', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    store.failEval = true;
    const res = await idRoute.DELETE(new Request('http://x'), ctx(id));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('storage_unavailable');
  });
});

describe('x402 /discovery', () => {
  it('flag OFF → 404', async () => {
    const { discovery } = await load('');
    expect((await discovery()).status).toBe(404);
  });

  it('KV エラー → 503 (空カタログと誤認/キャッシュさせない・無 Cache-Control)', async () => {
    const { discovery } = await load();
    store.failLrange = true; // index 読取が失敗
    const res = await discovery();
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('storage_unavailable');
    expect(res.headers.get('cache-control')).toBeNull(); // 503 は edge に焼き付けない
  });

  it('登録済 resource を accepts (fee 込み PaymentRequirements) 付きで列挙', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    await resources.POST(postReq(validBody));

    const res = await discovery();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      x402Version: number;
      items: Array<{
        resource: string;
        priceJpyc: string;
        docsUrl?: string;
        license?: string;
        updatedAt?: string;
        official?: boolean;
        accepts: Array<{
          scheme: string;
          network: string;
          maxAmountRequired: string;
          extra: { openpay: { merchantValue: string; feeValue: string } };
        }>;
      }>;
    };
    expect(body.items).toHaveLength(3);
    const item = body.items.find((i) => i.resource === validBody.url);
    expect(item).toBeTruthy();
    if (!item) return;
    expect(item.resource).toBe(validBody.url);
    expect(item.docsUrl).toBe(validBody.docsUrl);
    expect(item.license).toBe(validBody.license);
    expect(item.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(item).not.toHaveProperty('official');
    expect(item).not.toHaveProperty('title');
    expect(item.accepts).toHaveLength(1);
    const pr = item.accepts[0];
    expect(pr.scheme).toBe('exact');
    expect(pr.network).toBe('eip155:80002');
    // 1000 JPYC + 1% (10 JPYC) = 1010 JPYC 総額。
    expect(pr.extra.openpay.merchantValue).toBe((1000n * 10n ** 18n).toString());
    expect(pr.extra.openpay.feeValue).toBe((10n * 10n ** 18n).toString());
    expect(pr.maxAmountRequired).toBe((1010n * 10n ** 18n).toString());
  });

  it('旧 record に比較メタデータが無ければ discovery item でも省略する', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const saved = JSON.parse(store.kv.get(resourceKey(id))!) as Record<string, unknown>;
    delete saved.docsUrl;
    delete saved.license;
    delete saved.updatedAt;
    store.kv.set(resourceKey(id), JSON.stringify(saved));

    const body = (await (await discovery()).json()) as {
      items: Array<Record<string, unknown>>;
    };
    const item = body.items.find((candidate) => candidate.resource === validBody.url);
    expect(item).toBeTruthy();
    expect(item).not.toHaveProperty('docsUrl');
    expect(item).not.toHaveProperty('license');
    expect(item).not.toHaveProperty('updatedAt');
  });

  it('不正 priceJpyc の resource → accepts=[] で列挙 (カタログ自体は出す)', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    // 保存済 record の priceJpyc を壊す: BigInt('abc') が throw → route の catch → accepts=[]。
    const rec = JSON.parse(store.kv.get(resourceKey(id))!) as { priceJpyc: string };
    rec.priceJpyc = 'abc';
    store.kv.set(resourceKey(id), JSON.stringify(rec));
    const body = (await (await discovery()).json()) as {
      items: Array<{ priceJpyc: string; accepts: unknown[] }>;
    };
    expect(body.items).toHaveLength(3);
    const item = body.items.find((i) => i.priceJpyc === 'abc');
    expect(item).toBeTruthy();
    expect(item?.accepts).toEqual([]); // 不正 price は accepts 生成不能 → 空
  });

  it('foreign ゲートの新規登録は 422 を返し、ID のないスニペットを同梱しない', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'foreign', accepts: [] });
    const res = await resources.POST(postReq(validBody));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; paywallSnippet?: string };
    expect(body.error).toBe('gate_not_openpay');
    expect(body).not.toHaveProperty('paywallSnippet');
  });

  it('KV 空でも first-party resource 2 件を先頭に返す', async () => {
    const { discovery } = await load();
    const body = (await (await discovery()).json()) as {
      x402Version: number;
      items: Array<{
        resource: string;
        priceJpyc: string;
        docsUrl: string;
        license: string;
        official: true;
        trigger?: string;
        accepts: Array<{ extra: { openpay: { merchant: string; merchantValue: string; feeValue: string } } }>;
      }>;
    };
    expect(body.x402Version).toBe(1);
    expect(body.items.map((i) => i.resource)).toEqual([
      'https://open-pay.jp/api/paid/demo',
      'https://open-pay.jp/api/paid/stores',
    ]);
    expect(body.items[0]).toHaveProperty('title', 'x402 Demo');
    expect(body.items[1]).toHaveProperty('title', 'JPYC Acceptance Directory');
    expect(body.items[0].priceJpyc).toBe('1');
    expect(body.items.every((item) => item.official === true)).toBe(true);
    expect(body.items.every((item) => item.docsUrl === 'https://open-pay.jp/api/openapi.json')).toBe(true);
    expect(body.items.every((item) => item.license.length > 0 && item.license.length <= 60)).toBe(true);
    expect(body.items[0].accepts[0].extra.openpay.merchant).toBe(FIRST_PARTY_SELLER);
    expect(body.items[0].accepts[0].extra.openpay.merchantValue).toBe(
      (1n * 10n ** 18n).toString(),
    );
    expect(body.items[0].accepts[0].extra.openpay.feeValue).toBe(
      (2n * 10n ** 18n).toString(),
    );
    // 「いつ・何のために買うか」を仕様より先に判断できるよう、first-party は全件 trigger を持つ。
    // description が「何であるか」なのに対し trigger は「どの状況で必要か」を書く欄で、
    // 落とすとエージェントは仕様全文を読むまで購入可否を判断できない。
    expect(body.items.every((item) => (item.trigger ?? '').length > 0)).toBe(true);
  });

  it.each([
    'https://open-pay.jp:443/api/paid/demo',
    'http://open-pay.jp/api/paid/demo',
    'https://www.open-pay.jp/api/paid/demo',
    'http://WWW.OPEN-PAY.JP.:8080/api/paid/demo',
  ])('discovery excludes legacy reserved-origin records: %s', async (url) => {
    const { discovery } = await load();
    const id = 'legacy-openpay-spoof';
    store.kv.set(
      resourceKey(id),
      JSON.stringify({
        id,
        merchant: STRANGER,
        url,
        description: '偽の公式 API',
        priceJpyc: '1',
        category: 'api',
        docsUrl: 'https://phish.example/openapi.json',
        payTo: STRANGER,
        network: 'eip155:80002',
        active: true,
        createdAt: 1,
      }),
    );
    store.lists.set(RESOURCES_INDEX, [id]);

    const body = (await (await discovery()).json()) as {
      items: Array<{
        resource: string;
        description: string;
        docsUrl?: string;
        official?: boolean;
      }>;
    };
    expect(body.items.map((item) => item.resource)).toEqual([
      'https://open-pay.jp/api/paid/demo',
      'https://open-pay.jp/api/paid/stores',
    ]);
    expect(body.items.every((item) => item.official === true)).toBe(true);
    expect(body.items.map((item) => item.description)).not.toContain('偽の公式 API');
    expect(body.items.map((item) => item.docsUrl)).not.toContain(
      'https://phish.example/openapi.json',
    );
  });

  it('X402_PAY_TO_ADDRESS 未設定 → first-party は非掲載 (壊れた accepts を並べない)・KV 分は不変', async () => {
    vi.stubEnv('NEXT_PUBLIC_ENABLE_X402_FACILITATOR', '1');
    vi.stubEnv('NEXT_PUBLIC_JPYC_FORWARDER_AMOY', FORWARDER);
    vi.stubEnv('NEXT_PUBLIC_FEE_RECEIVER_ADDRESS', FEE_RECEIVER);
    vi.stubEnv('NEXT_PUBLIC_JPYC_TESTNET_ADDRESS', JPYC_AMOY);
    vi.stubEnv('X402_FEE_BPS', '100');
    vi.stubEnv('X402_FEE_FLOOR_JPYC', '2');
    vi.stubEnv('X402_PAY_TO_ADDRESS', '');
    vi.resetModules();
    const discovery = await import('@/app/api/discovery/route');
    const body = (await (await (discovery.GET as () => Promise<Response>)()).json()) as {
      items: Array<{ resource: string }>;
    };
    // 直前の it は同一 KV 空状態 + payTo 設定ありで first-party 2 件を検証している。
    // payTo 未設定では 0 件 = 非掲載が成立する。
    expect(body.items).toEqual([]);
  });

  it('first-party requirements 生成失敗は accepts:[] で掲載せず即時除外', async () => {
    vi.stubEnv('NEXT_PUBLIC_ENABLE_X402_FACILITATOR', '1');
    vi.stubEnv('NEXT_PUBLIC_JPYC_FORWARDER_AMOY', '');
    vi.stubEnv('NEXT_PUBLIC_FEE_RECEIVER_ADDRESS', FEE_RECEIVER);
    vi.stubEnv('NEXT_PUBLIC_JPYC_TESTNET_ADDRESS', JPYC_AMOY);
    vi.stubEnv('X402_PAY_TO_ADDRESS', FIRST_PARTY_SELLER);
    vi.resetModules();
    const discovery = await import('@/app/api/discovery/route');
    const body = (await (await discovery.GET()).json()) as {
      items: Array<{ resource: string; accepts: unknown[] }>;
    };
    expect(body.items).toEqual([]);
  });

  it('first-party hidden state は公開 discovery だけから除外し、source URL 一致時だけ verifiedAt を出す', async () => {
    const { discovery } = await load();
    const demoUrl = 'https://open-pay.jp/api/paid/demo';
    store.kv.set(
      'x402:fpverify:/api/paid/demo',
      JSON.stringify({
        hidden: true,
        verification: {
          lastOkAt: '2026-07-14T00:00:00.000Z',
          lastCheckedAt: '2026-07-14T02:00:00.000Z',
          failures: 3,
          lastRunId: '2026071402',
          probedUrl: demoUrl,
        },
      }),
    );
    store.kv.set(
      'x402:fpverify:/api/paid/stores',
      JSON.stringify({
        hidden: false,
        verification: {
          lastOkAt: '2026-07-14T01:00:00.000Z',
          lastCheckedAt: '2026-07-14T01:00:00.000Z',
          failures: 0,
          lastRunId: '2026071401',
          probedUrl: 'https://open-pay.jp/api/paid/stores',
        },
      }),
    );
    const body = (await (await discovery()).json()) as {
      items: Array<{ resource: string; verifiedAt: string | null }>;
    };
    expect(body.items.map((item) => item.resource)).toEqual([
      'https://open-pay.jp/api/paid/stores',
    ]);
    expect(body.items[0].verifiedAt).toBe('2026-07-14T01:00:00.000Z');
  });

  it('複数登録は新しい順 (LPUSH) で列挙される', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    await resources.POST(
      postReq({ ...validBody, url: 'https://api.example.jp/paid/first', description: '1番目' }),
    );
    await resources.POST(
      postReq({ ...validBody, url: 'https://api.example.jp/paid/second', description: '2番目' }),
    );
    const body = (await (await discovery()).json()) as {
      items: Array<{ resource: string }>;
    };
    expect(body.items.map((i) => i.resource)).toEqual([
      'https://open-pay.jp/api/paid/demo',
      'https://open-pay.jp/api/paid/stores',
      'https://api.example.jp/paid/second',
      'https://api.example.jp/paid/first',
    ]);
  });

  it('stably ranks official, verified third-party, then unverified third-party items', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const lastOkAt = '2026-09-23T00:00:00.000Z';
    const verification = (url: string) => ({
      lastOkAt, lastCheckedAt: lastOkAt, failures: 0, lastRunId: 'run', probedUrl: url,
    });
    const officialUrl = 'https://open-pay.jp/api/paid/stores';
    store.kv.set('x402:fpverify:/api/paid/stores', JSON.stringify({
      hidden: false, verification: verification(officialUrl),
    }));
    for (const name of ['verified-old', 'unknown-old', 'verified-new', 'unknown-new']) {
      const url = `https://api.example.jp/paid/${name}`;
      const response = await resources.POST(postReq({ ...validBody, url }));
      expect(response.status).toBe(201);
      const { resource } = await response.json();
      if (name.startsWith('verified')) {
        store.kv.set(resourceKey(resource.id), JSON.stringify({
          ...resource, verification: verification(url),
        }));
      }
    }
    // Capture the public projection: ranking must not change fields or payment requirements.
    const { publicDiscoveryItem } = await import('@/lib/x402/discoveryItem');
    const expectedExternal = [...store.kv.entries()]
      .filter(([key]) => key.startsWith('x402:resource:'))
      .map(([, raw]) => publicDiscoveryItem(JSON.parse(raw)));
    const response = await discovery();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(['items', 'x402Version']);
    expect(body.x402Version).toBe(1);
    expect(body.items.map((item: { resource: string }) => item.resource)).toEqual([
      'https://open-pay.jp/api/paid/demo',
      officialUrl,
      'https://api.example.jp/paid/verified-new',
      'https://api.example.jp/paid/verified-old',
      'https://api.example.jp/paid/unknown-new',
      'https://api.example.jp/paid/unknown-old',
    ]);
    expect(body.items[0]).toMatchObject({ official: true, verifiedAt: null });
    expect(body.items[1]).toMatchObject({ official: true, verifiedAt: lastOkAt });
    expect(body.items.filter((item: { id?: string }) => item.id))
      .toEqual(expect.arrayContaining(expectedExternal));
  });

  it('外部 hidden resource は discovery から除外するが owner 一覧には残す', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const saved = JSON.parse(store.kv.get(resourceKey(id))!) as Record<string, unknown>;
    saved.hidden = true;
    saved.verification = {
      lastCheckedAt: '2026-07-14T02:00:00.000Z',
      failures: 3,
      lastRunId: '2026071402',
      probedUrl: validBody.url,
    };
    store.kv.set(resourceKey(id), JSON.stringify(saved));

    const publicBody = (await (await discovery()).json()) as {
      items: Array<{ resource: string }>;
    };
    expect(publicBody.items.map((item) => item.resource)).not.toContain(validBody.url);
    const ownerBody = (await (await resources.GET(getReq())).json()) as {
      resources: Array<{ id: string; hidden?: boolean }>;
    };
    expect(ownerBody.resources).toContainEqual(expect.objectContaining({ id, hidden: true }));
  });

  it('多数登録 (>RESOLVE_CONCURRENCY) でもバッチ跨ぎで新しい順を完全維持', async () => {
    // resolveIds は同時数を 25 に制限するチャンク並列。境界 (25) を跨いでも index の新しい順
    // (LPUSH) が保たれることを 30 件で検証する (バッチ並列で順序が壊れない回帰ガード)。
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const N = 30;
    for (let i = 0; i < N; i++) {
      await resources.POST(
        postReq({ ...validBody, url: `https://api.example.jp/paid/r${i}`, description: `r${i}` }),
      );
    }
    const body = (await (await discovery()).json()) as { items: Array<{ resource: string }> };
    expect(body.items).toHaveLength(N + 2);
    // 完全な逆順 (最後に登録した r29 が先頭・r0 が末尾)。
    expect(body.items.slice(2).map((i) => i.resource)).toEqual(
      Array.from({ length: N }, (_, i) => `https://api.example.jp/paid/r${N - 1 - i}`),
    );
  });

  it('200 応答は edge キャッシュ可能 (Cache-Control s-maxage)', async () => {
    const { discovery } = await load();
    const res = await discovery();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(
      'public, s-maxage=60, stale-while-revalidate=120',
    );
  });

  it('flag OFF (404) は Cache-Control を付けない', async () => {
    const { discovery } = await load('');
    const res = await discovery();
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBeNull();
  });

  it('OpenAPI は discovery item の比較フィールドを optional schema として定義する', async () => {
    await load();
    const openapi = await import('@/app/api/openapi.json/route');
    const res = await openapi.GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      paths: Record<string, unknown>;
      components: {
        schemas: Record<
          string,
          { required?: string[]; properties?: Record<string, Record<string, unknown>> }
        >;
      };
    };
    expect(body.paths).toHaveProperty('/api/discovery');
    expect(body.paths).toHaveProperty('/api/discovery/{id}');
    const schema = body.components.schemas.DiscoveryItem;
    expect(schema.properties).toMatchObject({
      id: { type: 'string' },
      title: { type: 'string', description: 'Short display name (first-party, or seller-provided)' },
      trigger: { type: 'string' },
      docsUrl: { type: 'string', format: 'uri', pattern: '^https://', maxLength: 512 },
      license: { type: 'string', maxLength: 60 },
      updatedAt: { type: 'string', format: 'date-time' },
      official: { type: 'boolean', const: true },
      verifiedAt: { type: ['string', 'null'], format: 'date-time' },
    });
    expect(schema.required).not.toContain('title');
    expect(schema.required).not.toContain('trigger');
    expect(schema.required).not.toEqual(
      expect.arrayContaining(['docsUrl', 'license', 'updatedAt', 'official']),
    );
  });
});

describe('discovery の dual-rail USDC 面公開', () => {
  it('flag ON: usdc 面つき登録は catalog item に価格と serviceName を載せる (payTo は出さない)', async () => {
    vi.stubEnv('ENABLE_X402_DUAL_RAIL', '1');
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const res = await resources.POST(
      postReq({ ...validBody, usdc: { priceUsd: '0.01', serviceName: 'S' } }),
    );
    expect(res.status).toBe(201);
    const body = (await (await discovery()).json()) as {
      items: Array<{ resource: string; usdc?: Record<string, unknown> }>;
    };
    const item = body.items.find((i) => i.resource === validBody.url);
    expect(item?.usdc).toEqual({ priceUsd: '0.01', serviceName: 'S' });
  });

  it('flag OFF: usdc 面は catalog に出ない (買えないのに USDC 対応と見せない)', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    await resources.POST(
      postReq({ ...validBody, usdc: { priceUsd: '0.01' } }),
    );
    const body = (await (await discovery()).json()) as {
      items: Array<{ resource: string; usdc?: Record<string, unknown> }>;
    };
    const item = body.items.find((i) => i.resource === validBody.url);
    expect(item).toBeDefined();
    expect(item?.usdc).toBeUndefined();
  });
});


describe('seller title / trigger', () => {
  it('POST → discovery + owned GET, PATCH → update / delete', async () => {
    const { resources, discovery, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const metadata = { title: 'Tokyo Weather API', trigger: 'When an agent needs Tokyo weather.' };
    const created = await resources.POST(postReq({ ...validBody, ...metadata }));
    expect(created.status).toBe(201);
    const { resource } = await created.json();
    expect(resource).toMatchObject(metadata);
    const publicItem = async () => {
      const body = await (await discovery()).json();
      return body.items.find((item: { resource: string }) => item.resource === validBody.url);
    };
    expect(await publicItem()).toMatchObject(metadata);
    expect((await (await resources.GET(getReq())).json()).resources).toContainEqual(expect.objectContaining({ id: resource.id, ...metadata }));
    const updated = { title: 'Updated weather', trigger: 'When planning a Tokyo trip.' };
    const patched = await idRoute.PATCH(patchReq({ ...validBody, ...updated }), ctx(resource.id));
    expect(patched.status).toBe(200);
    expect((await patched.json()).resource).toMatchObject(updated);
    expect(await publicItem()).toMatchObject(updated);
    const cleared = await idRoute.PATCH(patchReq({ ...validBody, title: '', trigger: '' }), ctx(resource.id));
    expect(cleared.status).toBe(200);
    for (const item of [(await cleared.json()).resource, await publicItem(), (await (await resources.GET(getReq())).json()).resources[0]]) {
      expect(item).not.toHaveProperty('title');
      expect(item).not.toHaveProperty('trigger');
    }
  });

  it.each([['title', 61], ['trigger', 201]] as const)('%s over limit returns 400 for POST and PATCH', async (field, length) => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const body = { ...validBody, [field]: 'x'.repeat(length) };
    for (const res of [await resources.POST(postReq(body)), await idRoute.PATCH(patchReq(body), ctx(id))]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: `invalid_${field}` });
    }
  });
});


describe('public exact-ID discovery', () => {
  async function read(id: string, ip?: string) {
    const route = await import('@/app/api/discovery/[id]/route');
    return route.GET(new Request(`https://open-pay.jp/api/discovery/${id}`, {
      headers: ip ? { 'x-vercel-forwarded-for': ip } : {},
    }), ctx(id));
  }

  it('returns the same public projection by ID beyond the 500-item window, never the newer duplicate URL', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const published = (await (await discovery()).json()).items.find((item: { id?: string }) => item.id === id);
    expect(published).toBeDefined();
    const saved = JSON.parse(store.kv.get(resourceKey(id))!);
    const attackers = Array.from({ length: 501 }, (_, i) => `attacker-${i}`);
    for (const attackerId of attackers) {
      store.kv.set(resourceKey(attackerId), JSON.stringify({ ...saved, id: attackerId, payTo: STRANGER }));
    }
    store.lists.set(RESOURCES_INDEX, [...attackers, id]);
    const res = await read(id);
    expect(res.status).toBe(200);
    // 公開の掲載だけ edge に 5 分置く (巡回の 402 ごとに gate が取り直す KV の消費を断つ)
    expect(res.headers.get('cache-control')).toBe('public, s-maxage=300');
    const item = await res.json();
    expect(item).toEqual(published);
    expect(item.accepts[0].extra.openpay.merchant.toLowerCase()).toBe(saved.payTo.toLowerCase());
    for (const key of ['merchant', 'active', 'hidden', 'verification', 'createdAt', 'paywallSnippet']) {
      expect(item).not.toHaveProperty(key);
    }
    expect((await (await discovery()).json()).items.some((item: { id?: string }) => item.id === id)).toBe(false);
  });

  it.each([
    { hidden: true }, { active: false }, { url: 'https://open-pay.jp/api/paid/demo' },
    { url: 'http://open-pay.jp/api/paid/demo' },
    { url: 'https://www.open-pay.jp/api/paid/demo' },
    { url: 'http://WWW.OPEN-PAY.JP.:8080/api/paid/demo' },
    { id: 'substituted-id' },
  ])('does not expose non-public or mismatched records: %j', async (overrides) => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    store.kv.set(resourceKey(id), JSON.stringify({ ...JSON.parse(store.kv.get(resourceKey(id))!), ...overrides }));
    const res = await read(id);
    expect(res.status).toBe(404);
    // 404 は edge に焼き付けない (公開に戻った掲載・新しい掲載を「無い」と出し続けない)
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it('distinguishes missing listings, flag off, malformed IDs and storage failures without caching', async () => {
    await load();
    const missing = await read('missing');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    const malformed = await read('x'.repeat(101));
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get('cache-control')).toBe('no-store');
    store.failGet = true;
    const failed = await read('seller-id');
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    await load('');
    const flagOff = await read('seller-id');
    expect(flagOff.status).toBe(404);
    expect(flagOff.headers.get('cache-control')).toBe('no-store');
  });

  it('does not consult the KV IP limiter for public exact-ID reads and keeps flag-off inert', async () => {
    vi.stubEnv('IP_HASH_SECRET', '0123456789abcdef0123456789abcdef');
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    // 制限が拒否を返す状態でも、照会は制限を呼ばず、掲載の読み取りの結果をそのまま返す (429 にならない)。
    ipRate.state.allowed = false;
    ipRate.check.mockClear();
    const found = await read(id, '203.0.113.12');
    expect(found.status).toBe(200);
    expect(found.headers.get('cache-control')).toBe('public, s-maxage=300');
    expect(found.headers.get('retry-after')).toBeNull();
    const missing = await read('missing', '203.0.113.12');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });
    store.failGet = true;
    const failed = await read(id, '203.0.113.12');
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: 'storage_unavailable' });
    expect(mockLoggerWarn).toHaveBeenCalledWith('x402.discovery.read_failed', { id });
    expect(ipRate.check).not.toHaveBeenCalled();
    await load('');
    expect((await read('seller-id', '203.0.113.12')).status).toBe(404);
    expect(ipRate.check).not.toHaveBeenCalled();
  });

  it('includes both configured recipient pins in a rejected dual-rail PATCH snippet', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'foreign', accepts: [] });
    const res = await idRoute.PATCH(patchReq({ ...validBody, payTo: STRANGER,
      usdc: { priceUsd: '0.01', payTo: FIRST_PARTY_SELLER } }), ctx(id));
    expect(res.status).toBe(422);
    const { paywallSnippet } = await res.json();
    expect(paywallSnippet).toContain('export async function x402Gate');
    expect(paywallSnippet).toContain(`MY_RESOURCE_ID = "${id}"`);
    expect(paywallSnippet).toContain(`EXPECTED_RECIPIENT = "${STRANGER}"`);
    expect(paywallSnippet).toContain(`EXPECTED_USDC_RECIPIENT = "${FIRST_PARTY_SELLER}"`);
  });

  it('embeds owner-configured IDs and separate recipients in POST and owner GET snippets', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    mockProbeGateDetailed.mockResolvedValueOnce(openpayProbe(STRANGER));
    const res = await resources.POST(postReq({ ...validBody, payTo: STRANGER,
      usdc: { priceUsd: '0.01', payTo: FIRST_PARTY_SELLER } }));
    const { resource, paywallSnippet } = await res.json();
    for (const snippet of [paywallSnippet, (await (await resources.GET(getReq())).json()).resources[0].paywallSnippet]) {
      expect(snippet).toContain(`MY_RESOURCE_ID = "${resource.id}"`);
      expect(snippet).toContain(`EXPECTED_RECIPIENT = "${STRANGER}"`);
      expect(snippet).toContain(`EXPECTED_USDC_RECIPIENT = "${FIRST_PARTY_SELLER}"`);
    }
  });
});

// accepts を作れない掲載 (ここでは価格 0) の警告 (x402.discovery.requirements_failed)。
// GET /api/discovery/[id] は KV の IP 制限を置かないので、warnThrottled で instance ごとに 60 秒に 1 回まで (lib/warnThrottle.ts)。
// カタログ (GET /api/discovery の .map(publicDiscoveryItem)) と publicDiscoveryItem(r) は今までどおり失敗のたびに出す。
// 応答は変えない (200・accepts は []・[id] は edge 5 分)。
describe('accepts を作れない掲載の警告', () => {
  const T0 = Date.UTC(2026, 10, 16, 0, 0, 0);
  const AMOUNT_ZERO = 'x402: amount must be > 0';

  function at(ms: number): void {
    vi.setSystemTime(T0 + ms);
  }
  async function readById(id: string) {
    const route = await import('@/app/api/discovery/[id]/route');
    return route.GET(new Request(`https://open-pay.jp/api/discovery/${id}`), ctx(id));
  }
  function requirementsFailed(): unknown[] {
    return mockLoggerWarn.mock.calls
      .filter(([msg]) => msg === 'x402.discovery.requirements_failed')
      .map(([, fields]) => fields);
  }
  function brokenRecord(id: string) {
    return {
      id,
      merchant: OWNER,
      url: `https://api.example.jp/paid/${id}`,
      description: 'JP→EN 翻訳 API',
      priceJpyc: '0',
      category: 'api',
      payTo: OWNER,
      network: 'eip155:80002',
      active: true,
      createdAt: 1,
    };
  }
  // 価格の壊れた掲載を KV と一覧の index に置く。
  function seedBroken(ids: string[]): void {
    for (const id of ids) store.kv.set(resourceKey(id), JSON.stringify(brokenRecord(id)));
    store.lists.set(RESOURCES_INDEX, [...ids]);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('[id] は同じ掲載を 61 回読んでも警告は最初の 1 回だけ・応答は毎回 200 で accepts は []・60 秒でまた 1 回', async () => {
    await load();
    seedBroken(['broken-1']);
    for (let i = 0; i < 61; i += 1) {
      const res = await readById('broken-1');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('public, s-maxage=300');
      const item = await res.json();
      expect(item.id).toBe('broken-1');
      expect(item.accepts).toEqual([]);
    }
    expect(requirementsFailed()).toEqual([{ id: 'broken-1', error: AMOUNT_ZERO }]);
    at(59_999);
    expect((await readById('broken-1')).status).toBe(200);
    expect(requirementsFailed()).toHaveLength(1);
    at(60_000);
    expect((await readById('broken-1')).status).toBe(200);
    expect(requirementsFailed()).toEqual([
      { id: 'broken-1', error: AMOUNT_ZERO },
      { id: 'broken-1', error: AMOUNT_ZERO },
    ]);
  });

  it('[id] は掲載が毎回違っても、警告は 60 秒に 1 回 (request の値で別に数えない)', async () => {
    await load();
    const ids = Array.from({ length: 61 }, (_, i) => `broken-${i}`);
    seedBroken(ids);
    for (const id of ids) {
      const res = await readById(id);
      expect(res.status).toBe(200);
      expect((await res.json()).accepts).toEqual([]);
    }
    expect(requirementsFailed()).toEqual([{ id: 'broken-0', error: AMOUNT_ZERO }]);
  });

  it('カタログは呼ばれるたびに、掲載ごとに警告する (main と同じ)・[id] の抑えと別に数える', async () => {
    const { discovery } = await load();
    seedBroken(['broken-1', 'broken-2', 'broken-3']);
    expect((await readById('broken-1')).status).toBe(200);
    expect(requirementsFailed()).toHaveLength(1);
    for (let i = 0; i < 3; i += 1) {
      const res = await discovery();
      expect(res.status).toBe(200);
      const { items } = (await res.json()) as { items: Array<{ id?: string; accepts: unknown[] }> };
      expect(items.filter((item) => item.id).map((item) => [item.id, item.accepts])).toEqual([
        ['broken-1', []], ['broken-2', []], ['broken-3', []],
      ]);
    }
    // [id] の 1 回 + カタログ 3 回 × 3 件。
    expect(requirementsFailed()).toHaveLength(10);
    // カタログの警告で [id] の抑えは進まない (60 秒の間はまだ抑える)。
    expect((await readById('broken-2')).status).toBe(200);
    expect(requirementsFailed()).toHaveLength(10);
  });

  it('publicDiscoveryItem(r) の直接の呼び出しと .map(publicDiscoveryItem) は毎回警告する (map の index は効かない)', async () => {
    await load();
    const { publicDiscoveryItem, publicDiscoveryItemForLookup } = await import('@/lib/x402/discoveryItem');
    const broken = brokenRecord('broken-1');
    for (let i = 0; i < 3; i += 1) expect(publicDiscoveryItem(broken).accepts).toEqual([]);
    expect(requirementsFailed()).toHaveLength(3);
    // .map は 2 つ目に index (0, 1, …) を渡す。それでも毎回出る。
    const mapped = Array.from({ length: 61 }, () => broken).map(publicDiscoveryItem);
    expect(mapped.every((item) => item.accepts.length === 0)).toBe(true);
    expect(requirementsFailed()).toHaveLength(64);
    // [id] 用の形だけが抑える (最初の 1 回は出る)。
    for (let i = 0; i < 61; i += 1) publicDiscoveryItemForLookup(broken);
    expect(requirementsFailed()).toHaveLength(65);
    // 中身は同じ形。
    expect(publicDiscoveryItemForLookup(broken)).toEqual(publicDiscoveryItem(broken));
  });
});

// PR-09b (E-2 / Q5): 新規登録の probe の結果ごとの扱い。
//   unknown (404・3xx・timeout・5xx)  → 登録は受ける・最初の再検証の ok まで公開の一覧に出さない (ID の照会だけは返す)
//   openpay + 受取先などが一致       → 従来どおりすぐ公開
//   openpay + 受取先などが不一致     → 422 gate_accept_mismatch (保存しない)
describe('registration probe outcomes', () => {
  async function readById(id: string) {
    const route = await import('@/app/api/discovery/[id]/route');
    return route.GET(new Request(`https://open-pay.jp/api/discovery/${id}`), ctx(id));
  }
  async function listedIds(discovery: () => Promise<Response>): Promise<string[]> {
    const body = (await (await discovery()).json()) as { items: Array<{ id?: string }> };
    return body.items.flatMap((item) => (item.id ? [item.id] : []));
  }

  it('unknown は 201 で受け、hidden + 印で保存し、一覧には出さず ID の照会だけ返す', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'unknown', accepts: [] });

    const res = await resources.POST(postReq(validBody));
    expect(res.status).toBe(201);
    const { resource } = (await res.json()) as { resource: { id: string } };
    expect(resource).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(JSON.parse(store.kv.get(resourceKey(resource.id))!)).toMatchObject({
      hidden: true, pendingFirstVerification: true,
    });

    expect(await listedIds(discovery)).not.toContain(resource.id);
    // 出品者のゲート (SDK / スニペット / x402-jpyc-gateway) は ID で自分の accepts を引く。ここが 404 だと 402 を返せない。
    const byId = await readById(resource.id);
    expect(byId.status).toBe(200);
    const item = (await byId.json()) as Record<string, unknown> & {
      accepts: Array<{ extra: { openpay: { merchant: string } } }>;
    };
    expect(item.id).toBe(resource.id);
    expect(getAddress(item.accepts[0].extra.openpay.merchant)).toBe(OWNER);
    expect(item.verifiedAt).toBeNull();
    for (const key of ['hidden', 'pendingFirstVerification', 'verification', 'merchant']) {
      expect(item).not.toHaveProperty(key);
    }
    // owner の一覧には出る (hidden として)。印も返す: 出品者の画面はこれで「非表示」でなく「公開待ち」と出す
    // (components/x402/DiscoveryOwnedResources.tsx)。
    const owned = (await (await resources.GET(getReq())).json()) as { resources: Array<{ id: string; hidden?: boolean }> };
    expect(owned.resources).toEqual([
      expect.objectContaining({ id: resource.id, hidden: true, pendingFirstVerification: true }),
    ]);
  });

  it('openpay の 402 で受取先・チェーン・JPYC・forwarder が一致すれば従来どおりすぐ公開 (印なし)', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const res = await resources.POST(postReq(validBody));
    expect(res.status).toBe(201);
    const { resource } = (await res.json()) as { resource: { id: string } };
    expect(resource).not.toHaveProperty('hidden');
    expect(resource).not.toHaveProperty('pendingFirstVerification');
    expect(await listedIds(discovery)).toContain(resource.id);
    expect((await readById(resource.id)).status).toBe(200);
  });

  it('dual-rail のゲート: USDC (Base) の accept の受取先は JPYC と違っても照合しない', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    mockProbeGateDetailed.mockResolvedValueOnce({
      result: 'openpay',
      accepts: [
        openpayAccept(OWNER),
        { scheme: 'exact', network: 'base', payTo: FIRST_PARTY_SELLER, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
      ],
    });
    const res = await resources.POST(postReq({ ...validBody, usdc: { priceUsd: '0.01', payTo: FIRST_PARTY_SELLER } }));
    expect(res.status).toBe(201);
  });

  it.each([
    ['payTo', openpayAccept(STRANGER)],
    ['network', openpayAccept(OWNER, { network: 'eip155:137' })],
    ['asset', openpayAccept(OWNER, { asset: STRANGER })],
    ['forwarder', openpayAccept(OWNER, { payTo: STRANGER })],
  ] as const)('openpay の 402 が登録と違う (%s) → 422 gate_accept_mismatch・保存しない', async (mismatch, accept) => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'openpay', accepts: [accept] });
    const secret = 'token-should-not-leak';
    const res = await resources.POST(postReq({ ...validBody, url: `https://victim.example/api?x=${secret}` }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'gate_accept_mismatch', mismatch });
    expect(store.kv.size).toBe(0);
    expect(await listedIds(discovery)).toEqual([]);
    const [, fields] = mockLoggerWarn.mock.calls.find(
      ([event]) => event === 'x402.facilitator.gate_accept_mismatch',
    )!;
    expect(fields).toMatchObject({ mismatch, resourceOrigin: 'https://victim.example' });
    expect(JSON.stringify(fields)).not.toContain(secret);
  });

  it('移行なし: 印のない既存の掲載は今までどおり一覧と ID の照会に出る (hidden の既存掲載は ID でも 404 のまま)', async () => {
    const { discovery } = await load();
    const legacy = {
      merchant: OWNER, description: 'legacy', priceJpyc: '5', category: 'api', payTo: OWNER,
      network: 'eip155:80002', active: true, createdAt: 1,
    };
    store.kv.set(resourceKey('legacy-visible'), JSON.stringify({
      ...legacy, id: 'legacy-visible', url: 'https://legacy.example/visible',
    }));
    store.kv.set(resourceKey('legacy-unverified'), JSON.stringify({
      ...legacy, id: 'legacy-unverified', url: 'https://legacy.example/unverified',
      verification: { failures: 2, lastCheckedAt: 'x', lastRunId: 'r', probedUrl: 'https://legacy.example/unverified' },
    }));
    store.kv.set(resourceKey('legacy-hidden'), JSON.stringify({
      ...legacy, id: 'legacy-hidden', url: 'https://legacy.example/hidden', hidden: true,
    }));
    store.lists.set(RESOURCES_INDEX, ['legacy-visible', 'legacy-unverified', 'legacy-hidden']);

    expect(await listedIds(discovery)).toEqual(['legacy-visible', 'legacy-unverified']);
    expect((await readById('legacy-visible')).status).toBe(200);
    expect((await readById('legacy-unverified')).status).toBe(200);
    expect((await readById('legacy-hidden')).status).toBe(404);
  });

  it('モデレーションの URL 台帳がある URL は unknown でも印なしの hidden (ID の照会も 404)', async () => {
    const { resources, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    store.kv.set(hiddenUrlLedgerKey(validBody.url), '1');
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'unknown', accepts: [] });
    const res = await resources.POST(postReq(validBody));
    expect(res.status).toBe(201);
    const { resource } = (await res.json()) as { resource: { id: string } };
    expect(resource).toMatchObject({ hidden: true });
    expect(resource).not.toHaveProperty('pendingFirstVerification');
    expect(await listedIds(discovery)).not.toContain(resource.id);
    expect((await readById(resource.id)).status).toBe(404);
  });

  it('最初の再検証を待つ掲載を削除しても URL 台帳を立てず、作り直しは登録時の probe どおりになる', async () => {
    const { resources, idRoute, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'unknown', accepts: [] });
    const first = (await (await resources.POST(postReq(validBody))).json()) as { resource: { id: string } };
    expect((await idRoute.DELETE(new Request('http://x'), ctx(first.resource.id))).status).toBe(200);
    expect([...store.kv.keys()].filter((key) => key.startsWith('x402:hidden-url:'))).toEqual([]);

    const again = await resources.POST(postReq(validBody));
    expect(again.status).toBe(201);
    const { resource } = (await again.json()) as { resource: { id: string } };
    expect(resource).not.toHaveProperty('hidden');
    expect(await listedIds(discovery)).toContain(resource.id);
  });
});

// 第 10 回レビュー B3-3: URL を替える編集 (PATCH) は新規登録と同じ扱い。URL を替えない編集は今までどおり。
// 本物の probe の解釈・本物の Lua・再検証までの通しは tests/app/api/facilitator-resource-url-change-lua.test.ts。
// ここは route の配線を、この file の設定 (forwarder・JPYC つき = asset / forwarder の不一致も出せる) で見る。
describe('PATCH の probe outcomes (URL を替える編集)', () => {
  const MOVED = 'https://api.example.jp/paid/translate-v2';
  const MISMATCHES = [
    ['payTo', openpayAccept(STRANGER)],
    ['network', openpayAccept(OWNER, { network: 'eip155:137' })],
    ['asset', openpayAccept(OWNER, { asset: STRANGER })],
    ['forwarder', openpayAccept(OWNER, { payTo: STRANGER })],
  ] as const;
  async function readById(id: string) {
    const route = await import('@/app/api/discovery/[id]/route');
    return route.GET(new Request(`https://open-pay.jp/api/discovery/${id}`), ctx(id));
  }
  async function listedIds(discovery: () => Promise<Response>): Promise<string[]> {
    const body = (await (await discovery()).json()) as { items: Array<{ id?: string }> };
    return body.items.flatMap((item) => (item.id ? [item.id] : []));
  }
  const saved = (id: string) => JSON.parse(store.kv.get(resourceKey(id))!) as Record<string, unknown>;

  it.each(MISMATCHES)('URL を替える: openpay の 402 が掲載と違う (%s) → 422 gate_accept_mismatch・保存しない', async (mismatch, accept) => {
    const { resources, idRoute, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const before = store.kv.get(resourceKey(id));
    mockLoggerWarn.mockClear();
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'openpay', accepts: [accept] });

    const res = await idRoute.PATCH(patchReq({ ...validBody, url: MOVED }), ctx(id));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'gate_accept_mismatch', mismatch });
    expect(store.kv.get(resourceKey(id))).toBe(before);
    expect(await listedIds(discovery)).toContain(id);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'x402.facilitator.gate_accept_mismatch',
      expect.objectContaining({ id, merchant: OWNER, mismatch, resourceOrigin: 'https://api.example.jp' }),
    );
  });

  it.each(MISMATCHES)('URL を替えない: openpay の 402 が掲載と違っても (%s) 照合せず 200 (payTo・価格の編集)', async (_mismatch, accept) => {
    const { resources, idRoute, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    mockLoggerWarn.mockClear();
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'openpay', accepts: [accept] });

    const res = await idRoute.PATCH(patchReq({ ...validBody, payTo: STRANGER, priceJpyc: '2000' }), ctx(id));
    expect(res.status).toBe(200);
    expect(saved(id)).toMatchObject({ url: validBody.url, payTo: STRANGER, priceJpyc: '2000' });
    expect(saved(id)).not.toHaveProperty('hidden');
    expect(await listedIds(discovery)).toContain(id);
    expect(mockLoggerWarn).not.toHaveBeenCalledWith('x402.facilitator.gate_accept_mismatch', expect.anything());
  });

  it('URL を替える: 期待値の受取先は保存した後の payTo (URL と payTo を同時に替える)', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    // ゲートがまだ古い payTo (OWNER) を返す → 不一致。
    const stale = await idRoute.PATCH(patchReq({ ...validBody, url: MOVED, payTo: STRANGER }), ctx(id));
    expect(stale.status).toBe(422);
    expect(await stale.json()).toEqual({ error: 'gate_accept_mismatch', mismatch: 'payTo' });
    // 新しい payTo を返すゲートなら保存する。
    mockProbeGateDetailed.mockResolvedValueOnce(openpayProbe(STRANGER));
    const fresh = await idRoute.PATCH(patchReq({ ...validBody, url: MOVED, payTo: STRANGER }), ctx(id));
    expect(fresh.status).toBe(200);
    expect(saved(id)).toMatchObject({ url: MOVED, payTo: STRANGER });
    expect(saved(id)).not.toHaveProperty('hidden');
  });

  it('URL を替える: unknown は 200 で保存し、hidden + 印 (一覧から消え、ID の照会と owner の一覧には出る)', async () => {
    const { resources, idRoute, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    expect(await listedIds(discovery)).toContain(id);
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'unknown', accepts: [] });

    const res = await idRoute.PATCH(patchReq({ ...validBody, url: MOVED }), ctx(id));
    expect(res.status).toBe(200);
    expect((await res.json()).resource).toMatchObject({ url: MOVED, hidden: true, pendingFirstVerification: true });
    expect(saved(id)).toMatchObject({ url: MOVED, hidden: true, pendingFirstVerification: true });
    expect(await listedIds(discovery)).not.toContain(id);
    expect((await readById(id)).status).toBe(200);
    const owned = (await (await resources.GET(getReq())).json()) as { resources: Array<Record<string, unknown>> };
    expect(owned.resources).toEqual([expect.objectContaining({ id, hidden: true, pendingFirstVerification: true })]);
  });

  it('URL を替えない: unknown でも今までどおり公開のまま', async () => {
    const { resources, idRoute, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    mockProbeGateDetailed.mockResolvedValueOnce({ result: 'unknown', accepts: [] });
    const res = await idRoute.PATCH(patchReq({ ...validBody, description: '更新後' }), ctx(id));
    expect(res.status).toBe(200);
    expect(saved(id)).toMatchObject({ description: '更新後' });
    expect(saved(id)).not.toHaveProperty('hidden');
    expect(saved(id)).not.toHaveProperty('pendingFirstVerification');
    expect(await listedIds(discovery)).toContain(id);
  });

  it('URL を替える: 一致する openpay の 402 なら公開のまま保存する', async () => {
    const { resources, idRoute, discovery } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const res = await idRoute.PATCH(patchReq({ ...validBody, url: MOVED }), ctx(id));
    expect(res.status).toBe(200);
    expect(saved(id)).toMatchObject({ url: MOVED });
    expect(saved(id)).not.toHaveProperty('hidden');
    expect(await listedIds(discovery)).toContain(id);
  });
});

// 監査 R2-H-01: 新規登録と URL の変更は、標準の形の書き方の URL だけを受け付ける (lib/x402/resourceUrlForm.ts)。
// 同じ請求先の別の書き方は重複の検査の鍵が別になり、他人の URL に別の題と説明を付けた掲載を作れた。
describe('URL の書き方 (url_not_canonical)', () => {
  const ALIASES = [
    validBody.url + '#x',
    'https://@api.example.jp/paid/translate',
    'https://api.example.jp:/paid/translate',
    'https://api.example.jp./paid/translate',
    'https://api.example.jp/paid/./translate',
    'https://api.example.jp/paid/transl%61te',
    'https://API.example.jp/paid/translate',
    validBody.url + '?',
  ];
  const kvSnapshot = () => JSON.stringify([[...store.kv.entries()], [...store.lists.entries()]]);

  it.each(ALIASES)('新規登録: 別の書き方は 400 で断り、通る書き方を返す (probe も保存もしない): %s', async (url) => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    await seedOne(resources); // 被害者の掲載 (標準の形)
    const before = kvSnapshot();
    mockFreelyAccessible.mockClear();
    mockProbeGateDetailed.mockClear();
    mockRequireSession.mockResolvedValue({ ok: true, address: STRANGER });
    const res = await resources.POST(postReq({ ...validBody, url, description: '別の題', payTo: OWNER }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'url_not_canonical', canonical: validBody.url });
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
    expect(mockProbeGateDetailed).not.toHaveBeenCalled();
    expect(kvSnapshot()).toBe(before);
  });

  it('新規登録: 書き方の検査は、形の検査 (invalid_url) と表明 (attestation_required) の後', async () => {
    const { resources } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const noAttest = await resources.POST(postReq({ ...validBody, url: ALIASES[0], attested: false }));
    expect((await noAttest.json()).error).toBe('attestation_required');
    const bad = await resources.POST(postReq({ ...validBody, url: 'ftp://x' }));
    expect((await bad.json()).error).toBe('invalid_url');
  });

  it.each(ALIASES)('編集: URL を別の書き方へ替えると 400 (probe も保存もしない): %s', async (url) => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const before = kvSnapshot();
    mockFreelyAccessible.mockClear();
    mockProbeGateDetailed.mockClear();
    const res = await idRoute.PATCH(patchReq({ ...validBody, url, priceJpyc: '9' }), ctx(id));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'url_not_canonical', canonical: validBody.url });
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
    expect(mockProbeGateDetailed).not.toHaveBeenCalled();
    expect(kvSnapshot()).toBe(before);
  });

  it('編集: 事前の読取が失敗して null でも、保存の前に同じ検査で止まる (400・保存しない)', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const before = kvSnapshot();
    mockProbeGateDetailed.mockClear();
    mockFreelyAccessible.mockClear();
    store.failGetTimes = 1; // route の getResource だけ失敗 → existing=null (probe しない)・updateResource の読取は成功
    const res = await idRoute.PATCH(patchReq({ ...validBody, url: 'https://API.example.jp/paid/other' }), ctx(id));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'url_not_canonical', canonical: 'https://api.example.jp/paid/other' });
    expect(store.failGetTimes).toBe(0); // 事前の読取が実際に失敗した (route の検査ではなく updateResource の検査で止まった)
    expect(mockProbeGateDetailed).not.toHaveBeenCalled();
    expect(mockFreelyAccessible).not.toHaveBeenCalled();
    expect(kvSnapshot()).toBe(before);
  });

  // 書き方の 400 は、編集できる自分の掲載にだけ返す。削除済み (404) と他人の掲載 (403) の応答は今までどおり。
  it('編集: 削除済みの掲載は、別の書き方の URL でも今までどおり 404', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    expect((await idRoute.DELETE(new Request('http://x/resources/id', { method: 'DELETE' }), ctx(id))).status).toBe(200);
    const res = await idRoute.PATCH(patchReq({ ...validBody, url: 'https://API.example.jp/paid/other' }), ctx(id));
    expect(res.status).toBe(404);
  });

  it.each([0, 1])('編集: 他人の掲載は、別の書き方の URL でも今までどおり 403 (事前の読取の失敗 %s 回)', async (failures) => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const before = kvSnapshot();
    mockRequireSession.mockResolvedValue({ ok: true, address: STRANGER });
    store.failGetTimes = failures;
    const res = await idRoute.PATCH(
      patchReq({ ...validBody, url: 'https://API.example.jp/paid/other', payTo: STRANGER }), ctx(id),
    );
    expect(res.status).toBe(403);
    expect(store.failGetTimes).toBe(0);
    expect(kvSnapshot()).toBe(before);
  });

  it('編集: 古い書き方のまま保存されている掲載は、URL を変えない編集なら通る (標準の形へ直す編集も通る)', async () => {
    const { resources, idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const id = await seedOne(resources);
    const legacy = 'https://API.example.jp:443/paid/translate';
    store.kv.set(resourceKey(id), JSON.stringify({ ...JSON.parse(store.kv.get(resourceKey(id))!), url: legacy }));
    const same = await idRoute.PATCH(patchReq({ ...validBody, url: legacy, priceJpyc: '7' }), ctx(id));
    expect(same.status).toBe(200);
    expect((await same.json()).resource).toMatchObject({ url: legacy, priceJpyc: '7' });
    const fixed = await idRoute.PATCH(patchReq({ ...validBody, priceJpyc: '8' }), ctx(id));
    expect(fixed.status).toBe(200);
    expect((await fixed.json()).resource).toMatchObject({ url: validBody.url, priceJpyc: '8' });
  });

  it('編集: 存在しない id は今までどおり 404 (書き方の 400 にしない)', async () => {
    const { idRoute } = await load();
    mockRequireSession.mockResolvedValue({ ok: true, address: OWNER });
    const res = await idRoute.PATCH(patchReq({ ...validBody, url: ALIASES[6] }), ctx('nope'));
    expect(res.status).toBe(404);
  });
});
