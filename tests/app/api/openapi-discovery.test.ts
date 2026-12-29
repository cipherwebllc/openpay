// origin 直下の /openapi.json が x402 インデクサに発見される条件を固定するフェンス。
//
// x402scan / @agentcash/discovery は `${origin}/openapi.json` **だけ**を discovery
// ドキュメントとして読み、各 operation の `x-payment-info` の有無で「有料エンドポイント」
// (authMode='paid') を判定する。旧 /.well-known/x402 は legacy 扱いで既にパースされない。
// つまり **パスを /api 配下に戻す・x-payment-info を落とす** のどちらでも掲載が静かに消える
// が、typecheck も既存テストも通ってしまうため、ここで機械的に固定する。

import { afterEach, describe, expect, it, vi } from 'vitest';

const SELLER = '0x00000000000000000000000000000000000000A1';

type Doc = {
  openapi: string;
  servers: { url: string }[];
  paths: Record<string, Record<string, Record<string, unknown>>>;
};

async function load(): Promise<{ root: () => Promise<Response>; api: () => Promise<Response> }> {
  vi.stubEnv('NEXT_PUBLIC_ENABLE_X402_FACILITATOR', '1');
  vi.stubEnv('NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY', '1');
  // 5 本すべて (demo/stores/directory 一覧・検索/shops 検索) を網羅するため全 flag ON。
  vi.stubEnv('NEXT_PUBLIC_ENABLE_SHOPS_API', '1');
  vi.stubEnv('NEXT_PUBLIC_ENABLE_ORDER_RELAY', '1');
  vi.stubEnv('ENABLE_AGENT_ORDER', '1');
  vi.stubEnv('X402_PAY_TO_ADDRESS', SELLER);
  // hello (vanilla demo) の掲載価格を決定的にする
  vi.stubEnv('X402_PRICE', '$0.01');
  vi.resetModules();
  const root = (await import('@/app/openapi.json/route')) as { GET: () => Promise<Response> };
  const api = (await import('@/app/api/openapi.json/route')) as { GET: () => Promise<Response> };
  return { root: root.GET, api: api.GET };
}

async function doc(): Promise<Doc> {
  const { root } = await load();
  const res = await root();
  expect(res.status).toBe(200);
  return (await res.json()) as Doc;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('GET /openapi.json (x402 インデクサ向け discovery)', () => {
  it('E14: OpenAPI discloses per-chain purchase delays and separates raw-head tolerance', async () => {
    const body = await doc();
    const operation = body.paths['/api/paid/usdc/jpyc/transfers'].get;
    const usage = operation['x-agent-usage'] as { callWhen: string[]; avoidWhen: string[] };
    const policy = '64 blocks on Polygon/Ethereum; 2 blocks on Kaia/Avalanche';
    expect(usage.callWhen[0]).toContain(policy);
    expect(usage.avoidWhen[0]).toContain(policy);
    expect(usage.avoidWhen[0]).toContain('Immediate');
    const params = operation.parameters as { name: string; description: string }[];
    const cursor = params.find((param) => param.name === 'cursor')!;
    expect(cursor.description).toContain(policy);
    expect(cursor.description).toContain('tolerance is measured from the raw head');
  });

  it('E1: every teaser purchase check uses latestRecordedAt, including backfilled events', async () => {
    const body = await doc();
    const usages = Object.values(body.paths).flatMap((path) => Object.values(path))
      .map((operation) => operation['x-agent-usage'])
      .filter((usage): usage is string => typeof usage === 'string' && usage.includes('/teaser'));
    expect(usages).toHaveLength(4);
    for (const usage of usages) expect(usage).toContain('latestRecordedAt');
    for (const path of ['/api/jpyc/services/teaser', '/api/stablecoin-payments/teaser']) {
      expect(body.paths[path].get.description).toContain('latestRecordedAt');
    }
    const { JPYC_SERVICES_RESOURCE, JPYC_PAYMENTS_RESOURCE } = await import('@/lib/directory/paidResources');
    for (const resource of [JPYC_SERVICES_RESOURCE, JPYC_PAYMENTS_RESOURCE]) {
      const schema = resource.outputSchema.output.properties;
      expect(schema.mode.description).toContain('max(date, collectedAt)');
      expect(schema.nextChangedSince.description).toContain('max(date, collectedAt)');
    }
  });

  it.each([[false, true], [true, false], [true, true]])('license schemas and public operations follow parent=%s child=%s', async (parent, child) => {
    vi.stubEnv('ENABLE_CREATOR_STORE', parent ? '1' : '0');
    vi.stubEnv('ENABLE_LICENSE_NFT', child ? '1' : '0');
    const body = await doc();
    for (const path of ['/api/license/products/{id}', '/api/license/metadata/{id}', '/api/license/verify']) {
      if (parent && child) {
        expect(body.paths[path].get.security).toEqual([]);
        expect(body.paths[path].get).not.toHaveProperty('x-payment-info');
      } else expect(body.paths).not.toHaveProperty(path);
    }
    if (parent && child) {
      expect(body).toHaveProperty('components.schemas.LicenseDescriptor');
      expect(body).toHaveProperty('components.schemas.LicenseVerification');
    }
  });

  it('license-only configuration still serves OpenAPI', async () => {
    for (const key of ['NEXT_PUBLIC_ENABLE_X402_FACILITATOR', 'NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY', 'NEXT_PUBLIC_ENABLE_SHOPS_API']) vi.stubEnv(key, '0');
    vi.stubEnv('ENABLE_CREATOR_STORE', '1'); vi.stubEnv('ENABLE_LICENSE_NFT', '1'); vi.resetModules();
    const { buildOpenApiDocument } = await import('@/lib/openapi/document');
    expect(buildOpenApiDocument()).toHaveProperty('paths./api/license/products/{id}');
  });

  it('origin 直下で配信され servers が canonical origin を指す', async () => {
    const body = await doc();
    expect(body.openapi).toBe('3.1.0');
    expect(body.servers[0]?.url).toBe('https://open-pay.jp');
  });

  it('/api/openapi.json と同一文書 (docsUrl の互換を壊さない)', async () => {
    const { root, api } = await load();
    expect(await (await root()).json()).toEqual(await (await api()).json());
  });

  it('カタログ掲載中の有料リソースは全て x-payment-info を持つ', async () => {
    // ⚠️ import は doc() の後に行う。doc() が flag を stub して resetModules するため、
    //    先に import するとカタログが flag OFF 版 (2 件) で固まり、ループが素通りする。
    const body = await doc();
    const { FIRST_PARTY_RESOURCES } = await import('@/lib/x402/firstParty');
    // flag の stub 漏れでカタログが縮んだまま「全件 OK」になるのを防ぐ。
    expect(FIRST_PARTY_RESOURCES.map((r) => r.path)).toEqual([
      '/api/paid/demo',
      '/api/paid/stores',
      '/api/paid/japan-web3-directory',
      '/api/paid/japan-web3-directory/search',
      '/api/paid/jpyc/services',
      '/api/paid/stablecoin-payments',
      '/api/paid/jpyc-shops/search',
    ]);
    for (const resource of FIRST_PARTY_RESOURCES) {
      const op = body.paths[resource.path]?.get;
      expect(op, `${resource.path} が openapi.json に無い`).toBeDefined();
      expect(
        op?.['x-payment-info'],
        `${resource.path} に x-payment-info が無い (= 有料として登録されない)`,
      ).toBeDefined();
    }
  });

  it('x-payment-info の金額は 402 チャレンジの総額 (資源価格 + 買い手上乗せ手数料) と一致', async () => {
    const body = await doc();
    const { FIRST_PARTY_RESOURCES, firstPartyAmount } = await import('@/lib/x402/firstParty');
    const { x402FeeBreakdown } = await import('@/lib/x402/fee');
    for (const resource of FIRST_PARTY_RESOURCES) {
      const info = body.paths[resource.path]?.get?.['x-payment-info'] as {
        price: { currency: string; mode: string; amount: string };
        protocols: { x402?: Record<string, unknown> }[];
      };
      const { total } = x402FeeBreakdown(firstPartyAmount(resource));
      expect(info.price.currency).toBe('JPY');
      expect(info.price.mode).toBe('fixed');
      expect(BigInt(Math.round(Number(info.price.amount) * 1e6)) * 10n ** 12n).toBe(total);
      expect(info.protocols[0]?.x402).toBeDefined();
    }
  });

  it('USDC 版 Directory (vanilla x402) は USD 建て x-payment-info を持つ', async () => {
    const body = await doc();
    const op = body.paths['/api/paid/usdc/japan-web3-directory']?.get;
    expect(op).toBeDefined();
    const info = op?.['x-payment-info'] as {
      price: { currency: string; mode: string; amount: string };
      protocols: { x402?: { network?: string; asset?: string } }[];
    };
    expect(info.price).toEqual({ currency: 'USD', mode: 'fixed', amount: '0.02' });
    expect(info.protocols[0]?.x402?.network).toBe('eip155:8453');
    expect(info.protocols[0]?.x402?.asset).toBe('USDC');
    // route 実装と同じ価格か (SoT = USDC_DIRECTORY_LIST)
    const { USDC_DIRECTORY_LIST } = await import('@/lib/directory/usdcResource');
    expect(`$${info.price.amount}`).toBe(USDC_DIRECTORY_LIST.price);
  });

  it('licensed export describes the complete license and verification envelope', async () => {
    const body = await doc();
    expect(body).toHaveProperty('components.schemas.DirectoryLicensedEnvelope.allOf');
    const prefix = 'components.schemas.DirectoryLicensedEnvelope.allOf.1';
    expect(body).toHaveProperty(`${prefix}.required`, ['license', 'attestation', 'signer', 'verify']);
    expect(body).toHaveProperty(`${prefix}.properties.license.required`, ['id', 'name', 'url', 'licensee', 'issuedAt', 'grants', 'requires', 'prohibits']);
    expect(body).toHaveProperty(`${prefix}.properties.attestation.properties.message.required`, ['licensee', 'licenseId', 'contentHash', 'rows', 'issuedAt']);
    const { DIRECTORY_LICENSE_EIP712_DOMAIN, DIRECTORY_LICENSE_TYPES } = await import('@/lib/directory/licenseAttestation');
    expect(body).toHaveProperty(`${prefix}.properties.verify.properties.domain.properties.name.const`, DIRECTORY_LICENSE_EIP712_DOMAIN.name);
    expect(body).toHaveProperty(`${prefix}.properties.verify.properties.types.properties.DirectoryLicense.const`, DIRECTORY_LICENSE_TYPES.DirectoryLicense);
    const { USDC_DIRECTORY_LICENSED, USDC_DIRECTORY_LICENSED_BAZAAR } = await import('@/lib/directory/usdcResource');
    expect(USDC_DIRECTORY_LICENSED.description.length).toBeLessThanOrEqual(480);
    expect(USDC_DIRECTORY_LICENSED_BAZAAR.output.example.verify).toEqual({ method: 'EIP-712 recoverTypedDataAddress', domain: DIRECTORY_LICENSE_EIP712_DOMAIN, types: DIRECTORY_LICENSE_TYPES });
  });

  it('USDC 9 endpoint は全て 200 応答に JSON Schema を持つ (Circle Agent Marketplace の掲載条件・2026-09-11)', async () => {
    const body = await doc();
    const usdcPaths = Object.keys(body.paths).filter((p) => p.startsWith('/api/paid/usdc/'));
    expect(usdcPaths.length).toBeGreaterThanOrEqual(9);
    for (const path of usdcPaths) {
      const op = body.paths[path]?.get as { responses?: Record<string, { content?: Record<string, { schema?: unknown; example?: unknown }> }> } | undefined;
      const json = op?.responses?.['200']?.content?.['application/json'];
      const schema = json?.schema as { type?: string; $ref?: string } | undefined;
      expect(schema, path).toBeTruthy();
      // インライン object か components への $ref のどちらか (Directory 系は $ref)。
      expect(schema?.type === 'object' || typeof schema?.$ref === 'string', path).toBe(true);
    }
  });

  it('vanilla USDC 追加分 (search / stores / hello) も USD 建て x-payment-info を持つ', async () => {
    const body = await doc();
    const expected: [string, string][] = [
      ['/api/paid/usdc/japan-web3-directory/search', '0.02'],
      ['/api/paid/usdc/japan-web3-directory/licensed', '1'],
      ['/api/paid/usdc/stores', '0.04'],
      ['/api/paid/usdc/jpyc/supply', '0.002'],
      ['/api/paid/usdc/jpyc/balance', '0.002'],
      ['/api/paid/usdc/jpyc/transfers', '0.005'],
      ['/api/paid/usdc/jpyc/activity', '0.01'],
      ['/api/paid/usdc/jpyc/attest', '0.1'],
      ['/api/paid/hello', '0.01'], // X402_PRICE stub に一致
    ];
    // JPYC ライブ API は operationId (動詞始まり・不変) と x-agent-usage (購入ルール) を持ち、
    // summary に決済レール (USDC/Base/価格) を混ぜない (x-payment-info の担当)。
    const agentReady: [string, string][] = [
      ['/api/paid/usdc/jpyc/supply', 'getJpycSupply'],
      ['/api/paid/usdc/jpyc/balance', 'getJpycBalance'],
      ['/api/paid/usdc/jpyc/transfers', 'listRecentJpycTransfers'],
      ['/api/paid/usdc/jpyc/activity', 'getJpycNetworkActivity'],
      ['/api/paid/usdc/jpyc/attest', 'getJpycPaymentAttestation'],
    ];
    for (const [path, opId] of agentReady) {
      const op = body.paths[path]?.get as Record<string, unknown> | undefined;
      expect(op?.operationId, path).toBe(opId);
      const usage = op?.['x-agent-usage'] as { callWhen: string[]; repeatWhen: string[]; avoidWhen: string[] };
      expect(usage.callWhen.length, path).toBeGreaterThan(0);
      expect(usage.repeatWhen.length, path).toBeGreaterThan(0);
      expect(usage.avoidWhen.length, path).toBeGreaterThan(0);
      expect(String(op?.summary)).not.toMatch(/USDC|Base|\$/);
    }
    const priced: [string, string][] = [
    ];
    for (const [path, amount] of expected) {
      const op = body.paths[path]?.get;
      expect(op, `${path} が openapi.json に無い`).toBeDefined();
      const info = op?.['x-payment-info'] as {
        price: { currency: string; amount: string };
        protocols: { x402?: { network?: string } }[];
      };
      expect(info.price.currency).toBe('USD');
      expect(info.price.amount).toBe(amount);
      expect(info.protocols[0]?.x402?.network).toBe('eip155:8453');
    }
  });

  it('E7: JPYC ライブ API の chain enum は lib/chains.ts の JPYC_CHAINS と完全一致する (SoT からの導出)', async () => {
    const body = await doc();
    const { JPYC_CHAINS } = await import('@/lib/chains');
    for (const path of [
      '/api/paid/usdc/jpyc/supply',
      '/api/paid/usdc/jpyc/balance',
      '/api/paid/usdc/jpyc/transfers',
    ]) {
      const params = body.paths[path]?.get?.parameters as
        | Array<{ name: string; schema?: { enum?: string[] } }>
        | undefined;
      const chainParam = params?.find((p) => p.name === 'chain');
      expect(chainParam?.schema?.enum, path).toEqual([...JPYC_CHAINS]);
    }
  });

  it('activity はPolygonだけ、previewと有料schemaが常時公開され、operationIdは一意', async () => {
    const body = await doc();
    const { JPYC_CHAINS } = await import('@/lib/chains');
    const { JPYC_ACTIVITY_RESPONSE_SCHEMA, JPYC_ACTIVITY_PREVIEW_SCHEMA } = await import('@/lib/jpyc/liveSchema');
    for (const [path, schema] of [
      ['/api/paid/usdc/jpyc/activity', JPYC_ACTIVITY_RESPONSE_SCHEMA],
      ['/api/jpyc/activity/preview', JPYC_ACTIVITY_PREVIEW_SCHEMA],
    ] as const) {
      const op = body.paths[path]?.get;
      const params = op?.parameters as Array<{ name: string; schema: { enum: string[] } }>;
      const chains = params.find((p) => p.name === 'chain')!.schema.enum;
      expect(chains).toEqual(['polygon']);
      expect(chains.every((chain) => (JPYC_CHAINS as readonly string[]).includes(chain))).toBe(true);
      const responses = op?.responses as Record<string, { content: { 'application/json': { schema: unknown } }; description: string }>;
      expect(responses['200'].content['application/json'].schema).toEqual(schema);
      if (path.includes('/paid/')) {
        expect(responses['400'].description).toContain('duplicate');
        expect(responses['503'].description).toContain('data_stale');
        expect(responses['503'].description).toContain('No settlement');
      } else expect(op?.['x-payment-info']).toBeUndefined();
    }
    const ids = Object.values(body.paths).flatMap((path) => Object.values(path).map((op) => op.operationId)).filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // E6: 掲載条件は route の 404 条件と一致させる。
  //   - JPYC レール 2 本: guardPaidDirectoryApi = directory **かつ** facilitator
  //   - USDC レール 2 本 + 無料 teaser 2 本: 各 route の directory チェックのみ
  // ずれると、実際には 404 する有料エンドポイントをインデクサに広告してしまう。
  const JPYC_RAIL_MONITOR_PATHS = ['/api/paid/jpyc/services', '/api/paid/stablecoin-payments'];
  const DIRECTORY_ONLY_MONITOR_PATHS = [
    '/api/paid/usdc/japan-web3-directory/licensed',
    '/api/paid/usdc/jpyc/services',
    '/api/paid/usdc/stablecoin-payments',
    '/api/jpyc/services/teaser',
    '/api/stablecoin-payments/teaser',
  ];

  /** 文書自体が消える構成 (directory も facilitator も OFF) では null を返す。 */
  async function monitorDoc(directory: boolean, facilitator: boolean): Promise<Doc | null> {
    vi.stubEnv('NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY', directory ? '1' : '');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_X402_FACILITATOR', facilitator ? '1' : '');
    // 全機能 OFF は 404 になるため、文書自体は常に存在させる (shops は Monitor と無関係)。
    vi.stubEnv('NEXT_PUBLIC_ENABLE_SHOPS_API', '1');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_ORDER_RELAY', '1');
    vi.stubEnv('ENABLE_AGENT_ORDER', '1');
    vi.stubEnv('X402_PAY_TO_ADDRESS', SELLER);
    vi.resetModules();
    const mod = (await import('@/app/openapi.json/route')) as { GET: () => Promise<Response> };
    const res = await mod.GET();
    // shops は facilitator にも依存する (lib/shops/flags.ts) ため、両 OFF は文書ごと 404。
    if (!directory && !facilitator) {
      expect(res.status).toBe(404);
      return null;
    }
    expect(res.status, `directory=${directory} facilitator=${facilitator}`).toBe(200);
    return (await res.json()) as Doc;
  }

  it('E6: Monitor 6 本の掲載は directory × facilitator の 2×2 で route の 404 条件と一致する', async () => {
    for (const [directory, facilitator, jpycRail] of [
      [true, true, true],
      [true, false, false],
      [false, true, false],
      [false, false, false],
    ] as const) {
      const body = await monitorDoc(directory, facilitator);
      const label = `directory=${directory} facilitator=${facilitator}`;
      if (body === null) continue; // 文書ごと 404 = 6 本とも広告されない

      for (const path of JPYC_RAIL_MONITOR_PATHS) {
        if (jpycRail) expect(body.paths[path], `${label}: ${path}`).toBeDefined();
        else expect(body.paths[path], `${label}: ${path}`).toBeUndefined();
      }
      for (const path of DIRECTORY_ONLY_MONITOR_PATHS) {
        if (directory) expect(body.paths[path], `${label}: ${path}`).toBeDefined();
        else expect(body.paths[path], `${label}: ${path}`).toBeUndefined();
      }
      // 常設面 (JPYC ライブデータ・stores) はどちらの flag にも依存しない。
      expect(body.paths['/api/paid/usdc/jpyc/supply'], label).toBeDefined();
      expect(body.paths['/api/paid/usdc/stores'], label).toBeDefined();
    }
  });

  it('E16: x-price-jpyc は literal ではなくカタログ価格 (SoT) と一致する', async () => {
    const body = await doc();
    const { DIRECTORY_LIST_RESOURCE, DIRECTORY_SEARCH_RESOURCE, DIRECTORY_DETAIL_PRICE_JPYC } =
      await import('@/lib/directory/paidResources');
    const { JPYC_SHOPS_SEARCH_RESOURCE } = await import('@/lib/shops/paidResources');
    const expectedPriceByPath: Record<string, string> = {
      '/api/paid/japan-web3-directory': DIRECTORY_LIST_RESOURCE.priceJpyc,
      '/api/paid/japan-web3-directory/search': DIRECTORY_SEARCH_RESOURCE.priceJpyc,
      '/api/paid/japan-web3-directory/{slug}': DIRECTORY_DETAIL_PRICE_JPYC,
      '/api/paid/jpyc-shops/search': JPYC_SHOPS_SEARCH_RESOURCE.priceJpyc,
    };
    let checked = 0;
    for (const [path, methods] of Object.entries(body.paths)) {
      const price = methods.get?.['x-price-jpyc'];
      if (price === undefined) continue;
      expect(expectedPriceByPath, `${path} に期待値が未登録 (テストの網羅漏れ)`).toHaveProperty(path);
      expect(price, path).toBe(Number(expectedPriceByPath[path]));
      checked += 1;
    }
    expect(checked).toBeGreaterThanOrEqual(Object.keys(expectedPriceByPath).length);
  });

  it('slug テンプレート path は有料登録しない (probe が必ず 404 になるため)', async () => {
    const body = await doc();
    const templated = body.paths['/api/paid/japan-web3-directory/{slug}']?.get;
    expect(templated).toBeDefined();
    expect(templated?.['x-payment-info']).toBeUndefined();
  });

  it('全機能 OFF は 404 (完全 inert)', async () => {
    vi.stubEnv('NEXT_PUBLIC_ENABLE_X402_FACILITATOR', '');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY', '');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_SHOPS_API', '');
    vi.resetModules();
    const mod = (await import('@/app/openapi.json/route')) as { GET: () => Promise<Response> };
    expect((await mod.GET()).status).toBe(404);
  });
});

it('attestation shares the Bazaar schema and declares non-settling errors', async () => {
  const body = await doc();
  const { USDC_JPYC_ATTEST } = await import('@/lib/jpyc/liveResources');
  const op = body.paths[USDC_JPYC_ATTEST.path].get;
  expect(op.description).toContain('observation time');
  expect(op.description).toContain('does not guarantee finality');
  expect(op.description).toContain('confirmations and finality are unsigned');
  const responses = op.responses as Record<string, { content: { 'application/json': { schema: unknown } }; description: string }>;
  expect(responses['200'].content['application/json'].schema).toEqual(USDC_JPYC_ATTEST.bazaar.output.schema);
  for (const status of ['400', '404', '503']) expect(responses[status].description).toContain('No settlement');
  expect(op.parameters).toEqual(['chain', 'tx'].map((name) => ({
    name, in: 'query', required: true,
    schema: USDC_JPYC_ATTEST.bazaar.queryParamsSchema.properties[name as 'chain' | 'tx'],
  })));
});

// Arc rail (ENABLE_X402_ARC_GATEWAY) と機械可読面の一致。402 の v2 accepts に Arc が並ぶのに
// /openapi.json が Base だけを名乗ると、AI エージェントが古い支払い方法を引用し続ける (掟 14 の趣旨)。
describe('/openapi.json × Arc rail', () => {
  type UsdcOp = {
    'x-payment-chains'?: string[];
    'x-payment-info'?: { protocols: { x402?: { network?: string; facilitator?: string } }[] };
  };
  // slug テンプレート path は x-payment-info を意図的に持たない (インデクサに `{slug}` を probe させない) ので、
  // 支払い方法の宣言は x-payment-chains だけで照合する。
  const isTemplate = (path: string) => path.includes('{');
  const usdcOps = (d: Doc): UsdcOp[] =>
    Object.entries(d.paths)
      .filter(([path]) => (path === '/api/paid/hello' || path.startsWith('/api/paid/usdc/')) && !isTemplate(path))
      .map(([, ops]) => ops.get as UsdcOp);
  const usdcTemplateOps = (d: Doc): UsdcOp[] =>
    Object.entries(d.paths)
      .filter(([path]) => path.startsWith('/api/paid/usdc/') && isTemplate(path))
      .map(([, ops]) => ops.get as UsdcOp);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('flag OFF (既定): USDC の有料 API は Base だけを名乗る (従来どおり)', async () => {
    const ops = usdcOps(await doc());
    expect(ops.length).toBeGreaterThan(0);
    for (const op of ops) {
      expect(op['x-payment-chains']).toEqual(['Base']);
      expect(op['x-payment-info']?.protocols.map((p) => p.x402?.network)).toEqual(['eip155:8453']);
    }
    const templates = usdcTemplateOps(await doc());
    expect(templates.length).toBe(1);
    for (const op of templates) {
      expect(op['x-payment-chains']).toEqual(['Base']);
      expect(op['x-payment-info']).toBeUndefined();
    }
  });

  it('flag ON: 全 USDC 有料 API が [Base, Arc] と Circle Gateway の protocol を名乗る・JPYC 側は不変', async () => {
    vi.stubEnv('ENABLE_X402_ARC_GATEWAY', '1');
    const d = await doc();
    const ops = usdcOps(d);
    expect(ops.length).toBeGreaterThan(0);
    for (const op of ops) {
      expect(op['x-payment-chains']).toEqual(['Base', 'Arc']);
      expect(op['x-payment-info']?.protocols.map((p) => p.x402?.network)).toEqual([
        'eip155:8453',
        'eip155:5042',
      ]);
      expect(op['x-payment-info']?.protocols[1]?.x402?.facilitator).toBe('circle-gateway');
    }
    for (const op of usdcTemplateOps(d)) {
      expect(op['x-payment-chains']).toEqual(['Base', 'Arc']);
      expect(op['x-payment-info']).toBeUndefined();
    }
    const jpyc = Object.entries(d.paths)
      .filter(([path]) => path.startsWith('/api/paid/') && path !== '/api/paid/hello' && !path.startsWith('/api/paid/usdc/'))
      .map(([, o]) => o.get as UsdcOp);
    for (const op of jpyc) expect(op['x-payment-chains'] ?? []).not.toContain('Arc');
  });
});

it('USDC の有料 API だけが、503 で「払われたかもしれない」ときの確かめ方を伝える', async () => {
  const body = await doc();
  const { SETTLEMENT_UNKNOWN_NOTE } = await import('@/lib/openapi/schema');
  const shared = (body as unknown as { components: { responses: Record<string, { description: string }> } }).components.responses;
  const told: string[] = [];
  const usdc: string[] = [];
  for (const [path, operations] of Object.entries(body.paths)) {
    for (const operation of Object.values(operations)) {
      const declared = (operation.responses as Record<string, { $ref?: string; description?: string }>)['503'];
      const response = declared?.$ref ? shared[declared.$ref.split('/').pop()!] : declared;
      if (response?.description?.includes(SETTLEMENT_UNKNOWN_NOTE)) told.push(path);
      if ((operation['x-payment-chains'] as string[] | undefined)?.includes('Base')) usdc.push(path);
    }
  }
  expect(usdc).toHaveLength(13);
  expect(told).toEqual(usdc);
});
