// 運営が掲載を外す・戻す機能 (外部の監査 M-05) の TS 側: kvEval の戻り 3 の読み替えと、delist / relist の送り方・応答の読み方。
// Lua そのものは handleStoreDelist-lua.test.ts (本物の Lua) で見る。ここでは @/lib/kv を mock する。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kv = vi.hoisted(() => ({
  isKvConfigured: vi.fn(() => true),
  kvGet: vi.fn(),
  kvLrange: vi.fn(),
  kvEval: vi.fn(),
}));
vi.mock('@/lib/kv', () => kv);

import {
  delistAgentShops,
  relistAgentShops,
  reserveOrUpdateHandle,
} from '@/lib/handleStore';
import type { HandleTipConfig } from '@/lib/handle';
import type { StorefrontParts } from '@/lib/mobileOrder';

const OWNER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const CONFIG: HandleTipConfig = { to: OWNER, methods: [{ token: 'jpyc', chain: 'polygon' }] };
const STORE: StorefrontParts = {
  chain: 'polygon',
  mode: 'storefront',
  feePayer: 'merchant',
  menu: [{ id: 'a', name: 'ブレンド', price: '500' }],
  agentListing: true,
};
const ADMIN = '0xAdMiN00000000000000000000000000000000Aa';

beforeEach(() => {
  vi.clearAllMocks();
  kv.isKvConfigured.mockReturnValue(true);
});

describe('reserveOrUpdateHandle: kvEval の戻り 3 (運営が外した掲載)', () => {
  it('CAS_UPDATE が 3 → updated + listing: delisted (taken に落とさない)・record は保存した内容', async () => {
    kv.kvGet.mockResolvedValue({
      ok: true,
      value: JSON.stringify({ owner: OWNER, config: CONFIG, createdAt: 1, updatedAt: 1_000 }),
    });
    kv.kvEval.mockResolvedValue({ ok: true, value: 3 });
    const res = await reserveOrUpdateHandle({
      handle: 'alice',
      owner: OWNER,
      config: CONFIG,
      storefront: STORE,
      expectedUpdatedAt: 1_000,
      nowMs: 2_000,
    });
    expect(res).toMatchObject({ status: 'updated', listing: 'delisted' });
    expect(res.status === 'updated' && res.record).toMatchObject({ storefront: STORE, updatedAt: 2_000 });
  });

  it('CLAIM_HANDLE が 3 → created + listing: delisted (taken に落とさない)', async () => {
    kv.kvGet.mockResolvedValue({ ok: true, value: null });
    kv.kvEval.mockResolvedValue({ ok: true, value: 3 });
    const res = await reserveOrUpdateHandle({
      handle: 'alice',
      owner: OWNER,
      config: CONFIG,
      storefront: STORE,
      nowMs: 2_000,
    });
    expect(res).toMatchObject({ status: 'created', listing: 'delisted' });
    expect(res.status === 'created' && res.record).toMatchObject({ owner: OWNER, storefront: STORE });
  });

  it('対照: 1 は listing なし・2 は index_full のまま', async () => {
    kv.kvGet.mockResolvedValue({ ok: true, value: null });
    kv.kvEval.mockResolvedValueOnce({ ok: true, value: 1 }).mockResolvedValueOnce({ ok: true, value: 2 });
    const base = { handle: 'alice', owner: OWNER, config: CONFIG, storefront: STORE, nowMs: 1 };
    expect(await reserveOrUpdateHandle(base)).not.toHaveProperty('listing');
    expect(await reserveOrUpdateHandle(base)).toMatchObject({ listing: 'index_full' });
  });
});

describe('delistAgentShops', () => {
  const input = { handles: ['alice', 'bob'], by: ADMIN, reason: 'flood' as const, at: 1_700_000_000_000 };

  it('KV 未設定 → kv_unavailable (kvEval を呼ばない)', async () => {
    kv.isKvConfigured.mockReturnValue(false);
    expect(await delistAgentShops(input)).toEqual({ ok: false, reason: 'kv_unavailable' });
    expect(kv.kvEval).not.toHaveBeenCalled();
  });

  it('kvEval の失敗 → kv_error', async () => {
    kv.kvEval.mockResolvedValue({ ok: false, reason: 'timeout' });
    expect(await delistAgentShops(input)).toEqual({ ok: false, reason: 'kv_error' });
  });

  it('応答の長さが違う・知らない数・数でない値・配列でない → kv_error (成功に読まない)', async () => {
    for (const value of [[1], [1, 2, 1], [1, 9], [1, '1'], [1, null], [1, 1.5], 1, null, 'x', { 0: 1, 1: 1 }]) {
      kv.kvEval.mockResolvedValueOnce({ ok: true, value });
      expect(await delistAgentShops(input), JSON.stringify(value)).toEqual({ ok: false, reason: 'kv_error' });
    }
  });

  it('戻りの数 1/2/3/0 を handle ごとの結果に対応させる (順番は handles のまま)', async () => {
    kv.kvEval.mockResolvedValue({ ok: true, value: [1, 2, 3, 0] });
    expect(await delistAgentShops({ ...input, handles: ['a', 'b', 'c', 'd'] })).toEqual({
      ok: true,
      results: [
        { handle: 'a', result: 'delisted' },
        { handle: 'b', result: 'marked' },
        { handle: 'c', result: 'slot_freed' },
        { handle: 'd', result: 'not_found' },
      ],
    });
  });

  it('送り方: KEYS は空・ARGV は記録の JSON が先で handle が後 (by は小文字・note が無ければ欄ごと無い)', async () => {
    kv.kvEval.mockResolvedValue({ ok: true, value: [1, 1] });
    await delistAgentShops(input);
    const [script, keys, argv] = kv.kvEval.mock.calls[0];
    expect(typeof script).toBe('string');
    expect(keys).toEqual([]);
    expect(argv).toHaveLength(3);
    expect(JSON.parse(argv[0])).toEqual({ at: 1_700_000_000_000, by: ADMIN.toLowerCase(), reason: 'flood' });
    expect(JSON.parse(argv[0])).not.toHaveProperty('note');
    expect(argv.slice(1)).toEqual(['alice', 'bob']);

    await delistAgentShops({ ...input, reason: 'content', note: '転載の疑い' });
    expect(JSON.parse(kv.kvEval.mock.calls[1][2][0])).toEqual({
      at: 1_700_000_000_000,
      by: ADMIN.toLowerCase(),
      reason: 'content',
      note: '転載の疑い',
    });
  });

  it('空の note は欄ごと無い', async () => {
    kv.kvEval.mockResolvedValue({ ok: true, value: [1, 1] });
    await delistAgentShops({ ...input, note: '' });
    expect(JSON.parse(kv.kvEval.mock.calls[0][2][0])).not.toHaveProperty('note');
  });
});

describe('relistAgentShops', () => {
  const input = { handles: ['alice', 'bob'] };
  const record = (storefront?: unknown) =>
    JSON.stringify({ owner: OWNER, config: CONFIG, createdAt: 1, updatedAt: 1_000, ...(storefront === undefined ? {} : { storefront }) });
  const goodRecord = record(STORE);
  // handle ごとに record を返す (key は handle:<名前>)。
  function readsAre(byHandle: Record<string, string | null>) {
    kv.kvGet.mockImplementation(async (key: string) => ({ ok: true, value: byHandle[key.replace('handle:', '')] ?? null }));
  }
  const argvOf = (call = 0) => kv.kvEval.mock.calls[call][2] as string[];

  beforeEach(() => {
    readsAre({ alice: goodRecord, bob: goodRecord });
  });

  it('KV 未設定 → kv_unavailable (読まない・kvEval を呼ばない)・kvEval の失敗 → kv_error', async () => {
    kv.isKvConfigured.mockReturnValue(false);
    expect(await relistAgentShops(input)).toEqual({ ok: false, reason: 'kv_unavailable' });
    expect(kv.kvGet).not.toHaveBeenCalled();
    expect(kv.kvEval).not.toHaveBeenCalled();
    kv.isKvConfigured.mockReturnValue(true);
    kv.kvEval.mockResolvedValue({ ok: false, reason: 'http_error' });
    expect(await relistAgentShops(input)).toEqual({ ok: false, reason: 'kv_error' });
  });

  it('応答の長さが違う・知らない数 (3 は取り消しには無い)・数でない値 → kv_error', async () => {
    for (const value of [[1], [1, 4, 0], [1, 3], [1, '1'], [1, null], 4, null]) {
      kv.kvEval.mockResolvedValueOnce({ ok: true, value });
      expect(await relistAgentShops(input), JSON.stringify(value)).toEqual({ ok: false, reason: 'kv_error' });
    }
  });

  it('戻りの数 1/2/4/5/0 を handle ごとの結果に対応させる (5 = 読んだ後に record が変わった → changed)', async () => {
    kv.kvEval.mockResolvedValue({ ok: true, value: [1, 2, 4, 5, 0] });
    expect(await relistAgentShops({ handles: ['a', 'b', 'c', 'd', 'e'] })).toEqual({
      ok: true,
      results: [
        { handle: 'a', result: 'relisted' },
        { handle: 'b', result: 'index_full' },
        { handle: 'c', result: 'unmarked' },
        { handle: 'd', result: 'changed' },
        { handle: 'e', result: 'not_marked' },
      ],
    });
  });

  it('送り方: KEYS は空・ARGV は (handle・読んだ時点の updatedAt・整えた record) の 3 つ組の並び', async () => {
    kv.kvEval.mockResolvedValue({ ok: true, value: [1, 1] });
    await relistAgentShops(input);
    const [script, keys] = kv.kvEval.mock.calls[0];
    expect(typeof script).toBe('string');
    expect(keys).toEqual([]);
    const argv = argvOf();
    expect(argv).toHaveLength(6);
    expect([argv[0], argv[1], argv[3], argv[4]]).toEqual(['alice', '1000', 'bob', '1000']);
    expect(JSON.parse(argv[2])).toEqual({ owner: OWNER, updatedAt: 1_000, storefront: STORE });
    expect(argv[5]).toBe(argv[2]);
    expect(kv.kvGet.mock.calls.map(([k]) => k)).toEqual(['handle:alice', 'handle:bob']);
  });

  it('ver (読んだ時点の updatedAt): 安全な整数だけ文字列・数でない・安全な整数でない・壊れた JSON・record が無い → 空文字', async () => {
    const withUpdatedAt = (updatedAt: unknown) => JSON.stringify({ owner: OWNER, config: CONFIG, updatedAt, storefront: STORE });
    readsAre({
      num: withUpdatedAt(1_234),
      zero: withUpdatedAt(0),
      str: withUpdatedAt('1000'),
      float: withUpdatedAt(1.5),
      big: withUpdatedAt(2 ** 53),
      missing: JSON.stringify({ owner: OWNER, config: CONFIG, storefront: STORE }),
      broken: '{not json',
      nullJson: 'null',
      norecord: null,
    });
    kv.kvEval.mockResolvedValue({ ok: true, value: Array(9).fill(4) });
    const handles = ['num', 'zero', 'str', 'float', 'big', 'missing', 'broken', 'nullJson', 'norecord'];
    await relistAgentShops({ handles });
    const argv = argvOf();
    expect(handles.map((_, i) => argv[i * 3 + 1])).toEqual(['1234', '0', '', '', '', '', '', '', '']);
  });

  it('payload (整えた record): 掲載を選んだ正しい record だけ・それ以外は空文字 (印だけ外す)', async () => {
    readsAre({
      good: goodRecord,
      nostore: record(),
      nolisting: record({ ...STORE, agentListing: undefined }),
      listingfalse: record({ ...STORE, agentListing: false }),
      norecord: null,
      broken: '{not json',
      oldshape: record({ ...STORE, menu: [{ id: 1, name: 'ブレンド', price: '500' }] }),
    });
    kv.kvEval.mockResolvedValue({ ok: true, value: [1, 4, 4, 4, 4, 4, 4] });
    const handles = ['good', 'nostore', 'nolisting', 'listingfalse', 'norecord', 'broken', 'oldshape'];
    await relistAgentShops({ handles });
    const argv = argvOf();
    expect(handles.map((_, i) => argv[i * 3])).toEqual(handles);
    expect(JSON.parse(argv[2])).toMatchObject({ owner: OWNER, storefront: STORE });
    expect(handles.slice(1).map((_, i) => argv[(i + 1) * 3 + 2])).toEqual(['', '', '', '', '', '']);
  });

  it('payload の storefront は検査で整える (空の chains は落ちる)・config.name があれば入り、無ければ config ごと無い', async () => {
    const stale = record({ ...STORE, chains: [] });
    const named = JSON.stringify({ owner: OWNER, config: { ...CONFIG, name: '設定の店名' }, createdAt: 1, updatedAt: 7, storefront: STORE });
    readsAre({ stale, named });
    kv.kvEval.mockResolvedValue({ ok: true, value: [1, 1] });
    await relistAgentShops({ handles: ['stale', 'named'] });
    const argv = argvOf();
    const first = JSON.parse(argv[2]);
    expect(first.storefront).not.toHaveProperty('chains');
    expect(first).not.toHaveProperty('config');
    expect(JSON.parse(argv[5])).toEqual({ owner: OWNER, updatedAt: 7, config: { name: '設定の店名' }, storefront: STORE });
  });

  it('payload に record の余計な欄 (profile・config.to・createdAt など) を入れない', async () => {
    const rich = JSON.stringify({
      owner: OWNER,
      config: { ...CONFIG, to: '0x000000000000000000000000000000000000dEaD', name: '店', profile: 'secret' },
      profile: { bio: 'x' },
      createdAt: 1,
      updatedAt: 9,
      storefront: STORE,
    });
    readsAre({ rich });
    kv.kvEval.mockResolvedValue({ ok: true, value: [1] });
    await relistAgentShops({ handles: ['rich'] });
    const payload = JSON.parse(argvOf()[2]);
    expect(Object.keys(payload).sort()).toEqual(['config', 'owner', 'storefront', 'updatedAt']);
    expect(Object.keys(payload.config)).toEqual(['name']);
    expect(argvOf()[2]).not.toContain('secret');
    expect(argvOf()[2]).not.toContain('dEaD');
  });

  it('どれか 1 件の kvGet が失敗 → kvEval を呼ばずに kv_error (戻したか分からない状態を作らない)', async () => {
    kv.kvGet.mockImplementation(async (key: string) =>
      key === 'handle:bob' ? { ok: false, reason: 'timeout' } : { ok: true, value: goodRecord },
    );
    expect(await relistAgentShops(input)).toEqual({ ok: false, reason: 'kv_error' });
    expect(kv.kvEval).not.toHaveBeenCalled();
  });
});
