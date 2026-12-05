// @vitest-environment node
// 監査 R2-H-01 の b: discovery index は公開中の掲載だけ、hidden の掲載は公開待ちの LIST。plans/x402-index-public-only.md §3 の
// 状態遷移表の 1 行 = 1 テストで、本物の Lua (CAS_CREATE / CAS_UPDATE / CAS_DEACTIVATE_WITH_LEDGER / CAS_EXTERNAL_REVERIFY /
// REVERIFY_DROP_DEAD_PENDING) を wasmoon で実行して確かめる。各行の後に「active な id は index か公開待ちの LIST のどちらか 1 つに
// 1 個だけ」(P3) を確かめる (古い版の跡を置いた行も、CAS の後には直っている)。
// ⚠️ node 環境が必須 (wasmoon の WASM 初期化が jsdom では失敗する)。scripts/lib/luaRealTests.mjs に登録する。
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';

import { closeRedisLuaEngine, createFakeRedisStore, runRedisLua, type FakeRedisStore } from '../../_helpers/redisLua';

const holder = vi.hoisted(() => ({ store: null as FakeRedisStore | null }));

vi.mock('@/lib/kv', () => ({
  kvGet: async (key: string) => ({ ok: true as const, value: holder.store!.strings.get(key) ?? null }),
  kvSet: async (key: string, value: string) => {
    holder.store!.strings.set(key, value);
    return { ok: true as const, value: 'OK' as const };
  },
  kvLrange: async (key: string, start: number, stop: number) => {
    const list = holder.store!.lists.get(key) ?? [];
    return { ok: true as const, value: list.slice(start, stop < 0 ? list.length : stop + 1) };
  },
  kvEval: async (script: string, keys: string[], args: string[]) => {
    try {
      return { ok: true as const, value: await runRedisLua(script, keys, args, holder.store!) };
    } catch (error) {
      return { ok: false as const, reason: 'http_error', status: 400, detail: String(error) };
    }
  },
}));

import {
  createResource,
  deactivateResource,
  merchantResourcesKey,
  RESOURCES_INDEX,
  RESOURCES_PENDING,
  resourceKey,
  updateResource,
  type X402ResourceInput,
} from '@/lib/x402/registry';
import {
  applyExternalReverify,
  dropDeadReverifyId,
  REVERIFY_AUTH_HIDE_THRESHOLD,
  REVERIFY_HIDE_THRESHOLD,
  type ReverifyAuthClass,
  type ReverifyListSource,
  type ReverifyVerdict,
} from '@/lib/x402/reverify';
import { hiddenUrlLedgerKey } from '@/lib/x402/hiddenUrlLedger';
import { resourceUrlClaimKey } from '@/lib/x402/resourceUrlClaim.mjs';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const urlOf = (id: string) => `https://seller.example/api/${id}`;
const NEW_URL = 'https://seller.example/api/moved';

let store: FakeRedisStore;

beforeEach(() => {
  store = createFakeRedisStore(1_700_000_000_000);
  holder.store = store;
});
afterAll(closeRedisLuaEngine);

const index = () => [...(store.lists.get(RESOURCES_INDEX) ?? [])];
const pending = () => [...(store.lists.get(RESOURCES_PENDING) ?? [])];
const stored = (id: string) => JSON.parse(store.strings.get(resourceKey(id))!) as Record<string, unknown>;

type State = 'V' | 'PF' | 'PF+ever' | 'MH';
const STATE: Record<State, Record<string, unknown>> = {
  V: {},
  PF: { hidden: true, pendingFirstVerification: true },
  'PF+ever': { hidden: true, pendingFirstVerification: true, everPublic: true },
  MH: { hidden: true },
};

// 掲載を置く (claim も持たせる)。LIST はまとめて setLists で置く。
function put(id: string, state: State, over: Record<string, unknown> = {}) {
  store.strings.set(resourceKey(id), JSON.stringify({
    id, merchant: OWNER, url: urlOf(id), description: 'd', priceJpyc: '1', category: 'api', payTo: OWNER,
    network: 'eip155:137', active: true, createdAt: 1, ...STATE[state], ...over,
  }));
  store.strings.set(resourceUrlClaimKey(urlOf(id)), id);
}
function setLists(indexIds: string[], pendingIds: string[]) {
  store.lists.set(RESOURCES_INDEX, [...indexIds]);
  store.lists.set(RESOURCES_PENDING, [...pendingIds]);
  if (indexIds.length === 0) store.lists.delete(RESOURCES_INDEX);
  if (pendingIds.length === 0) store.lists.delete(RESOURCES_PENDING);
}
// 閾値の 1 回手前のカウンタ (同じ URL の verification)。
const nearViolation = (id: string) => ({
  verification: { lastCheckedAt: 't0', failures: REVERIFY_HIDE_THRESHOLD - 1, lastRunId: 'r0', probedUrl: urlOf(id) },
});
const nearBlock = (id: string) => ({
  verification: {
    lastCheckedAt: 't0', failures: 0, authFailures: REVERIFY_AUTH_HIDE_THRESHOLD - 1, lastRunId: 'r0', probedUrl: urlOf(id),
  },
});

const reverify = (
  id: string,
  verdict: ReverifyVerdict,
  source: ReverifyListSource,
  authClass: ReverifyAuthClass = verdict === 'ok_402_openpay' ? 'clear' : 'neutral',
) => applyExternalReverify(id, urlOf(id), verdict, '2026-12-05T01:00:00.000Z', 'run-1', authClass, OWNER, source);

// P3: active な id は、index か公開待ちの LIST のどちらか 1 つに 1 個だけ。
function expectP3() {
  const all = [...index(), ...pending()];
  for (const key of store.keys().filter((k) => k.startsWith('x402:resource:') && !k.includes(':urlclaim:'))) {
    const record = JSON.parse(store.strings.get(key)!) as { id: string; active: boolean };
    if (record.active !== true) continue;
    expect(all.filter((id) => id === record.id), `id ${record.id}`).toHaveLength(1);
  }
}

function input(over: Partial<X402ResourceInput> = {}): X402ResourceInput {
  return {
    merchant: OWNER, url: urlOf('n'), description: 'd', priceJpyc: '1', category: 'api', payTo: OWNER, ...over,
  };
}

describe('§3 1〜3: 作成', () => {
  it('1 作成・402 を確かめた → index の先頭・everPublic', async () => {
    setLists(['x'], ['w']);
    put('x', 'V');
    put('w', 'PF');
    expect(await createResource(input(), 'n', 1)).toMatchObject({ ok: true });
    expect(index()).toEqual(['n', 'x']);
    expect(pending()).toEqual(['w']);
    expect(stored('n')).toMatchObject({ everPublic: true });
    expectP3();
  });

  it('2 作成・判定不能 → 公開待ちの LIST の先頭・everPublic なし', async () => {
    setLists(['x'], ['w']);
    put('x', 'V');
    put('w', 'PF');
    expect(await createResource(input(), 'n', 1, { pendingFirstVerification: true })).toMatchObject({ ok: true });
    expect(index()).toEqual(['x']);
    expect(pending()).toEqual(['n', 'w']);
    expect(stored('n')).not.toHaveProperty('everPublic');
    expectP3();
  });

  it('3 作成・台帳を継承 (code 3) → 公開待ちの LIST の先頭・印も everPublic もなし (公開で作るつもりでも)', async () => {
    setLists(['x'], []);
    put('x', 'V');
    store.strings.set(hiddenUrlLedgerKey(urlOf('n')), '1');
    expect(await createResource(input(), 'n', 1)).toMatchObject({ ok: true, resource: { hidden: true } });
    expect(index()).toEqual(['x']);
    expect(pending()).toEqual(['n']);
    expect(stored('n')).not.toHaveProperty('everPublic');
    expect(stored('n')).not.toHaveProperty('pendingFirstVerification');
    expectP3();
  });
});

describe('§3 4〜7: 編集', () => {
  const edit = (id: string, over: Partial<X402ResourceInput>, pendingIfUrlChanged = true) =>
    updateResource(id, OWNER, input({ url: urlOf(id), ...over }), 2, { pendingIfUrlChanged });

  it.each(['V', 'PF', 'MH'] as const)('4 URL 同じ (%s) → LIST は動かない', async (state) => {
    put('a', state);
    put('b', 'V');
    put('c', 'PF');
    const inIndex = state === 'V' ? ['b', 'a'] : ['b'];
    const inPending = state === 'V' ? ['c'] : ['c', 'a'];
    setLists(inIndex, inPending);
    expect(await edit('a', { description: 'v2' })).toMatchObject({ ok: true });
    expect(index()).toEqual(inIndex);
    expect(pending()).toEqual(inPending);
    expectP3();
  });

  it('5 URL → 確かめた URL (V) → LIST は動かない・everPublic は変えない', async () => {
    put('a', 'V');
    put('b', 'V');
    setLists(['b', 'a'], []);
    expect(await edit('a', { url: NEW_URL }, false)).toMatchObject({ ok: true });
    expect(index()).toEqual(['b', 'a']);
    expect(pending()).toEqual([]);
    expect(stored('a')).not.toHaveProperty('everPublic');
    expectP3();
  });

  it('6 V → 確かめていない URL → index から消え、公開待ちの LIST の先頭 (PF・everPublic)', async () => {
    put('a', 'V');
    put('b', 'V');
    put('w', 'PF');
    setLists(['b', 'a'], ['w']);
    expect(await edit('a', { url: NEW_URL })).toMatchObject({ ok: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a', 'w']);
    expect(stored('a')).toMatchObject({ hidden: true, pendingFirstVerification: true, everPublic: true });
    expectP3();
  });

  it.each(['PF', 'MH'] as const)("6' %s → 確かめていない URL → LIST は動かない・everPublic は付かない", async (state) => {
    put('a', state);
    put('w', 'PF');
    setLists([], ['w', 'a']);
    expect(await edit('a', { url: NEW_URL })).toMatchObject({ ok: true });
    expect(pending()).toEqual(['w', 'a']);
    expect(index()).toEqual([]);
    expect(stored('a')).not.toHaveProperty('everPublic');
    expectP3();
  });

  it('7 V → 台帳済 URL → MH・index から公開待ちの LIST の先頭へ・everPublic', async () => {
    put('a', 'V');
    put('b', 'V');
    setLists(['a', 'b'], []);
    store.strings.set(hiddenUrlLedgerKey(NEW_URL), '1');
    expect(await edit('a', { url: NEW_URL }, false)).toMatchObject({ ok: true });
    expect(stored('a')).toMatchObject({ hidden: true, everPublic: true });
    expect(stored('a')).not.toHaveProperty('pendingFirstVerification');
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a']);
    expectP3();
  });

  it("7' PF → 台帳済 URL → MH (印が外れる)・LIST は動かない", async () => {
    put('a', 'PF');
    put('w', 'PF');
    setLists([], ['w', 'a']);
    store.strings.set(hiddenUrlLedgerKey(NEW_URL), '1');
    expect(await edit('a', { url: NEW_URL })).toMatchObject({ ok: true });
    expect(stored('a')).toMatchObject({ hidden: true });
    expect(stored('a')).not.toHaveProperty('pendingFirstVerification');
    expect(pending()).toEqual(['w', 'a']);
    expectP3();
  });

  it('すでに公開待ちの LIST にいる V (古い版の跡) を隠す編集は、公開待ちの LIST に 2 つ並べない', async () => {
    put('a', 'V');
    setLists(['a'], ['w', 'a']);
    put('w', 'PF');
    expect(await edit('a', { url: NEW_URL })).toMatchObject({ ok: true });
    expect(pending()).toEqual(['w', 'a']);
    expect(index()).toEqual([]);
    expectP3();
  });
});

describe('§3 8〜12: 再検証', () => {
  it.each(['ok_402_openpay', 'transient', 'violation_gone'] as const)(
    '8 V (index) が %s → LIST は動かない・everPublic が付く',
    async (verdict) => {
      put('a', 'V');
      put('b', 'V');
      setLists(['b', 'a'], ['w']);
      put('w', 'PF');
      expect(await reverify('a', verdict, 'index')).toMatchObject({ applied: true, hiddenAfter: false });
      expect(index()).toEqual(['b', 'a']);
      expect(pending()).toEqual(['w']);
      expect(stored('a')).toMatchObject({ everPublic: true });
      expectP3();
    },
  );

  it('8a PF・everPublic なし (pending) の初めての公開 → index の先頭', async () => {
    put('a', 'PF');
    put('b', 'V');
    put('w', 'PF');
    setLists(['b'], ['w', 'a']);
    expect(await reverify('a', 'ok_402_openpay', 'pending')).toMatchObject({ applied: true, hiddenAfter: false });
    expect(index()).toEqual(['a', 'b']);
    expect(pending()).toEqual(['w']);
    expect(stored('a')).toMatchObject({ hidden: false, everPublic: true });
    expect(stored('a')).not.toHaveProperty('pendingFirstVerification');
    expectP3();
  });

  it.each(['PF+ever', 'MH'] as const)('8b %s (pending) の復帰 → index の末尾', async (state) => {
    put('a', state);
    put('b', 'V');
    put('c', 'V');
    setLists(['b', 'c'], ['a']);
    expect(await reverify('a', 'ok_402_openpay', 'pending')).toMatchObject({ applied: true, hiddenAfter: false });
    expect(index()).toEqual(['b', 'c', 'a']);
    expect(pending()).toEqual([]);
    expect(stored('a')).toMatchObject({ everPublic: true });
    expectP3();
  });

  it.each(['PF', 'MH'] as const)('8c %s (index・旧データ) の復帰 → index の位置のまま', async (state) => {
    put('a', state);
    put('b', 'V');
    put('c', 'V');
    setLists(['b', 'a', 'c'], []);
    expect(await reverify('a', 'ok_402_openpay', 'index')).toMatchObject({ applied: true, hiddenAfter: false });
    expect(index()).toEqual(['b', 'a', 'c']);
    expect(pending()).toEqual([]);
    expectP3();
  });

  it.each(['ok_402_openpay', 'transient'] as const)('8d V (pending・L12 の跡) が %s → index の末尾へ', async (verdict) => {
    put('a', 'V');
    put('b', 'V');
    put('w', 'PF');
    setLists(['b'], ['w', 'a']);
    expect(await reverify('a', verdict, 'pending')).toMatchObject({ applied: true, hiddenAfter: false });
    expect(index()).toEqual(['b', 'a']);
    expect(pending()).toEqual(['w']);
    expect(stored('a')).toMatchObject({ everPublic: true });
    expectP3();
  });

  it('8e V (both) → index の位置のまま・公開待ちの LIST から消える', async () => {
    put('a', 'V');
    put('b', 'V');
    put('w', 'PF');
    setLists(['a', 'b'], ['w', 'a']);
    expect(await reverify('a', 'transient', 'both')).toMatchObject({ applied: true });
    expect(index()).toEqual(['a', 'b']);
    expect(pending()).toEqual(['w']);
    expectP3();
  });

  it('9 ok だが claim がほかの掲載のもの (pending) → 保留・LIST は動かない・everPublic は付かない (次の ok は先頭へ)', async () => {
    put('a', 'PF');
    put('b', 'V');
    setLists(['b'], ['a']);
    store.strings.set(resourceUrlClaimKey(urlOf('a')), 'b');
    store.strings.set(resourceKey('b'), JSON.stringify({ ...stored('b'), url: urlOf('a') }));
    expect(await reverify('a', 'ok_402_openpay', 'pending')).toMatchObject({ applied: true, restoreBlocked: 'url_taken' });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a']);
    expect(stored('a')).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(stored('a')).not.toHaveProperty('everPublic');

    // claim が空いた次の ok は、初めての公開として index の先頭へ。
    store.strings.set(resourceUrlClaimKey(urlOf('a')), 'a');
    store.strings.set(resourceKey('b'), JSON.stringify({ ...stored('b'), url: urlOf('b') }));
    expect(await applyExternalReverify('a', urlOf('a'), 'ok_402_openpay', 't', 'run-2', 'clear', OWNER, 'pending'))
      .toMatchObject({ applied: true, hiddenAfter: false });
    expect(index()).toEqual(['a', 'b']);
    expect(pending()).toEqual([]);
  });

  it('9 ok だが claim の障害 (index・旧データの PF) → 保留した hidden は公開待ちの LIST へ移る (10″ と同じ)', async () => {
    put('a', 'PF');
    put('b', 'V');
    setLists(['b', 'a'], []);
    store.strings.set(resourceUrlClaimKey(urlOf('a')), 'zz');
    store.strings.set(resourceKey('zz'), '{');
    expect(await reverify('a', 'ok_402_openpay', 'index')).toMatchObject({ applied: true, restoreBlocked: 'storage' });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a']);
    expect(stored('a')).not.toHaveProperty('everPublic');
  });

  it.each(['PF', 'MH'] as const)("10' %s (pending) の transient → LIST は動かない", async (state) => {
    put('a', state);
    put('w', 'PF');
    setLists([], ['w', 'a']);
    expect(await reverify('a', 'transient', 'pending')).toMatchObject({ applied: true, hiddenAfter: true });
    expect(pending()).toEqual(['w', 'a']);
    expect(index()).toEqual([]);
    expect(stored('a')).not.toHaveProperty('everPublic');
    expectP3();
  });

  it.each(['PF', 'MH'] as const)('10″ %s (index・旧データ) の transient → 公開待ちの LIST の先頭へ移す (P11)', async (state) => {
    put('a', state);
    put('b', 'V');
    put('w', 'PF');
    setLists(['b', 'a'], ['w']);
    expect(await reverify('a', 'transient', 'index')).toMatchObject({ applied: true, hiddenAfter: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a', 'w']);
    expectP3();
  });

  it.each(['PF', 'MH'] as const)('10‴ %s (both) の transient → index から消え、公開待ちの LIST の位置のまま', async (state) => {
    put('a', state);
    put('b', 'V');
    put('w', 'PF');
    setLists(['a', 'b'], ['a', 'w']);
    expect(await reverify('a', 'transient', 'both')).toMatchObject({ applied: true, hiddenAfter: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a', 'w']);
    expectP3();
  });

  it('11 V (index) の確定違反が閾値 → MH・公開待ちの LIST の先頭へ・everPublic', async () => {
    put('a', 'V', nearViolation('a'));
    put('b', 'V');
    put('w', 'PF');
    setLists(['a', 'b'], ['w']);
    expect(await reverify('a', 'violation_gone', 'index')).toMatchObject({ applied: true, hiddenBefore: false, hiddenAfter: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a', 'w']);
    expect(stored('a')).toMatchObject({ hidden: true, everPublic: true });
    expectP3();
  });

  it.each(['pending', 'both'] as const)('11a V (%s) の確定違反が閾値 → 公開待ちの LIST の位置のまま・index から消える', async (src) => {
    put('a', 'V', nearViolation('a'));
    put('w', 'PF');
    setLists(src === 'both' ? ['a'] : [], ['w', 'a']);
    expect(await reverify('a', 'violation_gone', src)).toMatchObject({ applied: true, hiddenAfter: true });
    expect(index()).toEqual([]);
    expect(pending()).toEqual(['w', 'a']);
    expectP3();
  });

  // 公開待ちの LIST から読んだ V が、公開中の batch の外で index にもいる (古い版の跡)。この run で隠れると、
  // 状態が変わったので index から外す (src が pending でも動かす)。状態の変化を見ないと、hidden が index に残る。
  it('11b V (pending・index の batch の外にもいる跡) の確定違反が閾値 → index から消え、公開待ちの LIST の位置のまま', async () => {
    put('a', 'V', nearViolation('a'));
    put('b', 'V');
    put('w', 'PF');
    setLists(['b', 'a'], ['w', 'a']);
    expect(await reverify('a', 'violation_gone', 'pending')).toMatchObject({ applied: true, hiddenBefore: false, hiddenAfter: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['w', 'a']);
    expect(stored('a')).toMatchObject({ hidden: true, everPublic: true });
    expectP3();
  });

  it("11' PF (pending) の確定違反が閾値 → MH (印が外れる)・LIST は動かない・everPublic は付かない", async () => {
    put('a', 'PF', nearViolation('a'));
    put('w', 'PF');
    setLists([], ['w', 'a']);
    expect(await reverify('a', 'violation_gone', 'pending')).toMatchObject({ applied: true, hiddenAfter: true });
    expect(stored('a')).not.toHaveProperty('pendingFirstVerification');
    expect(stored('a')).not.toHaveProperty('everPublic');
    expect(pending()).toEqual(['w', 'a']);
    expectP3();
  });

  it.each(['index', 'both'] as const)("11″ PF (%s) の確定違反が閾値 → 公開待ちの LIST にだけ残る", async (src) => {
    put('a', 'PF', nearViolation('a'));
    put('b', 'V');
    setLists(['b', 'a'], src === 'both' ? ['a'] : []);
    expect(await reverify('a', 'violation_gone', src)).toMatchObject({ applied: true, hiddenAfter: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a']);
    expectP3();
  });

  it('12 V (index) の締め出しが閾値 → MH・公開待ちの LIST の先頭へ', async () => {
    put('a', 'V', nearBlock('a'));
    put('b', 'V');
    setLists(['b', 'a'], []);
    expect(await reverify('a', 'transient', 'index', 'block')).toMatchObject({ applied: true, hiddenAfter: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['a']);
    expect(stored('a')).toMatchObject({ everPublic: true });
    expectP3();
  });

  it('結果を捨てる回 (URL が変わった・重複) は LIST を動かさない', async () => {
    put('a', 'PF');
    setLists(['a'], []);
    expect(await applyExternalReverify('a', NEW_URL, 'ok_402_openpay', 't', 'run-1', 'clear', OWNER, 'index'))
      .toMatchObject({ applied: false, reason: 'url_changed' });
    expect(index()).toEqual(['a']);
    store.strings.set(resourceKey('a'), JSON.stringify({
      ...stored('a'), verification: { lastCheckedAt: 't', failures: 0, lastRunId: 'run-1', probedUrl: urlOf('a') },
    }));
    expect(await reverify('a', 'ok_402_openpay', 'index')).toMatchObject({ applied: false, reason: 'duplicate' });
    expect(index()).toEqual(['a']);
    expect(pending()).toEqual([]);
  });

  it('source を渡さない古い呼び出し (ARGV[10] なし) でも、あるべき LIST に 1 つだけ', async () => {
    put('a', 'MH');
    put('b', 'V');
    setLists(['b'], ['a']);
    await applyExternalReverify('a', urlOf('a'), 'transient', 't', 'run-1', 'neutral', OWNER);
    expect(pending()).toEqual(['a']);
    expect(index()).toEqual(['b']);
  });
});

describe('§3 13〜15: 削除と削除済み', () => {
  it.each([['V', ['a', 'b'], ['w']], ['PF', ['b'], ['w', 'a']]] as const)('13 削除 (%s) → 両方の LIST から消える', async (state, idx, pen) => {
    put('a', state);
    put('b', 'V');
    put('w', 'PF');
    setLists([...idx], [...pen]);
    expect(await deactivateResource('a', OWNER)).toEqual({ ok: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['w']);
    expectP3();
  });

  it('14 削除済み (両方の LIST に残った跡) → 掃除で両方から消える', async () => {
    put('a', 'MH', { active: false });
    setLists(['a', 'b'], ['a', 'w']);
    expect(await dropDeadReverifyId('a')).toEqual({ ok: true, dropped: true });
    expect(index()).toEqual(['b']);
    expect(pending()).toEqual(['w']);
  });

  it('15 record なし → 掃除で両方から消える', async () => {
    setLists(['a'], ['a', 'w']);
    expect(await dropDeadReverifyId('a')).toEqual({ ok: true, dropped: true });
    expect(index()).toEqual([]);
    expect(pending()).toEqual(['w']);
  });

  it.each([
    ['active な掲載', JSON.stringify({ id: 'a', active: true })],
    ['active を持たない record', JSON.stringify({ id: 'a' })],
    ['壊れた JSON', '{'],
    ['数の JSON', '123'],
    ['null の JSON', 'null'],
  ])('確かでないもの (%s) は消さない', async (_name, raw) => {
    store.strings.set(resourceKey('a'), raw);
    setLists(['a'], ['a']);
    expect(await dropDeadReverifyId('a')).toEqual({ ok: true, dropped: false });
    expect(index()).toEqual(['a']);
    expect(pending()).toEqual(['a']);
  });
});

describe('CAS が途中で止まっても、id はどちらかの LIST に残る (L9)', () => {
  it('hidden にする CAS で index が文字列型 → 公開待ちの LIST に入った後で止まる (record は hidden で保存済み)', async () => {
    put('a', 'V', nearViolation('a'));
    store.lists.set(RESOURCES_PENDING, ['w']);
    store.strings.set(RESOURCES_INDEX, 'broken');
    expect(await reverify('a', 'violation_gone', 'index')).toMatchObject({ applied: false, reason: 'storage' });
    expect(stored('a')).toMatchObject({ hidden: true });
    expect(pending()).toEqual(['a', 'w']);
    // 台帳は LIST を動かす前に書くので、LIST で止まっても立っている。
    expect(store.strings.has(hiddenUrlLedgerKey(urlOf('a')))).toBe(true);
  });

  it('公開する CAS で index が文字列型 → 公開待ちの LIST に残ったまま止まる (record は公開で保存済み・次に見た回に index へ)', async () => {
    put('a', 'PF');
    store.lists.set(RESOURCES_PENDING, ['a']);
    store.strings.set(RESOURCES_INDEX, 'broken');
    expect(await reverify('a', 'ok_402_openpay', 'pending')).toMatchObject({ applied: false, reason: 'storage' });
    expect(stored('a')).toMatchObject({ hidden: false });
    expect(pending()).toEqual(['a']);

    // index が直った後、回ってきた回 (source pending の V = 8d) に index へ入る。
    store.strings.delete(RESOURCES_INDEX);
    expect(await applyExternalReverify('a', urlOf('a'), 'ok_402_openpay', 't', 'run-2', 'clear', OWNER, 'pending'))
      .toMatchObject({ applied: true });
    expect(index()).toEqual(['a']);
    expect(pending()).toEqual([]);
  });

  it('hidden にする編集で index が文字列型 → 公開待ちの LIST に入った後で止まる', async () => {
    put('a', 'V');
    store.strings.set(RESOURCES_INDEX, 'broken');
    expect(await updateResource('a', OWNER, input({ url: NEW_URL }), 2, { pendingIfUrlChanged: true }))
      .toMatchObject({ ok: false, reason: 'storage' });
    expect(pending()).toEqual(['a']);
  });

  // 失敗しうる命令 (型の違う LIST への LPUSH・LPOS) は record と claim を書く前に置く: 何も書かずに storage で返し、
  // 直った後のやり直しがふつうに通る。
  it.each([
    ['公開待ちで作る登録・公開待ちの LIST が文字列型', RESOURCES_PENDING, { pendingFirstVerification: true }],
    ['公開で作る登録・index が文字列型', RESOURCES_INDEX, {}],
  ] as const)('%s → 何も書かずに storage・直した後のやり直しで作れる', async (_name, broken, opts) => {
    store.strings.set(broken, 'broken');
    expect(await createResource(input(), 'n', 1, opts)).toMatchObject({ ok: false, reason: 'storage' });
    expect(store.strings.has(resourceKey('n'))).toBe(false);
    expect(store.strings.has(resourceUrlClaimKey(urlOf('n')))).toBe(false);
    expect(store.lists.has(merchantResourcesKey(OWNER))).toBe(false);

    store.strings.delete(broken);
    expect(await createResource(input(), 'n', 2, opts)).toMatchObject({ ok: true });
    expect(broken === RESOURCES_PENDING ? pending() : index()).toEqual(['n']);
    expect(store.lists.get(merchantResourcesKey(OWNER))).toEqual(['n']);
    expectP3();
  });

  it('hidden にする編集で公開待ちの LIST が文字列型 → 何も書かずに storage・直した後のやり直しで公開待ちの LIST へ移る', async () => {
    put('a', 'V');
    store.lists.set(RESOURCES_INDEX, ['a']);
    store.strings.set(RESOURCES_PENDING, 'broken');
    const before = store.strings.get(resourceKey('a'));
    expect(await updateResource('a', OWNER, input({ url: NEW_URL }), 2, { pendingIfUrlChanged: true }))
      .toMatchObject({ ok: false, reason: 'storage' });
    expect(store.strings.get(resourceKey('a'))).toBe(before);
    expect(store.strings.get(resourceUrlClaimKey(urlOf('a')))).toBe('a');
    expect(store.strings.has(resourceUrlClaimKey(NEW_URL))).toBe(false);
    expect(index()).toEqual(['a']);

    store.strings.delete(RESOURCES_PENDING);
    expect(await updateResource('a', OWNER, input({ url: NEW_URL }), 3, { pendingIfUrlChanged: true }))
      .toMatchObject({ ok: true });
    expect(index()).toEqual([]);
    expect(pending()).toEqual(['a']);
    expect(stored('a')).toMatchObject({ url: NEW_URL, hidden: true, pendingFirstVerification: true, everPublic: true });
    expectP3();
  });

  it('閾値で隠す CAS で公開待ちの LIST が文字列型 → record は hidden・台帳は立つ・index に残り、直した後の 1 回で移る', async () => {
    put('a', 'V', nearViolation('a'));
    store.lists.set(RESOURCES_INDEX, ['a']);
    store.strings.set(RESOURCES_PENDING, 'broken');
    expect(await reverify('a', 'violation_gone', 'index')).toMatchObject({ applied: false, reason: 'storage' });
    expect(stored('a')).toMatchObject({ hidden: true, everPublic: true });
    expect(store.strings.has(hiddenUrlLedgerKey(urlOf('a')))).toBe(true);
    expect(index()).toEqual(['a']);

    store.strings.delete(RESOURCES_PENDING);
    expect(await applyExternalReverify('a', urlOf('a'), 'transient', 't', 'run-2', 'neutral', OWNER, 'index'))
      .toMatchObject({ applied: true });
    expect(index()).toEqual([]);
    expect(pending()).toEqual(['a']);
    expectP3();
  });
});
