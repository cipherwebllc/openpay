// @vitest-environment node
// 公開カタログの射影 (lib/x402/discoveryItem.ts) と、審査済みの掲載の型 (X402_REVIEWED_PATH_RULES)。
//   - 設定が空・未設定・壊れている・別の掲載のもの: 応答は今までと 1 バイトも変わらない。
//   - 条件をすべて満たす掲載にだけ pathRule が付く。ほかの項目は変わらない。
//   - サーバーが出した item を、そのまま SDK のカタログ読み込みに渡すと型として使える (形の食い違いが無い)。
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { X402Resource } from '@/lib/x402/registry';

const ID = '3f2c1d9e-0a1b-4c2d-8e3f-123456789abc';
const SELLER = '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa';
const OTHER = '0x9999999999999999999999999999999999999999';
const FORWARDER = '0x752B7AaD0089286EB7b553d84D05233d80c9FCB4';
const FEE_RECEIVER = '0x428483d2bd5E9f0e9f8E9f8e9F8E9F8E9f8e9F8e';
// SDK が払える JPYC (lib/tokens.ts の JPYC_V3_ADDRESS)。チェックサムの通らない値だと env の読み取りが既定の
// アドレスに落ち、設定どおりに出ているかを試せない。
const JPYC_AMOY = '0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29';
const ORIGIN = 'https://tools.appfav.test';
const PREFIX = '/api/v1/pay/web-diff-1/';
const SAMPLE = `${ORIGIN}${PREFIX}job_SAMPLE0000000000000000`;
const JOB = `${ORIGIN}${PREFIX}job_Ab_dEf-hIjKlMnOpQrStUv`;
const RULE = { prefix: PREFIX, idPrefix: 'job_', idLength: 22 };
const CONFIG = JSON.stringify([{ listingId: ID, origin: ORIGIN, payTo: SELLER, resource: SAMPLE, ...RULE }]);

function listing(overrides: Partial<X402Resource> = {}): X402Resource {
  return {
    id: ID,
    merchant: SELLER,
    url: SAMPLE,
    title: 'Web Diff (1 page)',
    trigger: 'When you need the diff of two versions of one page',
    description: 'web diff',
    priceJpyc: '2',
    category: 'data',
    docsUrl: 'https://tools.appfav.test/developers/',
    license: 'Commercial use allowed.',
    payTo: SELLER,
    network: 'eip155:80002',
    active: true,
    createdAt: 1,
    updatedAt: Date.UTC(2026, 11, 1),
    verification: { lastOkAt: '2026-12-09T00:00:00.000Z', lastCheckedAt: '2026-12-09T00:00:00.000Z', failures: 0, lastRunId: 'run', probedUrl: SAMPLE },
    ...overrides,
  };
}

async function load(rules: string | undefined) {
  vi.stubEnv('NEXT_PUBLIC_NETWORK_ENV', 'testnet');
  vi.stubEnv('NEXT_PUBLIC_FEE_RECEIVER_ADDRESS', FEE_RECEIVER);
  vi.stubEnv('NEXT_PUBLIC_ENABLE_USAGE_FEE', '');
  vi.stubEnv('X402_FEE_BPS', '100');
  vi.stubEnv('X402_FEE_FLOOR_JPYC', '1');
  vi.stubEnv('NEXT_PUBLIC_JPYC_FORWARDER_AMOY', FORWARDER);
  vi.stubEnv('NEXT_PUBLIC_JPYC_TESTNET_ADDRESS', JPYC_AMOY);
  if (rules === undefined) delete process.env.X402_REVIEWED_PATH_RULES;
  else vi.stubEnv('X402_REVIEWED_PATH_RULES', rules);
  vi.resetModules();
  return import('@/lib/x402/discoveryItem');
}

afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.X402_REVIEWED_PATH_RULES;
  vi.resetModules();
});

describe('public discovery item without a usable reviewed rule', () => {
  it('unset: the item has the same keys in the same order as before, and no pathRule', async () => {
    const { publicDiscoveryItem } = await load(undefined);
    const item = publicDiscoveryItem(listing());

    expect(Object.keys(item)).toEqual([
      'id', 'resource', 'title', 'trigger', 'description', 'category', 'priceJpyc',
      'docsUrl', 'license', 'updatedAt', 'network', 'accepts', 'verifiedAt',
    ]);
    expect(item.accepts).toHaveLength(1);
  });

  it.each([
    ['empty', ''],
    ['an empty list', '[]'],
    ['not JSON', '[{'],
    ['one malformed entry beside the good one', JSON.stringify([...JSON.parse(CONFIG), { listingId: 'x' }])],
    ['a rule for another listing', CONFIG.replace(ID, 'another-listing')],
    // 取り下げた型 (台帳の切り詰めにだけ使う) は公開しない。
    ['a retired rule for this listing', JSON.stringify([{ ...JSON.parse(CONFIG)[0], retired: true }])],
  ])('%s: the serialized item is byte-identical to the unset case (list and by-ID lookup)', async (_label, rules) => {
    const baseline = await load(undefined);
    const expected = JSON.stringify(baseline.publicDiscoveryItem(listing()));
    const expectedLookup = JSON.stringify(baseline.publicDiscoveryItemForLookup(listing()));

    const configured = await load(rules);

    expect(JSON.stringify(configured.publicDiscoveryItem(listing()))).toBe(expected);
    expect(JSON.stringify(configured.publicDiscoveryItemForLookup(listing()))).toBe(expectedLookup);
  });

  it.each([
    ['hidden', { hidden: true }],
    ['waiting for its first check', { hidden: true, pendingFirstVerification: true }],
    ['inactive', { active: false }],
    ['URL replaced by another job of the same shape', { url: JOB }],
    ['URL moved to another path', { url: `${ORIGIN}/api/v1/pay/web-diff-4/job_SAMPLE0000000000000000` }],
    ['URL moved to another origin', { url: SAMPLE.replace('tools.appfav.test', 'other.example') }],
    ['recipient changed', { payTo: OTHER }],
  ] as Array<[string, Partial<X402Resource>]>)('a configured listing that is %s is published as an ordinary listing', async (_label, overrides) => {
    const baseline = await load(undefined);
    const expected = JSON.stringify(baseline.publicDiscoveryItemForLookup(listing(overrides)));

    const configured = await load(CONFIG);
    const item = configured.publicDiscoveryItemForLookup(listing(overrides));

    expect('pathRule' in item).toBe(false);
    expect(JSON.stringify(item)).toBe(expected);
    expect(JSON.stringify(configured.publicDiscoveryItem(listing(overrides)))).toBe(expected);
  });
});

describe('public discovery item with a reviewed rule', () => {
  it('adds pathRule right after resource and changes nothing else', async () => {
    const baseline = await load(undefined);
    const expected = baseline.publicDiscoveryItem(listing());

    const configured = await load(CONFIG);
    const item = configured.publicDiscoveryItem(listing());

    expect(Object.keys(item).slice(0, 3)).toEqual(['id', 'resource', 'pathRule']);
    expect(item.pathRule).toEqual(RULE);
    const { pathRule: _rule, ...rest } = item;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(expected));
    expect(configured.publicDiscoveryItemForLookup(listing())).toEqual(item);
  });

  it('other listings in the same catalog are unchanged', async () => {
    const other = listing({ id: 'other-id', url: 'https://api.example.jp/paid/translate', payTo: OTHER, merchant: OTHER });
    const baseline = await load(undefined);
    const expected = JSON.stringify(baseline.publicDiscoveryItem(other));

    const configured = await load(CONFIG);

    expect(JSON.stringify(configured.publicDiscoveryItem(other))).toBe(expected);
  });

  it('the SDK reads the served item as a usable rule and quotes another job URL with the listed terms', async () => {
    const configured = await load(CONFIG);
    const item = JSON.parse(JSON.stringify(configured.publicDiscoveryItem(listing()))) as { accepts: Array<Record<string, unknown>> };
    expect(item.accepts[0].asset).toBe(JPYC_AMOY);
    const sdk = (await import(pathToFileURL(resolve('packages/x402-sdk/src/index.mjs')).href)) as {
      createOpenPayClient: (options: Record<string, unknown>) => { quote: (url: string) => Promise<Record<string, unknown>> };
    };
    const catalogUrl = 'https://catalog.test/api/discovery';
    const targets: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === catalogUrl) return Response.json({ x402Version: 1, items: [item] });
      targets.push(url);
      // 売り手の gate は、掲載の accepts の resource を要求 URL に差し替えて 402 を返す。
      return Response.json({ accepts: [{ ...item.accepts[0], resource: url }] }, { status: 402 });
    };
    const client = sdk.createOpenPayClient({
      discoveryUrl: catalogUrl,
      fetchImpl,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const job = await client.quote(JOB);
    const sample = await client.quote(SAMPLE);
    const outside = await client.quote(`${JOB}?x=1`);

    expect(job).toMatchObject({ ok: true, reasons: [], priceJpyc: '2', feeJpyc: '1', totalJpyc: '3', catalogMatch: 'pattern' });
    expect(sample).toMatchObject({ ok: true, reasons: [], catalogMatch: 'exact' });
    expect(outside.reasons).toContain('host_not_allowed');
    expect(targets).toEqual([JOB, SAMPLE]);
  });
});
