// GET /api/order/status (顧客向け read 専用・お渡し準備通知) を実ルートで検証。
// flag OFF=404 / KV 未設定=503 / 不正トークン=400 / 未知・失効・受注消滅=404 / 状態導出 / 最小返却
// (items/table/amount/from は返さない) / no-store。orderRelay は実コード・env と KV は mock。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { serializeOrder, type StoredOrder } from '@/lib/orderRelay';

const MERCHANT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TOKEN = 'p'.repeat(43); // base64url 43 文字 = 有効形式
const TX = `0x${'a'.repeat(64)}`;

const hold = vi.hoisted(() => ({
  enableOrderPickup: true,
  kvConfigured: true,
  limiterFails: false,
  counters: new Map<string, number>(),
  pointer: { ok: true, value: null } as
    | { ok: true; value: string | null }
    | { ok: false; reason: string },
  list: { ok: true, value: [] as string[] } as
    | { ok: true; value: string[] }
    | { ok: false; reason: string },
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableOrderPickup() {
        return hold.enableOrderPickup;
      },
    },
  };
});

const getSpy = vi.hoisted(() => vi.fn());
const lrangeSpy = vi.hoisted(() => vi.fn());
vi.mock('@/lib/kv', () => ({
  isKvConfigured: () => hold.kvConfigured,
  kvIncr: async (key: string) => {
    if (hold.limiterFails) return { ok: false, reason: 'network_error' };
    const value = (hold.counters.get(key) ?? 0) + 1;
    hold.counters.set(key, value);
    return { ok: true, value };
  },
  kvExpire: async () => ({ ok: true, value: 1 }),
  kvGet: (...a: unknown[]) => {
    getSpy(...a);
    return Promise.resolve(hold.pointer);
  },
  kvLrange: (...a: unknown[]) => {
    lrangeSpy(...a);
    return Promise.resolve(hold.list);
  },
}));

// IP 固定窓レート制限 (route が pointer 参照前に呼ぶ)。既定は許可・上限超過テストでのみ false。
// key も控える: クライアント IP の導出元 (x-vercel-forwarded-for 優先) を固定するため。
const rateHold = vi.hoisted(() => ({ allowed: true, keys: [] as string[] }));
vi.mock('@/lib/relay/relayGuards', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/relay/relayGuards')>();
  return {
    ...actual,
    checkReadRateLimit: (key: string, max: number, windowSec: number) => {
      rateHold.keys.push(key);
      return rateHold.allowed ? actual.checkReadRateLimit(key, max, windowSec) : Promise.resolve(false);
    },
  };
});

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: warnSpy, error: vi.fn(), debug: vi.fn() },
}));

import { GET } from '@/app/api/order/status/route';

function order(over: Partial<StoredOrder>): StoredOrder {
  return {
    orderId: 'oid-1',
    items: [],
    table: null,
    amount: '1000000000000000000',
    txHash: TX,
    chainId: 137,
    from: '',
    ts: 111,
    fulfilled: false,
    ...over,
  };
}
function getReq(t?: string): Request {
  return new Request(`http://localhost/api/order/status${t !== undefined ? `?t=${t}` : ''}`);
}
function pointer(merchant = MERCHANT, txHash = TX, chainId = 137): string {
  return JSON.stringify({ merchant, chainId, txHash });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-06T12:00:00Z'));
  hold.enableOrderPickup = true;
  hold.kvConfigured = true;
  hold.limiterFails = false;
  hold.counters.clear();
  hold.pointer = { ok: true, value: pointer() };
  hold.list = { ok: true, value: [serializeOrder(order({}))] };
  getSpy.mockClear();
  lrangeSpy.mockClear();
  rateHold.allowed = true;
  rateHold.keys = [];
  warnSpy.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('GET /api/order/status', () => {
  it('flag OFF → 404 + no-store (CDN に stale 404 を残さない・Codex)', async () => {
    hold.enableOrderPickup = false;
    const res = await GET(getReq(TOKEN));
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  // クライアント IP は lib/net/ipHash の clientIp() に一本化した (旧: 各ルートで
  // x-forwarded-for ?? x-real-ip を直読み)。Vercel が付ける x-vercel-forwarded-for が
  // 常に優先されないと、クライアントが送れる x-forwarded-for / x-real-ip でレート制限の
  // バケットを自由に割れてしまう。
  it('レート制限キーは x-vercel-forwarded-for を優先する (偽装ヘッダに従わない)', async () => {
    const req = new Request(`http://localhost/api/order/status?t=${TOKEN}`, {
      headers: {
        'x-vercel-forwarded-for': '198.51.100.7',
        'x-forwarded-for': '203.0.113.9',
        'x-real-ip': '192.0.2.5',
      },
    });
    await GET(req);
    expect(rateHold.keys).toEqual(['orderstatus:198.51.100.0/24', `orderstatus:token:${TOKEN}`]);
  });

  it('x-vercel-forwarded-for が無ければ x-forwarded-for の先頭を使う', async () => {
    const req = new Request(`http://localhost/api/order/status?t=${TOKEN}`, {
      headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
    });
    await GET(req);
    expect(rateHold.keys).toEqual(['orderstatus:203.0.113.0/24', `orderstatus:token:${TOKEN}`]);
  });

  it('同一 /24 の 16 客が 8s 間隔で各 8 回 poll しても全件 200', async () => {
    for (let poll = 0; poll < 8; poll++) {
      for (let customer = 0; customer < 16; customer++) {
        const token = String(customer).padStart(43, 'p');
        const req = new Request(`http://localhost/api/order/status?t=${token}`, {
          headers: { 'x-vercel-forwarded-for': '172.71.0.1', 'cf-connecting-ip': `198.51.100.${customer + 1}` },
        });
        expect((await GET(req)).status).toBe(200);
      }
      vi.setSystemTime(Date.now() + 8_000);
    }
  });

  it('同じ token の 121 回目は IP を替えても 429・別 token は通る', async () => {
    for (let i = 0; i < 120; i++) expect((await GET(getReq(TOKEN))).status).toBe(200);
    getSpy.mockClear();
    const req = new Request(`http://localhost/api/order/status?t=${TOKEN}`, {
      headers: { 'x-vercel-forwarded-for': '203.0.113.9' },
    });
    expect((await GET(req)).status).toBe(429);
    expect(getSpy).not.toHaveBeenCalled();
    expect((await GET(getReq('q'.repeat(43)))).status).toBe(200);
  });

  it('token を替えても subnet の 601 回目は 429 (pointer を引かない)', async () => {
    for (let i = 0; i < 600; i++) {
      expect((await GET(getReq(String(i).padStart(43, 'p')))).status).toBe(200);
    }
    getSpy.mockClear();
    expect((await GET(getReq('q'.repeat(43)))).status).toBe(429);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('limiter KV 障害は fail-open で状態取得を止めない', async () => {
    hold.limiterFails = true;
    expect((await GET(getReq(TOKEN))).status).toBe(200);
    expect(getSpy).toHaveBeenCalled();
  });

  it('KV 未設定 → 503 + warn (deploy 観測性)', async () => {
    hold.kvConfigured = false;
    expect((await GET(getReq(TOKEN))).status).toBe(503);
    expect(warnSpy).toHaveBeenCalledWith('order.status.kv_unavailable');
  });

  it('不正トークン形式 / t= 無し → 400 (KV を引かない)', async () => {
    expect((await GET(getReq('short'))).status).toBe(400);
    expect((await GET(getReq())).status).toBe(400);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('レート上限超過 → 429 (pointer を引かない)', async () => {
    rateHold.allowed = false;
    expect((await GET(getReq(TOKEN))).status).toBe(429);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('未知/失効トークン (pointer null) → 404・list 走査しない (安価経路)', async () => {
    hold.pointer = { ok: true, value: null };
    expect((await GET(getReq(TOKEN))).status).toBe(404);
    expect(lrangeSpy).not.toHaveBeenCalled();
  });

  it('pointer kvGet 障害 → 503 + warn (op:pointer・KV 障害を Sentry へ)', async () => {
    hold.pointer = { ok: false, reason: 'network_error' };
    expect((await GET(getReq(TOKEN))).status).toBe(503);
    expect(warnSpy).toHaveBeenCalledWith(
      'order.status.kv_error',
      expect.objectContaining({ reason: 'network_error', op: 'pointer' }),
    );
  });

  it('壊れた pointer (非JSON) → 404', async () => {
    hold.pointer = { ok: true, value: 'not-json' };
    expect((await GET(getReq(TOKEN))).status).toBe(404);
  });

  it('list kvLrange 障害 → 503 + warn (op:list)', async () => {
    hold.list = { ok: false, reason: 'network_error' };
    expect((await GET(getReq(TOKEN))).status).toBe(503);
    expect(warnSpy).toHaveBeenCalledWith(
      'order.status.kv_error',
      expect.objectContaining({ reason: 'network_error', op: 'list' }),
    );
  });

  it('pointer あるが受注がリストに無い (押し出し/失効) → 404', async () => {
    hold.list = { ok: true, value: [serializeOrder(order({ txHash: `0x${'b'.repeat(64)}` }))] };
    expect((await GET(getReq(TOKEN))).status).toBe(404);
  });

  it('pointer の chainId が受注と不一致 → 404 (txHash 一致でも chainId 照合・Codex)', async () => {
    hold.pointer = { ok: true, value: pointer(MERCHANT, TX, 999) }; // pointer chainId=999
    hold.list = { ok: true, value: [serializeOrder(order({ chainId: 137 }))] }; // 受注 chainId=137
    expect((await GET(getReq(TOKEN))).status).toBe(404);
  });

  it('正常: pointer の merchant のリストから当該注文を見つけ最小状態を返す', async () => {
    hold.list = {
      ok: true,
      value: [
        serializeOrder(
          order({ orderId: 'X1', items: [{ name: 'A', qty: 1, price: '500' }], table: 'T7', ts: 999 }),
        ),
      ],
    };
    const res = await GET(getReq(TOKEN));
    expect(res.status).toBe(200);
    expect(lrangeSpy).toHaveBeenCalledWith(`order:list:${MERCHANT.toLowerCase()}`, 0, expect.any(Number));
    const json = await res.json();
    expect(json).toMatchObject({ ok: true, state: 'received', orderId: 'X1', updatedAt: 999 });
    // プライバシー最小化: items / table / amount / from は返さない。
    expect(json.items).toBeUndefined();
    expect(json.table).toBeUndefined();
    expect(json.amount).toBeUndefined();
    expect(json.from).toBeUndefined();
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('状態導出: received / preparing / ready / done', async () => {
    const cases: Array<[Partial<StoredOrder>, string]> = [
      [{}, 'received'],
      [{ kitchenDone: true }, 'preparing'],
      [{ ready: true, readyAt: 1234 }, 'ready'],
      [{ fulfilled: true }, 'done'],
    ];
    for (const [over, state] of cases) {
      hold.list = { ok: true, value: [serializeOrder(order(over))] };
      const json = await (await GET(getReq(TOKEN))).json();
      expect(json.state).toBe(state);
    }
  });

  it('ready のとき readyAt を含める (表示用)', async () => {
    hold.list = { ok: true, value: [serializeOrder(order({ ready: true, readyAt: 1_700_000_000_000 }))] };
    const json = await (await GET(getReq(TOKEN))).json();
    expect(json.readyAt).toBe(1_700_000_000_000);
  });
});

// JSON で書ける値の中には、数に直そうとすると TypeError を投げる object がある。受注リストの 1 行の壊れた品数が、
// お客様の注文状況の照会を落とさないこと (その行が自分の注文の前にあっても後ろにあっても)。
describe('GET /api/order/status: 品数が数に直せない行があっても落ちない', () => {
  const BROKEN = JSON.stringify({
    ...JSON.parse(serializeOrder(order({ txHash: `0x${'b'.repeat(64)}`, orderId: 'broken' }))),
    items: [{ name: 'x', qty: { valueOf: 1, toString: 1 }, price: '1' }],
  });
  const MINE = serializeOrder(order({ ready: true }));

  it.each([
    ['前', [BROKEN, MINE]],
    ['後ろ', [MINE, BROKEN]],
  ])('壊れた行が自分の注文の%sにある: 自分の注文の状態を返す', async (_label, rows) => {
    hold.list = { ok: true, value: rows };
    const res = await GET(getReq(TOKEN));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, state: 'ready', orderId: 'oid-1' });
  });

  it('自分の注文の行そのものに壊れた品数があっても、状態を返す', async () => {
    const mine = JSON.stringify({
      ...JSON.parse(MINE),
      items: [{ name: 'x', qty: { valueOf: 1, toString: 1 }, price: '1' }, { name: '水', qty: 1, price: '100', cooked: true }],
    });
    hold.list = { ok: true, value: [mine] };
    const res = await GET(getReq(TOKEN));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, state: 'ready', orderId: 'oid-1' });
  });
});

// 第三者が複数の支払いを 1 つの取引に束ねると、同じお店に同じ txHash の注文が 2 件保存されうる (監査 R2-H-04)。
// リストは LPUSH なので、新しい注文が先頭。
describe('GET /api/order/status: 同じお店・同じ txHash の注文が 2 件あるとき', () => {
  const OLD = order({ orderId: 'old-1', ts: 1_000, ready: true, readyAt: 1_500, pickupAt: 9_000 });
  const NEW = order({ orderId: 'new-1', ts: 2_000 });
  const ptr = (extra: Record<string, unknown>, chainId = 137) =>
    JSON.stringify({ merchant: MERCHANT, chainId, txHash: TX, ...extra });
  const read = async () => {
    const res = await GET(getReq(TOKEN));
    return { status: res.status, json: await res.json() };
  };

  beforeEach(() => {
    hold.list = { ok: true, value: [serializeOrder(NEW), serializeOrder(OLD)] };
  });

  it('識別子つきの pointer は、受付番号と保存時刻が一致する注文だけを返す', async () => {
    hold.pointer = { ok: true, value: ptr({ orderId: 'old-1', ts: 1_000 }) };
    expect(await read()).toEqual({
      status: 200,
      json: { ok: true, state: 'ready', orderId: 'old-1', pickupAt: 9_000, readyAt: 1_500, updatedAt: 1_000 },
    });
    hold.pointer = { ok: true, value: ptr({ orderId: 'new-1', ts: 2_000 }) };
    expect(await read()).toEqual({
      status: 200,
      json: { ok: true, state: 'received', orderId: 'new-1', updatedAt: 2_000 },
    });
  });

  it.each([
    ['受付番号が同じで保存時刻が違う', { orderId: 'same', ts: 1_000 }, { orderId: 'same', ts: 2_000 }],
    ['保存時刻が同じで受付番号が違う', { orderId: 'old-1', ts: 1_000 }, { orderId: 'new-1', ts: 1_000 }],
  ])('%s 2 件も、それぞれの pointer が自分の注文を返す', async (_label, older, newer) => {
    hold.list = {
      ok: true,
      value: [serializeOrder(order({ ...newer })), serializeOrder(order({ ...older, fulfilled: true }))],
    };
    hold.pointer = { ok: true, value: ptr(older) };
    expect((await read()).json).toMatchObject({ state: 'done', orderId: older.orderId, updatedAt: older.ts });
    hold.pointer = { ok: true, value: ptr(newer) };
    expect((await read()).json).toMatchObject({ state: 'received', orderId: newer.orderId, updatedAt: newer.ts });
  });

  it('識別子の注文がリストに無い (押し出し) → 404。同じ txHash の別の注文へは落とさない', async () => {
    hold.list = { ok: true, value: [serializeOrder(NEW)] };
    hold.pointer = { ok: true, value: ptr({ orderId: 'old-1', ts: 1_000 }) };
    expect(await read()).toEqual({ status: 404, json: { ok: false, error: 'not_found' } });
  });

  it('識別子の無い古い pointer は、今までどおり txHash の最初の一致 (新しい方) を返す', async () => {
    hold.pointer = { ok: true, value: ptr({}) };
    expect((await read()).json).toMatchObject({ state: 'received', orderId: 'new-1' });
  });

  it.each([
    ['受付番号だけ', { orderId: 'old-1' }],
    ['保存時刻だけ', { ts: 1_000 }],
    ['保存時刻が文字列', { orderId: 'old-1', ts: '1000' }],
    ['保存時刻が null', { orderId: 'old-1', ts: null }],
    ['受付番号が数', { orderId: 7, ts: 1_000 }],
    ['受付番号が空', { orderId: '', ts: 1_000 }],
  ])('%s の pointer は 404 (古い pointer と見なして別の注文を返さない・リストも読まない)', async (_label, broken) => {
    hold.pointer = { ok: true, value: ptr(broken) };
    expect(await read()).toEqual({ status: 404, json: { ok: false, error: 'not_found' } });
    expect(lrangeSpy).not.toHaveBeenCalled();
  });

  it('保存時刻が 0 の注文 (ts の無い古い record) も、識別子で指せる', async () => {
    hold.list = { ok: true, value: [serializeOrder(NEW), serializeOrder(order({ orderId: 'zero', ts: 0 }))] };
    hold.pointer = { ok: true, value: ptr({ orderId: 'zero', ts: 0 }) };
    expect((await read()).json).toMatchObject({ orderId: 'zero', updatedAt: 0 });
  });

  it('識別子が一致しても、chainId が違えば 404', async () => {
    hold.pointer = { ok: true, value: ptr({ orderId: 'old-1', ts: 1_000 }, 999) };
    expect((await read()).status).toBe(404);
  });
});

// 保存の応答が失われて画面が送り直すと、同じ注文が保存時刻だけ違う 2 行になる (束ねられた取引でなくても起きる)。
// pointer は後から保存した行を指す。お店が先の行を操作しても、お客様に届くこと。
describe('GET /api/order/status: 同じ注文が 2 行に保存されたとき (同じ結びつけ)', () => {
  const DIGEST = `0x${'d'.repeat(64)}`;
  const firstSave = (over: Partial<StoredOrder> = {}) => order({ orderId: 'dup', ts: 1_000, bindingDigest: DIGEST, ...over });
  const secondSave = (over: Partial<StoredOrder> = {}) => order({ orderId: 'dup', ts: 2_000, bindingDigest: DIGEST, ...over });
  const point = (ts: number) => {
    hold.pointer = { ok: true, value: JSON.stringify({ merchant: MERCHANT, chainId: 137, txHash: TX, orderId: 'dup', ts }) };
  };
  const read = async () => {
    const res = await GET(getReq(TOKEN));
    return { status: res.status, json: await res.json() };
  };

  it('pointer は後の行・お店が先の行を「準備完了」にする: お客様に ready と時刻が届く', async () => {
    hold.list = { ok: true, value: [serializeOrder(secondSave()), serializeOrder(firstSave({ ready: true, readyAt: 1_500 }))] };
    point(2_000);
    expect(await read()).toEqual({
      status: 200,
      json: { ok: true, state: 'ready', orderId: 'dup', readyAt: 1_500, updatedAt: 1_000 },
    });
  });

  it('pointer は先の行・お店が後の行を「受け渡し済み」にする: お客様に done が届く', async () => {
    hold.list = { ok: true, value: [serializeOrder(secondSave({ fulfilled: true })), serializeOrder(firstSave())] };
    point(1_000);
    expect((await read()).json).toMatchObject({ state: 'done', orderId: 'dup', updatedAt: 2_000 });
  });

  it('どちらも操作されていなければ、pointer の指す行の received', async () => {
    hold.list = { ok: true, value: [serializeOrder(secondSave()), serializeOrder(firstSave())] };
    point(2_000);
    expect((await read()).json).toEqual({ ok: true, state: 'received', orderId: 'dup', updatedAt: 2_000 });
  });

  it('結びつけが違う (または無い) 同じ番号の行が進んでいても、別の注文として扱う', async () => {
    for (const other of [{ bindingDigest: `0x${'e'.repeat(64)}` }, { bindingDigest: undefined }]) {
      hold.list = {
        ok: true,
        value: [serializeOrder(secondSave()), serializeOrder(firstSave({ ...other, fulfilled: true }))],
      };
      point(2_000);
      expect((await read()).json).toEqual({ ok: true, state: 'received', orderId: 'dup', updatedAt: 2_000 });
    }
  });

  it('識別子の無い古い pointer は、今までと同じ先頭の行だけを読む (先の行への操作は届かない = 残る限界)', async () => {
    hold.list = { ok: true, value: [serializeOrder(secondSave()), serializeOrder(firstSave({ ready: true, readyAt: 1_500 }))] };
    hold.pointer = { ok: true, value: JSON.stringify({ merchant: MERCHANT, chainId: 137, txHash: TX }) };
    expect((await read()).json).toEqual({ ok: true, state: 'received', orderId: 'dup', updatedAt: 2_000 });
  });

  it('pointer の指す行が押し出されていれば、同じ結びつけの行が残っていても 404', async () => {
    hold.list = { ok: true, value: [serializeOrder(secondSave({ ready: true }))] };
    point(1_000);
    expect((await read()).status).toBe(404);
  });
});
