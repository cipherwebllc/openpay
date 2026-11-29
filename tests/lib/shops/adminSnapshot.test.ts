// 運営の画面の一覧 (外部の監査 M-05): 枠 (shops:agent-index) と運営が外した印を summary と hash だけで作る。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kv = vi.hoisted(() => ({
  kvEval: vi.fn(),
  kvMget: vi.fn(),
  kvLrange: vi.fn(),
  kvHgetall: vi.fn(),
  kvGet: vi.fn(),
}));
vi.mock('@/lib/kv', () => kv);

import { AGENT_SHOP_INDEX_MAX } from '@/lib/handleStore';
import { readAdminShopsSnapshot } from '@/lib/shops/adminSnapshot';

const summaryJson = (handle: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    handle,
    name: `${handle}の店`,
    mode: 'storefront',
    dineIn: true,
    chain: 'polygon',
    chains: ['polygon'],
    menu: { itemCount: 2, minPrice: '9.5', maxPrice: '500', itemIds: ['a', 'b'] },
    updatedAt: 1_700_000_000_000,
    ...over,
  });

const OWNER_A = '0x00000000000000000000000000000000000000aa';
const OWNER_B = '0x00000000000000000000000000000000000000bb';
const ADMIN = '0x00000000000000000000000000000000000000ad';

type Setup = {
  index?: string[];
  summaries?: Record<string, string | null>;
  marks?: [string, string][];
  metas?: [string, string][];
};
// 枠・印・記録は 1 本の EVAL の戻り (HGETALL の平たい配列) で来る。
function setup({ index = [], summaries = {}, marks = [], metas = [] }: Setup = {}) {
  kv.kvEval.mockResolvedValue({ ok: true, value: [index, marks.flat(), metas.flat()] });
  kv.kvMget.mockImplementation(async (keys: string[]) => ({
    ok: true,
    value: keys.map((k) => summaries[k.replace('shops:summary:', '')] ?? null),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('readAdminShopsSnapshot: 掲載中の一覧', () => {
  it('count は重複を含む生の長さ・listed は順を保って重複を 1 行・summary から名前と価格を作る', async () => {
    setup({
      index: ['alice', 'bob', 'alice', 'carol'],
      summaries: { alice: summaryJson('alice'), bob: summaryJson('bob', { name: 'ボブ' }), carol: summaryJson('carol') },
    });
    const snap = await readAdminShopsSnapshot();
    expect(snap).not.toBeNull();
    expect(snap!.max).toBe(AGENT_SHOP_INDEX_MAX);
    expect(snap!.count).toBe(4);
    expect(snap!.listed.map((s) => s.handle)).toEqual(['alice', 'bob', 'carol']);
    expect(snap!.listed[1]).toEqual({
      handle: 'bob',
      name: 'ボブ',
      itemCount: 2,
      minPrice: '9.5',
      maxPrice: '500',
      updatedAt: 1_700_000_000_000,
    });
    // MGET は重複を除いた handle の summary だけ (record の key は一度も読まない)。
    expect(kv.kvMget).toHaveBeenCalledWith(['shops:summary:alice', 'shops:summary:bob', 'shops:summary:carol']);
  });

  it('summary が無い・handle が違う・壊れている → name: null (枠は使っているので行は残す)', async () => {
    setup({
      index: ['nosummary', 'wronghandle', 'broken', 'badshape'],
      summaries: {
        wronghandle: summaryJson('someoneelse'),
        broken: 'not-json',
        badshape: summaryJson('badshape', { menu: { itemCount: 0 } }),
      },
    });
    const snap = await readAdminShopsSnapshot();
    expect(snap!.listed).toEqual([
      { handle: 'nosummary', name: null },
      { handle: 'wronghandle', name: null },
      { handle: 'broken', name: null },
      { handle: 'badshape', name: null },
    ]);
    expect(snap!.count).toBe(4);
  });

  it('枠が空 → MGET は空の配列で呼ぶ (kvMget が 0 件を返す)・一覧は空', async () => {
    setup({ index: [] });
    const snap = await readAdminShopsSnapshot();
    expect(kv.kvMget).toHaveBeenCalledWith([]);
    expect(snap).toEqual({ max: AGENT_SHOP_INDEX_MAX, count: 0, listed: [], delisted: [] });
  });
});

describe('readAdminShopsSnapshot: 運営が外した掲載', () => {
  const meta = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ at: 1_700_000_000_000, by: ADMIN, reason: 'flood', ...over });

  it('印と記録を handle で突き合わせる (note は付いたときだけ)', async () => {
    setup({
      marks: [['alice', OWNER_A]],
      metas: [['alice', meta({ reason: 'content', note: '転載の疑い' })]],
    });
    const snap = await readAdminShopsSnapshot();
    expect(snap!.delisted).toEqual([
      {
        handle: 'alice',
        owner: OWNER_A,
        at: 1_700_000_000_000,
        by: ADMIN,
        reason: 'content',
        note: '転載の疑い',
        currentlyListed: false,
      },
    ]);
  });

  it('meta が無い・壊れた JSON・知らない reason・型の違う欄 → 各欄 null (一覧は成功)', async () => {
    setup({
      marks: [['nometa', OWNER_A], ['broken', OWNER_A], ['badreason', OWNER_A], ['badtypes', OWNER_A], ['array', OWNER_A], ['nan', OWNER_A]],
      metas: [
        ['broken', 'not-json'],
        ['badreason', meta({ reason: 'spam' })],
        ['badtypes', JSON.stringify({ at: '1', by: 5, reason: 7, note: 9 })],
        ['array', '[1,2]'],
        ['nan', '{"at":1e999,"by":"x","reason":"other"}'],
      ],
    });
    const snap = await readAdminShopsSnapshot();
    const byHandle = Object.fromEntries(snap!.delisted.map((d) => [d.handle, d]));
    const empty = { at: null, by: null, reason: null, note: null };
    expect(byHandle.nometa).toMatchObject({ owner: OWNER_A, ...empty });
    expect(byHandle.broken).toMatchObject(empty);
    expect(byHandle.badreason).toMatchObject({ at: 1_700_000_000_000, by: ADMIN, reason: null, note: null });
    expect(byHandle.badtypes).toMatchObject(empty);
    expect(byHandle.array).toMatchObject(empty);
    // JSON の 1e999 は Infinity になる (有限でない数は null)。
    expect(byHandle.nan).toMatchObject({ at: null, by: 'x', reason: 'other' });
  });

  it('currentlyListed: 今の枠に居る handle の印 (= 手放した後に別の持ち主が取った古い印) は true', async () => {
    setup({
      index: ['alice'],
      summaries: { alice: summaryJson('alice') },
      marks: [['alice', OWNER_A], ['bob', OWNER_B]],
      metas: [['alice', meta()], ['bob', meta()]],
    });
    const snap = await readAdminShopsSnapshot();
    expect(Object.fromEntries(snap!.delisted.map((d) => [d.handle, d.currentlyListed]))).toEqual({ alice: true, bob: false });
  });

  it('外した日時の新しい順・日時の分からないものは最後 (同じ日時と null は handle 順)', async () => {
    setup({
      marks: [['old', OWNER_A], ['none2', OWNER_A], ['new', OWNER_A], ['none1', OWNER_A], ['same', OWNER_A], ['mid', OWNER_A]],
      metas: [
        ['old', meta({ at: 100 })],
        ['new', meta({ at: 300 })],
        ['mid', meta({ at: 200 })],
        ['same', meta({ at: 200 })],
        ['none1', 'not-json'],
      ],
    });
    const snap = await readAdminShopsSnapshot();
    expect(snap!.delisted.map((d) => d.handle)).toEqual(['new', 'mid', 'same', 'old', 'none1', 'none2']);
  });
});

describe('readAdminShopsSnapshot: KV の失敗・応答の形の違いは null (空の一覧に見せない)', () => {
  it('枠・印・記録は 1 本の EVAL で同じ時点に読む (KEYS は 3 つ・ARGV は空・1 回だけ)', async () => {
    setup({ index: ['alice'], summaries: { alice: summaryJson('alice') } });
    await readAdminShopsSnapshot();
    expect(kv.kvEval).toHaveBeenCalledTimes(1);
    const [script, keys, argv] = kv.kvEval.mock.calls[0];
    expect(typeof script).toBe('string');
    expect(keys).toEqual(['shops:agent-index', 'shops:agent-delisted', 'shops:agent-delisted:meta']);
    expect(argv).toEqual([]);
  });

  it('EVAL の失敗 → null (summary の MGET を呼ばない)', async () => {
    kv.kvEval.mockResolvedValue({ ok: false, reason: 'timeout' });
    expect(await readAdminShopsSnapshot()).toBeNull();
    expect(kv.kvMget).not.toHaveBeenCalled();
  });

  it('応答の形の違い (長さ 2・配列でない・文字列でない要素・印が奇数長・記録が奇数長) → null', async () => {
    const cases: unknown[] = [
      [[], []],
      [[], [], [], []],
      'x',
      null,
      { 0: [], 1: [], 2: [] },
      [['alice', 1], [], []],
      [[], ['alice', null], []],
      [[], [], ['alice', 5]],
      [[], 'alice', []],
      [[], ['alice'], []],
      [[], [], ['alice', '{}', 'bob']],
    ];
    for (const value of cases) {
      kv.kvEval.mockResolvedValueOnce({ ok: true, value });
      expect(await readAdminShopsSnapshot(), JSON.stringify(value)).toBeNull();
    }
    expect(kv.kvMget).not.toHaveBeenCalled();
  });

  it('summary の MGET の失敗 → null', async () => {
    setup({ index: ['alice'] });
    kv.kvMget.mockResolvedValue({ ok: false, reason: 'network_error' });
    expect(await readAdminShopsSnapshot()).toBeNull();
  });
});

describe('readAdminShopsSnapshot: record を読まない', () => {
  it('kvGet・kvLrange・kvHgetall を呼ばず、MGET の key は summary だけ (handle: の record は 256 KiB・500 件で 128 MB になる)', async () => {
    setup({
      index: ['alice', 'bob'],
      summaries: { alice: summaryJson('alice'), bob: summaryJson('bob') },
      marks: [['carol', OWNER_A]],
      metas: [['carol', JSON.stringify({ at: 1, by: ADMIN, reason: 'other' })]],
    });
    await readAdminShopsSnapshot();
    expect(kv.kvGet).not.toHaveBeenCalled();
    expect(kv.kvLrange).not.toHaveBeenCalled();
    expect(kv.kvHgetall).not.toHaveBeenCalled();
    for (const [keys] of kv.kvMget.mock.calls) {
      for (const key of keys as string[]) expect(key.startsWith('shops:summary:')).toBe(true);
    }
  });
});
