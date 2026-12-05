// @vitest-environment node
// 監査 R2-H-01 の b: discovery index は公開中の掲載だけ。本物の route (毎時の再検証)・本物の登録と編集と削除・本物の Lua を
// 通して、作成 → 公開・隠す → 戻す・probe の間の編集と削除・両方の LIST にいる id・削除済みの掃除・cursor・1 つ前の版 (#1253) の
// Lua との混在を確かめる。各場面の終わりに「active な id は index か公開待ちの LIST のどちらか 1 つに 1 個だけ」(P3) を確かめる。
// 差し替えるのは KV の土台 (wasmoon のエミュレータ)・SSRF-safe fetch・lock と cursor だけ。
// 設計: plans/x402-index-public-only.md §3・§7。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';

import { closeRedisLuaEngine, createFakeRedisStore, runRedisLua, type FakeRedisStore } from '../../_helpers/redisLua';
import {
  OLD_1253_CAS_CREATE, OLD_1253_CAS_EXTERNAL_REVERIFY, OLD_1253_CAS_UPDATE,
} from '../../_helpers/oldReverifyLua1253';
import type { ReverifyCursor } from '@/lib/x402/reverify';

type Fetched = { res: Response | null };
const holder = vi.hoisted(() => ({
  store: null as FakeRedisStore | null,
  cursor: { offset: 0 } as ReverifyCursor,
  fetch: null as unknown as (url: string) => Promise<Fetched>,
  fetched: [] as string[],
  // kvGet の前に 1 度だけ呼ぶ (読取の直前に別の経路の書込を挟む)。
  beforeGet: new Map<string, () => Promise<void>>(),
  // kvGet が失敗する key。
  getFail: new Set<string>(),
  // 失敗させる script (KV の失敗として返す)。
  evalFail: null as string | null,
  warn: vi.fn(),
}));
vi.mock('@/lib/kv', () => ({
  kvEndpointInfo: () => ({ host: null, source: null }),
  kvGet: async (key: string) => {
    const hook = holder.beforeGet.get(key);
    if (hook) {
      holder.beforeGet.delete(key);
      await hook();
    }
    if (holder.getFail.has(key)) return { ok: false, reason: 'http_error', status: 500 };
    return { ok: true, value: holder.store!.strings.get(key) ?? null };
  },
  kvSet: async (key: string, value: string) => {
    holder.store!.strings.set(key, value);
    return { ok: true, value: 'OK' };
  },
  kvLrange: async (key: string, start: number, stop: number) => (
    { ok: true, value: (holder.store!.lists.get(key) ?? []).slice(start, stop + 1) }
  ),
  kvEval: async (script: string, keys: string[], args: string[]) => {
    if (script === holder.evalFail) return { ok: false, reason: 'http_error', status: 500 };
    try {
      return { ok: true, value: await runRedisLua(script, keys, args, holder.store!) };
    } catch (error) {
      // Lua の誤り (WRONGTYPE 等) は、本物の kvEval と同じく KV の失敗として返す。
      return { ok: false, reason: 'http_error', status: 400, detail: String(error) };
    }
  },
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: holder.warn, error: vi.fn() } }));
vi.mock('@/lib/x402/firstParty', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/firstParty')>()), FIRST_PARTY_RESOURCES: [],
}));
// probe の取得だけを差し替える (verdict の解釈と照合は本物)。
vi.mock('@/lib/x402/moderation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/moderation')>()),
  fetchSsrfSafeDetailed: async (url: string) => {
    holder.fetched.push(url);
    return holder.fetch(url);
  },
}));
vi.mock('@/lib/x402/reverify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/reverify')>()),
  acquireReverifyLock: async () => 'acquired',
  releaseReverifyLock: async () => {},
  readReverifyCursor: async () => holder.cursor,
  writeReverifyCursor: async (cursor: ReverifyCursor) => { holder.cursor = cursor; return true; },
}));

import { REVERIFY_DROP_DEAD_PENDING, REVERIFY_HIDE_THRESHOLD, utcDateId } from '@/lib/x402/reverify';
import {
  createResource, deactivateResource, listActiveResources, merchantResourcesKey, RESOURCES_INDEX, RESOURCES_PENDING,
  resourceKey, updateResource, type X402ResourceInput,
} from '@/lib/x402/registry';
import {
  HIDDEN_URL_LEDGER_TTL_SEC, HIDDEN_URL_LEDGER_VALUE, hiddenUrlLedgerKey, legacyHiddenUrlLedgerKey,
} from '@/lib/x402/hiddenUrlLedger';
import { registrationAcceptExpectation } from '@/lib/x402/registrationGateMatch';
import { resourceUrlClaimKey } from '@/lib/x402/resourceUrlClaim.mjs';
import { GET } from '@/app/api/cron/reverify/route';

const SELLER = '0x1111111111111111111111111111111111111111';
const urlOf = (id: string) => `https://seller.example/api/${id}`;
const MOVED = 'https://seller.example/api/moved';

function gate402(url: string): Fetched {
  const e = registrationAcceptExpectation(SELLER);
  const accept = {
    scheme: 'exact',
    network: e.network,
    ...(e.asset ? { asset: e.asset } : {}),
    ...(e.forwarder ? { payTo: e.forwarder } : {}),
    resource: url,
    extra: { openpay: { mode: 'forwarder-split', merchant: SELLER, ...(e.forwarder ? { forwarder: e.forwarder } : {}) } },
  };
  return {
    res: new Response(JSON.stringify({ x402Version: 1, accepts: [accept] }), {
      status: 402, headers: { 'content-type': 'application/json' },
    }),
  };
}
const notFound = (): Fetched => ({ res: new Response('', { status: 404 }) });
// 応答が無い (DNS・接続の失敗) = transient。
const down = (): Fetched => ({ res: null });

function doc(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, merchant: SELLER, url: urlOf(id), description: 'paid', priceJpyc: '1', category: 'api',
    payTo: SELLER, network: registrationAcceptExpectation(SELLER).network, active: true, createdAt: 1, updatedAt: 1,
    ...overrides,
  };
}
function put(id: string, overrides: Record<string, unknown> = {}) {
  holder.store!.strings.set(resourceKey(id), JSON.stringify(doc(id, overrides)));
  holder.store!.strings.set(resourceUrlClaimKey(String(doc(id, overrides).url)), id);
}
const fillers = (count: number) => Array.from({ length: count }, (_, i) => `f${String(i).padStart(2, '0')}`);
// 公開中の掲載を index に並べる (先頭から順に)。
function seedIndex(ids: string[]) {
  for (const id of ids) put(id, { everPublic: true });
  holder.store!.lists.set(RESOURCES_INDEX, [...ids]);
}
const stored = (id: string) => JSON.parse(holder.store!.strings.get(resourceKey(id))!) as Record<string, unknown>;
const index = () => [...(holder.store!.lists.get(RESOURCES_INDEX) ?? [])];
const pending = () => [...(holder.store!.lists.get(RESOURCES_PENDING) ?? [])];
const publicIds = async () => (await listActiveResources())!.map((resource) => resource.id);
const request = () => new Request('https://open-pay.jp/api/cron/reverify', { headers: { authorization: 'Bearer test' } });

let hourCounter = 0;
// 毎時の再検証 1 回 (runId は時刻から作られる・cursor は引き継ぐ)。
async function run(expectStatus = 200, iso?: string) {
  const at = iso ?? new Date(Date.UTC(2026, 11, 5) + hourCounter++ * 3_600_000).toISOString();
  vi.setSystemTime(new Date(at));
  holder.cursor = { ...holder.cursor, directoryDate: utcDateId(new Date(at)) };
  const response = await GET(request());
  expect(response.status).toBe(expectStatus);
  return (await response.json()) as Record<string, unknown>;
}

// P3: active な id は、index か公開待ちの LIST のどちらか 1 つに 1 個だけ。削除済みはどちらにもいない。
function expectP3() {
  const lists = [...index(), ...pending()];
  for (const [key, raw] of holder.store!.strings) {
    if (!key.startsWith('x402:resource:') || key.includes(':urlclaim:')) continue;
    let record: { id?: string; active?: boolean; hidden?: boolean };
    try {
      record = JSON.parse(raw) as typeof record;
    } catch {
      continue;
    }
    if (typeof record.id !== 'string') continue;
    const count = lists.filter((id) => id === record.id).length;
    expect(count, `id ${record.id}`).toBe(record.active === true ? 1 : 0);
    if (record.active === true) {
      expect(record.hidden === true ? pending() : index(), `id ${record.id} の LIST`).toContain(record.id);
    }
  }
}

const input = (id: string, url = urlOf(id)): X402ResourceInput => ({
  merchant: SELLER, url, description: 'paid', priceJpyc: '1', category: 'api', payTo: SELLER,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  holder.store = createFakeRedisStore();
  holder.cursor = { offset: 0 };
  holder.fetched = [];
  holder.beforeGet = new Map();
  holder.getFail = new Set();
  holder.evalFail = null;
  holder.warn.mockClear();
  hourCounter = 0;
  // 既定: どの URL も、掲載の受取先の 402 を返す。
  holder.fetch = async (url) => gate402(url);
  vi.stubEnv('CRON_SECRET', 'test');
  vi.stubEnv('ALERT_WEBHOOK_URL', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
afterAll(closeRedisLuaEngine);

describe('作成 → 再検証 → 公開の一覧', () => {
  it('公開で作る登録は index の先頭・公開待ちで作る登録は次の再検証で index の先頭へ (公開の一覧に出る)', async () => {
    seedIndex(['old']);
    expect(await createResource(input('pub'), 'pub', 1)).toMatchObject({ ok: true });
    expect(await createResource(input('wait'), 'wait', 2, { pendingFirstVerification: true })).toMatchObject({ ok: true });
    expect(index()).toEqual(['pub', 'old']);
    expect(pending()).toEqual(['wait']);
    expect(await publicIds()).toEqual(['pub', 'old']);
    expectP3();

    const summary = await run();
    expect(summary).toMatchObject({ restored: 1, pending: { length: 1, selected: 1 } });
    expect(index()).toEqual(['wait', 'pub', 'old']);
    expect(pending()).toEqual([]);
    expect(await publicIds()).toEqual(['wait', 'pub', 'old']);
    expectP3();
  });

  it('同じ時間の 2 回目は何も probe せず、LIST も動かさない', async () => {
    seedIndex(['a', 'b']);
    put('w', { hidden: true, pendingFirstVerification: true });
    holder.store!.lists.set(RESOURCES_PENDING, ['w']);
    holder.fetch = async (url) => (url === urlOf('w') ? down() : gate402(url));
    await run(200, '2026-12-05T03:00:00.000Z');
    const after = { index: index(), pending: pending() };
    holder.fetched = [];
    holder.cursor = { offset: 0 };
    await run(200, '2026-12-05T03:00:00.000Z');
    expect(holder.fetched).toEqual([]);
    expect({ index: index(), pending: pending() }).toEqual(after);
    expectP3();
  });
});

describe('隠す → 戻す', () => {
  it('確定違反で隠れた掲載は公開待ちの LIST へ移り、戻ると index の末尾へ。3 回くり返しても、ほかの id の位置は下がらない', async () => {
    seedIndex(['a', 'b', 'c', 'd', 'e']);
    for (const target of ['b', 'd', 'a']) {
      const before = index();
      holder.fetch = async (url) => (url === urlOf(target) ? notFound() : gate402(url));
      for (let i = 0; i < REVERIFY_HIDE_THRESHOLD; i += 1) await run();
      expect(stored(target)).toMatchObject({ hidden: true });
      expect(index()).not.toContain(target);
      expect(pending()).toEqual([target]);
      expectP3();

      holder.fetch = async (url) => gate402(url);
      await run();
      expect(stored(target)).toMatchObject({ hidden: false, everPublic: true });
      expect(index().at(-1)).toBe(target);
      expect(pending()).toEqual([]);
      for (const id of before.filter((x) => x !== target)) {
        expect(index().indexOf(id), `${id} (${target} を隠して戻した後)`).toBeLessThanOrEqual(before.indexOf(id));
      }
      expectP3();
    }
    expect(index()).toEqual(['c', 'e', 'b', 'd', 'a']);
  });
});

describe('probe の間の編集と削除 (読んだ LIST が古い回)', () => {
  it('公開中の掲載を probe の間に確かめていない URL へ替えて戻すと、公開待ちの LIST の位置のまま (transient)', async () => {
    seedIndex(['x', 'a', 'y']);
    put('w', { hidden: true, pendingFirstVerification: true });
    holder.store!.lists.set(RESOURCES_PENDING, ['w']);
    let edited = false;
    holder.fetch = async (url) => {
      if (url === urlOf('a') && !edited) {
        edited = true;
        expect(await updateResource('a', SELLER, input('a', MOVED), 5, { pendingIfUrlChanged: true })).toMatchObject({ ok: true });
        expect(await updateResource('a', SELLER, input('a'), 6, { pendingIfUrlChanged: true })).toMatchObject({ ok: true });
        expect(pending()).toEqual(['a', 'w']);
        return down();
      }
      return url === urlOf('w') ? down() : gate402(url);
    };
    await run();
    expect(stored('a')).toMatchObject({ url: urlOf('a'), hidden: true, pendingFirstVerification: true, everPublic: true });
    expect(index()).toEqual(['x', 'y']);
    expect(pending()).toEqual(['a', 'w']);
    expectP3();
  });

  it('同じ編集の後に ok なら、一度公開された掲載なので index の末尾へ', async () => {
    seedIndex(['x', 'a', 'y']);
    let edited = false;
    holder.fetch = async (url) => {
      if (url === urlOf('a') && !edited) {
        edited = true;
        await updateResource('a', SELLER, input('a', MOVED), 5, { pendingIfUrlChanged: true });
        await updateResource('a', SELLER, input('a'), 6, { pendingIfUrlChanged: true });
      }
      return gate402(url);
    };
    await run();
    expect(stored('a')).toMatchObject({ hidden: false, everPublic: true });
    expect(index()).toEqual(['x', 'y', 'a']);
    expect(pending()).toEqual([]);
    expectP3();
  });

  it('probe の間に URL を替えたままなら、結果を捨てる (公開待ちの LIST の先頭にいるまま)', async () => {
    seedIndex(['x', 'a']);
    holder.fetch = async (url) => {
      if (url === urlOf('a')) await updateResource('a', SELLER, input('a', MOVED), 5, { pendingIfUrlChanged: true });
      return gate402(url);
    };
    await run();
    expect(stored('a')).toMatchObject({ url: MOVED, hidden: true, pendingFirstVerification: true });
    expect(index()).toEqual(['x']);
    expect(pending()).toEqual(['a']);
    expectP3();
  });

  it('公開待ちの掲載を probe の間に削除 → 再検証は書かず、どちらの LIST にも残らない', async () => {
    seedIndex(['x']);
    put('p', { hidden: true, pendingFirstVerification: true });
    holder.store!.lists.set(RESOURCES_PENDING, ['p']);
    holder.fetch = async (url) => {
      if (url === urlOf('p')) expect(await deactivateResource('p', SELLER)).toEqual({ ok: true });
      return gate402(url);
    };
    await run();
    expect(stored('p')).toMatchObject({ active: false, hidden: true });
    expect(index()).toEqual(['x']);
    expect(pending()).toEqual([]);
    expectP3();
  });

  it('公開待ちの掲載を回した後・読む前に削除 → 読んだ record が削除済みなので掃除だけ (両方の LIST から消える)', async () => {
    seedIndex(['x']);
    put('p', { hidden: true, pendingFirstVerification: true });
    holder.store!.lists.set(RESOURCES_PENDING, ['p']);
    holder.beforeGet.set(resourceKey('p'), async () => {
      expect(await deactivateResource('p', SELLER)).toEqual({ ok: true });
    });
    await run();
    expect(holder.fetched).not.toContain(urlOf('p'));
    expect(pending()).toEqual([]);
    expect(index()).toEqual(['x']);
    expectP3();
  });
});

describe('両方の LIST にいる id (古い版の跡) は 1 run で直る', () => {
  it('公開中の batch の中の V と、batch の外の hidden', async () => {
    const ids = fillers(30);
    ids.splice(2, 0, 'vb');
    ids.splice(27, 0, 'hb');
    seedIndex(ids);
    put('hb', { hidden: true });
    holder.store!.lists.set(RESOURCES_PENDING, ['hb', 'vb']);
    holder.fetch = async (url) => (url === urlOf('hb') ? down() : gate402(url));

    const summary = await run();
    // 回した 2 件のうち、公開中の batch に入った vb は公開中の枠で (source both)、batch の外の hb だけが公開待ちの枠。
    expect(summary).toMatchObject({ pending: { length: 2, selected: 1 } });
    expect(holder.warn).toHaveBeenCalledWith('x402.reverify.list_overlap', expect.objectContaining({ count: 2 }));
    // V は index の位置のまま (8e)・hidden は index から消え、公開待ちの LIST の位置のまま (10‴)。
    expect(index().indexOf('vb')).toBe(2);
    expect(index()).not.toContain('hb');
    expect(pending()).toEqual(['hb']);
    expect(holder.fetched.filter((url) => url === urlOf('vb'))).toHaveLength(1);
    expectP3();
  });

  it.each([
    ['公開中の batch の中 (位置 14)', 14],
    ['batch の外 (位置 27)', 27],
  ])('削除済み・record なしの id が %s でも、1 run で両方の LIST から消える', async (_name, at) => {
    const ids = fillers(30);
    ids.splice(at, 0, 'gone');
    ids.splice(at + 1, 0, 'none');
    seedIndex(ids);
    put('gone', { active: false });
    holder.store!.strings.delete(resourceKey('none'));
    holder.store!.lists.set(RESOURCES_PENDING, ['none', 'gone']);

    const response = await run();
    expect(response).not.toHaveProperty('storageFailures');
    expect(index()).not.toContain('gone');
    expect(index()).not.toContain('none');
    expect(pending()).toEqual([]);
    expect(index()).toHaveLength(30);
    expectP3();
  });
});

describe('cursor', () => {
  it('削除済みの掃除 (DROP_DEAD) の失敗は 503 だが、公開中の巡回の cursor は進む', async () => {
    seedIndex(fillers(30));
    holder.store!.lists.set(RESOURCES_PENDING, ['gone']);
    put('gone', { active: false });
    holder.evalFail = REVERIFY_DROP_DEAD_PENDING;

    const body = await run(503);
    expect(body).toMatchObject({
      storageFailures: [{ target: 'external:gone', stage: 'cleanup' }],
      pending: { length: 1, selected: 1 },
    });
    // 公開待ち 1 件 → 公開中は 24 件を始めた。
    expect(holder.cursor.offset).toBe(24);
    expect(holder.cursor).not.toHaveProperty('storageErrorStreak');
    expect(pending()).toEqual(['gone']);

    // 直った次の回に消える。
    holder.evalFail = null;
    await run();
    expect(pending()).toEqual([]);
  });

  it('公開待ちの掲載の読取の失敗は 503 だが、公開中の巡回の cursor は進む (凍結しない)', async () => {
    seedIndex(fillers(30));
    put('p', { hidden: true, pendingFirstVerification: true });
    holder.store!.lists.set(RESOURCES_PENDING, ['p']);
    holder.getFail = new Set([resourceKey('p')]);

    const body = await run(503);
    expect(body).toMatchObject({ storageFailures: [{ target: 'external:p', stage: 'read' }] });
    expect(holder.cursor.offset).toBe(24);
    expect(holder.cursor).not.toHaveProperty('storageErrorStreak');
    expect(pending()).toEqual(['p']);
    expectP3();
  });

  it('公開中の掲載の読取の失敗は今までどおり cursor を止める (連続の数を数える)', async () => {
    seedIndex(fillers(30));
    holder.getFail = new Set([resourceKey('f03')]);
    await run(503);
    expect(holder.cursor).toMatchObject({ offset: 0, storageErrorStreak: 1 });
  });
});

describe('1 つ前の版 (#1253) の Lua と混ぜても、P3 に戻る', () => {
  const owner = getAddress(SELLER);
  // 古い版の登録: hidden でも index の先頭へ入れる。
  async function oldCreate(id: string, pendingFirst: boolean) {
    const base = { ...doc(id), createdAt: 3, updatedAt: 3 };
    const value = await runRedisLua(OLD_1253_CAS_CREATE, [
      resourceKey(id), RESOURCES_INDEX, merchantResourcesKey(SELLER), hiddenUrlLedgerKey(urlOf(id)),
      resourceUrlClaimKey(urlOf(id)), legacyHiddenUrlLedgerKey(urlOf(id)),
    ], [
      JSON.stringify(pendingFirst ? { ...base, hidden: true, pendingFirstVerification: true } : base),
      id, '100', JSON.stringify({ ...base, hidden: true }),
    ], holder.store!);
    expect(value).toBe(1);
  }
  // 古い版の編集: 確かめていない URL への変更で公開待ちにした掲載を index の先頭へ動かす。
  async function oldUpdate(id: string, from: string, to: string) {
    const value = await runRedisLua(OLD_1253_CAS_UPDATE, [
      resourceKey(id), resourceUrlClaimKey(to), resourceUrlClaimKey(from), hiddenUrlLedgerKey(to),
      legacyHiddenUrlLedgerKey(to), RESOURCES_INDEX,
    ], [owner, to, 'paid', '1', 'api', SELLER, '', '', '9', '', '', '', from, id, '1'], holder.store!);
    expect(typeof value).toBe('string');
  }
  // 古い版の再検証の CAS (deploy の前に始まった run): 初めての公開だけ公開待ちの LIST から index の先頭へ移す。
  async function oldReverify(id: string, verdict: 'ok' | 'violation' | 'transient', runId: string) {
    return runRedisLua(OLD_1253_CAS_EXTERNAL_REVERIFY, [
      resourceKey(id), hiddenUrlLedgerKey(urlOf(id)), resourceUrlClaimKey(urlOf(id)), RESOURCES_PENDING, RESOURCES_INDEX,
    ], [
      urlOf(id), runId, runId, verdict, verdict === 'ok' ? 'clear' : 'neutral', HIDDEN_URL_LEDGER_VALUE,
      String(HIDDEN_URL_LEDGER_TTL_SEC), id, SELLER,
    ], holder.store!);
  }

  it('古い版の登録 (公開待ちを index へ) → 新しい再検証: transient なら公開待ちの LIST へ移し、ok なら index の位置のまま公開', async () => {
    seedIndex(['x']);
    await oldCreate('t', true);
    await oldCreate('o', true);
    expect(index()).toEqual(['o', 't', 'x']);
    holder.fetch = async (url) => (url === urlOf('t') ? down() : gate402(url));

    await run();
    expect(index()).toEqual(['o', 'x']);
    expect(pending()).toEqual(['t']);
    expect(stored('o')).toMatchObject({ hidden: false, everPublic: true });
    expectP3();

    // 次の回に t も公開され、初めての公開なので index の先頭へ。
    holder.fetch = async (url) => gate402(url);
    await run();
    expect(index()).toEqual(['t', 'o', 'x']);
    expect(pending()).toEqual([]);
    expectP3();
  });

  it('古い版の編集 (公開中 → 公開待ちを index の先頭へ) → 新しい再検証で公開待ちの LIST へ', async () => {
    seedIndex(['x', 'a']);
    await oldUpdate('a', urlOf('a'), MOVED);
    expect(index()).toEqual(['a', 'x']);
    expect(stored('a')).toMatchObject({ hidden: true, pendingFirstVerification: true });
    holder.fetch = async (url) => (url === MOVED ? down() : gate402(url));

    await run();
    expect(index()).toEqual(['x']);
    expect(pending()).toEqual(['a']);
    expectP3();
  });

  it('新しい版の登録 (公開待ちの LIST) → 古い版の再検証の ok → index の先頭 (古い版の移動で P3 のまま)', async () => {
    seedIndex(['x']);
    await createResource(input('n'), 'n', 1, { pendingFirstVerification: true });
    expect(pending()).toEqual(['n']);
    expect(await oldReverify('n', 'ok', 'old-run')).toEqual(expect.stringContaining('"after":false'));
    expect(index()).toEqual(['n', 'x']);
    expect(pending()).toEqual([]);
    expectP3();
  });

  it('古い版の再検証が閾値で隠した掲載は index に残る → 新しい再検証で公開待ちの LIST へ移る', async () => {
    seedIndex(['a', 'x']);
    put('a', {
      everPublic: true,
      verification: { lastCheckedAt: 't0', failures: REVERIFY_HIDE_THRESHOLD - 1, lastRunId: 'r0', probedUrl: urlOf('a') },
    });
    await oldReverify('a', 'violation', 'old-run');
    expect(stored('a')).toMatchObject({ hidden: true });
    expect(index()).toEqual(['a', 'x']);

    holder.fetch = async (url) => (url === urlOf('a') ? notFound() : gate402(url));
    await run();
    expect(index()).toEqual(['x']);
    expect(pending()).toEqual(['a']);
    expectP3();
  });

  it('新しい版の編集で公開待ちの LIST へ移った掲載を、古い版の編集がさらに URL を替えても LIST は動かない (hidden のまま)', async () => {
    seedIndex(['x', 'a']);
    expect(await updateResource('a', SELLER, input('a', MOVED), 5, { pendingIfUrlChanged: true })).toMatchObject({ ok: true });
    await oldUpdate('a', MOVED, urlOf('a'));
    expect(index()).toEqual(['x']);
    expect(pending()).toEqual(['a']);
    expectP3();
  });
});
