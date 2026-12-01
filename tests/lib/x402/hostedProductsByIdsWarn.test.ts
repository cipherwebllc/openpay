// @vitest-environment node
// getHostedProductsByIds の KV の失敗は 'storage' のまま、理由を warnThrottled で残す (/store の一覧の裏側の更新は、失敗しても
// 理由の無い console.error にしか残らない・lib/x402/storeListingCache.ts)。残すのは reason と status だけ (detail は残さない)。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  kvMget: vi.fn(),
  useRealKv: false,
  warnThrottled: vi.fn(),
}));

vi.mock('@/lib/kv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/kv')>();
  return {
    ...actual,
    // 既定はモック。本番の kvMget の解釈 (非配列・件数不一致は parse_error) を通すときだけ実物を使う。
    kvMget: (...args: Parameters<typeof actual.kvMget>) => (h.useRealKv ? actual.kvMget(...args) : h.kvMget(...args)),
  };
});
vi.mock('@/lib/warnThrottle', () => ({ warnThrottled: h.warnThrottled }));

import { getHostedProductsByIds } from '@/lib/x402/hostedStore';

const A = `h_${'a'.repeat(32)}`;
const B = `h_${'b'.repeat(32)}`;

beforeEach(() => {
  h.kvMget.mockReset();
  h.warnThrottled.mockReset();
  h.useRealKv = false;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('getHostedProductsByIds の KV の失敗', () => {
  it('KV の失敗は storage を返し、件数と reason・status を残す (detail は残さない)', async () => {
    h.kvMget.mockResolvedValue({ ok: false, reason: 'timeout', detail: 'Bearer secret-token' });
    expect(await getHostedProductsByIds([A, B])).toBe('storage');
    h.kvMget.mockResolvedValue({ ok: false, reason: 'http_error', status: 429 });
    expect(await getHostedProductsByIds([A])).toBe('storage');
    // detail が文字列でない応答 ({error: {...}}) でも返り値は変わらない。
    h.kvMget.mockResolvedValue({ ok: false, reason: 'http_error', detail: { message: 'unavailable' } });
    expect(await getHostedProductsByIds([B])).toBe('storage');
    expect(h.warnThrottled.mock.calls).toEqual([
      ['store.products.mget_failed', { count: 2, reason: 'timeout' }],
      ['store.products.mget_failed', { count: 1, reason: 'http_error', status: 429 }],
      ['store.products.mget_failed', { count: 1, reason: 'http_error' }],
    ]);
  });

  it('件数の合わない答えや配列でない答えは bad_shape として残す', async () => {
    h.kvMget.mockResolvedValue({ ok: true, value: [null] });
    expect(await getHostedProductsByIds([A, B])).toBe('storage');
    h.kvMget.mockResolvedValue({ ok: true, value: 'nope' });
    expect(await getHostedProductsByIds([A])).toBe('storage');
    expect(h.warnThrottled.mock.calls).toEqual([
      ['store.products.mget_failed', { count: 2, reason: 'bad_shape' }],
      ['store.products.mget_failed', { count: 1, reason: 'bad_shape' }],
    ]);
  });

  it('本番の kvMget では、件数の合わない応答は parse_error として残る', async () => {
    h.useRealKv = true;
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://kv.example.test');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ result: [null] }), { status: 200 })));
    expect(await getHostedProductsByIds([A, B])).toBe('storage');
    expect(h.warnThrottled).toHaveBeenCalledWith('store.products.mget_failed', { count: 2, reason: 'parse_error' });
  });

  it('警告の出力が投げても storage を返す (読み取りを例外に変えない)', async () => {
    h.warnThrottled.mockImplementation(() => {
      throw new Error('sentry down');
    });
    h.kvMget.mockResolvedValue({ ok: false, reason: 'timeout' });
    await expect(getHostedProductsByIds([A])).resolves.toBe('storage');
    h.kvMget.mockResolvedValue({ ok: true, value: [] });
    await expect(getHostedProductsByIds([A])).resolves.toBe('storage');
  });

  it('正常な答え (見つからない商品を含む) では警告を出さない', async () => {
    h.kvMget.mockResolvedValue({ ok: true, value: [null, null] });
    expect(await getHostedProductsByIds([A, B])).toEqual([]);
    expect(await getHostedProductsByIds(['not-an-id'])).toEqual([]);
    expect(h.warnThrottled).not.toHaveBeenCalled();
  });
});
