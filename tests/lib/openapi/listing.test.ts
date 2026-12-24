// /openapi.json の「出品者がコードで出品する面」(lib/openapi/listing.ts) を実コードに照合する。
// 記述だけの module なので、route や入力の判定にエラーや項目が増えた・減ったときに記述が古いまま残らないようにする。
// - route・共通の検査・入力の判定が返す error のコードは、記述の同じ operation の同じ status に載っている
// - 記述に載っているコードは、その operation が使うコードのどこかに今もある (消えたコードを載せ続けない)
// - 共通の検査 (別 origin の書き込みの拒否・サインインの確認) を呼ぶ handler は、その検査のコードを全部載せる
// - 記述の入力 schema と parseResourceInput が、代表の入力で同じ合否を出す
// - cookie の名前は本番の sessionCookieName() と同じ
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LISTING_OPENAPI_PATHS,
  LISTING_OPENAPI_SCHEMAS,
  LISTING_OPENAPI_SECURITY_SCHEMES,
} from '@/lib/openapi/listing';
import { parseResourceInput } from '@/lib/x402/registry';

type Responses = Record<string, { content?: { 'application/json': { schema: { allOf?: { properties?: { error?: { enum?: string[] } } }[] } } } }>;

function documentedCodes(responses: Responses, status?: string): Set<string> {
  const codes = new Set<string>();
  for (const [code, response] of Object.entries(responses)) {
    if (status && code !== status) continue;
    for (const part of response.content?.['application/json'].schema.allOf ?? []) {
      for (const error of part.properties?.error?.enum ?? []) codes.add(error);
    }
  }
  return codes;
}

function read(file: string): string {
  return readFileSync(join(process.cwd(), file), 'utf8');
}

// route file の 1 つの handler (export async function GET/POST) の本文。同じ file の別の handler のコードを混ぜない。
function handler(file: string, method: 'GET' | 'POST'): string {
  const text = read(file);
  const start = text.indexOf(`export async function ${method}(`);
  expect(start, `${file} に ${method} が無い`).toBeGreaterThan(-1);
  const next = text.indexOf('\nexport ', start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

// registry.ts の parseResourceInput の本体だけ (同じ file の保存処理の reason は route が別のコードに替えて返す)。
function parseResourceInputBody(): string {
  const text = read('lib/x402/registry.ts');
  const start = text.indexOf('export function parseResourceInput(');
  const end = text.indexOf('\n}\n', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

// `{ error: 'x' ... }, { status: N }` と `{ error: 'x', status: N }` (1 つの文の中で error の literal の後に来る status)。
function errorStatusPairs(text: string): [string, string][] {
  return [...text.matchAll(/error: '([a-z_]+)'[^;]*?status: (\d{3})/g)].map((m) => [m[2], m[1]]);
}

function missing(pairs: [string, string][], responses: Responses): string[] {
  return pairs.filter(([status, code]) => !documentedCodes(responses, status).has(code)).map(([s, c]) => `${s} ${c}`);
}

const RESOURCES = 'app/api/facilitator/resources/route.ts';
const NONCE = 'app/api/auth/siwe/nonce/route.ts';
const VERIFY = 'app/api/auth/siwe/verify/route.ts';
const OWNER = '0x1111111111111111111111111111111111111111';

const post = LISTING_OPENAPI_PATHS['/api/facilitator/resources'].post.responses as unknown as Responses;
const get = LISTING_OPENAPI_PATHS['/api/facilitator/resources'].get.responses as unknown as Responses;
const nonce = LISTING_OPENAPI_PATHS['/api/auth/siwe/nonce'].post.responses as unknown as Responses;
const verify = LISTING_OPENAPI_PATHS['/api/auth/siwe/verify'].post.responses as unknown as Responses;

// operation ごとの handler と、その handler が呼ぶ検査の file (逆向きの照合 = 記述のコードが今もあるか、に使う)。
const OPERATIONS = [
  { name: 'POST resources', responses: post, body: () => handler(RESOURCES, 'POST'), helpers: ['lib/x402/arcPayToReachability.ts', 'lib/siweSession.ts', 'lib/net/screenWallet.ts', 'lib/net/crossOriginWrite.ts'], input: true },
  { name: 'GET resources', responses: get, body: () => handler(RESOURCES, 'GET'), helpers: ['lib/siweSession.ts', 'lib/net/screenWallet.ts'], input: false },
  { name: 'POST nonce', responses: nonce, body: () => handler(NONCE, 'POST'), helpers: ['lib/net/crossOriginWrite.ts'], input: false },
  { name: 'POST verify', responses: verify, body: () => handler(VERIFY, 'POST'), helpers: ['lib/siwe.ts', 'lib/net/crossOriginWrite.ts'], input: false },
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('記述の error のコードと実コードの照合', () => {
  it.each(OPERATIONS)('$name: handler が直接返すコードは、同じ status に載っている (flag オフの 404 は文書に載らないので除く)', (op) => {
    const pairs = errorStatusPairs(op.body()).filter(([status]) => status !== '404');
    expect(pairs.length).toBeGreaterThan(0);
    expect(missing(pairs, op.responses)).toEqual([]);
  });

  it.each(OPERATIONS)('$name: 記述に載っているコードは、handler か呼ぶ検査のどこかに今もある', (op) => {
    const sources = [op.body(), ...op.helpers.map(read), ...(op.input ? [parseResourceInputBody()] : [])].join('\n');
    const stale = [...documentedCodes(op.responses)].filter((code) => !sources.includes(`'${code}'`));
    expect(stale).toEqual([]);
  });

  it.each(OPERATIONS)('$name: 別 origin の書き込みの拒否を呼ぶなら、そのコードを同じ status で全部載せる', (op) => {
    const calls = op.body().includes('rejectCrossOriginWrite(');
    const pairs = [...read('lib/net/crossOriginWrite.ts').matchAll(/rejected\('([a-z_]+)', (\d{3})\)/g)].map(
      (m) => [m[2], m[1]] as [string, string],
    );
    expect(pairs).toEqual([
      ['403', 'cross_site_request'],
      ['415', 'unsupported_media_type'],
    ]);
    if (calls) expect(missing(pairs, op.responses)).toEqual([]);
    else expect(missing(pairs, op.responses)).toEqual(pairs.map(([s, c]) => `${s} ${c}`));
  });

  it.each(OPERATIONS)('$name: サインインの確認を呼ぶなら、そのコードを同じ status で全部載せる', (op) => {
    const calls = /\brequire(Screen)?Session\(/.test(op.body());
    const pairs = errorStatusPairs(read('lib/siweSession.ts'));
    expect(pairs).toEqual([
      ['503', 'session_storage_unavailable'],
      ['401', 'unauthenticated'],
    ]);
    if (calls) expect(missing(pairs, op.responses)).toEqual([]);
  });

  it.each(OPERATIONS)('$name: 画面のウォレットとの照合を呼ぶときだけ、そのコードを同じ status で載せる', (op) => {
    const pairs = errorStatusPairs(read('lib/net/screenWallet.ts'));
    expect(pairs).toEqual([['401', 'session_mismatch']]);
    expect(missing(pairs, op.responses)).toEqual(op.body().includes('requireScreenSession(') ? [] : ['401 session_mismatch']);
  });

  it('POST resources: 入力の判定 (parseResourceInput) の理由は、handler がそれを返す status に、どれも載っている', () => {
    const forwarded = [...handler(RESOURCES, 'POST').matchAll(/error: parsed\.reason \}, \{ status: (\d{3})/g)].map((m) => m[1]);
    expect(forwarded).toHaveLength(1);
    const reasons = [...new Set([...parseResourceInputBody().matchAll(/reason: '([a-z_]+)'/g)].map((m) => m[1]))];
    expect(reasons.length).toBeGreaterThan(10);
    expect(missing(reasons.map((r) => [forwarded[0], r]), post)).toEqual([]);
  });

  it('POST resources: Arc の受取先の確認のコードは、同じ status に載っている', () => {
    const pairs = errorStatusPairs(read('lib/x402/arcPayToReachability.ts'));
    expect(pairs.length).toBe(3);
    expect(missing(pairs, post)).toEqual([]);
  });

  it('POST verify: verifySiweLogin のコードは、同じ status に載っている', () => {
    const pairs = [...read('lib/siwe.ts').matchAll(/status: (\d{3}), error: '([a-z_]+)'/g)].map(
      (m) => [m[1], m[2]] as [string, string],
    );
    expect(pairs.length).toBeGreaterThan(5);
    expect(missing(pairs, verify)).toEqual([]);
  });

  // 2026-12-06 のレビューで、nonce の 415 (text/plain 等を付けた POST) が記述から漏れていた。
  it('POST nonce: Content-Type を付けた POST の 415 が載っている', () => {
    expect(documentedCodes(nonce, '415')).toEqual(new Set(['unsupported_media_type']));
  });
});

describe('入力 schema と parseResourceInput の合否が代表の入力で一致する', () => {
  // format (uri) は ajv-formats が要る (直接の依存に無い) ので見ない。URL の形は pattern と parseResourceInput の担当。
  // 文字数は schema が code point、parseResourceInput が UTF-16 で数えるので、BMP の外の文字は比べない (description に書いた)。
  // 前後の空白・EIP-55 の checksum・private host も schema では表せないので比べない (description に書いた)。
  // schema は「送る形」を書く。server がゆるく受けて正規化する形 (前後の空白・大文字の scheme・usdc: '') は schema が断ってよい
  // (description に書いた)。逆向き (schema が通すのに server が断る) は、表せるものをここで比べる。
  const validate = new Ajv2020({ strict: false }).compile(LISTING_OPENAPI_SCHEMAS.SellerListingInput);
  const valid = {
    url: 'https://api.example.com/v1/report',
    description: 'Returns a JSON report.',
    priceJpyc: '5',
    category: 'data',
    attested: true,
  };
  const cases: [string, Record<string, unknown>, boolean][] = [
    ['必須だけ', valid, true],
    ['任意の項目をすべて', {
      ...valid,
      title: 'Report',
      trigger: 'When you need the report.',
      docsUrl: 'https://docs.example.com',
      license: 'Personal use',
      payTo: OWNER,
      usdc: { priceUsd: '0.10', payTo: OWNER, serviceName: 'Report', arc: false },
    }, true],
    ['任意の項目が空の文字列 (未設定と同じ)', { ...valid, title: '', trigger: '', docsUrl: '', license: '', payTo: '' }, true],
    ['usdc が null', { ...valid, usdc: null }, true],
    ['USDC の受取先と名前が空の文字列', { ...valid, usdc: { priceUsd: '1', payTo: '', serviceName: '' } }, true],
    ['利用条件が 61 字 (60 字に短くして保存)', { ...valid, license: 'a'.repeat(61) }, true],
    ['attested が無い', { ...valid, attested: undefined }, false],
    ['attested が false', { ...valid, attested: false }, false],
    ['URL が ftp', { ...valid, url: 'ftp://api.example.com/report' }, false],
    ['説明が空白だけ', { ...valid, description: '   ' }, false],
    ['カテゴリが空白だけ', { ...valid, category: '   ' }, false],
    ['価格が小数', { ...valid, priceJpyc: '1.5' }, false],
    ['価格が 0', { ...valid, priceJpyc: '0' }, false],
    ['価格が 10 桁', { ...valid, priceJpyc: '1000000000' }, false],
    ['価格が数値', { ...valid, priceJpyc: 5 }, false],
    ['説明が 281 字', { ...valid, description: 'a'.repeat(281) }, false],
    ['カテゴリが 41 字', { ...valid, category: 'a'.repeat(41) }, false],
    ['表示名が 61 字', { ...valid, title: 'a'.repeat(61) }, false],
    ['Docs URL が http', { ...valid, docsUrl: 'http://docs.example.com' }, false],
    ['Docs URL が https:// だけ', { ...valid, docsUrl: 'https://' }, false],
    ['受取先がアドレスでない', { ...valid, payTo: '0x1234' }, false],
    ['USDC の価格が 0.00', { ...valid, usdc: { priceUsd: '0.00' } }, false],
    ['USDC の価格が 7 桁の小数', { ...valid, usdc: { priceUsd: '0.0000001' } }, false],
    ['USDC の名前が空白だけ', { ...valid, usdc: { priceUsd: '1', serviceName: '   ' } }, false],
  ];
  it.each(cases)('%s', (_name, body, ok) => {
    const input = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
    expect(validate(input), JSON.stringify(validate.errors)).toBe(ok);
    expect(parseResourceInput(input, OWNER, { requireAttestation: true }).ok).toBe(ok);
  });
});

describe('サインインの cookie', () => {
  it('cookie の名前は本番の sessionCookieName() と同じ', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { sessionCookieName } = await import('@/lib/siwe');
    expect(LISTING_OPENAPI_SECURITY_SCHEMES.siweSession.name).toBe(sessionCookieName());
  });
});
