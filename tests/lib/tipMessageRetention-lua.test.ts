// @vitest-environment node
// チップのメッセージの 180 日の期限 (PRUNE_TIP_MESSAGES) を本物の Lua で実行する。消したメッセージは元に戻せないので、
// 期限内のメッセージ・関係ない鍵に触れないことも、lib/kv.ts の実装ごと fake Upstash に繋いで確かめる。
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeRedisLuaEngine, createFakeRedisStore, fakeUpstashFetch, type FakeRedisStore } from '@/tests/_helpers/redisLua';
import { GET } from '@/app/api/cron/tip-message-retention/route';
import { logger } from '@/lib/logger';
import { listTipMessages, storeTipMessage, tipMessageInboxKey } from '@/lib/tipMessages';
import { pruneTipMessages, TIP_MESSAGE_PRUNE_CONCURRENCY, TIP_MESSAGE_SCAN_COUNT } from '@/lib/tipMessageRetention';

const NOW = Date.UTC(2027, 1, 1, 18, 50);
const DAY = 24 * 60 * 60 * 1000;
const FROM = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const A = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const B = '0x9999999999999999999999999999999999999999';
const [BOX_A, BOX_B] = [tipMessageInboxKey(A), tipMessageInboxKey(B)];
const row = (ageMs: number, message = 'm') => JSON.stringify({ message, ts: NOW - ageMs });
const prune = (deadline = Number.POSITIVE_INFINITY) => pruneTipMessages(NOW, { deadline });
let store: FakeRedisStore;

/** 指定の要求だけ応答を差し替え、残りは fake Upstash へ流す。 */
function intercept(when: (body: string) => boolean, respond: () => Response) {
  const real = fakeUpstashFetch(store);
  vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof real>) =>
    when(String(args[1]?.body)) ? respond() : real(...args)));
}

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

describe('PRUNE_TIP_MESSAGES (real Lua)', () => {
  it('180 日を 1 ms でも過ぎたメッセージだけを消し、ちょうど 180 日・新しいもの・順番・TTL は変えない', async () => {
    const kept = [row(0), row(180 * DAY, 'edge'), row(DAY)];
    store.lists.set(BOX_A, [kept[0], row(180 * DAY + 1), kept[1], row(300 * DAY), kept[2]]);
    store.setTtl(BOX_A, 1234);
    expect(await prune()).toEqual({ complete: true, inboxes: 1, dropped: 2 });
    expect(store.lists.get(BOX_A)).toEqual(kept);
    expect(store.getTtl(BOX_A)).toBe(1234);
    expect(await prune()).toEqual({ complete: true, inboxes: 1, dropped: 0 });
  });

  it('本番の書き込みが作った行を読み、受信が続いて TTL が延びた受信箱でも、古いメッセージだけが消える', async () => {
    const send = (ts: number, tx: string) => storeTipMessage({
      from: FROM, to: A, amountWei: 10n ** 18n, chainId: 137, txHash: `0x${tx.repeat(32)}`, message: tx, ts,
    });
    expect(await send(NOW - 181 * DAY, 'aa')).toBe(true);
    expect(await send(NOW - DAY, 'bb')).toBe(true);
    expect(await prune()).toEqual({ complete: true, inboxes: 1, dropped: 1 });
    expect(store.lists.get(BOX_A)).toHaveLength(1);
    expect((await listTipMessages(A))!.map((m) => m.message)).toEqual(['bb']);
  });

  it('全部の受信箱を見て、全部が期限切れなら鍵ごと消え、tipmsg: 以外の鍵には触れない', async () => {
    store.lists.set(BOX_A, [row(181 * DAY)]);
    store.lists.set(BOX_B, [row(DAY), row(181 * DAY)]);
    store.lists.set('openpay:payments:log', [row(400 * DAY)]);
    store.lists.set('tipmsg:archive', [row(400 * DAY)]);
    expect(await prune()).toEqual({ complete: true, inboxes: 2, dropped: 2 });
    expect([...store.lists.keys()].sort()).toEqual(['openpay:payments:log', BOX_B, 'tipmsg:archive'].sort());
  });

  it('SCAN の 1 回に受信箱が無くても、一巡するまで続ける', async () => {
    for (let i = 0; i < TIP_MESSAGE_SCAN_COUNT * 2; i += 1) store.strings.set(`aaa:${i}`, '1');
    store.lists.set(BOX_A, [row(181 * DAY)]);
    expect(await prune()).toEqual({ complete: true, inboxes: 1, dropped: 1 });
    expect(store.commandLog.filter((c) => c === 'SCAN')).toHaveLength(3);
  });

  it('前のページで受信箱が鍵ごと消えても、後ろのページの受信箱まで見る', async () => {
    for (let i = 0; i < TIP_MESSAGE_SCAN_COUNT - 1; i += 1) store.strings.set(`aaa:${i}`, '1');
    store.lists.set(BOX_A, [row(181 * DAY)]);
    store.lists.set(BOX_B, [row(181 * DAY)]);
    expect(await prune()).toEqual({ complete: true, inboxes: 2, dropped: 2 });
    expect(store.lists.size).toBe(0);
  });

  it('受信箱が 1 つも無くても失敗しない', async () => {
    expect(await prune()).toEqual({ complete: true, inboxes: 0, dropped: 0 });
  });

  it('日時を読めない行は消さない', async () => {
    const odd = ['not json', '1', '{"message":"x"}', `{"ts":"${NOW - 400 * DAY}"}`, `{"x":{"ts":1}}`];
    store.lists.set(BOX_A, [...odd, row(181 * DAY)]);
    expect(await prune()).toEqual({ complete: true, inboxes: 1, dropped: 1 });
    expect(store.lists.get(BOX_A)).toEqual(odd);
  });

  it('1 つの受信箱の失敗でも残りは続け、見終えたことにはしない', async () => {
    store.lists.set(BOX_A, [row(181 * DAY)]);
    store.lists.set(BOX_B, [row(181 * DAY)]);
    intercept((body) => body.startsWith('["EVAL"') && body.includes(BOX_A), () => new Response('{}', { status: 500 }));
    expect(await prune()).toEqual({ complete: false, inboxes: 1, dropped: 1 });
    expect([...store.lists.keys()]).toEqual([BOX_A]);
  });

  it.each([null, '1', [1], 0.5])('Lua の想定外の応答 %j は、見終えたことにしない', async (result) => {
    store.lists.set(BOX_A, [row(181 * DAY)]);
    intercept((body) => body.startsWith('["EVAL"'), () => Response.json({ result }));
    expect(await prune()).toEqual({ complete: false, inboxes: 0, dropped: 0 });
  });

  it.each([null, [], ['0'], ['0', null], ['x', []], [0, []], [[0], []], ['0', [1]]])('SCAN の想定外の応答 %j は、一巡したことにしない', async (result) => {
    intercept((body) => body.startsWith('["SCAN"'), () => Response.json({ result }));
    expect((await prune()).complete).toBe(false);
  });

  it('SCAN の cursor は桁を落とさず、そのまま次の回へ渡す', async () => {
    const cursors: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      cursors.push((JSON.parse(String(init?.body)) as string[])[1]);
      return Response.json({ result: [cursors.length === 1 ? '18446744073709551615' : '0', []] });
    }));
    expect((await prune()).complete).toBe(true);
    expect(cursors).toEqual(['0', '18446744073709551615']);
  });

  it('1 組の受信箱は、前の応答を待たずに同時に見る', async () => {
    for (let i = 0; i < TIP_MESSAGE_PRUNE_CONCURRENCY + 1; i += 1) store.lists.set(`tipmsg:0x${i}`, [row(181 * DAY)]);
    const real = fakeUpstashFetch(store);
    let active = 0;
    let most = 0;
    vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof real>) => {
      active += 1;
      most = Math.max(most, active);
      const response = await real(...args);
      active -= 1;
      return response;
    }));
    expect((await prune()).complete).toBe(true);
    expect(most).toBe(TIP_MESSAGE_PRUNE_CONCURRENCY);
  });

  it('受信箱は決まった数ずつ見て、時間切れなら見終えたことにせず、次の実行が残りを消す', async () => {
    const boxes = Array.from({ length: TIP_MESSAGE_PRUNE_CONCURRENCY + 1 }, (_, i) => `tipmsg:0x${String(i).padStart(40, '0')}`);
    for (const box of boxes) store.lists.set(box, [row(DAY), row(181 * DAY)]);
    // 判定は SCAN の前 → 1 組目の前 → 2 組目の前。
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(100);
    const first = TIP_MESSAGE_PRUNE_CONCURRENCY;
    expect(await prune(50)).toEqual({ complete: false, inboxes: first, dropped: first });
    expect(await prune(100)).toEqual({ complete: false, inboxes: 0, dropped: 0 });
    expect(await prune()).toEqual({ complete: true, inboxes: boxes.length, dropped: 1 });
    for (const box of boxes) expect(store.lists.get(box)).toEqual([row(DAY)]);
  });
});

describe('GET /api/cron/tip-message-retention', () => {
  it('毎日 1 回の cron として登録されている', () => {
    const { crons } = JSON.parse(readFileSync('vercel.json', 'utf8')) as { crons: Array<{ path: string }> };
    expect(crons.filter((cron) => cron.path === '/api/cron/tip-message-retention'))
      .toEqual([{ path: '/api/cron/tip-message-retention', schedule: '50 18 * * *' }]);
  });

  const call = (token?: string) => GET(new Request('https://x.test/api/cron/tip-message-retention', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }));
  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'cron-test-secret');
    store.lists.set(BOX_A, [row(DAY), row(181 * DAY)]);
  });

  it('秘密が無い・違う・未設定なら 401 で、何も消さない', async () => {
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
    expect(await res.json()).toEqual({ inboxes: 1, dropped: 1 });
    expect(record).toHaveBeenCalledWith('tip-message.retention', { inboxes: 1, dropped: 1 });
    expect(store.lists.get(BOX_A)).toEqual([row(DAY)]);
  });

  it.each(['SCAN', 'EVAL'])('%s の失敗は成功と返さず 503 と warn にする', async (failing) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    intercept((body) => body.startsWith(`["${failing}"`), () => new Response('{}', { status: 500 }));
    const res = await call('cron-test-secret');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'retention_incomplete', inboxes: 0, dropped: 0 });
    expect(warn).toHaveBeenCalledWith('tip-message.retention-incomplete', { inboxes: 0, dropped: 0 });
  });
});
