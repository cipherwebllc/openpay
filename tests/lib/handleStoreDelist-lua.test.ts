// @vitest-environment node
// 運営が AI 向けのお店の検索の掲載を外す・戻す Lua (DELIST_AGENT_SHOPS・RELIST_AGENT_SHOPS) と、印を読む syncagent の 1 行
// (CLAIM_HANDLE・CAS_UPDATE 経由) を本物の Lua で実行する (外部の監査 M-05・plans/m05-shop-delist.md §9 の L-1〜L-12)。
// 準備は handleStore-lua.test.ts と同じ (lib/handleStore.ts を lib/kv.ts の実装ごと fake Upstash に繋ぐ・mock なし)。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeRedisLuaEngine, createFakeRedisStore, fakeUpstashFetch, type FakeRedisStore } from '@/tests/_helpers/redisLua';
import {
  AGENT_SHOP_ADMIN_BATCH_MAX,
  AGENT_SHOP_DELISTED_KEY,
  AGENT_SHOP_DELISTED_META_KEY,
  AGENT_SHOP_INDEX_KEY,
  AGENT_SHOP_INDEX_MAX,
  agentShopSummaryKey,
  delistAgentShops,
  relistAgentShops,
  releaseHandle,
  reserveOrUpdateHandle,
  type AgentShopBatchResult,
} from '@/lib/handleStore';
import type { HandleRecord, HandleTipConfig } from '@/lib/handle';
import { parseShopSummary } from '@/lib/shops/query';
import type { StorefrontParts } from '@/lib/mobileOrder';

const OWNER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const OTHER = '0x000000000000000000000000000000000000dEaD';
const ADMIN = '0xAdMiN00000000000000000000000000000000Aa';
const wallet = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;
const CONFIG: HandleTipConfig = { to: OWNER, name: '設定の店名', methods: [{ token: 'jpyc', chain: 'polygon' }] };
const LISTED: StorefrontParts = {
  chain: 'polygon',
  chains: ['polygon', 'kaia'],
  mode: 'storefront',
  feePayer: 'merchant',
  shopName: '掲載珈琲店',
  tagline: '焼きたてと淹れたて',
  dineIn: true,
  minLeadMinutes: 20,
  menu: [
    { id: 'a', name: 'ブレンド', price: '500' },
    { id: 'b', name: '水', price: '9.5' },
  ],
  agentListing: true,
};

let store: FakeRedisStore;

// 新しい store を fake Upstash に繋ぐ (差分テストが 1 つの test の中で store を作り直すため関数にしてある)。
function installStore(): FakeRedisStore {
  store = createFakeRedisStore(1_790_000_000_000);
  vi.stubGlobal('fetch', vi.fn(fakeUpstashFetch(store)));
  return store;
}

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-only');
  installStore();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
afterAll(closeRedisLuaEngine);

const stored = (handle: string) => JSON.parse(store.strings.get(`handle:${handle}`)!) as HandleRecord;
const summary = (handle: string) => {
  const raw = store.strings.get(agentShopSummaryKey(handle));
  return raw === undefined ? undefined : (JSON.parse(raw) as Record<string, unknown>);
};
const agentIndex = () => store.lists.get(AGENT_SHOP_INDEX_KEY) ?? [];
const marks = () => store.hashes.get(AGENT_SHOP_DELISTED_KEY);
const metas = () => store.hashes.get(AGENT_SHOP_DELISTED_META_KEY);
const fillers = (n: number) => Array.from({ length: n }, (_, i) => `filler${i}`);

function claim(handle: string, over: { owner?: string; storefront?: StorefrontParts } = {}, nowMs = 1_000) {
  return reserveOrUpdateHandle({
    handle,
    owner: over.owner ?? OWNER,
    config: CONFIG,
    ...(over.storefront ? { storefront: over.storefront } : {}),
    nowMs,
  });
}

function update(
  handle: string,
  expectedUpdatedAt: number,
  storefront: StorefrontParts | null | undefined,
  nowMs = 2_000,
  owner = OWNER,
) {
  return reserveOrUpdateHandle({ handle, owner, config: CONFIG, storefront, expectedUpdatedAt, nowMs });
}

const delist = (handles: string[], over: { reason?: 'flood' | 'content' | 'other'; note?: string; at?: number } = {}) =>
  delistAgentShops({ handles, by: ADMIN, reason: over.reason ?? 'flood', at: over.at ?? 1_700_000_000_000, ...(over.note ? { note: over.note } : {}) });

// 結果の handle ごとの値だけを取り出す (失敗なら test を落とす)。
function outcomes<T>(res: AgentShopBatchResult<T>): T[] {
  if (!res.ok) throw new Error(`batch failed: ${res.reason}`);
  return res.results.map((r) => r.result);
}

// 最初の EVAL の直前に fn を 1 度だけ実行する (TS が record を読んだ後・Lua が動く前の「読んだ後の変更」を作る)。
function beforeFirstEval(fn: () => void): { ran: () => boolean } {
  const inner = fakeUpstashFetch(store);
  let ran = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (!ran && String(init?.body).includes('"EVAL"')) {
      ran = true;
      fn();
    }
    return inner(url, init);
  }));
  return { ran: () => ran };
}

// 手書きの record と印 (Lua が壊れた・偽装された入力に耐えるかを見る)。
const rawRecord = (owner: unknown, storefront?: unknown) =>
  JSON.stringify({ owner, config: CONFIG, createdAt: 1, updatedAt: 1_000, ...(storefront === undefined ? {} : { storefront }) });
function mark(handle: string, owner: string, meta?: string) {
  const dk = store.hashes.get(AGENT_SHOP_DELISTED_KEY) ?? new Map<string, string>();
  dk.set(handle, owner);
  store.hashes.set(AGENT_SHOP_DELISTED_KEY, dk);
  if (meta !== undefined) {
    const mk = store.hashes.get(AGENT_SHOP_DELISTED_META_KEY) ?? new Map<string, string>();
    mk.set(handle, meta);
    store.hashes.set(AGENT_SHOP_DELISTED_META_KEY, mk);
  }
}

describe('DELIST_AGENT_SHOPS (real Lua)', () => {
  it('L-1 掲載中のお店を外す: 枠と summary から消え、印 (小文字の持ち主) と記録が入り、record・所有 list・live はそのまま', async () => {
    await claim('alice', { storefront: LISTED });
    store.strings.set('shop:live:alice', '{"paused":false}');
    const rawBefore = store.strings.get('handle:alice');
    const ownerListBefore = [...store.lists.get(`wallet:handles:${OWNER.toLowerCase()}`)!];

    const res = await delist(['alice'], { reason: 'content', note: '転載の疑い', at: 1_700_000_123_456 });
    expect(res).toEqual({ ok: true, results: [{ handle: 'alice', result: 'delisted' }] });
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(JSON.parse(metas()!.get('alice')!)).toEqual({
      at: 1_700_000_123_456,
      by: ADMIN.toLowerCase(),
      reason: 'content',
      note: '転載の疑い',
    });
    expect(store.strings.get('handle:alice')).toBe(rawBefore);
    expect(store.lists.get(`wallet:handles:${OWNER.toLowerCase()}`)).toEqual(ownerListBefore);
    expect(store.strings.get('shop:live:alice')).toBe('{"paused":false}');
  });

  it('L-2 枠に居ないお店は印だけ (2→marked)・record の無い枠だけの handle は枠を空ける (3→slot_freed)・何も無ければ not_found', async () => {
    await claim('plain'); // 掲載しないお店
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['ghost', 'broken', 'badowner', 'other']);
    store.strings.set(agentShopSummaryKey('ghost'), '{"handle":"ghost"}');
    store.strings.set('handle:broken', 'not-json');
    store.strings.set('handle:badowner', JSON.stringify({ owner: 5 }));
    store.strings.set('handle:other', rawRecord(OTHER, LISTED));
    store.strings.set(agentShopSummaryKey('other'), '{"handle":"other"}');

    const res = await delist(['plain', 'ghost', 'broken', 'badowner', 'nothing']);
    expect(outcomes(res)).toEqual(['marked', 'slot_freed', 'slot_freed', 'slot_freed', 'not_found']);
    // 印は持ち主の分かる record だけ。枠だけの handle は枠から消え、summary も消える。
    expect([...marks()!.keys()]).toEqual(['plain']);
    expect([...metas()!.keys()]).toEqual(['plain']);
    expect(agentIndex()).toEqual(['other']);
    expect(summary('ghost')).toBeUndefined();
    // 触れていないお店は変わらない。
    expect(summary('other')).toEqual({ handle: 'other' });
    expect(store.strings.get('handle:broken')).toBe('not-json');
  });

  it('持ち主が同じ間にもう一度外すと、2 回目は枠に居ないので marked になり、記録は新しい方に更新される', async () => {
    await claim('alice', { storefront: LISTED });
    expect(outcomes(await delist(['alice'], { at: 1_000 }))).toEqual(['delisted']);
    expect(outcomes(await delist(['alice'], { at: 2_000, reason: 'other' }))).toEqual(['marked']);
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(JSON.parse(metas()!.get('alice')!)).toMatchObject({ at: 2_000, reason: 'other' });
    expect(agentIndex()).toEqual([]);
  });

  it('印は今の持ち主で付け替わる (手放して別の人が取った後に外すと、その人の印になる)', async () => {
    mark('alice', OTHER.toLowerCase(), '{"at":1}');
    await claim('alice', { owner: OWNER, storefront: LISTED });
    expect(agentIndex()).toEqual(['alice']);
    expect(outcomes(await delist(['alice']))).toEqual(['delisted']);
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
  });

  it('L-3 上限 (25 件) を 1 回で流せる。枠の中の重複 (a, a) も全部消える', async () => {
    expect(AGENT_SHOP_ADMIN_BATCH_MAX).toBe(25);
    const handles = Array.from({ length: AGENT_SHOP_ADMIN_BATCH_MAX }, (_, i) => `shop${i}`);
    for (const [i, handle] of handles.entries()) {
      expect(await claim(handle, { owner: wallet(i + 1), storefront: LISTED })).toMatchObject({ status: 'created' });
    }
    // 重複を作る (今の syncagent は作らないが、過去の残りがあり得る)。
    store.lists.set(AGENT_SHOP_INDEX_KEY, [...agentIndex(), 'shop0', 'shop0']);
    const res = await delist(handles);
    expect(outcomes(res)).toEqual(handles.map(() => 'delisted'));
    expect(res.ok && res.results.map((r) => r.handle)).toEqual(handles);
    expect(agentIndex()).toEqual([]);
    expect(store.keys().filter((k) => k.startsWith('shops:summary:'))).toEqual([]);
    expect(marks()?.size).toBe(25);
    expect(metas()?.size).toBe(25);
    expect(marks()?.get('shop3')).toBe(wallet(4));
  });
});

describe('印を読む syncagent (CAS_UPDATE / CLAIM_HANDLE・real Lua)', () => {
  it('L-4 印のあるお店の保存は updated + listing: delisted: record は新しい内容・枠と summary はできない・updatedAt は進む', async () => {
    await claim('alice', { storefront: LISTED });
    await delist(['alice']);
    const menu = [{ id: 'z', name: 'ラテ', price: '650' }];
    const result = await update('alice', 1_000, { ...LISTED, menu });
    expect(result).toMatchObject({ status: 'updated', listing: 'delisted' });
    expect(stored('alice')).toMatchObject({ storefront: { ...LISTED, menu }, createdAt: 1_000, updatedAt: 2_000 });
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
  });

  it('掲載しないまま印だけ付いたお店 (marked) も、掲載を選んで保存すると delisted', async () => {
    await claim('alice');
    expect(outcomes(await delist(['alice']))).toEqual(['marked']);
    expect(await update('alice', 1_000, LISTED)).toMatchObject({ status: 'updated', listing: 'delisted' });
    expect(agentIndex()).toEqual([]);
  });

  it('L-5 印のあるお店が手放して同じ名前を取り直す → created + listing: delisted。別のウォレットが取れば普通に載り、古い印は残る', async () => {
    await claim('alice', { storefront: LISTED });
    await delist(['alice']);
    expect(await releaseHandle({ handle: 'alice', owner: OWNER })).toBe('released');
    expect(await claim('alice', { storefront: LISTED })).toMatchObject({ status: 'created', listing: 'delisted' });
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();

    expect(await releaseHandle({ handle: 'alice', owner: OWNER })).toBe('released');
    const other = await claim('alice', { owner: OTHER, storefront: LISTED });
    expect(other).toMatchObject({ status: 'created' });
    expect(other).not.toHaveProperty('listing');
    expect(agentIndex()).toEqual(['alice']);
    expect(summary('alice')).toMatchObject({ handle: 'alice' });
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
  });

  it('L-6 印のあるお店が掲載のチェックを外して保存 → 通常の更新 (listing なし)。もう一度チェックして保存 → delisted', async () => {
    await claim('alice', { storefront: LISTED });
    await delist(['alice']);
    const off = await update('alice', 1_000, null, 2_000);
    expect(off).toMatchObject({ status: 'updated' });
    expect(off).not.toHaveProperty('listing');
    expect(stored('alice')).not.toHaveProperty('storefront');
    expect(await update('alice', 2_000, LISTED, 3_000)).toMatchObject({ status: 'updated', listing: 'delisted' });
    expect(agentIndex()).toEqual([]);
  });

  it('L-11 掲載しないお店の保存は印を読まない: 印のキーを list 型 (HGET が WRONGTYPE) にしても成功し、掲載するお店は kv_error になる', async () => {
    store.lists.set(AGENT_SHOP_DELISTED_KEY, ['trap']);
    const claimed = await claim('alice');
    expect(claimed).toMatchObject({ status: 'created' });
    expect(await update('alice', 1_000, null)).toMatchObject({ status: 'updated' });
    expect(stored('alice')).toMatchObject({ updatedAt: 2_000 });
    // 罠が効いていること (掲載するお店は印を読む = WRONGTYPE で EVAL が失敗する)。
    expect(await update('alice', 2_000, LISTED, 3_000)).toEqual({ status: 'kv_error' });
    expect(await claim('bob', { storefront: LISTED })).toEqual({ status: 'kv_error' });
  });
});

describe('RELIST_AGENT_SHOPS (real Lua)', () => {
  it('L-7 取り消す: 印と記録が消え、枠の先頭に戻り、summary は publish のときと同じ中身', async () => {
    await claim('alice', { storefront: LISTED });
    const summaryAtPublish = summary('alice');
    await delist(['alice']);
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['bob']);
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['relisted']);
    expect(agentIndex()).toEqual(['alice', 'bob']);
    expect(summary('alice')).toEqual(summaryAtPublish);
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
    // 取り消した後の保存は普通に載る。
    expect(await update('alice', 1_000, LISTED)).toMatchObject({ status: 'updated' });
    expect(agentIndex()).toEqual(['alice', 'bob']);
  });

  it('L-7 掲載を選んでいない・record が無い (→ 4 unmarked: 印だけ外す)・印が無い (→ 0 not_marked)', async () => {
    await claim('plain');
    await claim('alice', { storefront: LISTED });
    await delist(['plain', 'alice']);
    mark('ghost', OWNER.toLowerCase(), '{"at":1}');
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['bob']);
    const res = await relistAgentShops({ handles: ['plain', 'ghost', 'nomark', 'alice'] });
    expect(outcomes(res)).toEqual(['unmarked', 'unmarked', 'not_marked', 'relisted']);
    expect(agentIndex()).toEqual(['alice', 'bob']);
    expect(summary('plain')).toBeUndefined();
    expect(summary('ghost')).toBeUndefined();
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });

  it('L-8 取り消しで枠が満杯 → index_full: 印と記録は元のまま・枠は満杯のまま・summary はできない。空けば戻せる', async () => {
    await claim('alice', { storefront: LISTED });
    await delist(['alice'], { at: 42 });
    const markBefore = marks()!.get('alice');
    const metaBefore = metas()!.get('alice');
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX));

    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['index_full']);
    expect(agentIndex()).toEqual(fillers(AGENT_SHOP_INDEX_MAX));
    expect(summary('alice')).toBeUndefined();
    expect(marks()?.get('alice')).toBe(markBefore);
    expect(metas()?.get('alice')).toBe(metaBefore);
    expect(JSON.parse(metaBefore!)).toMatchObject({ at: 42 });

    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX - 1));
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['relisted']);
    expect(agentIndex()).toHaveLength(AGENT_SHOP_INDEX_MAX);
    expect(agentIndex()[0]).toBe('alice');
    expect(marks()).toBeUndefined();
  });

  it('1 回の取り消しで満杯になっても、混ざった件が巻き込まれない: 空き 1 つに 2 件 → relisted と index_full', async () => {
    await claim('a1', { owner: wallet(1), storefront: LISTED });
    await claim('a2', { owner: wallet(2), storefront: LISTED });
    await delist(['a1', 'a2']);
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX - 1));
    expect(outcomes(await relistAgentShops({ handles: ['a1', 'a2'] }))).toEqual(['relisted', 'index_full']);
    expect([...marks()!.keys()]).toEqual(['a2']);
    expect([...metas()!.keys()]).toEqual(['a2']);
    expect(agentIndex()).toHaveLength(AGENT_SHOP_INDEX_MAX);
  });

  it('上限 (25 件) を 1 回で流せる', async () => {
    const handles = Array.from({ length: AGENT_SHOP_ADMIN_BATCH_MAX }, (_, i) => `shop${i}`);
    for (const [i, handle] of handles.entries()) await claim(handle, { owner: wallet(i + 1), storefront: LISTED });
    await delist(handles);
    expect(outcomes(await relistAgentShops({ handles }))).toEqual(handles.map(() => 'relisted'));
    expect(agentIndex()).toHaveLength(25);
    expect(new Set(agentIndex()).size).toBe(25);
    expect(store.keys().filter((k) => k.startsWith('shops:summary:'))).toHaveLength(25);
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });

  describe('menu の形が違う record は枠に何も残さず、同じ回のほかの件を巻き込まない', () => {
    const good = { ...LISTED };
    it.each([
      ['menu が空', { ...LISTED, menu: [] }],
      ['menu が配列でない', { ...LISTED, menu: 'x' }],
      ['price が数', { ...LISTED, menu: [{ id: 'a', name: 'x', price: 5 }] }],
      ['menu の要素が table でない', { ...LISTED, menu: [7] }],
      ['2 件目の price が欠ける', { ...LISTED, menu: [{ id: 'a', name: 'x', price: '1' }, { id: 'b', name: 'y' }] }],
    ])('%s → 4 (unmarked)・枠も summary も作らない・前後の件は relisted', async (_name, storefront) => {
      store.strings.set('handle:bad', rawRecord(OWNER, storefront));
      store.strings.set('handle:g1', rawRecord(wallet(1), good));
      store.strings.set('handle:g2', rawRecord(wallet(2), good));
      mark('bad', OWNER.toLowerCase(), '{"at":1}');
      mark('g1', wallet(1), '{"at":1}');
      mark('g2', wallet(2), '{"at":1}');
      const res = await relistAgentShops({ handles: ['g1', 'bad', 'g2'] });
      expect(outcomes(res)).toEqual(['relisted', 'unmarked', 'relisted']);
      expect(agentIndex()).toEqual(['g2', 'g1']);
      expect(summary('bad')).toBeUndefined();
      expect(summary('g1')).toMatchObject({ handle: 'g1' });
      expect(summary('g2')).toMatchObject({ handle: 'g2' });
      expect(marks()).toBeUndefined();
    });
  });

  it('古い形の record (商品 id が数): 取り消しは 4 (unmarked)・枠に入らない・summary ができない・印は消える (公開の検索が受け付けない項目で枠を使わせない)', async () => {
    store.strings.set('handle:old', rawRecord(OWNER, { ...LISTED, menu: [{ id: 1, name: 'ブレンド', price: '500' }] }));
    mark('old', OWNER.toLowerCase(), '{"at":1}');
    expect(outcomes(await relistAgentShops({ handles: ['old'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual([]);
    expect(summary('old')).toBeUndefined();
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });

  it('config が数の record (shopName なし): parseHandleRecord が通さないので payload が空 → 4・枠に summary の無い項目を残さず、後ろの件は relisted', async () => {
    const { shopName: _shopName, ...noName } = LISTED;
    const badConfig = JSON.stringify({ owner: OWNER, config: 5, createdAt: 1, updatedAt: 1_000, storefront: noName });
    store.strings.set('handle:g2', rawRecord(wallet(2), LISTED));
    store.strings.set('handle:bad', badConfig);
    mark('bad', OWNER.toLowerCase(), '{"at":1}');
    mark('g2', wallet(2), '{"at":1}');
    expect(outcomes(await relistAgentShops({ handles: ['bad', 'g2'] }))).toEqual(['unmarked', 'relisted']);
    expect(agentIndex()).toEqual(['g2']);
    expect(summary('bad')).toBeUndefined();
    expect(summary('g2')).toMatchObject({ handle: 'g2' });
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });

  it('TS が読んだ後に config が数へ壊れた (updatedAt は同じ): TS が整えた record で枠に戻り、summary は壊れていない (Lua は保存されている record を使わない)', async () => {
    store.strings.set('handle:g2', rawRecord(wallet(2), LISTED));
    store.strings.set('handle:bad', rawRecord(OWNER, LISTED));
    mark('bad', OWNER.toLowerCase(), '{"at":1}');
    mark('g2', wallet(2), '{"at":1}');
    const hook = beforeFirstEval(() => {
      store.strings.set('handle:bad', JSON.stringify({ owner: OWNER, config: 5, createdAt: 1, updatedAt: 1_000, storefront: LISTED }));
    });
    expect(outcomes(await relistAgentShops({ handles: ['bad', 'g2'] }))).toEqual(['relisted', 'relisted']);
    expect(hook.ran()).toBe(true);
    expect(agentIndex()).toEqual(['g2', 'bad']);
    // summary は TS が整えた record (config の店名なし → storefront の shopName) から作られ、公開の検索が受け付ける。
    expect(parseShopSummary(store.strings.get(agentShopSummaryKey('bad')))).toMatchObject({ handle: 'bad', name: '掲載珈琲店' });
    expect(marks()).toBeUndefined();
  });

  it('TS が読んだ後に config が数へ壊れ updatedAt も変わった: changed (5)・印と記録は元のまま・枠に入らず、後ろの件は relisted・EVAL は落ちない', async () => {
    store.strings.set('handle:g2', rawRecord(wallet(2), LISTED));
    store.strings.set('handle:bad', rawRecord(OWNER, LISTED));
    mark('bad', OWNER.toLowerCase(), '{"at":1}');
    mark('g2', wallet(2), '{"at":1}');
    beforeFirstEval(() => {
      store.strings.set('handle:bad', JSON.stringify({ owner: OWNER, config: 5, createdAt: 1, updatedAt: 2_000, storefront: LISTED }));
    });
    expect(outcomes(await relistAgentShops({ handles: ['bad', 'g2'] }))).toEqual(['changed', 'relisted']);
    expect(agentIndex()).toEqual(['g2']);
    expect(summary('bad')).toBeUndefined();
    expect([...marks()!.keys()]).toEqual(['bad']);
    expect([...metas()!.keys()]).toEqual(['bad']);
  });

  it('壊れた record・持ち主が文字列でない record・掲載を選んでいない record は 4 で、枠に触れない', async () => {
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['keep']);
    store.strings.set(agentShopSummaryKey('keep'), '{"handle":"keep"}');
    store.strings.set('handle:junk', 'not-json');
    store.strings.set('handle:noowner', JSON.stringify({ owner: 5, storefront: LISTED }));
    store.strings.set('handle:optout', rawRecord(OWNER, { ...LISTED, agentListing: false }));
    mark('junk', OWNER.toLowerCase());
    mark('noowner', OWNER.toLowerCase());
    mark('optout', OWNER.toLowerCase());
    expect(outcomes(await relistAgentShops({ handles: ['junk', 'noowner', 'optout'] }))).toEqual(['unmarked', 'unmarked', 'unmarked']);
    expect(agentIndex()).toEqual(['keep']);
    expect(summary('keep')).toEqual({ handle: 'keep' });
    expect(marks()).toBeUndefined();
  });
});

describe('取り消しは TS が整えた record で枠に戻す・読んだ後の変更は何も変えない (Codex の MUST 1・2)', () => {
  it('MUST 1: chains が空配列の古い record: relisted・枠に入り、作られた summary を公開の検索 (parseShopSummary) が受け付ける・chain は整えた storefront のもの', async () => {
    store.strings.set('handle:old', rawRecord(OWNER, { ...LISTED, chains: [] }));
    mark('old', OWNER.toLowerCase(), '{"at":1}');
    expect(outcomes(await relistAgentShops({ handles: ['old'] }))).toEqual(['relisted']);
    expect(agentIndex()).toEqual(['old']);
    const parsed = parseShopSummary(store.strings.get(agentShopSummaryKey('old')));
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({ handle: 'old', chains: ['polygon'] });
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });

  it('MUST 2: TS が掲載オフを読んだ直後に、同じ店主が掲載オンで保存し直した: changed・印と記録は元のまま・枠にも summary にも入らない', async () => {
    store.strings.set('handle:alice', rawRecord(OWNER, { ...LISTED, agentListing: false }));
    mark('alice', OWNER.toLowerCase(), '{"at":1}');
    const hook = beforeFirstEval(() => {
      store.strings.set('handle:alice', rawRecord(OWNER, LISTED).replace('"updatedAt":1000', '"updatedAt":5000'));
    });
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['changed']);
    expect(hook.ran()).toBe(true);
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(metas()?.get('alice')).toBe('{"at":1}');
  });

  it('MUST 2 (満杯): 枠が満杯でも changed (index_full にならない)・印と記録は元のまま・枠は満杯のまま', async () => {
    store.strings.set('handle:alice', rawRecord(OWNER, { ...LISTED, agentListing: false }));
    mark('alice', OWNER.toLowerCase(), '{"at":1}');
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX));
    beforeFirstEval(() => {
      store.strings.set('handle:alice', rawRecord(OWNER, LISTED).replace('"updatedAt":1000', '"updatedAt":5000'));
    });
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['changed']);
    expect(agentIndex()).toEqual(fillers(AGENT_SHOP_INDEX_MAX));
    expect(summary('alice')).toBeUndefined();
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(metas()?.get('alice')).toBe('{"at":1}');
  });

  it('MUST 2 (逆): TS が掲載オンを読んだ後に、店主が掲載オフで保存し直した: changed・枠に入らない・印と記録は元のまま', async () => {
    store.strings.set('handle:alice', rawRecord(OWNER, LISTED));
    mark('alice', OWNER.toLowerCase(), '{"at":1}');
    beforeFirstEval(() => {
      store.strings.set('handle:alice', rawRecord(OWNER, { ...LISTED, agentListing: false }).replace('"updatedAt":1000', '"updatedAt":5000'));
    });
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['changed']);
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(metas()?.get('alice')).toBe('{"at":1}');
  });

  it('changed のあと読み直して取り消せば relisted になる (同じ手順の再実行で収束する)', async () => {
    store.strings.set('handle:alice', rawRecord(OWNER, { ...LISTED, agentListing: false }));
    mark('alice', OWNER.toLowerCase(), '{"at":1}');
    beforeFirstEval(() => {
      store.strings.set('handle:alice', rawRecord(OWNER, LISTED).replace('"updatedAt":1000', '"updatedAt":5000'));
    });
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['changed']);
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['relisted']);
    expect(agentIndex()).toEqual(['alice']);
    expect(marks()).toBeUndefined();
  });

  it('持ち主が違う (別のウォレットが同じ名前を取った): TS が読んだ後に持ち主が替わり updatedAt も違っても、ver に関係なく 4 (unmarked)・今の持ち主の枠・順位・summary は変わらない', async () => {
    store.strings.set('handle:alice', rawRecord(OWNER, LISTED));
    mark('alice', OWNER.toLowerCase(), '{"at":1}');
    await claim('bob', { owner: wallet(7), storefront: LISTED });
    store.strings.set('handle:alice', rawRecord(OTHER, LISTED));
    await claim('carol', { owner: wallet(8), storefront: LISTED });
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['carol', 'alice', 'bob']);
    const summaryBefore = '{"handle":"alice","marker":"今の持ち主の summary"}';
    store.strings.set(agentShopSummaryKey('alice'), summaryBefore);
    beforeFirstEval(() => {
      store.strings.set('handle:alice', rawRecord(OTHER, LISTED).replace('"updatedAt":1000', '"updatedAt":9000'));
    });
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual(['carol', 'alice', 'bob']);
    expect(store.strings.get(agentShopSummaryKey('alice'))).toBe(summaryBefore);
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });
});

describe('L-12 持ち主が変わった後の古い印の取り消し', () => {
  it('(a) 別の持ち主が掲載中: 4 で古い印だけ消え、別の持ち主の枠・順位・summary は変わらない', async () => {
    await claim('alice', { storefront: LISTED });
    await delist(['alice']);
    expect(await releaseHandle({ handle: 'alice', owner: OWNER })).toBe('released');
    await claim('alice', { owner: OTHER, storefront: LISTED });
    await claim('bob', { owner: wallet(7), storefront: LISTED }); // bob が先頭・alice は 2 番目
    expect(agentIndex()).toEqual(['bob', 'alice']);
    const summaryBefore = store.strings.get(agentShopSummaryKey('alice'));
    const recordBefore = store.strings.get('handle:alice');
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());

    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual(['bob', 'alice']);
    expect(store.strings.get(agentShopSummaryKey('alice'))).toBe(summaryBefore);
    expect(store.strings.get('handle:alice')).toBe(recordBefore);
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });

  it('(b) 別の持ち主が満杯で未掲載: 4 で古い印だけ消え、枠は満杯のまま・summary はできず・印の書き戻しもしない', async () => {
    await claim('alice', { storefront: LISTED });
    await delist(['alice']);
    await releaseHandle({ handle: 'alice', owner: OWNER });
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX));
    expect(await claim('alice', { owner: OTHER, storefront: LISTED })).toMatchObject({ status: 'created', listing: 'index_full' });
    const recordBefore = store.strings.get('handle:alice');

    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual(fillers(AGENT_SHOP_INDEX_MAX));
    expect(summary('alice')).toBeUndefined();
    expect(store.strings.get('handle:alice')).toBe(recordBefore);
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });
});

// --- L-9 性質テスト ---

// 乱数の種を固定する (mulberry32)。失敗したら同じ手順で再現できる。
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('L-9 性質: 不変条件は乱数の操作列のどの手のあとでも成り立つ', () => {
  const NAMES = ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'];
  const WALLETS = [1, 2, 3, 4].map(wallet);

  // 枠に居る handle で、印が今の持ち主に合うものは無い・summary のある handle は枠に居る・枠に重複が無い。
  function violations(): string[] {
    const out: string[] = [];
    const index = agentIndex();
    if (new Set(index).size !== index.length) out.push('index に重複');
    for (const handle of index) {
      const markOwner = marks()?.get(handle);
      const raw = store.strings.get(`handle:${handle}`);
      if (markOwner === undefined || raw === undefined) continue;
      const record = JSON.parse(raw) as HandleRecord;
      if (record.owner.toLowerCase() === markOwner) out.push(`${handle}: 印が今の持ち主に合うのに枠に居る`);
    }
    for (const key of store.keys()) {
      if (!key.startsWith('shops:summary:')) continue;
      const handle = key.slice('shops:summary:'.length);
      if (!index.includes(handle)) out.push(`${handle}: summary があるのに枠に居ない`);
    }
    return out;
  }

  it('claim・update (掲載あり / なし / そのまま)・release・delist・relist を 500 手 × 3 つの種 (同じ名前の取り合い・満杯の近く)', async () => {
    const seen = { delisted: 0, relisted: 0, unmarked: 0, indexFullRelist: 0, saveDelisted: 0, indexFullSave: 0, marked: 0 };
    for (const seed of [20261130, 7, 424242]) {
      installStore();
      // 満杯の近く: 実 Lua の上限は 500 固定なので、先に 494 件の枠を埋めておく (実際のお店 6 つで 500 に届く)。
      store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX - 6));
      const rand = mulberry32(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
      let now = 1_000;
      for (let step = 0; step < 500; step++) {
        now += 10;
        const name = pick(NAMES);
        const op = rand();
        const raw = store.strings.get(`handle:${name}`);
        const current = raw && raw !== 'not-json' ? (JSON.parse(raw) as HandleRecord) : undefined;
        // 7 割は今の持ち主で操作する (残りは別のウォレット = 取り違え・taken・forbidden の道)。
        const actor = current && rand() < 0.7 ? current.owner : pick(WALLETS);
        let label: string;
        if (op < 0.25) {
          label = `claim ${name} by ${actor}`;
          const r = await claim(name, { owner: actor, ...(rand() < 0.75 ? { storefront: LISTED } : {}) }, now);
          if ('listing' in r && r.listing === 'delisted') seen.saveDelisted++;
          if ('listing' in r && r.listing === 'index_full') seen.indexFullSave++;
        } else if (op < 0.5) {
          label = `update ${name} by ${actor}`;
          const pickSf = rand();
          const sf = pickSf < 0.6 ? LISTED : pickSf < 0.85 ? null : undefined;
          const r = await update(name, current?.updatedAt ?? 0, sf, now, actor);
          if ('listing' in r && r.listing === 'delisted') seen.saveDelisted++;
          if ('listing' in r && r.listing === 'index_full') seen.indexFullSave++;
        } else if (op < 0.6) {
          label = `release ${name} by ${actor}`;
          await releaseHandle({ handle: name, owner: actor });
        } else if (op < 0.8) {
          const handles = [...new Set([pick(NAMES), pick(NAMES), name])].slice(0, 1 + Math.floor(rand() * 3));
          label = `delist ${handles.join(',')}`;
          const res = outcomes(await delist(handles, { at: now }));
          seen.delisted += res.filter((x) => x === 'delisted').length;
          seen.marked += res.filter((x) => x === 'marked').length;
        } else if (op < 0.95) {
          const handles = [...new Set([pick(NAMES), pick(NAMES), name])].slice(0, 1 + Math.floor(rand() * 3));
          label = `relist ${handles.join(',')}`;
          const res = outcomes(await relistAgentShops({ handles }));
          seen.relisted += res.filter((x) => x === 'relisted').length;
          seen.unmarked += res.filter((x) => x === 'unmarked').length;
          seen.indexFullRelist += res.filter((x) => x === 'index_full').length;
        } else {
          // filler を 1 つ外して満杯の近くを行き来させる (空きが 1 つ増える)。
          label = 'drop filler';
          const index = agentIndex();
          const at = index.findIndex((h) => h.startsWith('filler'));
          if (at >= 0) store.lists.set(AGENT_SHOP_INDEX_KEY, index.filter((_, i) => i !== at));
        }
        expect(violations(), `seed ${seed} step ${step}: ${label}`).toEqual([]);
        // 毎回、filler が足りなくなっても満杯の近くに戻す (filler を補充)。
        const n = agentIndex().length;
        if (rand() < 0.1 && n < AGENT_SHOP_INDEX_MAX - 3) {
          store.lists.set(AGENT_SHOP_INDEX_KEY, [...agentIndex(), ...fillers(AGENT_SHOP_INDEX_MAX - 2 - n).map((f) => `${f}-top${step}`)]);
        }
      }
    }
    // 空振り防止: 外す・戻す・満杯・古い印の取り消し・印のある保存の道を実際に通っていること。
    expect(seen.delisted).toBeGreaterThan(0);
    expect(seen.marked).toBeGreaterThan(0);
    expect(seen.relisted).toBeGreaterThan(0);
    expect(seen.unmarked).toBeGreaterThan(0);
    expect(seen.saveDelisted).toBeGreaterThan(0);
    expect(seen.indexFullSave + seen.indexFullRelist).toBeGreaterThan(0);
  }, 300_000);
});

// --- L-10 差分テスト ---

type Dump = Record<string, unknown>;

// JSON の文字列は key の順を揃えて比べる: Lua の cjson.encode は table の key の順が実行ごとに変わる (summary が該当)。
function canonicalJson(value: string): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sort(x)]))
        : v;
  try {
    return JSON.stringify(sort(JSON.parse(value)));
  } catch {
    return value; // JSON でない文字列 (壊れた record の罠など) はそのまま。
  }
}

// 印の 2 キーを除く KV の全部 (型ごと)。
function dumpStore(s: FakeRedisStore): Dump {
  const skip = new Set([AGENT_SHOP_DELISTED_KEY, AGENT_SHOP_DELISTED_META_KEY]);
  const entries = (m: Map<string, unknown>, f: (v: never) => unknown) =>
    [...m].filter(([k]) => !skip.has(k)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, f(v as never)]);
  return {
    strings: entries(s.strings, (v: string) => canonicalJson(v)),
    lists: entries(s.lists, (v) => v),
    sets: entries(s.sets, (v: Set<string>) => [...v].sort()),
    zsets: entries(s.zsets, (v: Map<string, number>) => [...v].sort()),
    hashes: entries(s.hashes, (v: Map<string, string>) => [...v]),
  };
}

describe('L-10 差分: 印が無い・関係ない印だけ・別の持ち主の印のとき、保存の戻り値と KV (印の 2 キーを除く) が今までと同じ', () => {
  type Step = { label: string; status: string; listing?: string; json: string };
  async function runSequence(seedMarks: [string, string][]): Promise<{ steps: Step[]; dump: Dump }> {
    installStore();
    for (const [handle, owner] of seedMarks) mark(handle, owner, '{"at":1}');
    const steps: Step[] = [];
    // 各手の status と listing を個別に記録する (後で手ごとに assert する = ラベルの文字列では判定しない)。
    const rec = async (label: string, p: Promise<unknown>) => {
      const r = await p;
      const o = typeof r === 'object' && r !== null ? (r as { status?: string; listing?: string }) : {};
      steps.push({ label, status: typeof r === 'string' ? r : (o.status ?? ''), ...(o.listing ? { listing: o.listing } : {}), json: JSON.stringify(r) });
    };

    await rec('claim alice (掲載しない)', claim('alice'));
    await rec('claim bob (掲載)', claim('bob', { storefront: LISTED }));
    await rec('update alice 掲載', update('alice', 1_000, LISTED, 2_000));
    await rec('update alice 古い updatedAt', update('alice', 999, LISTED, 2_500));
    await rec('update alice 別の人', update('alice', 2_000, LISTED, 2_600, OTHER));
    store.strings.set('handle:broken', 'not-json');
    await rec('update 壊れた record', update('broken', 1_000, LISTED));
    await rec('update alice 掲載をやめる', update('alice', 2_000, null, 3_000));
    await rec('claim alice 既存', claim('alice'));
    await rec('claim carol (3 つ目・掲載しない)', claim('carol'));
    await rec('claim dave (4 つ目)', claim('dave'));
    await rec('claim 別のウォレットの掲載 eve', claim('eve', { owner: wallet(2), storefront: LISTED }));
    // 満杯 (index_full): 枠に 500 件を置いて、掲載する新規と掲載する更新を試す。
    store.lists.set(AGENT_SHOP_INDEX_KEY, [...fillers(AGENT_SHOP_INDEX_MAX)]);
    await rec('claim frank 満杯', claim('frank', { owner: wallet(3), storefront: LISTED }));
    await rec('update carol 掲載 満杯', update('carol', 1_000, LISTED, 4_000));
    await rec('release bob', releaseHandle({ handle: 'bob', owner: OWNER }));
    await rec('release alice 別の人', releaseHandle({ handle: 'alice', owner: OTHER }));
    await rec('release alice', releaseHandle({ handle: 'alice', owner: OWNER }));
    await rec('release alice 2 回目', releaseHandle({ handle: 'alice', owner: OWNER }));
    return { steps, dump: dumpStore(store) };
  }

  // 手ごとの実際の戻り (手順の意図どおりに各道を通っていること。満杯の保存 = CAS が index_full を返す手を含む)。
  const EXPECTED: [string, string, string | undefined][] = [
    ['claim alice (掲載しない)', 'created', undefined],
    ['claim bob (掲載)', 'created', undefined],
    ['update alice 掲載', 'updated', undefined],
    ['update alice 古い updatedAt', 'conflict', undefined],
    ['update alice 別の人', 'taken', undefined],
    ['update 壊れた record', 'taken', undefined],
    ['update alice 掲載をやめる', 'updated', undefined],
    ['claim alice 既存', 'conflict', undefined],
    ['claim carol (3 つ目・掲載しない)', 'created', undefined],
    ['claim dave (4 つ目)', 'limit', undefined],
    ['claim 別のウォレットの掲載 eve', 'created', undefined],
    ['claim frank 満杯', 'created', 'index_full'],
    ['update carol 掲載 満杯', 'updated', 'index_full'],
    ['release bob', 'released', undefined],
    ['release alice 別の人', 'forbidden', undefined],
    ['release alice', 'released', undefined],
    ['release alice 2 回目', 'not_found', undefined],
  ];
  const table = (steps: Step[]) => steps.map((s) => [s.label, s.status, s.listing]);

  it('3 通りの初期の印で、戻り値の列と KV の全部が一致する (印が効くのは「同じ持ち主の印」だけ)', async () => {
    const none = await runSequence([]);
    const unrelated = await runSequence([['zzz', OWNER.toLowerCase()], ['yyy', OTHER.toLowerCase()]]);
    // 同じ handle で別の持ち主の印 (alice・bob・carol は OWNER・eve は wallet(2)・frank は wallet(3) のお店)。
    const otherOwner = await runSequence([
      ['alice', OTHER.toLowerCase()],
      ['bob', OTHER.toLowerCase()],
      ['carol', OTHER.toLowerCase()],
      ['eve', OTHER.toLowerCase()],
      ['frank', OTHER.toLowerCase()],
    ]);
    // 空振り防止: 各手の status と listing を 1 つずつ確かめる。特に満杯の CAS (updated + index_full) と満杯の CLAIM
    // (created + index_full) が本当に起き、所有数の上限 (limit)・conflict・taken の道も通っている。delisted は 1 つも無い。
    expect(table(none.steps)).toEqual(EXPECTED);
    expect(none.steps.some((s) => s.listing === 'delisted')).toBe(false);
    expect(table(unrelated.steps)).toEqual(EXPECTED);
    expect(table(otherOwner.steps)).toEqual(EXPECTED);
    expect(unrelated.steps.map((s) => s.json)).toEqual(none.steps.map((s) => s.json));
    expect(unrelated.dump).toEqual(none.dump);
    expect(otherOwner.steps.map((s) => s.json)).toEqual(none.steps.map((s) => s.json));
    expect(otherOwner.dump).toEqual(none.dump);
  });

  it('対照: 同じ持ち主の印がある handle だけは、保存が delisted になる (差分テストが印を無視していない)', async () => {
    const same = await runSequence([['alice', OWNER.toLowerCase()], ['bob', OWNER.toLowerCase()]]);
    // 印のある alice の「掲載する更新」と bob の「掲載する新規」だけが delisted。ほかの手は同じ。
    const delisted = same.steps.filter((s) => s.listing === 'delisted').map((s) => s.label);
    expect(delisted).toEqual(['claim bob (掲載)', 'update alice 掲載']);
  });
});
