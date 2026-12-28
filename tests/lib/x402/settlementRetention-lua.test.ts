// @vitest-environment node
// x402 の決済記録の 400 日の期限を、本物の Lua と lib/kv.ts の実装ごと fake Upstash に繋いで確かめる。
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeRedisLuaEngine, createFakeRedisStore, fakeUpstashFetch, type FakeRedisStore } from '@/tests/_helpers/redisLua';
import { GET } from '@/app/api/cron/settlement-retention/route';
import { logger } from '@/lib/logger';
import { recordSettlement, settlementKey, SETTLEMENTS_INDEX as INDEX } from '@/lib/x402/registry';
import { dateSettlements, SETTLEMENT_RETENTION_BATCH } from '@/lib/x402/settlementRetention';

const NOW = Date.UTC(2027, 0, 5, 19, 0);
const DAY = 24 * 60 * 60 * 1000;
const run = (deadline = Number.POSITIVE_INFINITY) => dateSettlements(NOW, { deadline });
let store: FakeRedisStore;

/** TTL を付ける前の書き方 (期限なしの記録 + 一覧の先頭へ id)。 */
function legacy(id: string, value: string) {
  store.strings.set(settlementKey(id), value);
  store.lists.set(INDEX, [id, ...(store.lists.get(INDEX) ?? [])]);
}
const aged = (ageMs: number) => JSON.stringify({ payer: '0xabc', createdAt: NOW - ageMs });

beforeEach(() => {
  store = createFakeRedisStore(NOW);
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-only');
  vi.stubGlobal('fetch', vi.fn(fakeUpstashFetch(store)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
afterAll(closeRedisLuaEngine);

describe('recordSettlement', () => {
  it('新しい記録は 400 日の期限つきの 1 件だけを書き、一覧には足さない', async () => {
    const record = {
      id: 's1', payer: '0xa', payTo: '0xb', amount: '1000', fee: '10', txHash: '0xc', network: 'eip155:137', createdAt: NOW,
    };
    expect(await recordSettlement(record)).toBe(true);
    expect(JSON.parse(store.strings.get(settlementKey('s1'))!)).toEqual(record);
    expect(store.getTtl(settlementKey('s1'))).toBe(400 * 24 * 60 * 60);
    expect(store.keys()).toEqual([settlementKey('s1')]);
    expect(store.commandLog).toEqual(['SET']);
  });
});

describe('DATE_SETTLEMENT (real Lua)', () => {
  it('期限の無い記録に作成日から 400 日の期限を付け、中身は変えず、一覧を空にする', async () => {
    legacy('old', aged(190 * DAY));
    legacy('new', aged(0));
    store.strings.set('x402:resource:r1', 'keep');
    expect(await run()).toEqual({ complete: true, dated: 2 });
    expect(store.getPttl(settlementKey('old'))).toBe(210 * DAY);
    expect(store.getPttl(settlementKey('new'))).toBe(400 * DAY);
    expect(store.strings.get(settlementKey('old'))).toBe(aged(190 * DAY));
    expect(store.getTtl('x402:resource:r1')).toBe(-1);
    expect(store.lists.has(INDEX)).toBe(false);
    expect(await run()).toEqual({ complete: true, dated: 0 });
  });

  it('400 日を過ぎた記録は消し、残り 1 ms の記録は消さずに期限を付ける', async () => {
    legacy('expired', aged(400 * DAY));
    legacy('last', aged(400 * DAY - 1));
    expect(await run()).toEqual({ complete: true, dated: 2 });
    expect(store.strings.has(settlementKey('expired'))).toBe(false);
    expect(store.getPttl(settlementKey('last'))).toBe(1);
  });

  it('cron の開始から時間がたって処理しても、期限は作成日から 400 日の時刻のまま', async () => {
    legacy('a', aged(100 * DAY));
    legacy('last', aged(400 * DAY - 1));
    store.advance(3000);
    expect((await run()).complete).toBe(true);
    expect(store.now() + store.getPttl(settlementKey('a'))).toBe(NOW + 300 * DAY);
    expect(store.strings.has(settlementKey('last'))).toBe(false);
  });

  it.each(['not json', '1', '{}', '{"createdAt":"1"}', JSON.stringify({ createdAt: NOW + DAY })])(
    '作成日を使えない記録 %s は、今から 400 日にする',
    async (value) => {
      legacy('odd', value);
      expect(await run()).toEqual({ complete: true, dated: 1 });
      expect(store.getPttl(settlementKey('odd'))).toBe(400 * DAY);
    },
  );

  it('記録がもう無い id と、重複した id も一覧から外す', async () => {
    legacy('a', aged(DAY));
    store.lists.set(INDEX, ['a', 'gone', 'a']);
    expect((await run()).complete).toBe(true);
    expect(store.keys()).toEqual([settlementKey('a')]);
    expect(store.getPttl(settlementKey('a'))).toBe(399 * DAY);
  });

  it('1 回分より多くても最後まで続ける', async () => {
    for (let i = 0; i < SETTLEMENT_RETENTION_BATCH + 5; i += 1) legacy(`s${i}`, aged(DAY));
    expect(await run()).toEqual({ complete: true, dated: SETTLEMENT_RETENTION_BATCH + 5 });
    expect(store.lists.has(INDEX)).toBe(false);
  });

  it('時間切れなら見終えたことにせず、次の実行が残りを続ける', async () => {
    legacy('oldest', aged(2 * DAY));
    legacy('newer', aged(DAY));
    // 判定は一覧を読む前 → 1 件目の前 → 2 件目の前。
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(100);
    expect(await run(50)).toEqual({ complete: false, dated: 1 });
    expect(store.lists.get(INDEX)).toEqual(['newer']); // 古い記録から済ませる
    expect(await run()).toEqual({ complete: true, dated: 1 });
  });
});

describe('GET /api/cron/settlement-retention', () => {
  it('毎日 1 回の cron として登録されている', () => {
    const { crons } = JSON.parse(readFileSync('vercel.json', 'utf8')) as { crons: Array<{ path: string }> };
    expect(crons.filter((cron) => cron.path === '/api/cron/settlement-retention'))
      .toEqual([{ path: '/api/cron/settlement-retention', schedule: '0 19 * * *' }]);
  });

  const call = (token?: string) => GET(new Request('https://x.test/api/cron/settlement-retention', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }));
  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'cron-test-secret');
    legacy('a', aged(DAY));
  });

  it('秘密が無い・違う・未設定なら 401 で、KV に触れない', async () => {
    expect((await call()).status).toBe(401);
    expect((await call('wrong')).status).toBe(401);
    vi.stubEnv('CRON_SECRET', '');
    expect((await call('cron-test-secret')).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('件数だけを返し、本番のログにも件数だけを残す', async () => {
    const record = vi.spyOn(logger, 'record').mockImplementation(() => {});
    const res = await call('cron-test-secret');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ dated: 1 });
    expect(record).toHaveBeenCalledWith('x402.settlement-retention', { dated: 1 });
  });

  it.each([
    ['LRANGE', () => new Response('{}', { status: 500 })],
    ['EVAL', () => new Response('{}', { status: 500 })],
    ['EVAL', () => Response.json({ result: null })],
    ['EVAL', () => Response.json({ result: -1 })],
  ])('%s の失敗・想定外の応答は成功と返さず 503 と warn にし、記録も一覧も残す', async (failing, respond) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const real = fakeUpstashFetch(store);
    vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof real>) =>
      String(args[1]?.body).startsWith(`["${failing}"`) ? respond() : real(...args)));
    const res = await call('cron-test-secret');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'retention_incomplete', dated: 0 });
    expect(warn).toHaveBeenCalledWith('x402.settlement-retention-incomplete', { dated: 0 });
    expect(store.keys().sort()).toEqual([settlementKey('a'), INDEX].sort());
  });
});
