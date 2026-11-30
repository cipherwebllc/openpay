import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

// unstable_cache の最小の擬似実装: キーごとに解決した値だけを JSON で覚え (Data Cache と同じく直列化を通す)、
// 例外は覚えない (Next の挙動と同じ)。revalidateTag はそのタグの値を捨てる。
const cache = vi.hoisted(() => ({
  stored: new Map<string, { value: string; tags: string[] }>(),
  calls: [] as { keyParts: string[]; options: { revalidate?: number; tags?: string[] } }[],
  revalidateTag: vi.fn((tag: string) => {
    for (const [key, entry] of cache.stored) if (entry.tags.includes(tag)) cache.stored.delete(key);
  }),
}));
vi.mock('next/cache', () => ({
  unstable_cache:
    (fn: () => Promise<unknown>, keyParts: string[], options: { revalidate?: number; tags?: string[] }) =>
    async () => {
      cache.calls.push({ keyParts, options });
      const key = keyParts.join('|');
      const hit = cache.stored.get(key);
      if (hit) return JSON.parse(hit.value);
      const value = await fn();
      cache.stored.set(key, { value: JSON.stringify(value), tags: options.tags ?? [] });
      return JSON.parse(JSON.stringify(value));
    },
  revalidateTag: cache.revalidateTag,
}));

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

const resolveHandle = vi.hoisted(() => vi.fn());
vi.mock('@/lib/handleStore', () => ({ resolveHandle }));
const warnThrottled = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warnThrottle', () => ({ warnThrottled }));

import {
  TIP_HANDLE_CARD_CACHE_KEY,
  TIP_HANDLE_CARD_REVALIDATE_SEC,
  TIP_HANDLE_CARD_WAIT_MS,
  invalidateTipHandleCard,
  matchTipHandleCard,
  readTipHandleCard,
  tipHandleAvatarFor,
  tipHandleCardTag,
} from '@/lib/tipHandleCard';

const TO = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const OTHER = '0x000000000000000000000000000000000000dEaD';
const AVATAR = 'https://example.com/avatar.png';

function record(over: { avatar?: string | null; name?: string; to?: string } = {}) {
  return {
    ok: true,
    record: {
      owner: '0x1111111111111111111111111111111111111111',
      config: {
        to: over.to ?? TO,
        ...(over.name !== undefined ? { name: over.name } : { name: '山田太郎' }),
        methods: [{ token: 'jpyc', chain: 'polygon' }],
      },
      profile: {
        bio: '秘密ではないが写さない',
        ...(over.avatar === null ? {} : { avatar: over.avatar ?? AVATAR }),
      },
      storefront: { chain: 'polygon' },
      createdAt: 1,
      updatedAt: 2,
    },
  };
}

beforeEach(() => {
  cache.stored.clear();
  cache.calls.length = 0;
  cache.revalidateTag.mockClear();
  flags.enableHandles = true;
  resolveHandle.mockReset();
  warnThrottled.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('readTipHandleCard (写し)', () => {
  it('写しは受取先 (小文字)・アバター・名前だけ (owner・bio・お店は入れない)', async () => {
    resolveHandle.mockResolvedValue(record());
    expect(await readTipHandleCard('alice')).toStrictEqual({
      found: true,
      to: TO.toLowerCase(),
      avatar: AVATAR,
      name: '山田太郎',
    });
  });

  it('アバター・名前が無いときはキーを持たない (初回と 2 回目で同じ形)', async () => {
    resolveHandle.mockResolvedValue(record({ avatar: null, name: '  ' }));
    const first = await readTipHandleCard('alice');
    const second = await readTipHandleCard('alice');
    expect(first).toStrictEqual({ found: true, to: TO.toLowerCase() });
    expect(second).toStrictEqual(first);
    expect(resolveHandle).toHaveBeenCalledTimes(1);
  });

  it('https でないアバターは写さない', async () => {
    resolveHandle.mockResolvedValue(record({ avatar: 'http://example.com/a.png' }));
    expect(await readTipHandleCard('alice')).toStrictEqual({
      found: true,
      to: TO.toLowerCase(),
      name: '山田太郎',
    });
  });

  it('プロフが無いこともためる (2 回目は KV を読まない)', async () => {
    resolveHandle.mockResolvedValue({ ok: true, record: null });
    expect(await readTipHandleCard('ghost')).toStrictEqual({ found: false });
    expect(await readTipHandleCard('ghost')).toStrictEqual({ found: false });
    expect(resolveHandle).toHaveBeenCalledTimes(1);
  });

  it('KV の失敗はためない・reject しない・警告する', async () => {
    resolveHandle.mockResolvedValue({ ok: false });
    expect(await readTipHandleCard('alice')).toBe('unavailable');
    expect(await readTipHandleCard('alice')).toBe('unavailable');
    expect(resolveHandle).toHaveBeenCalledTimes(2);
    expect(warnThrottled).toHaveBeenCalledWith('tip.handle_card.unavailable', { reason: 'kv' });
  });

  it('KV の例外も unavailable (reject しない)', async () => {
    resolveHandle.mockRejectedValue(new Error('boom'));
    expect(await readTipHandleCard('alice')).toBe('unavailable');
    expect(warnThrottled).toHaveBeenCalledWith('tip.handle_card.unavailable', { reason: 'cache' });
  });

  it('形式の違う handle は KV もキャッシュも読まない', async () => {
    expect(await readTipHandleCard('a-b')).toBe('unavailable');
    expect(resolveHandle).not.toHaveBeenCalled();
    expect(cache.calls).toHaveLength(0);
  });

  it('キャッシュのキー・1 時間・タグは正規化した handle', async () => {
    resolveHandle.mockResolvedValue(record());
    await readTipHandleCard('@Alice');
    expect(resolveHandle).toHaveBeenCalledWith('alice');
    expect(cache.calls[0]).toStrictEqual({
      keyParts: [TIP_HANDLE_CARD_CACHE_KEY, 'alice'],
      options: { revalidate: TIP_HANDLE_CARD_REVALIDATE_SEC, tags: [tipHandleCardTag('alice')] },
    });
    expect(TIP_HANDLE_CARD_CACHE_KEY).toBe('tip-handle-card:v1');
    expect(TIP_HANDLE_CARD_REVALIDATE_SEC).toBe(3600);
    expect(tipHandleCardTag('alice')).toBe('tip-handle-card:alice');
  });
});

describe('matchTipHandleCard (唯一の照合)', () => {
  it('受取先が同じ (大文字小文字は問わない) → match とアバター・名前', async () => {
    resolveHandle.mockResolvedValue(record());
    const expected = { status: 'match', avatar: AVATAR, name: '山田太郎' };
    expect(await matchTipHandleCard('alice', TO)).toStrictEqual(expected);
    expect(await matchTipHandleCard('@Alice', TO.toLowerCase())).toStrictEqual(expected);
  });

  it('アバターが無くても一致なら match (アバターのキーは無い)', async () => {
    resolveHandle.mockResolvedValue(record({ avatar: null }));
    expect(await matchTipHandleCard('alice', TO)).toStrictEqual({ status: 'match', name: '山田太郎' });
  });

  it('受取先が違う → mismatch (記録の受取先・アバター・名前を返さない)', async () => {
    resolveHandle.mockResolvedValue(record());
    expect(await matchTipHandleCard('alice', OTHER)).toStrictEqual({ status: 'mismatch' });
  });

  it('to が address でない → mismatch', async () => {
    resolveHandle.mockResolvedValue(record());
    expect(await matchTipHandleCard('alice', 'not-an-address')).toStrictEqual({ status: 'mismatch' });
  });

  it('プロフが無い → not_found・KV の失敗 → unavailable', async () => {
    resolveHandle.mockResolvedValueOnce({ ok: true, record: null });
    expect(await matchTipHandleCard('ghost', TO)).toStrictEqual({ status: 'not_found' });
    resolveHandle.mockResolvedValueOnce({ ok: false });
    expect(await matchTipHandleCard('alice', TO)).toBe('unavailable');
  });
});

describe('tipHandleAvatarFor (チップのページ)', () => {
  it('一致 → アバター・不一致/無い/失敗 → undefined', async () => {
    resolveHandle.mockResolvedValue(record());
    expect(await tipHandleAvatarFor('alice', TO)).toBe(AVATAR);
    expect(await tipHandleAvatarFor('alice', OTHER)).toBeUndefined();

    cache.stored.clear();
    resolveHandle.mockResolvedValue(record({ avatar: null }));
    expect(await tipHandleAvatarFor('alice', TO)).toBeUndefined();

    cache.stored.clear();
    resolveHandle.mockResolvedValue({ ok: false });
    expect(await tipHandleAvatarFor('alice', TO)).toBeUndefined();
  });

  it('NEXT_PUBLIC_ENABLE_HANDLES が OFF → 何も読まない', async () => {
    flags.enableHandles = false;
    resolveHandle.mockResolvedValue(record());
    expect(await tipHandleAvatarFor('alice', TO)).toBeUndefined();
    expect(resolveHandle).not.toHaveBeenCalled();
    expect(cache.calls).toHaveLength(0);
  });

  it(`値が無い照会は ${TIP_HANDLE_CARD_WAIT_MS} ms で打ち切って undefined (reject しない)`, async () => {
    vi.useFakeTimers();
    resolveHandle.mockReturnValue(new Promise(() => {}));
    const pending = tipHandleAvatarFor('alice', TO);
    await vi.advanceTimersByTimeAsync(TIP_HANDLE_CARD_WAIT_MS - 1);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeUndefined();
  });
});

describe('invalidateTipHandleCard (保存・解放の後)', () => {
  it('正規化した handle のタグを捨て、次の照会で読み直す', async () => {
    resolveHandle.mockResolvedValue(record());
    await readTipHandleCard('alice');
    invalidateTipHandleCard('@Alice');
    expect(cache.revalidateTag).toHaveBeenCalledWith('tip-handle-card:alice');
    resolveHandle.mockResolvedValue(record({ avatar: 'https://example.com/new.png' }));
    expect(await tipHandleAvatarFor('alice', TO)).toBe('https://example.com/new.png');
    expect(resolveHandle).toHaveBeenCalledTimes(2);
  });

  it('revalidateTag が throw しても throw しない (保存・解放の応答に波及させない)', () => {
    cache.revalidateTag.mockImplementationOnce(() => {
      throw new Error('outside request scope');
    });
    expect(() => invalidateTipHandleCard('alice')).not.toThrow();
    expect(warnThrottled).toHaveBeenCalledWith('tip.handle_card.invalidate_failed');
  });

  it('形式の違う handle は何もしない', () => {
    invalidateTipHandleCard('a-b');
    expect(cache.revalidateTag).not.toHaveBeenCalled();
  });
});
