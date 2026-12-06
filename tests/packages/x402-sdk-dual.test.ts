// createDualGate / createListingClient (packages/x402-sdk) の unit テスト。
// 検証の柱: (1) USDC 面の障害は JPYC のみへ degrade (本体を止めない)、(2) レール振り分け
// (PAYMENT-SIGNATURE / x-payment の network) とリレー中継、(3) 402 への USDC accepts 追記、
// (4) listing client の attested 明示必須 + SIWE cookie の往復。

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseResourceInput } from '@/lib/x402/registry';

const SDK_ENTRY = resolve(process.cwd(), 'packages/x402-sdk/src/index.mjs');
const OPENPAY_ORIGIN = 'https://openpay.test';
const RESOURCE = 'https://seller.test/api/paid/report';
const RESOURCE_ID = 'res-dual-1';

type AnySdk = {
  createDualGate: (options: Record<string, unknown>) => {
    handle: (request: Request) => Promise<Response | { paymentResponseHeader: string }>;
    verify: (
      request: Request,
    ) => Promise<Response | { settle: () => Promise<Response | { paymentResponseHeader: string }> }>;
  };
  createListingClient: (options: Record<string, unknown>) => {
    address: string;
    register: (input: Record<string, unknown>) => Promise<{ resource: { id: string } }>;
    list: () => Promise<unknown[]>;
    update: (id: string, input: Record<string, unknown>) => Promise<{ resource: Record<string, unknown> }>;
    patch: (id: string, changes: Record<string, unknown>) => Promise<{ resource: Record<string, unknown> }>;
    deactivate: (id: string) => Promise<boolean>;
  };
};

async function loadSdk(): Promise<AnySdk> {
  return (await import(pathToFileURL(SDK_ENTRY).href)) as unknown as AnySdk;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

const JPYC_ACCEPT = {
  scheme: 'exact',
  network: 'eip155:137',
  maxAmountRequired: '1000000000000000000',
  resource: RESOURCE,
  description: 'paid report',
  payTo: '0x2222222222222222222222222222222222222222',
  asset: '0x1111111111111111111111111111111111111111',
  extra: { name: 'JPY Coin', version: '1', openpay: { mode: 'forwarder-split',
    forwarder: '0x2222222222222222222222222222222222222222',
    merchant: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } },
};

const USDC_FACE = {
  resourceId: RESOURCE_ID,
  v1Accepts: {
    scheme: 'exact',
    network: 'base',
    maxAmountRequired: '1000',
    resource: RESOURCE,
    payTo: '0x3333333333333333333333333333333333333333',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    extra: { name: 'USD Coin', version: '2' },
  },
  v2Accept: { scheme: 'exact', network: 'eip155:8453', amount: '1000',
    payTo: '0x3333333333333333333333333333333333333333',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  paymentRequiredHeader: '',
};

USDC_FACE.paymentRequiredHeader = b64({ x402Version: 2, accepts: [USDC_FACE.v2Accept] });

let paymentSequence = 0;
function usdcPayload() {
  paymentSequence += 1;
  return { signature: `0x${'b'.repeat(130)}`, authorization: {
    from: `0x${'a'.repeat(40)}`, to: USDC_FACE.v1Accepts.payTo, value: '1000',
    nonce: `0x${'c'.repeat(60)}${paymentSequence.toString(16).padStart(4, '0')}`, validAfter: '0',
    validBefore: String(Math.ceil(Date.now() / 1000) + 600),
  } };
}

type Routes = {
  requirements?: () => Response;
  relayVerify?: () => Response;
  relaySettle?: () => Response;
  facVerify?: () => Response;
  facSettle?: () => Response;
};

// URL でルーティングする fetch モック。呼び出しを記録して中継先とレールを検証する。
function routingFetch(routes: Routes) {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: u, body });
    if (u.startsWith(`${OPENPAY_ORIGIN}/api/discovery`)) {
      return jsonResponse({ id: RESOURCE_ID, resource: RESOURCE, accepts: [JPYC_ACCEPT] });
    }
    if (u.startsWith(`${OPENPAY_ORIGIN}/api/x402/relay/requirements`)) {
      return routes.requirements?.() ?? jsonResponse(USDC_FACE);
    }
    if (u === `${OPENPAY_ORIGIN}/api/x402/relay/verify`) {
      return routes.relayVerify?.() ?? jsonResponse({ isValid: true, payer: '0xabc' });
    }
    if (u === `${OPENPAY_ORIGIN}/api/x402/relay/settle`) {
      return routes.relaySettle?.() ?? jsonResponse({ success: true, transaction: '0xtx' });
    }
    if (u === `${OPENPAY_ORIGIN}/api/facilitator/verify`) {
      return routes.facVerify?.() ?? jsonResponse({ isValid: false, invalidReason: 'jpyc_invalid' });
    }
    if (u === `${OPENPAY_ORIGIN}/api/facilitator/settle`) {
      return routes.facSettle?.() ?? jsonResponse({ success: false });
    }
    throw new Error(`unexpected fetch: ${u}`);
  }) as unknown as typeof globalThis.fetch;
  return { fetchImpl, calls };
}

async function makeGate(routes: Routes = {}) {
  const sdk = await loadSdk();
  const { fetchImpl, calls } = routingFetch(routes);
  const gate = sdk.createDualGate({
    resourceUrl: RESOURCE,
    resourceId: RESOURCE_ID,
    expectedRecipient: JPYC_ACCEPT.extra.openpay.merchant,
    expectedUsdcRecipient: USDC_FACE.v1Accepts.payTo,
    openpayOrigin: OPENPAY_ORIGIN,
    fetchImpl,
  });
  return { gate, calls };
}

describe('createDualGate', () => {
  it('resourceId なしは即 throw (設定ミスを黙って JPYC 専用にしない)', async () => {
    const sdk = await loadSdk();
    expect(() =>
      sdk.createDualGate({ resourceUrl: RESOURCE, openpayOrigin: OPENPAY_ORIGIN }),
    ).toThrow(/resourceId/);
  });

  it('未払い: 402 に JPYC + USDC の accepts を並記し PAYMENT-REQUIRED ヘッダを付ける', async () => {
    const { gate } = await makeGate();
    const res = (await gate.handle(new Request(RESOURCE))) as Response;
    expect(res.status).toBe(402);
    expect(res.headers.get('payment-required')).toBe(USDC_FACE.paymentRequiredHeader);
    const body = await res.json();
    expect(body.accepts).toHaveLength(2);
    expect(body.accepts[0].network).toBe('eip155:137');
    expect(body.accepts[1].network).toBe('base');
  });

  it('隔離: USDC 面の取得失敗 (404/例外) は JPYC のみの 402 へ degrade する', async () => {
    for (const requirements of [
      () => jsonResponse({ error: 'resource_not_found' }, 404),
      () => {
        throw new Error('network down');
      },
    ]) {
      const { gate } = await makeGate({ requirements });
      const res = (await gate.handle(new Request(RESOURCE))) as Response;
      expect(res.status).toBe(402);
      expect(res.headers.get('payment-required')).toBeNull();
      const body = await res.json();
      expect(body.accepts).toHaveLength(1);
      expect(body.accepts[0].network).toBe('eip155:137');
    }
  });

  it('v2 PAYMENT-SIGNATURE → リレー verify/settle に中継し receipt ヘッダを返す', async () => {
    const { gate, calls } = await makeGate();
    const sig = b64({ x402Version: 2, accepted: USDC_FACE.v2Accept, payload: usdcPayload() });
    const result = await gate.handle(
      new Request(RESOURCE, { headers: { 'payment-signature': sig } }),
    );
    expect(result).not.toBeInstanceOf(Response);
    const settlement = JSON.parse(
      Buffer.from(
        (result as { paymentResponseHeader: string }).paymentResponseHeader,
        'base64',
      ).toString('utf8'),
    );
    expect(settlement).toMatchObject({ success: true, transaction: '0xtx' });
    const verifyCall = calls.find((c) => c.url.endsWith('/relay/verify'));
    expect(verifyCall?.body).toEqual({ resourceId: RESOURCE_ID, paymentRequirements: USDC_FACE.v1Accepts, paymentSignatureHeader: sig });
    expect(calls.some((c) => c.url.endsWith('/relay/settle'))).toBe(true);
    expect(calls.some((c) => c.url.includes('/api/facilitator/'))).toBe(false);
  });

  it('v1 x-payment (network=base) → USDC レール。verify 拒否は 402 (両 accepts)', async () => {
    const { gate, calls } = await makeGate({
      relayVerify: () => jsonResponse({ isValid: false, invalidReason: 'insufficient_funds' }),
    });
    const header = b64({ scheme: 'exact', network: 'base', payload: usdcPayload() });
    const res = (await gate.handle(
      new Request(RESOURCE, { headers: { 'x-payment': header } }),
    )) as Response;
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe('insufficient_funds');
    expect(body.accepts).toHaveLength(2);
    const verifyCall = calls.find((c) => c.url.endsWith('/relay/verify'));
    expect(verifyCall?.body).toEqual({ resourceId: RESOURCE_ID, paymentRequirements: USDC_FACE.v1Accepts, paymentHeader: header });
  });

  it('USDC レール settle 失敗 → 402 settlement_failed (解錠しない)', async () => {
    const { gate } = await makeGate({
      relaySettle: () => jsonResponse({ success: false, errorReason: 'settle_boom' }),
    });
    const sig = b64({ x402Version: 2, accepted: USDC_FACE.v2Accept, payload: usdcPayload() });
    const res = (await gate.handle(
      new Request(RESOURCE, { headers: { 'payment-signature': sig } }),
    )) as Response;
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('settle_boom');
  });

  it('v1 x-payment (network=eip155:137) → JPYC レールへ委譲し、402 に USDC を追記する', async () => {
    const { gate, calls } = await makeGate();
    const header = b64({ scheme: 'exact', network: 'eip155:137', payload: {} });
    const res = (await gate.handle(
      new Request(RESOURCE, { headers: { 'x-payment': header } }),
    )) as Response;
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe('jpyc_invalid'); // JPYC facilitator の判定がそのまま伝わる
    expect(body.accepts.map((a: { network: string }) => a.network)).toEqual([
      'eip155:137',
      'base',
    ]);
    expect(res.headers.get('payment-required')).toBe(USDC_FACE.paymentRequiredHeader);
    expect(calls.some((c) => c.url.endsWith('/api/facilitator/verify'))).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/relay/verify'))).toBe(false);
  });
});

// hardhat/anvil の公知テスト鍵 #0 (資産を置かない前提の鍵・SIWE 署名のみに使用)。
const TEST_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

type Call = { url: string; init?: RequestInit };

function listingFetch(opts: { firstResourcesStatus?: number; resources?: Record<string, unknown>[] } = {}) {
  const calls: Call[] = [];
  let resourcesHits = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.endsWith('/api/auth/siwe/nonce')) {
      return jsonResponse({ ok: true, nonce: `testnonce${String(calls.length).padStart(3, '0')}` });
    }
    if (u.endsWith('/api/auth/siwe/verify')) {
      return jsonResponse({ ok: true }, 200, { 'set-cookie': 'op_sess=tok; Path=/; HttpOnly' });
    }
    if (u.endsWith('/api/facilitator/resources') && init?.method === 'POST') {
      resourcesHits += 1;
      if (resourcesHits === 1 && opts.firstResourcesStatus) {
        return jsonResponse({ error: 'unauthorized' }, opts.firstResourcesStatus);
      }
      const body = JSON.parse(String(init.body));
      return jsonResponse(
        { resource: { id: 'res-1', ...body }, paywallSnippet: 'snippet' },
        201,
      );
    }
    if (u.endsWith('/api/facilitator/resources')) {
      return jsonResponse({ resources: opts.resources ?? [{ id: 'res-1' }] });
    }
    if (init?.method === 'PATCH') {
      const id = decodeURIComponent(u.split('/').pop() ?? '');
      return jsonResponse({ resource: { id, ...JSON.parse(String(init.body)) } });
    }
    if (init?.method === 'DELETE') {
      return jsonResponse({ ok: true });
    }
    throw new Error(`unexpected fetch: ${u}`);
  }) as unknown as typeof globalThis.fetch;
  return { fetchImpl, calls };
}

describe('createListingClient', () => {
  it('attested: true の明示なしでは登録を拒否する (fetch 前に throw・SDK は代行表明しない)', async () => {
    const sdk = await loadSdk();
    const { fetchImpl, calls } = listingFetch();
    const client = sdk.createListingClient({
      privateKey: TEST_PK,
      openpayOrigin: OPENPAY_ORIGIN,
      fetchImpl,
    });
    await expect(
      client.register({ url: 'https://s.test/x', description: 'd', priceJpyc: '1', category: 'api' }),
    ).rejects.toThrow(/attested: true is required/);
    expect(calls).toHaveLength(0);
  });

  it('register: SIWE (nonce→署名→verify) → cookie 付き POST に入力 + usdc + attested が乗る', async () => {
    const sdk = await loadSdk();
    const { fetchImpl, calls } = listingFetch();
    const client = sdk.createListingClient({
      privateKey: TEST_PK,
      openpayOrigin: OPENPAY_ORIGIN,
      fetchImpl,
    });
    const result = await client.register({
      url: 'https://s.test/x',
      description: 'd',
      priceJpyc: '100',
      category: 'api',
      usdc: { priceUsd: '0.01', serviceName: 'S' },
      attested: true,
    });
    expect(result.resource.id).toBe('res-1');

    const verifyCall = calls.find((c) => c.url.endsWith('/siwe/verify'));
    const siweBody = JSON.parse(String(verifyCall!.init!.body));
    expect(siweBody.message).toContain('openpay.test');
    expect(siweBody.message).toContain(client.address);
    expect(siweBody.message).toContain('testnonce001');
    expect(siweBody.signature).toMatch(/^0x/);

    const postCall = calls.find(
      (c) => c.url.endsWith('/api/facilitator/resources') && c.init?.method === 'POST',
    );
    expect(
      (postCall!.init!.headers as Record<string, string>).cookie,
    ).toBe('op_sess=tok');
    expect(JSON.parse(String(postCall!.init!.body))).toMatchObject({
      url: 'https://s.test/x',
      priceJpyc: '100',
      usdc: { priceUsd: '0.01', serviceName: 'S' },
      attested: true,
    });
  });

  it('セッション失効 (401) は 1 回だけ SIWE し直して再試行する', async () => {
    const sdk = await loadSdk();
    const { fetchImpl, calls } = listingFetch({ firstResourcesStatus: 401 });
    const client = sdk.createListingClient({
      privateKey: TEST_PK,
      openpayOrigin: OPENPAY_ORIGIN,
      fetchImpl,
    });
    const result = await client.register({
      url: 'https://s.test/x',
      description: 'd',
      priceJpyc: '1',
      category: 'api',
      attested: true,
    });
    expect(result.resource.id).toBe('res-1');
    expect(calls.filter((c) => c.url.endsWith('/siwe/nonce'))).toHaveLength(2);
  });

  it('register: 表示名 (title) と「いつ使うか」(trigger) も送る (0.11 までは落としていた)', async () => {
    const sdk = await loadSdk();
    const { fetchImpl, calls } = listingFetch();
    const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
    await client.register({
      url: 'https://s.test/x',
      description: 'd',
      priceJpyc: '1',
      category: 'api',
      title: 'Report',
      trigger: 'When you need the report.',
      attested: true,
    });
    const post = calls.find((c) => c.url.endsWith('/api/facilitator/resources') && c.init?.method === 'POST');
    expect(JSON.parse(String(post!.init!.body))).toMatchObject({ title: 'Report', trigger: 'When you need the report.' });
  });

  it('update: 渡した項目だけで全部を置き換える (省いた項目は送らない = 0.11 と同じ)・title と trigger も送る', async () => {
    const sdk = await loadSdk();
    const { fetchImpl, calls } = listingFetch();
    const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
    await client.update('res-1', {
      url: 'https://s.test/x',
      description: 'd',
      priceJpyc: '2',
      category: 'api',
      title: 'T',
      trigger: 'When.',
    });
    const patch = calls.find((c) => c.init?.method === 'PATCH');
    expect(patch?.url).toBe(`${OPENPAY_ORIGIN}/api/facilitator/resources/res-1`);
    expect(JSON.parse(String(patch!.init!.body))).toEqual({
      url: 'https://s.test/x',
      description: 'd',
      priceJpyc: '2',
      category: 'api',
      title: 'T',
      trigger: 'When.',
    });
    // update は今の掲載を読まない (GET しない)。
    expect(calls.filter((c) => c.url.endsWith('/api/facilitator/resources') && !c.init?.method)).toHaveLength(0);
  });

  describe('patch', () => {
    const SELLER_PAY_TO = '0x3333333333333333333333333333333333333333';
    const USDC_PAY_TO = '0x4444444444444444444444444444444444444444';
    const CURRENT = {
      id: 'res-1',
      merchant: '0x5555555555555555555555555555555555555555',
      url: 'https://api.example.com/paid/report',
      description: 'd',
      priceJpyc: '100',
      category: 'api',
      title: 'Report',
      trigger: 'When you need the report.',
      docsUrl: 'https://docs.example.com/report',
      license: 'Personal use',
      payTo: SELLER_PAY_TO,
      network: 'eip155:137',
      active: true,
      createdAt: 1,
      hidden: false,
      usdc: { payTo: USDC_PAY_TO, priceUsd: '0.01', serviceName: 'S', arc: true },
      paywallSnippet: 'snippet',
    };

    function patchBody(calls: Call[]) {
      const patch = calls.filter((c) => c.init?.method === 'PATCH');
      expect(patch).toHaveLength(1);
      return JSON.parse(String(patch[0].init!.body)) as Record<string, unknown>;
    }

    it('渡した項目だけを替え、省いた項目 (受取先を含む) は今の値のまま送る', async () => {
      const sdk = await loadSdk();
      const { fetchImpl, calls } = listingFetch({ resources: [CURRENT] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await client.patch('res-1', { priceJpyc: '120', usdc: { priceUsd: '0.012' } });
      expect(patchBody(calls)).toEqual({
        url: 'https://api.example.com/paid/report',
        description: 'd',
        priceJpyc: '120',
        category: 'api',
        title: 'Report',
        trigger: 'When you need the report.',
        docsUrl: 'https://docs.example.com/report',
        license: 'Personal use',
        payTo: SELLER_PAY_TO,
        usdc: { payTo: USDC_PAY_TO, priceUsd: '0.012', serviceName: 'S', arc: true },
      });
    });

    it('null は消す: title を消し、usdc: null で USDC 面を外す', async () => {
      const sdk = await loadSdk();
      const { fetchImpl, calls } = listingFetch({ resources: [CURRENT] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await client.patch('res-1', { title: null, usdc: null });
      const body = patchBody(calls);
      expect(body).not.toHaveProperty('title');
      expect(body).not.toHaveProperty('usdc');
      expect(body.payTo).toBe(SELLER_PAY_TO);
      expect(body.trigger).toBe('When you need the report.');
    });

    it('usdc の中の null はその項目だけを消す', async () => {
      const sdk = await loadSdk();
      const { fetchImpl, calls } = listingFetch({ resources: [CURRENT] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await client.patch('res-1', { usdc: { serviceName: null } });
      expect(patchBody(calls).usdc).toEqual({ payTo: USDC_PAY_TO, priceUsd: '0.01', arc: true });
    });

    it('payTo だけを替えても usdc.payTo は今のまま・一覧だけの項目 (id・hidden・paywallSnippet・usdc の未知の項目) は送らない', async () => {
      const sdk = await loadSdk();
      const NEW_PAY_TO = '0x6666666666666666666666666666666666666666';
      const withExtra = { ...CURRENT, usdc: { ...CURRENT.usdc, futureField: 'x' } };
      const { fetchImpl, calls } = listingFetch({ resources: [withExtra] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await client.patch('res-1', { payTo: NEW_PAY_TO });
      const body = patchBody(calls);
      expect(body.payTo).toBe(NEW_PAY_TO);
      expect(body.usdc).toEqual({ payTo: USDC_PAY_TO, priceUsd: '0.01', serviceName: 'S', arc: true });
      for (const key of ['id', 'merchant', 'network', 'active', 'createdAt', 'hidden', 'paywallSnippet']) {
        expect(body).not.toHaveProperty(key);
      }
    });

    it('USDC 面の無い掲載に usdc を足せる', async () => {
      const sdk = await loadSdk();
      const { usdc: _omit, ...jpycOnly } = CURRENT;
      const { fetchImpl, calls } = listingFetch({ resources: [jpycOnly] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await client.patch('res-1', { usdc: { priceUsd: '0.02' } });
      expect(patchBody(calls).usdc).toEqual({ priceUsd: '0.02' });
    });

    it.each([
      ['知らない項目', { titel: 'x' }, /unknown listing field: titel/],
      ['usdc の知らない項目', { usdc: { price: '1' } }, /unknown usdc field: price/],
      ['usdc が object でない', { usdc: '0.01' }, /usdc must be an object or null/],
      ['changes が object でない', 'x', /changes must be an object/],
      // 偽の値は buildBody が落とし、OpenPay は受取先をサインインしたウォレットに戻す = 送る前に断る。
      ['payTo が false', { payTo: false }, /payTo must be a string or null/],
      ['payTo が空文字', { payTo: '' }, /payTo must not be empty; pass null/],
      ['usdc.payTo が空文字', { usdc: { payTo: '' } }, /usdc\.payTo must not be empty; pass null/],
      ['title が数', { title: 1 }, /title must be a string or null/],
      ['usdc.arc が文字', { usdc: { arc: 'yes' } }, /usdc\.arc must be a boolean or null/],
      ['必須の priceJpyc を null', { priceJpyc: null }, /priceJpyc cannot be cleared/],
      ['必須の usdc.priceUsd を null', { usdc: { priceUsd: null } }, /usdc\.priceUsd cannot be cleared/],
      // Promise や Map は列挙できる項目が無く、受取先の変更が黙って落ちる。
      ['usdc が Promise', { payTo: '0x7777777777777777777777777777777777777777', usdc: Promise.resolve({ payTo: '0x7777777777777777777777777777777777777777' }) }, /usdc must be an object or null/],
      ['changes が Map', new Map([['payTo', '0x7777777777777777777777777777777777777777']]), /changes must be an object/],
      ['changes が継承した項目を持つ', Object.assign(Object.create({ payTo: '0x7777777777777777777777777777777777777777' }), { title: 'New' }), /changes must be an object/],
    ])('%s は通信の前に断る', async (_name, changes, error) => {
      const sdk = await loadSdk();
      const { fetchImpl, calls } = listingFetch({ resources: [CURRENT] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await expect(client.patch('res-1', changes as Record<string, unknown>)).rejects.toThrow(error);
      expect(calls).toHaveLength(0);
    });

    it('changes は最初の通信の前に写す: 呼んだ後に書き換えても送る内容は変わらない', async () => {
      const sdk = await loadSdk();
      const A = '0x7777777777777777777777777777777777777777';
      const { fetchImpl, calls } = listingFetch({ resources: [CURRENT] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      const changes: Record<string, unknown> = { payTo: A };
      const pending = client.patch('res-1', changes);
      changes.payTo = '0x8888888888888888888888888888888888888888';
      await pending;
      expect(patchBody(calls).payTo).toBe(A);
    });

    it('USDC 面の無い掲載で usdc: { payTo: null } を渡しても usdc を送らず、受取先の変更は通る', async () => {
      const sdk = await loadSdk();
      const NEW_PAY_TO = '0x6666666666666666666666666666666666666666';
      const { usdc: _omit, ...jpycOnly } = CURRENT;
      const { fetchImpl, calls } = listingFetch({ resources: [jpycOnly] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await client.patch('res-1', { payTo: NEW_PAY_TO, usdc: { payTo: null } });
      const body = patchBody(calls);
      expect(body).not.toHaveProperty('usdc');
      const parsed = parseResourceInput(body, CURRENT.merchant);
      expect(parsed.ok && parsed.input.payTo).toBe(NEW_PAY_TO);
    });

    it('USDC 面の無い掲載で usdc の中身が undefined だけなら usdc を送らない (ほかの項目の編集を 400 で止めない)', async () => {
      const sdk = await loadSdk();
      const { usdc: _omit, ...jpycOnly } = CURRENT;
      const { fetchImpl, calls } = listingFetch({ resources: [jpycOnly] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await client.patch('res-1', { title: 'New', usdc: { payTo: undefined } });
      const body = patchBody(calls);
      expect(body.title).toBe('New');
      expect(body).not.toHaveProperty('usdc');
    });

    // 送った本文を OpenPay の parseResourceInput に通し、保存される受取先を確かめる (mock の素通しでは見えない既定の戻り)。
    describe('送る本文を OpenPay の parser に通す', () => {
      async function parsedAfter(changes: Record<string, unknown>) {
        const sdk = await loadSdk();
        const { fetchImpl, calls } = listingFetch({ resources: [CURRENT] });
        const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
        await client.patch('res-1', changes);
        const parsed = parseResourceInput(patchBody(calls), CURRENT.merchant);
        if (!parsed.ok) throw new Error(`parse failed: ${parsed.reason}`);
        return parsed.input;
      }

      it('表示名だけを替えると、ほかの項目と 2 つの受取先は今の値のまま保存される', async () => {
        const input = await parsedAfter({ title: 'New' });
        expect(input).toMatchObject({
          title: 'New',
          trigger: CURRENT.trigger,
          docsUrl: CURRENT.docsUrl,
          license: CURRENT.license,
          payTo: SELLER_PAY_TO,
          usdc: { payTo: USDC_PAY_TO, priceUsd: '0.01', serviceName: 'S', arc: true },
        });
      });

      it('payTo: null はサインインしたウォレットに戻し、usdc.payTo は今のまま', async () => {
        const input = await parsedAfter({ payTo: null });
        expect(input.payTo).toBe(CURRENT.merchant);
        expect(input.usdc?.payTo).toBe(USDC_PAY_TO);
      });

      it('usdc: { payTo: null } は USDC の受取先を JPYC の受取先に戻す', async () => {
        const input = await parsedAfter({ usdc: { payTo: null } });
        expect(input.usdc?.payTo).toBe(SELLER_PAY_TO);
        expect(input.payTo).toBe(SELLER_PAY_TO);
      });
    });

    it('自分の有効な掲載に無い ID は PATCH を送らずに失敗する', async () => {
      const sdk = await loadSdk();
      const { fetchImpl, calls } = listingFetch({ resources: [CURRENT] });
      const client = sdk.createListingClient({ privateKey: TEST_PK, openpayOrigin: OPENPAY_ORIGIN, fetchImpl });
      await expect(client.patch('res-other', { priceJpyc: '1' })).rejects.toThrow(/listing not found/);
      expect(calls.filter((c) => c.init?.method === 'PATCH')).toHaveLength(0);
    });
  });

  it('list / deactivate: cookie を再利用して GET / DELETE する', async () => {
    const sdk = await loadSdk();
    const { fetchImpl, calls } = listingFetch();
    const client = sdk.createListingClient({
      privateKey: TEST_PK,
      openpayOrigin: OPENPAY_ORIGIN,
      fetchImpl,
    });
    expect(await client.list()).toHaveLength(1);
    expect(await client.deactivate('res-1')).toBe(true);
    // SIWE は初回 1 回だけ (cookie 再利用)。
    expect(calls.filter((c) => c.url.endsWith('/siwe/nonce'))).toHaveLength(1);
    const del = calls.find((c) => c.init?.method === 'DELETE');
    expect(del?.url).toContain('/api/facilitator/resources/res-1');
    expect((del!.init!.headers as Record<string, string>).cookie).toBe('op_sess=tok');
  });
});
