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
  agentShopDelistedSummaryKey,
  agentShopSummaryKey,
  delistAgentShops,
  relistAgentShops,
  releaseHandle,
  reserveOrUpdateHandle,
  type AgentShopBatchResult,
} from '@/lib/handleStore';
import type { HandleRecord, HandleTipConfig } from '@/lib/handle';
import { readAdminShopsSnapshot } from '@/lib/shops/adminSnapshot';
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
const copy = (handle: string) => store.strings.get(agentShopDelistedSummaryKey(handle));
const copyKeys = () => store.keys().filter((k) => k.startsWith('shops:agent-delisted:summary:'));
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
    const summaryBefore = summary('alice');
    const summaryRaw = store.strings.get(agentShopSummaryKey('alice'));
    expect(summaryBefore).toBeDefined();
    const ownerListBefore = [...store.lists.get(`wallet:handles:${OWNER.toLowerCase()}`)!];

    const res = await delist(['alice'], { reason: 'content', note: '転載の疑い', at: 1_700_000_123_456 });
    expect(res).toEqual({ ok: true, results: [{ handle: 'alice', result: 'delisted' }] });
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    // 取り消しのために、外す前の summary を byte 列のまま写しに取ってある。
    expect(copy('alice')).toBe(summaryRaw);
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

  it('写し: summary が無い (枠に居ない・印だけ) なら古い写しも消す・record が無い / 壊れた (印を付けない) お店は写しに触れない', async () => {
    await claim('plain'); // 掲載しないお店 (summary なし)
    store.strings.set(agentShopDelistedSummaryKey('plain'), '{"stale":true}');
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['ghost']);
    store.strings.set(agentShopSummaryKey('ghost'), '{"handle":"ghost"}');
    store.strings.set(agentShopDelistedSummaryKey('ghost'), '{"keep":"ghost"}');
    store.strings.set('handle:broken', 'not-json');
    store.strings.set(agentShopDelistedSummaryKey('broken'), '{"keep":"broken"}');
    store.strings.set(agentShopDelistedSummaryKey('nothing'), '{"keep":"nothing"}');

    expect(outcomes(await delist(['plain', 'ghost', 'broken', 'nothing']))).toEqual(['marked', 'slot_freed', 'not_found', 'not_found']);
    expect(copy('plain')).toBeUndefined();
    expect(copy('ghost')).toBe('{"keep":"ghost"}');
    expect(copy('broken')).toBe('{"keep":"broken"}');
    expect(copy('nothing')).toBe('{"keep":"nothing"}');
  });

  it('写し: 枠に居ない・summary も無い掲載予定のお店 (満杯で未掲載) は、印だけで写しの key を作らない', async () => {
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX));
    expect(await claim('alice', { storefront: LISTED })).toMatchObject({ listing: 'index_full' });
    expect(outcomes(await delist(['alice']))).toEqual(['marked']);
    expect(copyKeys()).toEqual([]);
  });

  it('持ち主が同じ間にもう一度外すと、2 回目は枠に居ないので marked になり、記録は新しい方に更新される', async () => {
    await claim('alice', { storefront: LISTED });
    expect(outcomes(await delist(['alice'], { at: 1_000 }))).toEqual(['delisted']);
    expect(outcomes(await delist(['alice'], { at: 2_000, reason: 'other' }))).toEqual(['marked']);
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(JSON.parse(metas()!.get('alice')!)).toMatchObject({ at: 2_000, reason: 'other' });
    expect(agentIndex()).toEqual([]);
  });

  it('同じお店を 2 回外しても 1 回目の写しは残り、取り消しで外す前の summary (byte 列) に戻る (Codex の 4 回目の MUST)', async () => {
    await claim('alice', { storefront: LISTED });
    const before = store.strings.get(agentShopSummaryKey('alice'));
    expect(before).toBeDefined();
    expect(outcomes(await delist(['alice'], { at: 1_000 }))).toEqual(['delisted']);
    expect(outcomes(await delist(['alice'], { at: 2_000 }))).toEqual(['marked']);
    expect(copy('alice')).toBe(before);
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['relisted']);
    expect(store.strings.get(agentShopSummaryKey('alice'))).toBe(before);
    expect(agentIndex()).toEqual(['alice']);
    expect(copyKeys()).toEqual([]);
  });

  it('別の持ち主の古い印の写しは、summary の無いお店を外し直すと消える (古い持ち主の summary を今の持ち主に戻さない)', async () => {
    markWithCopy('alice', OTHER.toLowerCase(), 1_000, '{"handle":"alice","updatedAt":1000}');
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX));
    expect(await claim('alice', { owner: OWNER, storefront: LISTED })).toMatchObject({ listing: 'index_full' });
    expect(outcomes(await delist(['alice']))).toEqual(['marked']);
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(copy('alice')).toBeUndefined();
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

// 外した記録のある状態を手で作る: 印 + 記録 + 外したときの summary の写し (updatedAt を持つ JSON)。
function markWithCopy(handle: string, owner: string, updatedAt = 1_000, copyRaw?: string) {
  mark(handle, owner, '{"at":1}');
  store.strings.set(agentShopDelistedSummaryKey(handle), copyRaw ?? JSON.stringify({ handle, updatedAt }));
}

// お店を掲載で作って運営が外す (外す前の summary の byte 列を返す)。
async function publishAndDelist(handle: string, owner = OWNER, nowMs = 1_000) {
  await claim(handle, { owner, storefront: LISTED }, nowMs);
  const before = store.strings.get(agentShopSummaryKey(handle));
  expect(before).toBeDefined();
  expect(outcomes(await delist([handle], { at: 42 }))).toEqual(['delisted']);
  return before!;
}

describe('RELIST_AGENT_SHOPS (real Lua・1 本の EVAL で読んで書く)', () => {
  it('(a) 外した後に何もしていない: relisted・summary は外す前と byte 列まで同じ・枠の先頭に戻り、印・記録・写しが消える', async () => {
    const before = await publishAndDelist('alice');
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['bob']);
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['relisted']);
    expect(agentIndex()).toEqual(['alice', 'bob']);
    expect(store.strings.get(agentShopSummaryKey('alice'))).toBe(before);
    expect(parseShopSummary(before)).not.toBeNull();
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
    // 取り消した後の保存は普通に載る。
    expect(await update('alice', 1_000, LISTED)).toMatchObject({ status: 'updated' });
    expect(agentIndex()).toEqual(['alice', 'bob']);
  });

  it('(b) 外した後に店主が保存し直した (CAS): unmarked・枠に入らない・印・記録・写しが消える。その後の保存で今の形の summary で載る', async () => {
    await publishAndDelist('alice');
    const menu = [{ id: 'z', name: 'ラテ', price: '650' }];
    expect(await update('alice', 1_000, { ...LISTED, menu })).toMatchObject({ status: 'updated', listing: 'delisted' });
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
    expect(await update('alice', 2_000, { ...LISTED, menu }, 3_000)).toMatchObject({ status: 'updated' });
    expect(agentIndex()).toEqual(['alice']);
    expect(summary('alice')).toMatchObject({ updatedAt: 3_000, menu: { itemIds: ['z'] } });
  });

  it('(c) 掲載をやめて保存 (updatedAt が進む) / updatedAt が同じでも掲載を選んでいない record: どちらも unmarked', async () => {
    await publishAndDelist('alice');
    expect(await update('alice', 1_000, null, 2_000)).toMatchObject({ status: 'updated' });
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(marks()).toBeUndefined();
    expect(copyKeys()).toEqual([]);

    await publishAndDelist('bob', wallet(5));
    store.strings.set('handle:bob', rawRecord(wallet(5), { ...LISTED, agentListing: false })); // updatedAt は 1000 のまま
    expect(outcomes(await relistAgentShops({ handles: ['bob'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual([]);
    expect(summary('bob')).toBeUndefined();
    expect(copyKeys()).toEqual([]);
  });

  it('(d) 同じ持ち主が手放して取り直した: unmarked・枠に入らない・印・記録・写しが消える', async () => {
    await publishAndDelist('alice');
    expect(await releaseHandle({ handle: 'alice', owner: OWNER })).toBe('released');
    expect(await claim('alice', { storefront: LISTED }, 5_000)).toMatchObject({ status: 'created', listing: 'delisted' });
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
  });

  it('(e) 別の持ち主が同じ名前を取った (掲載中): updatedAt・掲載の選びが同じでも unmarked・今の持ち主の枠・順位・summary は変わらない', async () => {
    await publishAndDelist('alice');
    expect(await releaseHandle({ handle: 'alice', owner: OWNER })).toBe('released');
    // 別の持ち主も同じ時刻 (updatedAt = 1000) に掲載で取る: 持ち主の一致を外すと、取り消しが他人の枠を動かす。
    const otherStore = { ...LISTED, menu: [{ id: 'o', name: '別の人の品', price: '300' }] };
    await claim('alice', { owner: OTHER, storefront: otherStore });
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
    expect(copyKeys()).toEqual([]);
  });

  it('(e) 別の持ち主が満杯で未掲載: unmarked・枠は満杯のまま・summary はできず・印も写しも書き戻さない', async () => {
    await publishAndDelist('alice');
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
    expect(copyKeys()).toEqual([]);
  });

  it('取り消しの時点で持ち主が替わっている (updatedAt も違う): unmarked・今の持ち主の枠・順位・summary は変わらない', async () => {
    await publishAndDelist('alice');
    await claim('bob', { owner: wallet(7), storefront: LISTED });
    // 外した後、取り消しの前に handle が別の持ち主に渡り、その人の summary が枠の 2 番目にある。
    store.strings.set('handle:alice', rawRecord(OTHER, LISTED).replace('"updatedAt":1000', '"updatedAt":9000'));
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['carol', 'alice', 'bob']);
    const summaryBefore = '{"handle":"alice","marker":"今の持ち主の summary"}';
    store.strings.set(agentShopSummaryKey('alice'), summaryBefore);
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual(['carol', 'alice', 'bob']);
    expect(store.strings.get(agentShopSummaryKey('alice'))).toBe(summaryBefore);
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
  });

  it('(f) record が無い・壊れている・持ち主が文字列でない: unmarked・枠に触れない・印・記録・写しが消える', async () => {
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['keep']);
    store.strings.set(agentShopSummaryKey('keep'), '{"handle":"keep"}');
    store.strings.set('handle:junk', 'not-json');
    store.strings.set('handle:noowner', JSON.stringify({ owner: 5, updatedAt: 1_000, storefront: LISTED }));
    markWithCopy('junk', OWNER.toLowerCase());
    markWithCopy('noowner', OWNER.toLowerCase());
    markWithCopy('ghost', OWNER.toLowerCase()); // record が無い
    expect(outcomes(await relistAgentShops({ handles: ['junk', 'noowner', 'ghost'] }))).toEqual(['unmarked', 'unmarked', 'unmarked']);
    expect(agentIndex()).toEqual(['keep']);
    expect(summary('keep')).toEqual({ handle: 'keep' });
    for (const h of ['junk', 'noowner', 'ghost']) expect(summary(h)).toBeUndefined();
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
  });

  it('(g) 写しが無い (外したときに summary が無かった = 満杯で未掲載・掲載しないお店・手書きの印): unmarked・枠に入らない', async () => {
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX));
    expect(await claim('alice', { storefront: LISTED })).toMatchObject({ status: 'created', listing: 'index_full' });
    await claim('plain', { owner: wallet(3) }); // 掲載しないお店
    expect(outcomes(await delist(['alice', 'plain']))).toEqual(['marked', 'marked']);
    expect(copyKeys()).toEqual([]);
    store.strings.set('handle:hand', rawRecord(wallet(4), LISTED));
    mark('hand', wallet(4), '{"at":1}'); // 写しの無い手書きの印
    store.lists.set(AGENT_SHOP_INDEX_KEY, []); // 空きができても、写しが無いので戻さない
    expect(outcomes(await relistAgentShops({ handles: ['alice', 'plain', 'hand'] }))).toEqual(['unmarked', 'unmarked', 'unmarked']);
    expect(agentIndex()).toEqual([]);
    for (const h of ['alice', 'plain', 'hand']) expect(summary(h)).toBeUndefined();
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
  });

  it('(h) 満杯: index_full・枠は満杯のまま・summary はできず・印・記録・写しは元のまま (byte 列)。空けば戻せる', async () => {
    const before = await publishAndDelist('alice');
    const markBefore = marks()!.get('alice');
    const metaBefore = metas()!.get('alice');
    const copyBefore = copy('alice');
    expect(copyBefore).toBe(before);
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX));

    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['index_full']);
    expect(agentIndex()).toEqual(fillers(AGENT_SHOP_INDEX_MAX));
    expect(summary('alice')).toBeUndefined();
    expect(marks()?.get('alice')).toBe(markBefore);
    expect(metas()?.get('alice')).toBe(metaBefore);
    expect(copy('alice')).toBe(copyBefore);
    expect(JSON.parse(metaBefore!)).toMatchObject({ at: 42 });

    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX - 1));
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['relisted']);
    expect(agentIndex()).toHaveLength(AGENT_SHOP_INDEX_MAX);
    expect(agentIndex()[0]).toBe('alice');
    expect(store.strings.get(agentShopSummaryKey('alice'))).toBe(before);
    expect(marks()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
  });

  it('(h) 枠に居る (重複) お店は満杯でも戻せる: 自分が居るので 500 件に数えない', async () => {
    const before = await publishAndDelist('alice');
    store.lists.set(AGENT_SHOP_INDEX_KEY, [...fillers(AGENT_SHOP_INDEX_MAX - 1), 'alice']);
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['relisted']);
    expect(agentIndex()).toHaveLength(AGENT_SHOP_INDEX_MAX);
    expect(agentIndex()[0]).toBe('alice');
    expect(store.strings.get(agentShopSummaryKey('alice'))).toBe(before);
  });

  it('(i) record の updatedAt が文字列の古い record: unmarked (数でない)・2 回目の取り消しは not_marked (収束する)', async () => {
    await publishAndDelist('alice');
    store.strings.set('handle:alice', rawRecord(OWNER, LISTED).replace('"updatedAt":1000', '"updatedAt":"1000"'));
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(marks()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['not_marked']);
  });

  it('(k) record にも写しにも updatedAt が無い古い記録: 「変わっていない」と読まず unmarked (nil == nil を通さない)', async () => {
    store.strings.set('handle:alice', JSON.stringify({ owner: OWNER, config: CONFIG, createdAt: 1, storefront: LISTED }));
    markWithCopy('alice', OWNER.toLowerCase(), 1_000, JSON.stringify({ handle: 'alice' }));
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
    expect(agentIndex()).toEqual([]);
    expect(summary('alice')).toBeUndefined();
    expect(copyKeys()).toEqual([]);
  });

  it('(l) 外されている間に店主が掲載をやめて保存すると、summary の写しが消える (印は残る・プライバシー 3-2)', async () => {
    await publishAndDelist('alice');
    expect(copy('alice')).toBeDefined();
    expect(await update('alice', 1_000, null, 2_000)).toMatchObject({ status: 'updated' });
    expect(copyKeys()).toEqual([]);
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(outcomes(await relistAgentShops({ handles: ['alice'] }))).toEqual(['unmarked']);
  });

  it('(m) 外されているお店を手放すと、summary の写しが消える (印は残る = 同じ持ち主が取り直しても外されたまま)', async () => {
    await publishAndDelist('alice');
    expect(copy('alice')).toBeDefined();
    expect(await releaseHandle({ handle: 'alice', owner: OWNER })).toBe('released');
    expect(copyKeys()).toEqual([]);
    expect(marks()?.get('alice')).toBe(OWNER.toLowerCase());
    expect(await claim('alice', { storefront: LISTED }, 3_000)).toMatchObject({ status: 'created', listing: 'delisted' });
    expect(agentIndex()).toEqual([]);
  });

  it('(j) 古い形の summary (公開の検索が受け付けない形・chains が空の古い record) も、外す前と同じ状態に戻るだけ (作り直さない・byte 列)', async () => {
    // 手書きの古い summary (空白入り: Lua が作り直すと byte 列が変わるので、写しそのままかを見分けられる)。
    const oldSummary = '{ "handle": "old", "updatedAt": 1000, "menu": [ {"id": 1, "name": "ブレンド"} ], "legacy": true }';
    expect(parseShopSummary(oldSummary)).toBeNull();
    store.strings.set('handle:old', rawRecord(OWNER, { ...LISTED, chains: [] }));
    store.lists.set(AGENT_SHOP_INDEX_KEY, ['old']);
    store.strings.set(agentShopSummaryKey('old'), oldSummary);
    expect(outcomes(await delist(['old']))).toEqual(['delisted']);
    expect(copy('old')).toBe(oldSummary);
    expect(agentIndex()).toEqual([]);
    expect(outcomes(await relistAgentShops({ handles: ['old'] }))).toEqual(['relisted']);
    expect(agentIndex()).toEqual(['old']);
    expect(store.strings.get(agentShopSummaryKey('old'))).toBe(oldSummary);
    expect(marks()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
  });

  it('印が無い handle は not_marked で何も変えない (写しだけ残っていても触れない)', async () => {
    store.strings.set(agentShopDelistedSummaryKey('nomark'), '{"handle":"nomark","updatedAt":1000}');
    store.strings.set('handle:nomark', rawRecord(OWNER, LISTED));
    expect(outcomes(await relistAgentShops({ handles: ['nomark'] }))).toEqual(['not_marked']);
    expect(agentIndex()).toEqual([]);
    expect(copy('nomark')).toBe('{"handle":"nomark","updatedAt":1000}');
  });

  it('1 回の取り消しで満杯になっても、混ざった件が巻き込まれない: 空き 1 つに 2 件 → relisted と index_full', async () => {
    await publishAndDelist('a1', wallet(1));
    await publishAndDelist('a2', wallet(2));
    store.lists.set(AGENT_SHOP_INDEX_KEY, fillers(AGENT_SHOP_INDEX_MAX - 1));
    expect(outcomes(await relistAgentShops({ handles: ['a1', 'a2'] }))).toEqual(['relisted', 'index_full']);
    expect([...marks()!.keys()]).toEqual(['a2']);
    expect([...metas()!.keys()]).toEqual(['a2']);
    expect(copyKeys()).toEqual([agentShopDelistedSummaryKey('a2')]);
    expect(agentIndex()).toHaveLength(AGENT_SHOP_INDEX_MAX);
  });

  it('混ざった回: 壊れた record・店主が保存し直した件が同じ回のほかの件を巻き込まない (前後は relisted)', async () => {
    await publishAndDelist('g1', wallet(1));
    await publishAndDelist('bad', wallet(2));
    await publishAndDelist('moved', wallet(3));
    await publishAndDelist('g2', wallet(4));
    store.strings.set('handle:bad', 'not-json');
    expect(await update('moved', 1_000, LISTED, 2_000, wallet(3))).toMatchObject({ listing: 'delisted' });
    expect(outcomes(await relistAgentShops({ handles: ['g1', 'bad', 'moved', 'g2', 'nomark'] }))).toEqual([
      'relisted', 'unmarked', 'unmarked', 'relisted', 'not_marked',
    ]);
    expect(agentIndex()).toEqual(['g2', 'g1']);
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
  });

  it('上限 (25 件) を 1 回で流せる', async () => {
    const handles = Array.from({ length: AGENT_SHOP_ADMIN_BATCH_MAX }, (_, i) => `shop${i}`);
    const before: string[] = [];
    for (const [i, handle] of handles.entries()) before.push(await publishAndDelist(handle, wallet(i + 1)));
    expect(outcomes(await relistAgentShops({ handles }))).toEqual(handles.map(() => 'relisted'));
    expect(agentIndex()).toHaveLength(25);
    expect(new Set(agentIndex()).size).toBe(25);
    expect(handles.map((h) => store.strings.get(agentShopSummaryKey(h)))).toEqual(before);
    expect(marks()).toBeUndefined();
    expect(metas()).toBeUndefined();
    expect(copyKeys()).toEqual([]);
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

describe('運営の一覧 (readAdminShopsSnapshot) を本物の Lua の 1 本の読み取りで読む', () => {
  it('枠が空・印が無いとき: count 0・空の一覧 (HGETALL が空の配列で返る)', async () => {
    expect(await readAdminShopsSnapshot()).toEqual({ max: AGENT_SHOP_INDEX_MAX, count: 0, listed: [], delisted: [] });
  });

  it('枠に居るのに summary が欠けたお店があっても、一覧は読める (枠は 1 件・name は null)', async () => {
    await claim('cafe', { storefront: LISTED });
    store.strings.delete(agentShopSummaryKey('cafe'));
    const snap = await readAdminShopsSnapshot();
    expect(snap).not.toBeNull();
    expect(snap!.count).toBe(1);
    expect(snap!.listed).toEqual([expect.objectContaining({ handle: 'cafe', name: null })]);
  });

  it('掲載中・外した掲載・別の持ち主の古い印が、同じ時点の 1 本の読み取りで並ぶ (record は読まない)', async () => {
    await claim('cafe', { storefront: LISTED });
    await claim('tea', { owner: OTHER, storefront: LISTED });
    await delist(['tea'], { at: 2_000, reason: 'content', note: 'メモ' });
    // 別の持ち主の古い印 (手放されて OWNER が取り直した cafe に、OTHER の古い印が残っている形)。
    mark('cafe', OTHER.toLowerCase(), JSON.stringify({ at: 1_000, by: ADMIN.toLowerCase(), reason: 'flood' }));
    const snap = await readAdminShopsSnapshot();
    expect(snap).not.toBeNull();
    expect(snap!.count).toBe(1);
    expect(snap!.listed).toEqual([
      expect.objectContaining({ handle: 'cafe', name: '掲載珈琲店', itemCount: 2, minPrice: '9.5', maxPrice: '500' }),
    ]);
    expect(snap!.delisted).toEqual([
      { handle: 'tea', owner: OTHER.toLowerCase(), at: 2_000, by: ADMIN.toLowerCase(), reason: 'content', note: 'メモ', currentlyListed: false },
      { handle: 'cafe', owner: OTHER.toLowerCase(), at: 1_000, by: ADMIN.toLowerCase(), reason: 'flood', note: null, currentlyListed: true },
    ]);
  });
});

describe('L-9 性質: 不変条件は乱数の操作列のどの手のあとでも成り立つ', () => {
  const NAMES = ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'];
  const WALLETS = [1, 2, 3, 4].map(wallet);

  // 枠に居る handle で、印が今の持ち主に合うものは無い・summary のある handle は枠に居る・枠に重複が無い・写しの key があれば印がある。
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
    // 写しの key があれば印がある (取り消しは印と写しを一緒に消し、満杯では一緒に書き戻す)。
    for (const key of copyKeys()) {
      const handle = key.slice('shops:agent-delisted:summary:'.length);
      if (marks()?.get(handle) === undefined) out.push(`${handle}: 写しがあるのに印が無い`);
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
