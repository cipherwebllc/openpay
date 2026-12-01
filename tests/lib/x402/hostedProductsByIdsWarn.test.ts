// @vitest-environment node
// getHostedProductsByIds の KV の失敗は 'storage' のまま、理由を warnThrottled で残す (/store の一覧の裏側の更新は、失敗しても
// 理由の無い console.error にしか残らない・lib/x402/storeListingCache.ts)。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  kvMget: vi.fn(),
  warnThrottled: vi.fn(),
}));

vi.mock('@/lib/kv', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/kv')>()),
  kvMget: h.kvMget,
}));
vi.mock('@/lib/warnThrottle', () => ({ warnThrottled: h.warnThrottled }));

import { getHostedProductsByIds } from '@/lib/x402/hostedStore';

const A = `h_${'a'.repeat(32)}`;
const B = `h_${'b'.repeat(32)}`;

beforeEach(() => {
  h.kvMget.mockReset();
  h.warnThrottled.mockReset();
});

describe('getHostedProductsByIds の KV の失敗', () => {
  it('KV の失敗は storage を返し、件数と理由 (detail は 120 字まで) を残す', async () => {
    h.kvMget.mockResolvedValue({ ok: false, reason: 'timeout', detail: 'y'.repeat(300) });
    expect(await getHostedProductsByIds([A, B])).toBe('storage');
    expect(h.warnThrottled).toHaveBeenCalledWith('store.products.mget_failed', {
      count: 2,
      reason: 'timeout',
      detail: 'y'.repeat(120),
    });
  });

  it('HTTP の失敗は status も残す', async () => {
    h.kvMget.mockResolvedValue({ ok: false, reason: 'http_error', status: 429 });
    expect(await getHostedProductsByIds([A])).toBe('storage');
    expect(h.warnThrottled).toHaveBeenCalledWith('store.products.mget_failed', {
      count: 1,
      reason: 'http_error',
      status: 429,
    });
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

  it('正常な答え (見つからない商品を含む) では警告を出さない', async () => {
    h.kvMget.mockResolvedValue({ ok: true, value: [null, null] });
    expect(await getHostedProductsByIds([A, B])).toEqual([]);
    expect(await getHostedProductsByIds(['not-an-id'])).toEqual([]);
    expect(h.warnThrottled).not.toHaveBeenCalled();
  });
});
