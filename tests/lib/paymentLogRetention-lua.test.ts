// @vitest-environment node
// 支払いログの 90 日の期限 (PRUNE_PAYMENT_LOG) を本物の Lua で実行する。消した記録は元に戻せないので、
// 期限内の行・関係ない鍵に触れないことも、lib/kv.ts の実装ごと fake Upstash に繋いで確かめる。
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeRedisLuaEngine, createFakeRedisStore, fakeUpstashFetch, type FakeRedisStore } from '@/tests/_helpers/redisLua';
import { GET } from '@/app/api/cron/payment-log-retention/route';
import { logger } from '@/lib/logger';
import { PAYMENT_LOG_KV_KEY as KEY } from '@/lib/paymentLog';
import {
  PAYMENT_LOG_COPY_KEYS,
  PAYMENT_LOG_PRUNE_BATCH,
  prunePaymentLog as prune,
} from '@/lib/paymentLogRetention';

const NOW = Date.UTC(2026, 11, 28, 18, 40);
const DAY = 24 * 60 * 60 * 1000;
const row = (ageMs: number, id = '') => JSON.stringify({ serverTs: new Date(NOW - ageMs).toISOString(), id });
const prunePaymentLog = (now: number) => prune(now, { deadline: Number.POSITIVE_INFINITY });
let store: FakeRedisStore;

beforeEach(() => {
  store = createFakeRedisStore(NOW);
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

describe('PRUNE_PAYMENT_LOG (real Lua)', () => {
  it('90 日を 1 ms でも過ぎた行だけを落とし、ちょうど 90 日の行・新しい行・順番・TTL は変えない', async () => {
    const kept = [row(0), row(30 * DAY), row(90 * DAY)];
    store.lists.set(KEY, [...kept, row(90 * DAY + 1), row(200 * DAY)]);
    store.setTtl(KEY, 1234);
    expect(await prunePaymentLog(NOW)).toEqual({ complete: true, dropped: 2, copiesDeleted: 0 });
    expect(store.lists.get(KEY)).toEqual(kept);
    expect(store.getTtl(KEY)).toBe(1234);
    expect(await prunePaymentLog(NOW)).toEqual({ complete: true, dropped: 0, copiesDeleted: 0 });
  });

  it('全部が期限切れなら空になり、鍵が無くても失敗しない', async () => {
    store.lists.set(KEY, [row(91 * DAY), row(92 * DAY)]);
    expect((await prunePaymentLog(NOW)).dropped).toBe(2);
    expect(store.lists.has(KEY)).toBe(false);
    expect(await prunePaymentLog(NOW)).toEqual({ complete: true, dropped: 0, copiesDeleted: 0 });
  });

  it('保存の順が前後しても、期限内の行はどの位置にあっても残し、期限切れの行だけを落とす', async () => {
    const inside = [row(90 * DAY - 1, 'b'), row(90 * DAY, 'c')];
    store.lists.set(KEY, [row(DAY), row(90 * DAY + 1, 'a'), inside[0], row(90 * DAY + 2, 'd'), inside[1]]);
    expect((await prunePaymentLog(NOW)).dropped).toBe(2);
    expect(store.lists.get(KEY)).toEqual([row(DAY), ...inside]);
  });

  it('途中で切れた絵文字を含む行も、日時だけを読んで落とす', async () => {
    const cut = (ageMs: number) => JSON.stringify({ serverTs: new Date(NOW - ageMs).toISOString(), errorMessage: '😀'.slice(0, 1) });
    expect(cut(0)).toContain('\\ud83d');
    store.lists.set(KEY, [cut(DAY), cut(91 * DAY)]);
    expect((await prunePaymentLog(NOW)).dropped).toBe(1);
    expect(store.lists.get(KEY)).toEqual([cut(DAY)]);
  });

  it('先頭に受信の日時が無い行は消さない (本文の中の serverTs は見ない)', async () => {
    const odd = ['not json', '{"id":"no-ts"}', '{"serverTs":1}', '{"serverTs":"2020"}', '{"x":{"serverTs":"2020-01-01T00:00:00.000Z"}}', '{"id":"{\\"serverTs\\":\\"2020-01-01T00:00:00.000Z\\"}"}'];
    store.lists.set(KEY, [row(DAY), ...odd, row(91 * DAY)]);
    expect((await prunePaymentLog(NOW)).dropped).toBe(1);
    expect(store.lists.get(KEY)).toEqual([row(DAY), ...odd]);
  });

  it('1 回分より多い期限切れも、続けて最後まで落とす', async () => {
    const expired = Array.from({ length: PAYMENT_LOG_PRUNE_BATCH * 2 + 3 }, (_, i) => row(91 * DAY + i));
    // 途中に期限内の行が混ざっても、続きを見る。
    const late = row(90 * DAY - 1, 'late');
    store.lists.set(KEY, [row(DAY), ...expired.slice(0, 700), late, ...expired.slice(700)]);
    expect(await prunePaymentLog(NOW)).toEqual({ complete: true, dropped: expired.length, copiesDeleted: 0 });
    expect(store.lists.get(KEY)).toEqual([row(DAY), late]);
  });

  it('期限内の行が 1 回分以上続いても、その先の期限切れまで見る', async () => {
    const inside = Array.from({ length: PAYMENT_LOG_PRUNE_BATCH }, (_, i) => row(90 * DAY - i));
    store.lists.set(KEY, [row(90 * DAY + 1), ...inside]);
    expect(await prunePaymentLog(NOW)).toEqual({ complete: true, dropped: 1, copiesDeleted: 0 });
    expect(store.lists.get(KEY)).toEqual(inside);
  });

  it.each([null, 1, [0], ['0', '0']])('Lua の想定外の応答 %j は、見終えたことにしない', async (result) => {
    const real = fakeUpstashFetch(store);
    vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof real>) =>
      String(args[1]?.body).startsWith('["EVAL"') ? Response.json({ result }) : real(...args)));
    expect((await prunePaymentLog(NOW)).complete).toBe(false);
  });

  it('時間切れなら見終えたことにせず、消した分だけを返し、次の実行が続きから落とす', async () => {
    const expired = Array.from({ length: PAYMENT_LOG_PRUNE_BATCH + 1 }, (_, i) => row(91 * DAY + i));
    store.lists.set(KEY, expired);
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(100);
    expect(await prune(NOW, { deadline: 50 })).toEqual({ complete: false, dropped: PAYMENT_LOG_PRUNE_BATCH, copiesDeleted: 0 });
    vi.restoreAllMocks();
    expect(await prunePaymentLog(NOW)).toEqual({ complete: true, dropped: 1, copiesDeleted: 0 });
  });

  it('控えは 2026-09-03〜09-23 の 21 個だけを消し、前後の日・ほかの鍵には触れない', async () => {
    const days = ['03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22', '23'];
    const copies = days.map((day) => `openpay:payments:log:202609${day}`);
    expect(PAYMENT_LOG_COPY_KEYS).toEqual(copies);
    const others = [`${KEY}:20260902`, `${KEY}:20260924`, 'meter:2026-09:0xabc', 'billing:revenue'];
    for (const key of [...copies, ...others]) store.lists.set(key, [row(100 * DAY)]);
    expect(await prunePaymentLog(NOW)).toEqual({ complete: true, dropped: 0, copiesDeleted: 21 });
    expect([...store.lists.keys()].sort()).toEqual([...others].sort());
  });
});

describe('GET /api/cron/payment-log-retention', () => {
  it('毎日 1 回の cron として登録されている', () => {
    const { crons } = JSON.parse(readFileSync('vercel.json', 'utf8')) as { crons: Array<{ path: string }> };
    expect(crons.filter((cron) => cron.path === '/api/cron/payment-log-retention'))
      .toEqual([{ path: '/api/cron/payment-log-retention', schedule: '40 18 * * *' }]);
  });

  const call = (token?: string) => GET(new Request('https://x.test/api/cron/payment-log-retention', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }));
  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'cron-test-secret');
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    store.lists.set(KEY, [row(DAY), row(91 * DAY)]);
    store.lists.set(PAYMENT_LOG_COPY_KEYS[0], [row(110 * DAY)]);
  });

  it('秘密が無い・違う・未設定なら 401 で、何も消さない', async () => {
    expect((await call()).status).toBe(401);
    expect((await call('wrong')).status).toBe(401);
    vi.stubEnv('CRON_SECRET', '');
    expect((await call('cron-test-secret')).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('消した件数だけを返し、本番のログにも件数だけを残す', async () => {
    const record = vi.spyOn(logger, 'record').mockImplementation(() => {});
    const res = await call('cron-test-secret');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ dropped: 1, copiesDeleted: 1 });
    expect(record).toHaveBeenCalledWith('payment-log.retention', { dropped: 1, copiesDeleted: 1 });
    expect(store.lists.get(KEY)).toEqual([row(DAY)]);
  });

  it.each(['EVAL', 'DEL'])('%s の失敗は成功と返さず 503 と warn にし、もう一方は続ける', async (failing) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const real = fakeUpstashFetch(store);
    vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof real>) =>
      String(args[1]?.body).startsWith(`["${failing}"`) ? new Response('{}', { status: 500 }) : real(...args)));
    const counts = failing === 'EVAL' ? { dropped: 0, copiesDeleted: 1 } : { dropped: 1, copiesDeleted: 0 };
    const res = await call('cron-test-secret');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'retention_incomplete', ...counts });
    expect(warn).toHaveBeenCalledWith('payment-log.retention-incomplete', counts);
  });
});
