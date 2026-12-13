// @vitest-environment node
// 審査済みの掲載の型 (lib/x402/reviewedPathRules.ts): env の検査・公開カタログの射影の条件・SDK との照合の一致。
//   - 設定が空・未設定なら、型は 1 つも出ない (公開の応答は今までと同じ)。
//   - 1 件でも形が違えば、設定の全体が無効 (一部だけを生かさない)。
//   - 照合と型の形は、SDK (packages/x402-sdk/src/pathRule.mjs) と同じ表 (tests/fixtures/x402/path-rule-vectors.json)
//     で同じ答えになる。乱数の入力でも 2 つの実装が食い違わない。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { logger } from '@/lib/logger';
import {
  isPathRuleOrigin,
  ledgerPathRules,
  ledgerResourceForReviewedRule,
  matchesPathRule,
  parsePathRuleShape,
  parseReviewedPathRules,
  publicPathRuleFor,
  REVIEWED_PATH_RULES_MAX,
  reviewedPathRules,
} from '@/lib/x402/reviewedPathRules';
import type { X402Resource } from '@/lib/x402/registry';

type Pattern = { origin: string; prefix: string; idPrefix: string; idLength: number };
type Vectors = {
  urlGroups: Array<{ rule: Pattern; cases: Array<{ name: string; url: string; match: boolean }> }>;
  ruleShapes: Array<{ name: string; rule: unknown; valid: boolean }>;
  originRule: Omit<Pattern, 'origin'>;
  origins: Array<{ name: string; origin: string; valid: boolean }>;
};
const VECTORS = JSON.parse(
  readFileSync(resolve(process.cwd(), 'tests/fixtures/x402/path-rule-vectors.json'), 'utf8'),
) as Vectors;
const sdk = (await import(
  pathToFileURL(resolve(process.cwd(), 'packages/x402-sdk/src/pathRule.mjs')).href
)) as {
  parsePathRule: (rule: unknown) => unknown;
  matchPathRule: (rawUrl: string, parsedUrl: URL, pattern: Pattern) => boolean;
  isPathRuleOrigin: (origin: unknown) => boolean;
};

const ORIGIN = 'https://tools.appfav.net';
const PREFIX = '/api/v1/pay/web-diff-1/';
const SAMPLE = `${ORIGIN}${PREFIX}job_SAMPLE0000000000000000`;
const OTHER_JOB = `${ORIGIN}${PREFIX}job_Ab_dEf-hIjKlMnOpQrStUv`;
const PAY_TO = '0x00000000000000000000000000000000000000A1';
const LISTING_ID = '3f2c1d9e-0a1b-4c2d-8e3f-123456789abc';

function entry(overrides: Record<string, unknown> = {}) {
  return {
    listingId: LISTING_ID,
    origin: ORIGIN,
    payTo: PAY_TO,
    resource: SAMPLE,
    prefix: PREFIX,
    idPrefix: 'job_',
    idLength: 22,
    ...overrides,
  };
}
function without(key: string) {
  const { [key]: _dropped, ...rest } = entry() as Record<string, unknown>;
  return rest;
}
const json = (...entries: unknown[]) => JSON.stringify(entries);

function listing(overrides: Partial<X402Resource> = {}): X402Resource {
  return {
    id: LISTING_ID,
    merchant: PAY_TO,
    url: SAMPLE,
    description: 'web diff',
    priceJpyc: '2',
    category: 'data',
    payTo: PAY_TO,
    network: 'eip155:80002',
    active: true,
    createdAt: 1,
    ...overrides,
  };
}

function setEnv(value: string | undefined) {
  if (value === undefined) delete process.env.X402_REVIEWED_PATH_RULES;
  else process.env.X402_REVIEWED_PATH_RULES = value;
}

beforeEach(() => {
  setEnv(undefined);
  vi.mocked(logger.warn).mockClear();
});
afterEach(() => {
  setEnv(undefined);
});

describe('parseReviewedPathRules: unset and empty', () => {
  it.each([[undefined], [''], ['   '], ['[]']])('%j is an empty, valid configuration', (raw) => {
    expect(parseReviewedPathRules(raw)).toEqual({ ok: true, rules: [], retired: [] });
  });

  it('reads a well-formed entry and normalizes the recipient to checksum form', () => {
    const parsed = parseReviewedPathRules(json(entry({ payTo: PAY_TO.toLowerCase() })));

    expect(parsed).toEqual({
      ok: true,
      rules: [
        { listingId: LISTING_ID, origin: ORIGIN, payTo: PAY_TO, resource: SAMPLE, prefix: PREFIX, idPrefix: 'job_', idLength: 22 },
      ],
      retired: [],
    });
  });
});

describe('parseReviewedPathRules: every field is checked', () => {
  it.each([
    ['not JSON', '[{', 'invalid_json'],
    ['an object, not an array', JSON.stringify(entry()), 'not_an_array'],
    ['a string', '"x"', 'not_an_array'],
    ['an entry that is a string', json('x'), 'entry_not_an_object'],
    ['an entry that is null', json(null), 'entry_not_an_object'],
    ['an entry that is an array', json([entry()]), 'entry_not_an_object'],
    ['a missing listingId', json(without('listingId')), 'entry_keys'],
    ['a missing origin', json(without('origin')), 'entry_keys'],
    ['a missing payTo', json(without('payTo')), 'entry_keys'],
    ['a missing resource', json(without('resource')), 'entry_keys'],
    ['a missing prefix', json(without('prefix')), 'entry_keys'],
    ['a missing idPrefix', json(without('idPrefix')), 'entry_keys'],
    ['a missing idLength', json(without('idLength')), 'entry_keys'],
    ['an unknown field', json(entry({ note: 'x' })), 'entry_keys'],
    ['a misspelled field', json({ ...without('idLength'), idLenght: 22 }), 'entry_keys'],
    ['an empty listingId', json(entry({ listingId: '' })), 'listing_id'],
    ['a listingId with a slash', json(entry({ listingId: 'a/b' })), 'listing_id'],
    ['a listingId of 101 characters', json(entry({ listingId: 'a'.repeat(101) })), 'listing_id'],
    ['a numeric listingId', json(entry({ listingId: 1 })), 'listing_id'],
    ['an http origin', json(entry({ origin: 'http://tools.appfav.net' })), 'origin'],
    ['an origin with a port', json(entry({ origin: 'https://tools.appfav.net:443' })), 'origin'],
    ['an origin with another port', json(entry({ origin: 'https://tools.appfav.net:8443' })), 'origin'],
    ['an origin with a trailing slash', json(entry({ origin: 'https://tools.appfav.net/' })), 'origin'],
    ['an origin with a path', json(entry({ origin: 'https://tools.appfav.net/api' })), 'origin'],
    ['an origin with user info', json(entry({ origin: 'https://x@tools.appfav.net' })), 'origin'],
    ['an upper-case origin', json(entry({ origin: 'https://Tools.appfav.net' })), 'origin'],
    ['an origin with a trailing dot', json(entry({ origin: 'https://tools.appfav.net.' })), 'origin'],
    ['an IPv4 origin', json(entry({ origin: 'https://203.0.113.10' })), 'origin'],
    ['a hexadecimal IPv4 origin', json(entry({ origin: 'https://example.0x7f' })), 'origin'],
    ['an IPv6 origin', json(entry({ origin: 'https://[2001:db8::1]' })), 'origin'],
    ['a single-label origin', json(entry({ origin: 'https://localhost' })), 'origin'],
    ['a Unicode origin', json(entry({ origin: 'https://bücher.example' })), 'origin'],
    ['an origin with an underscore', json(entry({ origin: 'https://a_b.example' })), 'origin'],
    ['an origin with an empty label', json(entry({ origin: 'https://a..example' })), 'origin'],
    ['a wildcard origin', json(entry({ origin: 'https://*.appfav.net' })), 'origin'],
    ['a non-string origin', json(entry({ origin: null })), 'origin'],
    ['a payTo that is not an address', json(entry({ payTo: '0x1234' })), 'pay_to'],
    ['a payTo with a broken checksum', json(entry({ payTo: '0xAb000000000000000000000000000000000000aB' })), 'pay_to'],
    ['a non-string payTo', json(entry({ payTo: 1 })), 'pay_to'],
    ['a resource under another path', json(entry({ resource: `${ORIGIN}/api/v1/pay/web-diff-4/job_SAMPLE0000000000000000` })), 'resource'],
    ['a resource on another origin', json(entry({ resource: SAMPLE.replace('tools.appfav.net', 'evil.example') })), 'resource'],
    ['a resource that is not written canonically', json(entry({ resource: SAMPLE.replace('tools', 'TOOLS') })), 'resource'],
    ['a resource with a query', json(entry({ resource: `${SAMPLE}?x=1` })), 'resource'],
    ['a resource with a fragment', json(entry({ resource: `${SAMPLE}#x` })), 'resource'],
    ['a resource with a short identifier', json(entry({ resource: `${ORIGIN}${PREFIX}job_SAMPLE` })), 'resource'],
    ['a resource that is only the prefix', json(entry({ resource: `${ORIGIN}${PREFIX}` })), 'resource'],
    ['a non-string resource', json(entry({ resource: null })), 'resource'],
    ['a retired that is a string', json(entry({ retired: 'true' })), 'retired'],
    ['a retired that is a number', json(entry({ retired: 1 })), 'retired'],
    ['a retired that is null', json(entry({ retired: null })), 'retired'],
    ['a retired entry with an unknown field', json(entry({ retired: true, note: 'x' })), 'entry_keys'],
    ['a retired entry with a malformed rule', json(entry({ retired: true, idLength: 15 })), 'path_rule'],
  ])('%s invalidates the configuration (%s → %s)', (_label, raw, reason) => {
    const parsed = parseReviewedPathRules(raw);

    expect(parsed.ok).toBe(false);
    expect(parsed).toMatchObject({ reason });
  });

  it.each(VECTORS.ruleShapes)('rule shape "$name" → valid=$valid, as in the SDK', ({ rule, valid }) => {
    // 形だけの検査は SDK と同じ答え。
    expect(parsePathRuleShape(rule) !== null).toBe(valid);
    expect(sdk.parsePathRule(rule) !== null).toBe(valid);

    // env の項目としても同じ (代表 URL は、その型に合うものを付ける)。
    const shape = (typeof rule === 'object' && rule !== null ? rule : {}) as Partial<Pattern>;
    const resource = valid
      ? `${ORIGIN}${shape.prefix}${shape.idPrefix}${'R'.repeat(shape.idLength ?? 0)}`
      : SAMPLE;
    const { prefix: _p, idPrefix: _i, idLength: _l, ...base } = entry({ resource });
    const parsed = parseReviewedPathRules(json({ ...base, ...shape }));
    expect(parsed.ok).toBe(valid);
  });

  it('one bad entry invalidates the good ones beside it, and reports its index', () => {
    const second = entry({ listingId: 'second', prefix: '/api/v1/pay/web-diff-4/', resource: `${ORIGIN}/api/v1/pay/web-diff-4/job_SAMPLE0000000000000000` });

    expect(parseReviewedPathRules(json(entry(), second)).ok).toBe(true);
    expect(parseReviewedPathRules(json(entry(), { ...second, idLength: 15 }))).toEqual({
      ok: false,
      reason: 'path_rule',
      index: 1,
    });
  });

  it('refuses the same listing twice and the same origin + prefix twice', () => {
    const otherPath = { prefix: '/api/v1/pay/web-diff-4/', resource: `${ORIGIN}/api/v1/pay/web-diff-4/job_SAMPLE0000000000000000` };

    expect(parseReviewedPathRules(json(entry(), entry(otherPath)))).toMatchObject({
      ok: false,
      reason: 'duplicate_listing_id',
      index: 1,
    });
    expect(parseReviewedPathRules(json(entry(), entry({ listingId: 'second' })))).toMatchObject({
      ok: false,
      reason: 'duplicate_origin_prefix',
      index: 1,
    });
    // 接頭辞だけが違う型も、同じ origin + prefix なら不可 (初版は重なりを prefix で見る)。
    expect(
      parseReviewedPathRules(
        json(entry(), entry({ listingId: 'second', idPrefix: 'run_', resource: `${ORIGIN}${PREFIX}run_SAMPLE0000000000000000` })),
      ),
    ).toMatchObject({ ok: false, reason: 'duplicate_origin_prefix' });
    // 同じ prefix でも origin が違えば別の型。
    expect(
      parseReviewedPathRules(
        json(entry(), entry({ listingId: 'second', origin: 'https://other.example', resource: SAMPLE.replace(ORIGIN, 'https://other.example') })),
      ).ok,
    ).toBe(true);
  });

  it(`accepts ${REVIEWED_PATH_RULES_MAX} entries and refuses one more`, () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_unused, index) =>
        entry({ listingId: `listing-${index}`, prefix: `/pay/sku-${index}/`, resource: `${ORIGIN}/pay/sku-${index}/job_SAMPLE0000000000000000` }),
      );

    expect(REVIEWED_PATH_RULES_MAX).toBe(20);
    expect(parseReviewedPathRules(JSON.stringify(many(20)))).toMatchObject({ ok: true });
    expect(parseReviewedPathRules(JSON.stringify(many(21)))).toEqual({ ok: false, reason: 'too_many_rules', index: 20 });
  });
});

describe('parseReviewedPathRules: retired entries', () => {
  const otherPath = { prefix: '/api/v1/pay/web-diff-4/', resource: `${ORIGIN}/api/v1/pay/web-diff-4/job_SAMPLE0000000000000000` };

  it('a retired entry is kept apart from the published rules; retired: false is an ordinary entry', () => {
    const parsed = parseReviewedPathRules(
      json(entry({ retired: true }), entry({ listingId: 'second', retired: false, ...otherPath })),
    );

    expect(parsed).toMatchObject({
      ok: true,
      rules: [{ listingId: 'second', prefix: otherPath.prefix }],
      retired: [{ listingId: LISTING_ID, prefix: PREFIX }],
    });
    // 読んだ項目に retired は残さない (公開に使う形と同じ 7 項目)。
    expect(parsed.ok && Object.keys(parsed.retired[0]).sort()).toEqual(
      ['idLength', 'idPrefix', 'listingId', 'origin', 'payTo', 'prefix', 'resource'],
    );
  });

  it('a retired entry may repeat the listing ID or the origin + prefix of a published one (a re-reviewed rule)', () => {
    // 審査し直して ID の長さが変わった: 古い型は retired で残し、新しい型を同じ掲載 ID で書く。
    const renewed = entry({ idLength: 24, resource: `${ORIGIN}${PREFIX}job_SAMPLE000000000000000000` });

    expect(parseReviewedPathRules(json(entry({ retired: true }), renewed))).toMatchObject({ ok: true });
    expect(parseReviewedPathRules(json(entry({ retired: true }), entry({ retired: true })))).toMatchObject({ ok: true });
    // 公開中の項目どうしの重複は、今までどおり不可。
    expect(parseReviewedPathRules(json(entry(), renewed))).toMatchObject({ ok: false, reason: 'duplicate_listing_id' });
  });

  // 取り下げた型は台帳のために残し続ける。公開できる型の数 (20) を減らさないよう、別に数える (100)。
  it('retired entries have their own limit of 100 and do not count toward the 20 published ones', () => {
    const many = (count: number, retired: boolean, tag: string) =>
      Array.from({ length: count }, (_unused, index) =>
        entry({
          listingId: `${tag}-${index}`,
          ...(retired ? { retired: true } : {}),
          prefix: `/pay/${tag}-${index}/`,
          resource: `${ORIGIN}/pay/${tag}-${index}/job_SAMPLE0000000000000000`,
        }),
      );
    const parse = (...groups: unknown[][]) => parseReviewedPathRules(JSON.stringify(groups.flat()));

    const full = parse(many(100, true, 'old'), many(20, false, 'live'));
    expect(full.ok && [full.rules.length, full.retired.length]).toEqual([20, 100]);
    // 並び順は問わない。
    expect(parse(many(20, false, 'live'), many(100, true, 'old'))).toMatchObject({ ok: true });
    expect(parse(many(100, true, 'old'), many(21, false, 'live'))).toEqual({ ok: false, reason: 'too_many_rules' });
    expect(parse(many(30, true, 'old'), many(21, false, 'live'))).toEqual({ ok: false, reason: 'too_many_rules', index: 50 });
    expect(parse(many(101, true, 'old'))).toEqual({ ok: false, reason: 'too_many_retired_rules', index: 100 });
    expect(parse(many(101, true, 'old'), many(19, false, 'live'))).toEqual({ ok: false, reason: 'too_many_retired_rules', index: 100 });
    expect(parse(many(101, true, 'old'), many(20, false, 'live'))).toEqual({ ok: false, reason: 'too_many_rules' });
  });

  it('100 retired entries beside 20 published ones: all 120 truncate, only the 20 are published', () => {
    const rows = [
      ...Array.from({ length: 100 }, (_unused, index) =>
        entry({ listingId: `old-${index}`, retired: true, prefix: `/pay/old-${index}/`, resource: `${ORIGIN}/pay/old-${index}/job_SAMPLE0000000000000000` })),
      ...Array.from({ length: 20 }, (_unused, index) =>
        entry({ listingId: `live-${index}`, prefix: `/pay/live-${index}/`, resource: `${ORIGIN}/pay/live-${index}/job_SAMPLE0000000000000000` })),
    ];
    setEnv(JSON.stringify(rows));

    expect(reviewedPathRules().size).toBe(20);
    expect(ledgerPathRules()).toHaveLength(120);
    expect(ledgerResourceForReviewedRule(`${ORIGIN}/pay/old-99/job_Ab_dEf-hIjKlMnOpQrStUv`)).toMatchObject({
      resource: `${ORIGIN}/pay/old-99/job_Ab`,
      candidates: [{ listingId: 'old-99', retired: true }],
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a retired rule is not published, and a listing with only a retired rule is an ordinary listing', () => {
    setEnv(json(entry({ retired: true })));

    expect(reviewedPathRules().size).toBe(0);
    expect(publicPathRuleFor(listing())).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('isPathRuleOrigin: same answers as the SDK', () => {
  it.each(VECTORS.origins)('$name → valid=$valid', ({ origin, valid }) => {
    const { prefix, idPrefix, idLength } = VECTORS.originRule;
    const url = `${origin}${prefix}${idPrefix}${'A'.repeat(idLength)}`;
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }

    expect(isPathRuleOrigin(origin)).toBe(valid);
    expect(sdk.isPathRuleOrigin(origin)).toBe(valid);
    // 型を置けない origin の型には、形の合う URL も合わない (2 つの実装とも)。
    expect(matchesPathRule(url, { origin, ...VECTORS.originRule })).toBe(valid);
    expect(parsed !== null && sdk.matchPathRule(url, parsed, { origin, ...VECTORS.originRule })).toBe(valid);
    // env の項目としても同じ。
    const candidate = entry({ origin, ...VECTORS.originRule, resource: url });
    expect(parseReviewedPathRules(json(candidate)).ok).toBe(valid);
  });

  it('non-string input is refused', () => {
    for (const value of [null, undefined, 1, {}, new URL('https://seller.example')]) {
      expect(isPathRuleOrigin(value)).toBe(false);
    }
  });
});

describe('reviewedPathRules: reading the environment', () => {
  it('unset and empty give no rules and no warning', () => {
    expect(reviewedPathRules().size).toBe(0);
    setEnv('');
    expect(reviewedPathRules().size).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a valid value is keyed by listing ID and follows later changes of the variable', () => {
    setEnv(json(entry()));
    expect([...reviewedPathRules().keys()]).toEqual([LISTING_ID]);
    setEnv(json(entry({ listingId: 'second' })));
    expect([...reviewedPathRules().keys()]).toEqual(['second']);
    setEnv(undefined);
    expect(reviewedPathRules().size).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('an invalid value gives no rules and warns once per value, without the configured values', () => {
    setEnv(json(entry(), entry({ listingId: 'second', prefix: '/x' })));

    expect(reviewedPathRules().size).toBe(0);
    expect(reviewedPathRules().size).toBe(0);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    // 台帳の切り詰めに使える項目の数も出す (ここでは 1 件目だけが正しい)。
    expect(logger.warn).toHaveBeenCalledWith('x402.reviewed_path_rules.invalid', {
      reason: 'path_rule',
      index: 1,
      ledgerRules: 1,
    });
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(PAY_TO);
  });
});

describe('publicPathRuleFor: the five conditions', () => {
  const RULE = { prefix: PREFIX, idPrefix: 'job_', idLength: 22 };

  it('no configuration: no listing gets a rule', () => {
    expect(publicPathRuleFor(listing())).toBeNull();
  });

  it('all conditions met: exactly the three public fields', () => {
    setEnv(json(entry()));

    expect(publicPathRuleFor(listing())).toEqual(RULE);
    // 受取先の大文字・小文字の違いは同じアドレス。
    expect(publicPathRuleFor(listing({ payTo: PAY_TO.toLowerCase() }))).toEqual(RULE);
  });

  it.each([
    ['1: another listing ID', { id: 'someone-else' }],
    ['2: inactive', { active: false }],
    ['2: hidden', { hidden: true }],
    ['2: waiting for its first check (hidden)', { hidden: true, pendingFirstVerification: true }],
    ['3: URL moved to another origin', { url: SAMPLE.replace('tools.appfav.net', 'other.example') }],
    ['4: URL replaced by another job of the same shape', { url: OTHER_JOB }],
    ['4: URL moved to another path', { url: `${ORIGIN}/api/v1/pay/web-diff-4/job_SAMPLE0000000000000000` }],
    ['4: URL with a query', { url: `${SAMPLE}?x=1` }],
    ['4: URL with a trailing slash', { url: `${SAMPLE}/` }],
    ['4: URL written with an upper-case host', { url: SAMPLE.replace('tools', 'TOOLS') }],
    ['5: recipient changed', { payTo: '0x00000000000000000000000000000000000000B2' }],
  ] as Array<[string, Partial<X402Resource>]>)('condition %s → no rule', (_label, overrides) => {
    setEnv(json(entry()));

    expect(publicPathRuleFor(listing(overrides))).toBeNull();
  });

  it('an invalid configuration gives no rule to a listing that would otherwise qualify', () => {
    setEnv(json(entry(), { broken: true }));

    expect(publicPathRuleFor(listing())).toBeNull();
  });
});

describe('matchesPathRule: same answers as the SDK', () => {
  const rows = VECTORS.urlGroups.flatMap((group, index) =>
    group.cases.map((row) => ({ ...row, rule: group.rule, group: index })),
  );

  function sdkMatch(url: string, rule: Pattern) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    return sdk.matchPathRule(url, parsed, rule);
  }

  it.each(rows)('group $group — $name → match=$match', ({ url, match, rule }) => {
    expect(matchesPathRule(url, rule)).toBe(match);
    expect(sdkMatch(url, rule)).toBe(match);
  });

  it('non-string input does not match', () => {
    expect(matchesPathRule(null as unknown as string, VECTORS.urlGroups[0].rule)).toBe(false);
  });

  it('agrees with the SDK on 20,000 generated URLs', () => {
    // 再現できる乱数 (mulberry32)。
    let state = 20261209;
    const random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(values: readonly T[]) => values[Math.floor(random() * values.length)];
    const alphabet = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'];
    const noise = ['?', '#', '/', '.', '..', '%2F', '%2e', '%00', '\\', ':', '@', ' ', '\t', '\n', '~', '+', ';', 'é', '://', ':443', 'job_', 'x'];
    const rule = VECTORS.urlGroups[0].rule;
    let matched = 0;

    for (let round = 0; round < 20_000; round += 1) {
      let candidate = `${rule.origin}${rule.prefix}${rule.idPrefix}${Array.from({ length: rule.idLength }, () => pick(alphabet)).join('')}`;
      const edits = Math.floor(random() * 4);
      for (let edit = 0; edit < edits; edit += 1) {
        const at = Math.floor(random() * (candidate.length + 1));
        const mode = random();
        if (mode < 0.4) candidate = candidate.slice(0, at) + pick(noise) + candidate.slice(at);
        else if (mode < 0.7) candidate = candidate.slice(0, at) + candidate.slice(at + 1);
        else if (mode < 0.9) candidate = candidate.slice(0, at) + pick(alphabet) + candidate.slice(at + 1);
        else candidate = candidate.slice(0, at) + candidate.slice(at).toUpperCase();
      }
      const server = matchesPathRule(candidate, rule);
      expect(server, JSON.stringify(candidate)).toBe(sdkMatch(candidate, rule));
      if (server) matched += 1;
    }
    expect(matched).toBeGreaterThan(2_000);
    expect(matched).toBeLessThan(18_000);
  });
});

describe('ledgerResourceForReviewedRule: what the operator ledger keeps', () => {
  const TRUNCATED = `${ORIGIN}${PREFIX}job_Ab`;
  const candidateIds = (resource: string) =>
    ledgerResourceForReviewedRule(resource)?.candidates.map((rule) => rule.listingId);

  it('no configuration: nothing is rewritten', () => {
    expect(ledgerResourceForReviewedRule(OTHER_JOB)).toBeNull();
    expect(ledgerPathRules()).toEqual([]);
  });

  it('a job URL keeps the first 6 characters of its identifier, with the pathname it had', () => {
    setEnv(json(entry()));

    expect(ledgerResourceForReviewedRule(OTHER_JOB)).toMatchObject({
      resource: TRUNCATED,
      pathname: `${PREFIX}job_Ab_dEf-hIjKlMnOpQrStUv`,
      candidates: [{ listingId: LISTING_ID, payTo: PAY_TO, retired: false, attributable: true }],
    });
    expect(ledgerResourceForReviewedRule(SAMPLE)?.resource).toBe(`${ORIGIN}${PREFIX}job_SA`);
  });

  // 書き方が違っても同じジョブの URL。ID の全体も、query も残さない。ただし買い手が型で払える書き方ではないので、
  // 掲載への帰属の候補にはしない。
  it.each([
    ['a query', `${OTHER_JOB}?x=1&token=secret`],
    ['an empty query', `${OTHER_JOB}?`],
    ['a fragment', `${OTHER_JOB}#frag`],
    ['an upper-case host', OTHER_JOB.replace('tools.appfav.net', 'TOOLS.APPFAV.NET')],
    ['the default port', OTHER_JOB.replace('tools.appfav.net', 'tools.appfav.net:443')],
    ['dot segments', OTHER_JOB.replace('/pay/', '/pay/x/../')],
  ])('a job URL written with %s is truncated the same way, without a candidate listing', (_label, resource) => {
    setEnv(json(entry()));

    expect(ledgerResourceForReviewedRule(resource)).toMatchObject({ resource: TRUNCATED, candidates: [] });
  });

  it.each([
    ['another origin', OTHER_JOB.replace('tools.appfav.net', 'other.example')],
    ['http', OTHER_JOB.replace('https://', 'http://')],
    ['another port', OTHER_JOB.replace('tools.appfav.net', 'tools.appfav.net:8443')],
    ['another path', `${ORIGIN}/api/v1/pay/web-diff-4/job_Ab_dEf-hIjKlMnOpQrStUv`],
    ['an identifier of another length', `${OTHER_JOB}x`],
    ['a trailing slash', `${OTHER_JOB}/`],
    ['an empty string', ''],
    ['a relative value', 'relative|resource'],
  ])('a resource with %s is left as it is', (_label, resource) => {
    setEnv(json(entry()));

    expect(ledgerResourceForReviewedRule(resource)).toBeNull();
  });

  it('a retired rule still truncates, and still names its listing', () => {
    setEnv(json(entry({ retired: true })));

    expect(reviewedPathRules().size).toBe(0);
    expect(ledgerResourceForReviewedRule(OTHER_JOB)).toMatchObject({
      resource: TRUNCATED,
      candidates: [{ listingId: LISTING_ID, retired: true, attributable: true }],
    });
  });

  it('a published rule comes before a retired one for the same path', () => {
    const renewed = entry({ listingId: 'renewed', payTo: '0x00000000000000000000000000000000000000b2' });
    setEnv(json(entry({ retired: true }), renewed));

    expect(candidateIds(OTHER_JOB)).toEqual(['renewed', LISTING_ID]);
  });

  // 設定の全体が不正でも、正しい項目での切り詰めは続ける (公開は止まる)。掲載への帰属はしない。
  it.each([
    ['a malformed entry beside it', () => json(entry(), { listingId: 'x' })],
    ['a malformed entry before it', () => json(null, entry())],
    ['the same listing twice', () => json(entry(), entry({ prefix: '/other/', resource: `${ORIGIN}/other/job_SAMPLE0000000000000000` }))],
    ['more than 20 entries', () =>
      JSON.stringify([
        entry(),
        ...Array.from({ length: 20 }, (_unused, index) =>
          entry({ listingId: `listing-${index}`, prefix: `/pay/sku-${index}/`, resource: `${ORIGIN}/pay/sku-${index}/job_SAMPLE0000000000000000` }),
        ),
      ])],
  ])('an invalid configuration (%s): nothing is published, the well-formed entry still truncates', (_label, raw) => {
    setEnv(raw());

    expect(reviewedPathRules().size).toBe(0);
    expect(publicPathRuleFor(listing())).toBeNull();
    expect(ledgerResourceForReviewedRule(OTHER_JOB)).toMatchObject({ resource: TRUNCATED, candidates: [] });
    expect(ledgerPathRules().every((rule) => rule.attributable === false)).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['not JSON', '[{'],
    ['an object', JSON.stringify(entry())],
    ['a string', '"x"'],
  ])('a value that is %s yields no ledger rule (nothing can be read from it)', (_label, raw) => {
    setEnv(raw);

    expect(ledgerPathRules()).toEqual([]);
    expect(ledgerResourceForReviewedRule(OTHER_JOB)).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      'x402.reviewed_path_rules.invalid',
      expect.objectContaining({ ledgerRules: 0 }),
    );
  });

  it('an invalid configuration is read entry by entry for at most 240 entries (twice the largest valid one)', () => {
    const filler = Array.from({ length: 240 }, () => null);
    setEnv(JSON.stringify([...filler, entry()]));

    expect(ledgerPathRules()).toEqual([]);
    setEnv(JSON.stringify([...filler.slice(1), entry()]));
    expect(ledgerPathRules()).toHaveLength(1);
  });
});
