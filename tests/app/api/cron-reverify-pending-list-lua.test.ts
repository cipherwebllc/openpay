// @vitest-environment node
// 監査 R2-H-01 の b (第 1 段 = 読む・移す・消す側): 公開待ちの LIST (x402:resources:pending) にしか無い掲載を、毎時の
// 再検証が別の枠で確かめ、初めて公開した回に discovery index の先頭へ移す。削除は両方の LIST から消す。
// この版の登録 (CAS_CREATE) はまだ公開待ちの LIST へ書かないので、ここでは次の版の登録が作る形 (hidden + 印・公開待ちの
// LIST だけ) を直接置く。本物の route・本物の probe の解釈・本物の照合・本物の Lua (CAS_EXTERNAL_REVERIFY /
// CAS_DEACTIVATE_WITH_LEDGER) で確かめる。差し替えるのは KV の土台 (wasmoon のエミュレータ)・SSRF-safe fetch・lock と cursor だけ。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeRedisLuaEngine, createFakeRedisStore, runRedisLua, type FakeRedisStore } from '../../_helpers/redisLua';
import type { ReverifyCursor } from '@/lib/x402/reverify';

type Fetched = { res: Response | null };
const holder = vi.hoisted(() => ({
  store: null as FakeRedisStore | null,
  cursor: { offset: 0 } as ReverifyCursor,
  fetch: null as unknown as (url: string) => Promise<Fetched>,
  lrange: [] as Array<[string, number, number]>,
  // LRANGE が失敗する鍵。
  lrangeFail: new Set<string>(),
  warn: vi.fn(),
}));
vi.mock('@/lib/kv', () => ({
  kvEndpointInfo: () => ({ host: null, source: null }),
  kvGet: async (key: string) => ({ ok: true, value: holder.store!.strings.get(key) ?? null }),
  kvLrange: async (key: string, start: number, stop: number) => {
    holder.lrange.push([key, start, stop]);
    if (holder.lrangeFail.has(key)) return { ok: false, reason: 'http_error', status: 500 };
    return { ok: true, value: (holder.store!.lists.get(key) ?? []).slice(start, stop + 1) };
  },
  kvEval: async (script: string, keys: string[], args: string[]) => ({
    ok: true, value: await runRedisLua(script, keys, args, holder.store!),
  }),
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: holder.warn, error: vi.fn() } }));
vi.mock('@/lib/x402/firstParty', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/firstParty')>()), FIRST_PARTY_RESOURCES: [],
}));
// probe の取得だけを差し替える (verdict の解釈と照合は本物)。
vi.mock('@/lib/x402/moderation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/moderation')>()),
  fetchSsrfSafeDetailed: (url: string) => holder.fetch(url),
}));
vi.mock('@/lib/x402/reverify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/reverify')>()),
  acquireReverifyLock: async () => 'acquired',
  releaseReverifyLock: async () => {},
  readReverifyCursor: async () => holder.cursor,
  writeReverifyCursor: async (cursor: ReverifyCursor) => { holder.cursor = cursor; return true; },
}));

import { applyExternalReverify, REVERIFY_HIDE_THRESHOLD, utcDateId } from '@/lib/x402/reverify';
import {
  createResource, deactivateResource, listActiveResources, merchantResourcesKey, RESOURCES_INDEX, RESOURCES_PENDING,
  resourceKey, updateResource,
} from '@/lib/x402/registry';
import { registrationAcceptExpectation } from '@/lib/x402/registrationGateMatch';
import { resourceUrlClaimKey } from '@/lib/x402/resourceUrlClaim.mjs';
import { GET } from '@/app/api/cron/reverify/route';

const SELLER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x9999999999999999999999999999999999999999';
const urlOf = (id: string) => `https://seller.example/api/${id}`;

function gate402(url: string, merchant: string): Fetched {
  const e = registrationAcceptExpectation(merchant);
  const accept = {
    scheme: 'exact',
    network: e.network,
    ...(e.asset ? { asset: e.asset } : {}),
    ...(e.forwarder ? { payTo: e.forwarder } : {}),
    resource: url,
    extra: { openpay: { mode: 'forwarder-split', merchant, ...(e.forwarder ? { forwarder: e.forwarder } : {}) } },
  };
  return {
    res: new Response(JSON.stringify({ x402Version: 1, accepts: [accept] }), {
      status: 402, headers: { 'content-type': 'application/json' },
    }),
  };
}
const notFound = (): Fetched => ({ res: new Response('', { status: 404 }) });

function put(id: string, overrides: Record<string, unknown> = {}) {
  holder.store!.strings.set(resourceKey(id), JSON.stringify({
    id, merchant: SELLER, url: urlOf(id), description: 'paid', priceJpyc: '1', category: 'api',
    payTo: SELLER, network: registrationAcceptExpectation(SELLER).network, active: true, createdAt: 1, updatedAt: 1,
    ...overrides,
  }));
}
// 公開中の掲載 (index と claim)。
function seedPublic(id: string) {
  put(id);
  holder.store!.lists.set(RESOURCES_INDEX, [id, ...(holder.store!.lists.get(RESOURCES_INDEX) ?? [])]);
  holder.store!.strings.set(resourceUrlClaimKey(urlOf(id)), id);
}
// 次の版の登録が作る形: hidden + 印・公開待ちの LIST だけ (index には無い)・claim は登録のときに取っている。
function seedPending(id: string, overrides: Record<string, unknown> = {}) {
  put(id, { hidden: true, pendingFirstVerification: true, ...overrides });
  holder.store!.lists.set(RESOURCES_PENDING, [id, ...(holder.store!.lists.get(RESOURCES_PENDING) ?? [])]);
  holder.store!.strings.set(resourceUrlClaimKey(urlOf(id)), id);
}
const stored = (id: string) => JSON.parse(holder.store!.strings.get(resourceKey(id))!) as Record<string, unknown>;
const index = () => holder.store!.lists.get(RESOURCES_INDEX) ?? [];
const pending = () => holder.store!.lists.get(RESOURCES_PENDING) ?? [];
const publicIds = async () => (await listActiveResources())!.map((resource) => resource.id);
const request = () => new Request('https://open-pay.jp/api/cron/reverify', { headers: { authorization: 'Bearer test' } });
// 毎時の再検証 1 回 (runId は時刻から作られる)。
async function runAt(iso: string) {
  vi.setSystemTime(new Date(iso));
  holder.cursor = { offset: 0, directoryDate: utcDateId(new Date(iso)) };
  const response = await GET(request());
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, number>;
}
const okFor = (id: string, run: string) =>
  applyExternalReverify(id, urlOf(id), 'ok_402_openpay', run, run, 'clear', SELLER);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  holder.store = createFakeRedisStore();
  holder.lrange = [];
  holder.lrangeFail = new Set();
  holder.warn.mockClear();
  // 既定: どの URL も、掲載の受取先の 402 を返す。
  holder.fetch = async (url) => gate402(url, SELLER);
  vi.stubEnv('CRON_SECRET', 'test');
  vi.stubEnv('ALERT_WEBHOOK_URL', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
afterAll(closeRedisLuaEngine);

describe('公開待ちの LIST にしか無い掲載の再検証', () => {
  it('掲載の受取先の 402 なら公開し、公開待ちの LIST から discovery index の先頭へ移す (公開の一覧に出る)', async () => {
    seedPublic('old1');
    seedPublic('old2');
    seedPending('new');
    expect(await publicIds()).toEqual(['old2', 'old1']);

    const summary = await runAt('2026-12-05T01:00:00.000Z');

    expect(summary).toMatchObject({ checked: 3, ok: 3, restored: 1 });
    expect(stored('new')).toMatchObject({ hidden: false });
    expect(stored('new')).not.toHaveProperty('pendingFirstVerification');
    expect(pending()).toEqual([]);
    expect(index()).toEqual(['new', 'old2', 'old1']);
    expect(await publicIds()).toEqual(['new', 'old2', 'old1']);
  });

  it('公開の一覧 (listActiveResources) は公開待ちの LIST を読まない', async () => {
    seedPublic('old1');
    seedPending('new');
    holder.lrange = [];
    expect(await publicIds()).toEqual(['old1']);
    expect(holder.lrange.map(([key]) => key)).toEqual([RESOURCES_INDEX]);
  });

  it('1 回の再検証で公開待ちの LIST を読むのは 1 回だけ・先頭の 500 件 (0〜499)', async () => {
    seedPublic('old1');
    seedPending('new');
    holder.lrange = [];
    await runAt('2026-12-05T01:00:00.000Z');
    expect(holder.lrange.filter(([key]) => key === RESOURCES_PENDING)).toEqual([[RESOURCES_PENDING, 0, 499]]);
  });

  it('他人の受取先の 402 では公開されず、公開待ちの LIST に残る (index へ入らない)', async () => {
    seedPending('new');
    holder.fetch = async (url) => gate402(url, OTHER);

    const summary = await runAt('2026-12-05T01:00:00.000Z');

    expect(summary).toMatchObject({ checked: 1, restored: 0 });
    expect(stored('new')).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(pending()).toEqual(['new']);
    expect(index()).toEqual([]);
  });

  it('確定違反が閾値に達して印が外れても、公開していないので公開待ちの LIST に残る', async () => {
    seedPending('new');
    holder.fetch = async () => notFound();

    for (let hour = 1; hour <= REVERIFY_HIDE_THRESHOLD; hour += 1) {
      await runAt(`2026-12-05T0${hour}:00:00.000Z`);
    }

    expect(stored('new')).toMatchObject({ hidden: true });
    expect(stored('new')).not.toHaveProperty('pendingFirstVerification');
    expect(pending()).toEqual(['new']);
    expect(index()).toEqual([]);

    // その後に照合の合う 402 を返せば、同じ道で公開されて index へ移る。
    holder.fetch = async (url) => gate402(url, SELLER);
    await runAt('2026-12-05T09:00:00.000Z');
    expect(stored('new')).toMatchObject({ hidden: false });
    expect(pending()).toEqual([]);
    expect(index()).toEqual(['new']);
  });

  it('URL の claim をほかの掲載が持っている回 (url_taken) は公開を保留し、LIST も動かさない', async () => {
    seedPending('new');
    // 同じ URL の公開中の掲載が claim を持っている。
    put('holder', { url: urlOf('new') });
    holder.store!.strings.set(resourceUrlClaimKey(urlOf('new')), 'holder');

    const result = await okFor('new', 'run-1');

    expect(result).toMatchObject({ applied: true, restoreBlocked: 'url_taken' });
    expect(stored('new')).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(pending()).toEqual(['new']);
    expect(index()).toEqual([]);
  });

  it('URL の claim が読めない回 (storage) も公開を保留し、LIST も動かさない', async () => {
    seedPending('new');
    // claim の持ち主の record が壊れていて、持ち主かどうかを確かめられない。
    holder.store!.strings.set(resourceUrlClaimKey(urlOf('new')), 'holder');
    holder.store!.strings.set(resourceKey('holder'), '{');

    const result = await okFor('new', 'run-1');

    expect(result).toMatchObject({ applied: true, restoreBlocked: 'storage' });
    expect(stored('new')).toMatchObject({ hidden: true });
    expect(pending()).toEqual(['new']);
    expect(index()).toEqual([]);
  });

  it('同じ run の 2 回目の適用は何も動かさない (index に 2 つ並べない)', async () => {
    seedPublic('old1');
    seedPending('new');

    expect(await okFor('new', 'run-1')).toMatchObject({ applied: true });
    expect(await okFor('new', 'run-1')).toMatchObject({ applied: false, reason: 'duplicate' });

    expect(index()).toEqual(['new', 'old1']);
    expect(pending()).toEqual([]);
  });

  it('probe の間に受取先が編集されていたら結果を捨て、LIST も動かさない', async () => {
    seedPending('new', { payTo: OTHER });
    // 照合に使った受取先 (SELLER) と、CAS の時点の掲載 (OTHER) が違う。
    expect(await okFor('new', 'run-1')).toMatchObject({ applied: false, reason: 'pay_to_changed' });
    expect(pending()).toEqual(['new']);
    expect(index()).toEqual([]);
  });

  it('公開待ちの LIST の LRANGE だけが失敗した回は、公開中の掲載を確かめて 503 と pending-list を返す (公開待ちは次の回)', async () => {
    put('moderated', { hidden: true });
    holder.store!.lists.set(RESOURCES_INDEX, ['moderated']);
    holder.store!.strings.set(resourceUrlClaimKey(urlOf('moderated')), 'moderated');
    seedPending('new');
    holder.lrangeFail = new Set([RESOURCES_PENDING]);
    vi.setSystemTime(new Date('2026-12-05T01:00:00.000Z'));
    holder.cursor = { offset: 0, directoryDate: utcDateId(new Date('2026-12-05T01:00:00.000Z')) };

    const response = await GET(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      checked: 1, restored: 1, storageFailures: [{ target: 'pending-list', stage: 'read', detail: null }],
    });
    expect(stored('moderated')).toMatchObject({ hidden: false });
    expect(stored('new')).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(pending()).toEqual(['new']);

    // LIST が読めるようになった次の回に、公開待ちも確かめる。
    holder.lrangeFail = new Set();
    await runAt('2026-12-05T02:00:00.000Z');
    expect(stored('new')).toMatchObject({ hidden: false });
    expect(index()).toEqual(['new', 'moderated']);
  });
});

// この版の登録と編集は、公開待ちの LIST へ書かない (読む・移す・消す側だけを先に配る)。書く側を切り替える変更が、
// ここを意図して書き換える。
describe('この版の登録と編集は公開待ちの LIST へ書かない', () => {
  const body = (url: string) => ({
    merchant: SELLER, url, description: 'paid', priceJpyc: '1', category: 'api' as const, payTo: SELLER,
  });

  it('公開で作る登録も、公開待ちで作る登録も、index の先頭へ入る', async () => {
    expect(await createResource(body(urlOf('pub')), 'pub', 1)).toMatchObject({ ok: true });
    expect(await createResource(body(urlOf('wait')), 'wait', 2, { pendingFirstVerification: true }))
      .toMatchObject({ ok: true, resource: { hidden: true, pendingFirstVerification: true } });

    expect(index()).toEqual(['wait', 'pub']);
    expect(pending()).toEqual([]);
  });

  it('確かめていない URL への編集で公開待ちになった掲載も、index の先頭へ動くだけ', async () => {
    seedPublic('a');
    seedPublic('b');
    expect(index()).toEqual(['b', 'a']);

    expect(await updateResource('a', SELLER, body('https://seller.example/api/a-moved'), 5, { pendingIfUrlChanged: true }))
      .toMatchObject({ ok: true });

    expect(stored('a')).toMatchObject({ hidden: true, pendingFirstVerification: true });
    expect(index()).toEqual(['a', 'b']);
    expect(pending()).toEqual([]);
  });
});

describe('index にいる掲載 (この変更の前からいる公開待ち・一度公開してから hidden になった掲載)', () => {
  it('index にいる公開待ちが公開されても、index の順位も公開待ちの LIST の中身も変わらない', async () => {
    seedPublic('old1');
    put('legacy', { hidden: true, pendingFirstVerification: true });
    holder.store!.lists.set(RESOURCES_INDEX, ['top', 'legacy', 'old1']);
    seedPublic('top');
    holder.store!.lists.set(RESOURCES_INDEX, ['top', 'legacy', 'old1']);
    holder.store!.strings.set(resourceUrlClaimKey(urlOf('legacy')), 'legacy');
    seedPending('other-pending');
    holder.fetch = async (url) => (url === urlOf('other-pending') ? gate402(url, OTHER) : gate402(url, SELLER));

    await runAt('2026-12-05T01:00:00.000Z');

    expect(stored('legacy')).toMatchObject({ hidden: false });
    expect(index()).toEqual(['top', 'legacy', 'old1']);
    expect(pending()).toEqual(['other-pending']);
  });

  it('モデレーションの hidden (印なし・index) が戻る回も、index の順位は動かない', async () => {
    put('moderated', { hidden: true });
    seedPublic('old1');
    holder.store!.lists.set(RESOURCES_INDEX, ['old1', 'moderated']);
    holder.store!.strings.set(resourceUrlClaimKey(urlOf('moderated')), 'moderated');

    await runAt('2026-12-05T01:00:00.000Z');

    expect(stored('moderated')).toMatchObject({ hidden: false });
    expect(index()).toEqual(['old1', 'moderated']);
  });
});

describe('両方の LIST に同じ id がある (切り戻しの後など)', () => {
  it('1 回の再検証で probe するのは 1 回・公開したら index に 1 つだけ残り、公開待ちの LIST から消える', async () => {
    seedPublic('old1');
    seedPending('both');
    holder.store!.lists.set(RESOURCES_INDEX, ['old1', 'both']);
    const fetched: string[] = [];
    holder.fetch = async (url) => { fetched.push(url); return gate402(url, SELLER); };

    const summary = await runAt('2026-12-05T01:00:00.000Z');

    expect(fetched.filter((url) => url === urlOf('both'))).toHaveLength(1);
    expect(summary).toMatchObject({ checked: 2, restored: 1 });
    expect(index().filter((id) => id === 'both')).toHaveLength(1);
    expect(index()).toEqual(['both', 'old1']);
    expect(pending()).toEqual([]);
    expect(await publicIds()).toEqual(['both', 'old1']);
  });
});

describe('削除 (公開待ちの LIST からも消す)', () => {
  it('公開待ちの LIST にしか無い掲載を削除すると、LIST から消える (出品者の一覧の数は減らさない)', async () => {
    seedPending('new');
    seedPending('keep');
    holder.store!.lists.set(merchantResourcesKey(SELLER), ['new', 'keep']);

    expect(await deactivateResource('new', SELLER)).toEqual({ ok: true });

    expect(stored('new')).toMatchObject({ active: false });
    expect(pending()).toEqual(['keep']);
    expect(holder.store!.lists.get(merchantResourcesKey(SELLER))).toEqual(['new', 'keep']);
    // 印つきの削除は URL 台帳を書かない (今までどおり)。
    expect(holder.store!.keys().filter((key) => key.startsWith('x402:hidden-url:'))).toEqual([]);
  });

  it('削除済みの掲載へのもう一度の削除も、両方の LIST に残った id を消す', async () => {
    put('gone', { active: false, hidden: true });
    holder.store!.lists.set(RESOURCES_PENDING, ['gone', 'keep']);
    holder.store!.lists.set(RESOURCES_INDEX, ['gone', 'top']);

    expect(await deactivateResource('gone', SELLER)).toEqual({ ok: true });

    expect(pending()).toEqual(['keep']);
    expect(index()).toEqual(['top']);
  });

  it('削除 → 再検証の順: 削除済みは確かめず、どちらの LIST にも戻らない', async () => {
    seedPending('new');
    expect(await deactivateResource('new', SELLER)).toEqual({ ok: true });

    expect(await okFor('new', 'run-1')).toMatchObject({ applied: false });
    const summary = await runAt('2026-12-05T01:00:00.000Z');

    expect(summary).toMatchObject({ checked: 0, restored: 0 });
    expect(stored('new')).toMatchObject({ active: false });
    expect(pending()).toEqual([]);
    expect(index()).toEqual([]);
  });

  it('公開 → 削除の順: index へ移った後の削除で、両方の LIST から消える', async () => {
    seedPending('new');
    await runAt('2026-12-05T01:00:00.000Z');
    expect(index()).toEqual(['new']);

    expect(await deactivateResource('new', SELLER)).toEqual({ ok: true });

    expect(stored('new')).toMatchObject({ active: false });
    expect(pending()).toEqual([]);
    expect(index()).toEqual([]);
    expect(await publicIds()).toEqual([]);
  });
});
