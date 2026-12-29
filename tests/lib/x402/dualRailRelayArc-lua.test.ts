// @vitest-environment node
// dual-rail リレーの Arc (Circle Gateway) 面の unit テスト。
// 検証の柱: (1) Arc はリレーの flag・Arc rail・出品者のオプトインが揃ったときだけ出て、既存 4 フィールドは
// Arc の有無で変わらない、(2) Arc の受取先は出品者の usdc.payTo、(3) pin の形で rail を決め、復号した rail と
// 食い違えば 409、(4) Arc は Circle Gateway へ (CDP は呼ばない)・掲載メタは送らない、(5) 使用済み署名の
// 使い回しを KV の印で止める (fail-open)。印は lib/kv.ts の実装ごと fake Upstash (本物の Lua) に繋ぐ。

import { afterAll, describe, it, expect, beforeEach, vi } from 'vitest';
import { getAddress } from 'viem';
import { logger } from '@/lib/logger';
import { closeRedisLuaEngine, createFakeRedisStore, fakeUpstashFetch, type FakeRedisStore } from '@/tests/_helpers/redisLua';

const state = vi.hoisted(() => ({
  flags: {
    enableX402DualRail: true,
    enableX402Facilitator: true,
    enableX402DualRailArc: true,
  },
  arcEnabled: true,
  resource: null as unknown,
  bazaarRead: { ok: true, meta: null } as unknown,
  kvDown: false,
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...mod,
    env: new Proxy(mod.env, {
      get: (t, p) =>
        p in state.flags
          ? state.flags[p as keyof typeof state.flags]
          : (t as Record<string | symbol, unknown>)[p],
    }),
  };
});

vi.mock('@/lib/x402/config', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/x402/config')>();
  return {
    ...mod,
    x402Config: {
      network: 'base',
      payTo: '0x00000000000000000000000000000000000000FE',
      testMode: false,
      vanillaFacilitator: { url: 'https://cdp.example', cdpAuth: { keyId: 'k', keySecret: 's' } },
      get arcGateway() {
        return state.arcEnabled
          ? {
              enabled: true,
              chainId: 5042,
              caip2: 'eip155:5042',
              usdc: '0x3600000000000000000000000000000000000000',
              gatewayWallet: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE',
              url: 'https://gateway.example',
              payTo: '0x00000000000000000000000000000000000000FE',
            }
          : { enabled: false };
      },
    },
  };
});

vi.mock('@/lib/x402/cdpJwt', () => ({ generateCdpJwt: () => 'test-jwt' }));

const ledger = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/lib/x402/settleLedger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/settleLedger')>()),
  recordSettleLedgerAfterResponse: ledger.record,
}));

vi.mock('@/lib/x402/registry', () => ({
  getResource: vi.fn(async () => state.resource),
}));

// requirements は掲載と Bazaar のメタを 1 回で読む。verify / settle の readBazaarMeta は実物 (fake Upstash)。
vi.mock('@/lib/x402/bazaarMeta', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/bazaarMeta')>()),
  readResourceWithBazaarMeta: vi.fn(async () => ({ resource: state.resource, bazaarRead: state.bazaarRead })),
}));

vi.mock('@/lib/relay/relayGuards', () => ({
  checkIpRateLimit: vi.fn(async () => true),
}));

import {
  handleDualRailRelay,
  handleDualRailRequirements,
} from '@/lib/x402/dualRailRelay';
import {
  arcMarkIdentity,
  beginArcSettle,
  releaseArcSettling,
  type ArcMarkIdentity,
} from '@/lib/x402/relayArcMarks';
import { PAYMENT_REQUIRED_HEADER_MAX } from '@/lib/x402/bazaarMeta';
import type { PaymentRequirementsV2 } from '@/lib/x402/v2';

const SELLER = getAddress('0x1111111111111111111111111111111111111111');
const SELLER_USDC = getAddress('0x2222222222222222222222222222222222222222');
const BUYER = getAddress('0x3333333333333333333333333333333333333333');
const NONCE = `0x${'ab'.repeat(32)}`;

function record(usdcOver: Record<string, unknown> = { arc: true }) {
  return {
    id: 'res-1',
    merchant: SELLER,
    url: 'https://seller.example/api/data',
    description: 'Seller paid data API',
    priceJpyc: '10',
    category: 'api',
    payTo: SELLER,
    network: 'eip155:137',
    active: true,
    createdAt: 1,
    usdc: { payTo: SELLER_USDC, priceUsd: '0.005', serviceName: 'Seller Data', ...usdcOver },
  };
}

function reqGet(): Request {
  return new Request('https://open-pay.jp/api/x402/relay/requirements?resourceId=res-1');
}

function post(path: 'verify' | 'settle', body: unknown): Request {
  return new Request(`https://open-pay.jp/api/x402/relay/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

type Requirements = {
  resourceId: string;
  v1Accepts: Record<string, unknown>;
  v2Accept: Record<string, unknown>;
  paymentRequiredHeader: string;
  arc?: { v2Accept: Record<string, unknown>; paymentRequiredHeader: string };
};

async function requirements(): Promise<Requirements> {
  const res = await handleDualRailRequirements(reqGet());
  expect(res.status).toBe(200);
  return (await res.json()) as Requirements;
}

function decodeHeader(value: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Record<string, unknown>;
}

const SIGNATURE = `0x${'cd'.repeat(32)}${'22'.repeat(32)}1b`;
const OTHER_SIGNATURE = `0x${'ee'.repeat(32)}${'22'.repeat(32)}1b`;

function signatureHeader(
  accepted: unknown,
  authorization: Record<string, unknown> = {},
  signature = SIGNATURE,
): string {
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepted,
      payload: {
        authorization: { from: BUYER, to: SELLER_USDC, value: '5000', nonce: NONCE, ...authorization },
        signature,
      },
    }),
    'utf8',
  ).toString('base64');
}

const fetchMock = vi.fn();
let store: FakeRedisStore;
const upstash = (url: string | URL | Request, init?: RequestInit) =>
  state.kvDown
    ? Promise.resolve(new Response('down', { status: 503 }))
    : fakeUpstashFetch(store)(url, init);

function replies(...bodies: Array<[number, unknown]>) {
  for (const [status, body] of bodies) {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
    );
  }
}

function ampleBalance(init?: RequestInit): Response {
  const { sources } = JSON.parse(String(init?.body)) as { sources: [{ domain: number; depositor: string }] };
  return Response.json({ token: 'USDC', balances: [{ ...sources[0], balance: '1000', pendingBatch: '0' }] });
}

function urlsCalled(): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url));
}

function markKeys(): string[] {
  return [...store.strings.keys()].filter((key) => key.startsWith('x402:relay:arc:'));
}

beforeEach(() => {
  vi.clearAllMocks();
  state.flags.enableX402DualRail = true;
  state.flags.enableX402Facilitator = true;
  state.flags.enableX402DualRailArc = true;
  state.arcEnabled = true;
  state.resource = record();
  state.bazaarRead = { ok: true, meta: null };
  state.kvDown = false;
  store = createFakeRedisStore(1_790_000_000_000);
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-only');
  fetchMock.mockReset();
  ledger.record.mockReset();
  vi.stubGlobal('fetch', vi.fn((url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith('https://redis.example')) return upstash(url, init);
    // 残高の確認 (lib/x402/arcFunds.ts) には、いつも足りる残高を返す。残高の判定は arcFunds-lua.test.ts で確かめる。
    if (String(url) === 'https://gateway.example/v1/balances') return Promise.resolve(ampleBalance(init));
    return fetchMock(url, init);
  }));
});

afterAll(closeRedisLuaEngine);

describe('requirements: Arc face', () => {
  it('adds an Arc face paid to the seller USDC address, without changing the existing fields', async () => {
    const withArc = await requirements();
    state.resource = record({});
    const withoutArc = await requirements();

    expect(withArc.arc).toBeDefined();
    const { arc, ...existing } = withArc;
    expect(JSON.stringify(existing)).toBe(JSON.stringify(withoutArc));
    expect(withoutArc.arc).toBeUndefined();

    expect(arc!.v2Accept).toEqual({
      scheme: 'exact',
      network: 'eip155:5042',
      amount: '5000',
      asset: '0x3600000000000000000000000000000000000000',
      payTo: SELLER_USDC,
      maxTimeoutSeconds: 604_900,
      extra: {
        name: 'GatewayWalletBatched',
        version: '1',
        verifyingContract: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE',
      },
    });
  });

  it('ships a complete Base + Arc header that matches the Base header apart from accepts', async () => {
    const r = await requirements();
    const base = decodeHeader(r.paymentRequiredHeader);
    const combined = decodeHeader(r.arc!.paymentRequiredHeader);

    expect(combined.accepts).toEqual([r.v2Accept, r.arc!.v2Accept]);
    const { accepts: _a, ...combinedRest } = combined;
    const { accepts: _b, ...baseRest } = base;
    expect(combinedRest).toEqual(baseRest);
    expect(base.accepts).toEqual([r.v2Accept]);
  });

  // The gateway drops the Arc face when the two headers differ apart from accepts, so the registered
  // metadata must be kept or left out of both together, even when only the longer Arc header is over.
  it('puts the registered Bazaar metadata in both headers, or in neither', async () => {
    const plain = await requirements();
    const example = (n: number) => ({ text: 'a'.repeat(n) });
    const withExample = async (n: number) => {
      state.bazaarRead = {
        ok: true,
        meta: { discoverable: true, description: 'Bazaar text', tags: ['web'], output: { example: example(n) }, updatedAt: 1 },
      };
      const r = await requirements();
      const base = decodeHeader(r.paymentRequiredHeader) as Record<string, any>;
      const arc = decodeHeader(r.arc!.paymentRequiredHeader) as Record<string, any>;
      const { accepts: _a, ...arcRest } = arc;
      const { accepts: _b, ...baseRest } = base;
      expect(arcRest).toEqual(baseRest);
      return { r, base };
    };

    const small = await withExample(10);
    expect(small.base.resource).toMatchObject({ description: 'Bazaar text', tags: ['web'] });
    expect(small.base.extensions.bazaar.info.output).toEqual({ type: 'json', example: example(10) });
    const arcExtra = small.r.arc!.paymentRequiredHeader.length - small.r.paymentRequiredHeader.length;
    expect(arcExtra).toBeGreaterThan(100);

    // Base alone would still fit here; the Arc header would not.
    const room = PAYMENT_REQUIRED_HEADER_MAX - small.r.paymentRequiredHeader.length - Math.floor(arcExtra / 2);
    const between = await withExample(10 + Math.floor((room * 3) / 4));
    expect(between.r).toEqual(plain);
  });

  it.each([
    ['the relay Arc flag is off', () => { state.flags.enableX402DualRailArc = false; }],
    ['the Arc rail is disabled', () => { state.arcEnabled = false; }],
    ['the seller has not opted in', () => { state.resource = record({}); }],
    ['the opt-in is not literally true', () => { state.resource = record({ arc: 'true' }); }],
  ])('omits the Arc face when %s', async (_, arrange) => {
    arrange();
    expect((await requirements()).arc).toBeUndefined();
  });
});

describe('verify / settle: Arc rail', () => {
  it('relays an Arc payment to Circle Gateway, not CDP, without listing metadata', async () => {
    const { arc } = await requirements();
    replies([200, { isValid: true, payer: BUYER }]);

    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentSignatureHeader: signatureHeader(arc!.v2Accept) }),
      'verify',
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isValid: true, payer: BUYER });
    expect(urlsCalled()).toEqual(['https://gateway.example/v1/x402/verify']);
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as Record<string, any>;
    expect(sent.paymentRequirements).toEqual(arc!.v2Accept);
    expect(sent.paymentPayload.accepted).toEqual(arc!.v2Accept);
    expect(sent.paymentPayload.resource).toEqual({
      url: 'https://seller.example/api/data',
      description: 'Seller paid data API',
      mimeType: 'application/json',
    });
    expect(sent.paymentPayload.extensions).toBeUndefined();
    expect(fetchMock.mock.calls[0][1].headers.authorization).toBeUndefined();
  });

  it('keeps Base payments on CDP while the Arc face is on', async () => {
    const r = await requirements();
    replies([200, { isValid: true }]);

    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentSignatureHeader: signatureHeader(r.v2Accept) }),
      'verify',
    );

    expect(res.status).toBe(200);
    expect(urlsCalled()).toEqual(['https://cdp.example/verify']);
  });

  it('never treats a v1 X-PAYMENT as Arc', async () => {
    const v1 = Buffer.from(
      JSON.stringify({ scheme: 'exact', network: 'eip155:5042', payload: { authorization: {} } }),
    ).toString('base64');
    const res = await handleDualRailRelay(post('verify', { resourceId: 'res-1', paymentHeader: v1 }), 'verify');
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an Arc payment with no readable authorization before calling Gateway', async () => {
    const { arc } = await requirements();
    const res = await handleDualRailRelay(
      post('verify', {
        resourceId: 'res-1',
        paymentSignatureHeader: signatureHeader(arc!.v2Accept, { from: 'not-an-address' }),
      }),
      'verify',
    );
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 400 for an Arc payment when the seller has not opted in', async () => {
    const { arc } = await requirements();
    state.resource = record({});
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentSignatureHeader: signatureHeader(arc!.v2Accept) }),
      'verify',
    );
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fixes the settlement network to the local CAIP-2 in the response and the ledger', async () => {
    const { arc } = await requirements();
    replies([200, { isValid: true }], [200, { success: true, transaction: 'gw-uuid-1', network: 'eip155:1', payer: BUYER }]);
    await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentSignatureHeader: signatureHeader(arc!.v2Accept) }),
      'verify',
    );

    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentSignatureHeader: signatureHeader(arc!.v2Accept) }),
      'settle',
    );

    expect(await res.json()).toEqual({
      success: true,
      transaction: 'gw-uuid-1',
      network: 'eip155:5042',
      payer: BUYER,
    });
    expect(urlsCalled()).toEqual([
      'https://gateway.example/v1/x402/verify',
      'https://gateway.example/v1/x402/settle',
    ]);
    expect(ledger.record).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'usdc-dual-rail',
        network: 'eip155:5042',
        payTo: SELLER_USDC,
        amount: '0.005',
        tx: 'gw-uuid-1',
      }),
    );
  });

  it('returns 503 without a judgment when Gateway fails', async () => {
    const { arc } = await requirements();
    replies([502, { error: 'bad_gateway' }]);
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentSignatureHeader: signatureHeader(arc!.v2Accept) }),
      'verify',
    );
    expect(res.status).toBe(503);
  });
});

describe('pins and rail agreement', () => {
  async function relayWith(pin: unknown, accepted: unknown) {
    return handleDualRailRelay(
      post('verify', {
        resourceId: 'res-1',
        paymentRequirements: pin,
        paymentSignatureHeader: signatureHeader(accepted),
      }),
      'verify',
    );
  }

  it('accepts an Arc pin with an Arc payment', async () => {
    const { arc } = await requirements();
    replies([200, { isValid: true }]);
    const res = await relayWith(arc!.v2Accept, arc!.v2Accept);
    expect(res.status).toBe(200);
    expect(urlsCalled()).toEqual(['https://gateway.example/v1/x402/verify']);
  });

  it('accepts an Arc pin regardless of key order', async () => {
    const { arc } = await requirements();
    replies([200, { isValid: true }]);
    const reordered = Object.fromEntries(Object.entries(arc!.v2Accept).reverse());
    expect((await relayWith(reordered, arc!.v2Accept)).status).toBe(200);
  });

  it.each([
    ['a Base pin with an Arc payment', (r: Requirements) => [r.v1Accepts, r.arc!.v2Accept]],
    ['an Arc pin with a Base payment', (r: Requirements) => [r.arc!.v2Accept, r.v2Accept]],
    ['a stale Arc pin', (r: Requirements) => [{ ...r.arc!.v2Accept, amount: '4000' }, r.arc!.v2Accept]],
    ['an Arc pin with a swapped signing contract', (r: Requirements) => [
      { ...r.arc!.v2Accept, extra: { ...(r.arc!.v2Accept.extra as object), verifyingContract: SELLER } },
      r.arc!.v2Accept,
    ]],
  ])('returns 409 for %s before calling any facilitator', async (_, pick) => {
    const r = await requirements();
    const [pin, accepted] = pick(r);
    const res = await relayWith(pin, accepted);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'requirements_mismatch' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 409 for an Arc pin when the Arc face is off', async () => {
    const { arc } = await requirements();
    state.flags.enableX402DualRailArc = false;
    const res = await relayWith(arc!.v2Accept, arc!.v2Accept);
    expect(res.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps unpinned calls working for both rails (older seller servers)', async () => {
    const r = await requirements();
    replies([200, { isValid: true }], [200, { isValid: true }]);
    const arcRes = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentSignatureHeader: signatureHeader(r.arc!.v2Accept) }),
      'verify',
    );
    const baseRes = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentSignatureHeader: signatureHeader(r.v2Accept, { nonce: `0x${'ef'.repeat(32)}` }) }),
      'verify',
    );
    expect(arcRes.status).toBe(200);
    expect(baseRes.status).toBe(200);
    expect(urlsCalled()).toEqual(['https://gateway.example/v1/x402/verify', 'https://cdp.example/verify']);
  });
});

describe('used-signature marks (Arc only, real Lua)', () => {
  async function verify(header: string) {
    return handleDualRailRelay(post('verify', { resourceId: 'res-1', paymentSignatureHeader: header }), 'verify');
  }
  async function settle(header: string) {
    return handleDualRailRelay(post('settle', { resourceId: 'res-1', paymentSignatureHeader: header }), 'settle');
  }

  it('holds a pending mark for 15 minutes while a payment is in progress', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }], [200, { isValid: true }]);
    expect(await (await verify(header)).json()).toEqual({ isValid: true });
    expect(markKeys()).toHaveLength(1);
    expect(markKeys()[0]).toMatch(/^x402:relay:arc:v1:[0-9a-f]{64}$/);
    expect(store.getTtl(markKeys()[0])).toBe(900);

    expect(await (await verify(header)).json()).toEqual({ isValid: false, invalidReason: 'authorization_in_use' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    store.advance(900_000);
    expect(await (await verify(header)).json()).toEqual({ isValid: true });
  });

  it('answers authorization_already_used for 604900 seconds after a successful settle', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }], [200, { success: true, transaction: 'gw-uuid-2' }]);
    await verify(header);
    await settle(header);
    expect(store.getTtl(markKeys()[0])).toBe(604_900);

    expect(await (await verify(header)).json()).toEqual({ isValid: false, invalidReason: 'authorization_already_used' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('lets only one of two concurrent verifies of the same signature through', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }], [200, { isValid: true }]);
    const [a, b] = await Promise.all([verify(header), verify(header)]);
    const judgments = [await a.json(), await b.json()];
    expect(judgments).toContainEqual({ isValid: true });
    expect(judgments).toContainEqual({ isValid: false, invalidReason: 'authorization_in_use' });
  });

  it('refuses a settle that never went through verify, without calling Gateway', async () => {
    const { arc } = await requirements();
    const res = await settle(signatureHeader(arc!.v2Accept));
    expect(await res.json()).toEqual({ success: false, errorReason: 'authorization_not_verified' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not let a settle with another signature for the same nonce touch the verified mark', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }]);
    await verify(header);

    const forged = await settle(signatureHeader(arc!.v2Accept, {}, OTHER_SIGNATURE));
    expect(await forged.json()).toEqual({ success: false, errorReason: 'authorization_in_use' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await (await verify(header)).json()).toEqual({ isValid: false, invalidReason: 'authorization_in_use' });
  });

  it('lets only one of two concurrent settles of the same signature reach Gateway', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }], [200, { success: true, transaction: 'gw-uuid-4' }]);
    await verify(header);
    const [a, b] = await Promise.all([settle(header), settle(header)]);
    const judgments = [await a.json(), await b.json()];
    expect(judgments).toContainEqual(expect.objectContaining({ success: true }));
    // The loser sees the mark either mid-settle (in use) or after it (already used).
    expect(judgments).toContainEqual({
      success: false,
      errorReason: expect.stringMatching(/^authorization_(in_use|already_used)$/),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('blocks verify while the settle is running at Gateway', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }]);
    await verify(header);
    let releaseSettle!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      releaseSettle = () => resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    }));
    const settling = settle(header);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect(await (await verify(header)).json()).toEqual({ isValid: false, invalidReason: 'authorization_in_use' });
    releaseSettle();
    await settling;
    expect(await (await verify(header)).json()).toEqual({ isValid: false, invalidReason: 'authorization_already_used' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('releases the mark when settle is explicitly declined, so the same signature can be retried', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies(
      [200, { isValid: true }],
      [200, { success: false, errorReason: 'insufficient_balance' }],
      [200, { isValid: true }],
    );
    await verify(header);
    await settle(header);
    expect(markKeys()).toHaveLength(0);
    expect(await (await verify(header)).json()).toEqual({ isValid: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('logs a Gateway outage at verify under the verify name (no money moves)', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { arc } = await requirements();
    replies([500, { error: 'down' }]);
    expect((await verify(signatureHeader(arc!.v2Accept))).status).toBe(503);
    expect(warn.mock.calls.map(([event]) => event)).toEqual(['x402.dualrail.facilitator_unavailable']);
    warn.mockRestore();
  });

  it('logs a verdict of settlement_pending as an unknown outcome, and leaves the response as it is', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }], [200, { success: false, errorReason: 'settlement_pending' }]);
    await verify(header);
    expect(await (await settle(header)).json()).toEqual({ success: false, errorReason: 'settlement_pending' });
    expect(warn.mock.calls).toEqual([
      ['x402.dualrail.settle_unavailable', { action: 'settle', rail: 'arc-gateway', resourceId: 'res-1', error: 'settlement_pending' }],
    ]);
    warn.mockRestore();
  });

  it('pins the mark as settled when Gateway reports nonce_already_used', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }], [200, { success: false, errorReason: 'nonce_already_used' }]);
    await verify(header);
    await settle(header);
    expect(await (await verify(header)).json()).toEqual({ isValid: false, invalidReason: 'authorization_already_used' });
  });

  it.each([
    ['an empty 2xx body', () => replies([200, {}]), 'indeterminate settle judgment'],
    ['a non-boolean success', () => replies([200, { success: 'true' }]), 'indeterminate settle judgment'],
    ['a Gateway outage', () => replies([500, { error: 'down' }]), expect.stringContaining('500')],
  ])('treats %s at settle as possibly settled: 503, the mark stays, and the unknown outcome is logged', async (_, arrange, error) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }]);
    await verify(header);
    arrange();
    expect((await settle(header)).status).toBe(503);
    expect(warn.mock.calls).toEqual([
      ['x402.dualrail.settle_unavailable', { action: 'settle', rail: 'arc-gateway', resourceId: 'res-1', error }],
    ]);
    warn.mockRestore();
    expect(await (await verify(header)).json()).toEqual({ isValid: false, invalidReason: 'authorization_already_used' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails open when KV is unavailable', async () => {
    const { arc } = await requirements();
    state.kvDown = true;
    replies([200, { isValid: true }], [200, { success: true, transaction: 'gw-uuid-3' }]);
    const header = signatureHeader(arc!.v2Accept);
    expect(await (await verify(header)).json()).toEqual({ isValid: true });
    expect((await settle(header)).status).toBe(200);
  });

  it('does not mark Base payments', async () => {
    const r = await requirements();
    replies([200, { isValid: true }]);
    await verify(signatureHeader(r.v2Accept));
    expect(markKeys()).toHaveLength(0);
  });
});

// 全レビュー第 8 回 G-1: 印は verify を通った支払いそのもの (payload・出品・accept) に結び付く。
// 署名・from・nonce は同じで中身だけ変えた settle が、正規の印を進めたり消したりできないこと。
describe('marks are bound to the verified payment (G-1, real Lua)', () => {
  function relay(path: 'verify' | 'settle', header: string, resourceId = 'res-1') {
    return handleDualRailRelay(post(path, { resourceId, paymentSignatureHeader: header }), path);
  }

  function markValue(): Record<string, unknown> {
    const keys = markKeys();
    expect(keys).toHaveLength(1);
    return JSON.parse(store.strings.get(keys[0])!) as Record<string, unknown>;
  }

  /** 正規のヘッダーと同じ key・同じ credential になる支払いの id (旧形式の印を直接置くため)。 */
  function idFor(header: string, accept: Record<string, unknown>): ArcMarkIdentity {
    const id = arcMarkIdentity('eip155:5042', decodeHeader(header).payload, {
      resourceId: 'res-1',
      accept: accept as PaymentRequirementsV2,
    });
    expect(id).not.toBeNull();
    return id!;
  }

  // 同じ署名の compact 形 (EIP-2098): 署名の fingerprint (credential) は正規の署名と同じになる。
  const COMPACT_SIGNATURE = `0x${'cd'.repeat(32)}${'22'.repeat(32)}`;

  it.each([
    ['a raised value', { value: '5001' }, SIGNATURE],
    ['another payee', { to: SELLER }, SIGNATURE],
    ['a stretched validBefore', { validBefore: '99999999999' }, SIGNATURE],
    ['the same nonce in upper case', { nonce: NONCE.replace(/ab/g, 'AB') }, SIGNATURE],
    ['an extra authorization field', { memo: 'x' }, SIGNATURE],
    ['the compact form of the same signature', {}, COMPACT_SIGNATURE],
  ])('keeps the verified mark when a settle with %s is sent (no advance, no release)', async (_, altered, signature) => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    const tampered = signatureHeader(arc!.v2Accept, altered, signature);
    // The same key and credential as the verified payment: only the binding tells them apart.
    expect(idFor(tampered, arc!.v2Accept).key).toBe(idFor(header, arc!.v2Accept).key);
    expect(idFor(tampered, arc!.v2Accept).credential).toBe(idFor(header, arc!.v2Accept).credential);
    // If the tampered settle reached Gateway, Gateway would decline it (and the mark would be released).
    replies(
      [200, { isValid: true }],
      [200, { success: false, errorReason: 'invalid_signature' }],
      [200, { isValid: true }],
    );
    await relay('verify', header);
    const pending = markValue();

    const res = await relay('settle', tampered);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: false, errorReason: 'authorization_in_use' });
    expect(urlsCalled()).toEqual(['https://gateway.example/v1/x402/verify']);
    expect(markValue()).toEqual(pending);
    // The original header cannot run the seller's upstream again.
    expect(await (await relay('verify', header)).json()).toEqual({
      isValid: false,
      invalidReason: 'authorization_in_use',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still settles the verified payment after a tampered settle was refused', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies([200, { isValid: true }], [200, { success: true, transaction: 'gw-uuid-5' }]);
    await relay('verify', header);
    await relay('settle', signatureHeader(arc!.v2Accept, { value: '5001' }));

    const res = await relay('settle', header);

    expect(await res.json()).toEqual({ success: true, transaction: 'gw-uuid-5', network: 'eip155:5042' });
    expect(urlsCalled()).toEqual([
      'https://gateway.example/v1/x402/verify',
      'https://gateway.example/v1/x402/settle',
    ]);
    expect(markValue()).toEqual({ s: 'settled' });
  });

  it.each([
    ['another listing with another price', { priceUsd: '0.01' }],
    ['another listing with the same terms', {}],
  ])('keeps the verified mark when the same signature is settled through %s', async (_, usdcOver) => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies(
      [200, { isValid: true }],
      [200, { success: false, errorReason: 'invalid_amount' }],
      [200, { isValid: true }],
    );
    await relay('verify', header);
    const pending = markValue();

    // The buyer names the other listing's Arc accept in the (unsigned) envelope and settles there.
    state.resource = { ...record({ arc: true, ...usdcOver }), id: 'res-2' };
    const other = await requirements();
    const res = await relay('settle', signatureHeader(other.arc!.v2Accept), 'res-2');

    expect(await res.json()).toEqual({ success: false, errorReason: 'authorization_in_use' });
    expect(urlsCalled()).toEqual(['https://gateway.example/v1/x402/verify']);
    expect(markValue()).toEqual(pending);
    state.resource = record();
    expect(await (await relay('verify', header)).json()).toEqual({
      isValid: false,
      invalidReason: 'authorization_in_use',
    });
  });

  it.each([
    ['a new price', { priceUsd: '0.01' }],
    ['a new payee', { payTo: SELLER }],
  ])('keeps the verified mark when only the listing accept changed (%s) before the settle', async (_, usdcOver) => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    replies(
      [200, { isValid: true }],
      [200, { success: false, errorReason: 'invalid_amount' }],
      [200, { isValid: true }],
    );
    await relay('verify', header);
    const pending = markValue();

    // Same listing id and the same signed payload; only the server-generated accept differs.
    state.resource = record({ arc: true, ...usdcOver });
    const changed = await requirements();
    expect(changed.arc!.v2Accept).not.toEqual(arc!.v2Accept);
    const settleHeader = signatureHeader(changed.arc!.v2Accept);
    expect(decodeHeader(settleHeader).payload).toEqual(decodeHeader(header).payload);
    const res = await relay('settle', settleHeader);

    expect(await res.json()).toEqual({ success: false, errorReason: 'authorization_in_use' });
    expect(urlsCalled()).toEqual(['https://gateway.example/v1/x402/verify']);
    expect(markValue()).toEqual(pending);
    state.resource = record();
    expect(await (await relay('verify', header)).json()).toEqual({
      isValid: false,
      invalidReason: 'authorization_in_use',
    });
  });

  it('writes the binding into the pending and settling marks', async () => {
    const { arc } = await requirements();
    const header = signatureHeader(arc!.v2Accept);
    const id = idFor(header, arc!.v2Accept);
    expect(id.binding).toMatch(/^[0-9a-f]{64}$/);
    replies([200, { isValid: true }]);
    await relay('verify', header);
    expect(markValue()).toEqual({ s: 'pending', c: id.credential, a: id.binding });

    expect(await beginArcSettle(id)).toBe('started');
    expect(markValue()).toEqual({ s: 'settling', c: id.credential, a: id.binding });
  });

  describe('marks written before the binding existed (no `a`)', () => {
    it('advances a legacy pending mark with the verified signature, as before', async () => {
      const { arc } = await requirements();
      const header = signatureHeader(arc!.v2Accept);
      const id = idFor(header, arc!.v2Accept);
      store.strings.set(id.key, JSON.stringify({ s: 'pending', c: id.credential }));
      store.setTtl(id.key, 600);
      replies([200, { success: true, transaction: 'gw-uuid-6' }]);

      const res = await relay('settle', header);

      expect(await res.json()).toEqual({ success: true, transaction: 'gw-uuid-6', network: 'eip155:5042' });
      expect(urlsCalled()).toEqual(['https://gateway.example/v1/x402/settle']);
      expect(markValue()).toEqual({ s: 'settled' });
    });

    it('releases a legacy pending mark after an explicit decline, as before', async () => {
      const { arc } = await requirements();
      const header = signatureHeader(arc!.v2Accept);
      const id = idFor(header, arc!.v2Accept);
      store.strings.set(id.key, JSON.stringify({ s: 'pending', c: id.credential }));
      store.setTtl(id.key, 600);
      replies([200, { success: false, errorReason: 'insufficient_balance' }]);

      await relay('settle', header);

      expect(markKeys()).toHaveLength(0);
    });

    it('releases a legacy settling mark with the same signature, as before', async () => {
      const { arc } = await requirements();
      const id = idFor(signatureHeader(arc!.v2Accept), arc!.v2Accept);
      store.strings.set(id.key, JSON.stringify({ s: 'settling', c: id.credential }));
      store.setTtl(id.key, 600);

      await releaseArcSettling(id);

      expect(markKeys()).toHaveLength(0);
    });
  });

  it('does not advance a bound pending mark for another binding', async () => {
    const { arc } = await requirements();
    const id = idFor(signatureHeader(arc!.v2Accept), arc!.v2Accept);
    const mark = JSON.stringify({ s: 'pending', c: id.credential, a: id.binding });
    store.strings.set(id.key, mark);
    store.setTtl(id.key, 600);

    expect(await beginArcSettle({ ...id, binding: 'f'.repeat(64) })).toBe('in_use');

    expect(store.strings.get(id.key)).toBe(mark);
    expect(await beginArcSettle(id)).toBe('started');
  });

  it('does not release a bound settling mark for another binding', async () => {
    const { arc } = await requirements();
    const id = idFor(signatureHeader(arc!.v2Accept), arc!.v2Accept);
    const mark = JSON.stringify({ s: 'settling', c: id.credential, a: id.binding });
    store.strings.set(id.key, mark);
    store.setTtl(id.key, 600);

    // e.g. a tampered settle that skipped the start check while KV was failing (fail-open).
    await releaseArcSettling({ ...id, binding: 'f'.repeat(64) });

    expect(store.strings.get(id.key)).toBe(mark);
    await releaseArcSettling(id);
    expect(markKeys()).toHaveLength(0);
  });
});
