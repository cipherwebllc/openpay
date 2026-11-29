// feed / calls の取得の失敗が、今までどおりの message に加えて HTTP の status を持つことを検証する。
// トークンの失効は「401 かつ invalid_token」で決める (hooks/useOrderStaffToken.ts の isInvalidOrderTokenError)。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchOrderFeed } from '@/hooks/useOrderFeed';
import { fetchOrderCalls } from '@/hooks/useOrderCalls';
import { isInvalidOrderTokenError } from '@/hooks/useOrderStaffToken';

function stubFetch(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
}

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('失敗するはずの取得が成功した');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ['fetchOrderFeed', () => fetchOrderFeed('a'.repeat(43))],
  ['fetchOrderCalls', () => fetchOrderCalls('a'.repeat(43))],
] as const)('%s の失敗', (_name, run) => {
  it('401 invalid_token: message は今までどおり・status は 401 → トークンの失効と判定する', async () => {
    stubFetch(401, { ok: false, error: 'invalid_token' });
    const error = await failure(run);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('invalid_token');
    expect((error as Error & { status?: number }).status).toBe(401);
    expect(isInvalidOrderTokenError(error)).toBe(true);
  });

  it('503 kv_error: message は今までどおり・status は 503 → 失効ではない', async () => {
    stubFetch(503, { ok: false, error: 'kv_error' });
    const error = await failure(run);
    expect((error as Error).message).toBe('kv_error');
    expect((error as Error & { status?: number }).status).toBe(503);
    expect(isInvalidOrderTokenError(error)).toBe(false);
  });

  it('error の無い失敗: message は今までどおり http_<status>', async () => {
    stubFetch(500, {});
    const error = await failure(run);
    expect((error as Error).message).toBe('http_500');
    expect(isInvalidOrderTokenError(error)).toBe(false);
  });

  it('401 でも error が invalid_token でなければ失効ではない (SIWE の未サインインなど)', async () => {
    stubFetch(401, { ok: false, error: 'unauthorized' });
    expect(isInvalidOrderTokenError(await failure(run))).toBe(false);
  });
});
