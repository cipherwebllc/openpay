import { beforeEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ enableHandles: true }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableHandles() {
        return flags.enableHandles;
      },
    },
  };
});
const card = vi.hoisted(() => ({ matchTipHandleCard: vi.fn() }));
vi.mock('@/lib/tipHandleCard', () => card);

import { GET } from '@/app/api/handle/[handle]/tip-card/route';

const TO = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const call = (handle: string, to: string | null = TO) =>
  GET(new Request(`http://x/api/handle/${handle}/tip-card${to === null ? '' : `?to=${to}`}`), {
    params: Promise.resolve({ handle }),
  });

beforeEach(() => {
  flags.enableHandles = true;
  card.matchTipHandleCard.mockReset();
});

describe('GET /api/handle/{handle}/tip-card', () => {
  it('一致 → 200 match と名前・アバター (no-store)', async () => {
    card.matchTipHandleCard.mockResolvedValue({ status: 'match', name: '山田', avatar: 'https://example.com/a.png' });
    const res = await call('alice');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toStrictEqual({ ok: true, status: 'match', name: '山田', avatar: 'https://example.com/a.png' });
    expect(card.matchTipHandleCard).toHaveBeenCalledWith('alice', TO);
  });

  it('@ 付き・大文字・エンコードされた handle と checksum の受取先も正規化して照会する', async () => {
    card.matchTipHandleCard.mockResolvedValue({ status: 'match' });
    const res = await call('%40Alice', TO);
    expect(await res.json()).toStrictEqual({ ok: true, status: 'match' });
    expect(card.matchTipHandleCard).toHaveBeenCalledWith('alice', TO);
  });

  it.each([
    ['mismatch', { status: 'mismatch' }],
    ['not_found', { status: 'not_found' }],
  ] as const)('%s → 200 で状態だけ (名前・アバター・受取先を返さない)', async (status, result) => {
    card.matchTipHandleCard.mockResolvedValue(result);
    const res = await call('alice');
    expect(res.status).toBe(200);
    expect(await res.json()).toStrictEqual({ ok: true, status });
  });

  it('KV が使えない → 503 unavailable', async () => {
    card.matchTipHandleCard.mockResolvedValue('unavailable');
    const res = await call('alice');
    expect(res.status).toBe(503);
    expect(await res.json()).toStrictEqual({ ok: false, error: 'unavailable' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    ['形式の違う handle', 'a-b', TO, 'invalid_handle'],
    ['短い handle', 'al', TO, 'invalid_handle'],
    ['受取先なし', 'alice', null, 'invalid_to'],
    ['受取先が address でない', 'alice', 'not-an-address', 'invalid_to'],
  ])('%s → 400 (照会しない)', async (_label, handle, to, error) => {
    const res = await call(handle, to);
    expect(res.status).toBe(400);
    expect(await res.json()).toStrictEqual({ ok: false, error });
    expect(card.matchTipHandleCard).not.toHaveBeenCalled();
  });

  it.each(['%', 'al%ce', '%E0%A4%A'])('壊れた %% を含む handle %s → 投げずに 400 (照会しない)', async (raw) => {
    const res = await GET(new Request(`http://x/api/handle/x/tip-card?to=${TO}`), {
      params: Promise.resolve({ handle: raw }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toStrictEqual({ ok: false, error: 'invalid_handle' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(card.matchTipHandleCard).not.toHaveBeenCalled();
  });

  it('予約語の handle も照会する (/@handle のページと同じ扱い)', async () => {
    card.matchTipHandleCard.mockResolvedValue({ status: 'not_found' });
    const res = await call('admin');
    expect(res.status).toBe(200);
    expect(card.matchTipHandleCard).toHaveBeenCalledWith('admin', TO);
  });

  it('NEXT_PUBLIC_ENABLE_HANDLES が OFF → 404 (照会しない)', async () => {
    flags.enableHandles = false;
    const res = await call('alice');
    expect(res.status).toBe(404);
    expect(card.matchTipHandleCard).not.toHaveBeenCalled();
  });
});
