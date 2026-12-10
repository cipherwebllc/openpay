// 監査 R2-H-01 の b: 毎時の再検証の締め切り (plans/x402-index-public-only.md §4)。時計 (Date と setTimeout) を偽にして、入口の KV が
// 遅い回・probe が返らない回・directory が終わらない回でも、公開待ちの 5 件は必ず始まり、切られるのは公開中だけ・directory は
// 予算の中で走るか飛ばすか・cursor は始めた公開中の直後へ進むことを確かめる。KV・probe・directory の IO だけを差し替え、
// route と純粋な関数 (mapWithDeadline・withCap・nextReverifyOffset・countStartedPublic) は本物を使う。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FirstPartyResource } from '@/lib/x402/firstParty';
import type { ReverifyCursor } from '@/lib/x402/reverify';

const io = vi.hoisted(() => ({
  cursor: { offset: 0 } as ReverifyCursor,
  externalIds: [] as string[],
  // 公開待ちの LIST (先頭 = LPUSH 側・回すのは末尾から)。
  pendingIds: [] as string[],
  firstParty: [] as FirstPartyResource[],
  // 入口の KV (cursor の読取) にかかる時間。
  entryMs: 0,
  // probe にかかる時間 (Infinity = 返らない)。
  probeMs: (_url: string): number => 1_000,
  directoryMs: 0,
  directoryWriteOk: true,
  // record を読んだ id と、その時刻 (run の開始から)。
  read: new Map<string, number>(),
  // 読んだときに走らせる処理 (同期・締め切りを跨がせる)。
  onRead: new Map<string, () => void>(),
  applied: [] as Array<{ id: string; verdict: string; authClass: string }>,
  firstPartyApplied: [] as Array<{ path: string; verdict: string; authClass: string }>,
  directoryWrites: 0,
  writes: [] as ReverifyCursor[],
  t0: 0,
  warn: [] as Array<[string, Record<string, unknown>]>,
  // 本番 (mainnet) か。false = テストネットのデプロイ (自社商品と directory を見に行かない・lib/x402/reverifyScope.ts)。
  mainnet: true,
}));

vi.mock('@/lib/x402/reverifyScope', () => ({
  get REVERIFY_MAINNET_TARGETS() {
    return io.mainnet;
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: () => {},
    warn: (event: string, data: Record<string, unknown>) => io.warn.push([event, data]),
    error: () => {},
  },
}));
// route は公式の対象の path → resource の表を import の時に作るので、表には 1 件を入れておき、選ぶ対象 (run の時に読む配列) は
// テストごとに空にする (公式の対象を確かめるテストだけが戻す)。
vi.mock('@/lib/x402/firstParty', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/x402/firstParty')>();
  io.firstParty.push(actual.FIRST_PARTY_RESOURCES[0]);
  return { ...actual, FIRST_PARTY_RESOURCES: io.firstParty };
});

const sleep = (ms: number) => (Number.isFinite(ms) ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : new Promise<void>(() => {}));

vi.mock('@/lib/directory/verification', () => ({
  probeDirectorySource: async () => {
    await sleep(io.directoryMs);
    return true;
  },
  writeDirectoryVerificationSnapshot: async () => {
    io.directoryWrites += 1;
    return io.directoryWriteOk;
  },
}));

vi.mock('@/lib/x402/reverify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/x402/reverify')>();
  const okProbe = { verdict: 'ok_402_openpay' as const, authClass: 'clear' as const };
  return {
    ...actual,
    acquireReverifyLock: async () => 'acquired' as const,
    releaseReverifyLock: async () => {},
    readReverifyCursor: async () => {
      await sleep(io.entryMs);
      return io.cursor;
    },
    writeReverifyCursor: async (cursor: ReverifyCursor) => {
      io.writes.push(cursor);
      return true;
    },
    listExternalReverifyIds: async () => io.externalIds,
    rotatePendingReverifyIds: async (n: number) => {
      const length = io.pendingIds.length;
      const ids: string[] = [];
      for (let i = 0; i < Math.min(n, length); i += 1) {
        const id = io.pendingIds.pop() as string;
        io.pendingIds.unshift(id);
        ids.push(id);
      }
      return { length, ids };
    },
    dropDeadReverifyId: async () => ({ ok: true as const, dropped: true }),
    readExternalReverifyTarget: async (id: string) => {
      io.read.set(id, Date.now() - io.t0);
      io.onRead.get(id)?.();
      const pendingFirst = id.startsWith('p');
      return {
        ok: true as const,
        resource: {
          id, merchant: '0x1111111111111111111111111111111111111111', url: `https://seller.example/api/${id}`,
          description: 'paid', priceJpyc: '1', category: 'api' as const, payTo: '0x1111111111111111111111111111111111111111',
          network: 'eip155:137', active: true, createdAt: 1,
          ...(pendingFirst ? { hidden: true, pendingFirstVerification: true } : {}),
        },
      };
    },
    probeForReverifyDetailed: async (url: string) => {
      await sleep(io.probeMs(url));
      return okProbe;
    },
    probeForPendingFirstVerification: async (url: string) => {
      await sleep(io.probeMs(url));
      return okProbe;
    },
    applyExternalReverify: async (id: string, _url: string, verdict: string, _at: string, _run: string, authClass: string) => {
      io.applied.push({ id, verdict, authClass });
      return { applied: true as const, failures: 0, authFailures: 0, hiddenBefore: false, hiddenAfter: false };
    },
    readFirstPartyVerification: async () => ({ ok: true as const, state: null }),
    applyFirstPartyReverify: async (path: string, _url: string, verdict: string, _at: string, _run: string, authClass: string) => {
      io.firstPartyApplied.push({ path, verdict, authClass });
      return { applied: true as const, failures: 0, authFailures: 0, hiddenBefore: false, hiddenAfter: false };
    },
  };
});

import {
  REVERIFY_CONCURRENCY, REVERIFY_PENDING_BATCH_LIMIT, REVERIFY_PROBE_CAP_MS, utcDateId,
} from '@/lib/x402/reverify';
import { GET } from '@/app/api/cron/reverify/route';

const T0 = Date.UTC(2026, 11, 5, 1, 0, 0);
const TODAY = utcDateId(new Date(T0));
const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`);
const publicRead = () => [...io.read.keys()].filter((id) => id.startsWith('e'));
const pendingRead = () => [...io.read.keys()].filter((id) => id.startsWith('p'));
const warned = (event: string) => io.warn.filter(([name]) => name === event).map(([, data]) => data);

// 1 run を流す。偽の時計を 1 秒ずつ進めて、route が返るまで待つ (最大 120 秒)。
async function runRoute(directoryDay = false) {
  io.cursor = { ...io.cursor, ...(directoryDay ? { directoryDate: '20261204' } : { directoryDate: TODAY }) };
  vi.setSystemTime(T0);
  io.t0 = T0;
  let done = false;
  const pending = GET(new Request('https://open-pay.jp/api/cron/reverify', { headers: { authorization: 'Bearer test' } }))
    .then((response) => {
      done = true;
      return response;
    });
  for (let i = 0; i < 120 && !done; i += 1) await vi.advanceTimersByTimeAsync(1_000);
  expect(done).toBe(true);
  const response = await pending;
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, elapsedMs: Date.now() - T0 };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  io.cursor = { offset: 0 };
  io.externalIds = ids('e', 30);
  io.pendingIds = ids('p', 5).reverse(); // 末尾が p00 = 最初に回る
  io.firstParty.splice(0);
  io.entryMs = 0;
  io.probeMs = () => 1_000;
  io.directoryMs = 0;
  io.directoryWriteOk = true;
  io.read = new Map();
  io.onRead = new Map();
  io.applied = [];
  io.firstPartyApplied = [];
  io.directoryWrites = 0;
  io.writes = [];
  io.warn = [];
  io.mainnet = true;
  vi.stubEnv('CRON_SECRET', 'test');
  vi.stubEnv('ALERT_WEBHOOK_URL', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('定数', () => {
  it('公開待ちの枠は同時実行の数以下 (公開待ちは最初の波に全部入る)', () => {
    expect(REVERIFY_PENDING_BATCH_LIMIT).toBeLessThanOrEqual(REVERIFY_CONCURRENCY);
    expect(REVERIFY_PROBE_CAP_MS).toBe(11_000);
  });
});

describe('入口の KV が遅い回でも、公開待ちの 5 件は全部始まり、切られるのは公開中だけ', () => {
  it('ふだんの日・入口 25 秒・probe 6 秒: 公開中は 38 秒までに始めた 10 件・cursor は 10', async () => {
    io.entryMs = 25_000;
    io.probeMs = () => 6_000;
    const { status, body } = await runRoute();
    expect(status).toBe(200);
    expect(pendingRead()).toEqual(ids('p', 5));
    expect(publicRead()).toEqual(ids('e', 10));
    expect(Math.max(...publicRead().map((id) => io.read.get(id)!))).toBeLessThan(38_000);
    expect(body).toMatchObject({
      pending: { length: 5, selected: 5 },
      deadline: { cutPublic: 10, directorySkipped: false, directoryIncomplete: false },
    });
    expect(io.writes.at(-1)).toMatchObject({ offset: 10 });
    expect(warned('x402.reverify.deadline_cut')).toEqual([expect.objectContaining({ cutPublic: 10, directorySkipped: false })]);
  });

  it('ふだんの日・入口 39 秒: 公開中は 1 件も始めず、公開待ちの 5 件は始める・cursor は動かない', async () => {
    io.entryMs = 39_000;
    io.cursor = { offset: 7 };
    const { status, body } = await runRoute();
    expect(status).toBe(200);
    expect(pendingRead()).toEqual(ids('p', 5));
    expect(publicRead()).toEqual([]);
    expect(body).toMatchObject({ deadline: { cutPublic: 20 } });
    expect(io.writes.at(-1)).toMatchObject({ offset: 7 });
  });

  it('directory の日・入口 25 秒: 締め切り 23 秒なので公開中は始めない・公開待ちは始める・directory は走る (31 + 15 ≤ 50)', async () => {
    io.entryMs = 25_000;
    io.probeMs = () => 6_000;
    const { status, body } = await runRoute(true);
    expect(status).toBe(200);
    expect(pendingRead()).toEqual(ids('p', 5));
    expect(publicRead()).toEqual([]);
    expect(body).toMatchObject({
      directory: { ran: true, checked: 36 },
      deadline: { cutPublic: 20, directorySkipped: false },
    });
    expect(io.writes.at(-1)).toMatchObject({ offset: 0, directoryDate: TODAY });
  });

  it('worker 0 と worker 1 の間で締め切りを跨いでも、公開待ちの 5 件は全部始まる (始めるかどうかは pool で決める)', async () => {
    io.onRead.set('p00', () => vi.setSystemTime(Date.now() + 40_000));
    const { status, body } = await runRoute();
    expect(status).toBe(200);
    expect(pendingRead()).toEqual(ids('p', 5));
    expect(publicRead()).toEqual([]);
    expect(body).toMatchObject({ deadline: { cutPublic: 20 } });
  });

  it.each([
    ['ふだんの日', false, 15, false],
    ['directory の日', true, 10, true],
  ] as const)('%s・probe が全部 12 秒 (11 秒で切る): 公開待ちの 5 件は始まり、公開中は締め切りまでの波だけ', async (
    _name, directoryDay, startedPublic, directoryRan,
  ) => {
    io.probeMs = () => 12_000;
    const { status, body } = await runRoute(directoryDay);
    expect(status).toBe(200);
    expect(pendingRead()).toEqual(ids('p', 5));
    expect(publicRead()).toHaveLength(startedPublic);
    expect(io.applied.every((a) => a.verdict === 'transient' && a.authClass === 'neutral')).toBe(true);
    expect(body).toMatchObject({ deadline: { cutPublic: 20 - startedPublic } });
    if (directoryDay) expect(body).toMatchObject({ directory: { ran: directoryRan } });
    expect(io.writes.at(-1)).toMatchObject({ offset: startedPublic });
  });
});

describe('probe の上限 (11 秒・DNS を含む)', () => {
  it('公式の対象の probe が返らなくても 11 秒で切れ、fetch の失敗と同じ transient で書く', async () => {
    const actual = await vi.importActual<typeof import('@/lib/x402/firstParty')>('@/lib/x402/firstParty');
    io.firstParty.push(actual.FIRST_PARTY_RESOURCES[0]);
    io.externalIds = [];
    io.pendingIds = [];
    io.probeMs = () => Infinity;
    const { status, elapsedMs } = await runRoute();
    expect(status).toBe(200);
    expect(io.firstPartyApplied).toEqual([
      { path: actual.FIRST_PARTY_RESOURCES[0].path, verdict: 'transient', authClass: 'neutral' },
    ]);
    expect(elapsedMs).toBeGreaterThanOrEqual(11_000);
    expect(elapsedMs).toBeLessThan(13_000);
  });

  it('外部の掲載 (公開待ち・公開中) の probe が返らなくても 11 秒で切れる', async () => {
    io.externalIds = ['e00'];
    io.pendingIds = ['p00'];
    io.probeMs = () => Infinity;
    const { status, elapsedMs } = await runRoute();
    expect(status).toBe(200);
    expect(io.applied).toEqual(expect.arrayContaining([
      { id: 'p00', verdict: 'transient', authClass: 'neutral' },
      { id: 'e00', verdict: 'transient', authClass: 'neutral' },
    ]));
    expect(elapsedMs).toBeLessThan(13_000);
  });
});

describe('directory の予算 (15 秒)', () => {
  it('締め切りぎりぎり (22.9 秒) に始めた 11 秒の probe の後でも directory が走る (33.9 + 15 ≤ 50)', async () => {
    io.entryMs = 22_900;
    io.pendingIds = [];
    io.probeMs = () => Infinity;
    const { status, body } = await runRoute(true);
    expect(status).toBe(200);
    expect(publicRead()).toHaveLength(5);
    expect(body).toMatchObject({ directory: { ran: true }, deadline: { directorySkipped: false } });
  });

  it('directory を始めると 50 秒を超える回は飛ばす (snapshot も directoryDate も進めない・deadline_cut を出す)', async () => {
    io.entryMs = 25_000;
    io.externalIds = [];
    io.probeMs = () => Infinity; // 公開待ちの probe が 11 秒で切れる = 36 秒 → 36 + 15 > 50
    const { status, body } = await runRoute(true);
    expect(status).toBe(200);
    expect(io.directoryWrites).toBe(0);
    expect(body).toMatchObject({
      directory: { ran: false, checked: 0 },
      deadline: { directorySkipped: true, cutPublic: 0 },
    });
    expect(io.writes.at(-1)).toMatchObject({ directoryDate: '20261204' });
    expect(warned('x402.reverify.deadline_cut')).toEqual([expect.objectContaining({ directorySkipped: true })]);
  });

  it('directory が 15 秒で終わらない回は保存せず、summary は全部 0・ran: false・503 にしない', async () => {
    io.externalIds = [];
    io.pendingIds = [];
    io.directoryMs = Infinity; // 1 件 3 秒で切れる → 12 秒までに 20 件しか始められない
    const { status, body } = await runRoute(true);
    expect(status).toBe(200);
    expect(io.directoryWrites).toBe(0);
    expect(body).toMatchObject({
      directory: { ran: false, checked: 0, ok: 0, failed: 0, unknown: 0 },
      deadline: { directoryIncomplete: true, directorySkipped: false },
    });
    expect(warned('x402.reverify.directory_incomplete')).toEqual([expect.objectContaining({ started: 20, total: 36 })]);
    expect(io.writes.at(-1)).toMatchObject({ directoryDate: '20261204' });
    expect(warned('x402.reverify.deadline_cut')).toEqual([]);
  });

  it('snapshot の書込の失敗は今までどおり 503 (応答に pending と deadline も出る)', async () => {
    io.directoryWriteOk = false;
    const { status, body } = await runRoute(true);
    expect(status).toBe(503);
    expect(body).toMatchObject({
      pending: { length: 5, selected: 5 },
      deadline: { cutPublic: 0, directorySkipped: false, directoryIncomplete: false },
    });
  });
});

describe('テストネットのデプロイ (REVERIFY_MAINNET_TARGETS が false・testnet.open-pay.jp)', () => {
  it('自社商品 (本番の origin) も directory (第三者のサイト) も見に行かず、出品者の掲載は今までどおり確かめる', async () => {
    const actual = await vi.importActual<typeof import('@/lib/x402/firstParty')>('@/lib/x402/firstParty');
    io.firstParty.push(actual.FIRST_PARTY_RESOURCES[0]);
    // 外部の掲載 3 件 + 自社商品 1 件 = 1 回の枠 (20) に全部入る (対照のテストと同じ条件)。
    io.externalIds = ids('e', 3);
    io.mainnet = false;
    const probed: string[] = [];
    io.probeMs = (url) => {
      probed.push(url);
      return 1_000;
    };
    const { status, body } = await runRoute(true);
    expect(status).toBe(200);
    expect(io.firstPartyApplied).toEqual([]);
    expect(probed.some((url) => new URL(url).host === 'open-pay.jp')).toBe(false);
    expect(io.directoryWrites).toBe(0);
    expect(body).toMatchObject({ directory: { ran: false }, deadline: { cutPublic: 0, directorySkipped: false } });
    expect(pendingRead()).toEqual(ids('p', 5));
    expect(publicRead()).toEqual(ids('e', 3));
    // directory の日付は前の値のまま (飛ばしたのではなく、対象にしない)。
    expect(io.writes.at(-1)).toMatchObject({ directoryDate: '20261204' });
    expect(warned('x402.reverify.deadline_cut')).toEqual([]);
  });

  it('本番 (mainnet) では同じ条件で自社商品と directory を見に行く (上のテストの対照)', async () => {
    const actual = await vi.importActual<typeof import('@/lib/x402/firstParty')>('@/lib/x402/firstParty');
    io.firstParty.push(actual.FIRST_PARTY_RESOURCES[0]);
    io.externalIds = ids('e', 3);
    const { status, body } = await runRoute(true);
    expect(status).toBe(200);
    expect(io.firstPartyApplied).toEqual([expect.objectContaining({ path: actual.FIRST_PARTY_RESOURCES[0].path })]);
    expect(io.directoryWrites).toBe(1);
    expect(body).toMatchObject({ directory: { ran: true } });
    expect(io.writes.at(-1)).toMatchObject({ directoryDate: TODAY });
  });
});

describe('deadline_cut の warn の条件', () => {
  it('何も切らず directory も飛ばさない回は出さない', async () => {
    const { status, body } = await runRoute(true);
    expect(status).toBe(200);
    expect(body).toMatchObject({ deadline: { cutPublic: 0, directorySkipped: false } });
    expect(warned('x402.reverify.deadline_cut')).toEqual([]);
    expect(io.writes.at(-1)).toMatchObject({ offset: 20, directoryDate: TODAY });
  });
});
