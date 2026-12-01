// Store 掲載インデックス (P2) の単体テスト。
// 設計フェンス: index はヒント・真実は商品レコード側 (読出側の再検証が前提)。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kvMocks = vi.hoisted(() => ({
  evalCalls: [] as Array<{ script: string; keys: string[]; args: string[] }>,
  evalImpl: (async () => ({ ok: true as const, value: 1 })) as (
    script: string,
    keys: string[],
    args: string[],
  ) => Promise<{ ok: boolean; value?: unknown }>,
}));

vi.mock('@/lib/kv', () => ({
  kvEval: async (script: string, keys: string[], args: string[]) => {
    kvMocks.evalCalls.push({ script, keys, args });
    return kvMocks.evalImpl(script, keys, args);
  },
}));
vi.mock('@/lib/x402/hostedStore', () => ({
  getHostedProductsByIds: async (ids: string[]) => ids.map((id) => ({ id })),
}));
const warnThrottled = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warnThrottle', () => ({ warnThrottled }));

const ID = `h_${'a'.repeat(32)}`;

async function mod() {
  return import('@/lib/x402/storeIndex');
}

beforeEach(() => {
  vi.resetModules();
  kvMocks.evalCalls.length = 0;
  kvMocks.evalImpl = async () => ({ ok: true, value: 1 });
  warnThrottled.mockClear();
});

describe('storeIndex', () => {
  it('touchStoreIndex: ZADD (score=updatedAt) を index key に対して発行する', async () => {
    const m = await mod();
    await m.touchStoreIndex(ID, 1234);
    expect(kvMocks.evalCalls).toHaveLength(1);
    const call = kvMocks.evalCalls[0];
    expect(call.script).toContain('ZADD');
    expect(call.keys).toEqual([m.STORE_INDEX_KEY]);
    expect(call.args).toEqual([ID, '1234']);
  });

  it('touchStoreIndex: 不正 id は KV に触れない・KV 例外/失敗でも throw しない (no-throw 契約)', async () => {
    const m = await mod();
    await m.touchStoreIndex('not-an-id', 1);
    expect(kvMocks.evalCalls).toHaveLength(0);
    kvMocks.evalImpl = async () => {
      throw new Error('kv down');
    };
    await expect(m.touchStoreIndex(ID, 1)).resolves.toBeUndefined();
    kvMocks.evalImpl = async () => ({ ok: false });
    await expect(m.touchStoreIndex(ID, 2)).resolves.toBeUndefined();
  });

  it('listStoreIndexIds: ZREVRANGE + ブロックリスト (SMEMBERS を 1 回) を Lua 内で適用し、不正 id を落とす', async () => {
    const m = await mod();
    kvMocks.evalImpl = async () => ({
      ok: true,
      value: [3, [ID, 'garbage', `h_${'b'.repeat(32)}`]],
    });
    const ids = await m.listStoreIndexIds(10);
    expect(ids).toEqual([ID, `h_${'b'.repeat(32)}`]);
    const call = kvMocks.evalCalls[0];
    expect(call.script).toContain('ZREVRANGE');
    // 除外は SMEMBERS 1 回で読む (id ごとの SISMEMBER はコマンド数が id の数だけ増える・2026-12-02)。
    expect(call.script).toContain('SMEMBERS');
    expect(call.script).not.toContain('SISMEMBER');
    expect(call.keys).toEqual([m.STORE_INDEX_KEY, m.STORE_BLOCKLIST_KEY]);
    expect(call.args).toEqual(['200', '0']);
  });

  it('listStoreIndexIds: KV 障害は null (空配列と区別し呼び出し側が 503 に倒せる)', async () => {
    const m = await mod();
    kvMocks.evalImpl = async () => ({ ok: false });
    expect(await m.listStoreIndexIds()).toBeNull();
  });

  it('listStoreIndexIds: 壊れたページは空一覧や次ページとして扱わない', async () => {
    const m = await mod();
    for (const value of [null, [], [-1, []], [201, []], ['1', []], [1, null]]) {
      kvMocks.evalImpl = async () => ({ ok: true, value });
      expect(await m.listStoreIndexIds()).toBeNull();
    }
    expect(kvMocks.evalCalls).toHaveLength(6);
    // 壊れた形も理由つきで残す (KV の失敗と区別できる)。
    expect(warnThrottled).toHaveBeenCalledTimes(6);
    for (const [event, fields] of warnThrottled.mock.calls) {
      expect(event).toBe('store.index.list_failed');
      expect(fields).toEqual({ page: 0, reason: 'bad_shape' });
    }
  });

  it('listStoreIndexIds: KV の失敗の理由 (reason・status) を warnThrottled で残し、detail は残さない', async () => {
    const m = await mod();
    // detail は fetch の例外や KV の応答の文そのもの (接続先や token を含みうる・文字列とも限らない)。
    kvMocks.evalImpl = async () => ({ ok: false, reason: 'http_error', status: 429, detail: 'Bearer secret-token' });
    expect(await m.listStoreIndexIds()).toBeNull();
    expect(warnThrottled).toHaveBeenCalledWith('store.index.list_failed', { page: 0, reason: 'http_error', status: 429 });
    warnThrottled.mockClear();
    kvMocks.evalImpl = async () => ({ ok: false, reason: 'http_error', detail: { message: 'unavailable' } });
    expect(await m.listStoreIndexIds()).toBeNull();
    // status が無い失敗は、その項目を入れない。
    expect(warnThrottled).toHaveBeenCalledWith('store.index.list_failed', { page: 0, reason: 'http_error' });
  });

  it('listStoreIndexIds: 警告の出力が投げても null を返す (一覧の読み取りを例外に変えない)', async () => {
    const m = await mod();
    warnThrottled.mockImplementation(() => {
      throw new Error('sentry down');
    });
    try {
      kvMocks.evalImpl = async () => ({ ok: false, reason: 'timeout' });
      await expect(m.listStoreIndexIds()).resolves.toBeNull();
      kvMocks.evalImpl = async () => ({ ok: true, value: null });
      await expect(m.listStoreIndexIds()).resolves.toBeNull();
    } finally {
      warnThrottled.mockReset();
    }
  });

  it('listStoreIndexIds: 2 ページ目の失敗はそのページの番号を残す', async () => {
    const m = await mod();
    let calls = 0;
    kvMocks.evalImpl = async () => {
      calls += 1;
      return calls === 1
        ? { ok: true, value: [200, [`h_${'b'.repeat(32)}`]] }
        : { ok: false, reason: 'network_error', detail: 'fetch failed' };
    };
    expect(await m.listStoreIndexIds()).toBeNull();
    expect(warnThrottled).toHaveBeenCalledTimes(1);
    expect(warnThrottled).toHaveBeenCalledWith('store.index.list_failed', { page: 1, reason: 'network_error' });
  });

  it('listStoreIndexIds: 正常な走査では警告を出さない', async () => {
    const m = await mod();
    kvMocks.evalImpl = async () => ({ ok: true, value: [1, [ID]] });
    expect(await m.listStoreIndexIds()).toEqual([ID]);
    expect(warnThrottled).not.toHaveBeenCalled();
  });

  it('listStoreIndexIds: ページ間の更新で再登場した id は枠を二重に消費しない', async () => {
    const m = await mod();
    const second = `h_${'b'.repeat(32)}`;
    kvMocks.evalImpl = async (_script, _keys, args) => ({
      ok: true,
      value: args[1] === '0' ? [200, [ID]] : [2, [ID, second]],
    });
    expect(await m.listStoreIndexIds(2)).toEqual([ID, second]);
    expect(kvMocks.evalCalls.map((call) => call.args)).toEqual([['200', '0'], ['200', '200']]);
  });

  it('listStoreIndexIds: limit は上限 (STORE_INDEX_MAX_IDS) と下限 1 に clamp される', async () => {
    const m = await mod();
    const ids = Array.from({ length: m.STORE_INDEX_MAX_IDS }, (_, n) => `h_${n.toString(16).padStart(32, '0')}`);
    kvMocks.evalImpl = async () => ({ ok: true, value: [ids.length, ids] });
    expect(await m.listStoreIndexIds(99999)).toEqual(ids);
    expect(kvMocks.evalCalls[0].args).toEqual([String(m.STORE_INDEX_MAX_IDS), '0']);
    expect(await m.listStoreIndexIds(0)).toEqual([ids[0]]);
    expect(kvMocks.evalCalls[1].args).toEqual(['200', '0']);
    expect(kvMocks.evalCalls).toHaveLength(2);
  });
});
