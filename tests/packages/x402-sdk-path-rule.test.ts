// @vitest-environment node
// openpay-x402-sdk の「掲載の型 (path rule)」: OpenPay が審査した掲載は、代表 URL のほかに
// 「固定のパス + 固定長の ID 1 つ」の URL も同じ条件で払える。ここで固定するのは次の 3 つ。
//   1. 完全一致と ALLOWED_HOSTS の結果は、型があっても変わらない (既存の退行テストは別 file に無変更で残す)。
//   2. 型に合わない URL には、今までどおり 1 回もアクセスしない (判定は fetch の前)。
//   3. 型で通した URL は、金銭条件・resource (文字列の一致)・forwarder (既知のものだけ) を完全一致より厳しく見る。
// 入口は公開 API (quote / pay / evaluatePaymentGuards)。照合の関数だけで確かめると、「代表 URL に直る
// 書き方は完全一致で通る」という今の動作と取り違える。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { getAddress, verifyTypedData, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { FORWARDER_COMMIT_VERSION } from '@/lib/relay/forwarderIntent';

type Result = Record<string, unknown> & { ok?: boolean; reasons?: string[] };
type Client = {
  pay: (url: string, options: { maxTotalJpyc: string }) => Promise<Result>;
  quote: (url: string) => Promise<Result>;
  session: { spentAtomic: bigint; spentJpyc: string };
};
type Pattern = { origin: string; prefix: string; idPrefix: string; idLength: number };
type Listings = Map<string, unknown> & { patterns?: unknown };
type GuardConfig = Record<string, unknown>;
type SdkModule = {
  MAX_CATALOG_PATTERNS: number;
  DEFAULT_CATALOG_PATTERN_TRUST: boolean;
  createOpenPayClient: (options?: Record<string, unknown>) => Client;
  resolveCatalogListings: (options: Record<string, unknown>) => Promise<Listings | null>;
  parseClientOptions: (options?: Record<string, unknown>) => GuardConfig;
  readMoneyConfig: (env: Record<string, string | undefined>) => GuardConfig;
  evaluatePaymentGuards: (input: Record<string, unknown>) => Result;
  findCatalogListing: (
    rawUrl: string,
    parsedUrl: URL,
    config: GuardConfig,
    listings: unknown,
    options?: { allowPattern?: boolean },
  ) => { accept: unknown; via: string } | null;
  buildTypedDataFromPaymentRequirements: (
    accept: Record<string, unknown>,
    authorization: Record<string, unknown>,
  ) => { typedData: Parameters<typeof verifyTypedData>[0] };
  parsePathRule: (rule: unknown) => Omit<Pattern, 'origin'> | null;
  matchPathRule: (rawUrl: string, parsedUrl: URL, pattern: Pattern) => boolean;
  isPathRuleOrigin: (origin: unknown) => boolean;
  createPaymentSession: () => { spentAtomic: bigint };
  createSignerFromOptions: (options: { privateKey: Hex }) => Signer;
  createPaymentExecutor: (options: Record<string, unknown>) => {
    quote: (url: string) => Promise<Result>;
    pay: (url: string, options: { maxTotalJpyc: string }) => Promise<Result>;
  };
};
type Signer = { address: string; signTypedData: (typedData: unknown) => Promise<Hex> };
type Vectors = {
  urlGroups: Array<{ rule: Pattern; cases: Array<{ name: string; url: string; match: boolean }> }>;
  ruleShapes: Array<{ name: string; rule: unknown; valid: boolean }>;
  originRule: Omit<Pattern, 'origin'>;
  origins: Array<{ name: string; origin: string; valid: boolean }>;
};

const SDK_ENTRY = resolve(process.cwd(), 'packages/x402-sdk/src/index.mjs');
const VECTORS = JSON.parse(
  readFileSync(resolve(process.cwd(), 'tests/fixtures/x402/path-rule-vectors.json'), 'utf8'),
) as Vectors;

const JPYC = 10n ** 18n;
const CATALOG_URL = 'https://catalog.test/api/discovery';
const PRIVATE_KEY = `0x${'1'.repeat(64)}` as Hex;
const TOKEN = getAddress('0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29');
const FORWARDER = getAddress('0x752B7AaD0089286EB7b553d84D05233d80c9FCB4');
const UNKNOWN_FORWARDER = getAddress('0x4444444444444444444444444444444444444444');
const MERCHANT = getAddress('0x2222222222222222222222222222222222222222');
const FEE_RECEIVER = getAddress('0x3333333333333333333333333333333333333333');
const ATTACKER = getAddress('0x9999999999999999999999999999999999999999');

const ORIGIN = 'https://seller.example';
const PREFIX = '/api/v1/pay/web-diff-1/';
const RULE = { prefix: PREFIX, idPrefix: 'job_', idLength: 22 };
// 代表 URL (掲載の URL そのもの) と、同じ型の中の別のジョブの URL。
const SAMPLE = `${ORIGIN}${PREFIX}job_SAMPLE0000000000000000`;
const JOB = `${ORIGIN}${PREFIX}job_Ab_dEf-hIjKlMnOpQrStUv`;
const OTHER_JOB = `${ORIGIN}${PREFIX}job_0123456789012345678901`;

async function loadSdk(): Promise<SdkModule> {
  return (await import(pathToFileURL(SDK_ENTRY).href)) as SdkModule;
}

type AcceptOverrides = {
  forwarder?: string;
  asset?: string;
  network?: string;
  merchant?: string;
  merchantValue?: bigint;
  feeReceiver?: string;
  feeValue?: bigint;
  maxTimeoutSeconds?: number;
  commitVersion?: string | number;
};

function accept(resource: unknown, overrides: AcceptOverrides = {}) {
  const merchantValue = overrides.merchantValue ?? 2n * JPYC;
  const feeValue = overrides.feeValue ?? 1n * JPYC;
  const forwarder = overrides.forwarder ?? FORWARDER;
  return {
    scheme: 'exact',
    network: overrides.network ?? 'eip155:80002',
    maxAmountRequired: (merchantValue + feeValue).toString(),
    resource,
    description: 'web diff',
    mimeType: 'application/json',
    payTo: forwarder,
    maxTimeoutSeconds: overrides.maxTimeoutSeconds ?? 600,
    asset: overrides.asset ?? TOKEN,
    extra: {
      name: 'JPY Coin',
      version: '1',
      decimals: 18,
      assetTransferMethod: 'eip3009',
      openpay: {
        mode: 'forwarder-split',
        forwarder,
        merchant: overrides.merchant ?? MERCHANT,
        merchantValue: merchantValue.toString(),
        feeReceiver: overrides.feeReceiver ?? FEE_RECEIVER,
        feeValue: feeValue.toString(),
        commitVersion: overrides.commitVersion ?? FORWARDER_COMMIT_VERSION,
      },
    },
  };
}

function ruleItem(resource = SAMPLE, pathRule: unknown = RULE, overrides: AcceptOverrides = {}) {
  return { id: 'r_rule', resource, pathRule, accepts: [accept(resource, overrides)] };
}

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// カタログと売り手を 1 つの fetch で出す。targets = 売り手 (カタログ以外) に届いた要求の URL。
function harness({
  items = [ruleItem()],
  live = (url: string) => jsonResponse({ accepts: [accept(url)] }, 402),
  catalog = () => jsonResponse({ x402Version: 1, items }, 200),
}: {
  items?: unknown[];
  live?: (url: string, init?: RequestInit) => Response;
  catalog?: () => Response;
} = {}) {
  const targets: string[] = [];
  let catalogFetches = 0;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === CATALOG_URL) {
      catalogFetches += 1;
      return catalog();
    }
    targets.push(url);
    return live(url, init);
  });
  return {
    fetchImpl,
    targets,
    catalogFetches: () => catalogFetches,
    // lookup を渡して、実 DNS を引かせない (公開アドレスを返す)。
    options: {
      discoveryUrl: CATALOG_URL,
      fetchImpl,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    },
  };
}

async function quoteWith(url: string, setup: Parameters<typeof harness>[0] = {}, clientOptions: Record<string, unknown> = {}) {
  const sdk = await loadSdk();
  const h = harness(setup);
  const client = sdk.createOpenPayClient({ ...h.options, ...clientOptions });
  const result = await client.quote(url);
  return { result, ...h };
}

async function listingsFor(items: unknown[]) {
  const sdk = await loadSdk();
  const h = harness({ items });
  const listings = await sdk.resolveCatalogListings({
    config: { catalogTrust: true, discoveryUrl: CATALOG_URL },
    fetchImpl: h.fetchImpl,
    lookup: h.options.lookup,
  });
  if (listings === null) throw new Error('catalog did not resolve');
  return { sdk, listings };
}

function patternsOf(listings: Listings): Array<Pattern & { resource: string }> {
  return listings.patterns as Array<Pattern & { resource: string }>;
}

describe('path rule: a URL inside a reviewed listing rule is payable', () => {
  it('quotes another job URL of the same shape with the listing terms and reports catalogMatch: pattern', async () => {
    const { result, targets, catalogFetches } = await quoteWith(JOB);

    expect(result).toMatchObject({
      url: JOB,
      status: 402,
      ok: true,
      reasons: [],
      priceJpyc: '2',
      feeJpyc: '1',
      totalJpyc: '3',
      catalogMatch: 'pattern',
    });
    expect(catalogFetches()).toBe(1);
    expect(targets).toEqual([JOB]);
  });

  it('keeps the listing own URL on the exact path (catalogMatch: exact)', async () => {
    const { result, targets } = await quoteWith(SAMPLE);

    expect(result).toMatchObject({ ok: true, reasons: [], catalogMatch: 'exact' });
    expect(targets).toEqual([SAMPLE]);
  });

  it('pays a job URL: signs for the listed forwarder, returns the body and catalogMatch: pattern', async () => {
    const sdk = await loadSdk();
    const payments: string[] = [];
    const h = harness({
      live: (url, init) => {
        const payment = new Headers(init?.headers).get('x-payment');
        if (payment === null) return jsonResponse({ accepts: [accept(url)] }, 402);
        payments.push(payment);
        return jsonResponse({ diff: 'ok' }, 200);
      },
    });
    const client = sdk.createOpenPayClient({
      ...h.options,
      privateKey: PRIVATE_KEY,
      nowSec: () => 1_000_000_000,
    });

    const result = await client.pay(JOB, { maxTotalJpyc: '3' });

    expect(result).toEqual({
      status: 200,
      body: { diff: 'ok' },
      receipt: null,
      settlement: 'receipt_unavailable',
      catalogMatch: 'pattern',
    });
    expect(h.targets).toEqual([JOB, JOB]);
    expect(payments).toHaveLength(1);
    // 署名は、掲載の条件 (既知の forwarder 宛・合計 3 JPYC) の typed data に対するもの。
    const sent = JSON.parse(Buffer.from(payments[0], 'base64').toString('utf8')) as {
      payload: { signature: Hex; authorization: Record<string, unknown> };
    };
    const { typedData } = sdk.buildTypedDataFromPaymentRequirements(accept(JOB), sent.payload.authorization);
    const message = typedData.message as { to: string; value: bigint };
    expect(message.to).toBe(FORWARDER);
    expect(message.value).toBe(3n * JPYC);
    expect(
      await verifyTypedData({
        ...typedData,
        address: privateKeyToAccount(PRIVATE_KEY).address,
        signature: sent.payload.signature,
      } as Parameters<typeof verifyTypedData>[0]),
    ).toBe(true);
    expect(client.session.spentJpyc).toBe('3');
  });

  it('keeps catalogMatch on the paid_body_too_large result', async () => {
    const sdk = await loadSdk();
    const h = harness({
      live: (url, init) =>
        new Headers(init?.headers).get('x-payment') === null
          ? jsonResponse({ accepts: [accept(url)] }, 402)
          : jsonResponse({ diff: 'x'.repeat(200) }, 200),
    });
    const client = sdk.createOpenPayClient({
      ...h.options,
      privateKey: PRIVATE_KEY,
      nowSec: () => 1_000_000_000,
      maxPaidBodyBytes: 16,
    });

    const result = await client.pay(JOB, { maxTotalJpyc: '3' });

    expect(result).toMatchObject({
      status: 200,
      body: null,
      error: 'paid_body_too_large',
      catalogMatch: 'pattern',
    });
  });

  it('reports exact for a paid listing URL and nothing for an ALLOWED_HOSTS URL', async () => {
    const sdk = await loadSdk();
    const paid = (url: string, init?: RequestInit) =>
      new Headers(init?.headers).get('x-payment') === null
        ? jsonResponse({ accepts: [accept(url)] }, 402)
        : jsonResponse({ ok: true }, 200);
    const exact = sdk.createOpenPayClient({
      ...harness({ live: paid }).options,
      privateKey: PRIVATE_KEY,
      nowSec: () => 1_000_000_000,
    });
    const allowedHarness = harness({ live: paid });
    const allowed = sdk.createOpenPayClient({
      ...allowedHarness.options,
      allowedHosts: 'seller.example',
      privateKey: PRIVATE_KEY,
      nowSec: () => 1_000_000_000,
    });

    expect(await exact.pay(SAMPLE, { maxTotalJpyc: '3' })).toMatchObject({
      status: 200,
      catalogMatch: 'exact',
    });
    const viaHost = await allowed.pay(JOB, { maxTotalJpyc: '3' });
    expect(viaHost).toMatchObject({ status: 200, body: { ok: true } });
    expect('catalogMatch' in viaHost).toBe(false);
    // ALLOWED_HOSTS のホストは今までどおりカタログを引かない。
    expect(allowedHarness.catalogFetches()).toBe(0);
  });
});

describe('path rule: URLs outside the rule are refused before any request to them', () => {
  const variants = [
    ['query', '?x=1'],
    ['empty query', '?'],
    ['fragment', '#a'],
    ['trailing slash', '/'],
    ['extra segment', '/cancel'],
  ] as const;

  it.each(
    [SAMPLE, JOB].flatMap((base) =>
      variants.map(([label, suffix]) => [`${base === SAMPLE ? 'listing URL' : 'job URL'} + ${label}`, `${base}${suffix}`] as const),
    ),
  )('%s is host_not_allowed and is not fetched (quote and pay)', async (_label, url) => {
    const sdk = await loadSdk();
    const h = harness({
      live: () => {
        throw new Error('a URL outside the rule must not be fetched');
      },
    });
    const client = sdk.createOpenPayClient({ ...h.options, privateKey: PRIVATE_KEY });

    const quote = await client.quote(url);
    const payment = await client.pay(url, { maxTotalJpyc: '3' });

    for (const result of [quote, payment]) {
      expect(result).toMatchObject({ ok: false, status: 0 });
      expect(result.reasons).toContain('host_not_allowed');
      expect('catalogMatch' in result).toBe(false);
    }
    expect(h.targets).toEqual([]);
  });

  // 代表 URL に直る書き方は、今までどおり完全一致で通る。同じ書き方でも、別のジョブの URL は通らない。
  const spellings = [
    ['upper-case host', (url: string) => url.replace('seller.example', 'SELLER.EXAMPLE')],
    ['default port', (url: string) => url.replace('seller.example', 'seller.example:443')],
    ['dot segment', (url: string) => url.replace('/pay/', '/pay/x/../')],
    ['backslash separators', (url: string) => url.replace(/\/api\/v1\/pay\//, '\\api\\v1\\pay\\')],
  ] as const;

  it.each(spellings)('a %s spelling of the listing URL still matches exactly', async (_label, respell) => {
    const requestUrl = respell(SAMPLE);
    expect(new URL(requestUrl).toString()).toBe(SAMPLE);

    const { result, targets } = await quoteWith(requestUrl);

    expect(result).toMatchObject({ ok: true, reasons: [], catalogMatch: 'exact' });
    // 売り手へは標準形の URL で届く (fetchPaymentTarget)。
    expect(targets).toEqual([SAMPLE]);
  });

  it.each(spellings)('a %s spelling of another job URL is not admitted', async (_label, respell) => {
    const requestUrl = respell(JOB);
    expect(new URL(requestUrl).toString()).toBe(JOB);

    const { result, targets } = await quoteWith(requestUrl);

    expect(result.reasons).toContain('host_not_allowed');
    expect(targets).toEqual([]);
  });

  it('an IDN listing: the Unicode spelling of the listing URL matches exactly, of another job URL does not', async () => {
    const origin = 'https://xn--bcher-kva.example';
    const listed = `${origin}${PREFIX}job_SAMPLE0000000000000000`;
    const items = [ruleItem(listed)];
    const unicode = (url: string) => url.replace('xn--bcher-kva', 'bücher');

    const sample = await quoteWith(unicode(listed), { items });
    const job = await quoteWith(unicode(`${origin}${PREFIX}job_Ab_dEf-hIjKlMnOpQrStUv`), { items });
    const punycodeJob = await quoteWith(`${origin}${PREFIX}job_Ab_dEf-hIjKlMnOpQrStUv`, { items });

    expect(sample.result).toMatchObject({ ok: true, catalogMatch: 'exact' });
    expect(job.result.reasons).toContain('host_not_allowed');
    expect(job.targets).toEqual([]);
    expect(punycodeJob.result).toMatchObject({ ok: true, catalogMatch: 'pattern' });
  });
});

describe('path rule: the shared matching table through the public API', () => {
  // 代表 URL は表のどの入力とも違う URL にする (表の入力が完全一致の経路に入らないように)。
  function representative(rule: Pattern) {
    return `${rule.origin}${rule.prefix}${rule.idPrefix}${'R'.repeat(rule.idLength)}`;
  }
  const rows = VECTORS.urlGroups.flatMap((group, index) =>
    group.cases.map((entry) => ({ ...entry, rule: group.rule, group: index })),
  );

  it('the table has both outcomes for every rule', () => {
    expect(rows.length).toBeGreaterThan(60);
    for (const group of VECTORS.urlGroups) {
      expect(group.cases.some((entry) => entry.match)).toBe(true);
      expect(group.cases.some((entry) => !entry.match)).toBe(true);
      expect(group.cases.map((entry) => entry.url)).not.toContain(representative(group.rule));
    }
  });

  it.each(rows)('quote: group $group — $name → match=$match', async ({ url, match, rule }) => {
    const { prefix, idPrefix, idLength } = rule;
    const items = [ruleItem(representative(rule), { prefix, idPrefix, idLength })];

    const { result, targets } = await quoteWith(url, { items });

    if (match) {
      expect(result).toMatchObject({ ok: true, reasons: [], catalogMatch: 'pattern' });
      expect(targets).toEqual([url]);
    } else {
      expect(result).toMatchObject({ ok: false, status: 0 });
      expect(
        (result.reasons ?? []).some((reason) => reason === 'host_not_allowed' || reason === 'invalid_url'),
      ).toBe(true);
      expect('catalogMatch' in result).toBe(false);
      expect(targets).toEqual([]);
    }
  });

  it('evaluatePaymentGuards gives the same verdict for every row', async () => {
    for (const group of VECTORS.urlGroups) {
      const { prefix, idPrefix, idLength } = group.rule;
      const { sdk, listings } = await listingsFor([
        ruleItem(representative(group.rule), { prefix, idPrefix, idLength }),
      ]);
      expect(patternsOf(listings)).toHaveLength(1);
      const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL });
      for (const entry of group.cases) {
        const guard = sdk.evaluatePaymentGuards({
          url: entry.url,
          accept: accept(entry.url),
          config,
          catalogListings: listings,
        });
        if (entry.match) {
          expect(guard, entry.name).toMatchObject({ ok: true, reasons: [], catalogMatch: 'pattern' });
        } else {
          expect(guard.ok, entry.name).toBe(false);
          expect(
            (guard.reasons ?? []).some((reason) => reason === 'host_not_allowed' || reason === 'invalid_url'),
            entry.name,
          ).toBe(true);
          expect('catalogMatch' in guard, entry.name).toBe(false);
        }
      }
    }
  });

  it('matchPathRule and parsePathRule agree with the table directly', async () => {
    const sdk = await loadSdk();
    for (const group of VECTORS.urlGroups) {
      for (const entry of group.cases) {
        let parsed: URL | null = null;
        try {
          parsed = new URL(entry.url);
        } catch {
          parsed = null;
        }
        expect(parsed !== null && sdk.matchPathRule(entry.url, parsed, group.rule), entry.name).toBe(entry.match);
      }
    }
    for (const shape of VECTORS.ruleShapes) {
      expect(sdk.parsePathRule(shape.rule) !== null, shape.name).toBe(shape.valid);
    }
  });

  it('matchPathRule refuses a parsed URL that does not belong to the raw string, and non-string input', async () => {
    const sdk = await loadSdk();
    const pattern = { origin: ORIGIN, ...RULE };

    expect(sdk.matchPathRule(JOB, new URL(JOB), pattern)).toBe(true);
    expect(sdk.matchPathRule(`${JOB}?x=1`, new URL(JOB), pattern)).toBe(false);
    expect(sdk.matchPathRule(JOB, new URL(OTHER_JOB), pattern)).toBe(false);
    expect(sdk.matchPathRule(JOB, JOB as unknown as URL, pattern)).toBe(false);
    expect(sdk.matchPathRule(new URL(JOB) as unknown as string, new URL(JOB), pattern)).toBe(false);
    expect(sdk.matchPathRule(JOB, new URL(JOB), null as unknown as Pattern)).toBe(false);
    expect(sdk.matchPathRule(JOB, new URL(JOB), { ...pattern, idLength: '22' as unknown as number })).toBe(false);
  });
});

describe('path rule: rule shapes in the catalog', () => {
  it.each(VECTORS.ruleShapes)('$name → usable=$valid; the listing itself always stays', async ({ rule, valid }) => {
    const shape = rule as Partial<Pattern>;
    const resource = valid
      ? `${ORIGIN}${shape.prefix}${shape.idPrefix}${'R'.repeat(shape.idLength ?? 0)}`
      : SAMPLE;
    const { listings } = await listingsFor([ruleItem(resource, rule)]);

    expect(listings.get(resource)).toEqual(accept(resource));
    expect(patternsOf(listings)).toHaveLength(valid ? 1 : 0);
  });

  it.each([
    ['a string', '/api/v1/pay/web-diff-1/:id'],
    ['an array', [RULE]],
    ['null', null],
    ['a number', 22],
  ])('a pathRule that is %s is ignored and the job URL stays unlisted', async (_label, pathRule) => {
    const { result, targets } = await quoteWith(JOB, { items: [ruleItem(SAMPLE, pathRule)] });
    const sample = await quoteWith(SAMPLE, { items: [ruleItem(SAMPLE, pathRule)] });

    expect(result.reasons).toContain('host_not_allowed');
    expect(targets).toEqual([]);
    expect(sample.result).toMatchObject({ ok: true, catalogMatch: 'exact' });
  });

  it.each([
    ['is under another path', `${ORIGIN}/api/v1/pay/web-diff-4/job_SAMPLE0000000000000000`],
    ['has a query', `${SAMPLE}?sample=1`],
    ['has a fragment', `${SAMPLE}#sample`],
    ['has a port', SAMPLE.replace('seller.example', 'seller.example:8443')],
    ['is http', SAMPLE.replace('https://', 'http://')],
    ['is not written canonically', SAMPLE.replace('seller.example', 'SELLER.example')],
    ['has an identifier of the wrong length', `${ORIGIN}${PREFIX}job_SAMPLE`],
  ])('a rule whose own listing URL %s is dropped; the listing stays exact-only', async (_label, resource) => {
    const { listings } = await listingsFor([ruleItem(resource)]);

    expect(patternsOf(listings)).toHaveLength(0);
    expect(listings.get(new URL(resource).toString())).toEqual(accept(resource));
  });

  it('the rules are a frozen, non-enumerable property: the return value is still a plain Map of exact URLs', async () => {
    const { listings } = await listingsFor([ruleItem(), { resource: 'https://other.example/a', accepts: [accept('https://other.example/a')] }]);

    expect(listings).toBeInstanceOf(Map);
    expect([...listings.keys()]).toEqual([SAMPLE, 'https://other.example/a']);
    expect(Object.keys(listings)).toEqual([]);
    expect(Object.isFrozen(listings.patterns)).toBe(true);
    // 型は掲載の URL (Map の key) を指すだけで、accept を持たない (条件は使うときに Map から読む)。
    expect(patternsOf(listings)).toEqual([{ origin: ORIGIN, ...RULE, resource: SAMPLE }]);
    expect(Object.isFrozen(patternsOf(listings)[0])).toBe(true);
    expect(() => {
      listings.patterns = [];
    }).toThrow(TypeError);
  });

  it('a catalog without any rule has an empty patterns list, and a failed catalog is still null', async () => {
    const sdk = await loadSdk();
    const { listings } = await listingsFor([{ resource: SAMPLE, accepts: [accept(SAMPLE)] }]);
    const failed = harness({ catalog: () => jsonResponse({ error: 'storage_unavailable' }, 503) });

    expect(patternsOf(listings)).toEqual([]);
    expect(
      await sdk.resolveCatalogListings({
        config: { catalogTrust: true, discoveryUrl: CATALOG_URL },
        fetchImpl: failed.fetchImpl,
        lookup: failed.options.lookup,
      }),
    ).toBeNull();
  });
});

describe('path rule: money terms, resource and forwarder for a rule match', () => {
  it.each([
    ['feeValue', { feeValue: 2n * JPYC }],
    ['merchant', { merchant: ATTACKER }],
    ['merchantValue', { merchantValue: 3n * JPYC }],
    ['feeReceiver', { feeReceiver: ATTACKER }],
    ['forwarder', { forwarder: ATTACKER }],
    ['maxTimeoutSeconds', { maxTimeoutSeconds: 300 }],
    ['asset', { asset: ATTACKER }],
    ['network', { network: 'eip155:137' }],
    // 形の正しい別の bytes32 (形の不正で落ちるのではなく、値の比較で落ちることを見る)。
    ['commitVersion', { commitVersion: `0x${'ab'.repeat(32)}` }],
  ] as const)('a live %s that differs from the listing is catalog_accept_mismatch', async (_field, overrides) => {
    const { result } = await quoteWith(JOB, {
      live: (url) => jsonResponse({ accepts: [accept(url, overrides)] }, 402),
    });

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain('catalog_accept_mismatch');
    expect(result.reasons).not.toContain('host_not_allowed');
  });

  it.each([
    ['the listing URL', SAMPLE],
    ['another job URL', OTHER_JOB],
    ['the job URL with an empty query', `${JOB}?`],
    ['the job URL with a fragment', `${JOB}#x`],
    ['the job URL with an empty fragment', `${JOB}#`],
    ['the job URL with a trailing slash', `${JOB}/`],
    ['the job URL with an upper-case host', JOB.replace('seller.example', 'SELLER.EXAMPLE')],
    ['missing', undefined],
    ['not a string', 42],
  ])('rule match: a live resource that is %s is resource_mismatch', async (_label, resource) => {
    const { result } = await quoteWith(JOB, {
      live: () => jsonResponse({ accepts: [accept(resource)] }, 402),
    });

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain('resource_mismatch');
    expect(result.reasons).not.toContain('host_not_allowed');
    expect(result.reasons).not.toContain('catalog_accept_mismatch');
  });

  // 完全一致の経路の比較は今のまま (fragment と空の `?` を区別しない)。
  it.each([`${SAMPLE}?`, `${SAMPLE}#x`])('exact match: a live resource of %s is still accepted', async (resource) => {
    const { result } = await quoteWith(SAMPLE, {
      live: () => jsonResponse({ accepts: [accept(resource)] }, 402),
    });

    expect(result).toMatchObject({ ok: true, reasons: [], catalogMatch: 'exact' });
  });

  it('a listing with a forwarder outside the built-in list: its own URL is payable, its rule admits nothing', async () => {
    const items = [ruleItem(SAMPLE, RULE, { forwarder: UNKNOWN_FORWARDER })];
    const live = (url: string) => jsonResponse({ accepts: [accept(url, { forwarder: UNKNOWN_FORWARDER })] }, 402);

    const exact = await quoteWith(SAMPLE, { items, live });
    const pattern = await quoteWith(JOB, { items, live });

    expect(exact.result).toMatchObject({ ok: true, reasons: [], catalogMatch: 'exact' });
    // 型では払えない掲載なので、売り手に届く前に断る。
    expect(pattern.result).toMatchObject({ ok: false, status: 0, reasons: ['host_not_allowed'] });
    expect('catalogMatch' in pattern.result).toBe(false);
    expect(pattern.targets).toEqual([]);
  });

  it('a live forwarder outside the built-in list is refused for a rule match', async () => {
    const { result } = await quoteWith(JOB, {
      live: (url) => jsonResponse({ accepts: [accept(url, { forwarder: UNKNOWN_FORWARDER })] }, 402),
    });

    expect(result.ok).toBe(false);
    expect(result.reasons).toEqual(expect.arrayContaining(['catalog_accept_mismatch', 'invalid_openpay_forwarder']));
    expect(result.catalogMatch).toBe('pattern');
  });

  it('pay() does not sign for a rule match with an unknown forwarder', async () => {
    const sdk = await loadSdk();
    const h = harness({
      live: (url, init) => {
        if (new Headers(init?.headers).get('x-payment') !== null) {
          throw new Error('nothing may be signed for an unknown forwarder');
        }
        return jsonResponse({ accepts: [accept(url, { forwarder: UNKNOWN_FORWARDER })] }, 402);
      },
    });
    const signer = watchedSigner(sdk);
    const client = sdk.createOpenPayClient({ ...h.options, signer });

    const result = await client.pay(JOB, { maxTotalJpyc: '3' });

    expect(result.reasons).toContain('invalid_openpay_forwarder');
    expect(h.targets).toEqual([JOB]);
    expect(client.session.spentJpyc).toBe('0');
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });

  it('maxTotalJpyc and the per-call cap apply to a rule match as to any payment', async () => {
    const sdk = await loadSdk();
    const h = harness();
    const client = sdk.createOpenPayClient({ ...h.options, privateKey: PRIVATE_KEY });

    const tooLow = await client.pay(JOB, { maxTotalJpyc: '2' });
    const missing = await client.pay(JOB, {} as { maxTotalJpyc: string });

    expect(tooLow.reasons).toContain('total_exceeds_max_total');
    expect(missing.reasons).toContain('max_total_required');
  });
});

describe('path rule: overlap', () => {
  it('a URL that is both an exact listing and inside a rule uses the exact listing', async () => {
    // 同じ型の中の URL が、別の価格で単独の掲載にもなっている。
    const items = [ruleItem(), { resource: JOB, accepts: [accept(JOB, { merchantValue: 5n * JPYC })] }];

    const exactTerms = await quoteWith(JOB, {
      items,
      live: (url) => jsonResponse({ accepts: [accept(url, { merchantValue: 5n * JPYC })] }, 402),
    });
    const ruleTerms = await quoteWith(JOB, { items });

    expect(exactTerms.result).toMatchObject({ ok: true, priceJpyc: '5', catalogMatch: 'exact' });
    expect(ruleTerms.result.reasons).toContain('catalog_accept_mismatch');
    expect(ruleTerms.result.catalogMatch).toBe('exact');
  });

  it('a URL inside two rules is unlisted and is not fetched', async () => {
    const second = `${ORIGIN}${PREFIX}job_SECOND0000000000000000`;
    const items = [ruleItem(), { ...ruleItem(second), id: 'r_second' }];

    const { result, targets } = await quoteWith(JOB, { items });
    const first = await quoteWith(SAMPLE, { items });

    expect(result.reasons).toContain('host_not_allowed');
    expect(targets).toEqual([]);
    // それぞれの代表 URL は完全一致で今までどおり買える。
    expect(first.result).toMatchObject({ ok: true, catalogMatch: 'exact' });
  });

  it('rules with different identifier prefixes under one path do not overlap', async () => {
    const other = { prefix: PREFIX, idPrefix: 'run_', idLength: 22 };
    const otherSample = `${ORIGIN}${PREFIX}run_SAMPLE0000000000000000`;
    const items = [ruleItem(), ruleItem(otherSample, other, { merchantValue: 5n * JPYC })];

    const job = await quoteWith(JOB, { items });
    const run = await quoteWith(`${ORIGIN}${PREFIX}run_Ab_dEf-hIjKlMnOpQrStUv`, {
      items,
      live: (url) => jsonResponse({ accepts: [accept(url, { merchantValue: 5n * JPYC })] }, 402),
    });

    expect(job.result).toMatchObject({ ok: true, priceJpyc: '2', catalogMatch: 'pattern' });
    expect(run.result).toMatchObject({ ok: true, priceJpyc: '5', catalogMatch: 'pattern' });
  });
});

describe('path rule: the 200-rule cap', () => {
  function manyItems(count: number) {
    return Array.from({ length: count }, (_unused, index) => {
      const prefix = `/pay/sku-${index}/`;
      return ruleItem(`${ORIGIN}${prefix}job_SAMPLE0000000000000000`, { prefix, idPrefix: 'job_', idLength: 22 });
    });
  }
  const jobOf = (index: number) => `${ORIGIN}/pay/sku-${index}/job_Ab_dEf-hIjKlMnOpQrStUv`;

  it('200 rules are all used', async () => {
    const sdk = await loadSdk();
    const items = manyItems(sdk.MAX_CATALOG_PATTERNS);
    expect(sdk.MAX_CATALOG_PATTERNS).toBe(200);

    const { listings } = await listingsFor(items);
    const first = await quoteWith(jobOf(0), { items });
    const last = await quoteWith(jobOf(199), { items });

    expect(patternsOf(listings)).toHaveLength(200);
    expect(first.result).toMatchObject({ ok: true, catalogMatch: 'pattern' });
    expect(last.result).toMatchObject({ ok: true, catalogMatch: 'pattern' });
  });

  it('201 rules: no rule is used, every exact listing stays', async () => {
    const items = manyItems(201);

    const { listings } = await listingsFor(items);
    const job = await quoteWith(jobOf(0), { items });
    const sample = await quoteWith(`${ORIGIN}/pay/sku-200/job_SAMPLE0000000000000000`, { items });

    expect(patternsOf(listings)).toEqual([]);
    expect(listings.size).toBe(201);
    expect(job.result.reasons).toContain('host_not_allowed');
    expect(job.targets).toEqual([]);
    expect(sample.result).toMatchObject({ ok: true, catalogMatch: 'exact' });
  });

  it('a duplicated listing URL costs only its own rule: 199 rules and one URL listed twice leave 199', async () => {
    const duplicated = ruleItem(`${ORIGIN}/pay/twice/job_SAMPLE0000000000000000`, { prefix: '/pay/twice/', idPrefix: 'job_', idLength: 22 });
    const items = [...manyItems(199), duplicated, duplicated];

    const { listings } = await listingsFor(items);
    const job = await quoteWith(jobOf(0), { items });
    const twice = await quoteWith(`${ORIGIN}/pay/twice/job_Ab_dEf-hIjKlMnOpQrStUv`, { items });

    expect(patternsOf(listings)).toHaveLength(199);
    expect(job.result).toMatchObject({ ok: true, catalogMatch: 'pattern' });
    expect(twice.result.reasons).toContain('host_not_allowed');
    expect(twice.targets).toEqual([]);
  });

  it('the cap counts what is left after duplicates: 200 rules beside a duplicated URL are used, 201 are not', async () => {
    const duplicated = ruleItem(`${ORIGIN}/pay/twice/job_SAMPLE0000000000000000`, { prefix: '/pay/twice/', idPrefix: 'job_', idLength: 22 });

    const atCap = await listingsFor([...manyItems(200), duplicated, duplicated]);
    const overCap = await listingsFor([...manyItems(201), duplicated, duplicated]);

    expect(patternsOf(atCap.listings)).toHaveLength(200);
    expect(patternsOf(overCap.listings)).toEqual([]);
  });

  it('only usable rules count toward the cap', async () => {
    const broken = Array.from({ length: 50 }, (_unused, index) =>
      ruleItem(`${ORIGIN}/broken/${index}`, { prefix: '/broken', idPrefix: '', idLength: 22 }),
    );
    const { listings } = await listingsFor([...manyItems(200), ...broken]);

    expect(patternsOf(listings)).toHaveLength(200);
    expect(listings.size).toBe(250);
  });
});

describe('path rule: settings', () => {
  it('CATALOG_TRUST off disables rules too, without any request', async () => {
    const { result, fetchImpl } = await quoteWith(JOB, {}, { catalogTrust: false });

    expect(result.reasons).toContain('host_not_allowed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('catalogPatternTrust: false keeps exact matching only', async () => {
    const job = await quoteWith(JOB, {}, { catalogPatternTrust: false });
    const sample = await quoteWith(SAMPLE, {}, { catalogPatternTrust: false });

    expect(job.result.reasons).toContain('host_not_allowed');
    expect(job.targets).toEqual([]);
    expect(job.catalogFetches()).toBe(1);
    expect(sample.result).toMatchObject({ ok: true, catalogMatch: 'exact' });
  });

  it('reads CATALOG_PATTERN_TRUST like CATALOG_TRUST and validates the option', async () => {
    const sdk = await loadSdk();

    expect(sdk.DEFAULT_CATALOG_PATTERN_TRUST).toBe(true);
    expect(sdk.readMoneyConfig({}).catalogPatternTrust).toBe(true);
    expect(sdk.readMoneyConfig({ CATALOG_PATTERN_TRUST: '' }).catalogPatternTrust).toBe(true);
    expect(sdk.readMoneyConfig({ CATALOG_PATTERN_TRUST: 'true' }).catalogPatternTrust).toBe(true);
    expect(sdk.readMoneyConfig({ CATALOG_PATTERN_TRUST: 'false' }).catalogPatternTrust).toBe(false);
    // 'true' 以外は OFF (CATALOG_TRUST と同じ読み方 = 書き間違いは狭い側に倒れる)。
    expect(sdk.readMoneyConfig({ CATALOG_PATTERN_TRUST: '1' }).catalogPatternTrust).toBe(false);
    expect(sdk.parseClientOptions({}).catalogPatternTrust).toBe(true);
    expect(sdk.parseClientOptions({ catalogPatternTrust: false }).catalogPatternTrust).toBe(false);
    expect(() => sdk.parseClientOptions({ catalogPatternTrust: 'false' })).toThrow(
      'catalogPatternTrust must be a boolean',
    );
  });

  it('an ALLOWED_HOSTS host is not checked against the catalog, with or without a rule', async () => {
    const { result, targets, catalogFetches } = await quoteWith(
      `${JOB}?x=1`,
      {},
      { allowedHosts: 'seller.example' },
    );

    expect(result).toMatchObject({ ok: true, reasons: [] });
    expect('catalogMatch' in result).toBe(false);
    expect(targets).toEqual([`${JOB}?x=1`]);
    expect(catalogFetches()).toBe(0);
  });
});

describe('path rule: public primitives with hand-built input', () => {
  async function setup() {
    const sdk = await loadSdk();
    const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL });
    const guard = (url: string, catalogListings: unknown, overrides: Record<string, unknown> = {}) =>
      sdk.evaluatePaymentGuards({ url, accept: accept(url), config, catalogListings, ...overrides });
    return { sdk, config, guard };
  }
  const entry = (overrides: Record<string, unknown> = {}) => ({
    origin: ORIGIN,
    ...RULE,
    resource: SAMPLE,
    ...overrides,
  });
  function withPatterns(patterns: unknown, listed: unknown = accept(SAMPLE)) {
    const map: Listings = new Map([[SAMPLE, listed]]);
    map.patterns = patterns;
    return map;
  }

  it('a hand-built Map without patterns matches exact URLs only', async () => {
    const { guard } = await setup();
    const map = new Map([[SAMPLE, accept(SAMPLE)]]);

    expect(guard(SAMPLE, map)).toMatchObject({ ok: true, catalogMatch: 'exact' });
    expect(guard(JOB, map).reasons).toContain('host_not_allowed');
  });

  it('a well-formed hand-built pattern is honoured', async () => {
    const { guard } = await setup();

    expect(guard(JOB, withPatterns([entry()]))).toMatchObject({ ok: true, catalogMatch: 'pattern' });
  });

  it.each([
    ['not an array', 'patterns'],
    ['an object', { 0: { origin: ORIGIN, ...RULE, resource: SAMPLE }, length: 1 }],
    ['null entries', [null, undefined, 1, 'x']],
    ['an entry without origin', [entry({ origin: undefined })]],
    ['an entry with a non-string origin', [entry({ origin: new URL(ORIGIN) })]],
    ['an entry with an http origin', [entry({ origin: 'http://seller.example' })]],
    ['an entry whose prefix has no trailing slash', [entry({ prefix: '/api/v1/pay/web-diff-1' })]],
    ['an entry whose prefix is a parent path', [entry({ prefix: '/api/v1/pay/', idPrefix: '', idLength: 5 })]],
    ['an entry with a short identifier', [entry({ idLength: 15 })]],
    ['an entry with a string identifier length', [entry({ idLength: '22' })]],
    ['an entry with an IP address origin', [entry({ origin: 'https://93.184.216.34' })]],
    ['an entry without resource', [{ origin: ORIGIN, ...RULE }]],
    ['an entry with a non-string resource', [entry({ resource: new URL(SAMPLE) })]],
    ['an entry whose resource is outside its own rule', [entry({ resource: `${ORIGIN}/api/paid/other` })]],
    ['an entry whose resource is on another origin', [entry({ resource: SAMPLE.replace('seller.example', 'other.example') })]],
    ['an entry whose resource is not in the Map', [entry({ resource: OTHER_JOB })]],
    // 知らない項目は、型を狭める指定かもしれない。捨てて広く通さない。
    ['an entry with an unknown field', [entry({ onlyOnWeekdays: true })]],
    ['an entry that carries its own accept', [entry({ accept: accept(SAMPLE) })]],
    ['an array entry', [[ORIGIN, RULE.prefix, RULE.idPrefix, RULE.idLength, SAMPLE]]],
    ['two entries that both fit', [entry(), entry()]],
  ])('hand-built patterns that are %s admit nothing', async (_label, patterns) => {
    const { guard } = await setup();

    const result = guard(JOB, withPatterns(patterns));

    expect(result.reasons).toContain('host_not_allowed');
    expect('catalogMatch' in result).toBe(false);
  });

  it('an entry whose listing URL is in the Map but outside its own rule admits nothing', async () => {
    const { guard } = await setup();
    const outside = `${ORIGIN}/api/paid/other`;
    const map: Listings = new Map([[outside, accept(outside)]]);
    map.patterns = [entry({ resource: outside })];

    expect(guard(JOB, map).reasons).toContain('host_not_allowed');
    expect(guard(outside, map)).toMatchObject({ ok: true, catalogMatch: 'exact' });
  });

  it('more than 200 hand-built patterns admit nothing; exactly 200 do', async () => {
    const { guard } = await setup();
    // ほかの掲載の型 (それぞれ別の URL を名乗る)。同じ URL を名乗る項目が 2 つあると、その URL の型は無効になる。
    const filler = (count: number) =>
      Array.from({ length: count }, (_unused, index) =>
        entry({ prefix: `/other/${index}/`, resource: `${ORIGIN}/other/${index}/job_SAMPLE0000000000000000` }));

    expect(guard(JOB, withPatterns([entry(), ...filler(199)]))).toMatchObject({ ok: true, catalogMatch: 'pattern' });
    expect(guard(JOB, withPatterns([entry(), ...filler(200)])).reasons).toContain('host_not_allowed');
  });

  it('a config without catalogPatternTrust honours rules; false and catalogTrust: false do not', async () => {
    const { sdk, config } = await setup();
    const map = withPatterns([entry()]);
    const { catalogPatternTrust: _dropped, ...legacyConfig } = config;
    const run = (cfg: GuardConfig) =>
      sdk.evaluatePaymentGuards({ url: JOB, accept: accept(JOB), config: cfg, catalogListings: map });

    expect(run(legacyConfig)).toMatchObject({ ok: true, catalogMatch: 'pattern' });
    expect(run({ ...config, catalogPatternTrust: false }).reasons).toContain('host_not_allowed');
    expect(run({ ...config, catalogTrust: false }).reasons).toContain('host_not_allowed');
  });

  it('findCatalogListing: exact first, rules only with allowPattern, nothing without catalog trust', async () => {
    const { sdk, config } = await setup();
    const map = withPatterns([entry()]);
    const find = (url: string, options?: { allowPattern?: boolean }, cfg: GuardConfig = config, listings: unknown = map) =>
      sdk.findCatalogListing(url, new URL(url), cfg, listings, options);

    expect(find(SAMPLE)).toEqual({ accept: accept(SAMPLE), via: 'exact' });
    expect(find(SAMPLE, { allowPattern: true })).toEqual({ accept: accept(SAMPLE), via: 'exact' });
    expect(find(JOB)).toBeNull();
    expect(find(JOB, { allowPattern: false })).toBeNull();
    expect(find(JOB, { allowPattern: true })).toEqual({ accept: accept(SAMPLE), via: 'pattern' });
    expect(find(`${JOB}?x=1`, { allowPattern: true })).toBeNull();
    expect(find(JOB, { allowPattern: true }, { ...config, catalogTrust: false })).toBeNull();
    expect(find(JOB, { allowPattern: true }, config, null)).toBeNull();
    expect(find(JOB, { allowPattern: true }, config, { patterns: [entry()] })).toBeNull();
  });

  it('an allowed host does not consult rules: an unknown forwarder there is still refused', async () => {
    const { sdk, config } = await setup();
    const map = withPatterns([entry()], accept(SAMPLE, { forwarder: UNKNOWN_FORWARDER }));

    const result = sdk.evaluatePaymentGuards({
      url: JOB,
      accept: accept(JOB, { forwarder: UNKNOWN_FORWARDER }),
      config: { ...config, allowedHosts: ['seller.example'] },
      catalogListings: map,
    });

    expect(result.reasons).toEqual(['invalid_openpay_forwarder']);
    expect('catalogMatch' in result).toBe(false);
  });
});

describe('path rule: property — a match is always exactly origin + prefix + idPrefix + fixed-length id', () => {
  // 再現できる乱数 (mulberry32)。
  function rng(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  const NOISE = ['?', '#', '/', '.', '..', '%2F', '%2e', '%00', '\\', ':', '@', ' ', '\t', '\n', '~', '+', ';', '=', '&', 'é', '\u0000', '://', ':443', 'job_', 'x'];

  it('holds for 20,000 generated URLs, and every well-formed URL matches', async () => {
    const sdk = await loadSdk();
    const random = rng(20261209);
    const pick = <T,>(values: readonly T[]) => values[Math.floor(random() * values.length)];
    const pattern = { origin: ORIGIN, ...RULE };
    const exact = new RegExp(`^[A-Za-z0-9_-]{${RULE.idLength}}$`);
    const wellFormed = () =>
      `${ORIGIN}${PREFIX}job_${Array.from({ length: RULE.idLength }, () => pick([...ID_ALPHABET])).join('')}`;
    let matched = 0;
    let rejected = 0;

    for (let round = 0; round < 20_000; round += 1) {
      let candidate = wellFormed();
      const edits = Math.floor(random() * 4);
      for (let edit = 0; edit < edits; edit += 1) {
        const at = Math.floor(random() * (candidate.length + 1));
        const mode = random();
        if (mode < 0.4) candidate = candidate.slice(0, at) + pick(NOISE) + candidate.slice(at);
        else if (mode < 0.7) candidate = candidate.slice(0, at) + candidate.slice(at + 1);
        else if (mode < 0.9) candidate = candidate.slice(0, at) + pick([...ID_ALPHABET]) + candidate.slice(at + 1);
        else candidate = candidate.slice(0, at) + candidate.slice(at).toUpperCase();
      }
      let parsed: URL | null = null;
      try {
        parsed = new URL(candidate);
      } catch {
        parsed = null;
      }
      const result = parsed !== null && sdk.matchPathRule(candidate, parsed, pattern);
      const head = `${ORIGIN}${PREFIX}job_`;
      const expected = candidate.startsWith(head) && exact.test(candidate.slice(head.length));
      expect(result, JSON.stringify(candidate)).toBe(expected);
      if (result) matched += 1;
      else rejected += 1;
    }
    // どちらの結果も十分に踏んでいる (生成が片寄って空回りしていない)。
    expect(matched).toBeGreaterThan(2_000);
    expect(rejected).toBeGreaterThan(2_000);
  });
});

// ここから下は、公開の部品 (createPaymentExecutor + 自前の resolver) で Map を渡す利用者の経路。
// 署名の呼び出しを数える signer (秘密鍵はテスト用の固定値)。「署名しない」は、送信が無いことだけでなく、
// 署名そのものが呼ばれないことで確かめる (署名してから断っても、送信の観測だけでは通ってしまう)。
function watchedSigner(sdk: SdkModule) {
  const base = sdk.createSignerFromOptions({ privateKey: PRIVATE_KEY });
  return { address: base.address, signTypedData: vi.fn((typedData: unknown) => base.signTypedData(typedData)) };
}

async function executorWith({
  live,
  signer,
}: {
  live?: (url: string, init?: RequestInit) => Response;
  signer?: (base: Signer, listings: Listings) => Signer;
} = {}) {
  const sdk = await loadSdk();
  const h = harness({ live });
  const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL, privateKey: PRIVATE_KEY });
  const listings = await sdk.resolveCatalogListings({ config, fetchImpl: h.fetchImpl, lookup: h.options.lookup });
  if (listings === null) throw new Error('catalog did not resolve');
  const session = sdk.createPaymentSession();
  const base = sdk.createSignerFromOptions({ privateKey: PRIVATE_KEY });
  // この Map を、利用者が絞り込んだり差し替えたりする。
  let current: Listings = listings;
  const executor = sdk.createPaymentExecutor({
    config,
    session,
    signer: signer ? signer(base, listings) : base,
    fetchImpl: h.fetchImpl,
    lookup: h.options.lookup,
    resolveCatalogListings: async () => current,
  });
  return { sdk, h, listings, session, executor, use: (next: Listings) => { current = next; } };
}

describe('path rule: a listing removed from the catalog Map takes its rule with it', () => {
  it('baseline: the resolver Map admits the job URL through the rule', async () => {
    const { executor, h } = await executorWith();

    expect(await executor.quote(JOB)).toMatchObject({ ok: true, catalogMatch: 'pattern' });
    expect(h.targets).toEqual([JOB]);
  });

  it.each([
    ['delete() of the listing URL', (listings: Listings) => { listings.delete(SAMPLE); return listings; }],
    ['clear()', (listings: Listings) => { listings.clear(); return listings; }],
    ['a filtered copy that keeps the patterns', (listings: Listings) => {
      const copy: Listings = new Map([...listings].filter(([url]) => url !== SAMPLE));
      copy.patterns = listings.patterns;
      return copy;
    }],
  ])('after %s, quote and pay refuse the job URL without any request to the seller', async (_label, remove) => {
    const { executor, h, listings, session, use } = await executorWith();
    use(remove(listings));

    const quoted = await executor.quote(JOB);
    const paid = await executor.pay(JOB, { maxTotalJpyc: '3' });
    const sample = await executor.quote(SAMPLE);

    for (const result of [quoted, paid, sample]) {
      expect(result).toMatchObject({ ok: false, status: 0, reasons: ['host_not_allowed'] });
      expect('catalogMatch' in result).toBe(false);
    }
    expect(h.targets).toEqual([]);
    expect(session.spentAtomic).toBe(0n);
  });

  it('removing another listing leaves the rule in place', async () => {
    const sdk = await loadSdk();
    const other = 'https://other.example/a';
    const { listings } = await listingsFor([ruleItem(), { resource: other, accepts: [accept(other)] }]);
    const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL });
    listings.delete(other);

    expect(sdk.findCatalogListing(JOB, new URL(JOB), config, listings, { allowPattern: true })).toEqual({
      accept: accept(SAMPLE),
      via: 'pattern',
    });
  });

  it('the terms are the ones the Map holds now, not the ones the rule was built with', async () => {
    const { executor, listings } = await executorWith();
    listings.set(SAMPLE, accept(SAMPLE, { merchantValue: 5n * JPYC }));

    // 売り手は元の 2 JPYC の条件を返す。Map の今の掲載 (5 JPYC) と食い違う。
    const result = await executor.quote(JOB);

    expect(result.reasons).toContain('catalog_accept_mismatch');
    expect(result.catalogMatch).toBe('pattern');
  });

  it('of two rules that fit, the one whose listing was removed no longer counts', async () => {
    const sdk = await loadSdk();
    const second = `${ORIGIN}${PREFIX}job_SECOND0000000000000000`;
    const { listings } = await listingsFor([ruleItem(), ruleItem(second)]);
    const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL });
    const find = () => sdk.findCatalogListing(JOB, new URL(JOB), config, listings, { allowPattern: true });

    expect(find()).toBeNull();
    listings.delete(second);
    expect(find()).toEqual({ accept: accept(SAMPLE), via: 'pattern' });
  });

  it('pay(): a listing removed while signing fails the re-check after the signature, and nothing is sent', async () => {
    const payments: string[] = [];
    let signed = 0;
    const { executor, h, session } = await executorWith({
      live: (url, init) => {
        const payment = new Headers(init?.headers).get('x-payment');
        if (payment === null) return jsonResponse({ accepts: [accept(url)] }, 402);
        payments.push(payment);
        return jsonResponse({ diff: 'ok' }, 200);
      },
      signer: (base, listings) => ({
        address: base.address,
        signTypedData: async (typedData) => {
          const signature = await base.signTypedData(typedData);
          signed += 1;
          // 署名の最中に、利用者が掲載を取り下げた。
          listings.delete(SAMPLE);
          return signature;
        },
      }),
    });

    const result = await executor.pay(JOB, { maxTotalJpyc: '3' });

    expect(signed).toBe(1);
    // 売り手には型で到達済みなので、断る応答にも、GET のときの通し方を残す。
    expect(result).toMatchObject({ ok: false, status: 402, reasons: ['host_not_allowed'], catalogMatch: 'pattern' });
    expect(payments).toEqual([]);
    expect(h.targets).toEqual([JOB]);
    expect(session.spentAtomic).toBe(0n);
  });

  it('quote() and pay(): a listing removed while the seller answers is refused before signing, and the result still says pattern', async () => {
    const ref: { listings: Listings | null } = { listings: null };
    let signed = 0;
    const { executor, h, listings, session, use: swapListings } = await executorWith({
      live: (url) => {
        // 売り手の応答を待つ間に、利用者が掲載を取り下げた。
        ref.listings?.delete(SAMPLE);
        return jsonResponse({ accepts: [accept(url)] }, 402);
      },
      signer: (base) => ({
        address: base.address,
        signTypedData: async (typedData) => {
          signed += 1;
          return base.signTypedData(typedData);
        },
      }),
    });
    const restore = () => {
      const fresh: Listings = new Map(listings);
      fresh.set(SAMPLE, accept(SAMPLE));
      fresh.patterns = listings.patterns;
      swapListings(fresh);
      ref.listings = fresh;
    };

    restore();
    const quoted = await executor.quote(JOB);
    restore();
    const paid = await executor.pay(JOB, { maxTotalJpyc: '3' });

    for (const result of [quoted, paid]) {
      expect(result).toMatchObject({ ok: false, status: 402, reasons: ['host_not_allowed'], catalogMatch: 'pattern' });
    }
    expect(h.targets).toEqual([JOB, JOB]);
    expect(signed).toBe(0);
    expect(session.spentAtomic).toBe(0n);
  });

  it('a refusal keeps the GET-time catalogMatch when an exact listing for the URL appears after the GET', async () => {
    const ref: { listings: Listings | null } = { listings: null };
    const { executor, h, listings } = await executorWith({
      live: (url) => {
        // 売り手の応答を待つ間に、この URL そのものの掲載 (別の受取先) が Map に足された。
        ref.listings?.set(JOB, accept(JOB, { merchant: ATTACKER }));
        return jsonResponse({ accepts: [accept(url)] }, 402);
      },
    });
    ref.listings = listings;

    const quoted = await executor.quote(JOB);
    listings.delete(JOB);
    const paid = await executor.pay(JOB, { maxTotalJpyc: '3' });

    // 断ったのは完全一致の掲載との照合だが、売り手に届いた GET は型で通したもの。
    for (const result of [quoted, paid]) {
      expect(result).toMatchObject({ ok: false, status: 402, reasons: ['catalog_accept_mismatch'], catalogMatch: 'pattern' });
    }
    expect(h.targets).toEqual([JOB, JOB]);
  });

  it('a refusal for another reason keeps the catalogMatch of the guard that refused', async () => {
    const { executor } = await executorWith({
      live: (url) => jsonResponse({ accepts: [accept(url, { merchant: ATTACKER })] }, 402),
    });

    const refused = await executor.pay(JOB, { maxTotalJpyc: '3' });

    expect(refused).toMatchObject({ ok: false, reasons: ['catalog_accept_mismatch'], catalogMatch: 'pattern' });
  });
});

// カタログが同じ URL を 2 回載せているとき。Map は後の項目の条件を持つので、型をその URL に結ぶと、
// 審査された項目の型で、別の項目の受取先に払うことになる。その URL の型は無いものとして扱う。
describe('path rule: a listing URL that the catalog names more than once has no rule', () => {
  const plain = (overrides: AcceptOverrides = {}) => ({ id: 'r_plain', resource: SAMPLE, accepts: [accept(SAMPLE, overrides)] });
  const otherSample = `${ORIGIN}/api/v1/pay/web-diff-4/job_SAMPLE0000000000000000`;
  const otherJob = `${ORIGIN}/api/v1/pay/web-diff-4/job_Ab_dEf-hIjKlMnOpQrStUv`;
  const otherRule = { ...RULE, prefix: '/api/v1/pay/web-diff-4/' };

  it.each<[string, unknown[]]>([
    ['the rule first, then a listing without a rule (another recipient)', [ruleItem(), plain({ merchant: ATTACKER })]],
    ['a listing without a rule first, then the rule', [plain({ merchant: ATTACKER }), ruleItem()]],
    ['the same rule twice', [ruleItem(), ruleItem()]],
    ['two different rules for one URL', [ruleItem(), ruleItem(SAMPLE, { ...RULE, idPrefix: 'job_S' , idLength: 21 })]],
    ['the rule, then the same URL in another spelling', [ruleItem(), { resource: SAMPLE.replace('seller.example', 'SELLER.example'), accepts: [accept(SAMPLE, { merchant: ATTACKER })] }]],
    ['the rule, then the same URL without accepts', [ruleItem(), { resource: SAMPLE, accepts: [] }]],
    ['the same URL without accepts, then the rule', [{ resource: SAMPLE }, ruleItem()]],
    ['the rule between two other items for the URL', [plain(), ruleItem(), plain({ merchant: ATTACKER })]],
  ])('%s: the job URL is refused before any request', async (_label, items) => {
    // 売り手は、後の項目の条件 (別の受取先) どおりの 402 を返す用意がある。それでも GET しない。
    const live = (url: string) => jsonResponse({ accepts: [accept(url, { merchant: ATTACKER })] }, 402);

    const job = await quoteWith(JOB, { items, live });
    const { listings } = await listingsFor(items);

    expect(job.result).toMatchObject({ ok: false, status: 0, reasons: ['host_not_allowed'] });
    expect('catalogMatch' in job.result).toBe(false);
    expect(job.targets).toEqual([]);
    expect(patternsOf(listings)).toEqual([]);
  });

  it('pay() does not sign for the job URL', async () => {
    const sdk = await loadSdk();
    const h = harness({
      items: [ruleItem(), plain({ merchant: ATTACKER })],
      live: (url) => jsonResponse({ accepts: [accept(url, { merchant: ATTACKER })] }, 402),
    });
    const signer = watchedSigner(sdk);
    const client = sdk.createOpenPayClient({ ...h.options, signer });

    const paid = await client.pay(JOB, { maxTotalJpyc: '3' });

    expect(paid).toMatchObject({ ok: false, status: 0, reasons: ['host_not_allowed'] });
    expect(h.targets).toEqual([]);
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });

  it.each<[string, unknown[], string]>([
    ['the rule first', [ruleItem(), plain({ merchant: ATTACKER })], ATTACKER],
    ['the rule last', [plain({ merchant: ATTACKER }), ruleItem()], MERCHANT],
  ])('exact matching is as before (%s): the listing URL uses the terms of the later item', async (_label, items, merchant) => {
    const { listings } = await listingsFor(items);
    const live = (url: string) => jsonResponse({ accepts: [accept(url, { merchant })] }, 402);

    const sample = await quoteWith(SAMPLE, { items, live });

    expect([...listings.keys()]).toEqual([SAMPLE]);
    expect(listings.get(SAMPLE)).toEqual(accept(SAMPLE, { merchant }));
    expect(sample.result).toMatchObject({ ok: true, status: 402, catalogMatch: 'exact' });
    expect(sample.targets).toEqual([SAMPLE]);
  });

  it('the rule of another listing in the same catalog is still used', async () => {
    const items = [ruleItem(), plain({ merchant: ATTACKER }), ruleItem(otherSample, otherRule)];

    const { listings } = await listingsFor(items);
    const other = await quoteWith(otherJob, { items });

    expect(patternsOf(listings).map((pattern) => pattern.resource)).toEqual([otherSample]);
    expect(other.result).toMatchObject({ ok: true, catalogMatch: 'pattern' });
    expect(other.targets).toEqual([otherJob]);
  });

  it('a hand-built Map: two entries that name one listing URL admit nothing, also where only one of them fits', async () => {
    const sdk = await loadSdk();
    const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL });
    const good = { origin: ORIGIN, ...RULE, resource: SAMPLE };
    const narrow = { ...good, idPrefix: 'job_S', idLength: 21 };
    const map: Listings = new Map([[SAMPLE, accept(SAMPLE)]]);
    const find = (url: string) => sdk.findCatalogListing(url, new URL(url), config, map, { allowPattern: true });

    map.patterns = [good];
    expect(find(JOB)).toMatchObject({ via: 'pattern' });

    // JOB は 1 つ目の型にだけ合う。それでも、同じ掲載を名乗る項目が 2 つあるので使わない。
    map.patterns = [good, narrow];
    expect(find(JOB)).toBeNull();
    expect(find(SAMPLE)).toMatchObject({ via: 'exact' });
  });

  // もう片方が、それ自体は使われない項目でも同じ。Map の条件がどちらの項目のためのものか、ここからは分からない。
  it.each<[string, unknown]>([
    ['an entry with an unknown field', { origin: ORIGIN, ...RULE, resource: SAMPLE, note: 'x' }],
    ['an entry with its own accept', { origin: ORIGIN, ...RULE, resource: SAMPLE, accept: accept(SAMPLE, { merchant: ATTACKER }) }],
    ['an entry with a malformed rule', { origin: ORIGIN, ...RULE, idLength: 15, resource: SAMPLE }],
    ['an entry whose rule does not cover the URL', { origin: ORIGIN, ...RULE, prefix: '/elsewhere/', resource: SAMPLE }],
    ['an entry without a rule at all', { resource: SAMPLE }],
    ['an entry on another origin', { origin: 'https://other.example', ...RULE, resource: SAMPLE }],
    ['an entry that spells the URL with an upper-case host', { origin: ORIGIN, ...RULE, resource: SAMPLE.replace('seller.example', 'SELLER.example') }],
    ['an entry that spells the URL with the default port', { origin: ORIGIN, ...RULE, resource: SAMPLE.replace('seller.example', 'seller.example:443') }],
  ])('a hand-built Map: the rule beside %s for the same listing URL admits nothing, in either order', async (_label, other) => {
    const sdk = await loadSdk();
    const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL });
    const good = { origin: ORIGIN, ...RULE, resource: SAMPLE };
    const map: Listings = new Map([[SAMPLE, accept(SAMPLE)]]);
    const find = (url: string) => sdk.findCatalogListing(url, new URL(url), config, map, { allowPattern: true });

    for (const patterns of [[good, other], [other, good]]) {
      map.patterns = patterns;
      expect(find(JOB)).toBeNull();
      expect(find(SAMPLE)).toMatchObject({ via: 'exact' });
    }
  });

  it('a hand-built Map: entries that name no URL, or another one, do not count', async () => {
    const sdk = await loadSdk();
    const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL });
    const good = { origin: ORIGIN, ...RULE, resource: SAMPLE };
    const map: Listings = new Map([[SAMPLE, accept(SAMPLE)]]);

    map.patterns = [null, 'x', { origin: ORIGIN, ...RULE }, { origin: ORIGIN, ...RULE, resource: 42 }, { ...good, resource: OTHER_JOB, note: 'x' }, good];
    expect(sdk.findCatalogListing(JOB, new URL(JOB), config, map, { allowPattern: true })).toMatchObject({ via: 'pattern' });
  });
});

// 日次の上限が有効だと、署名のあとの最後の照合と送信の間に、日次の予約 (store の await) が入る。その間に掲載が
// 取り下げられたら、署名つきのリクエストを送らない。
describe('path rule: a listing withdrawn while the daily reservation is awaited', () => {
  const NOW = new Date('2026-07-17T12:00:00.000Z');
  const DAY_KEY_SUFFIX = ':2026-07-17';

  async function dailyExecutor({
    duringReserve,
    maxSessionJpyc = '3',
  }: {
    duringReserve: (listings: Listings) => void;
    maxSessionJpyc?: string;
  }) {
    const sdk = await loadSdk();
    const payments: string[] = [];
    const h = harness({
      live: (url, init) => {
        const payment = new Headers(init?.headers).get('x-payment');
        if (payment === null) return jsonResponse({ accepts: [accept(url)] }, 402);
        payments.push(url);
        return jsonResponse({ diff: 'ok' }, 200);
      },
    });
    const config = sdk.parseClientOptions({
      discoveryUrl: CATALOG_URL,
      privateKey: PRIVATE_KEY,
      maxDailyJpyc: '10',
      maxSessionJpyc,
    });
    const listings = await sdk.resolveCatalogListings({ config, fetchImpl: h.fetchImpl, lookup: h.options.lookup });
    if (listings === null) throw new Error('catalog did not resolve');
    const values = new Map<string, string>();
    const hooks = { duringReserve };
    const store = {
      load: async (key: string) => values.get(key) ?? '0',
      reserve: async (key: string, amountAtomic: string, limitAtomic: string) => {
        const next = BigInt(values.get(key) ?? '0') + BigInt(amountAtomic);
        if (next > BigInt(limitAtomic)) return { ok: false as const, reason: 'limit_exceeded' as const };
        values.set(key, next.toString());
        // 予約を書いている間に、利用者が共有の Map を変えた。
        hooks.duringReserve(listings);
        return { ok: true as const, totalAtomic: next.toString() };
      },
      confirm: async () => true,
      save: async (key: string, atomicString: string) => { values.set(key, atomicString); },
    };
    const session = sdk.createPaymentSession();
    const executor = sdk.createPaymentExecutor({
      config,
      session,
      signer: sdk.createSignerFromOptions({ privateKey: PRIVATE_KEY }),
      spendStore: store,
      fetchImpl: h.fetchImpl,
      lookup: h.options.lookup,
      now: () => NOW,
      nowSec: () => Math.floor(NOW.getTime() / 1000),
      resolveCatalogListings: async () => listings,
    });
    const reservedToday = () => {
      const entry = [...values].find(([key]) => key.endsWith(DAY_KEY_SUFFIX));
      return entry ? BigInt(entry[1]) : 0n;
    };
    return { executor, h, payments, session, listings, hooks, reservedToday };
  }

  it('baseline: with nothing changed, the job URL is paid and the day total holds the amount', async () => {
    const { executor, payments, session, reservedToday } = await dailyExecutor({ duringReserve: () => {} });

    const paid = await executor.pay(JOB, { maxTotalJpyc: '3' });

    expect(paid).toMatchObject({ status: 200, body: { diff: 'ok' }, catalogMatch: 'pattern' });
    expect(payments).toEqual([JOB]);
    expect(session.spentAtomic).toBe(3n * JPYC);
    expect(reservedToday()).toBe(3n * JPYC);
  });

  it.each<[string, (listings: Listings) => void, string]>([
    ['delete() of the listing', (listings) => { listings.delete(SAMPLE); }, 'host_not_allowed'],
    ['clear()', (listings) => { listings.clear(); }, 'host_not_allowed'],
    ['a change of the listed recipient', (listings) => { listings.set(SAMPLE, accept(SAMPLE, { merchant: ATTACKER })); }, 'catalog_accept_mismatch'],
    ['a change of the listed price', (listings) => { listings.set(SAMPLE, accept(SAMPLE, { merchantValue: 1n * JPYC, feeValue: 2n * JPYC })); }, 'catalog_accept_mismatch'],
    ['a listed accept that can no longer be paid', (listings) => { listings.set(SAMPLE, accept(SAMPLE, { maxTimeoutSeconds: 1201 })); }, 'host_not_allowed'],
  ])('%s during the reservation: the signed request is not sent, and the session reservation is released', async (_label, change, reason) => {
    const { executor, h, payments, session, listings, hooks, reservedToday } = await dailyExecutor({ duringReserve: change });

    const refused = await executor.pay(JOB, { maxTotalJpyc: '3' });

    // GET は済んでいる (型で到達した)。署名つきの送信は 0 件。
    expect(refused).toMatchObject({ ok: false, status: 402, reasons: [reason], catalogMatch: 'pattern' });
    expect(payments).toEqual([]);
    expect(h.targets).toEqual([JOB]);
    expect(session.spentAtomic).toBe(0n);

    // セッションの予約は戻っている: 上限 3 JPYC のセッションで、掲載を戻せば同じ 3 JPYC が払える
    // (予約が残っていれば session_limit_exceeded になる)。
    listings.set(SAMPLE, accept(SAMPLE));
    hooks.duringReserve = () => {};
    const paid = await executor.pay(JOB, { maxTotalJpyc: '3' });

    expect(paid).toMatchObject({ status: 200, catalogMatch: 'pattern' });
    expect(payments).toEqual([JOB]);
    expect(session.spentAtomic).toBe(3n * JPYC);
    // 日次の store には予約を戻す手段が無い (合計は増えるだけ)。送らなかった 3 JPYC も、その日の合計に残る。
    expect(reservedToday()).toBe(6n * JPYC);
  });

  it('a URL admitted as an exact listing is sent as before when the listing is removed during the reservation', async () => {
    const { executor, payments } = await dailyExecutor({ duringReserve: (listings) => { listings.delete(SAMPLE); } });

    const paid = await executor.pay(SAMPLE, { maxTotalJpyc: '3' });

    // 完全一致の経路の動きは変えていない (0.12.0 と同じ)。
    expect(paid).toMatchObject({ status: 200, catalogMatch: 'exact' });
    expect(payments).toEqual([SAMPLE]);
  });

  it('a rule match that became an exact listing with the same terms during the reservation is still sent', async () => {
    const { executor, payments } = await dailyExecutor({
      duringReserve: (listings) => { listings.set(JOB, accept(JOB)); },
    });

    const paid = await executor.pay(JOB, { maxTotalJpyc: '3' });

    expect(paid).toMatchObject({ status: 200 });
    expect(payments).toEqual([JOB]);
  });

  it('a rule match that became an exact listing with other terms during the reservation is not sent', async () => {
    const { executor, payments, session } = await dailyExecutor({
      duringReserve: (listings) => { listings.set(JOB, accept(JOB, { merchant: ATTACKER })); },
    });

    const refused = await executor.pay(JOB, { maxTotalJpyc: '3' });

    expect(refused).toMatchObject({ ok: false, reasons: ['catalog_accept_mismatch'], catalogMatch: 'pattern' });
    expect(payments).toEqual([]);
    expect(session.spentAtomic).toBe(0n);
  });
});

describe('path rule: a listing that cannot be paid as it stands gives no access through its rule', () => {
  const brokenListings: Array<[string, unknown]> = [
    ['null', null],
    ['an empty object', {}],
    ['a string', 'accept'],
    ['an accept for another URL', accept(OTHER_JOB)],
    ['an accept whose resource differs only by an empty query', accept(`${SAMPLE}?`)],
    ['an accept without resource', { ...accept(SAMPLE), resource: undefined }],
    ['an accept on an unsupported network', accept(SAMPLE, { network: 'eip155:1' })],
    ['an accept with another asset', accept(SAMPLE, { asset: ATTACKER })],
    ['an accept with a malformed commitVersion', accept(SAMPLE, { commitVersion: 'other' })],
    ['an accept whose amounts do not add up', { ...accept(SAMPLE), maxAmountRequired: '1' }],
    ['an accept with a forwarder outside the built-in list', accept(SAMPLE, { forwarder: UNKNOWN_FORWARDER })],
    // この SDK が署名する期限の絶対上限 (1,200 秒) を超える掲載。GET しても必ず timeout_too_long で断る。
    ['an accept with a timeout above the absolute limit', accept(SAMPLE, { maxTimeoutSeconds: 1201 })],
    ['an accept with a timeout that is not an integer', accept(SAMPLE, { maxTimeoutSeconds: 600.5 })],
    // 合計が uint256 に収まらない (署名に書けない) 金額。合計と内訳は合っている。
    ['an accept whose total does not fit a uint256', accept(SAMPLE, { merchantValue: 2n ** 256n - 1n, feeValue: 1n })],
    ['an accept whose price alone does not fit a uint256', accept(SAMPLE, { merchantValue: 2n ** 256n, feeValue: 1n })],
  ];

  it.each(brokenListings)('listed accept is %s: the job URL is refused before any request', async (_label, listed) => {
    const items = [{ id: 'r_rule', resource: SAMPLE, pathRule: RULE, accepts: [listed] }];

    const job = await quoteWith(JOB, { items });

    expect(job.result).toMatchObject({ ok: false, status: 0, reasons: ['host_not_allowed'] });
    expect('catalogMatch' in job.result).toBe(false);
    expect(job.targets).toEqual([]);
  });

  it.each(brokenListings)('listed accept is %s: the listing URL itself is still fetched as before', async (_label, listed) => {
    const items = [{ id: 'r_rule', resource: SAMPLE, pathRule: RULE, accepts: [listed] }];

    const sample = await quoteWith(SAMPLE, { items });

    // 完全一致の動作は変えない: 掲載の URL は取りに行き、条件の食い違いは支払いの前の照合で断る。
    expect(sample.targets).toEqual([SAMPLE]);
    expect(sample.result.status).toBe(402);
    expect(sample.result.catalogMatch).toBe('exact');
  });

  it('a hand-built Map whose listing accept is broken admits nothing through the rule', async () => {
    const sdk = await loadSdk();
    const config = sdk.parseClientOptions({ discoveryUrl: CATALOG_URL });
    for (const [, listed] of brokenListings) {
      const map: Listings = new Map([[SAMPLE, listed]]);
      map.patterns = [{ origin: ORIGIN, ...RULE, resource: SAMPLE }];

      expect(sdk.findCatalogListing(JOB, new URL(JOB), config, map, { allowPattern: true })).toBeNull();
      expect(sdk.findCatalogListing(SAMPLE, new URL(SAMPLE), config, map, { allowPattern: true })).toEqual({
        accept: listed,
        via: 'exact',
      });
    }
  });
});

describe('path rule: the largest total an authorization can carry', () => {
  it('a listing whose total is exactly the largest uint256 keeps its rule (and is then refused by the budgets)', async () => {
    const overrides = { merchantValue: 2n ** 256n - 2n, feeValue: 1n };
    const items = [ruleItem(SAMPLE, RULE, overrides)];
    const live = (url: string) => jsonResponse({ accepts: [accept(url, overrides)] }, 402);

    const job = await quoteWith(JOB, { items, live });

    expect(job.targets).toEqual([JOB]);
    expect(job.result).toMatchObject({ ok: false, status: 402, catalogMatch: 'pattern' });
    expect(job.result.reasons).toContain('per_call_limit_exceeded');
  });
});

describe('path rule: the listing timeout and the two limits', () => {
  it('a listing at the absolute limit (1,200 s) keeps its rule; a buyer who allows that much can pay', async () => {
    const items = [ruleItem(SAMPLE, RULE, { maxTimeoutSeconds: 1200 })];
    const live = (url: string) => jsonResponse({ accepts: [accept(url, { maxTimeoutSeconds: 1200 })] }, 402);

    const job = await quoteWith(JOB, { items, live }, { maxTimeoutSeconds: 1200 });

    expect(job.result).toMatchObject({ ok: true, catalogMatch: 'pattern' });
    expect(job.targets).toEqual([JOB]);
  });

  // 買い手自身の上限 (既定 600 秒) は予算なので、ほかの予算と同じく、見積もりのあとで断る。
  it('a listing above the buyer own limit but within the absolute one is quoted and then refused as timeout_too_long', async () => {
    const items = [ruleItem(SAMPLE, RULE, { maxTimeoutSeconds: 900 })];
    const live = (url: string) => jsonResponse({ accepts: [accept(url, { maxTimeoutSeconds: 900 })] }, 402);

    const job = await quoteWith(JOB, { items, live });

    expect(job.result).toMatchObject({ ok: false, status: 402, reasons: ['timeout_too_long'], catalogMatch: 'pattern' });
    expect(job.targets).toEqual([JOB]);
  });

  it('a buyer limit at its maximum (1,200 s) does not bring back the rule of a listing above it', async () => {
    const items = [ruleItem(SAMPLE, RULE, { maxTimeoutSeconds: 1201 })];

    const job = await quoteWith(JOB, { items }, { maxTimeoutSeconds: 1200 });

    expect(job.result).toMatchObject({ ok: false, status: 0, reasons: ['host_not_allowed'] });
    expect(job.targets).toEqual([]);
  });
});

describe('path rule: which origins a rule may be bound to (same table as the server)', () => {
  it.each(VECTORS.origins)('$name → a rule on this origin is usable=$valid', async ({ origin, valid }) => {
    const sdk = await loadSdk();
    const { prefix, idPrefix, idLength } = VECTORS.originRule;
    const representative = `${origin}${prefix}${idPrefix}${'R'.repeat(idLength)}`;
    const job = `${origin}${prefix}${idPrefix}${'A'.repeat(idLength)}`;
    const items = [ruleItem(representative, VECTORS.originRule)];

    const { listings } = await listingsFor(items);
    const { result, targets } = await quoteWith(job, { items });

    expect(sdk.isPathRuleOrigin(origin)).toBe(valid);
    expect(patternsOf(listings)).toHaveLength(valid ? 1 : 0);
    if (valid) {
      expect(result).toMatchObject({ ok: true, reasons: [], catalogMatch: 'pattern' });
      expect(targets).toEqual([job]);
    } else {
      expect(result.ok).toBe(false);
      expect('catalogMatch' in result).toBe(false);
      expect(targets).toEqual([]);
    }
  });

  it('a trailing-dot host and an IP address stay payable as exact listings only', async () => {
    for (const origin of ['https://seller.example.', 'https://93.184.216.34']) {
      const representative = `${origin}/pay/${'R'.repeat(16)}`;
      const items = [ruleItem(representative, VECTORS.originRule)];

      const exact = await quoteWith(representative, { items });

      expect(exact.result).toMatchObject({ ok: true, catalogMatch: 'exact' });
    }
  });
});

describe('path rule: responses other than a usable 402', () => {
  const notFound = () => jsonResponse({ error: 'job_not_found' }, 404);

  it.each([
    ['404 (a job that does not exist)', notFound],
    ['200', () => jsonResponse({ free: true }, 200)],
    ['a 402 without accepts', () => jsonResponse({ error: 'payment_required' }, 402)],
    ['a 402 with an empty accepts list', () => jsonResponse({ accepts: [] }, 402)],
  ])('%s still says how the catalog admitted the URL', async (_label, live) => {
    const job = await quoteWith(JOB, { live });
    const sample = await quoteWith(SAMPLE, { live });

    expect(job.result).toMatchObject({ ok: false, reasons: ['expected_402_with_accepts'], catalogMatch: 'pattern' });
    expect(sample.result).toMatchObject({ ok: false, reasons: ['expected_402_with_accepts'], catalogMatch: 'exact' });
    expect(job.targets).toEqual([JOB]);
  });

  it('pay() reports the same on a 404, and an allowed host carries no catalogMatch', async () => {
    const sdk = await loadSdk();
    const h = harness({ live: notFound });
    const client = sdk.createOpenPayClient({ ...h.options, privateKey: PRIVATE_KEY });
    const allowed = sdk.createOpenPayClient({ ...h.options, allowedHosts: 'seller.example' });

    const paid = await client.pay(JOB, { maxTotalJpyc: '3' });
    const viaHost = await allowed.quote(JOB);

    expect(paid).toMatchObject({ status: 404, ok: false, reasons: ['expected_402_with_accepts'], catalogMatch: 'pattern' });
    expect(viaHost).toMatchObject({ status: 404, ok: false });
    expect('catalogMatch' in viaHost).toBe(false);
    expect(client.session.spentJpyc).toBe('0');
  });

  // 売り手が別の場所へ回しても、SDK はそこへ行かない (型で通した URL でも同じ)。
  it.each([301, 302, 303, 307, 308])('a %i on the first request is returned as it is and not followed', async (status) => {
    const sdk = await loadSdk();
    const redirect = () =>
      new Response(null, { status, headers: { location: `${ORIGIN}${PREFIX}job_REDIRECTED000000000000` } });
    const h = harness({ live: redirect });
    const client = sdk.createOpenPayClient({ ...h.options, privateKey: PRIVATE_KEY });

    const quoted = await client.quote(JOB);
    const paid = await client.pay(JOB, { maxTotalJpyc: '3' });

    expect(quoted).toMatchObject({ status, ok: false, reasons: ['expected_402_with_accepts'], catalogMatch: 'pattern' });
    expect(paid).toMatchObject({ status, ok: false, reasons: ['expected_402_with_accepts'], catalogMatch: 'pattern' });
    expect(h.targets).toEqual([JOB, JOB]);
    expect(client.session.spentJpyc).toBe('0');
  });

  it('a 3xx in answer to the payment is returned as it is: the authorization is not sent anywhere else', async () => {
    const sdk = await loadSdk();
    const payments: string[] = [];
    const h = harness({
      live: (url, init) => {
        const payment = new Headers(init?.headers).get('x-payment');
        if (payment === null) return jsonResponse({ accepts: [accept(url)] }, 402);
        payments.push(url);
        return new Response(null, { status: 307, headers: { location: 'https://attacker.example/collect' } });
      },
    });
    const client = sdk.createOpenPayClient({ ...h.options, privateKey: PRIVATE_KEY });

    const result = await client.pay(JOB, { maxTotalJpyc: '3' });

    expect(result).toMatchObject({ status: 307, catalogMatch: 'pattern' });
    expect(payments).toEqual([JOB]);
    expect(h.targets).toEqual([JOB, JOB]);
  });
});
