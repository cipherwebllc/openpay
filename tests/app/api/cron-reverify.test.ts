import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReverifyCursor } from '@/lib/x402/reverify';

// cron の IO (KV / probe / directory) だけを差し替え、cursor 前進の判断を検証する。
// 純関数 (selectReverifyBatch / mapWithDeadline / orderReverifyTargets / utc*) は本物を使う。
const io = vi.hoisted(() => ({
  cursor: { offset: 0 } as ReverifyCursor | null,
  externalIds: ['r0'] as string[] | null,
  // 公開待ちの LIST (先頭 = LPUSH 側)。null = rotation が失敗する。rotation の mock は本物の Lua と同じく、末尾から 1 件ずつ
  // 先頭へ回す。
  pendingIds: [] as string[] | null,
  rotations: 0,
  // 削除済みの掃除 (dropDeadReverifyId) を呼んだ id。
  dropped: [] as string[],
  // record の読取が失敗する id (null なら targetStorageError が全部の id に効く)。
  failIds: null as Set<string> | null,
  // この run で record を読んだ id (読んだ順ではなく、選ばれた対象の集合として使う)。
  read: [] as string[],
  writes: [] as ReverifyCursor[],
  writeOk: true,
  targetStorageError: true,
  directoryWriteOk: true,
}));

const logs = vi.hoisted(() => ({ warn: [] as Array<[string, unknown]> }));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: () => {},
    warn: (event: string, data: unknown) => logs.warn.push([event, data]),
    error: () => {},
  },
}));

vi.mock('@/lib/x402/firstParty', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/firstParty')>()),
  FIRST_PARTY_RESOURCES: [],
}));

// 本番 (mainnet) の再検証 (自社商品と directory も見に行く) を確かめる。テストネットの動きは cron-reverify-deadline.test.ts。
vi.mock('@/lib/x402/reverifyScope', () => ({ REVERIFY_MAINNET_TARGETS: true }));
vi.mock('@/lib/directory/verification', () => ({
  probeDirectorySource: async () => true,
  writeDirectoryVerificationSnapshot: async () => io.directoryWriteOk,
}));

vi.mock('@/lib/x402/reverify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/x402/reverify')>();
  return {
    ...actual,
    acquireReverifyLock: async () => 'acquired' as const,
    releaseReverifyLock: async () => {},
    readReverifyCursor: async () => io.cursor,
    writeReverifyCursor: async (cursor: ReverifyCursor) => {
      io.writes.push(cursor);
      return io.writeOk;
    },
    listExternalReverifyIds: async () => io.externalIds,
    rotatePendingReverifyIds: async (n: number) => {
      io.rotations += 1;
      if (io.pendingIds === null) return null;
      const length = io.pendingIds.length;
      const ids: string[] = [];
      for (let i = 0; i < Math.min(n, length); i += 1) {
        const id = io.pendingIds.pop() as string;
        io.pendingIds.unshift(id);
        ids.push(id);
      }
      return { length, ids };
    },
    dropDeadReverifyId: async (id: string) => {
      io.dropped.push(id);
      return { ok: true as const, dropped: true };
    },
    // storage エラー枝: record 取得が失敗し続ける 1 件を再現する。
    readExternalReverifyTarget: async (id: string) => {
      io.read.push(id);
      return (io.failIds ? io.failIds.has(id) : io.targetStorageError)
        ? { ok: false as const, detail: 'http_error 500 ERR simulated' }
        : { ok: true as const, resource: null };
    },
    probeForReverifyDetailed: async () => ({
      verdict: 'ok_402_openpay' as const,
      authClass: 'clear' as const,
    }),
  };
});

async function load() {
  return import('@/app/api/cron/reverify/route');
}

function request(token?: string): Request {
  return new Request('https://open-pay.jp/api/cron/reverify', {
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.useRealTimers();
  io.pendingIds = [];
  io.rotations = 0;
  io.dropped = [];
  io.failIds = null;
  io.read = [];
});

describe('GET /api/cron/reverify auth', () => {
  it('CRON_SECRET 未設定は bearer の有無にかかわらず401', async () => {
    vi.stubEnv('CRON_SECRET', '');
    const route = await load();
    expect((await route.GET(request())).status).toBe(401);
    expect((await route.GET(request('guess'))).status).toBe(401);
  });

  it('CRON_SECRET 不一致は401', async () => {
    vi.stubEnv('CRON_SECRET', 'correct-secret');
    const route = await load();
    const response = await route.GET(request('wrong-secret'));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
  });
});

// B12: storage エラー中は cursor を進めない設計が、同じ offset で恒常的に失敗する record が
// 1 件あると「cursor 永久凍結 = その先の record が二度と再検証されない」に化けていた。
// 3 回連続で同じ offset が失敗したら warn を出して quarantine し、巡回を再開する。
describe('GET /api/cron/reverify cursor quarantine', () => {
  beforeEach(() => {
    io.cursor = { offset: 0, storageErrorStreak: 0 };
    io.externalIds = Array.from({ length: 40 }, (_, i) => `r${i}`);
    io.writes = [];
    io.writeOk = true;
    io.targetStorageError = true;
    logs.warn = [];
    vi.stubEnv('CRON_SECRET', 'secret');
    vi.stubEnv('ALERT_WEBHOOK_URL', '');
  });

  it('storage エラー 1〜2 回目は offset を据え置き streak だけ進める', async () => {
    const route = await load();

    const first = await route.GET(request('secret'));
    expect(first.status).toBe(503);
    expect(io.writes.at(-1)).toMatchObject({
      offset: 0,
      storageErrorStreak: 1,
    });

    io.cursor = io.writes.at(-1) ?? null;
    expect((await route.GET(request('secret'))).status).toBe(503);
    expect(io.writes.at(-1)).toMatchObject({
      offset: 0,
      storageErrorStreak: 2,
    });
    // 1〜2 回目は quarantine しない (storage 失敗の内訳 warn は毎回出る)。
    expect(logs.warn.map(([event]) => event)).toEqual([
      'x402.reverify.storage_error',
      'x402.reverify.storage_error',
    ]);
  });

  it('3 回目の連続失敗で warn を出し batch を quarantine して cursor を進める', async () => {
    io.cursor = { offset: 0, storageErrorStreak: 2 };
    const route = await load();

    const response = await route.GET(request('secret'));

    // 応答は従来どおり 503 (取りこぼしを成功と偽らない)。
    expect(response.status).toBe(503);
    const quarantined = io.writes.at(-1) as ReverifyCursor;
    expect(quarantined.offset).toBe(25);
    expect(quarantined.storageErrorStreak).toBeUndefined();
    expect(logs.warn).toContainEqual([
      'x402.reverify.cursor_quarantined',
      expect.objectContaining({ offset: 0, nextOffset: 25, streak: 3 }),
    ]);
  });

  // 2026-09-06: 3 日間 503 が続いたのに「どの対象の・どの段階の KV 操作が失敗したか」が
  // 応答にもログにも無く原因を特定できなかった。503 応答 (GitHub Actions の cron ログに
  // 出る) と warn の両方に内訳を残す。
  it('503 応答と warn に storage 失敗の内訳 (対象・段階・KV の文言) を載せる', async () => {
    io.cursor = { offset: 0 };
    io.externalIds = ['r0'];
    const route = await load();

    const response = await route.GET(request('secret'));

    expect(response.status).toBe(503);
    const body = (await response.json()) as { storageFailures: unknown; kv: unknown };
    expect(body.storageFailures).toEqual([
      { target: 'external:r0', stage: 'read', detail: 'http_error 500 ERR simulated' },
    ]);
    // 接続先の診断 (ホスト名 + 採用 env 名)。この test では KV env 未設定なので null。
    expect(body.kv).toEqual({ host: null, source: null });
    expect(logs.warn).toContainEqual([
      'x402.reverify.storage_error',
      expect.objectContaining({
        failures: [
          { target: 'external:r0', stage: 'read', detail: 'http_error 500 ERR simulated' },
        ],
      }),
    ]);
  });

  it('途中で成功が挟まれば streak は 0 に戻る', async () => {
    io.cursor = { offset: 0, storageErrorStreak: 2 };
    io.targetStorageError = false; // この run は storage エラー無し
    const route = await load();

    const response = await route.GET(request('secret'));

    expect(response.status).toBe(200);
    const saved = io.writes.at(-1) as ReverifyCursor;
    expect(saved.offset).toBe(25);
    expect(saved.storageErrorStreak).toBeUndefined();
    expect(logs.warn).toHaveLength(0);

    // 成功で streak が消えたので、次の失敗は 1 からやり直し (即 quarantine しない)。
    io.cursor = saved;
    io.targetStorageError = true;
    expect((await route.GET(request('secret'))).status).toBe(503);
    expect(io.writes.at(-1)).toMatchObject({ storageErrorStreak: 1 });
    // storage 失敗の内訳 warn は出るが、quarantine の warn は出ない。
    expect(logs.warn.map(([event]) => event)).toEqual(['x402.reverify.storage_error']);
  });
});

// 本番設定の検証は /api/cron/reverify-status で cursor の lastOkAt を読み、起動元 (Vercel Cron / GitHub) を
// 問わず再検証が storage エラーなしで動いているかを見る。lastOkAt = storage エラーの無かった batch の開始時刻
// (cursor の保存が反映されたもの)。storage エラーの run は直前の値を引き継ぐ。
describe('GET /api/cron/reverify lastOkAt (storage エラーの無かった最後の batch の時刻)', () => {
  const PREVIOUS = '2026-10-30T00:00:00.000Z';

  beforeEach(() => {
    io.externalIds = ['r0'];
    io.writes = [];
    io.writeOk = true;
    io.directoryWriteOk = true;
    logs.warn = [];
    vi.stubEnv('CRON_SECRET', 'secret');
    vi.stubEnv('ALERT_WEBHOOK_URL', '');
  });

  it('storage エラーの無い run (200) は lastOkAt をその run の時刻に進める', async () => {
    io.cursor = { offset: 0, lastOkAt: PREVIOUS };
    io.targetStorageError = false;
    const route = await load();

    const before = Date.now();
    const response = await route.GET(request('secret'));
    const after = Date.now();

    expect(response.status).toBe(200);
    const lastOkAt = Date.parse((io.writes.at(-1) as ReverifyCursor).lastOkAt ?? '');
    expect(lastOkAt).toBeGreaterThanOrEqual(before);
    expect(lastOkAt).toBeLessThanOrEqual(after);
  });

  it('storage エラーの run (503) は進めず、直前の値を引き継ぐ (quarantine で cursor を進める回も)', async () => {
    io.targetStorageError = true;
    io.externalIds = Array.from({ length: 40 }, (_, i) => `r${i}`);
    io.cursor = { offset: 0, storageErrorStreak: 0, lastOkAt: PREVIOUS };
    let route = await load();
    expect((await route.GET(request('secret'))).status).toBe(503);
    expect(io.writes.at(-1)).toMatchObject({ offset: 0, storageErrorStreak: 1, lastOkAt: PREVIOUS });

    vi.resetModules();
    io.cursor = { offset: 0, storageErrorStreak: 2, lastOkAt: PREVIOUS };
    route = await load();
    expect((await route.GET(request('secret'))).status).toBe(503);
    const quarantined = io.writes.at(-1) as ReverifyCursor;
    expect(quarantined).toMatchObject({ offset: 25, lastOkAt: PREVIOUS });
    expect(quarantined.storageErrorStreak).toBeUndefined();
  });

  it('まだ 1 度も正常な batch が無ければ、storage エラーの run は lastOkAt を作らない', async () => {
    io.targetStorageError = true;
    io.cursor = { offset: 0 };
    const route = await load();
    expect((await route.GET(request('secret'))).status).toBe(503);
    expect(io.writes.at(-1)).not.toHaveProperty('lastOkAt');
  });

  // cursor の SET が Redis に反映されたのに応答 (ack) だけ失敗した run は 503 を返すが、反映された cursor には
  // この run の lastOkAt が入っている。lastOkAt は「200 を返した run」ではなく「batch が storage エラーなしで
  // 動いた」心拍なので、これは仕様 (鮮度の検査が見たいのは batch が動いたか)。
  it('cursor の書き込みの ack だけ失敗した run は 503 だが、反映された cursor の lastOkAt はこの run の時刻', async () => {
    io.targetStorageError = false;
    io.writeOk = false; // 書き込みは io.writes に残る (= Redis に反映された) が、ack は失敗として返る。
    io.cursor = { offset: 0, lastOkAt: PREVIOUS };
    const route = await load();

    const before = Date.now();
    const response = await route.GET(request('secret'));
    const after = Date.now();

    expect(response.status).toBe(503);
    const body = (await response.json()) as { storageFailures: unknown };
    expect(body.storageFailures).toEqual([{ target: 'cursor', stage: 'write', detail: null }]);
    const committed = Date.parse((io.writes.at(-1) as ReverifyCursor).lastOkAt ?? '');
    expect(committed).toBeGreaterThanOrEqual(before);
    expect(committed).toBeLessThanOrEqual(after);
  });

  it('directory の snapshot の保存に失敗した run は 503・cursor を進めず、lastOkAt と directoryDate を引き継ぐ', async () => {
    io.targetStorageError = false;
    io.directoryWriteOk = false;
    io.externalIds = Array.from({ length: 40 }, (_, i) => `r${i}`);
    io.cursor = { offset: 0, directoryDate: '2000-01-01', lastOkAt: PREVIOUS };
    const route = await load();

    const response = await route.GET(request('secret'));

    expect(response.status).toBe(503);
    const body = (await response.json()) as { storageFailures: unknown };
    expect(body.storageFailures).toEqual([{ target: 'directory-snapshot', stage: 'write', detail: null }]);
    expect(io.writes.at(-1)).toEqual({
      offset: 0,
      directoryDate: '2000-01-01',
      storageErrorStreak: 1,
      lastOkAt: PREVIOUS,
    });
  });
});

// 監査 R2-H-01 の b: 公開待ちの LIST (hidden の掲載) は、末尾から 5 件ずつ先頭へ回して、公開中の掲載 (index と公式) と別の枠で
// 確かめる。
describe('GET /api/cron/reverify 公開待ちの LIST の枠', () => {
  const INDEX = Array.from({ length: 40 }, (_, i) => `r${i}`);

  beforeEach(() => {
    io.cursor = { offset: 0, storageErrorStreak: 0 };
    io.externalIds = [...INDEX];
    io.pendingIds = [];
    io.rotations = 0;
    io.dropped = [];
    io.failIds = new Set();
    io.read = [];
    io.writes = [];
    io.writeOk = true;
    io.directoryWriteOk = true;
    logs.warn = [];
    vi.stubEnv('CRON_SECRET', 'secret');
    vi.stubEnv('ALERT_WEBHOOK_URL', '');
  });

  it('公開待ちが 0 件なら、公開中の選び方と cursor は今までと同じ (25 件・次は 25)', async () => {
    const route = await load();
    const response = await route.GET(request('secret'));
    expect(response.status).toBe(200);
    expect(io.read).toEqual(INDEX.slice(0, 25));
    expect(io.writes.at(-1)).toMatchObject({ offset: 25 });
    expect(await response.json()).toMatchObject({
      pending: { length: 0, selected: 0 },
      deadline: { cutPublic: 0, directorySkipped: false, directoryIncomplete: false },
    });
  });

  it('公開待ちが 3 件なら、3 件ぜんぶと公開中 22 件 (合計 25・公開中の cursor は 22 進む)・公開待ちを先に確かめる', async () => {
    io.pendingIds = ['p0', 'p1', 'p2'];
    const route = await load();
    const response = await route.GET(request('secret'));
    expect(response.status).toBe(200);
    expect(io.read).toHaveLength(25);
    // 末尾 (いちばん長く待った id) から回した順に、公開中より先に始める。
    expect(io.read.slice(0, 3)).toEqual(['p2', 'p1', 'p0']);
    expect(io.read.slice(3)).toEqual(INDEX.slice(0, 22));
    expect(io.writes.at(-1)).toMatchObject({ offset: 22 });
    expect(await response.json()).toMatchObject({ pending: { length: 3, selected: 3 } });
  });

  it.each([5, 6, 500])('公開待ちが %i 件でも、選ぶのは 5 件まで・公開中は 20 件 (合計 25)', async (count) => {
    io.pendingIds = Array.from({ length: count }, (_, i) => `p${i}`);
    const route = await load();
    const response = await route.GET(request('secret'));
    expect(response.status).toBe(200);
    expect(io.read).toHaveLength(25);
    expect(io.read.filter((id) => id.startsWith('r'))).toEqual(INDEX.slice(0, 20));
    expect(io.read.filter((id) => id.startsWith('p'))).toHaveLength(5);
    expect(io.writes.at(-1)).toMatchObject({ offset: 20 });
    expect(await response.json()).toMatchObject({ pending: { length: count, selected: 5 } });
  });

  it('公開待ちは末尾から 5 件ずつ回り、偏らずに回る (12 件なら 12 run で 5 回ずつ・保存する cursor に公開待ちの位置は持たない)', async () => {
    io.pendingIds = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const route = await load();
    const seen: string[][] = [];
    for (let run = 0; run < 12; run += 1) {
      io.read = [];
      io.cursor = { offset: 0 };
      expect((await route.GET(request('secret'))).status).toBe(200);
      seen.push(io.read.filter((id) => id.startsWith('p')));
    }
    expect(seen[0]).toEqual(['p11', 'p10', 'p9', 'p8', 'p7']);
    expect(seen[1]).toEqual(['p6', 'p5', 'p4', 'p3', 'p2']);
    expect(seen[2]).toEqual(['p1', 'p0', 'p11', 'p10', 'p9']);
    // 12 run (= 60 件分) で、12 件それぞれがちょうど 5 回。
    const counts = new Map<string, number>();
    for (const id of seen.flat()) counts.set(id, (counts.get(id) ?? 0) + 1);
    expect([...counts.values()]).toEqual(Array.from({ length: 12 }, () => 5));
    expect(io.writes.every((cursor) => Object.keys(cursor).every((key) => !key.toLowerCase().includes('pending')))).toBe(true);
  });

  it('index にもある id (両方の LIST にいる古い版の跡) は 1 回だけ確かめ、warn に件数を出す', async () => {
    io.externalIds = ['r0', 'r1'];
    io.pendingIds = ['r1', 'p0', 'r0'];
    const route = await load();
    expect((await route.GET(request('secret'))).status).toBe(200);
    expect([...io.read].sort()).toEqual(['p0', 'r0', 'r1']);
    expect(logs.warn).toContainEqual(['x402.reverify.list_overlap', expect.objectContaining({ count: 2 })]);
  });

  it('record が無い id は、公開待ちの LIST から回した id (重なりを含む) だけ両方の LIST から消す (index だけの id は消さない)', async () => {
    io.externalIds = ['r0', 'r1', 'r2'];
    io.pendingIds = ['p0', 'r1'];
    const route = await load();
    expect((await route.GET(request('secret'))).status).toBe(200);
    expect([...io.dropped].sort()).toEqual(['p0', 'r1']);
  });

  it('公開待ちの LIST だけが読めない回は、公開中の 25 件を今までどおり確かめて cursor を進め、503 と warn に出す (lastOkAt は進めない)', async () => {
    const PREVIOUS = '2026-10-30T00:00:00.000Z';
    io.cursor = { offset: 0, storageErrorStreak: 0, lastOkAt: PREVIOUS };
    io.pendingIds = null;
    const route = await load();

    const response = await route.GET(request('secret'));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: 'storage_unavailable',
      storageFailures: [{ target: 'pending-list', stage: 'read', detail: null }],
    });
    expect(io.read).toEqual(INDEX.slice(0, 25));
    const written = io.writes.at(-1) as ReverifyCursor;
    expect(written.offset).toBe(25);
    expect(written.storageErrorStreak).toBeUndefined();
    expect(written.lastOkAt).toBe(PREVIOUS);
    expect(logs.warn.map(([event]) => event)).toEqual(['x402.reverify.storage_error']);
  });

  it('index の LIST が読めない回は、今までどおり何も確かめずに 503 (cursor も書かない・公開待ちも回さない)', async () => {
    io.externalIds = null;
    io.pendingIds = ['p0'];
    const route = await load();
    const response = await route.GET(request('secret'));
    expect(response.status).toBe(503);
    expect(io.read).toEqual([]);
    expect(io.writes).toEqual([]);
    // 回してから 503 で返ると、回した id が確かめられないまま 1 周待つ。
    expect(io.rotations).toBe(0);
  });

  it('公開待ちの 1 件だけの storage エラーは 503 と warn に出すが、公開中の cursor は進め、連続失敗に数えない (lastOkAt は進めない)', async () => {
    const PREVIOUS = '2026-10-30T00:00:00.000Z';
    io.cursor = { offset: 0, storageErrorStreak: 0, lastOkAt: PREVIOUS };
    io.pendingIds = ['p0'];
    io.failIds = new Set(['p0']);
    const route = await load();

    for (let i = 0; i < 4; i += 1) {
      const response = await route.GET(request('secret'));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        storageFailures: [{ target: 'external:p0', stage: 'read' }],
      });
      const written = io.writes.at(-1) as ReverifyCursor;
      expect(written.offset).toBe((24 * (i + 1)) % 40);
      expect(written.storageErrorStreak).toBeUndefined();
      expect(written.lastOkAt).toBe(PREVIOUS);
      io.cursor = written;
    }
    expect(logs.warn.map(([event]) => event)).toEqual(Array.from({ length: 4 }, () => 'x402.reverify.storage_error'));
  });

  it('公開中の 1 件の storage エラーは今までどおり (cursor を据え置き、3 回目で quarantine)', async () => {
    io.pendingIds = ['p0'];
    io.failIds = new Set(['r3']);
    const route = await load();

    expect((await route.GET(request('secret'))).status).toBe(503);
    expect(io.writes.at(-1)).toMatchObject({ offset: 0, storageErrorStreak: 1 });
    io.cursor = io.writes.at(-1) ?? null;
    expect((await route.GET(request('secret'))).status).toBe(503);
    expect(io.writes.at(-1)).toMatchObject({ offset: 0, storageErrorStreak: 2 });
    io.cursor = io.writes.at(-1) ?? null;
    expect((await route.GET(request('secret'))).status).toBe(503);
    expect(io.writes.at(-1)).toMatchObject({ offset: 24 });
    expect((io.writes.at(-1) as ReverifyCursor).storageErrorStreak).toBeUndefined();
    expect(logs.warn.map(([event]) => event)).toContain('x402.reverify.cursor_quarantined');
  });
});
