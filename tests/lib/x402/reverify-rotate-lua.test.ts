// @vitest-environment node
// 監査 R2-H-01 の b: 公開待ちの LIST (x402:resources:pending) は、毎時の再検証が REVERIFY_ROTATE_PENDING で末尾から最大 5 件を
// 先頭へ回して確かめる (RPOPLPUSH・LRANGE の 500 件の窓が無い)。本物の Lua を wasmoon で実行し、件数ごとの回り方・回している
// 間の登録 (LPUSH) と公開 (LREM) で飢える id が無いこと・応答の形の検査を確かめる。削除済みを消す REVERIFY_DROP_DEAD_PENDING の
// 場合分けは tests/lib/x402/reverify-list-move-lua.test.ts (§3 の 14・15)。
// ⚠️ node 環境が必須 (wasmoon の WASM 初期化が jsdom では失敗する)。scripts/lib/luaRealTests.mjs に登録する。
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeRedisLuaEngine, createFakeRedisStore, runRedisLua, type FakeRedisStore } from '../../_helpers/redisLua';

const holder = vi.hoisted(() => ({
  store: null as FakeRedisStore | null,
  // 応答を差し替える (形の検査用)。null なら本物の Lua を実行する。
  reply: null as unknown,
}));

vi.mock('@/lib/kv', () => ({
  kvEval: async (script: string, keys: string[], args: string[]) => {
    if (holder.reply !== null) return { ok: true as const, value: holder.reply };
    try {
      return { ok: true as const, value: await runRedisLua(script, keys, args, holder.store!) };
    } catch (error) {
      // 本物の kvEval と同じく、Lua の誤り (WRONGTYPE 等) は KV の失敗として返す。
      return { ok: false as const, reason: 'http_error', status: 400, detail: String(error) };
    }
  },
}));

import { RESOURCES_PENDING } from '@/lib/x402/registry';
import {
  REVERIFY_PENDING_BATCH_LIMIT,
  REVERIFY_ROTATE_PENDING,
  rotatePendingReverifyIds,
} from '@/lib/x402/reverify';

let store: FakeRedisStore;

beforeEach(() => {
  store = createFakeRedisStore(1_700_000_000_000);
  holder.store = store;
  holder.reply = null;
});
afterAll(closeRedisLuaEngine);

const pending = () => [...(store.lists.get(RESOURCES_PENDING) ?? [])];
const ids = (count: number, prefix = 'p') => Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(4, '0')}`);

describe('件数ごとの回り方', () => {
  it('0 件 (key が無い) → 長さ 0・id なし・key を作らない', async () => {
    expect(await rotatePendingReverifyIds()).toEqual({ length: 0, ids: [] });
    expect(store.lists.has(RESOURCES_PENDING)).toBe(false);
    expect(store.strings.has(RESOURCES_PENDING)).toBe(false);
  });

  it('5 件未満 (3 件) → 全部を末尾から 1 回ずつ・回した後の並びは元のまま', async () => {
    store.lists.set(RESOURCES_PENDING, ['a', 'b', 'c']);
    expect(await rotatePendingReverifyIds()).toEqual({ length: 3, ids: ['c', 'b', 'a'] });
    expect(pending()).toEqual(['a', 'b', 'c']);
  });

  it('1 件 → その 1 件', async () => {
    store.lists.set(RESOURCES_PENDING, ['only']);
    expect(await rotatePendingReverifyIds()).toEqual({ length: 1, ids: ['only'] });
    expect(pending()).toEqual(['only']);
  });

  it('5 件ちょうど → 全部を 1 回ずつ', async () => {
    store.lists.set(RESOURCES_PENDING, ['a', 'b', 'c', 'd', 'e']);
    expect(await rotatePendingReverifyIds()).toEqual({ length: 5, ids: ['e', 'd', 'c', 'b', 'a'] });
    expect(pending()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('6 件 → 末尾の 5 件が先頭へ回り、残った 1 件は次の回の最初', async () => {
    store.lists.set(RESOURCES_PENDING, ['a', 'b', 'c', 'd', 'e', 'f']);
    expect(await rotatePendingReverifyIds()).toEqual({ length: 6, ids: ['f', 'e', 'd', 'c', 'b'] });
    expect(pending()).toEqual(['b', 'c', 'd', 'e', 'f', 'a']);
    expect(await rotatePendingReverifyIds()).toEqual({ length: 6, ids: ['a', 'f', 'e', 'd', 'c'] });
  });

  it('既定の枠は REVERIFY_PENDING_BATCH_LIMIT (5) 件', async () => {
    expect(REVERIFY_PENDING_BATCH_LIMIT).toBe(5);
    store.lists.set(RESOURCES_PENDING, ids(20));
    expect((await rotatePendingReverifyIds())!.ids).toHaveLength(REVERIFY_PENDING_BATCH_LIMIT);
  });

  it('n=0 → 長さだけ返し、LIST を動かさない', async () => {
    store.lists.set(RESOURCES_PENDING, ['a', 'b']);
    expect(await rotatePendingReverifyIds(0)).toEqual({ length: 2, ids: [] });
    expect(pending()).toEqual(['a', 'b']);
  });

  it.each(['-1', 'x', ''])('Lua に 1 未満・数でない n (%j) → 長さだけ返す', async (n) => {
    store.lists.set(RESOURCES_PENDING, ['a']);
    expect(await runRedisLua(REVERIFY_ROTATE_PENDING, [RESOURCES_PENDING], [n], store)).toEqual([1]);
    expect(pending()).toEqual(['a']);
  });

  it.each([501, 1_000])('%i 件 → 全 id が ceil(M/5) 回のうちに 1 回ずつ選ばれる (窓の外が無い)', async (count) => {
    const all = ids(count);
    store.lists.set(RESOURCES_PENDING, [...all]);
    const runs = Math.ceil(count / REVERIFY_PENDING_BATCH_LIMIT);
    const picked: string[] = [];
    for (let run = 0; run < runs; run += 1) {
      const got = await rotatePendingReverifyIds();
      expect(got!.length).toBe(count);
      picked.push(...got!.ids);
    }
    // 最初の M 件は全 id の並べ替え (重複なし・漏れなし)。
    expect(new Set(picked.slice(0, count)).size).toBe(count);
    expect([...picked.slice(0, count)].sort()).toEqual([...all].sort());
    // 回しても LIST の id と件数は変わらない。
    expect(pending()).toHaveLength(count);
    expect(new Set(pending())).toEqual(new Set(all));
  }, 120_000);
});

describe('回している間の登録 (LPUSH) と公開 (LREM) で飢える id が無い', () => {
  it('毎回 1 件を先頭に足し、1 件を LIST の途中から消しても、どの id も ceil(最大の長さ/5) 回のうちに選ばれる', async () => {
    store.lists.set(RESOURCES_PENDING, ids(12));
    // id → 最後に選ばれた (または LIST に入った) 回。
    const since = new Map<string, number>(ids(12).map((id) => [id, 0]));
    let maxLength = 12;
    let worstGap = 0;
    for (let run = 1; run <= 60; run += 1) {
      // 新しい公開待ちの登録 (CAS_CREATE の LPUSH)。
      const fresh = `new${run}`;
      await runRedisLua("redis.call('LPUSH',KEYS[1],ARGV[1]); return 1", [RESOURCES_PENDING], [fresh], store);
      since.set(fresh, run);
      // 別の経路 (編集・削除・公開) で LIST の途中の 1 件が抜ける (LREM)。末尾の 5 件は抜かない (抜くと選ばれる前に消える)。
      const list = pending();
      const leaving = list[Math.floor(list.length / 3)];
      await runRedisLua("redis.call('LREM',KEYS[1],0,ARGV[1]); return 1", [RESOURCES_PENDING], [leaving], store);
      since.delete(leaving);
      maxLength = Math.max(maxLength, list.length);

      const got = await rotatePendingReverifyIds();
      for (const id of got!.ids) {
        worstGap = Math.max(worstGap, run - since.get(id)!);
        since.set(id, run);
      }
      // まだ LIST にいて、最大の長さで 1 周する回数を超えて選ばれていない id は無い。
      for (const [id, at] of since) {
        expect(run - at, `${id} (run ${run})`).toBeLessThanOrEqual(Math.ceil(maxLength / REVERIFY_PENDING_BATCH_LIMIT));
      }
    }
    expect(worstGap).toBeGreaterThan(0);
  }, 120_000);

  it('先頭へ足した id が、回した 5 件より先に選ばれて先に入った id を飛ばすことは無い (末尾から取る)', async () => {
    store.lists.set(RESOURCES_PENDING, ['b', 'a']); // a が先に入った (末尾)
    await runRedisLua("redis.call('LPUSH',KEYS[1],ARGV[1]); return 1", [RESOURCES_PENDING], ['c'], store);
    expect((await rotatePendingReverifyIds(1))!.ids).toEqual(['a']);
    expect((await rotatePendingReverifyIds(1))!.ids).toEqual(['b']);
    expect((await rotatePendingReverifyIds(1))!.ids).toEqual(['c']);
  });
});

describe('応答の形の検査 (違う形は失敗 = null として扱う)', () => {
  it.each([
    ['配列でない', 'OK'],
    ['空の配列', []],
    ['長さが数でない', ['2', 'a']],
    ['長さが負', [-1]],
    ['長さが整数でない', [1.5, 'a']],
    ['id が文字列でない', [2, 'a', 7]],
    ['n より多い id', [9, 'a', 'b', 'c', 'd', 'e', 'f']],
    ['長さより多い id', [1, 'a', 'b']],
    // 少ない応答を成功にすると、公開待ちがあるのに 1 件も選ばない回が lastOkAt を進める。
    ['回した件数が min(n, 長さ) より少ない (長さ 5 で 0 件)', [5]],
    ['回した件数が min(n, 長さ) より少ない (長さ 3 で 2 件)', [3, 'a', 'b']],
  ])('%s → null', async (_name, value) => {
    holder.reply = value;
    expect(await rotatePendingReverifyIds()).toBeNull();
  });

  it.each([
    ['空の LIST (長さ 0 で 0 件)', [0], 0],
    ['長さが n より短い (長さ 2 で 2 件)', [2, 'a', 'b'], 2],
  ])('%s → 成功', async (_name, value, count) => {
    holder.reply = value;
    expect((await rotatePendingReverifyIds())!.ids).toHaveLength(count as number);
  });

  it('KV の失敗 (LIST の key が文字列型 = WRONGTYPE) → null (route が 503 と pending-list を返す)', async () => {
    store.strings.set(RESOURCES_PENDING, 'broken');
    await expect(runRedisLua(REVERIFY_ROTATE_PENDING, [RESOURCES_PENDING], ['5'], store)).rejects.toThrow(/WRONGTYPE/);
    expect(await rotatePendingReverifyIds()).toBeNull();
    expect(store.strings.get(RESOURCES_PENDING)).toBe('broken');
  });
});
