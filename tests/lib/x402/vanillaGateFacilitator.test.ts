// vanillaGate の facilitator 切替フェンス (agentic.market 裁定 2026-08-16):
//   - 既定 (cdpAuth なし): 従来 URL・authorization ヘッダ無し = 挙動完全不変
//   - cdp: CDP URL + リクエストごとの Bearer JWT (uri claim が verify/settle に束縛)
// wire body は両者で同一 (掟 12: 追加のみ・応答/順序を変えない)。

import Ajv2020 from 'ajv/dist/2020';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { NextResponse } from 'next/server';
import { generateKeyPairSync } from 'node:crypto';
import { BASE_OPENAPI_SCHEMAS } from '@/lib/openapi/components';

vi.mock('server-only', () => ({}));
// 運営台帳 (settleLedger) は settle 成功時に 1 回だけ呼ばれることを固定する (money-path 不変の付帯処理)。
const ledger = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/lib/x402/settleLedger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/settleLedger')>()),
  recordSettleLedgerAfterResponse: ledger.record,
}));

const configHold = vi.hoisted(() => ({
  vanillaFacilitator: { url: 'https://facilitator.payai.network' } as {
    url: string;
    cdpAuth?: { keyId: string; keySecret: string };
  },
  bazaarDiscovery: true,
}));

vi.mock('@/lib/x402/config', () => ({
  x402Config: {
    network: 'base',
    payTo: '0x1111111111111111111111111111111111111111',
    testMode: false,
    get vanillaFacilitator() {
      return configHold.vanillaFacilitator;
    },
    get bazaarDiscovery() {
      return configHold.bazaarDiscovery;
    },
    // Arc rail は既定 OFF (このファイルは Base 経路の不変性を固定する)。
    arcGateway: { enabled: false },
  },
}));

// resource 束縛 claim (B5(b)) の KV を in-memory で「構成済み」にする。
// 既定 (kv.down = false) では本来の SET NX / CAS DEL 経路を通し、down = true で
// fail-open (claim 無しで従来どおり通す) を検証する。
const kvHold = vi.hoisted(() => ({
  store: new Map<string, string>(),
  down: false,
  unconfigured: false,
  lastTtlSec: null as number | null,
}));

vi.mock('@/lib/kv', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kv')>('@/lib/kv');
  return {
    ...actual,
    kvSetNxGet: async (key: string, value: string, ttlSec: number) => {
      if (kvHold.unconfigured) return { ok: false, reason: 'unconfigured' as const };
      if (kvHold.down) return { ok: false, reason: 'network_error' as const };
      kvHold.lastTtlSec = ttlSec;
      const existing = kvHold.store.get(key);
      if (existing !== undefined) return { ok: true, value: existing };
      kvHold.store.set(key, value);
      return { ok: true, value: null };
    },
    kvEval: async (_script: string, keys: string[], args: string[]) => {
      if (kvHold.down) return { ok: false, reason: 'network_error' as const };
      const current = kvHold.store.get(keys[0]);
      if (current === undefined) return { ok: true, value: 0 };
      const parsed = JSON.parse(current) as {
        bindingHash: string;
        credential: string;
      };
      if (parsed.bindingHash !== args[0] || parsed.credential !== args[1]) {
        return { ok: true, value: -1 };
      }
      kvHold.store.delete(keys[0]);
      return { ok: true, value: 1 };
    },
  };
});

import { logger } from '@/lib/logger';
import {
  FacilitatorRejectedError,
  handleVanillaPaidGet,
  postFacilitatorWithStatus,
} from '@/lib/x402/vanillaGate';
import type { FacilitatorV1Body } from '@/lib/x402/v2';

function ed25519Secret(): string {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(
    (privateKey.export({ format: 'jwk' }) as { d: string }).d,
    'base64url',
  );
  const pub = Buffer.from(
    (publicKey.export({ format: 'jwk' }) as { x: string }).x,
    'base64url',
  );
  return Buffer.concat([seed, pub]).toString('base64');
}

const RESOURCE = {
  resourceUrl: 'https://open-pay.jp/api/paid/usdc/stores',
  description: 'test resource',
  price: '$0.02',
};

function v1PaymentHeader(): string {
  return Buffer.from(
    JSON.stringify({
      x402Version: 1,
      scheme: 'exact',
      network: 'base',
      payload: { signature: '0xsig', authorization: {} },
    }),
  ).toString('base64');
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  ledger.record.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ isValid: true, payer: '0xabc', success: true, transaction: '0xtx' }),
  });
  configHold.vanillaFacilitator = { url: 'https://facilitator.payai.network' };
  configHold.bazaarDiscovery = true;
  kvHold.store.clear();
  kvHold.down = false;
  kvHold.unconfigured = false;
  kvHold.lastTtlSec = null;
});

async function run(): Promise<void> {
  const req = new Request(RESOURCE.resourceUrl, {
    headers: { 'x-payment': v1PaymentHeader() },
  });
  await handleVanillaPaidGet(req, RESOURCE, () =>
    NextResponse.json({ ok: true }),
  );
}

describe('vanillaGate facilitator 切替', () => {
  it('settle 成功で運営台帳に 1 行 (resource / payer / 表示単位の金額 / tx)', async () => {
    await run();
    expect(ledger.record).toHaveBeenCalledTimes(1);
    expect(ledger.record.mock.calls[0][0]).toMatchObject({
      source: 'usdc-vanilla',
      resource: RESOURCE.resourceUrl,
      payer: '0xabc',
      amount: '0.02',
      asset: 'USDC',
      tx: '0xtx',
    });
  });

  it('verify 失敗 (402 challenge) では台帳に書かない', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ isValid: false, invalidReason: 'insufficient_funds' }),
    });
    await run();
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('既定: 従来 URL へ・authorization ヘッダ無し (挙動不変の回帰)', async () => {
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://facilitator.payai.network/verify',
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://facilitator.payai.network/settle',
    );
    for (const call of fetchMock.mock.calls) {
      const headers = (call[1] as { headers: Record<string, string> }).headers;
      expect(headers.authorization).toBeUndefined();
    }
  });

  it('cdp: CDP URL へ・verify/settle それぞれの uri claim を持つ Bearer JWT が付く', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.cdp.coinbase.com/platform/v2/x402/verify',
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.cdp.coinbase.com/platform/v2/x402/settle',
    );
    const uris: string[] = [];
    for (const call of fetchMock.mock.calls) {
      const headers = (call[1] as { headers: Record<string, string> }).headers;
      expect(headers.authorization).toMatch(/^Bearer /);
      const claims = JSON.parse(
        Buffer.from(
          headers.authorization.slice(7).split('.')[1],
          'base64url',
        ).toString('utf8'),
      );
      expect(claims.iss).toBe('cdp');
      expect(claims.sub).toBe('org/key-1');
      uris.push(claims.uri);
    }
    expect(uris).toEqual([
      'POST api.cdp.coinbase.com/platform/v2/x402/verify',
      'POST api.cdp.coinbase.com/platform/v2/x402/settle',
    ]);
    // CDP へは v2 ワイヤ (2026-08-20 実測: v1 body は 400 invalid_request)。
    const body = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body,
    );
    expect(body.x402Version).toBe(2);
    expect(body.paymentPayload.x402Version).toBe(2);
    expect(body.paymentRequirements.network).toBe('eip155:8453');
    expect(body.paymentRequirements.amount).toBe(body.paymentRequirements.amount);
    expect(typeof body.paymentRequirements.amount).toBe('string');
    expect(body.paymentRequirements.maxAmountRequired).toBeUndefined();
    expect(body.paymentPayload.accepted).toEqual(body.paymentRequirements);
    expect(body.paymentPayload.resource.url).toBe(RESOURCE.resourceUrl);
    // 署名部 (payload) は client の値をそのまま同梱
    expect(body.paymentPayload.payload.signature).toBe('0xsig');
  });

  // Bazaar カタログ登録は facilitator に送る paymentPayload.extensions が合図になる
  // (coinbase/x402 bazaar/facilitator.ts extractDiscoveryInfo)。402 応答に載せるだけでは
  // 登録されない (2026-08-20 未掲載の真因)。掲載の内容は、CDP が精算の後に読む 402 から作られる。
  it('cdp: 宣言のある resource は verify/settle 双方の paymentPayload.extensions.bazaar を運ぶ', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    const req = new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    });
    await handleVanillaPaidGet(
      req,
      { ...RESOURCE, outputSchema: { input: { type: 'http', method: 'GET' } } },
      () => NextResponse.json({ ok: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const sent = JSON.parse((call[1] as { body: string }).body) as {
        paymentPayload: {
          resource: { url: string };
          extensions: {
            bazaar: { info: Record<string, unknown>; schema: Record<string, unknown> };
          };
        };
      };
      // 抽出側は resource.url と extensions.bazaar の両方を要求する
      expect(sent.paymentPayload.resource.url).toBe(RESOURCE.resourceUrl);
      expect(sent.paymentPayload.extensions.bazaar.info).toEqual({
        input: { type: 'http', method: 'GET' },
      });
      expect(sent.paymentPayload.extensions.bazaar.schema.$schema).toBe(
        'https://json-schema.org/draft/2020-12/schema',
      );
    }
  });

  it('cdp + X402_BAZAAR_DISCOVERY=off: 宣言のある resource でも extensions を送らない (resource は今までどおり)', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    configHold.bazaarDiscovery = false;
    const req = new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    });
    const res = await handleVanillaPaidGet(
      req,
      { ...RESOURCE, outputSchema: { input: { type: 'http', method: 'GET' } } },
      () => NextResponse.json({ ok: true }),
    );
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const sent = JSON.parse((call[1] as { body: string }).body) as {
        paymentPayload: { resource: { url: string }; extensions?: unknown };
      };
      expect(sent.paymentPayload.resource.url).toBe(RESOURCE.resourceUrl);
      expect(sent.paymentPayload.extensions).toBeUndefined();
    }
  });

  // 掲載カードの serviceName/tags/iconUrl は settle 時に確定する (#384 と同じ経路) ので、
  // 402 だけでなく facilitator へ送る paymentPayload.resource にも同じ値を載せる。
  it('cdp: serviceName/tags/iconUrl は verify/settle の paymentPayload.resource にも載る', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    const req = new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    });
    await handleVanillaPaidGet(
      req,
      {
        ...RESOURCE,
        outputSchema: { input: { type: 'http', method: 'GET' } },
        serviceName: 'JPYC Supply by Chain',
        tags: ['jpyc', 'token-supply'],
        iconUrl: 'https://open-pay.jp/icon-512.png',
      },
      () => NextResponse.json({ ok: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const sent = JSON.parse((call[1] as { body: string }).body) as {
        paymentPayload: { resource: { url: string; serviceName?: string; tags?: string[]; iconUrl?: string } };
      };
      expect(sent.paymentPayload.resource.serviceName).toBe('JPYC Supply by Chain');
      expect(sent.paymentPayload.resource.tags).toEqual(['jpyc', 'token-supply']);
      expect(sent.paymentPayload.resource.iconUrl).toBe('https://open-pay.jp/icon-512.png');
    }
  });

  it('cdp: メタ未指定の resource は resource に serviceName/tags/iconUrl を持たない (既存 4 本の挙動不変)', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    await run();
    const sent = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body,
    ) as { paymentPayload: { resource: Record<string, unknown> } };
    expect(Object.keys(sent.paymentPayload.resource).sort()).toEqual(['description', 'mimeType', 'url']);
  });

  it('cdp: 宣言のない resource は extensions を積まない (store 商品など)', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    await run();
    const sent = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body,
    ) as { paymentPayload: { extensions?: unknown } };
    expect(sent.paymentPayload.extensions).toBeUndefined();
  });

  it('既定 (payai): wire body は v1 のまま (network=base・maxAmountRequired)', async () => {
    await run();
    const body = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body,
    );
    expect(body.x402Version).toBe(1);
    expect(body.paymentRequirements.network).toBe('base');
    expect(typeof body.paymentRequirements.maxAmountRequired).toBe('string');
    expect(body.paymentPayload.accepted).toBeUndefined();
  });

  // CDP は invalid な支払いを 200 でなく 4xx + 正規の判定 body で返す (2026-08-20 本番実測)。
  it('cdp: verify 400 + isValid:false は 503 でなく 402 challenge (settle は呼ばれない)', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        isValid: false,
        invalidReason: 'invalid_payload',
        payer: '0xabc',
      }),
    });
    const req = new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    });
    const res = await handleVanillaPaidGet(req, RESOURCE, () =>
      NextResponse.json({ ok: true }),
    );
    expect(res.status).toBe(402);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe('invalid_payload');
  });

  it.each([
    { path: 'verify', status: 400, body: { isValid: true } },
    { path: 'settle', status: 409, body: { success: true, transaction: null } },
    { path: 'verify', status: 409, body: { isValid: true, success: false } },
    { path: 'settle', status: 409, body: { success: true, isValid: false } },
    { path: 'verify', status: 302, body: { isValid: true } },
    { path: 'settle', status: 302, body: { success: true } },
    { path: 'verify', status: 500, body: { isValid: true } },
    { path: 'settle', status: 500, body: { success: true } },
    { path: 'verify', status: 400, body: { isValid: 'true' } },
    { path: 'settle', status: 409, body: { success: 'true' } },
  ])('B14: CDP $path HTTP $status + $body is unavailable without a successful payment', async ({ path, status, body }) => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    if (path === 'settle') {
      fetchMock.mockResolvedValueOnce(Response.json({ isValid: true, payer: '0xabc' }));
    }
    fetchMock.mockResolvedValueOnce(Response.json(body, { status }));
    const content = vi.fn(() => NextResponse.json({ secret: 'paid content' }));
    const res = await handleVanillaPaidGet(new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    }), RESOURCE, content);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'payment_facility_unavailable' });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.has('PAYMENT-RESPONSE')).toBe(false);
    expect(res.headers.has('X-PAYMENT-RESPONSE')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(path === 'verify' ? 1 : 2);
    expect(content).toHaveBeenCalledTimes(path === 'verify' ? 0 : 1);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it.each([200, 201])('CDP HTTP %s positive verdicts still unlock and record settlement', async (status) => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    fetchMock.mockResolvedValueOnce(Response.json({ isValid: true }, { status }));
    fetchMock.mockResolvedValueOnce(Response.json({ success: true, transaction: '0xtx' }, { status }));
    const res = await handleVanillaPaidGet(new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    }), RESOURCE, () => NextResponse.json({ ok: true }));
    expect(res.status).toBe(200);
    expect(res.headers.has('PAYMENT-RESPONSE')).toBe(true);
    expect(ledger.record).toHaveBeenCalledTimes(1);
  });

  it('CDP settle 409 + success:false retains the existing 402 rejection', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    fetchMock.mockResolvedValueOnce(Response.json({ isValid: true }));
    fetchMock.mockResolvedValueOnce(Response.json({ success: false, errorReason: 'insufficient_balance' }, { status: 409 }));
    const res = await handleVanillaPaidGet(new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    }), RESOURCE, () => NextResponse.json({ ok: true }));
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: 'insufficient_balance' });
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('cdp: verify 400 でも判定 body でなければ従来どおり 503', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ errorType: 'invalid_request' }),
    });
    const req = new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    });
    const res = await handleVanillaPaidGet(req, RESOURCE, () =>
      NextResponse.json({ ok: true }),
    );
    expect(res.status).toBe(503);
  });

  it('cdp: verify 500 は判定 body があっても 503 (障害は fail-closed)', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ isValid: false }),
    });
    const req = new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    });
    const res = await handleVanillaPaidGet(req, RESOURCE, () =>
      NextResponse.json({ ok: true }),
    );
    expect(res.status).toBe(503);
  });

  it('既定 (payai): 非 2xx は従来どおり 503 (v1 挙動不変の回帰)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ isValid: false, invalidReason: 'x' }),
    });
    const req = new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    });
    const res = await handleVanillaPaidGet(req, RESOURCE, () =>
      NextResponse.json({ ok: true }),
    );
    expect(res.status).toBe(503);
  });

  it('cdp: JWT 生成が throw したら 503 (課金なし・fail-closed)', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'k', keySecret: 'broken!!' },
    };
    const req = new Request(RESOURCE.resourceUrl, {
      headers: { 'x-payment': v1PaymentHeader() },
    });
    const res = await handleVanillaPaidGet(req, RESOURCE, () =>
      NextResponse.json({ ok: true }),
    );
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// 2026-11-24: CDP が判定の形でない 4xx で断ったときだけ FacilitatorRejectedError (Error の派生・message は従来どおり) を
// 投げる。payai と 5xx は従来どおりの Error (呼び出し側の応答もログも変わらない)。
describe('postFacilitatorWithStatus の断られた 4xx', () => {
  const body = { paymentPayload: { payload: {} } } as unknown as FacilitatorV1Body;
  const wire = {
    accept: { scheme: 'exact', network: 'eip155:8453' },
    resource: { resourceUrl: 'https://seller.example/api', description: 'd' },
  } as unknown as Parameters<typeof postFacilitatorWithStatus>[2];
  const reply = (status: number, json: unknown) =>
    fetchMock.mockResolvedValueOnce({ ok: false, status, json: async () => json });
  const useCdp = () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
  };

  it('CDP の判定でない 400 は FacilitatorRejectedError (status と理由・message は従来どおり)', async () => {
    useCdp();
    reply(400, { errorType: 'invalid_request', errorMessage: 'paymentPayload.payload is invalid' });
    const error = await postFacilitatorWithStatus('/verify', body, wire).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FacilitatorRejectedError);
    expect(error).toMatchObject({
      message: 'facilitator /verify HTTP 400',
      status: 400,
      reason: 'errorType=invalid_request errorMessage=paymentPayload.payload is invalid',
    });
  });

  it.each([
    ['判定の形の 400', 400, { isValid: false, invalidReason: 'x' }],
    ['判定でない 400', 400, { errorType: 'invalid_request' }],
  ])('payai の %s は従来どおりの Error', async (_label, status, json) => {
    reply(status, json);
    const error = await postFacilitatorWithStatus('/verify', body, wire).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(FacilitatorRejectedError);
    expect((error as Error).message).toBe(`facilitator /verify HTTP ${status}`);
  });

  it.each([401, 403, 404, 408, 425, 429])('CDP の %s (こちらの障害・一時的) は従来どおりの Error (支払いを判定していない)', async (status) => {
    useCdp();
    reply(status, { errorType: 'rate_limit_exceeded' });
    const error = await postFacilitatorWithStatus('/verify', body, wire).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(FacilitatorRejectedError);
    expect((error as Error).message).toBe(`facilitator /verify HTTP ${status}`);
  });

  it('CDP の 5xx は従来どおりの Error', async () => {
    useCdp();
    reply(502, { errorType: 'bad_gateway' });
    const error = await postFacilitatorWithStatus('/settle', body, wire).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(FacilitatorRejectedError);
    expect((error as Error).message).toBe('facilitator /settle HTTP 502');
  });
});

// B5(b): exact scheme の verify は value >= maxAmountRequired しか見ず resource を含まない。
// 1 通の署名済み X-PAYMENT が同額・別 resource で二重解錠されるのを、resource + query
// 束縛の claim で断つ。KV は money truth ではないので障害時は fail-open。
describe('vanillaGate resource 束縛 claim', () => {
  const SUPPLY = {
    resourceUrl: 'https://open-pay.jp/api/paid/usdc/jpyc/supply',
    description: 'jpyc supply',
    price: '$0.002',
  };
  const BALANCE = {
    resourceUrl: 'https://open-pay.jp/api/paid/usdc/jpyc/balance',
    description: 'jpyc balance',
    price: '$0.002',
  };
  const SIGNATURE = `0x${'0'.repeat(63)}1${'0'.repeat(63)}21b`;
  const PAYER = '0xabcabcabcabcabcabcabcabcabcabcabcabcabca';
  const NONCE = `0x${'cd'.repeat(32)}`;

  function paidHeader(signature = SIGNATURE): string {
    return Buffer.from(
      JSON.stringify({
        x402Version: 1,
        scheme: 'exact',
        network: 'base',
        payload: {
          signature,
          authorization: {
            from: PAYER,
            to: '0x1111111111111111111111111111111111111111',
            value: '2000',
            validAfter: '0',
            validBefore: '9999999999',
            nonce: NONCE,
          },
        },
      }),
    ).toString('base64');
  }

  // v2 (PAYMENT-SIGNATURE) 版。accepted は toV2Accept(accepts.v1Caip2) と完全一致が要る。
  // 同じ authorization なので、v1 経路と**同じ claim キー**を導かなければならない。
  function v2PaidHeader(from = PAYER): string {
    return Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: {
          scheme: 'exact',
          network: 'eip155:8453',
          amount: '2000',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          payTo: '0x1111111111111111111111111111111111111111',
          maxTimeoutSeconds: 300,
          extra: { name: 'USD Coin', version: '2' },
        },
        payload: {
          signature: SIGNATURE,
          authorization: {
            from,
            to: '0x1111111111111111111111111111111111111111',
            value: '2000',
            validAfter: '0',
            validBefore: '9999999999',
            nonce: NONCE,
          },
        },
      }),
    ).toString('base64');
  }

  async function get(
    resource: typeof SUPPLY,
    opts: {
      query?: string;
      header?: string;
      v2Header?: string;
      content?: () => NextResponse;
    } = {},
  ): Promise<NextResponse> {
    const req = new Request(`${resource.resourceUrl}${opts.query ?? ''}`, {
      headers: opts.v2Header
        ? { 'PAYMENT-SIGNATURE': opts.v2Header }
        : { 'x-payment': opts.header ?? paidHeader() },
    });
    return handleVanillaPaidGet(
      req,
      resource,
      opts.content ?? (() => NextResponse.json({ ok: true })),
    );
  }

  // claim は verify の**後**なので、conflict の判定にも verify 1 回分のコストがかかる
  // (未認証の誰でも KV に 30 分キーを作れる書き込み経路を作らないための代償)。
  it('同じ authorization を別 resource へ = 2 本目は 409 (settle は呼ばれない)', async () => {
    const first = await get(SUPPLY);
    expect(first.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const second = await get(BALANCE);
    expect(second.status).toBe(409);
    // 追加されるのは verify 1 回だけ = 2 本目のコンテンツ生成も課金も起きない。
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toBe(
      'https://facilitator.payai.network/verify',
    );
    const body = (await second.json()) as { error?: string };
    expect(body.error).toBe('authorization_conflict');
  });

  it('claim の TTL は再配信 cache と別定数の 30 分 (VANILLA_CLAIM_TTL_SEC)', async () => {
    await get(SUPPLY);
    expect(kvHold.lastTtlSec).toBe(1800);
  });

  it('同じ authorization を同じ resource へ再送 = 従来どおり通る (再配信の挙動不変)', async () => {
    expect((await get(SUPPLY)).status).toBe(200);
    const again = await get(SUPPLY);
    expect(again.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(again.headers.get('X-PAYMENT-RESPONSE')).not.toBeNull();
  });

  it('query の並び順だけが違う再送は同一束縛 (正直な再送を 409 にしない)', async () => {
    expect((await get(SUPPLY, { query: '?chain=polygon&x=1' })).status).toBe(200);
    const again = await get(SUPPLY, { query: '?x=1&chain=polygon' });
    expect(again.status).toBe(200);
  });

  it('同じ resource でも別 query は別束縛 = 409', async () => {
    expect((await get(SUPPLY, { query: '?chain=polygon' })).status).toBe(200);
    const other = await get(SUPPLY, { query: '?chain=base' });
    expect(other.status).toBe(409);
  });

  it('KV 障害時は claim せず従来どおり通す (fail-open)', async () => {
    kvHold.down = true;
    expect((await get(SUPPLY)).status).toBe(200);
    const second = await get(BALANCE);
    expect(second.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  // このファイルで unconfigured を起こすのはこの 1 本だけ (warn 抑止フラグはモジュール
  // 単位の状態なので、先に別テストが warn を消費すると偽陰性になる)。
  it('KV 未構成は fail-open + warn はプロセス 1 回だけ (運用に気づかせつつログを埋めない)', async () => {
    kvHold.unconfigured = true;
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect((await get(SUPPLY)).status).toBe(200);
      // 二重解錠の防御は OFF = 別 resource へも通る (docs/DEPLOY_CHECKLIST §14 に明記)。
      expect((await get(BALANCE)).status).toBe(200);
      const unconfiguredWarns = warn.mock.calls.filter(
        ([msg]) => msg === 'x402.vanilla.claim_unconfigured',
      );
      expect(unconfiguredWarns).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('verify 失敗ではそもそも claim を張らない (未使用の署名を人質にしない)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ isValid: false, invalidReason: 'insufficient_funds' }),
    });
    const failed = await get(SUPPLY);
    expect(failed.status).toBe(402);
    // claim は verify 通過後にしか張らない = KV には何も書かれない。
    expect(kvHold.store.size).toBe(0);
    // 署名は未使用のまま = 同じ authorization を別 resource で正直に使い直せる。
    const second = await get(BALANCE);
    expect(second.status).toBe(200);
  });

  it('content 4xx も claim を解放する (引数を直した同一支払いの再送を塞がない)', async () => {
    const invalid = await get(SUPPLY, {
      content: () => NextResponse.json({ error: 'invalid_query' }, { status: 400 }),
    });
    expect(invalid.status).toBe(400);
    const retried = await get(SUPPLY, { query: '?address=0x1' });
    expect(retried.status).toBe(200);
  });

  it('claim を持たない request (match) の content 4xx は claim を消さない', async () => {
    // 1 本目が claim を張って 200 で配信済み。
    expect((await get(SUPPLY)).status).toBe(200);
    // 同一束縛の 2 本目は 'match' = 解放権を持たない。ここで 400 を返させても claim は残る。
    const conflictingRetry = await get(SUPPLY, {
      content: () => NextResponse.json({ error: 'bad' }, { status: 400 }),
    });
    expect(conflictingRetry.status).toBe(400);
    // よって別 resource への流用は依然として塞がれたまま。
    expect((await get(BALANCE)).status).toBe(409);
  });

  it('同じ nonce・別署名は credential 不一致で 409 (key を知るだけでは横取りできない)', async () => {
    expect((await get(SUPPLY)).status).toBe(200);
    const otherSignature = `0x${'1'.repeat(63)}2${'0'.repeat(63)}31b`;
    // 束縛 (resource + query) は同一なので、弾かれる理由は credential 不一致だけ。
    const hijack = await get(SUPPLY, {
      header: paidHeader(otherSignature),
    });
    expect(hijack.status).toBe(409);
  });

  it('v1 X-PAYMENT と v2 PAYMENT-SIGNATURE は同じ claim キーを導く', async () => {
    expect((await get(SUPPLY)).status).toBe(200);
    // 封筒 (v1/v2) が違うだけの同一 authorization。別 resource への流用は 409。
    const viaV2 = await get(BALANCE, { v2Header: v2PaidHeader() });
    expect(viaV2.status).toBe(409);
  });

  it('from の checksum 大文字小文字は同じ claim キーを導く', async () => {
    expect((await get(SUPPLY)).status).toBe(200);
    const checksummed = `0x${PAYER.slice(2).toUpperCase()}`;
    const header = Buffer.from(
      JSON.stringify({
        x402Version: 1,
        scheme: 'exact',
        network: 'base',
        payload: {
          signature: SIGNATURE,
          authorization: {
            from: checksummed,
            to: '0x1111111111111111111111111111111111111111',
            value: '2000',
            validAfter: '0',
            validBefore: '9999999999',
            nonce: NONCE,
          },
        },
      }),
    ).toString('base64');
    expect((await get(BALANCE, { header })).status).toBe(409);
  });

  it('settle 障害 (503) は claim を保持する (broadcast 済みかもしれない)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ isValid: true, payer: '0xabc' }),
    });
    fetchMock.mockRejectedValueOnce(new Error('settle timeout'));
    expect((await get(SUPPLY)).status).toBe(503);
    // 使用済みかもしれない authorization を別 resource へ回させない。
    expect((await get(BALANCE)).status).toBe(409);
  });

  it('settle の broadcast 前拒否だけ claim を解放する (未送信が確実な reason)', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ isValid: true, payer: '0xabc' }),
    });
    // CDP は broadcast 前の拒否を 4xx + errorReason で返す (2026-08-20 実測の形)。
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ success: false, errorReason: 'insufficient_balance' }),
    });
    const failed = await get(SUPPLY);
    expect(failed.status).toBe(402);
    // 署名は未送信が確実 = 正直に別 resource で使い直せる。
    expect((await get(BALANCE)).status).toBe(200);
  });

  it('settle の未知 reason は claim を保持する (broadcast 済みの可能性)', async () => {
    configHold.vanillaFacilitator = {
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
    };
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ isValid: true, payer: '0xabc' }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ success: false, errorReason: 'unexpected_state' }),
    });
    expect((await get(SUPPLY)).status).toBe(402);
    expect((await get(BALANCE)).status).toBe(409);
  });

  // 決済されたかもしれない支払いに、402 (払い直しの意味) も「再試行して」も返さない。
  describe('settle の結果が分からないとき', () => {
    const validateError = new Ajv2020({ strict: false }).compile(BASE_OPENAPI_SCHEMAS.Error);
    const TX = `0x${'ab'.repeat(32)}`;
    const PENDING = { success: false, errorReason: 'settlement_pending', transaction: TX, network: 'eip155:8453' };
    const settlement = (over: Record<string, unknown> = {}) => ({
      status: 'unknown',
      network: 'eip155:8453',
      payer: PAYER,
      payTo: '0x1111111111111111111111111111111111111111',
      amount: '2000',
      authorizationNonce: NONCE,
      validBefore: '9999999999',
      transaction: null,
      ...over,
    });
    const content = vi.fn(() => NextResponse.json({ secret: 'paid content' }));
    const settles = () =>
      fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith('/settle'))
        .map(([, init]) => String((init as RequestInit).body));
    let warn: ReturnType<typeof vi.spyOn>;

    function useCdp(): void {
      configHold.vanillaFacilitator = {
        url: 'https://api.cdp.coinbase.com/platform/v2/x402',
        cdpAuth: { keyId: 'org/key-1', keySecret: ed25519Secret() },
      };
    }
    /** settle の応答を順に返す。verify はいつも通す。 */
    function settleReplies(...replies: Array<() => Response>): void {
      fetchMock.mockImplementation(async (url: string) =>
        url.endsWith('/verify') ? Response.json({ isValid: true, payer: PAYER }) : replies.shift()!(),
      );
    }
    async function expectUnknown(res: Response, over: Record<string, unknown> = {}): Promise<void> {
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(validateError(body)).toBe(true);
      expect(body).toEqual({
        x402Version: 1,
        error: 'payment_facility_unavailable',
        message: expect.stringMatching(/may already have been settled.*Do not sign a new payment/),
        settlement: settlement(over),
      });
      expect(body.message).not.toMatch(/retry|try again/i);
      const receipt = res.headers.get('PAYMENT-RESPONSE');
      expect(receipt && JSON.parse(Buffer.from(receipt, 'base64').toString('utf8'))).toEqual(
        over.transaction
          ? { success: false, errorReason: 'settlement_pending', transaction: over.transaction, network: 'eip155:8453', payer: PAYER }
          : null,
      );
      for (const header of ['PAYMENT-REQUIRED', 'X-PAYMENT-RESPONSE', 'Retry-After']) {
        expect(res.headers.has(header)).toBe(false);
      }
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(content).toHaveBeenCalledTimes(1);
      expect(ledger.record).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([
        ['x402.vanilla.settle_unavailable', {
          error: expect.any(String),
          resource: SUPPLY.resourceUrl,
          rail: 'base',
          ...(over.transaction ? { transaction: over.transaction } : {}),
        }],
      ]);
      // 使用済みかもしれない署名を、別 resource へ回させない。
      expect((await get(BALANCE)).status).toBe(409);
    }

    beforeEach(() => {
      content.mockClear();
      warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it.each<[string, () => Response]>([
      ['時間切れ', () => { throw new DOMException('timed out', 'TimeoutError'); }],
      ['5xx', () => Response.json({ error: 'bad gateway' }, { status: 502 })],
      ['JSON でない 2xx', () => new Response('<html>')],
      ['空の 2xx', () => Response.json({})],
      ['真偽値でない success', () => Response.json({ success: 'true', transaction: TX })],
    ])('%s: 503 で、確かめるための情報を返す。再送はしない', async (_, reply) => {
      settleReplies(reply);
      await expectUnknown(await get(SUPPLY, { content }));
      expect(settles()).toHaveLength(1);
    });

    it.each([200, 409])('「まだ終わっていない」が HTTP %s で届いても、失敗 (402) にしない', async (status) => {
      useCdp();
      settleReplies(() => Response.json(PENDING, { status }));
      await expectUnknown(await get(SUPPLY, { content }), { status: 'pending', transaction: TX });
      expect(settles()).toHaveLength(1);
    });

    it('CDP の settlement_pending は、同じ要求を 1 回だけ再送し、成功なら中身を渡す', async () => {
      useCdp();
      settleReplies(
        () => Response.json(PENDING, { status: 500 }),
        () => Response.json({ success: true, transaction: TX, network: 'eip155:8453', payer: PAYER }),
      );
      const record = vi.spyOn(logger, 'record').mockImplementation(() => undefined);
      const listed = { ...SUPPLY, outputSchema: { input: { type: 'http', method: 'GET' } }, tags: ['jpyc'] };
      const res = await get(listed, { content });
      expect([res.status, await res.json()]).toEqual([200, { secret: 'paid content' }]);
      expect(res.headers.has('PAYMENT-RESPONSE')).toBe(true);
      const [first, second, ...rest] = settles();
      expect(second).toBe(first);
      expect(JSON.parse(first).paymentPayload.extensions.bazaar).toBeDefined();
      expect(rest).toEqual([]);
      // JWT は使い回さず、要求ごとに作る (期限 2 分)。
      const tokens = fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith('/settle'))
        .map(([, init]) => new Headers((init as RequestInit).headers).get('authorization'));
      expect(new Set(tokens).size).toBe(2);
      expect(content).toHaveBeenCalledTimes(1);
      expect(ledger.record).toHaveBeenCalledTimes(1);
      expect(ledger.record).toHaveBeenCalledWith(expect.objectContaining({ tx: TX }));
      expect(warn).not.toHaveBeenCalled();
      expect(record.mock.calls).toEqual([['x402.vanilla.settle_resent', { resource: SUPPLY.resourceUrl, transaction: TX }]]);
      record.mockRestore();
    });

    it.each([{}, { transaction: '' }])('再送の成功に取引が無ければ (%o)、最初の取引を台帳に残す', async (over) => {
      useCdp();
      settleReplies(() => Response.json(PENDING, { status: 500 }), () => Response.json({ success: true, ...over }));
      expect((await get(SUPPLY, { content })).status).toBe(200);
      expect(ledger.record).toHaveBeenCalledWith(expect.objectContaining({ tx: TX }));
    });

    // 1 回目に「送った」と答えているので、再送への否定の答えを失敗の証拠にしない。
    it.each<[string, () => Response]>([
      ['まだ終わっていない', () => Response.json({ ...PENDING, transaction: `0x${'ef'.repeat(32)}` }, { status: 500 })],
      ['時間切れ', () => { throw new DOMException('timed out', 'TimeoutError'); }],
      ['400 の否定判定', () => Response.json({ success: false, errorReason: 'insufficient_balance' }, { status: 400 })],
      ['200 の否定判定', () => Response.json({ success: false, errorReason: 'invalid_payload' })],
      ['空の 2xx', () => Response.json({})],
      ['success:true と混在した pending', () => Response.json({ ...PENDING, success: true, transaction: `0x${'ef'.repeat(32)}` })],
    ])('再送の答えが %s なら、最初の取引を添えて結果不明のまま', async (_, reply) => {
      useCdp();
      settleReplies(() => Response.json(PENDING, { status: 500 }), reply);
      await expectUnknown(await get(SUPPLY, { content }), { status: 'pending', transaction: TX });
      expect(settles()).toHaveLength(2);
      expect(warn.mock.calls[0][1].error).toMatch(/^(facilitator \/settle HTTP 500|settlement_pending)$/);
    });

    it.each([
      ['ほかの理由', { ...PENDING, errorReason: 'unexpected_error' }],
      ['取引なし', { ...PENDING, transaction: '' }],
      ['形の違う取引', { ...PENDING, transaction: '0xtx' }],
      ['success:true と混在', { ...PENDING, success: true }],
    ])('CDP の 500 でも %s なら再送しない', async (_, body) => {
      useCdp();
      settleReplies(() => Response.json(body, { status: 500 }));
      await expectUnknown(await get(SUPPLY, { content }));
      expect(settles()).toHaveLength(1);
    });

    it.each([502, 503, 504])('CDP でも HTTP %s なら再送しない (取引は伝える)', async (status) => {
      useCdp();
      settleReplies(() => Response.json(PENDING, { status }));
      await expectUnknown(await get(SUPPLY, { content }), { status: 'pending', transaction: TX });
      expect(settles()).toHaveLength(1);
    });

    it.each([409, 500])('CDP 以外の facilitator には再送しない (HTTP %s・取引は伝える)', async (status) => {
      settleReplies(() => Response.json(PENDING, { status }));
      await expectUnknown(await get(SUPPLY, { content }), { status: 'pending', transaction: TX });
      expect(settles()).toHaveLength(1);
    });

    it('200 でも success:true と settlement_pending が混在したら中身を渡さない', async () => {
      settleReplies(() => Response.json({ ...PENDING, success: true }));
      await expectUnknown(await get(SUPPLY, { content }), { status: 'pending', transaction: TX });
    });

    it('額は、要求額ではなく署名した額を返す', async () => {
      settleReplies(() => Response.json({}));
      const header = JSON.parse(Buffer.from(paidHeader(), 'base64').toString('utf8'));
      header.payload.authorization.value = '2500';
      const res = await get(SUPPLY, { content, header: Buffer.from(JSON.stringify(header)).toString('base64') });
      expect((await res.json()).settlement).toEqual(settlement({ amount: '2500' }));
    });

    it('verify が使えないときの 503 は今までどおり (課金していないので settlement を付けない)', async () => {
      useCdp();
      fetchMock.mockResolvedValue(Response.json(PENDING, { status: 500 }));
      const res = await get(SUPPLY, { content });
      expect([res.status, await res.json()]).toEqual([503, {
        x402Version: 1,
        error: 'payment_facility_unavailable',
        message: 'Payment verification failed. Please retry later.',
      }]);
      expect(content).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'x402.vanilla.verify_unavailable',
        expect.objectContaining({ error: 'facilitator /verify HTTP 500' }),
      );
    });

    it.each([
      ['無い', v1PaymentHeader()],
      ['形が違う', Buffer.from(JSON.stringify({
        x402Version: 1, scheme: 'exact', network: 'base',
        payload: { signature: SIGNATURE, authorization: { from: '0xabc', value: '2,000', validBefore: 'soon', nonce: '0x12' } },
      })).toString('base64')],
    ])('署名の識別子が%s支払いは、読めた欄だけを返す', async (_, header) => {
      settleReplies(() => Response.json({}));
      const res = await get(SUPPLY, { content, header });
      expect((await res.json()).settlement).toEqual(
        settlement({ payer: null, amount: null, authorizationNonce: null, validBefore: null }),
      );
    });
  });

  // record は sha256 束縛 + fingerprint の固定長。生の query を保存していた頃は 4KB 超の
  // ゴミ query で record が MAX_RECORD_BYTES を越え、claim ごと fail-open で無効化できた。
  it('5KB のゴミ query でも claim は書かれる (record は固定長・防御を外せない)', async () => {
    const query = `?q=${'a'.repeat(5000)}`;
    expect((await get(SUPPLY, { query })).status).toBe(200);
    expect(kvHold.store.size).toBe(1);
    const stored = [...kvHold.store.values()][0];
    // 生 query は KV に残らない (hash のみ) ので record は常に小さい。
    expect(stored.length).toBeLessThan(256);
    expect(stored).not.toContain('aaaa');
    // よって別 resource への流用は塞がれる。
    expect((await get(BALANCE)).status).toBe(409);
  });

  it('nonce/署名を読めない payload は claim せず従来どおり facilitator 判定へ', async () => {
    const header = Buffer.from(
      JSON.stringify({
        x402Version: 1,
        scheme: 'exact',
        network: 'base',
        payload: { signature: '0xsig', authorization: {} },
      }),
    ).toString('base64');
    const first = await get(SUPPLY, { header });
    expect(first.status).toBe(200);
    const second = await get(BALANCE, { header });
    expect(second.status).toBe(200);
    // claim を挟まないだけで、verify → settle は両 request とも従来どおり走る。
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://facilitator.payai.network/verify',
      'https://facilitator.payai.network/settle',
      'https://facilitator.payai.network/verify',
      'https://facilitator.payai.network/settle',
    ]);
    expect(first.headers.get('X-PAYMENT-RESPONSE')).not.toBeNull();
    expect(second.headers.get('X-PAYMENT-RESPONSE')).not.toBeNull();
  });
});
