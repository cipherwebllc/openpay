// dual-rail リレー (/api/x402/relay/*) の unit テスト。
// 検証の柱: (1) flag OFF で完全 inert (404)・CDP 鍵なしは 503、(2) 掲載メタは registry の
// 登録値のみから注入され呼び出し body 由来の値が facilitator へ流れない (catalog poisoning 防止)、
// (3) facilitator の判定 body は素通し・障害 (5xx) は 503。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getAddress } from 'viem';

const state = vi.hoisted(() => ({
  flags: { enableX402DualRail: true, enableX402Facilitator: true },
  cdpAuth: { keyId: 'k', keySecret: 's' } as
    | { keyId: string; keySecret: string }
    | undefined,
  rateLimited: false,
  bazaarDiscovery: true,
  resource: null as unknown,
  // 出品者が登録した Bazaar のメタの読み取り (lib/x402/bazaarMeta.ts)。既定は「登録なし」。
  bazaarRead: { ok: true, meta: null } as unknown,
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

vi.mock('@/lib/x402/config', () => ({
  x402Config: {
    network: 'base',
    payTo: '0x00000000000000000000000000000000000000FE',
    testMode: false,
    get vanillaFacilitator() {
      return { url: 'https://cdp.example', cdpAuth: state.cdpAuth };
    },
    get bazaarDiscovery() {
      return state.bazaarDiscovery;
    },
    arcGateway: { enabled: false },
  },
}));

vi.mock('@/lib/x402/cdpJwt', () => ({
  generateCdpJwt: () => 'test-jwt',
}));

const ledger = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/lib/x402/settleLedger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/settleLedger')>()),
  recordSettleLedgerAfterResponse: ledger.record,
}));

vi.mock('@/lib/x402/registry', () => ({
  getResource: vi.fn(async () => state.resource),
}));

vi.mock('@/lib/relay/relayGuards', () => ({
  checkIpRateLimit: vi.fn(async () => !state.rateLimited),
}));

vi.mock('@/lib/x402/bazaarMeta', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/bazaarMeta')>()),
  readBazaarMeta: vi.fn(async () => state.bazaarRead),
  readResourceWithBazaarMeta: vi.fn(async () => ({ resource: state.resource, bazaarRead: state.bazaarRead })),
}));

import {
  handleDualRailRelay,
  handleDualRailRequirements,
} from '@/lib/x402/dualRailRelay';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';
import { logger } from '@/lib/logger';
import { getResource } from '@/lib/x402/registry';
import {
  BAZAAR_DESCRIPTION_MAX,
  PAYMENT_REQUIRED_HEADER_MAX,
  readBazaarMeta,
  readResourceWithBazaarMeta,
} from '@/lib/x402/bazaarMeta';
import { buildBazaarQueryExtensionV2 } from '@/lib/x402/v2';

const SELLER = getAddress('0x1111111111111111111111111111111111111111');
const SELLER_USDC = getAddress('0x2222222222222222222222222222222222222222');
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

function record(over: Record<string, unknown> = {}) {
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
    usdc: { payTo: SELLER_USDC, priceUsd: '0.005', serviceName: 'Seller Data' },
    ...over,
  };
}

// v1 X-PAYMENT ヘッダ (base64 JSON)。network は v1 命名 'base'。
function v1Header(network = 'base'): string {
  return Buffer.from(
    JSON.stringify({
      scheme: 'exact',
      network,
      payload: { authorization: {}, signature: '0xsig' },
    }),
    'utf8',
  ).toString('base64');
}

function post(path: string, body: unknown): Request {
  return new Request(`https://open-pay.jp/api/x402/relay/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function reqGet(resourceId?: string): Request {
  const q = resourceId === undefined ? '' : `?resourceId=${resourceId}`;
  return new Request(`https://open-pay.jp/api/x402/relay/requirements${q}`);
}

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  state.flags.enableX402DualRail = true;
  state.flags.enableX402Facilitator = true;
  state.cdpAuth = { keyId: 'k', keySecret: 's' };
  state.rateLimited = false;
  state.bazaarDiscovery = true;
  state.resource = record();
  state.bazaarRead = { ok: true, meta: null };
  fetchMock.mockReset();
  ledger.record.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

function facilitatorReplies(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...extraHeaders },
    }),
  );
}

function extensionResponses(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

describe('dualRailRelay gate', () => {
  it.each(['enableX402DualRail', 'enableX402Facilitator'] as const)(
    'flag OFF (%s) → 404 (完全 inert)',
    async (flag) => {
      state.flags[flag] = false;
      const res = await handleDualRailRelay(
        post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'verify',
      );
      expect(res.status).toBe(404);
      const reqs = await handleDualRailRequirements(reqGet('res-1'));
      expect(reqs.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('CDP 鍵なし → 503 (fallback facilitator へ黙って流さない)', async () => {
    state.cdpAuth = undefined;
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'relay_unconfigured' });
  });

  it.each(['verify', 'settle'] as const)('%s: rate limit 超過 → 429 (掲載も facilitator も読まない)', async (action) => {
    state.rateLimited = true;
    const res = await handleDualRailRelay(
      post(action, { resourceId: 'res-1', paymentHeader: v1Header() }),
      action,
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'rate_limited' });
    expect(checkIpRateLimit).toHaveBeenCalledExactlyOnceWith('x402-dual-rail', null, 60, 60);
    expect(getResource).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('dualRailRelay resolveTarget (登録リソース限定)', () => {
  it.each([
    ['未登録', null],
    ['無効化済', record({ active: false })],
    ['モデレーション hidden', record({ hidden: true })],
    ['USDC 面なし (JPYC のみ出品)', record({ usdc: undefined })],
  ])('%s → 404 resource_not_found', async (_label, resource) => {
    state.resource = resource;
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'resource_not_found' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resourceId 欠落/型不正 → 400', async () => {
    const res = await handleDualRailRelay(
      post('verify', { paymentHeader: v1Header() }),
      'verify',
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_resource_id' });
  });
});

describe('dualRailRequirements', () => {
  it.each([undefined, '', 'a'.repeat(101)])('invalid resource ID %j skips the KV limiter and lookup', async (id) => {
    const res = await handleDualRailRequirements(reqGet(id));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_resource_id' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(checkIpRateLimit).not.toHaveBeenCalled();
    expect(readResourceWithBazaarMeta).not.toHaveBeenCalled();
  });

  it('valid unknown resource ID reaches the lookup without the KV limiter', async () => {
    state.resource = null;
    const res = await handleDualRailRequirements(reqGet('a'.repeat(100)));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'resource_not_found' });
    expect(checkIpRateLimit).not.toHaveBeenCalled();
    expect(readResourceWithBazaarMeta).toHaveBeenCalledExactlyOnceWith('a'.repeat(100));
  });

  it('valid resource ID is served even while the verify/settle limiter is denying', async () => {
    // verify / settle が 429 になる状態でも、requirements は制限を呼ばずに要件を返す。
    state.rateLimited = true;
    const res = await handleDualRailRequirements(reqGet('res-1'));
    expect(res.status).toBe(200);
    expect((await res.json()).resourceId).toBe('res-1');
    expect(checkIpRateLimit).not.toHaveBeenCalled();
    expect(readResourceWithBazaarMeta).toHaveBeenCalledExactlyOnceWith('res-1');
  });

  it('登録値から USDC 要件一式を返す (payTo=出品者・Base USDC・atomic 変換)', async () => {
    const res = await handleDualRailRequirements(reqGet('res-1'));
    expect(res.status).toBe(200);
    // edge に置かない: 409 の後の取り直しが古い要件を受け取ると、価格を変えた後の USDC 決済が止まり続ける
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.resourceId).toBe('res-1');
    expect(body.v1Accepts).toMatchObject({
      scheme: 'exact',
      network: 'base',
      maxAmountRequired: '5000', // $0.005 → 6 桁 atomic
      resource: 'https://seller.example/api/data',
      payTo: SELLER_USDC,
      asset: BASE_USDC,
    });
    expect(body.v2Accept.network).toBe('eip155:8453');
    expect(body.v2Accept.amount).toBe('5000');
    // paymentRequiredHeader はそのまま PAYMENT-REQUIRED に載せられる完成形。
    const decoded = JSON.parse(
      Buffer.from(body.paymentRequiredHeader as string, 'base64').toString('utf8'),
    );
    expect(decoded.x402Version).toBe(2);
    expect(decoded.resource.url).toBe('https://seller.example/api/data');
    expect(decoded.resource.serviceName).toBe('Seller Data');
    expect(decoded.accepts).toEqual([body.v2Accept]);
    expect(decoded.extensions.bazaar.schema).toBeDefined(); // CDP は schema 無しを掲載拒否
  });

  it('resourceId なし → 400', async () => {
    const res = await handleDualRailRequirements(reqGet());
    expect(res.status).toBe(400);
  });

  // CDP は出品者の 402 (PAYMENT-REQUIRED) を読んで Bazaar の掲載を作る。
  describe('出品者が登録した Bazaar のメタを、配る 402 に載せる', () => {
    type Face = { v1Accepts: Record<string, unknown>; v2Accept: Record<string, unknown>; paymentRequiredHeader: string };

    async function face(meta?: Record<string, unknown>): Promise<Face> {
      if (meta) state.bazaarRead = { ok: true, meta: { discoverable: true, updatedAt: 1, ...meta } };
      const res = await handleDualRailRequirements(reqGet('res-1'));
      expect(res.status).toBe(200);
      return (await res.json()) as Face;
    }

    function decode(header: string) {
      return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    }

    // 登録メタを載せる前 (main の b5430cbd) が、この掲載に実際に返した 402。1 バイトも変えない。
    const PLAIN_402 =
      '{"x402Version":2,"resource":{"url":"https://seller.example/api/data","description":"Seller paid data API","mimeType":"application/json","serviceName":"Seller Data"}' +
      ',"accepts":[{"scheme":"exact","network":"eip155:8453","amount":"5000","asset":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","payTo":"0x2222222222222222222222222222222222222222","maxTimeoutSeconds":300,"extra":{"name":"USD Coin","version":"2"}}],"error":"payment_required"' +
      ',"extensions":{"bazaar":{"info":{"input":{"type":"http","method":"GET"}}' +
      ',"schema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"input":{"type":"object","properties":{"type":{"type":"string","const":"http"},"method":{"type":"string","enum":["GET"]}},"required":["type","method"],"additionalProperties":false}},"required":["input"]}}}}';

    it.each([
      ['登録なし', { ok: true, meta: null }],
      ['メタを読めない', { ok: false }],
      [
        'discoverable: false',
        {
          ok: true,
          meta: { discoverable: false, description: 'x', tags: ['x'], output: { example: { x: 1 } }, updatedAt: 1 },
        },
      ],
    ])('%s → 今までと同じ 402', async (_, read) => {
      state.bazaarRead = read;
      const body = await face();
      expect(Buffer.from(body.paymentRequiredHeader, 'base64').toString('utf8')).toBe(PLAIN_402);
      expect(body.paymentRequiredHeader).toBe(Buffer.from(PLAIN_402, 'utf8').toString('base64'));
    });

    it('説明・tags・出力の例を載せ、schema は載せない。支払いの条件 (accepts・v1Accepts) と URL は変えない', async () => {
      const plain = await face();
      const example = { state: 'paid', result: { changed: true } };
      const body = await face({
        description: 'Compares public pages with their previous snapshot.',
        tags: ['web-diff', 'monitoring'],
        output: { example, schema: { properties: { state: { const: 'paid' } }, required: ['state'] } },
      });
      expect(body.v1Accepts).toEqual(plain.v1Accepts);
      expect(body.v2Accept).toEqual(plain.v2Accept);
      const required = decode(body.paymentRequiredHeader);
      expect(required.accepts).toEqual([plain.v2Accept]);
      expect(required.resource).toEqual({
        url: 'https://seller.example/api/data',
        description: 'Compares public pages with their previous snapshot.',
        mimeType: 'application/json',
        serviceName: 'Seller Data',
        tags: ['web-diff', 'monitoring'],
      });
      expect(required.extensions).toEqual({ bazaar: buildBazaarQueryExtensionV2({ output: { example } }) });
      expect(required.extensions.bazaar.info.output).toEqual({ type: 'json', example });
      expect(JSON.stringify(required.extensions.bazaar.schema.properties.output)).not.toContain('paid');
    });

    it('説明の無い登録 → 掲載の description のまま', async () => {
      const required = decode((await face({ tags: ['web'] })).paymentRequiredHeader);
      expect(required.resource.description).toBe('Seller paid data API');
      expect(required.resource.tags).toEqual(['web']);
    });

    // 例の文字数 n を 1 ずつ増やし、上限ちょうどの前後を見る。
    async function headerWithExample(n: number) {
      const { paymentRequiredHeader } = await face({ tags: ['web'], output: { example: { text: 'a'.repeat(n) } } });
      return { header: paymentRequiredHeader, output: decode(paymentRequiredHeader).extensions.bazaar.info.output };
    }

    // 例が載る、いちばん大きい n。
    async function largestFittingExample(): Promise<number> {
      const base = (await headerWithExample(0)).header.length;
      let n = Math.floor(((PAYMENT_REQUIRED_HEADER_MAX - base) * 3) / 4) - 6;
      expect((await headerWithExample(n)).output).toBeDefined();
      while ((await headerWithExample(n + 1)).output) n += 1;
      return n;
    }

    it('ヘッダが上限を超えるときは、登録が無いときと同じ 402 にする (例だけを外した中間の形は返さない)', async () => {
      const n = await largestFittingExample();
      const fits = await headerWithExample(n);
      expect(fits.header).toHaveLength(PAYMENT_REQUIRED_HEADER_MAX); // ちょうど上限までは載せる
      expect(fits.output.example.text).toHaveLength(n);
      expect(decode(fits.header).resource.tags).toEqual(['web']);

      const over = await headerWithExample(n + 1);
      expect(Buffer.from(over.header, 'base64').toString('utf8')).toBe(PLAIN_402);
    });

    it('例を載せた 402 を買い手が写して返しても、支払いヘッダは 8 KB に収まる (1,024 バイトの署名でも)', async () => {
      const required = decode((await headerWithExample(await largestFittingExample())).header);
      // @x402/core の x402Client が作る形: resource と extensions を 402 から写す。
      const paymentSignature = Buffer.from(
        JSON.stringify({
          x402Version: 2,
          payload: {
            authorization: {
              from: SELLER, to: SELLER_USDC, value: '5000', validAfter: '1797900000', validBefore: '1797900300',
              nonce: `0x${'ab'.repeat(32)}`,
            },
            signature: `0x${'cd'.repeat(1024)}`,
          },
          extensions: required.extensions,
          resource: required.resource,
          accepted: required.accepts[0],
        }),
        'utf8',
      ).toString('base64');
      expect(paymentSignature.length).toBeLessThanOrEqual(8 * 1024);
    });

    it('例が無くても、長い URL と長い日本語の説明で上限を超えれば、登録が無いときと同じ 402', async () => {
      state.resource = record({ url: `https://seller.example/${'p'.repeat(1000)}` });
      const plain = (await face()).paymentRequiredHeader;
      const description = '説'.repeat(BAZAAR_DESCRIPTION_MAX);
      const body = await face({ description, tags: ['web'] });
      expect(body.paymentRequiredHeader).toBe(plain);
      // 同じ URL でも、短い説明なら載る。
      const short = decode((await face({ description: 'Short', tags: ['web'] })).paymentRequiredHeader);
      expect(short.resource).toMatchObject({ description: 'Short', tags: ['web'] });
    });
  });
});

describe('dualRailRelay verify/settle', () => {
  it('支払いヘッダなし / 形不一致 → 400 invalid_payment_payload (facilitator 不着)', async () => {
    for (const body of [
      { resourceId: 'res-1' },
      { resourceId: 'res-1', paymentHeader: v1Header('polygon') }, // network 不一致
      { resourceId: 'res-1', paymentHeader: 'not-base64-json' },
    ]) {
      const res = await handleDualRailRelay(post('verify', body), 'verify');
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_payment_payload' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('JSON でない body → 400', async () => {
    const res = await handleDualRailRelay(
      new Request('https://open-pay.jp/api/x402/relay/verify', {
        method: 'POST',
        body: 'not-json',
      }),
      'verify',
    );
    expect(res.status).toBe(400);
  });

  it('verify: 判定 body を素通しし、wire は registry の登録値だけを載せる', async () => {
    facilitatorReplies(200, { isValid: true, payer: '0xabc' });
    const res = await handleDualRailRelay(
      post('verify', {
        resourceId: 'res-1',
        paymentHeader: v1Header(),
        // 呼び出し側が掲載メタを差し込もうとしても無視される (catalog poisoning 防止)。
        resource: { url: 'https://evil.example/spam', description: 'spam' },
      }),
      'verify',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isValid: true, payer: '0xabc' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://cdp.example/verify');
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer test-jwt',
    );
    const wire = JSON.parse(init.body as string);
    expect(wire.x402Version).toBe(2);
    expect(wire.paymentPayload.resource.url).toBe('https://seller.example/api/data');
    expect(wire.paymentPayload.resource.description).toBe('Seller paid data API');
    expect(wire.paymentPayload.resource.serviceName).toBe('Seller Data');
    expect(wire.paymentPayload.accepted.payTo).toBe(SELLER_USDC);
    expect(wire.paymentPayload.extensions.bazaar).toBeDefined();
    expect(JSON.stringify(wire)).not.toContain('evil.example');
  });

  it('X402_BAZAAR_DISCOVERY=off: 中継も宣言を送らない (判定・掲載メタはそのまま)', async () => {
    state.bazaarDiscovery = false;
    facilitatorReplies(200, { success: true, transaction: '0xtx', payer: '0xabc' });
    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'settle',
    );
    expect(res.status).toBe(200);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const wire = JSON.parse(init.body as string);
    expect(wire.paymentPayload.extensions).toBeUndefined();
    expect(wire.paymentPayload.resource.url).toBe('https://seller.example/api/data');
    expect(wire.paymentPayload.resource.description).toBe('Seller paid data API');
    expect(ledger.record).toHaveBeenCalledTimes(1);
  });

  it('verify: CDP の 4xx 判定 body (isValid:false) も素通し (障害と混同しない)', async () => {
    facilitatorReplies(400, { isValid: false, invalidReason: 'invalid_payload' });
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      isValid: false,
      invalidReason: 'invalid_payload',
    });
  });

  it('settle: /settle に届き success body を素通し', async () => {
    facilitatorReplies(200, { success: true, transaction: '0xtx', payer: '0xabc' });
    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'settle',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, transaction: '0xtx' });
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      'https://cdp.example/settle',
    );
    // 運営台帳: 出品者の payTo・登録 URL・USDC 表示単位で 1 行。
    expect(ledger.record).toHaveBeenCalledTimes(1);
    expect(ledger.record.mock.calls[0][0]).toMatchObject({
      source: 'usdc-dual-rail',
      resource: 'https://seller.example/api/data',
      payer: '0xabc',
      payTo: SELLER_USDC,
      amount: '0.005',
      asset: 'USDC',
      tx: '0xtx',
    });
  });

  describe('出品者が登録した Bazaar のメタを CDP に送る', () => {
    async function wireFor(action: 'verify' | 'settle') {
      facilitatorReplies(200, action === 'verify'
        ? { isValid: true, payer: '0xabc' }
        : { success: true, transaction: '0xtx', payer: '0xabc' });
      const res = await handleDualRailRelay(
        post(action, { resourceId: 'res-1', paymentHeader: v1Header() }),
        action,
      );
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      return { res, wire: JSON.parse(init.body as string) };
    }

    it.each(['verify', 'settle'] as const)('%s: 登録なし → 今までと同じ wire (登録の description・最小形の宣言)', async (action) => {
      const { res, wire } = await wireFor(action);
      expect(res.status).toBe(200);
      expect(readBazaarMeta).toHaveBeenCalledWith('res-1');
      expect(wire.paymentPayload.resource).toEqual({
        url: 'https://seller.example/api/data',
        description: 'Seller paid data API',
        mimeType: 'application/json',
        serviceName: 'Seller Data',
      });
      expect(wire.paymentPayload.extensions).toEqual({ bazaar: buildBazaarQueryExtensionV2() });
    });

    it('登録あり → 説明・tags・出力の例と schema を載せる (URL・受取先・serviceName は登録のまま)', async () => {
      const output = {
        example: { state: 'paid', result: { changed: true } },
        schema: { properties: { state: { type: 'string', const: 'paid' } }, required: ['state'] },
      };
      state.bazaarRead = {
        ok: true,
        meta: {
          discoverable: true,
          description: 'Compares public pages with their previous snapshot.',
          tags: ['web-diff', 'monitoring'],
          output,
          updatedAt: 1,
        },
      };
      const { res, wire } = await wireFor('settle');
      expect(res.status).toBe(200);
      expect(wire.paymentPayload.resource).toEqual({
        url: 'https://seller.example/api/data',
        description: 'Compares public pages with their previous snapshot.',
        mimeType: 'application/json',
        serviceName: 'Seller Data',
        tags: ['web-diff', 'monitoring'],
      });
      expect(wire.paymentPayload.accepted.payTo).toBe(SELLER_USDC);
      expect(wire.paymentPayload.extensions).toEqual({ bazaar: buildBazaarQueryExtensionV2({ output }) });
      expect(wire.paymentPayload.extensions.bazaar.info.output).toEqual({ type: 'json', example: output.example });
    });

    it('説明だけの登録 → 宣言は最小形のまま、説明を差し替える', async () => {
      state.bazaarRead = { ok: true, meta: { discoverable: true, description: 'Short Bazaar text', updatedAt: 1 } };
      const { wire } = await wireFor('verify');
      expect(wire.paymentPayload.resource.description).toBe('Short Bazaar text');
      expect(wire.paymentPayload.resource.tags).toBeUndefined();
      expect(wire.paymentPayload.extensions).toEqual({ bazaar: buildBazaarQueryExtensionV2() });
    });

    it('discoverable: false → 宣言しない (説明も tags も登録の値を使わない)', async () => {
      state.bazaarRead = {
        ok: true,
        meta: { discoverable: false, description: 'unused', tags: ['unused'], updatedAt: 1 },
      };
      const { res, wire } = await wireFor('settle');
      expect(res.status).toBe(200);
      expect(wire.paymentPayload.extensions).toBeUndefined();
      expect(wire.paymentPayload.resource.description).toBe('Seller paid data API');
      expect(wire.paymentPayload.resource.tags).toBeUndefined();
      expect(ledger.record).toHaveBeenCalledTimes(1);
    });

    it('メタを読めない → 宣言せずに支払いはそのまま中継し、警告を残す', async () => {
      state.bazaarRead = { ok: false };
      const warn = vi.spyOn(logger, 'warn');
      const { res, wire } = await wireFor('settle');
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, transaction: '0xtx' });
      expect(wire.paymentPayload.extensions).toBeUndefined();
      expect(wire.paymentPayload.resource.description).toBe('Seller paid data API');
      expect(ledger.record).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('x402.dualrail.bazaar_meta_unavailable', {
        resourceId: 'res-1',
        action: 'settle',
      });
    });

    it('rate limit の要求・形の合わない ID ではメタを読まない', async () => {
      state.rateLimited = true;
      const limited = await handleDualRailRelay(
        post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'verify',
      );
      expect(limited.status).toBe(429);
      state.rateLimited = false;
      for (const resourceId of [undefined, '', 'x'.repeat(101), 1]) {
        const res = await handleDualRailRelay(
          post('verify', { resourceId, paymentHeader: v1Header() }),
          'verify',
        );
        expect(res.status).toBe(400);
      }
      expect(readBazaarMeta).not.toHaveBeenCalled();
    });

    it('掲載の読み取りと同時に読み始め、掲載が無ければ待たずに 404 (CDP に送らない)', async () => {
      state.resource = null;
      const missing = await handleDualRailRelay(
        post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'verify',
      );
      expect(missing.status).toBe(404);
      expect(readBazaarMeta).toHaveBeenCalledWith('res-1');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('別のゾーンの Worker の要求: CF-Worker をログに残し、verify / settle の枠はゾーンごとに数える', () => {
    const workerHeaders = {
      'x-vercel-forwarded-for': '173.245.48.10',
      'cf-connecting-ip': '2a06:98c0:3600::103',
      'cf-worker': 'appfav.net',
    };

    it('requirements と verify / settle の両方で残し、応答は変えない', async () => {
      const recordLog = vi.spyOn(logger, 'record');
      const reqs = await handleDualRailRequirements(
        new Request('https://open-pay.jp/api/x402/relay/requirements?resourceId=res-1', { headers: workerHeaders }),
      );
      expect(reqs.status).toBe(200);
      expect(recordLog).toHaveBeenCalledWith('net.cross_zone_worker', { route: 'requirements', cfWorker: 'appfav.net' });

      facilitatorReplies(200, { isValid: true, payer: '0xabc' });
      const res = await handleDualRailRelay(
        new Request('https://open-pay.jp/api/x402/relay/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...workerHeaders },
          body: JSON.stringify({ resourceId: 'res-1', paymentHeader: v1Header() }),
        }),
        'verify',
      );
      expect(res.status).toBe(200);
      expect(recordLog).toHaveBeenCalledWith('net.cross_zone_worker', { route: 'relay', cfWorker: 'appfav.net' });
    });

    it('ふつうの要求では残さない', async () => {
      const recordLog = vi.spyOn(logger, 'record');
      await handleDualRailRequirements(reqGet('res-1'));
      expect(recordLog).not.toHaveBeenCalledWith('net.cross_zone_worker', expect.anything());
    });

    const verifyFrom = (headers: Record<string, string>) =>
      handleDualRailRelay(
        new Request('https://open-pay.jp/api/x402/relay/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ resourceId: 'res-1', paymentHeader: v1Header() }),
        }),
        'verify',
      );

    it('Worker の verify はゾーン (小文字) の枠で数え、IP の枠は使わない', async () => {
      facilitatorReplies(200, { isValid: true, payer: '0xabc' });
      const res = await verifyFrom({ ...workerHeaders, 'cf-worker': 'AppFav.net' });
      expect(res.status).toBe(200);
      expect(checkIpRateLimit).toHaveBeenCalledExactlyOnceWith('x402-dual-rail-zone', 'appfav.net', 60, 60);
    });

    it('ゾーンの枠を使い切ったら 429 (応答は IP の枠と同じ)', async () => {
      state.rateLimited = true;
      const res = await verifyFrom(workerHeaders);
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: 'rate_limited' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('Worker の IP でも CF-Worker が無い・ゾーン名の形でない → 今までどおり IP の枠', async () => {
      for (const headers of [
        { 'x-vercel-forwarded-for': '173.245.48.10', 'cf-connecting-ip': '2a06:98c0:3600::103' },
        { ...workerHeaders, 'cf-worker': 'bad zone:name' },
      ]) {
        vi.mocked(checkIpRateLimit).mockClear();
        facilitatorReplies(200, { isValid: true, payer: '0xabc' });
        await verifyFrom(headers);
        expect(vi.mocked(checkIpRateLimit).mock.calls[0]?.[0]).toBe('x402-dual-rail');
      }
    });

    it('Cloudflare を通らずに Worker の IP と CF-Worker を名乗る要求 → ゾーンの枠にならない', async () => {
      facilitatorReplies(200, { isValid: true, payer: '0xabc' });
      await verifyFrom({ ...workerHeaders, 'x-vercel-forwarded-for': '198.51.100.7' });
      expect(vi.mocked(checkIpRateLimit).mock.calls[0]?.[0]).toBe('x402-dual-rail');
    });
  });

  describe('EXTENSION-RESPONSES (Bazaar の受け付け状態) を出品者へ写す', () => {
    it('settle 成功: CDP のヘッダを同じ値で写し、判定 body は変えず、Bazaar の状態をログに残す', async () => {
      const recordLog = vi.spyOn(logger, 'record');
      const header = extensionResponses({ bazaar: { status: 'success' } });
      facilitatorReplies(
        200,
        { success: true, transaction: '0xtx', payer: '0xabc' },
        { 'EXTENSION-RESPONSES': header },
      );
      const res = await handleDualRailRelay(
        post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'settle',
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('EXTENSION-RESPONSES')).toBe(header);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ success: true, transaction: '0xtx', payer: '0xabc' });
      expect(ledger.record).toHaveBeenCalledTimes(1);
      expect(recordLog).toHaveBeenCalledWith('x402.dualrail.extension_responses', {
        action: 'settle',
        resourceId: 'res-1',
        extensions: ['bazaar'],
        bazaarStatus: 'success',
        bazaarRejectedReason: null,
      });
    });

    it('verify の否定判定 (CDP の 4xx 判定 body) でも写し、断られた理由をログに残す', async () => {
      const recordLog = vi.spyOn(logger, 'record');
      const reason = 'input does not match schema '.repeat(20);
      const header = extensionResponses({ bazaar: { status: 'rejected', rejectedReason: reason } });
      facilitatorReplies(
        400,
        { isValid: false, invalidReason: 'invalid_payload' },
        { 'EXTENSION-RESPONSES': header },
      );
      const res = await handleDualRailRelay(
        post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'verify',
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('EXTENSION-RESPONSES')).toBe(header);
      expect(await res.json()).toEqual({ isValid: false, invalidReason: 'invalid_payload' });
      expect(recordLog).toHaveBeenCalledWith(
        'x402.dualrail.extension_responses',
        expect.objectContaining({
          action: 'verify',
          bazaarStatus: 'rejected',
          bazaarRejectedReason: reason.slice(0, 200),
        }),
      );
    });

    it.each([
      ['base64 でない', 'not base64!'],
      ['JSON でない', Buffer.from('not json', 'utf8').toString('base64')],
      ['オブジェクトでない (配列)', extensionResponses([{ status: 'success' }])],
      ['大きすぎる', extensionResponses({ bazaar: { status: 'success', pad: 'x'.repeat(4000) } })],
    ])('%s ヘッダは写さず、判定 body はそのまま返す', async (_label, header) => {
      const recordLog = vi.spyOn(logger, 'record');
      facilitatorReplies(
        200,
        { success: true, transaction: '0xtx', payer: '0xabc' },
        { 'EXTENSION-RESPONSES': header },
      );
      const res = await handleDualRailRelay(
        post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'settle',
      );
      expect(res.status).toBe(200);
      expect(res.headers.has('EXTENSION-RESPONSES')).toBe(false);
      expect(await res.json()).toEqual({ success: true, transaction: '0xtx', payer: '0xabc' });
      expect(ledger.record).toHaveBeenCalledTimes(1);
      expect(recordLog).not.toHaveBeenCalledWith('x402.dualrail.extension_responses', expect.anything());
    });

    it('CDP がヘッダを付けないときは何も足さない', async () => {
      facilitatorReplies(200, { isValid: true, payer: '0xabc' });
      const res = await handleDualRailRelay(
        post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'verify',
      );
      expect(res.status).toBe(200);
      expect(res.headers.has('EXTENSION-RESPONSES')).toBe(false);
    });

    it('facilitator の障害 (5xx) では、ヘッダがあっても写さず 503 のまま', async () => {
      facilitatorReplies(
        502,
        { error: 'bad gateway' },
        { 'EXTENSION-RESPONSES': extensionResponses({ bazaar: { status: 'success' } }) },
      );
      const res = await handleDualRailRelay(
        post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'settle',
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'facilitator_unavailable' });
      expect(res.headers.has('EXTENSION-RESPONSES')).toBe(false);
      expect(ledger.record).not.toHaveBeenCalled();
    });

    it('判定の形でない 4xx で断られた verify (200 + isValid:false) には写さない', async () => {
      facilitatorReplies(
        400,
        { errorType: 'invalid_request', errorMessage: 'bad', correlationId: 'c-2' },
        { 'EXTENSION-RESPONSES': extensionResponses({ bazaar: { status: 'success' } }) },
      );
      const res = await handleDualRailRelay(
        post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
        'verify',
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ isValid: false, invalidReason: 'unexpected_verify_error' });
      expect(res.headers.has('EXTENSION-RESPONSES')).toBe(false);
    });
  });

  it('verify では台帳に書かない (settle 成功だけ)', async () => {
    facilitatorReplies(200, { isValid: true, payer: '0xabc' });
    await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('B14: CDP settle 409 + success:true returns 503 without forwarding success or recording settlement', async () => {
    facilitatorReplies(409, { success: true, transaction: '0xtx', payer: '0xabc' });
    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'settle',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://cdp.example/settle');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'facilitator_unavailable' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.has('PAYMENT-RESPONSE')).toBe(false);
    expect(res.headers.has('X-PAYMENT-RESPONSE')).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  // 2026-11-24 Sentry: CDP が判定の形でない 400 (要求そのものを断った) を返したとき、「使えない」(503) として理由なしで
  // 記録していた。断られたとして理由を記録し、verify はお金を動かさないので判定の形で返す。
  const CDP_REJECT = { errorType: 'invalid_request', errorMessage: 'paymentPayload.payload is invalid', correlationId: 'c-1' };

  it('verify: CDP が判定の形でない 400 で断ったら、200 + isValid:false で返し、理由を記録する', async () => {
    const warn = vi.spyOn(logger, 'warn');
    facilitatorReplies(400, CDP_REJECT);
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isValid: false, invalidReason: 'unexpected_verify_error' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(warn).toHaveBeenCalledWith('x402.dualrail.facilitator_rejected', {
      action: 'verify',
      resourceId: 'res-1',
      status: 400,
      reason: 'errorType=invalid_request correlationId=c-1 errorMessage=paymentPayload.payload is invalid',
    });
    expect(warn).not.toHaveBeenCalledWith('x402.dualrail.facilitator_unavailable', expect.anything());
  });

  it('settle: CDP が判定の形でない 400 で断っても、応答は従来どおり 503 (送金前と言い切れない)・理由は記録する', async () => {
    const warn = vi.spyOn(logger, 'warn');
    facilitatorReplies(400, CDP_REJECT);
    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'settle',
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'facilitator_unavailable' });
    expect(res.headers.has('PAYMENT-RESPONSE')).toBe(false);
    expect(res.headers.has('X-PAYMENT-RESPONSE')).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'x402.dualrail.facilitator_rejected',
      expect.objectContaining({ action: 'settle', status: 400 }),
    );
    // 形の合わない要求でも出るので、1 件目で通知する名前では記録しない。
    expect(warn).not.toHaveBeenCalledWith('x402.dualrail.settle_unavailable', expect.anything());
  });

  async function rejectedReason(body: unknown): Promise<string> {
    const warn = vi.spyOn(logger, 'warn');
    warn.mockClear();
    facilitatorReplies(422, body);
    await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    const call = warn.mock.calls.find(([msg]) => msg === 'x402.dualrail.facilitator_rejected');
    return (call?.[1] as { reason: string }).reason;
  }

  it('断った理由は語の項目と文の項目だけを短く記録し、body の残りは記録しない', async () => {
    const address = `0x${'cd'.repeat(20)}`;
    const reason = await rejectedReason({
      errorType: 'invalid_request',
      error: 'bad\nsignature', // 語の形でない → 記録しない
      errorMessage: `payer ${address} ${'x'.repeat(400)}`,
      paymentPayload: { signature: `0x${'ab'.repeat(65)}` },
    });
    expect(reason.startsWith(`errorType=invalid_request errorMessage=payer ${address} xxx`)).toBe(true);
    expect(reason).not.toContain('bad');
    expect(reason).not.toContain('paymentPayload');
    expect(reason.length).toBe(200);
  });

  it.each([
    ['0x の付いた署名', `0x${'ab'.repeat(65)}`],
    ['0x の無い長い 16 進', 'ab'.repeat(48)],
    ['0X と大文字', `0X${'CD'.repeat(40)}`],
  ])('65 桁以上の 16 進は伏せる (%s)', async (_label, hex) => {
    const reason = await rejectedReason({ errorMessage: `bad value ${hex} end` });
    expect(reason).toBe('errorMessage=bad value [redacted] end');
  });

  it.each([
    ['JSON の値', 'invalid paymentPayload: {"payload":{"reference":"order-17"}}', 'errorMessage=invalid paymentPayload:'],
    ['配列', 'unexpected fields [reference, memo]', 'errorMessage=unexpected fields'],
    ['値の引用', 'bad reference "order-17" in payload', 'errorMessage=bad reference [quoted] in payload'],
    ['バッククォートの値', 'got `0.5 USDC` expected more', 'errorMessage=got [quoted] expected more'],
    ['名前の形の値の引用', 'unknown network "base" here', 'errorMessage=unknown network [quoted] here'],
    ['一重引用符の値 (そこで止める)', "bad value 'order 17' here", 'errorMessage=bad value'],
    ['一重引用符の中の語の途中の アポストロフィ', "bad value 'don't retry' here", 'errorMessage=bad value'],
    ['閉じていない引用', 'bad value "order-17 and more', 'errorMessage=bad value'],
    ['引用の中のエスケープ', 'bad value "a\\"b" more', 'errorMessage=bad value'],
    ['エスケープ', 'bad value \\u0041 more', 'errorMessage=bad value'],
    ['制御文字', 'bad value order\u0001 17 more', 'errorMessage=bad value order'],
    ['引用の中の制御文字', 'bad value "/order\u000117" more', 'errorMessage=bad value'],
    ['引用で包んだ JSON', 'bad value "{"reference":"order-17"}" more', 'errorMessage=bad value'],
    ['引用の中の角かっこ', 'bad value `[1, 2]` more', 'errorMessage=bad value'],
    ['引用の無い説明', 'paymentPayload.payload is invalid', 'errorMessage=paymentPayload.payload is invalid'],
    [
      'CDP の形式の拒否 (語の途中の アポストロフィと項目の path)',
      'request body has an error: doesn\'t match schema (oneOf): Error at "/paymentPayload/resource/description": too long',
      'errorMessage=request body has an error: doesn\'t match schema (oneOf): Error at "/paymentPayload/resource/description": too long',
    ],
  ])('文の項目は値の引用を残さず、項目の path は残す (%s)', async (_label, message, expected) => {
    expect(await rejectedReason({ errorMessage: message })).toBe(expected);
  });

  it('200 字の切れ目にまたがる署名も、切る前に伏せる (先頭だけが残らない)', async () => {
    const hex = 'ab'.repeat(65);
    const reason = await rejectedReason({ errorMessage: `${'x'.repeat(170)} ${hex} tail` });
    expect(reason).toBe(`errorMessage=${'x'.repeat(170)} [redacted] tail`);
    expect(reason).not.toContain('abab');
  });

  it.each([401, 403, 404, 408, 425, 429])('CDP の %s (こちらの障害・一時的) は「断られた」とせず、従来どおり 503 と facilitator_unavailable', async (status) => {
    const warn = vi.spyOn(logger, 'warn');
    warn.mockClear();
    facilitatorReplies(status, { errorType: 'rate_limit_exceeded' });
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'facilitator_unavailable' });
    expect(warn).toHaveBeenCalledWith('x402.dualrail.facilitator_unavailable', {
      action: 'verify',
      resourceId: 'res-1',
      error: `facilitator /verify HTTP ${status}`,
    });
    expect(warn).not.toHaveBeenCalledWith('x402.dualrail.facilitator_rejected', expect.anything());
  });

  it('記録できる理由が無ければ no_reason', async () => {
    expect(await rejectedReason({ errorType: 'has space', errorMessage: '{"only":"quoted"}' })).toBe('no_reason');
  });

  it('verify: 否定と肯定が混ざった 4xx は判定として素通しせず、固定の isValid:false で返す', async () => {
    facilitatorReplies(409, { isValid: false, success: true });
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isValid: false, invalidReason: 'unexpected_verify_error' });
  });

  it('settle: 否定と肯定が混ざった 4xx は 503 で、台帳にも支払いの応答ヘッダにも進まない', async () => {
    facilitatorReplies(409, { success: false, isValid: true, transaction: '0xtx' });
    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'settle',
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'facilitator_unavailable' });
    expect(res.headers.has('PAYMENT-RESPONSE')).toBe(false);
    expect(res.headers.has('X-PAYMENT-RESPONSE')).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('facilitator 5xx は従来どおり「使えない」として記録する (断られたとは記録しない)', async () => {
    const warn = vi.spyOn(logger, 'warn');
    facilitatorReplies(502, { errorType: 'bad_gateway' });
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'verify',
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'facilitator_unavailable' });
    expect(warn).toHaveBeenCalledWith('x402.dualrail.facilitator_unavailable', {
      action: 'verify',
      resourceId: 'res-1',
      error: 'facilitator /verify HTTP 502',
    });
    expect(warn).not.toHaveBeenCalledWith('x402.dualrail.facilitator_rejected', expect.anything());
  });

  it('facilitator 5xx → 503 (判定なしを成功にも失敗にも見せない)', async () => {
    facilitatorReplies(500, { error: 'boom' });
    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'settle',
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'facilitator_unavailable' });
  });

  it('CDP の settlement_pending (500) は、再送せず、ほかの 5xx と同じ 503 で、取引を記録に残す', async () => {
    const warn = vi.spyOn(logger, 'warn');
    warn.mockClear();
    facilitatorReplies(500, { success: false, errorReason: 'settlement_pending', transaction: `0x${'ab'.repeat(32)}` });
    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'settle',
    );
    expect([res.status, await res.json()]).toEqual([503, { error: 'facilitator_unavailable' }]);
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([
      ['x402.dualrail.settle_unavailable', {
        action: 'settle', resourceId: 'res-1', error: 'facilitator /settle HTTP 500', transaction: `0x${'ab'.repeat(32)}`,
      }],
    ]);
  });

  const SENT_TX = `0x${'ab'.repeat(32)}`;
  it.each<[string, () => Promise<Response>, number, unknown, string, string?]>([
    ['時間切れ', () => Promise.reject(new Error('timeout')), 503, { error: 'facilitator_unavailable' }, 'timeout'],
    ['5xx', () => Promise.resolve(Response.json({}, { status: 502 })), 503, { error: 'facilitator_unavailable' }, 'facilitator /settle HTTP 502'],
    ['判定として届いた未確定', () => Promise.resolve(Response.json({ success: false, errorReason: 'settlement_pending' })), 200, { success: false, errorReason: 'settlement_pending' }, 'settlement_pending'],
    ['未確定と取引', () => Promise.resolve(Response.json({ success: false, errorReason: 'settlement_pending', transaction: SENT_TX })), 200, { success: false, errorReason: 'settlement_pending', transaction: SENT_TX }, 'settlement_pending', SENT_TX],
    ['判定の形でない 200', () => Promise.resolve(Response.json({ status: 'ok' })), 200, { status: 'ok' }, 'indeterminate settle judgment'],
  ])('settle の結果が分からないとき (%s) は、verify の失敗と別の名前で記録する', async (_, reply, status, body, error, transaction?: string) => {
    const warn = vi.spyOn(logger, 'warn');
    warn.mockClear();
    vi.mocked(globalThis.fetch).mockImplementation(reply);
    const res = await handleDualRailRelay(
      post('settle', { resourceId: 'res-1', paymentHeader: v1Header() }),
      'settle',
    );
    expect([res.status, await res.json()]).toEqual([status, body]);
    expect(warn.mock.calls).toEqual([
      ['x402.dualrail.settle_unavailable', { action: 'settle', resourceId: 'res-1', error, ...(transaction ? { transaction } : {}) }],
    ]);
  });

  it.each([
    ['settle', { success: true, transaction: '0xtx' }],
    ['settle', { success: false, errorReason: 'insufficient_funds' }],
    ['verify', { isValid: true, payer: '0xabc' }],
    ['verify', { isValid: false, invalidReason: 'insufficient_funds' }],
  ] as const)(
    '%s の判定が出たとき (%o) は、分からなかったとは記録しない',
    async (action, judgment) => {
      const warn = vi.spyOn(logger, 'warn');
      warn.mockClear();
      facilitatorReplies(200, judgment);
      await handleDualRailRelay(post(action, { resourceId: 'res-1', paymentHeader: v1Header() }), action);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('v2 PAYMENT-SIGNATURE ヘッダも受理する (accepted は要件一式と一致)', async () => {
    // 出品者は requirements の v2Accept をそのまま 402 に載せ、購入者 client がそれを
    // accepted に写して支払う — その round-trip を再現する。
    const reqs = await handleDualRailRequirements(reqGet('res-1'));
    const { v2Accept } = await reqs.json();
    const header = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: v2Accept,
        payload: { authorization: {}, signature: '0xsig' },
      }),
      'utf8',
    ).toString('base64');
    facilitatorReplies(200, { isValid: true, payer: '0xabc' });
    const res = await handleDualRailRelay(
      post('verify', { resourceId: 'res-1', paymentSignatureHeader: header }),
      'verify',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isValid: true, payer: '0xabc' });
  });
});


describe('seller-pinned relay snapshot', () => {
  it.each(['verify', 'settle'] as const)('%s refuses a recipient edit after requirements were pinned', async (action) => {
    const face = await (await handleDualRailRequirements(reqGet('res-1'))).json();
    state.resource = record({ usdc: { ...record().usdc, payTo: SELLER } });
    const res = await handleDualRailRelay(post(action, {
      resourceId: 'res-1', paymentHeader: v1Header(), paymentRequirements: face.v1Accepts,
    }), action);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'requirements_mismatch' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('uses the registry snapshot for verify and settle and refuses a later price change', async () => {
    const face = await (await handleDualRailRequirements(reqGet('res-1'))).json();
    const body = { resourceId: 'res-1', paymentHeader: v1Header(), paymentRequirements: face.v1Accepts };
    facilitatorReplies(200, { isValid: true });
    expect((await handleDualRailRelay(post('verify', body), 'verify')).status).toBe(200);
    facilitatorReplies(200, { success: true });
    expect((await handleDualRailRelay(post('settle', body), 'settle')).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    state.resource = record({ usdc: { ...record().usdc, priceUsd: '1' } });
    expect((await handleDualRailRelay(post('settle', body), 'settle')).status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});


describe('relay money-field comparison', () => {
  it.each(['verify', 'settle'] as const)('%s ignores display metadata changes but uses registry metadata', async (action) => {
    const face = await (await handleDualRailRequirements(reqGet('res-1'))).json();
    state.resource = record({ description: 'Updated description', url: 'https://seller.example/new' });
    facilitatorReplies(200, action === 'verify' ? { isValid: true } : { success: true });
    const res = await handleDualRailRelay(post(action, {
      resourceId: 'res-1', paymentHeader: v1Header(), paymentRequirements: face.v1Accepts,
    }), action);
    expect(res.status).toBe(200);
    const wire = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(wire.paymentPayload.resource.description).toBe('Updated description');
    expect(wire.paymentPayload.resource.url).toBe('https://seller.example/new');
    expect(wire.paymentRequirements.payTo).toBe(SELLER_USDC);
  });

  it.each(['payTo', 'maxAmountRequired', 'asset', 'network', 'scheme'])('still rejects changed %s before facilitator I/O', async (field) => {
    const face = await (await handleDualRailRequirements(reqGet('res-1'))).json();
    const res = await handleDualRailRelay(post('verify', {
      resourceId: 'res-1', paymentHeader: v1Header(),
      paymentRequirements: { ...face.v1Accepts, [field]: 'substituted' },
    }), 'verify');
    expect(res.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
