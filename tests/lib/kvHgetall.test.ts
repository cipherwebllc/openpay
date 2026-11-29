// kvHgetall (運営の掲載の印の一覧が読む): Upstash REST の HGETALL は field と値を交互に並べた平たい配列で返す。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('kvHgetall', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://direct.upstash.io');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'direct-token');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function hgetall(result: unknown) {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ result }) });
    vi.stubGlobal('fetch', fetchMock);
    const { kvHgetall } = await import('@/lib/kv');
    return { res: await kvHgetall('shops:agent-delisted'), fetchMock };
  }

  it('平たい配列 → field → 値の Map (順は保つ)・HGETALL をその key で送る', async () => {
    const { res, fetchMock } = await hgetall(['alice', '0xaa', 'bob', '0xbb']);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect([...res.value]).toEqual([['alice', '0xaa'], ['bob', '0xbb']]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(['HGETALL', 'shops:agent-delisted']);
  });

  it('空配列 (key が無い) → 空の Map', async () => {
    const { res } = await hgetall([]);
    expect(res.ok && res.value.size).toBe(0);
  });

  it('値が空文字でも対応を取り違えない', async () => {
    const { res } = await hgetall(['a', '', 'b', 'x']);
    expect(res.ok && [...res.value]).toEqual([['a', ''], ['b', 'x']]);
  });

  it.each([
    ['奇数長', ['alice', '0xaa', 'bob']],
    ['文字列でない値 (数)', ['alice', 1]],
    ['文字列でない field (null)', [null, 'x']],
    ['入れ子の配列', [['a', 'b']]],
    ['配列でない (文字列)', 'alice'],
    ['配列でない (数)', 2],
    ['null', null],
  ])('%s → parse_error (対応を取り違えて読ませない)', async (_name, result) => {
    const { res } = await hgetall(result);
    expect(res).toMatchObject({ ok: false, reason: 'parse_error' });
  });
});
