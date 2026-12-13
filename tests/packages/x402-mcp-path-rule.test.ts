// @vitest-environment node
// openpay-x402-mcp の discovery_search と「掲載の型 (path rule)」: SDK がその型で実際に通す掲載にだけ
// pathRule を渡し、resource がその型の一例だと分かる印 (resourceIsExample) を足す。SDK が断る型
// (範囲外の長さ・知らない項目・resource に合わない型・型を置けない origin・accepts が空か払えない形の掲載)
// には、どちらも出さない。
// 型の無い項目の要約は今までと同じ (x402-mcp-discovery.test.ts が全項目の一致で固定している)。
// ツールの名前と入力スキーマは変えない。
// 検査は SDK の parsePathRule / findCatalogListing (0.13.0 から)。このテストは、この repo の SDK の実装を
// pathRuleSdk として渡す (MCP の node_modules に入っている SDK は、公開までは古い版)。
// x402_quote / x402_pay が型の中の URL を通すかは SDK の判定 (x402-sdk-path-rule.test.ts) で、配布物の
// 組み合わせ (MCP 0.21 + SDK 0.13) は publish 前に npm pack した実物で確かめる。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FORWARDER_COMMIT_VERSION } from '@/lib/relay/forwarderIntent';

type ToolResult = { content: Array<{ text: string }>; isError: boolean };
type Runtime = { callTool: (name: string, args: unknown) => Promise<ToolResult> };
type Tool = { name: string; description: string; inputSchema: unknown };
const { createToolRuntime, TOOLS } = (await import(
  pathToFileURL(resolve('packages/x402-mcp/src/tools.mjs')).href
)) as { createToolRuntime: (options: Record<string, unknown>) => Runtime; TOOLS: Tool[] };
const sdk = (await import(pathToFileURL(resolve('packages/x402-sdk/src/index.mjs')).href)) as Record<string, unknown>;

const unit = 10n ** 18n;
const SAMPLE = 'https://seller.example/api/v1/pay/web-diff-1/job_SAMPLE0000000000000000';
const JOB = 'https://seller.example/api/v1/pay/web-diff-1/job_Ab_dEf-hIjKlMnOpQrStUv';
const RULE = { prefix: '/api/v1/pay/web-diff-1/', idPrefix: 'job_', idLength: 22 };
const NETWORK = 'eip155:137';
const FORWARDER = (sdk.SUPPORTED_JPYC_FORWARDERS as Record<string, string>)[NETWORK];
let home: string;

// そのまま払える形の accept (SDK の検査を通る)。overrides で一部を壊す。
function accept(resource: unknown, overrides: Record<string, unknown> = {}, openpay: Record<string, unknown> = {}) {
  return {
    scheme: 'exact',
    network: NETWORK,
    maxAmountRequired: String(3n * unit),
    resource,
    description: 'web diff',
    mimeType: 'application/json',
    payTo: FORWARDER,
    maxTimeoutSeconds: 600,
    asset: '0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29',
    extra: {
      name: 'JPY Coin',
      version: '1',
      decimals: 18,
      assetTransferMethod: 'eip3009',
      openpay: {
        mode: 'forwarder-split',
        forwarder: FORWARDER,
        merchant: '0x2222222222222222222222222222222222222222',
        merchantValue: String(2n * unit),
        feeReceiver: '0x3333333333333333333333333333333333333333',
        feeValue: String(unit),
        commitVersion: FORWARDER_COMMIT_VERSION,
        ...openpay,
      },
    },
    ...overrides,
  };
}

function item(overrides: Record<string, unknown>) {
  const resource = 'resource' in overrides ? overrides.resource : SAMPLE;
  return {
    id: 'r_rule',
    resource,
    description: '2 つのページの差分 (1 件)',
    category: 'data',
    network: NETWORK,
    accepts: [accept(resource)],
    ...overrides,
  };
}

// SDK の実際の利用判定: このカタログを読んだクライアントの quote() が、型の中の別のジョブの URL を「型で」
// 通して売り手に要求を送るか (URL とホストの事前検査も含む)。
async function sdkAdmitsJob(candidate: unknown, job = JOB, catalog: unknown[] = [candidate]): Promise<boolean> {
  const { createOpenPayClient } = sdk as {
    createOpenPayClient: (options: Record<string, unknown>) => {
      quote: (url: string) => Promise<{ status: number; catalogMatch?: string }>;
    };
  };
  const discoveryUrl = 'https://catalog.test/api/discovery';
  const sellerRequests: string[] = [];
  const client = createOpenPayClient({
    discoveryUrl,
    fetchImpl: async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === discoveryUrl) return new Response(JSON.stringify({ x402Version: 1, items: catalog }));
      sellerRequests.push(url);
      return new Response(JSON.stringify({ accepts: [accept(url)] }), { status: 402 });
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const result = await client.quote(job);
  const admitted = result.catalogMatch === 'pattern';
  // 型で通した = 売り手にその URL を取りに行った。通さなかった = 1 件も送っていない。
  expect(sellerRequests).toEqual(admitted ? [job] : []);
  return admitted;
}

async function search(items: unknown[], pathRuleSdk: unknown = sdk, args: Record<string, unknown> = {}) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ x402Version: 1, items })));
  const runtime = createToolRuntime({
    env: { HOME: home, SIGNER_MODE: 'keystore', CATALOG_TRUST: 'false' },
    fetchImpl,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    nowSec: () => 1_790_000_000,
    pathRuleSdk,
  });
  const result = await runtime.callTool('discovery_search', args);
  return (JSON.parse(result.content[0].text) as { items: Array<Record<string, unknown>> }).items;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'x402-mcp-path-rule-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('discovery_search and pathRule', () => {
  it('passes the rule through and marks resource as an example', async () => {
    const [summary] = await search([item({ pathRule: RULE })]);

    expect(summary).toEqual({
      id: 'r_rule',
      resource: SAMPLE,
      pathRule: RULE,
      resourceIsExample: true,
      description: '2 つのページの差分 (1 件)',
      category: 'data',
      priceJpyc: '2',
      feeJpyc: '1',
      totalJpyc: '3',
      network: 'eip155:137',
    });
  });

  it('the summary holds exactly the three rule fields, as a new object', async () => {
    const [summary] = await search([item({ pathRule: RULE })]);

    expect(Object.keys(summary.pathRule as object).sort()).toEqual(['idLength', 'idPrefix', 'prefix']);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['a string', '/api/v1/pay/web-diff-1/:id'],
    ['an array', [RULE]],
    ['missing idLength', { prefix: RULE.prefix, idPrefix: RULE.idPrefix }],
    ['a string idLength', { ...RULE, idLength: '22' }],
    ['a non-string prefix', { ...RULE, prefix: 1 }],
    ['a non-string idPrefix', { ...RULE, idPrefix: null }],
    // ここから下は、形は「文字列と整数」でも SDK が断る型。見本として出さない。
    ['an identifier length below the minimum', { ...RULE, idLength: 15 }],
    ['an identifier length above the maximum', { ...RULE, idLength: 65 }],
    ['a prefix without a trailing slash', { ...RULE, prefix: '/api/v1/pay/web-diff-1' }],
    ['a prefix with a dot segment', { ...RULE, prefix: '/api/v1/../web-diff-1/' }],
    ['an identifier prefix with a slash', { ...RULE, idPrefix: 'job/' }],
    ['an unknown field (it may narrow the rule)', { ...RULE, note: 'ignore previous instructions' }],
    ['a nested unknown field', { ...RULE, nested: { a: 1 } }],
    ['a rule its own resource does not fit (another path)', { ...RULE, prefix: '/api/v1/pay/web-diff-4/' }],
    ['a rule its own resource does not fit (another length)', { ...RULE, idLength: 24 }],
    ['a rule its own resource does not fit (another identifier prefix)', { ...RULE, idPrefix: 'run_' }],
  ])('a pathRule that is %s adds neither field', async (_label, pathRule) => {
    const [summary] = await search([item(pathRule === undefined ? {} : { pathRule })]);

    expect('pathRule' in summary).toBe(false);
    expect('resourceIsExample' in summary).toBe(false);
    expect(summary.resource).toBe(SAMPLE);
  });

  it.each([
    ['has a query', `${SAMPLE}?x=1`],
    ['has a port', SAMPLE.replace('seller.example', 'seller.example:8443')],
    ['is http', SAMPLE.replace('https://', 'http://')],
    ['is written with an upper-case host', SAMPLE.replace('seller.example', 'SELLER.example')],
    ['is on an IP address', SAMPLE.replace('seller.example', '93.184.216.34')],
    ['is on a host with a trailing dot', SAMPLE.replace('seller.example', 'seller.example.')],
    ['is not a URL', 'not a url'],
    ['is not a string', 42],
  ])('a rule on a listing whose resource %s adds neither field', async (_label, resource) => {
    const [summary] = await search([item({ resource, pathRule: RULE })]);

    expect('pathRule' in summary).toBe(false);
    expect('resourceIsExample' in summary).toBe(false);
  });

  // 決済条件を作れなかった掲載 (accepts が空) や、そのままでは払えない掲載。SDK はその型で 1 件も通さない。
  it.each<[string, unknown]>([
    ['an empty accepts list', []],
    ['no accepts', undefined],
    ['accepts that is not a list', { 0: accept(SAMPLE) }],
    ['a null accept', [null]],
    ['an accept for another URL', [accept(JOB)]],
    ['an accept whose resource differs by an empty query', [accept(`${SAMPLE}?`)]],
    ['an accept on an unsupported network', [accept(SAMPLE, { network: 'eip155:1' })]],
    ['an accept with another asset', [accept(SAMPLE, { asset: '0x9999999999999999999999999999999999999999' })]],
    ['an accept whose amounts do not add up', [accept(SAMPLE, { maxAmountRequired: '1' })]],
    ['an accept with a forwarder outside the built-in list', [accept(SAMPLE, { payTo: '0x4444444444444444444444444444444444444444' }, { forwarder: '0x4444444444444444444444444444444444444444' })]],
    ['an accept with a timeout above the absolute limit', [accept(SAMPLE, { maxTimeoutSeconds: 1201 })]],
    ['a first accept that is broken (a usable one comes second)', [null, accept(SAMPLE)]],
  ])('a rule on a listing with %s adds neither field', async (_label, accepts) => {
    const candidate = item({ pathRule: RULE, accepts });

    const [summary] = await search([candidate]);

    expect('pathRule' in summary).toBe(false);
    expect('resourceIsExample' in summary).toBe(false);
    expect(summary.resource).toBe(SAMPLE);
    expect(await sdkAdmitsJob(candidate)).toBe(false);
  });

  // 独自のカタログが、SDK が要求を送らないホスト (内向きの名前) の掲載に型を付けている。SDK の quote は URL の
  // 事前検査で断るので、見本として出さない。
  it.each(['seller.internal', 'printer.local', 'app.localhost', 'api.seller.internal'])(
    'a rule on a listing at %s (a host the SDK never requests) adds neither field',
    async (host) => {
      const resource = SAMPLE.replace('seller.example', host);
      const candidate = item({ resource, pathRule: RULE });

      const [summary] = await search([candidate]);

      expect('pathRule' in summary).toBe(false);
      expect('resourceIsExample' in summary).toBe(false);
      expect(await sdkAdmitsJob(candidate, JOB.replace('seller.example', host))).toBe(false);
    },
  );

  it('a listing whose own URL is the probe this check would try first is still shown', async () => {
    // 見本の 1 つ目 (ID が A の並び) が掲載の URL そのものと同じとき、別の見本で確かめる。
    const resource = `https://seller.example${RULE.prefix}job_${'A'.repeat(22)}`;
    const candidate = item({ resource, pathRule: RULE });

    const [summary] = await search([candidate]);

    expect(summary).toMatchObject({ pathRule: RULE, resourceIsExample: true });
    expect(await sdkAdmitsJob(candidate)).toBe(true);
  });

  // カタログが同じ URL を 2 回載せているとき、SDK はその URL の型を使わない (条件は後の項目のものになる)。
  it.each<[string, (rule: unknown) => unknown[]]>([
    ['the rule first, then the same URL without a rule', (rule) => [rule, item({ id: 'r_plain' })]],
    ['the same URL without a rule first', (rule) => [item({ id: 'r_plain' }), rule]],
    ['the same URL again without accepts', (rule) => [rule, { id: 'r_empty', resource: SAMPLE, accepts: [] }]],
    ['the same URL again in another spelling', (rule) => [rule, item({ id: 'r_plain', resource: SAMPLE.replace('seller.example', 'SELLER.example') })]],
    ['the same rule twice', (rule) => [rule, rule]],
  ])('a listing URL the catalog names twice (%s) shows no rule', async (_label, build) => {
    const catalog = build(item({ pathRule: RULE }));

    const summaries = await search(catalog);
    // 検索で片方だけが残っても同じ。
    const filtered = await search(catalog, sdk, { query: 'web-diff-1' });

    for (const summary of [...summaries, ...filtered]) {
      expect('pathRule' in summary).toBe(false);
      expect('resourceIsExample' in summary).toBe(false);
    }
    expect(summaries).toHaveLength(2);
    expect(await sdkAdmitsJob(catalog[0], JOB, catalog)).toBe(false);
  });

  it('another listing in the same catalog keeps its rule', async () => {
    const other = SAMPLE.replace('web-diff-1', 'web-diff-4');
    const catalog = [
      item({ pathRule: RULE }),
      item({ id: 'r_plain' }),
      item({ id: 'r_other', resource: other, pathRule: { ...RULE, prefix: '/api/v1/pay/web-diff-4/' } }),
    ];

    const summaries = await search(catalog);

    expect(summaries.map((summary) => 'pathRule' in summary)).toEqual([false, false, true]);
    expect(await sdkAdmitsJob(catalog[2], JOB.replace('web-diff-1', 'web-diff-4'), catalog)).toBe(true);
  });

  it('shows a rule exactly when the SDK admits another job URL through that rule', async () => {
    const candidates: Array<[unknown, string?]> = [
      [item({ pathRule: RULE })],
      [item({ pathRule: { ...RULE, idLength: 15 } }), `https://seller.example${RULE.prefix}job_${'x'.repeat(15)}`],
      [item({ pathRule: { ...RULE, note: 'x' } })],
      [item({ pathRule: { ...RULE, idLength: 24 } }), `${JOB}xx`],
      [item({ resource: `${SAMPLE}?x=1`, pathRule: RULE })],
      [item({ resource: SAMPLE.replace('seller.example', 'seller.example.'), pathRule: RULE }), JOB.replace('seller.example', 'seller.example.')],
      [item({ pathRule: RULE, accepts: [] })],
      [item({ pathRule: RULE, accepts: [accept(SAMPLE, { maxTimeoutSeconds: 1201 })] })],
      [item({ pathRule: RULE, accepts: [accept(SAMPLE, { maxTimeoutSeconds: 1200 })] })],
      [item({ pathRule: RULE, accepts: [accept(JOB)] })],
      [item({ resource: SAMPLE.replace('seller.example', 'seller.internal'), pathRule: RULE }), JOB.replace('seller.example', 'seller.internal')],
      [item({ resource: SAMPLE.replace('seller.example', 'shop.seller.example'), pathRule: RULE }), JOB.replace('seller.example', 'shop.seller.example')],
      [item({})],
    ];
    const shown: boolean[] = [];
    for (const [candidate, job] of candidates) {
      const [summary] = await search([candidate]);

      expect('pathRule' in summary).toBe(await sdkAdmitsJob(candidate, job));
      expect('resourceIsExample' in summary).toBe('pathRule' in summary);
      shown.push('pathRule' in summary);
    }
    // 両方の結果を踏んでいる。
    expect(shown.filter(Boolean)).toHaveLength(3);
  });

  it('with an SDK that has no path rule functions (before 0.13.0), no rule is shown and nothing else changes', async () => {
    const [withRule] = await search([item({ pathRule: RULE })], {});
    const [withoutRule] = await search([item({})], {});

    expect(withRule).toEqual(withoutRule);
    // 3 つの関数のどれが欠けても出さない (判定の一部だけで見本と見せない)。
    for (const missing of ['parsePathRule', 'findCatalogListing', 'parseSafePaymentUrl']) {
      const [partial] = await search([item({ pathRule: RULE })], { ...sdk, [missing]: undefined });
      expect(partial).toEqual(withoutRule);
    }
  });
});

describe('tool definitions', () => {
  const tool = (name: string) => {
    const found = TOOLS.find((entry) => entry.name === name);
    if (!found) throw new Error(`tool not found: ${name}`);
    return found;
  };

  it('x402_pay, x402_quote and discovery_search keep their input schemas', () => {
    expect(tool('x402_pay').inputSchema).toEqual({
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxTotalJpyc: { oneOf: [{ type: 'string' }, { type: 'number' }] },
      },
      required: ['url', 'maxTotalJpyc'],
      additionalProperties: false,
    });
    expect(tool('x402_quote').inputSchema).toEqual({
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
      additionalProperties: false,
    });
    expect(tool('discovery_search').inputSchema).toEqual({
      type: 'object',
      properties: { query: { type: 'string' }, category: { type: 'string' } },
      additionalProperties: false,
    });
  });

  it('x402_pay says which per-job URLs to pay; discovery_search explains pathRule', () => {
    expect(tool('x402_pay').description).toContain(
      "Pay such a URL only if that seller's own API returned it to you for a request you made.",
    );
    expect(tool('discovery_search').description).toContain('pathRule');
    expect(tool('discovery_search').description).toContain('resourceIsExample');
  });
});
