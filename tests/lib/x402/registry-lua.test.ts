// @vitest-environment node
// registry の CAS スクリプトを **本物の Lua** で実行する (wasmoon 経由・tests/_helpers/redisLua.ts)。
//
// tests/lib/x402/registry.test.ts の kv モックは failEval / failLrange / failGet の障害注入と
// 仮想時計を抱えた大きな in-memory 実装で、registry の全テスト (parse/列挙/カウント/storage 枝) が
// 依存している。そこへ Lua ランナーを差し込むと障害注入の枝まで巻き込むため、Lua を実際に走らせる
// ケースだけを本ファイルに分離した (旧ファイルはそのまま)。
//
// ここで検出できるようになるもの: CAS_CREATE / CAS_UPDATE / CAS_DEACTIVATE_WITH_LEDGER の
// 構文誤り・KEYS/ARGV の添字ズレ (公開関数経由で呼ぶので呼び出し側とのズレも出る)・
// redis.call の綴り。
// ⚠️ node 環境が必須 (wasmoon の WASM 初期化が jsdom では失敗する)。
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';

import {
  closeRedisLuaEngine,
  createFakeRedisStore,
  runRedisLua,
  type FakeRedisStore,
} from '../../_helpers/redisLua';

const holder = vi.hoisted(() => ({
  store: null as FakeRedisStore | null,
  // kvEval の応答の差し替え (kvEval の契約は Redis の値の形まで・script ごとの意味は呼出側が確かめる)。
  // run() を呼べば本物の Lua を実行した結果、呼ばなければ Lua を走らせずに返した値がそのまま ok:true で届く。
  reply: null as ((script: string, run: () => Promise<unknown>) => Promise<unknown>) | null,
}));

vi.mock('@/lib/kv', () => ({
  kvGet: async (key: string) => ({
    ok: true as const,
    value: holder.store!.strings.get(key) ?? null,
  }),
  kvSet: async (key: string, value: string) => {
    holder.store!.strings.set(key, value);
    return { ok: true as const, value: 'OK' as const };
  },
  kvLpush: async (key: string, value: string) => {
    const list = holder.store!.lists.get(key) ?? [];
    list.unshift(value);
    holder.store!.lists.set(key, list);
    return { ok: true as const, value: list.length };
  },
  kvLrange: async (key: string, start: number, stop: number) => {
    const list = holder.store!.lists.get(key) ?? [];
    const end = stop < 0 ? list.length : stop + 1;
    return { ok: true as const, value: list.slice(start, end) };
  },
  // 受け取った script 文字列をそのまま Lua VM で実行する。
  kvEval: async (script: string, keys: string[], args: string[]) => {
    const run = () => runRedisLua(script, keys, args, holder.store!);
    return { ok: true as const, value: holder.reply ? await holder.reply(script, run) : await run() };
  },
}));

import {
  createResource,
  deactivateResource,
  listActiveResources,
  listResourcesForMerchant,
  merchantResourcesKey,
  resourceKey,
  updateResource,
  CAS_CREATE,
  CAS_DEACTIVATE_WITH_LEDGER,
  CAS_OWNER_GUARD,
  CAS_UPDATE,
  MAX_RESOURCES_PER_MERCHANT,
  RESOURCES_INDEX,
  RESOURCES_PENDING,
  type X402Resource,
  type X402ResourceInput,
} from '@/lib/x402/registry';
import {
  hiddenUrlLedgerKey,
  legacyHiddenUrlLedgerKey,
  HIDDEN_URL_LEDGER_TTL_SEC,
} from '@/lib/x402/hiddenUrlLedger';
import { resourceUrlClaimKey } from '@/lib/x402/resourceUrlClaim.mjs';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const STRANGER = getAddress('0x9999999999999999999999999999999999999999');

let store: FakeRedisStore;

function input(over: Partial<X402ResourceInput> = {}): X402ResourceInput {
  return {
    merchant: OWNER,
    url: 'https://a.jp/x',
    description: 'd',
    priceJpyc: '100',
    category: 'api',
    payTo: OWNER,
    ...over,
  };
}

function seedResource(id: string, over: Partial<X402Resource> = {}) {
  store.strings.set(
    resourceKey(id),
    JSON.stringify({
      id,
      merchant: OWNER,
      url: `https://a.jp/${id}`,
      description: 'd',
      priceJpyc: '1',
      category: 'api',
      payTo: OWNER,
      network: 'eip155:80002',
      active: true,
      createdAt: 1,
      ...over,
    }),
  );
  const index = store.lists.get(RESOURCES_INDEX) ?? [];
  index.unshift(id);
  store.lists.set(RESOURCES_INDEX, index);
}

function stored(id: string): Record<string, unknown> {
  return JSON.parse(store.strings.get(resourceKey(id))!) as Record<string, unknown>;
}

beforeEach(() => {
  store = createFakeRedisStore(1_700_000_000_000);
  holder.store = store;
  holder.reply = null;
});

afterAll(async () => {
  await closeRedisLuaEngine();
});

describe('CAS スクリプトの合成', () => {
  it('CAS_UPDATE / CAS_DEACTIVATE_WITH_LEDGER は owner ガード断片を前置している', () => {
    expect(CAS_UPDATE.startsWith(CAS_OWNER_GUARD)).toBe(true);
    expect(CAS_DEACTIVATE_WITH_LEDGER.startsWith(CAS_OWNER_GUARD)).toBe(true);
  });
});

describe('CAS_CREATE (本物の Lua)', () => {
  it('作成すると resource を SET し、discovery / merchant 両 index に LPUSH する', async () => {
    const created = await createResource(input(), 'r1', 1_000);
    expect(created).toMatchObject({ ok: true });
    expect(stored('r1')).toMatchObject({ id: 'r1', active: true });
    expect(stored('r1')).not.toHaveProperty('hidden');
    expect(store.lists.get(RESOURCES_INDEX)).toEqual(['r1']);
    expect(store.lists.get(merchantResourcesKey(OWNER))).toEqual(['r1']);
  });

  it('merchant index が cap に達していたら作成しない (LLEN 判定)', async () => {
    store.lists.set(
      merchantResourcesKey(OWNER),
      Array.from({ length: MAX_RESOURCES_PER_MERCHANT }, (_, i) => `old${i}`),
    );
    expect(await createResource(input(), 'r1', 1_000)).toEqual({
      ok: false,
      reason: 'too_many',
    });
    expect(store.strings.has(resourceKey('r1'))).toBe(false);
    expect(store.lists.get(RESOURCES_INDEX)).toBeUndefined();
  });

  it('atomically admits only one create at cap-1 and deletion does not reset the budget', async () => {
    store.lists.set(merchantResourcesKey(OWNER),
      Array.from({ length: MAX_RESOURCES_PER_MERCHANT - 1 }, (_, i) => `old${i}`));
    const results = await Promise.all([
      createResource(input({ url: 'https://a.jp/last-a' }), 'last-a', 1),
      createResource(input({ url: 'https://a.jp/last-b' }), 'last-b', 1),
    ]);
    const winner = results.find((r) => r.ok)!;
    expect(winner.ok).toBe(true);
    if (!winner.ok) throw new Error('expected one admitted listing');
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'too_many' }]);
    expect(store.lists.get(merchantResourcesKey(OWNER))).toHaveLength(MAX_RESOURCES_PER_MERCHANT);
    expect(store.lists.get(RESOURCES_INDEX)).toEqual([winner.resource.id]);
    const deniedId = winner.resource.id === 'last-a' ? 'last-b' : 'last-a';
    expect(store.strings.has(resourceKey(deniedId))).toBe(false);
    expect(store.strings.has(resourceUrlClaimKey(`https://a.jp/${deniedId}`))).toBe(false);

    expect(await deactivateResource(winner.resource.id, OWNER)).toEqual({ ok: true });
    expect(await createResource(input(), 'after-delete', 2)).toEqual({ ok: false, reason: 'too_many' });
    expect(await createResource(input({ merchant: STRANGER, payTo: STRANGER }), 'other-owner', 2))
      .toMatchObject({ ok: true });
  });

  // N-5: 台帳 (KEYS[4]) に生きた印がある URL は hidden 済 JSON (ARGV[4]) で作成する。
  it('hidden URL 台帳に載っている URL は hidden を継承して作成する', async () => {
    const url = 'https://a.jp/x';
    store.strings.set(hiddenUrlLedgerKey(url), '1');
    store.setTtl(hiddenUrlLedgerKey(url), HIDDEN_URL_LEDGER_TTL_SEC);

    const created = await createResource(input({ url }), 'r1', 1_000);
    expect(created).toMatchObject({ ok: true, resource: { hidden: true } });
    expect(stored('r1')).toMatchObject({ hidden: true });
  });

  it('台帳が TTL 切れなら hidden を継承しない (EXISTS が 0)', async () => {
    const url = 'https://a.jp/x';
    store.strings.set(hiddenUrlLedgerKey(url), '1');
    store.setTtl(hiddenUrlLedgerKey(url), 10);
    store.advance(11_000);

    const created = await createResource(input({ url }), 'r1', 1_000);
    expect(created).toMatchObject({ ok: true });
    expect(stored('r1')).not.toHaveProperty('hidden');
  });
});

describe('CAS_UPDATE (本物の Lua)', () => {
  it('owner 一致で編集可能フィールドだけ書き換え、不変フィールドは Lua が保持する', async () => {
    seedResource('r1', { createdAt: 42 });
    const result = await updateResource(
      'r1',
      OWNER,
      input({
        url: 'https://a.jp/r1',
        description: 'new',
        priceJpyc: '200',
        category: 'data',
        payTo: STRANGER,
        docsUrl: 'https://docs.example.jp',
        license: 'CC0',
      }),
      9_999,
    );
    expect(result).toMatchObject({ ok: true });
    expect(stored('r1')).toMatchObject({
      id: 'r1',
      merchant: OWNER,
      network: 'eip155:80002',
      createdAt: 42,
      active: true,
      description: 'new',
      priceJpyc: '200',
      category: 'data',
      payTo: STRANGER,
      docsUrl: 'https://docs.example.jp',
      license: 'CC0',
      updatedAt: 9_999,
    });
  });

  it('owner 不一致は forbidden (string.lower 比較・大小文字は無視)', async () => {
    seedResource('r1', { merchant: OWNER.toLowerCase() });
    expect(await updateResource('r1', STRANGER, input(), 1)).toEqual({
      ok: false,
      reason: 'forbidden',
    });
    // 同一 owner の小文字表記は通る。
    expect(await updateResource('r1', OWNER, input({ url: 'https://a.jp/r1' }), 1)).toMatchObject({
      ok: true,
    });
  });

  it('未存在は not_found・削除済 (active:false) も not_found・壊れた JSON は storage', async () => {
    expect(await updateResource('missing', OWNER, input(), 1)).toEqual({
      ok: false,
      reason: 'not_found',
    });
    seedResource('r1', { active: false });
    expect(await updateResource('r1', OWNER, input(), 1)).toEqual({
      ok: false,
      reason: 'not_found',
    });
    store.strings.set(resourceKey('r2'), '{broken');
    expect(await updateResource('r2', OWNER, input(), 1)).toEqual({
      ok: false,
      reason: 'storage',
    });
  });

  // B6: URL 変更でリセットするのは verification (連続失敗カウンタ) だけ。hidden は残す。
  it('URL 変更で verification は消えるが hidden は引き継ぐ', async () => {
    seedResource('r1', {
      url: 'https://a.jp/old',
      hidden: true,
      verification: {
        lastCheckedAt: 'old',
        failures: 2,
        lastRunId: 'run1',
        probedUrl: 'https://a.jp/old',
      },
    } as Partial<X402Resource>);

    await updateResource('r1', OWNER, input({ url: 'https://a.jp/new' }), 5);
    expect(stored('r1')).not.toHaveProperty('verification');
    expect(stored('r1')).toMatchObject({ hidden: true, url: 'https://a.jp/new' });
  });

  // kvEval は Redis の値の形までしか確かめない。"1" も JSON として parse できるので、更新した resource の object (対象 id・
  // 今回の url) でない応答を更新成功と読まない (未更新なのに { ok: true, resource: 1 } を返す偽成功を断つ)。
  it.each([['"1"', '1'], ['別 id の resource', JSON.stringify({ id: 'other', merchant: OWNER, url: 'https://a.jp/r1' })]])(
    '想定外の応答 (%s) は更新成功にせず storage・掲載は変わらない', async (_name, reply) => {
      seedResource('r1');
      const before = store.strings.get(resourceKey('r1'));
      holder.reply = async (script, run) => script === CAS_UPDATE ? reply : run();
      expect(await updateResource('r1', OWNER, input({ url: 'https://a.jp/r1', description: 'changed' }), 7))
        .toEqual({ ok: false, reason: 'storage' });
      expect(store.strings.get(resourceKey('r1'))).toBe(before);
    },
  );

  it('URL 据え置きなら verification を残す', async () => {
    seedResource('r1', {
      url: 'https://a.jp/same',
      verification: {
        lastCheckedAt: 'old',
        failures: 2,
        lastRunId: 'run1',
        probedUrl: 'https://a.jp/same',
      },
    } as Partial<X402Resource>);

    await updateResource('r1', OWNER, input({ url: 'https://a.jp/same' }), 5);
    expect(stored('r1')).toMatchObject({ verification: { failures: 2 } });
  });

  it('docsUrl / license / usdc は空文字で消え、値ありで置き換わる', async () => {
    seedResource('r1', {
      docsUrl: 'https://old.example.jp',
      license: 'MIT',
      usdc: { payTo: STRANGER, priceUsd: '0.001' },
    } as Partial<X402Resource>);

    await updateResource('r1', OWNER, input({ url: 'https://a.jp/r1' }), 5);
    const cleared = stored('r1');
    expect(cleared).not.toHaveProperty('docsUrl');
    expect(cleared).not.toHaveProperty('license');
    expect(cleared).not.toHaveProperty('usdc');

    await updateResource(
      'r1',
      OWNER,
      input({
        url: 'https://a.jp/r1',
        usdc: { payTo: STRANGER, priceUsd: '0.005', serviceName: 'demo' },
      }),
      6,
    );
    // usdc は cjson.decode(ARGV[10]) で table として入る (文字列のままにならない)。
    expect(stored('r1')).toMatchObject({
      usdc: { payTo: STRANGER, priceUsd: '0.005', serviceName: 'demo' },
    });
  });
});

describe('CAS_DEACTIVATE_WITH_LEDGER (本物の Lua)', () => {
  it('soft-delete して discovery index から LREM する (merchant index は残す)', async () => {
    seedResource('r1');
    store.lists.set(merchantResourcesKey(OWNER), ['r1']);

    expect(await deactivateResource('r1', OWNER)).toEqual({ ok: true });
    expect(stored('r1')).toMatchObject({ active: false });
    expect(store.lists.get(RESOURCES_INDEX)).toBeUndefined();
    expect(store.lists.get(merchantResourcesKey(OWNER))).toEqual(['r1']);
  });

  it('既に無効なら冪等に ok (2) で、index からの LREM だけ実行する', async () => {
    seedResource('r1', { active: false });
    expect(await deactivateResource('r1', OWNER)).toEqual({ ok: true });
    expect(store.lists.get(RESOURCES_INDEX)).toBeUndefined();
  });

  it('owner 不一致は forbidden・未存在は not_found', async () => {
    seedResource('r1');
    expect(await deactivateResource('r1', STRANGER)).toEqual({
      ok: false,
      reason: 'forbidden',
    });
    expect(stored('r1')).toMatchObject({ active: true });
    expect(await deactivateResource('missing', OWNER)).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  // N-5: hidden 済の削除だけ URL 台帳に TTL つきで印を残す (再登録で洗い流させない)。
  it('hidden 済の削除は URL 台帳に TTL つきで印を残す', async () => {
    seedResource('r1', { url: 'https://a.jp/hidden', hidden: true, confirmedUrl: 'https://a.jp/hidden' } as Partial<X402Resource>);
    const ledgerKey = hiddenUrlLedgerKey('https://a.jp/hidden');

    expect(await deactivateResource('r1', OWNER)).toEqual({ ok: true });
    expect(store.strings.get(ledgerKey)).toBe('1');
    expect(store.getTtl(ledgerKey)).toBe(HIDDEN_URL_LEDGER_TTL_SEC);
  });

  it.each([OWNER, STRANGER])('delete then re-register with ?v=2 inherits hidden for %s', async (merchant) => {
    const url = 'https://a.jp/hidden?v=1';
    expect(await createResource(input({ url }), 'old', 1)).toMatchObject({ ok: true });
    store.strings.set(resourceKey('old'), JSON.stringify({ ...stored('old'), hidden: true }));
    expect(await deactivateResource('old', OWNER)).toEqual({ ok: true });
    expect(store.strings.has(resourceUrlClaimKey(url))).toBe(false);

    const variant = 'https://A.JP:443/hidden?v=2#fragment';
    expect(await createResource(input({ url: variant, merchant, payTo: merchant }), 'new', 2))
      .toMatchObject({ ok: true, resource: { hidden: true } });
    expect(stored('new')).toMatchObject({ hidden: true, url: variant });
    expect(store.strings.get(resourceUrlClaimKey(variant))).toBe('new');
    expect((await listActiveResources())!.map((r) => r.id)).not.toContain('new');
    expect((await listResourcesForMerchant(merchant))!.map((r) => r.id)).toContain('new');
    expect(store.getTtl(hiddenUrlLedgerKey(variant))).toBe(HIDDEN_URL_LEDGER_TTL_SEC);
  });

  it('hidden でない削除は台帳に印を残さない', async () => {
    seedResource('r1', { url: 'https://a.jp/plain' });
    expect(await deactivateResource('r1', OWNER)).toEqual({ ok: true });
    expect(store.keys().filter((k) => k.startsWith('x402:hidden-url:'))).toEqual([]);
  });

  // kvEval は Redis の値の形までしか確かめない。1 / 2 以外 (ここでは Lua を走らせない nil) を削除成功と読まない。
  it('想定外の応答 (nil) は削除成功にせず storage・掲載は有効のまま残る', async () => {
    seedResource('r1');
    holder.reply = async (script, run) => script === CAS_DEACTIVATE_WITH_LEDGER ? null : run();
    expect(await deactivateResource('r1', OWNER)).toEqual({ ok: false, reason: 'storage' });
    expect(stored('r1')).toMatchObject({ active: true });
    expect(store.lists.get(RESOURCES_INDEX)).toEqual(['r1']);
  });
});

describe('script を直接実行したときの戻り値 (Lua → RESP)', () => {
  it('CAS_CREATE は 1 / 3 / -2 を integer で返す', async () => {
    const keys = [
      resourceKey('r9'),
      RESOURCES_INDEX,
      merchantResourcesKey(OWNER),
      hiddenUrlLedgerKey('https://a.jp/x'),
      resourceUrlClaimKey('https://a.jp/x'),
      legacyHiddenUrlLedgerKey('https://a.jp/x'),
      RESOURCES_PENDING,
    ];
    const argv = ['{"id":"r9"}', 'r9', '2', '{"id":"r9","hidden":true}', ''];
    expect(await runRedisLua(CAS_CREATE, keys, argv, store)).toBe(1);
    // 公開中で作った掲載は index へ (監査 R2-H-01 の b)。
    expect(store.lists.get(RESOURCES_INDEX)).toEqual(['r9']);
    expect(store.lists.get(RESOURCES_PENDING)).toBeUndefined();
    store.strings.set(keys[3], '1');
    expect(await runRedisLua(CAS_CREATE, keys, argv, store)).toBe(3);
    // 台帳を継承した hidden の掲載は公開待ちの LIST へ (index は増えない)。
    expect(store.lists.get(RESOURCES_INDEX)).toEqual(['r9']);
    expect(store.lists.get(RESOURCES_PENDING)).toEqual(['r9']);
    // merchant index が cap (2) に達した 3 回目は -2。
    expect(await runRedisLua(CAS_CREATE, keys, argv, store)).toBe(-2);
  });

  it('CAS_CREATE は ARGV[5]=1 (公開待ち) の掲載を公開待ちの LIST の先頭へ入れる (戻り値は 1 のまま)', async () => {
    const keys = [
      resourceKey('p9'),
      RESOURCES_INDEX,
      merchantResourcesKey(OWNER),
      hiddenUrlLedgerKey('https://a.jp/p'),
      resourceUrlClaimKey('https://a.jp/p'),
      legacyHiddenUrlLedgerKey('https://a.jp/p'),
      RESOURCES_PENDING,
    ];
    store.lists.set(RESOURCES_PENDING, ['old']);
    const argv = ['{"id":"p9","hidden":true}', 'p9', '5', '{"id":"p9","hidden":true}', '1'];
    expect(await runRedisLua(CAS_CREATE, keys, argv, store)).toBe(1);
    expect(store.lists.get(RESOURCES_PENDING)).toEqual(['p9', 'old']);
    expect(store.lists.get(RESOURCES_INDEX)).toBeUndefined();
  });
});


it('real Lua persists, replaces and deletes optional title / trigger', async () => {
  const metadata = { title: 'Tokyo Weather API', trigger: 'When an agent needs Tokyo weather.' };
  expect((await createResource(input(metadata), 'meta', 1)).ok).toBe(true);
  expect(JSON.parse(store.strings.get(resourceKey('meta'))!)).toMatchObject(metadata);
  const updated = { title: 'Updated weather', trigger: 'When planning a Tokyo trip.' };
  expect(await updateResource('meta', OWNER, input(updated), 2)).toMatchObject({ ok: true, resource: updated });
  expect(JSON.parse(store.strings.get(resourceKey('meta'))!)).toMatchObject(updated);
  expect((await updateResource('meta', OWNER, input(), 3)).ok).toBe(true);
  const saved = JSON.parse(store.strings.get(resourceKey('meta'))!);
  expect(saved).not.toHaveProperty('title');
  expect(saved).not.toHaveProperty('trigger');
});
