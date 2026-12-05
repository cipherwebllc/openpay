// POST /api/order/notify (受注リレー書込) を実ルートで検証。
// flag OFF=404 / handle 束縛 / txHash 冪等 / on-chain 検証 (pass/fail/rpc) / KV 必須 (mainnet) /
// レート制限。chains/tokens は実値 (chainId=137)・verifyJpycTransferToOnChain と KV は mock。

import { createHmac } from 'node:crypto';
import type { FeeReceiptLog } from '@/lib/feeVerify';
import { bindingFixture, BIND_FORWARDER, BIND_PAYER, bindTransfer } from '../../_helpers/orderBinding';
import { resolveDeployment } from '@/lib/tokens';
import {
  ORDER_DONE_TTL_SEC,
  orderMatchesIdentity,
  orderIdentityOf,
  parseOrderStatusPointer,
  selectOrderForStatus,
  parseStoredOrder,
} from '@/lib/orderRelay';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const JPYC = 10n ** 18n;
const MERCHANT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const OTHER = '0x1111111111111111111111111111111111111111';
const CUSTOMER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const TXHASH = `0x${'a'.repeat(64)}`;
const SECOND_TXHASH = `0x${'b'.repeat(64)}`;
const FEE_TXHASH = `0x${'f'.repeat(64)}`;
const STATUS_TOKEN = 'p'.repeat(43); // 顧客生成の status トークン (43 文字 base64url = 有効形式)
// E-1: txHash の枠の IP bucket (hashIpBucket) を有効にする secret (32 byte 以上)。本番は設定済み。
const E1_IP_SECRET = 'e1-notify-tx-ip-bucket-secret-0123456789';

// 注意: vi.hoisted は top-level const より先に走るため、ここで MERCHANT/JPYC を参照すると TDZ。
// 初期値は安全なリテラル/null にし、実値は beforeEach で設定する。
const hold = vi.hoisted(() => ({
  forwarder: null as `0x${string}` | null,
  enableOrderRelay: true,
  enableOrderPickup: true, // 顧客向け注文状況の逆引きポインタ保存のゲート
  enablePushNotify: true,
  enableMobileOrderFee: true,
  feeReceiver: '0x1111111111111111111111111111111111111111',
  feeReceiverConfigured: true,
  isMainnet: false,
  handle: { ok: true, record: null } as
    | { ok: true; record: { config: { to: string }; storefront?: unknown } | null }
    | { ok: false },
  rateAllowed: true,
  realRateLimits: false,
  limiterFails: false,
  rateLists: new Map<string, string[]>(),
  rateCounters: new Map<string, number>(),
  // 受注一覧の保持ポリシー検証用 (掟 14 隣接: /guide/start が「直近 200 件・最後の
  // 注文から 72 時間」と開示しているため、実装側の上限と TTL 張り直しを固定する)。
  ltrimCalls: [] as unknown[][],
  expireCalls: [] as unknown[][],
  kvConfigured: true,
  claimValue: 'OK' as 'OK' | null, // pending nx クレーム: 'OK'=fresh, null=衝突 (既存マーカーあり)
  usedMarker: 'done' as 'pending' | 'done' | null, // 衝突時に kvGet(usedKey) が返す既存マーカー
  pointerSetFails: false, // true で order:sv: の kvSet が ok:false を返す (ポインタ保存失敗の emulate)
  saveResponseLost: false, // true で次の受注の LPUSH は KV に入るが、応答は失われる (timeout の emulate・1 回だけ)
  listValues: [] as string[],
  feeUsedKeys: new Set<string>(),
  evalResults: [] as { value: number; replacement?: string }[],
  verify: { ok: true, value: 10n ** 18n } as
    | {
        ok: true;
        value: bigint;
        blockNumber?: bigint;
        receiptFrom?: string;
        directValue?: bigint;
        merchantSource?: string;
        sameSourceFeeValue?: bigint;
        receiptLogs?: FeeReceiptLog[];
      }
    | { ok: false; reason: string },
  feePairVerify: {
    ok: true,
    value: 10n ** 18n,
    blockNumber: 2n,
  } as
    | { ok: true; value: bigint; blockNumber: bigint; receiptLogs?: FeeReceiptLog[] }
    | { ok: false; reason: string },
  feePairVerifyQueue: [] as (
    | { ok: true; value: bigint; blockNumber: bigint; receiptLogs?: FeeReceiptLog[] }
    | { ok: false; reason: string }
  )[],
}));

const pushNotify = vi.hoisted(() => ({
  after: vi.fn(),
  deferAfter: false,
  deferred: [] as (() => unknown)[],
  afterTasks: [] as Promise<unknown>[],
  notify: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init: ResponseInit = {}) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...init.headers },
      }),
  },
  after: (cb: () => unknown) => {
    pushNotify.after(cb);
    if (pushNotify.deferAfter) { pushNotify.deferred.push(cb); return; }
    try {
      pushNotify.afterTasks.push(Promise.resolve(cb()));
    } catch (e) {
      pushNotify.afterTasks.push(Promise.reject(e));
    }
  },
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    get isMainnet() {
      return hold.isMainnet;
    },
    env: {
      ...actual.env,
      get enableOrderRelay() {
        return hold.enableOrderRelay;
      },
      get enableOrderPickup() {
        return hold.enableOrderPickup;
      },
      get enablePushNotify() {
        return hold.enablePushNotify;
      },
      get enableMobileOrderFee() {
        return hold.enableMobileOrderFee;
      },
      get feeReceiver() {
        return hold.feeReceiver;
      },
      get feeReceiverConfigured() {
        return hold.feeReceiverConfigured;
      },
    },
  };
});
const verifySpy = vi.hoisted(() => vi.fn());
const feePairVerifySpy = vi.hoisted(() => vi.fn());
const getBlockSpy = vi.hoisted(() => vi.fn());
vi.mock('viem', async (importOriginal) => ({
  ...await importOriginal<typeof import('viem')>(),
  createPublicClient: () => ({ getBlock: getBlockSpy }),
}));
vi.mock('@/lib/feeVerify', () => ({
  verifyJpycTransferToOnChain: (...a: unknown[]) => {
    verifySpy(...a);
    return Promise.resolve(hold.verify.ok
      ? { blockNumber: 123n, receiptLogs: [], ...hold.verify }
      : hold.verify);
  },
  verifyJpycStandardFeePairOnChain: (...a: unknown[]) => {
    feePairVerifySpy(...a);
    return Promise.resolve(
      { receiptLogs: [], ...(hold.feePairVerifyQueue.shift() ?? hold.feePairVerify) },
    );
  },
}));
vi.mock('@/lib/relay/forwarderConfig', async (original) => ({ ...await original<typeof import('@/lib/relay/forwarderConfig')>(), configuredJpycForwarderFor: () => hold.forwarder }));
vi.mock('@/lib/handleStore', () => ({
  resolveHandle: vi.fn(async () => hold.handle),
}));
vi.mock('@/lib/relay/relayGuards', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/relay/relayGuards')>();
  return {
    ...actual,
    checkRateLimit: async (keys: string[]) => hold.realRateLimits
      ? actual.checkRateLimit(keys) : hold.rateAllowed,
    checkReadRateLimit: async (key: string, max: number, windowSec: number) => hold.realRateLimits
      ? actual.checkReadRateLimit(key, max, windowSec) : true,
  };
});

const lpushSpy = vi.hoisted(() => vi.fn());
const delSpy = vi.hoisted(() => vi.fn());
const setSpy = vi.hoisted(() => vi.fn());
const getSpy = vi.hoisted(() => vi.fn());
const lrangeSpy = vi.hoisted(() => vi.fn());
const evalSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('@/lib/kv', () => ({
  isKvConfigured: () => hold.kvConfigured,
  kvIncr: async (key: string) => {
    if (hold.limiterFails) return { ok: false, reason: 'network_error' };
    const value = (hold.rateCounters.get(key) ?? 0) + 1;
    hold.rateCounters.set(key, value);
    return { ok: true, value };
  },
  kvSet: (...a: unknown[]) => {
    setSpy(...a);
    if (hold.pointerSetFails && String(a[0]).startsWith('order:sv:')) {
      return Promise.resolve({ ok: false, reason: 'network_error' });
    }
    // done 昇格 (order:used:*, 値 'done'・ttl 7 日) は常に成功させる。pending nx クレーム / pointer は
    // hold.claimValue に従う (nx: 'OK'=fresh / null=衝突)。
    if (String(a[0]).startsWith('order:used:') && a[1] === 'done') {
      return Promise.resolve({ ok: true, value: 'OK' });
    }
    return Promise.resolve({ ok: true, value: hold.claimValue });
  },
  // 衝突時 (nx 失敗) の既存マーカー読取り。used キーは hold.usedMarker を返す。
  kvGet: (...a: unknown[]) => {
    getSpy(...a);
    if (String(a[0]).startsWith('order:used:')) {
      return Promise.resolve({ ok: true, value: hold.usedMarker });
    }
    return Promise.resolve({ ok: true, value: null });
  },
  kvDel: (...a: unknown[]) => {
    delSpy(...a);
    return Promise.resolve({ ok: true, value: 1 });
  },
  kvLpush: (...a: unknown[]) => {
    if (String(a[0]).startsWith('relay:rl:')) {
      if (hold.limiterFails) return Promise.resolve({ ok: false, reason: 'network_error' });
      const list = hold.rateLists.get(a[0] as string) ?? [];
      list.unshift(a[1] as string);
      hold.rateLists.set(a[0] as string, list);
      return Promise.resolve({ ok: true, value: list.length });
    }
    lpushSpy(...a);
    hold.listValues.unshift(a[1] as string);
    if (hold.saveResponseLost) {
      hold.saveResponseLost = false;
      return Promise.resolve({ ok: false, reason: 'timeout' });
    }
    return Promise.resolve({ ok: true, value: 1 });
  },
  kvLrange: (...a: unknown[]) => {
    if (String(a[0]).startsWith('relay:rl:')) {
      const list = hold.rateLists.get(a[0] as string) ?? [];
      return Promise.resolve({ ok: true, value: list.slice(a[1] as number, (a[2] as number) + 1) });
    }
    lrangeSpy(...a);
    return Promise.resolve({ ok: true, value: [...hold.listValues] });
  },
  kvEval: (...a: unknown[]) => {
    evalSpy(...a);
    const script = a[0] as string;
    const keys = a[1] as string[];
    const args = a[2] as string[];
    const forced = hold.evalResults.shift();
    if (forced) {
      if (forced.replacement !== undefined) {
        const index = hold.listValues.indexOf(args[0]);
        if (index >= 0) hold.listValues[index] = forced.replacement;
      }
      return Promise.resolve({ ok: true, value: forced.value });
    }
    if (script.includes("redis.call('LPUSH'")) {
      const claimed =
        !hold.feeUsedKeys.has(keys[1]) &&
        !hold.feeUsedKeys.has(keys[2]);
      if (claimed) hold.feeUsedKeys.add(keys[1]);
      hold.listValues.unshift(claimed ? args[1] : args[0]);
      return Promise.resolve({ ok: true, value: claimed ? 1 : 0 });
    }
    const index = hold.listValues.indexOf(args[0]);
    if (index < 0) return Promise.resolve({ ok: true, value: 0 });
    if (
      hold.feeUsedKeys.has(keys[1]) ||
      hold.feeUsedKeys.has(keys[2])
    ) {
      return Promise.resolve({ ok: true, value: -1 });
    }
    hold.feeUsedKeys.add(keys[1]);
    hold.listValues[index] = args[1];
    return Promise.resolve({ ok: true, value: 1 });
  },
  kvLtrim: (...args: unknown[]) => {
    hold.ltrimCalls.push(args);
    return Promise.resolve({ ok: true, value: 'OK' });
  },
  kvExpire: (...args: unknown[]) => {
    hold.expireCalls.push(args);
    return Promise.resolve({ ok: true, value: 1 });
  },
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: warnSpy, error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/push/notify', () => ({
  notifyPaymentReceived: (...args: unknown[]) => pushNotify.notify(...args),
}));

import { POST } from '@/app/api/order/notify/route';

function req(body: unknown, query = '?h=alice', ip = '198.51.100.7'): Request {
  return new Request(`http://localhost/api/order/notify${query}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-vercel-forwarded-for': '172.71.0.1',
      'cf-connecting-ip': ip,
    },
    body: JSON.stringify(body),
  });
}

function goodBody(over: Record<string, unknown> = {}) {
  return {
    token: 'jpyc',
    txHash: TXHASH,
    merchant: MERCHANT,
    chainId: 80002, // polygonAmoy (testnet 環境で JPYC deployment が解決する)
    items: [{ name: 'ブレンド', qty: 2, price: '500' }],
    description: 'テーブル 5',
    from: CUSTOMER,
    orderId: 'oid-1',
    ...over,
  };
}

function partialOrderRaw(
  txHash = TXHASH,
  over: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    orderId: `order-${txHash.slice(-4)}`,
    items: [{ name: 'ブレンド', qty: 2, price: '500' }],
    table: 'テーブル 5',
    amount: (970n * JPYC).toString(),
    txHash,
    chainId: 80002,
    from: CUSTOMER,
    ts: 1_700_000_000_000,
    fulfilled: false,
    feeUncollected: true,
    feeExpectedAmount: (30n * JPYC - 1n).toString(),
    feeExpectedAmountAlt: (30n * JPYC).toString(),
    ...over,
  });
}

async function flushAfterTasks() {
  for (const cb of pushNotify.deferred.splice(0)) await cb();
  await Promise.all(pushNotify.afterTasks);
}

function latestStoredOrder(): Record<string, unknown> {
  return JSON.parse(hold.listValues[0]) as Record<string, unknown>;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-06T12:00:00Z'));
  getBlockSpy.mockReset();
  getBlockSpy.mockResolvedValue({ timestamp: BigInt(Date.now() / 1000) });
  hold.forwarder = null;
  vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'false');
  hold.enableOrderRelay = true;
  hold.enableOrderPickup = true;
  hold.enablePushNotify = true;
  hold.enableMobileOrderFee = true;
  hold.feeReceiver = OTHER;
  hold.feeReceiverConfigured = true;
  hold.isMainnet = false;
  hold.handle = {
    ok: true,
    record: {
      config: { to: MERCHANT },
      storefront: {
        chain: 'polygon',
        mode: 'preorder',
        feePayer: 'merchant',
      },
    },
  };
  hold.rateAllowed = true;
  hold.realRateLimits = false;
  hold.limiterFails = false;
  hold.rateLists.clear();
  hold.rateCounters.clear();
  hold.kvConfigured = true;
  hold.claimValue = 'OK';
  hold.usedMarker = 'done';
  hold.pointerSetFails = false;
  hold.saveResponseLost = false;
  hold.listValues = [];
  hold.ltrimCalls = [];
  hold.expireCalls = [];
  hold.feeUsedKeys = new Set();
  hold.evalResults = [];
  hold.verify = {
    ok: true,
    value: JPYC,
    sameSourceFeeValue: JPYC,
  };
  hold.feePairVerify = { ok: true, value: JPYC, blockNumber: 2n };
  hold.feePairVerifyQueue = [];
  lpushSpy.mockClear();
  delSpy.mockClear();
  setSpy.mockClear();
  getSpy.mockClear();
  lrangeSpy.mockClear();
  evalSpy.mockClear();
  verifySpy.mockClear();
  feePairVerifySpy.mockClear();
  warnSpy.mockClear();
  pushNotify.after.mockClear();
  pushNotify.afterTasks = [];
  pushNotify.deferAfter = false;
  pushNotify.deferred = [];
  pushNotify.notify.mockReset();
  pushNotify.notify.mockResolvedValue(undefined);
});

afterEach(() => vi.useRealTimers());

describe('POST /api/order/notify', () => {
  function expectNoOrderSideEffects() {
    expect(lpushSpy).not.toHaveBeenCalled();
    expect(evalSpy).not.toHaveBeenCalled();
    expect(setSpy.mock.calls).toEqual([
      [`order:used:80002:${TXHASH}`, 'pending', { nx: true, ttlSec: 120 }],
    ]);
    expect(pushNotify.after).not.toHaveBeenCalled();
    expect(pushNotify.notify).not.toHaveBeenCalled();
    expect(feePairVerifySpy).not.toHaveBeenCalled();
    expect(hold.ltrimCalls).toEqual([]);
    expect(hold.expireCalls).toEqual([]);
  }

  it.each([
    ['fresh', 60],
    ['exactly 30 minutes old', 30 * 60],
    ['future skew within tolerance', -60],
    ['exactly 2 minutes ahead', -2 * 60],
  ])('A2 freshness: %s is accepted using the verified block', async (_name, ageSec) => {
    hold.verify = { ok: true, value: JPYC, blockNumber: 456n };
    getBlockSpy.mockResolvedValue({ timestamp: BigInt(Date.now() / 1000 - ageSec) });
    const res = await POST(req(goodBody({ blockNumber: '999', ts: 0 })));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, orderId: 'oid-1' });
    expect(getBlockSpy).toHaveBeenCalledTimes(1);
    expect(getBlockSpy).toHaveBeenCalledWith({ blockNumber: 456n });
    expect(hold.listValues).toHaveLength(1);
    expect(delSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['31 minutes old', 31 * 60],
    ['one second past the 30-minute boundary', 30 * 60 + 1],
  ])('A2 freshness: %s returns tx_too_old and releases the claim without side effects', async (_name, ageSec) => {
    getBlockSpy.mockResolvedValue({ timestamp: BigInt(Date.now() / 1000 - ageSec) });
    const res = await POST(req(goodBody({
      statusToken: STATUS_TOKEN, feeTxHash: FEE_TXHASH, ts: Date.now(),
    })));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ ok: false, error: 'tx_too_old' });
    expect(delSpy).toHaveBeenCalledTimes(1);
    expect(delSpy).toHaveBeenCalledWith(`order:used:80002:${TXHASH}`);
    expect(warnSpy).toHaveBeenCalledWith('order.notify.verify_failed', {
      reason: 'tx_too_old', chainId: 80002, merchant: MERCHANT, ageSec,
    });
    expectNoOrderSideEffects();
  });

  it('A2 freshness: a block beyond the future tolerance is a retryable rpc_error (server clock skew), not tx_too_old', async () => {
    const ageSec = -2 * 60 - 1;
    getBlockSpy.mockResolvedValue({ timestamp: BigInt(Date.now() / 1000 - ageSec) });
    const res = await POST(req(goodBody({
      statusToken: STATUS_TOKEN, feeTxHash: FEE_TXHASH, ts: Date.now(),
    })));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'rpc_error' });
    expect(delSpy).toHaveBeenCalledTimes(1);
    expect(delSpy).toHaveBeenCalledWith(`order:used:80002:${TXHASH}`);
    expect(warnSpy).toHaveBeenCalledWith('order.notify.verify_failed', {
      reason: 'clock_skew', chainId: 80002, merchant: MERCHANT, ageSec,
    });
    expectNoOrderSideEffects();
  });

  it('A2 freshness: missing verified blockNumber returns rpc_error without looking up the latest block', async () => {
    hold.verify = { ok: true, value: JPYC, blockNumber: undefined };
    const res = await POST(req(goodBody({
      blockNumber: '999', statusToken: STATUS_TOKEN, feeTxHash: FEE_TXHASH,
    })));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'rpc_error' });
    expect(getBlockSpy).not.toHaveBeenCalled();
    expect(delSpy).toHaveBeenCalledTimes(1);
    expect(delSpy).toHaveBeenCalledWith(`order:used:80002:${TXHASH}`);
    expect(warnSpy).toHaveBeenCalledWith('order.notify.verify_failed', {
      reason: 'rpc_error', chainId: 80002, merchant: MERCHANT,
    });
    expectNoOrderSideEffects();
  });

  it('A2 freshness: block lookup failure is retryable rpc_error and never accepts the order', async () => {
    getBlockSpy.mockRejectedValue(new Error('RPC unavailable'));
    const res = await POST(req(goodBody({ statusToken: STATUS_TOKEN, feeTxHash: FEE_TXHASH })));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'rpc_error' });
    expect(delSpy).toHaveBeenCalledTimes(1);
    expect(delSpy).toHaveBeenCalledWith(`order:used:80002:${TXHASH}`);
    expectNoOrderSideEffects();
  });

  it('A2 freshness: completed duplicate remains idempotent after the window without another block lookup', async () => {
    expect((await POST(req(goodBody()))).status).toBe(200);
    hold.claimValue = null;
    hold.usedMarker = 'done';
    vi.setSystemTime(Date.now() + 31 * 60 * 1000);
    const res = await POST(req(goodBody()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, duplicate: true });
    expect(getBlockSpy).toHaveBeenCalledTimes(1);
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(hold.listValues).toHaveLength(1);
    expect(delSpy).not.toHaveBeenCalled();
  });

  // /guide/start が「直近 200 件を保持・一覧全体は最後の注文から 72 時間で消える」と
  // 開示している。その 2 点は実装のこの 2 呼び出しに依存するため固定する
  // (TTL を張り直さなくなると「最後の注文から」が嘘になる)。
  it('受注保存ごとに 上限 200 件で trim し TTL 72h を張り直す (開示との整合)', async () => {
    const res = await POST(req(goodBody()));
    expect(res.status).toBe(200);
    expect(hold.ltrimCalls).toHaveLength(1);
    expect(hold.ltrimCalls[0].slice(1)).toEqual([0, 199]);
    expect(hold.expireCalls).toHaveLength(1);
    expect(hold.expireCalls[0][1]).toBe(72 * 60 * 60);
  });

  it('flag OFF → 404', async () => {
    hold.enableOrderRelay = false;
    expect((await POST(req(goodBody()))).status).toBe(404);
  });

  it('?h= 無し → 400 (handle 必須)', async () => {
    const res = await POST(req(goodBody(), ''));
    expect(res.status).toBe(400);
  });

  it('body 上限超過 → JSON parse・検証前に 413 (payload_too_large)', async () => {
    const res = await POST(req(goodBody({ pad: 'x'.repeat(65 * 1024) })));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: 'payload_too_large' });
    expect(hold.ltrimCalls).toHaveLength(0);
  });

  it('token != jpyc → 400', async () => {
    expect((await POST(req(goodBody({ token: 'usdc' })))).status).toBe(400);
  });

  it('txHash 不正 → 400', async () => {
    expect((await POST(req(goodBody({ txHash: '0xnope' })))).status).toBe(400);
  });

  it('handle.config.to != merchant → 403 (書込スプーフ拒否)', async () => {
    hold.handle = { ok: true, record: { config: { to: OTHER }, storefront: {} } };
    const res = await POST(req(goodBody()));
    expect(res.status).toBe(403);
    expect(lpushSpy).not.toHaveBeenCalled();
  });

  it('handle 不在 → 404', async () => {
    hold.handle = { ok: true, record: null };
    expect((await POST(req(goodBody()))).status).toBe(404);
  });

  it('レート制限 → 429', async () => {
    hold.rateAllowed = false;
    expect((await POST(req(goodBody()))).status).toBe(429);
  });

  it('同じ NAT の別決済は 16 客すべて登録できる', async () => {
    hold.realRateLimits = true;
    for (let i = 1; i <= 16; i++) {
      const txHash = `0x${i.toString(16).padStart(64, '0')}`;
      expect((await POST(req(goodBody({ txHash })))).status).toBe(200);
    }
    expect(hold.listValues).toHaveLength(16);
    expect(verifySpy).toHaveBeenCalledTimes(16);
  });

  // E-1 以降は枠が txHash と IP の組 (別の IP は下の E-1 の describe)。ここは同じ IP からの
  // 従来の挙動 (txHash の大文字小文字で枠が分かれない・6 回目は 429) を本番と同じ secret ありで固定する。
  it('同じ決済は大文字小文字を替えても同じ IP からの 6 回目は 429・別決済は通る', async () => {
    vi.stubEnv('IP_HASH_SECRET', E1_IP_SECRET);
    hold.realRateLimits = true;
    hold.claimValue = null;
    for (let i = 0; i < 5; i++) {
      const res = await POST(req(goodBody()));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ duplicate: true });
    }
    const upper = `0x${'A'.repeat(64)}`;
    expect((await POST(req(goodBody({ txHash: upper })))).status).toBe(429);
    expect((await POST(req(goodBody({ txHash: SECOND_TXHASH })))).status).toBe(200);
    expect(verifySpy).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('txHash を替える flood は同一 /24 の 121 回目に 429・検証へ進まない', async () => {
    hold.realRateLimits = true;
    hold.claimValue = null;
    for (let i = 0; i < 120; i++) {
      const txHash = `0x${i.toString(16).padStart(64, '0')}`;
      expect((await POST(req(goodBody({ txHash }), '?h=alice', `198.51.100.${i % 16 + 1}`))).status).toBe(200);
    }
    getSpy.mockClear();
    expect((await POST(req(goodBody()))).status).toBe(429);
    expect(getSpy).not.toHaveBeenCalled();
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('両 limiter の storage 障害は fail-open で支払い済の注文を登録する', async () => {
    hold.realRateLimits = true;
    hold.limiterFails = true;
    expect((await POST(req(goodBody()))).status).toBe(200);
    expect(hold.listValues).toHaveLength(1);
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('mainnet + KV 未設定 → 503 (fail-open 封じ)', async () => {
    hold.isMainnet = true;
    hold.kvConfigured = false;
    const res = await POST(req(goodBody()));
    expect(res.status).toBe(503);
    expect(lpushSpy).not.toHaveBeenCalled();
  });

  it('二段ロック: 昇格済 (done) マーカーで衝突 → 200 duplicate・再追加しない (P1-E: 無期限リプレイ拒否)', async () => {
    hold.claimValue = null; // pending nx クレーム衝突 (既存マーカーあり)
    hold.usedMarker = 'done'; // 検証+保存済の恒久ブロック
    const res = await POST(req(goodBody()));
    await flushAfterTasks();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, duplicate: true });
    expect(getSpy).toHaveBeenCalledWith(`order:used:80002:${TXHASH}`); // done/pending 読み分け
    expect(lpushSpy).not.toHaveBeenCalled();
    expect(pushNotify.after).not.toHaveBeenCalled();
    expect(pushNotify.notify).not.toHaveBeenCalled();
  });

  it('done duplicate + 正当な fee tx → 保存済み期待額で検証し未収フラグを原子解除', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'done';
    hold.listValues = [partialOrderRaw()];
    const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH, feeAmount: '1' })));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, duplicate: true });
    await flushAfterTasks();

    expect(feePairVerifySpy).toHaveBeenCalledTimes(1);
    expect(feePairVerifySpy.mock.calls[0][0]).toMatchObject({
      merchantTxHash: TXHASH,
      feeTxHash: FEE_TXHASH,
      expected: {
        merchant: MERCHANT,
        merchantValue: 970n * JPYC,
        feeReceiver: OTHER,
        feeMinValue: 30n * JPYC - 1n,
        feeAlternateValue: 30n * JPYC,
      },
    });
    expect(evalSpy).toHaveBeenCalledTimes(1);
    const [, keys, args] = evalSpy.mock.calls[0] as [
      string,
      string[],
      string[],
    ];
    expect(keys).toEqual([
      `order:list:${MERCHANT.toLowerCase()}`,
      `payment:claimed:80002:${FEE_TXHASH}`,
      `billing:settled:80002:${FEE_TXHASH}`,
    ]);
    expect(args[0]).toContain('"feeUncollected":true');
    expect(args[1]).not.toContain('feeUncollected');
    expect(args[1]).not.toContain('feeExpectedAmount');
    expect(args[2]).toBe('r:order');
    expect(JSON.parse(hold.listValues[0])).toMatchObject({ fulfilled: false });
  });

  it('保存後に storefront が 3%→1% へ変わっても保存済み 3% obligation を減額しない', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'done';
    hold.listValues = [partialOrderRaw()];
    hold.handle = {
      ok: true,
      record: {
        config: { to: MERCHANT },
        storefront: {
          chain: 'polygon',
          mode: 'storefront',
          feePayer: 'merchant',
        },
      },
    };

    const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    expect(res.status).toBe(200);
    await flushAfterTasks();

    expect(feePairVerifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        expected: expect.objectContaining({
          feeMinValue: 30n * JPYC - 1n,
        }),
      }),
    );
    expect(JSON.parse(hold.listValues[0])).not.toHaveProperty(
      'feeUncollected',
    );
  });

  it('保存後に feeConfig が null へ変わっても fee hash があれば保存済み obligation を回収', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'done';
    hold.enableMobileOrderFee = false;
    hold.listValues = [partialOrderRaw()];

    const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    expect(res.status).toBe(200);
    await flushAfterTasks();

    expect(feePairVerifySpy).toHaveBeenCalledTimes(1);
    expect(feePairVerifySpy.mock.calls[0][0]).toMatchObject({
      expected: { feeMinValue: 30n * JPYC - 1n },
    });
    expect(evalSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing', undefined],
    ['malformed', 'not-an-amount'],
    ['zero', '0'],
  ])(
    'feeExpectedAmount %s の旧/壊れ未収レコードは badge を消さず no-op',
    async (_label, feeExpectedAmount) => {
      hold.claimValue = null;
      hold.usedMarker = 'done';
      const raw = partialOrderRaw(TXHASH, { feeExpectedAmount });
      hold.listValues = [raw];

      const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
      expect(res.status).toBe(200);
      await flushAfterTasks();

      expect(feePairVerifySpy).not.toHaveBeenCalled();
      expect(evalSpy).not.toHaveBeenCalled();
      expect(hold.listValues).toEqual([raw]);
      expect(JSON.parse(hold.listValues[0])).toHaveProperty(
        'feeUncollected',
        true,
      );
    },
  );

  it('fresh POST が feeTxHash を含む場合も既存応答後の after で未収を解除', async () => {
    hold.verify = {
      ok: true,
      value: 970n * JPYC,
      receiptFrom: CUSTOMER,
      directValue: 970n * JPYC,
    };

    const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, orderId: 'oid-1' });
    await flushAfterTasks();

    expect(feePairVerifySpy).toHaveBeenCalledTimes(1);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(hold.listValues[0])).not.toHaveProperty(
      'feeUncollected',
    );
  });

  it('done duplicate の feeTxHash が不正・検証不成立なら未収フラグを解除しない', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'done';
    const raw = partialOrderRaw();
    hold.listValues = [raw];

    const invalid = await POST(req(goodBody({ feeTxHash: '0xnope' })));
    expect(invalid.status).toBe(200);
    await flushAfterTasks();
    expect(feePairVerifySpy).not.toHaveBeenCalled();
    expect(evalSpy).not.toHaveBeenCalled();
    expect(hold.listValues).toEqual([raw]);

    pushNotify.afterTasks = [];
    hold.feePairVerify = { ok: false, reason: 'amount_too_low' };
    const unverified = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    expect(unverified.status).toBe(200);
    await flushAfterTasks();
    expect(feePairVerifySpy).toHaveBeenCalledTimes(1);
    expect(evalSpy).not.toHaveBeenCalled();
    expect(hold.listValues).toEqual([raw]);
  });

  it('broadcast 直後の tx_not_found は after 内で bounded retry して同じ fee hash を回復', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'done';
    hold.listValues = [partialOrderRaw()];
    hold.feePairVerifyQueue = [
      { ok: false, reason: 'tx_not_found' },
      { ok: true, value: 30n * JPYC, blockNumber: 2n },
    ];

    const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    expect(res.status).toBe(200);
    await flushAfterTasks();

    expect(feePairVerifySpy).toHaveBeenCalledTimes(2);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(hold.listValues[0])).not.toHaveProperty(
      'feeUncollected',
    );
  });

  it.each(['payer_mismatch', 'fee_before_merchant'])(
    '無関係な fee receipt (%s) では未収フラグを解除しない',
    async (reason) => {
      hold.claimValue = null;
      hold.usedMarker = 'done';
      const raw = partialOrderRaw();
      hold.listValues = [raw];
      hold.feePairVerify = { ok: false, reason };

      const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, duplicate: true });
      await flushAfterTasks();

      expect(feePairVerifySpy).toHaveBeenCalledTimes(1);
      expect(evalSpy).not.toHaveBeenCalled();
      expect(hold.listValues).toEqual([raw]);
      expect(warnSpy).toHaveBeenCalledWith(
        'order.notify.fee_reconcile_verify_failed',
        expect.objectContaining({ reason }),
      );
    },
  );

  it('同じ fee tx は別注文の未収解除へ replay できない', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'done';
    hold.listValues = [partialOrderRaw(), partialOrderRaw(SECOND_TXHASH)];

    await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    await flushAfterTasks();
    pushNotify.afterTasks = [];
    await POST(
      req(goodBody({ txHash: SECOND_TXHASH, feeTxHash: FEE_TXHASH })),
    );
    await flushAfterTasks();

    const first = JSON.parse(hold.listValues[0]);
    const second = JSON.parse(hold.listValues[1]);
    expect(first.feeUncollected).toBeUndefined();
    expect(first.feeExpectedAmount).toBeUndefined();
    expect(first.feeExpectedAmountAlt).toBeUndefined();
    expect(second.feeUncollected).toBe(true);
    expect(second.feeExpectedAmount).toBe(
      (30n * JPYC - 1n).toString(),
    );
    expect(second.feeExpectedAmountAlt).toBe((30n * JPYC).toString());
    expect(evalSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(
      'order.notify.fee_reconcile_replay',
      expect.objectContaining({ chainId: 80002, merchant: MERCHANT }),
    );
  });

  it('global claim 導入前の billing:settled tx も同一 Lua で未収解除へ流用拒否', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'done';
    const raw = partialOrderRaw();
    hold.listValues = [raw];
    hold.feeUsedKeys.add(`billing:settled:80002:${FEE_TXHASH}`);

    const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    expect(res.status).toBe(200);
    await flushAfterTasks();

    expect(evalSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(hold.listValues[0])).toHaveProperty(
      'feeUncollected',
      true,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'order.notify.fee_reconcile_replay',
      expect.objectContaining({ chainId: 80002 }),
    );
  });

  it('未収解除 CAS 競合時は再読込し、同時の fulfilled 更新を保持する', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'done';
    const raw = partialOrderRaw();
    const fulfilledRaw = partialOrderRaw(TXHASH, { fulfilled: true });
    hold.listValues = [raw];
    hold.evalResults = [{ value: 0, replacement: fulfilledRaw }];

    await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    await flushAfterTasks();

    expect(evalSpy).toHaveBeenCalledTimes(2);
    const stored = JSON.parse(hold.listValues[0]);
    expect(stored.fulfilled).toBe(true);
    expect(stored.feeUncollected).toBeUndefined();
    expect(stored.feeExpectedAmount).toBeUndefined();
    expect(stored.feeExpectedAmountAlt).toBeUndefined();
  });

  it('二段ロック: pending 中の重複 POST → 409 processing・偽 duplicate を返さない (P2)', async () => {
    hold.claimValue = null; // pending nx クレーム衝突
    hold.usedMarker = 'pending'; // まだ検証中 (done へ未昇格)
    const res = await POST(req(goodBody()));
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json).toMatchObject({ ok: false, error: 'processing' });
    expect(json.duplicate).toBeUndefined(); // 検証成功前に duplicate を偽装しない
    expect(lpushSpy).not.toHaveBeenCalled();
  });

  it('pending 409 の feeTxHash も after reconciliation に渡し、保存済み受注を回復', async () => {
    hold.claimValue = null;
    hold.usedMarker = 'pending';
    hold.listValues = [partialOrderRaw()];

    const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'processing' });
    await flushAfterTasks();

    expect(feePairVerifySpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(hold.listValues[0])).not.toHaveProperty(
      'feeUncollected',
    );
  });

  it('二段ロック: pending 失効後 (used キー不在) の再 POST は fresh クレームされ保存される (P1-F: 復旧可能)', async () => {
    // maxDuration タイムアウトで pending が自然失効した後の再送を emulate: nx クレームが再び成功する。
    hold.claimValue = 'OK'; // pending 失効済 = キー不在 → 新規クレーム成立
    hold.verify = {
      ok: true,
      value: 1000n * JPYC,
      sameSourceFeeValue: 100n * JPYC,
    };
    const res = await POST(req(goodBody()));
    await flushAfterTasks();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, orderId: 'oid-1' });
    expect(getSpy).not.toHaveBeenCalled(); // fresh クレームゆえ done/pending 読み分けに入らない
    expect(hold.listValues).toHaveLength(1); // 正規注文が保存される (72h 消失しない)
  });

  it('on-chain 検証 失敗 (amount_too_low) → 422・クレーム解放・未保存', async () => {
    hold.verify = { ok: false, reason: 'amount_too_low' };
    const res = await POST(req(goodBody()));
    expect(res.status).toBe(422);
    expect(delSpy).toHaveBeenCalled(); // usedKey 解放
    expect(lpushSpy).not.toHaveBeenCalled();
  });

  it('on-chain 検証 rpc_error → 503 (retryable)', async () => {
    hold.verify = { ok: false, reason: 'rpc_error' };
    expect((await POST(req(goodBody()))).status).toBe(503);
  });

  it('正常: 検証成功 → 実着金額を権威保存 (kvLpush)・冪等鍵は txHash のみ', async () => {
    hold.verify = {
      ok: true,
      value: 1000n * JPYC,
      sameSourceFeeValue: 100n * JPYC,
    };
    const res = await POST(req(goodBody()));
    await flushAfterTasks();
    expect(res.status).toBe(200);
    // ステージ1: pending クレームは txHash のみ (merchant/items を含めない) + **短 TTL** (自然失効で P1-F 復旧)。
    expect(setSpy).toHaveBeenCalledWith(
      `order:used:80002:${TXHASH}`,
      'pending',
      { nx: true, ttlSec: 120 },
    );
    // ステージ2: 保存確定後に done へ昇格。寿命は ORDER_DONE_TTL_SEC (7 日・第 7 回レビュー C10/R6)。
    // 30 分の受理窓 (A2a) の外の tx はマーカーが無くても tx_too_old で受理されないので、恒久である必要はない。
    const promote = setSpy.mock.calls.find(
      (c) => String(c[0]).startsWith('order:used:') && c[1] === 'done',
    );
    expect(promote).toBeDefined();
    expect(promote![0]).toBe(`order:used:80002:${TXHASH}`);
    expect(promote![2]).toEqual({ ttlSec: ORDER_DONE_TTL_SEC });
    // 受注を merchant のリストへ。保存値は実着金 (verify.value)・table は description 由来。
    expect(evalSpy).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('LPUSH'"),
      [
        `order:list:${MERCHANT.toLowerCase()}`,
        `payment:claimed:80002:${TXHASH}`,
        `billing:settled:80002:${TXHASH}`,
      ],
      expect.any(Array),
    );
    const stored = latestStoredOrder();
    expect(stored.amount).toBe((1000n * JPYC).toString()); // 実着金 (権威)
    expect(stored.table).toBe('テーブル 5');
    expect(stored.items).toEqual([{ name: 'ブレンド', qty: 2, price: '500' }]);
    expect('amountMismatch' in stored).toBe(false);
    expect('amountUnchecked' in stored).toBe(false);
    expect('feeUncollected' in stored).toBe(false);
    expect('feeExpectedAmount' in stored).toBe(false);
    // 応答後の付帯処理 = 月次メトリクスと push の 2 本 (どちらも after() で完了させる・第 7 回レビュー F9)。
    expect(pushNotify.after).toHaveBeenCalledTimes(2);
    expect(pushNotify.notify).toHaveBeenCalledWith(MERCHANT, 'order');
  });

  it.each([
    ['false', { feeUncollected: false, feeAmount: '1' }],
    ['omit', { feeAmount: '1' }],
    ['numeric one', { feeUncollected: 1, feeAmount: '1' }],
  ])(
    'standard merchant leg は body %s poisoning に依存せず店舗設定から未収額を保存',
    async (_label, poison) => {
      hold.verify = {
        ok: true,
        value: 970n * JPYC,
        receiptFrom: CUSTOMER,
        directValue: 970n * JPYC,
      };
      const res = await POST(req(goodBody(poison)));
      expect(res.status).toBe(200);
      const stored = latestStoredOrder();
      expect(stored.feeUncollected).toBe(true);
      // gross=1000 JPYC の 3% と net=970 JPYC は床除算境界で 1 wei 衝突する。
      expect(stored.feeExpectedAmount).toBe(
        (30n * JPYC - 1n).toString(),
      );
      expect(stored.feeExpectedAmountAlt).toBe((30n * JPYC).toString());
    },
  );

  it('storefront 1% の gross=1000→net=990 は minimum/minimum+1を保存し正規10 JPYCを受理', async () => {
    hold.handle = {
      ok: true,
      record: {
        config: { to: MERCHANT },
        storefront: {
          chain: 'polygon',
          mode: 'storefront',
        },
      },
    };
    hold.verify = {
      ok: true,
      value: 990n * JPYC,
      receiptFrom: CUSTOMER,
      directValue: 990n * JPYC,
    };

    const created = await POST(req(goodBody()));
    expect(created.status).toBe(200);
    expect(latestStoredOrder()).toMatchObject({
      feeExpectedAmount: (10n * JPYC - 1n).toString(),
      feeExpectedAmountAlt: (10n * JPYC).toString(),
    });

    hold.claimValue = null;
    hold.usedMarker = 'done';
    hold.feePairVerify = {
      ok: true,
      value: 10n * JPYC,
      blockNumber: 2n,
    };
    pushNotify.afterTasks = [];
    const reconciled = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
    expect(reconciled.status).toBe(200);
    await flushAfterTasks();
    expect(latestStoredOrder()).not.toHaveProperty('feeUncollected');
    expect(feePairVerifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        expected: expect.objectContaining({
          feeMinValue: 10n * JPYC - 1n,
          feeAlternateValue: 10n * JPYC,
        }),
      }),
    );
  });

  it('同一 receipt の inline fee を原子 claim し、別注文の未収解除へ二重利用させない', async () => {
    hold.verify = {
      ok: true,
      value: 970n * JPYC,
      merchantSource: CUSTOMER,
      sameSourceFeeValue: 30n * JPYC,
    };

    const inline = await POST(
      req(goodBody({ txHash: FEE_TXHASH, orderId: 'inline-order' })),
    );
    expect(inline.status).toBe(200);
    expect(hold.feeUsedKeys).toContain(
      `payment:claimed:80002:${FEE_TXHASH}`,
    );
    expect(latestStoredOrder().feeUncollected).toBeUndefined();
    const inlineScript = evalSpy.mock.calls[0][0] as string;
    expect(inlineScript.indexOf("redis.call('LPUSH'")).toBeLessThan(
      inlineScript.indexOf("redis.call('SET'"),
    );
    expect(inlineScript.indexOf("redis.call('SET'")).toBeLessThan(
      inlineScript.indexOf("redis.call('LSET'"),
    );

    // 注文 A は先に merchant leg だけ確定して未収。上の inline receipt を feeTxHash として再提出する。
    hold.claimValue = null;
    hold.usedMarker = 'done';
    hold.listValues = [partialOrderRaw(TXHASH)];
    pushNotify.afterTasks = [];
    const replay = await POST(
      req(goodBody({ txHash: TXHASH, feeTxHash: FEE_TXHASH })),
    );
    expect(replay.status).toBe(200);
    await flushAfterTasks();

    expect(latestStoredOrder()).toMatchObject({
      feeUncollected: true,
      feeExpectedAmount: (30n * JPYC - 1n).toString(),
      feeExpectedAmountAlt: (30n * JPYC).toString(),
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'order.notify.fee_reconcile_replay',
      expect.objectContaining({ chainId: 80002 }),
    );
  });

  it('店舗負担でも第2 gross preimage が無い net は minimum 1候補だけを保存', async () => {
    hold.verify = {
      ok: true,
      value: 970n * JPYC + 1n,
      receiptFrom: CUSTOMER,
      directValue: 970n * JPYC + 1n,
    };

    const res = await POST(req(goodBody()));
    expect(res.status).toBe(200);
    const stored = latestStoredOrder();
    expect(stored.feeExpectedAmount).toBe((30n * JPYC).toString());
    expect(stored.feeExpectedAmountAlt).toBeUndefined();
  });

  it('customer 負担は direct merchant 全額から exact fee を保存', async () => {
    hold.handle = {
      ok: true,
      record: {
        config: { to: MERCHANT },
        storefront: {
          chain: 'polygon',
          mode: 'preorder',
          feePayer: 'customer',
        },
      },
    };
    hold.verify = {
      ok: true,
      value: 1000n * JPYC,
      receiptFrom: CUSTOMER,
      directValue: 1000n * JPYC,
    };

    await POST(req(goodBody({ feeUncollected: false, feeAmount: '1' })));
    const stored = latestStoredOrder();
    expect(stored.feeExpectedAmount).toBe((30n * JPYC).toString());
    expect(stored.feeExpectedAmountAlt).toBeUndefined();
  });

  it('receipt.from と Transfer.from が違う helper/4337 支払いも fee 無しなら未収扱い', async () => {
    hold.verify = {
      ok: true,
      value: 970n * JPYC,
      receiptFrom: CUSTOMER,
      directValue: 969n * JPYC,
    };

    await POST(
      req(goodBody({ feeUncollected: true, feeAmount: (30n * JPYC).toString() })),
    );
    const stored = latestStoredOrder();
    expect(stored.feeUncollected).toBe(true);
    expect(stored.feeExpectedAmount).toBe(
      (30n * JPYC - 1n).toString(),
    );
    expect(stored.feeExpectedAmountAlt).toBe((30n * JPYC).toString());
  });

  it('merchant 着金と同じ source が同一 receipt で期待 fee を払う relay/batch は徴収済み', async () => {
    hold.verify = {
      ok: true,
      value: 970n * JPYC,
      merchantSource: '0x2222222222222222222222222222222222222222',
      sameSourceFeeValue: 30n * JPYC - 1n,
    };

    await POST(req(goodBody({ feeUncollected: true, feeAmount: '1' })));
    const stored = latestStoredOrder();
    expect('feeUncollected' in stored).toBe(false);
    expect('feeExpectedAmount' in stored).toBe(false);
  });

  it('mobile fee flag OFF は direct standard merchant leg でも未収フィールドを足さない', async () => {
    hold.enableMobileOrderFee = false;
    hold.verify = {
      ok: true,
      value: 970n * JPYC,
      receiptFrom: CUSTOMER,
      directValue: 970n * JPYC,
    };

    await POST(req(goodBody({ feeUncollected: true })));
    const stored = latestStoredOrder();
    expect('feeUncollected' in stored).toBe(false);
    expect('feeExpectedAmount' in stored).toBe(false);
  });

  it('金額不一致 advisory: dust receipt でも拒否せず ok:true で保存し amountMismatch を立てる', async () => {
    hold.verify = { ok: true, value: JPYC }; // declared=1000 JPYC, receipt=1 JPYC
    const res = await POST(req(goodBody()));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, orderId: 'oid-1' });
    expect(hold.listValues).toHaveLength(1);
    const stored = latestStoredOrder();
    expect(stored.amount).toBe(JPYC.toString());
    expect(stored.amountMismatch).toBe(true);
    expect('amountUnchecked' in stored).toBe(false);
  });

  it('pickupAt (preorder・near-future ms) を保存・窓外/不正は除外 (Phase 4)', async () => {
    const at = Date.now() + 30 * 60 * 1000; // 30 分後 (near-future 窓内)
    await POST(req(goodBody({ pickupAt: at })));
    const stored = latestStoredOrder();
    expect(stored.pickupAt).toBe(at);
    // 負値は除外。
    setSpy.mockClear();
    await POST(req(goodBody({ txHash: `0x${'d'.repeat(64)}`, pickupAt: -5 })));
    expect('pickupAt' in latestStoredOrder()).toBe(false);
    // 窓外 (1年後) も除外 (極端値で受注表示を汚さない)。
    setSpy.mockClear();
    await POST(
      req(goodBody({ txHash: `0x${'e'.repeat(64)}`, pickupAt: Date.now() + 365 * 24 * 3600 * 1000 })),
    );
    expect('pickupAt' in latestStoredOrder()).toBe(false);
  });

  it('customerMemo を sanitize して保存し、超過は 120 字に切り詰め・不正値は除外', async () => {
    await POST(req(goodBody({ customerMemo: '  卵\u0000\nなし  ' })));
    let stored = latestStoredOrder();
    expect(stored.customerMemo).toBe('卵なし');

    setSpy.mockClear();
    await POST(
      req(goodBody({ txHash: `0x${'d'.repeat(64)}`, customerMemo: 'あ'.repeat(130) })),
    );
    stored = latestStoredOrder();
    expect(stored.customerMemo).toBe('あ'.repeat(120));

    setSpy.mockClear();
    await POST(req(goodBody({ txHash: `0x${'e'.repeat(64)}`, customerMemo: 42 })));
    stored = latestStoredOrder();
    expect('customerMemo' in stored).toBe(false);
  });

  it('standard mode (merchantTxHash) も txHash として受理', async () => {
    const body = goodBody();
    delete (body as Record<string, unknown>).txHash;
    (body as Record<string, unknown>).merchantTxHash = TXHASH;
    expect((await POST(req(body))).status).toBe(200);
    // relay の証拠が無い (通常の送金) 注文は、受け渡し時の確認を促す印を付けて保存する (追加のみ)。
    expect(latestStoredOrder().unboundPayment).toBe(true);
  });

  it('statusToken あり + enableOrderPickup ON → 注文状況の逆引きポインタ保存 (order:sv:<token>=所在・nx)', async () => {
    const res = await POST(req(goodBody({ statusToken: STATUS_TOKEN })));
    expect(res.status).toBe(200);
    const svCall = setSpy.mock.calls.find((c) => String(c[0]).startsWith('order:sv:'));
    expect(svCall).toBeDefined();
    expect(svCall![0]).toBe(`order:sv:${STATUS_TOKEN}`);
    // 受付番号と保存時刻は、保存した注文と同じ値 (同じ txHash の注文が 2 件あっても、この注文だけを指す・監査 R2-H-04)。
    const saved = latestStoredOrder();
    expect(saved).toMatchObject({ orderId: 'oid-1', ts: Date.now() });
    expect(JSON.parse(svCall![1] as string)).toEqual({
      merchant: MERCHANT,
      chainId: 80002,
      txHash: TXHASH,
      orderId: saved.orderId,
      ts: saved.ts,
    });
    expect(svCall![2]).toMatchObject({ nx: true });
  });

  it('注文の保存とポインタの保存の間に時計が進んでも、ポインタは保存した注文の保存時刻を持つ', async () => {
    // KV へ書くたびに時計を 1ms 進める (本番では保存の往復のぶん時計が進む)。ポインタを書くときに時刻を取り直すと、
    // 保存した注文と一致せず、お客様の照会が 404 になる。
    const tick = () => void vi.setSystemTime(Date.now() + 1);
    lpushSpy.mockImplementation(tick);
    evalSpy.mockImplementation(tick);
    try {
      const startedAt = Date.now();
      expect((await POST(req(goodBody({ statusToken: STATUS_TOKEN })))).status).toBe(200);
      const svCall = setSpy.mock.calls.find((c) => String(c[0]).startsWith('order:sv:'));
      const pointer = parseOrderStatusPointer(svCall![1] as string);
      const restored = parseStoredOrder(hold.listValues[0])!;
      expect(Date.now()).toBeGreaterThan(restored.ts); // 保存の後に時計が進んでいる
      expect(restored.ts).toBeGreaterThanOrEqual(startedAt);
      expect(pointer!.identity).toEqual({ orderId: 'oid-1', ts: restored.ts });
    } finally {
      lpushSpy.mockReset();
      evalSpy.mockReset();
    }
  });

  it('受付番号を省いた注文 (番号 = 66 文字の txHash) のポインタは、読み戻した注文と同じ 64 文字の番号を持つ', async () => {
    const res = await POST(req(goodBody({ statusToken: STATUS_TOKEN, orderId: undefined })));
    expect(res.status).toBe(200);
    const svCall = setSpy.mock.calls.find((c) => String(c[0]).startsWith('order:sv:'));
    const pointer = parseOrderStatusPointer(svCall![1] as string);
    const restored = parseStoredOrder(hold.listValues[0])!;
    expect(TXHASH).toHaveLength(66);
    expect(restored.orderId).toBe(TXHASH.slice(0, 64));
    // 切らずに 66 文字を書くと、ポインタの識別子が読めず (= null)、注文状況が 404 になる。
    expect(pointer).toEqual({
      merchant: MERCHANT,
      chainId: 80002,
      txHash: TXHASH,
      identity: { orderId: restored.orderId, ts: restored.ts },
    });
    expect(orderMatchesIdentity(restored, pointer!.identity!)).toBe(true);
  });

  it('ポインタ保存が KV 失敗 → 受注は 200 (fail-quiet) だが warn で surface (silent failure 防止・LARP #3)', async () => {
    hold.pointerSetFails = true;
    const res = await POST(req(goodBody({ statusToken: STATUS_TOKEN })));
    expect(res.status).toBe(200); // 受注/決済は止めない
    expect((await res.json()).ok).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      'order.notify.pointer_failed',
      expect.objectContaining({ reason: 'network_error', merchant: MERCHANT }),
    );
  });

  it('ポインタ保存が成功 → pointer_failed の warn は出さない', async () => {
    await POST(req(goodBody({ statusToken: STATUS_TOKEN })));
    expect(warnSpy.mock.calls.some((c) => c[0] === 'order.notify.pointer_failed')).toBe(false);
  });

  it('enableOrderPickup OFF → statusToken があってもポインタを保存しない (完全 inert)', async () => {
    hold.enableOrderPickup = false;
    expect((await POST(req(goodBody({ statusToken: STATUS_TOKEN })))).status).toBe(200);
    expect(setSpy.mock.calls.some((c) => String(c[0]).startsWith('order:sv:'))).toBe(false);
  });

  it('statusToken が不正形式 → ポインタを保存しない (受注は成立)', async () => {
    expect((await POST(req(goodBody({ statusToken: 'too-short' })))).status).toBe(200);
    expect(setSpy.mock.calls.some((c) => String(c[0]).startsWith('order:sv:'))).toBe(false);
  });

  it('statusToken 無し (通常注文) → ポインタ無し (既存挙動不変)', async () => {
    await POST(req(goodBody()));
    expect(setSpy.mock.calls.some((c) => String(c[0]).startsWith('order:sv:'))).toBe(false);
  });
});

describe('A2c binding rejection precedes side effects', () => {
  it.each([false, true])('malformed present binding is rejected even with enforcement=%s', async (enforce) => {
    vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', enforce ? 'true' : 'false');
    const response = await POST(req(goodBody({ bind: { v: 2 }, statusToken: STATUS_TOKEN, feeTxHash: FEE_TXHASH })));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ ok: false, error: 'order_binding_mismatch' });
    expect(lpushSpy).not.toHaveBeenCalled();
    expect(evalSpy).not.toHaveBeenCalled();
    expect(setSpy.mock.calls.some(([key]) => String(key).startsWith('order:sv:'))).toBe(false);
    expect(pushNotify.after).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
  it.each(['done', 'pending'] as const)('malformed %s replay never queues fee reconciliation', async (marker) => {
    hold.claimValue = null;
    hold.usedMarker = marker;
    hold.listValues = [partialOrderRaw()];
    const response = await POST(req(goodBody({ bind: null, feeTxHash: FEE_TXHASH })));
    expect(response.status).toBe(422);
    expect(pushNotify.after).not.toHaveBeenCalled();
    expect(evalSpy).not.toHaveBeenCalled();
    expect(delSpy).not.toHaveBeenCalled();
  });
});

for (const mode of ['free', 'recover'] as const) {
  describe(`A2c ${mode} on-chain binding`, () => {
    function fixture() {
      hold.forwarder = BIND_FORWARDER;
      const f = bindingFixture(mode, { ...goodBody({ statusToken: STATUS_TOKEN, customerMemo: 'no ice', pickupAt: Date.now() + 60_000 }), handle: 'alice', tokenAddress: resolveDeployment('jpyc', 80002)!.address });
      hold.verify = { ok: true, value: 5000n * JPYC, receiptLogs: f.logs };
      return f;
    }
    // 保存は KV に入ったが応答が失われると、route は 503 を返し、画面が同じ内容を送り直す。同じ注文が 2 行になる。
    it('保存の応答が失われた後の送り直し: 同じ結びつけの 2 行になり、先の行だけを準備完了にしても照会に届く', async () => {
      const f = fixture();
      hold.saveResponseLost = true;
      expect((await POST(req(f.body))).status).toBe(503);
      expect(hold.listValues).toHaveLength(1);
      expect(setSpy.mock.calls.some((c) => String(c[0]).startsWith('order:sv:'))).toBe(false);
      // 受付中の印 (pending) は戻してある = 同じ支払いをもう一度送れる (この mock の nx は常に成功するので、ここで確かめる)。
      const claimKeys = setSpy.mock.calls.filter((c) => String(c[0]).startsWith('order:used:')).map((c) => c[0]);
      expect(claimKeys.length).toBeGreaterThan(0);
      for (const key of claimKeys) expect(delSpy).toHaveBeenCalledWith(key);

      vi.setSystemTime(Date.now() + 2_000);
      expect((await POST(req(f.body))).status).toBe(200);
      const rows = hold.listValues.map((raw) => parseStoredOrder(raw)!);
      expect(rows).toHaveLength(2);
      expect(rows[0].ts).toBeGreaterThan(rows[1].ts);
      expect(rows[0].bindingDigest).toMatch(/^0x[0-9a-f]{64}$/);
      expect(rows[1].bindingDigest).toBe(rows[0].bindingDigest);

      // ポインタは後から保存した行を指す (先の保存はポインタの前に 503 で終わっている)。
      const svCall = setSpy.mock.calls.find((c) => String(c[0]).startsWith('order:sv:'));
      const pointer = parseOrderStatusPointer(svCall![1] as string)!;
      expect(pointer.identity).toEqual(orderIdentityOf(rows[0]));
      // お店が先の行 (ホールでは先に並ぶ) だけを準備完了にしても、照会が選ぶ行は ready。
      const afterStaff = [rows[0], { ...rows[1], ready: true as const }];
      expect(selectOrderForStatus(afterStaff, pointer)).toBe(afterStaff[1]);
    });

    it('accepts the opening and exact observed POST replay without using the receipt-wide amount', async () => {
      const f = fixture();
      expect((await POST(req(f.body))).status).toBe(200);
      expect(latestStoredOrder()).toMatchObject({ orderId: f.order.orderId, amount: String(1000n * JPYC), customerMemo: 'no ice', table: f.order.description });
      expect(latestStoredOrder().bindingDigest).toMatch(/^0x[0-9a-f]{64}$/);
      // 注文に結びついた relay の支払いには印を付けない。
      expect(latestStoredOrder()).not.toHaveProperty('unboundPayment');
      hold.claimValue = null;
      expect(await (await POST(req(f.body))).json()).toEqual({ ok: true, duplicate: true });
    });
    it.each(['items', 'statusToken', 'description', 'customerMemo', 'orderId', 'pickupAt', 'secret', 'salt'])('rejects substituted %s before all order/fee/push/pointer effects; original still succeeds', async (field) => {
      const f = fixture();
      const changed: Record<string, unknown> = { ...f.body, feeTxHash: FEE_TXHASH };
      if (field === 'items') changed.items = [{ name: 'stolen', qty: 1, price: '1000' }];
      else if (field === 'statusToken') changed.statusToken = 'q'.repeat(43);
      else if (field === 'pickupAt') changed.pickupAt = f.order.pickupAt + 1;
      else if (field === 'secret' || field === 'salt') changed.bind = { ...f.bind, secret: field === 'salt' ? f.salt : `0x${'00'.repeat(32)}` };
      else changed[field] = 'stolen';
      expect(await (await POST(req(changed))).json()).toEqual({ ok: false, error: 'order_binding_mismatch' });
      expect(lpushSpy).not.toHaveBeenCalled(); expect(evalSpy).not.toHaveBeenCalled(); expect(pushNotify.after).not.toHaveBeenCalled();
      expect(setSpy.mock.calls.some(([key]) => String(key).startsWith('order:sv:'))).toBe(false);
      expect(delSpy).toHaveBeenCalled();
      expect((await POST(req(f.body))).status).toBe(200);
    });
    it.each([false, true])('only completely absent binding receives migration treatment (enforce=%s)', async (enforce) => {
      const f = fixture();
      vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', enforce ? 'true' : 'false');
      const { bind: _bind, ...body } = f.body;
      const res = await POST(req(body));
      expect(res.status).toBe(enforce ? 422 : 200);
      if (!enforce) {
        expect(latestStoredOrder().bindingMissing).toBe(true);
        // relay の移行扱いは赤い警告 (bindingMissing) だけ。通常の送金の注記は重ねない。
        expect(latestStoredOrder()).not.toHaveProperty('unboundPayment');
      }
      else expect(lpushSpy).not.toHaveBeenCalled();
    });
    it.each([false, true])('rejects incomplete binding under enforce=%s', async (enforce) => {
      const f = fixture(); vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', enforce ? 'true' : 'false');
      expect((await POST(req({ ...f.body, bind: { v: 1 } }))).status).toBe(422);
    });
    it.each(['done', 'pending'] as const)('substituted %s replay cannot reconcile fees or release someone else’s claim', async (marker) => {
      const f = fixture(); hold.claimValue = null; hold.usedMarker = marker;
      expect((await POST(req({ ...f.body, statusToken: 'q'.repeat(43), feeTxHash: FEE_TXHASH }))).status).toBe(422);
      expect(pushNotify.after).not.toHaveBeenCalled(); expect(evalSpy).not.toHaveBeenCalled(); expect(delSpy).not.toHaveBeenCalled();
    });
    it('keeps first-notify freshness while acknowledging old completed identical notifications', async () => {
      const f = fixture(); getBlockSpy.mockResolvedValue({ timestamp: BigInt(Date.now() / 1000 - 1801) });
      expect(await (await POST(req(f.body))).json()).toEqual({ ok: false, error: 'tx_too_old' });
      hold.claimValue = null; hold.usedMarker = 'done';
      expect(await (await POST(req(f.body))).json()).toEqual({ ok: true, duplicate: true });
    });
    it('rejects forged authorization emitters and missing settlement evidence', async () => {
      const f = fixture();
      hold.verify = { ok: true, value: 1000n * JPYC, receiptLogs: f.logs.map((log, i) => i === 0 ? { ...log, address: OTHER } : log) };
      expect((await POST(req(f.body))).status).toBe(422);
      hold.verify = { ok: true, value: 1000n * JPYC, receiptLogs: mode === 'recover' ? f.logs.slice(0, -1) : f.logs.slice(1) };
      expect((await POST(req(f.body))).status).toBe(422);
    });
    it('rejects ambiguous free batches, but attributes recover only to the selected settlement', async () => {
      const f = fixture();
      hold.verify = { ok: true, value: 9000n * JPYC, receiptLogs: [...f.logs, bindTransfer(f.order.tokenAddress, BIND_PAYER, f.order.merchant, 8000n * JPYC)] };
      const res = await POST(req(f.body));
      expect(res.status).toBe(mode === 'free' ? 422 : 200);
      if (mode === 'recover') expect(latestStoredOrder().amount).toBe(String(1000n * JPYC));
    });
  });
}

it('A2c standard fee follow-up preserves original items, order and binding warning', async () => {
  hold.claimValue = null;
  hold.listValues = [partialOrderRaw(TXHASH, { bindingMissing: true, orderId: 'original', items: [{ name: 'original', qty: 1, price: '1000' }] })];
  expect(await (await POST(req(goodBody({ feeTxHash: FEE_TXHASH, orderId: 'substituted', statusToken: 'q'.repeat(43) })))).json()).toEqual({ ok: true, duplicate: true });
  await flushAfterTasks();
  expect(latestStoredOrder()).toMatchObject({ orderId: 'original', items: [{ name: 'original', qty: 1, price: '1000' }], bindingMissing: true });
  expect(latestStoredOrder().feeUncollected).toBeUndefined();
  expect(setSpy.mock.calls.some(([key]) => String(key).startsWith('order:sv:'))).toBe(false);
});

 it.each(['done', 'pending'] as const)('A2c bind-less %s fee follow-up responds before RPC even with enforcement on', async (marker) => {
  process.env.ENABLE_ORDER_BIND_ENFORCE = 'true';
  hold.claimValue = null; hold.usedMarker = marker;
  hold.verify = { ok: false, reason: 'rpc_error' };
  const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
  expect(res.status).toBe(marker === 'done' ? 200 : 409);
  expect(verifySpy).not.toHaveBeenCalled();
});

it.each(['free', 'recover'] as const)('A2c bind-less %s fee follow-up classifies relay evidence inside after and never claims a fee', async (mode) => {
  const f = bindingFixture(mode, { chainId: 80002, tokenAddress: resolveDeployment('jpyc', 80002)!.address, merchant: MERCHANT, handle: 'alice', orderId: 'id', items: [{ name: 'Tea', qty: 1, price: '1000' }] });
  hold.forwarder = mode === 'recover' ? BIND_FORWARDER : null;
  pushNotify.deferAfter = true;
  hold.claimValue = null;
  hold.listValues = [partialOrderRaw(TXHASH)];
  hold.feePairVerify = { ok: true, value: JPYC, blockNumber: 2n, receiptLogs: f.logs };
  const before = [...hold.listValues];
  const res = await POST(req(goodBody({ feeTxHash: FEE_TXHASH })));
  expect(await res.json()).toEqual({ ok: true, duplicate: true });
  expect(verifySpy).not.toHaveBeenCalled(); expect(feePairVerifySpy).not.toHaveBeenCalled();
  await flushAfterTasks();
  expect(feePairVerifySpy).toHaveBeenCalledOnce();
  expect(hold.listValues).toEqual(before); expect(evalSpy).not.toHaveBeenCalled();
});
it('A2c verified duplicate reports an OFF migration winner without acknowledging the victim order', async () => {
  const f = bindingFixture('free', { chainId: 80002, tokenAddress: resolveDeployment('jpyc', 80002)!.address, merchant: MERCHANT, handle: 'alice', orderId: 'victim', items: [{ name: 'Tea', qty: 1, price: '1000' }], statusToken: STATUS_TOKEN });
  hold.verify = { ok: true, value: 1000n * JPYC, receiptLogs: f.logs };
  hold.claimValue = null;
  hold.listValues = [partialOrderRaw(f.body.txHash, { bindingMissing: true })];
  const before = [...hold.listValues];
  expect(await (await POST(req(f.body))).json()).toEqual({ ok: true, duplicate: true, bindingConflict: true });
  expect(hold.listValues).toEqual(before);
  expect(lpushSpy).not.toHaveBeenCalled(); expect(evalSpy).not.toHaveBeenCalled();
  expect(delSpy).not.toHaveBeenCalled(); expect(pushNotify.after).not.toHaveBeenCalled();
  expect(setSpy.mock.calls.some(([key]) => String(key).startsWith('order:sv:'))).toBe(false);
});

// 店舗の値引き (plans/discount-common.md): 金額確認の期待額 = 申告明細の合計 − 公開設定の値引き (body の値引きは使わない)。
describe('POST /api/order/notify — 店舗の値引き', () => {
  function withDiscount(discount: unknown) {
    hold.handle = {
      ok: true,
      record: {
        config: { to: MERCHANT },
        storefront: { chain: 'polygon', mode: 'preorder', feePayer: 'merchant', discount },
      },
    };
  }

  it('10% 引きの店: 1,000 の注文に 873 着金 (900 − 3%) は金額一致・受注に値引き 100 を残す', async () => {
    withDiscount({ kind: 'percent', value: '10' });
    hold.verify = { ok: true, value: 873n * JPYC };
    const res = await POST(req(goodBody({ discount: '100' })));
    expect(res.status).toBe(200);
    const stored = latestStoredOrder();
    expect('amountMismatch' in stored).toBe(false);
    expect(stored.discount).toBe((100n * JPYC).toString());
  });

  it('定価で払った注文 (お客様の画面に値引きが無い・違う) には値引きを出さない (金額確認は公開設定のまま)', async () => {
    withDiscount({ kind: 'percent', value: '10' });
    hold.verify = { ok: true, value: 970n * JPYC };
    await POST(req(goodBody()));
    let stored = latestStoredOrder();
    expect('amountMismatch' in stored).toBe(false);
    expect('discount' in stored).toBe(false);
    setSpy.mockClear();
    hold.listValues = [];
    await POST(req(goodBody({ txHash: `0x${'d'.repeat(64)}`, discount: '999' })));
    stored = latestStoredOrder();
    expect('discount' in stored).toBe(false);
  });

  it('値引きのない店で同じ着金なら従来どおり金額不一致 (値引きは付けない)', async () => {
    hold.verify = { ok: true, value: 873n * JPYC };
    await POST(req(goodBody({ discount: '100' })));
    const stored = latestStoredOrder();
    expect(stored.amountMismatch).toBe(true);
    expect('discount' in stored).toBe(false);
  });

  it('値引き後より少ない着金は金額不一致・値引きは出さない (申告合計 / 実着金の表示に任せる)', async () => {
    withDiscount({ kind: 'percent', value: '10' });
    hold.verify = { ok: true, value: 500n * JPYC };
    await POST(req(goodBody()));
    const stored = latestStoredOrder();
    expect(stored.amountMismatch).toBe(true);
    expect('discount' in stored).toBe(false);
  });

  it('壊れた値引きの設定は値引きなしとして扱う', async () => {
    withDiscount({ kind: 'percent', value: '150' });
    hold.verify = { ok: true, value: 1000n * JPYC };
    await POST(req(goodBody()));
    expect('discount' in latestStoredOrder()).toBe(false);
  });
});

// 第 9 回レビュー E-1: txHash はオンチェーンで公開される。txHash だけの枠だと、受取ウォレット宛ての
// 着金を見た第三者が同じ txHash を先に送って枠を使い切り、お客様の正規の通知が 429 で受注ボードに
// 出なかった (ORDER_BIND_ENFORCE の点灯後に効く)。枠は txHash と IP bucket (hashIpBucket) の組。
describe('E-1: the per-tx limiter is keyed by txHash and IP bucket', () => {
  const IP_A = '198.51.100.7'; // 攻撃者 (req() の既定の IP)
  const IP_B = '203.0.113.9'; // お客様
  // hashIpBucket の IPv4 (/32) と同じ HMAC を独立に計算し、鍵の形を固定する。
  const ipBucket = (ip: string) =>
    createHmac('sha256', E1_IP_SECRET).update(`ip:${ip}`).digest('hex');
  const txLimiterKey = (bucket: string, txHash = TXHASH) =>
    `relay:rl:order:tx:${txHash.toLowerCase()}:${bucket}`;
  const txLimiterKeys = () =>
    [...hold.rateLists.keys()].filter((key) => key.startsWith('relay:rl:order:tx:'));
  const noIpRequest = () =>
    new Request('http://localhost/api/order/notify?h=alice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(goodBody()),
    });

  beforeEach(() => {
    hold.realRateLimits = true;
    vi.stubEnv('IP_HASH_SECRET', E1_IP_SECRET);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('鍵は小文字の txHash + IP bucket (IPv4 /32 の HMAC)', async () => {
    hold.claimValue = null; // 既に登録済みの決済 (duplicate) = RPC に進まない
    await POST(req(goodBody({ txHash: `0x${'A'.repeat(64)}` }), '?h=alice', IP_A));
    await POST(req(goodBody(), '?h=alice', IP_B));
    expect(txLimiterKeys()).toEqual([
      txLimiterKey(ipBucket(IP_A)),
      txLimiterKey(ipBucket(IP_B)),
    ]);
  });

  it('IP A の同じ txHash の 6 回の拒否の後でも、IP B の正規の通知は 429 にならず登録される', async () => {
    // 攻撃者: 公開の着金を見て、同じ txHash で束縛の壊れた通知を IP A から送る (検証で 422)。
    for (let i = 0; i < 5; i++) {
      const res = await POST(req(goodBody({ bind: { v: 2 } }), '?h=alice', IP_A));
      expect(res.status).toBe(422);
    }
    // characterization: 同じ IP からは従来どおり 6 回目から 429 (検証へ進まない)。
    expect((await POST(req(goodBody({ bind: { v: 2 } }), '?h=alice', IP_A))).status).toBe(429);
    expect((await POST(req(goodBody(), '?h=alice', IP_A))).status).toBe(429);
    expect(verifySpy).toHaveBeenCalledTimes(5);
    expect(hold.listValues).toEqual([]);

    // お客様 (IP B) の正規の通知は自分の枠で通り、受注ボードに載る。
    const res = await POST(req(goodBody(), '?h=alice', IP_B));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, orderId: 'oid-1' });
    expect(hold.listValues).toHaveLength(1);
    expect(latestStoredOrder()).toMatchObject({ txHash: TXHASH, orderId: 'oid-1' });
    expect(verifySpy).toHaveBeenCalledTimes(6);
  });

  it('同じ NAT (同じ IP bucket) の別決済は互いの枠を使わない (鍵が txHash を含むまま)', async () => {
    for (let i = 1; i <= 16; i++) {
      const txHash = `0x${i.toString(16).padStart(64, '0')}`;
      expect((await POST(req(goodBody({ txHash }), '?h=alice', IP_A))).status).toBe(200);
    }
    expect(hold.listValues).toHaveLength(16);
    expect(verifySpy).toHaveBeenCalledTimes(16);
  });

  it("IP bucket が取れない要求 (secret 欠落・IP ヘッダ無し) は 'none' の 1 つの枠を共有する", async () => {
    hold.claimValue = null;
    vi.stubEnv('IP_HASH_SECRET', '');
    for (let i = 0; i < 4; i++) {
      expect((await POST(req(goodBody(), '?h=alice', i % 2 === 0 ? IP_A : IP_B))).status).toBe(200);
    }
    vi.stubEnv('IP_HASH_SECRET', E1_IP_SECRET);
    expect((await POST(noIpRequest())).status).toBe(200);
    // 'none' の枠は従来の txHash だけの鍵と同じ広さ: 6 回目は IP を替えても 429。
    vi.stubEnv('IP_HASH_SECRET', '');
    expect((await POST(req(goodBody(), '?h=alice', IP_B))).status).toBe(429);
    expect(txLimiterKeys()).toEqual([txLimiterKey('none')]);
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('IPv6 は /64 で 1 つの枠: 同じ /64 の別ホストは 6 回目で 429・別の /64 は通る', async () => {
    // hashIpBucket (/64) でなく hashIp (/128) にすると、ホスト部を替えるだけで同じ txHash を
    // 無制限に送れる。/64 を 1 つの利用者として数えることを固定する。
    hold.claimValue = null;
    for (let i = 1; i <= 5; i++) {
      expect((await POST(req(goodBody(), '?h=alice', `2001:db8:1:2::${i}`))).status).toBe(200);
    }
    expect((await POST(req(goodBody(), '?h=alice', '2001:db8:1:2:ffff::6'))).status).toBe(429);
    expect((await POST(req(goodBody(), '?h=alice', '2001:db8:1:3::1'))).status).toBe(200);
    expect(txLimiterKeys()).toEqual([
      txLimiterKey(ipBucket('2001:db8:1:2::')),
      txLimiterKey(ipBucket('2001:db8:1:3::')),
    ]);
  });

  it('tx の枠で拒否された要求は subnet の backstop を数えない (2 つの limiter の順)', async () => {
    hold.claimValue = null;
    const subnetCounters = () =>
      [...hold.rateCounters.entries()].filter(([key]) => key.startsWith('rl:read:order:'));
    for (let i = 0; i < 5; i++) {
      expect((await POST(req(goodBody(), '?h=alice', IP_A))).status).toBe(200);
    }
    expect(subnetCounters()).toEqual([[expect.stringMatching(/^rl:read:order:198\.51\.100\.0\/24:\d+$/), 5]]);
    // tx の枠 (先) で 429 になった要求は、subnet の枠 (後) に届かない。
    expect((await POST(req(goodBody(), '?h=alice', IP_A))).status).toBe(429);
    expect((await POST(req(goodBody(), '?h=alice', IP_A))).status).toBe(429);
    expect(subnetCounters()).toEqual([[expect.stringMatching(/^rl:read:order:198\.51\.100\.0\/24:\d+$/), 5]]);
  });

  it('ORDER_BIND_ENFORCE=ON: IP A からの不正な通知 5 回の後でも、IP B の正当な binding で登録できる', async () => {
    vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'true');
    hold.forwarder = BIND_FORWARDER;
    const f = bindingFixture('free', {
      ...goodBody({ statusToken: STATUS_TOKEN }),
      handle: 'alice',
      tokenAddress: resolveDeployment('jpyc', 80002)!.address,
    });
    hold.verify = { ok: true, value: 5000n * JPYC, receiptLogs: f.logs };
    // 攻撃者は secret を知らない: 束縛なし (ENFORCE で 422) と、secret を替えた束縛 (422) を交互に送る。
    const { bind: _bind, ...unbound } = f.body;
    const forged = { ...f.body, bind: { ...f.bind, secret: `0x${'00'.repeat(32)}` } };
    for (let i = 0; i < 5; i++) {
      const res = await POST(req(i % 2 === 0 ? unbound : forged, '?h=alice', IP_A));
      expect(res.status).toBe(422);
    }
    expect((await POST(req(f.body, '?h=alice', IP_A))).status).toBe(429);
    expect(hold.listValues).toEqual([]);

    const res = await POST(req(f.body, '?h=alice', IP_B));
    expect(res.status).toBe(200);
    expect(latestStoredOrder()).toMatchObject({ orderId: f.order.orderId, txHash: f.body.txHash });
    expect(latestStoredOrder().bindingDigest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(latestStoredOrder()).not.toHaveProperty('bindingMissing');
  });
});

// ENABLE_ORDER_BIND_ENFORCE の点灯判断に使う 3 つの warn (docs/DEPLOY_CHECKLIST.md §13.7)。どれも追加のみ (掟 12):
// 応答の status と body は足す前と同じ (この describe の応答の検証は、warn を足す前のコードでも通る)。
describe('ENABLE_ORDER_BIND_ENFORCE の観測の warn (binding_rejected / rate_limited / binding_missing_stored)', () => {
  const NEW_WARNS = [
    'order.notify.binding_rejected',
    'order.notify.rate_limited',
    'order.notify.binding_missing_stored',
  ];
  const warnsOf = (name: string) =>
    warnSpy.mock.calls.filter(([event]) => event === name).map(([, fields]) => fields as Record<string, unknown>);
  const expectNoNewWarns = () => {
    for (const name of NEW_WARNS) expect(warnsOf(name), name).toEqual([]);
  };
  const IP_PREFIX = '198.51.100.0/24'; // req() の既定の IP (198.51.100.7) の /24
  const subnetCounterKey = () => `rl:read:order:${IP_PREFIX}:${Math.floor(Date.now() / 60_000)}`;
  function relay(mode: 'free' | 'recover' = 'free') {
    hold.forwarder = BIND_FORWARDER;
    const f = bindingFixture(mode, {
      ...goodBody({ statusToken: STATUS_TOKEN }),
      handle: 'alice',
      tokenAddress: resolveDeployment('jpyc', 80002)!.address,
    });
    hold.verify = { ok: true, value: 5000n * JPYC, receiptLogs: f.logs };
    const { bind: _bind, ...unbound } = f.body;
    return { ...f, unbound };
  }

  describe('order.notify.binding_rejected (422 order_binding_mismatch)', () => {
    it('ON で bind の無い relay 通知: 応答は従来の 422 のまま、bind_required の warn を 1 回', async () => {
      vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'true');
      const f = relay();
      const res = await POST(req(f.unbound));
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ ok: false, error: 'order_binding_mismatch' });
      expect(lpushSpy).not.toHaveBeenCalled();
      expect(delSpy).toHaveBeenCalledWith(`order:used:80002:${f.body.txHash}`);
      expect(warnsOf('order.notify.binding_rejected')).toEqual([{
        reason: 'bind_required',
        enforce: true,
        bindPresent: false,
        chainId: 80002,
        merchant: MERCHANT,
        txHash: f.body.txHash,
      }]);
      expect(warnsOf('order.notify.binding_missing_stored')).toEqual([]);
    });

    it.each([
      ['壊れた bind (OFF)', false, 'bind_malformed'],
      ['壊れた bind (ON)', true, 'bind_malformed'],
      ['合わない bind (free の品物の差し替え)', false, 'free_unmatched'],
      ['合わない bind (recover の品物の差し替え)', false, 'settlement_unmatched'],
      ['標準の送金に付いた bind', false, 'bind_on_standard'],
    ] as const)('%s: 応答は従来の 422 のまま、理由と enforce を載せた warn を 1 回 (bind の中身・IP は載せない)', async (name, enforce, reason) => {
      vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', enforce ? 'true' : 'false');
      const f = relay(name.includes('recover') ? 'recover' : 'free');
      let body: Record<string, unknown> = { ...f.body, items: [{ name: 'stolen', qty: 1, price: '1000' }] };
      if (reason === 'bind_malformed') body = { ...f.body, bind: { v: 2, secret: f.bind.secret } };
      if (reason === 'bind_on_standard') {
        // relay の証拠が無い receipt (ふつうの ERC-20 送金) に bind を付けた通知。
        hold.forwarder = null;
        hold.verify = { ok: true, value: 1000n * JPYC, receiptLogs: [bindTransfer(f.order.tokenAddress, CUSTOMER, f.order.merchant, 1000n * JPYC)] };
        body = f.body;
      }
      const res = await POST(req(body));
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ ok: false, error: 'order_binding_mismatch' });
      expect(lpushSpy).not.toHaveBeenCalled();
      expect(evalSpy).not.toHaveBeenCalled();
      expect(warnsOf('order.notify.binding_rejected')).toEqual([{
        reason, enforce, bindPresent: true, chainId: 80002, merchant: MERCHANT, txHash: f.body.txHash,
      }]);
      const logged = JSON.stringify(warnSpy.mock.calls);
      expect(logged).not.toContain(f.bind.secret.slice(2));
      expect(logged).not.toContain('198.51.100');
      expect(logged).not.toContain('stolen');
    });

    it('同じ支払いの登録済みの後に、差し替えた bind で送り直しても 422 のまま warn を出す (既存の印は消さない)', async () => {
      const f = relay();
      hold.claimValue = null;
      hold.usedMarker = 'done';
      const res = await POST(req({ ...f.body, statusToken: 'q'.repeat(43) }));
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ ok: false, error: 'order_binding_mismatch' });
      expect(delSpy).not.toHaveBeenCalled();
      expect(warnsOf('order.notify.binding_rejected')).toEqual([expect.objectContaining({ reason: 'free_unmatched', bindPresent: true })]);
    });
  });

  describe('order.notify.rate_limited (429)', () => {
    // 429 の warn の間引きは route の module の状態 (プロセス内・枠ごと)。前の test の 429 の状態 (lastAtMs と、
    // 書かなかった数の suppressed) を持ち越さないよう、test ごとに route を読み直す (本番に test 用の reset は足さない)。
    // vitest 5.0.3 は同じ mock の module を並列に dynamic import すると 2 本目以降が実物に解決される
    // (tests/app/api/paid-hosted.test.ts のコメント) ので、1 本ずつ await して読む。
    let freshPOST: typeof POST;
    beforeEach(async () => {
      vi.resetModules();
      freshPOST = (await import('@/app/api/order/notify/route')).POST;
    });

    it('txHash の枠の 429: 応答は従来どおり、limiter: tx の warn を 1 回 (生 IP は載せない)', async () => {
      // 読み直す前の route (この file の static import) で 429 を重ねても、新しい route の数には入らない。
      hold.rateAllowed = false;
      for (let i = 0; i < 3; i++) expect((await POST(req(goodBody()))).status).toBe(429);
      warnSpy.mockClear();
      const res = await freshPOST(req(goodBody()));
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ ok: false, error: 'rate_limited' });
      expect(verifySpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
      expect(warnsOf('order.notify.rate_limited')).toEqual([{ limiter: 'tx', ipPrefix: IP_PREFIX, suppressed: 0 }]);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('198.51.100.7');
    });

    it('subnet の枠の 429: 応答は従来どおり、limiter: subnet の warn を 1 回', async () => {
      hold.realRateLimits = true;
      hold.rateCounters.set(subnetCounterKey(), 120); // この /24 は今の 1 分で 120 回を使い切った
      const res = await freshPOST(req(goodBody()));
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ ok: false, error: 'rate_limited' });
      expect(verifySpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
      expect(warnsOf('order.notify.rate_limited')).toEqual([{ limiter: 'subnet', ipPrefix: IP_PREFIX, suppressed: 0 }]);
    });

    it('429 の warn はプロセス内で枠ごとに 1 分に 1 回・書かなかった数は次の warn の suppressed に載る', async () => {
      const start = Date.now();
      hold.rateAllowed = false;
      for (let i = 0; i < 3; i++) expect((await freshPOST(req(goodBody()))).status).toBe(429);
      expect(warnsOf('order.notify.rate_limited')).toEqual([{ limiter: 'tx', ipPrefix: IP_PREFIX, suppressed: 0 }]);
      // 同じ 1 分の中でも、別の枠の最初の拒否は書く (txHash の枠の拒否が subnet の枠の拒否を隠さない)。
      hold.rateAllowed = true;
      hold.realRateLimits = true;
      hold.rateCounters.set(subnetCounterKey(), 120);
      expect((await freshPOST(req(goodBody()))).status).toBe(429);
      expect(warnsOf('order.notify.rate_limited')[1]).toEqual({ limiter: 'subnet', ipPrefix: IP_PREFIX, suppressed: 0 });
      // 59 秒後はまだ書かない。60 秒たつと次の拒否で書き、間に書かなかった 3 回を suppressed に載せる。
      hold.realRateLimits = false;
      hold.rateAllowed = false;
      vi.setSystemTime(start + 59_000);
      expect((await freshPOST(req(goodBody()))).status).toBe(429);
      expect(warnsOf('order.notify.rate_limited')).toHaveLength(2);
      vi.setSystemTime(start + 60_000);
      expect((await freshPOST(req(goodBody()))).status).toBe(429);
      expect(warnsOf('order.notify.rate_limited')).toEqual([
        { limiter: 'tx', ipPrefix: IP_PREFIX, suppressed: 0 },
        { limiter: 'subnet', ipPrefix: IP_PREFIX, suppressed: 0 },
        { limiter: 'tx', ipPrefix: IP_PREFIX, suppressed: 3 },
      ]);
    });
  });

  describe('order.notify.binding_missing_stored (束縛なしの relay 注文の保存)', () => {
    it('OFF で bind の無い relay 通知を保存: 応答は従来どおり、warn を 1 回・同じ支払いの再送では重ねない', async () => {
      const f = relay();
      const res = await POST(req(f.unbound));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, orderId: f.order.orderId });
      expect(latestStoredOrder().bindingMissing).toBe(true);
      expect(warnsOf('order.notify.binding_missing_stored')).toEqual([{
        chainId: 80002,
        merchant: MERCHANT,
        txHash: f.body.txHash,
        orderIdAgentPrefix: false,
      }]);
      expect(warnsOf('order.notify.binding_rejected')).toEqual([]);
      // 同じ支払いの再送は束縛を見る前に duplicate を返す (1 支払いにつき 1 回)。
      hold.claimValue = null;
      hold.usedMarker = 'done';
      expect(await (await POST(req(f.unbound))).json()).toEqual({ ok: true, duplicate: true });
      expect(warnsOf('order.notify.binding_missing_stored')).toHaveLength(1);
    });

    it('旧 agent 経路の手がかり: orderId が agent- で始まると orderIdAgentPrefix: true (orderId 自体は載せない)', async () => {
      const f = relay();
      const orderId = `agent-${f.body.txHash.slice(0, 18)}`;
      const res = await POST(req({ ...f.unbound, orderId }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, orderId });
      expect(warnsOf('order.notify.binding_missing_stored')).toEqual([{
        chainId: 80002,
        merchant: MERCHANT,
        txHash: f.body.txHash,
        orderIdAgentPrefix: true,
      }]);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(orderId);
    });

    it('recover (inline の利用料つき) の束縛なしの保存でも 1 回', async () => {
      const f = relay('recover');
      const res = await POST(req(f.unbound));
      expect(res.status).toBe(200);
      expect(latestStoredOrder().bindingMissing).toBe(true);
      expect(warnsOf('order.notify.binding_missing_stored')).toEqual([
        expect.objectContaining({ txHash: f.body.txHash, orderIdAgentPrefix: false }),
      ]);
    });

    it('KV に保存しない要求 (KV 未設定の testnet) では出さない (保存できたときだけ)', async () => {
      hold.kvConfigured = false;
      const f = relay();
      const res = await POST(req(f.unbound));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, orderId: f.order.orderId });
      expect(lpushSpy).not.toHaveBeenCalled();
      expectNoNewWarns();
    });

    it('保存できなかった要求 (inline 保存の Lua が想定外の値) では出さない', async () => {
      hold.forwarder = BIND_FORWARDER;
      // 店舗 970 + 利用料 30 (3%) を同じ receipt で払う recover = inline 保存 (kvEval) の経路。
      const f = bindingFixture('recover', {
        ...goodBody(),
        handle: 'alice',
        tokenAddress: resolveDeployment('jpyc', 80002)!.address,
      }, 970n * JPYC, 30n * JPYC);
      hold.verify = { ok: true, value: 970n * JPYC, receiptLogs: f.logs };
      const { bind: _bind, ...unbound } = f.body;
      hold.evalResults = [{ value: 2 }]; // 保存済みと読まず 503 にする既存の分岐
      const res = await POST(req(unbound));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: 'kv_error' });
      expect(evalSpy).toHaveBeenCalledTimes(1);
      expectNoNewWarns();
    });
  });

  describe('新しい warn を出さない場合', () => {
    it('標準の送金の注文の保存 (成功)', async () => {
      const res = await POST(req(goodBody()));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, orderId: 'oid-1' });
      expectNoNewWarns();
    });

    it('ON でも、relay の証拠が無い bind なしの通知は従来どおり保存 (unboundPayment)', async () => {
      vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'true');
      const res = await POST(req(goodBody()));
      expect(res.status).toBe(200);
      expect(latestStoredOrder().unboundPayment).toBe(true);
      expectNoNewWarns();
    });

    it.each(['free', 'recover'] as const)('束縛つきの relay 注文の保存 (%s)', async (mode) => {
      const f = relay(mode);
      const res = await POST(req(f.body));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, orderId: f.order.orderId });
      expect(latestStoredOrder().bindingDigest).toMatch(/^0x[0-9a-f]{64}$/);
      expectNoNewWarns();
    });

    it.each(['done', 'pending'] as const)('ON でも bind なしの再送 (%s) は束縛を見る前に返す', async (marker) => {
      vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'true');
      const f = relay();
      hold.claimValue = null;
      hold.usedMarker = marker;
      const res = await POST(req(f.unbound));
      expect(res.status).toBe(marker === 'done' ? 200 : 409);
      expectNoNewWarns();
    });

    it('別の 422 (送金の検証の失敗): verify_failed だけ', async () => {
      hold.verify = { ok: false, reason: 'amount_too_low' };
      const res = await POST(req(goodBody()));
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ ok: false, error: 'amount_too_low' });
      expect(warnSpy).toHaveBeenCalledWith('order.notify.verify_failed', { reason: 'amount_too_low', chainId: 80002, merchant: MERCHANT });
      expectNoNewWarns();
    });

    it('別の 422 (tx_too_old): verify_failed だけ', async () => {
      const f = relay();
      getBlockSpy.mockResolvedValue({ timestamp: BigInt(Date.now() / 1000 - 31 * 60) });
      const res = await POST(req(f.unbound));
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ ok: false, error: 'tx_too_old' });
      expect(warnSpy).toHaveBeenCalledWith('order.notify.verify_failed', expect.objectContaining({ reason: 'tx_too_old' }));
      expectNoNewWarns();
    });
  });
});

// JSON で書ける値の中には、数に直そうとすると TypeError を投げる object がある。品数がそういう値の品物は、数でない品数
// ({} や 'abc') と同じく、その品物だけを落として受け付ける。今までは、結びつけのない受付は予期しない例外として 503
// (logger.error order.notify.unexpected = 1 件目で通知される) になり、結びつけのある受付は 422 だった。
describe('POST /api/order/notify: 品数が数に直せない品物', () => {
  it('結びつけのない受付: その品物だけを落として保存し、予期しない例外として記録しない', async () => {
    const res = await POST(
      req(
        goodBody({
          items: [
            { name: '壊れた品物', qty: { valueOf: 1, toString: 1 }, price: '500' },
            { name: 'ブレンド', qty: 2, price: '500' },
          ],
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(latestStoredOrder().items).toEqual([{ name: 'ブレンド', qty: 2, price: '500' }]);
    const { logger } = await import('@/lib/logger');
    expect(logger.error).not.toHaveBeenCalledWith('order.notify.unexpected', expect.anything());
  });

  it.each(['free', 'recover'] as const)('結びつけのある受付 (%s): 品物を落とした注文の digest と一致し、その注文を保存する', async (mode) => {
    hold.forwarder = BIND_FORWARDER;
    const rawItems = [
      { name: '壊れた品物', qty: { valueOf: 1, toString: 1 }, price: '500' },
      { name: 'ブレンド', qty: 2, price: '500' },
    ];
    const f = bindingFixture(mode, { ...goodBody({ items: rawItems, statusToken: STATUS_TOKEN }), handle: 'alice', tokenAddress: resolveDeployment('jpyc', 80002)!.address });
    hold.verify = { ok: true, value: 5000n * JPYC, receiptLogs: f.logs };
    // 署名した注文 (f.order) には壊れた品物が入っていない。body には、直す前の品物をそのまま載せる。
    expect(f.order.items).toEqual([{ name: 'ブレンド', qty: 2, price: '500' }]);
    const res = await POST(req({ ...f.body, items: rawItems }));
    expect(res.status).toBe(200);
    expect(latestStoredOrder()).toMatchObject({ items: [{ name: 'ブレンド', qty: 2, price: '500' }] });
    expect(latestStoredOrder().bindingDigest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("数でない品数 ({}) の今までの扱いと同じ結果になる", async () => {
    const post = async (qty: unknown) => {
      hold.listValues = [];
      hold.feeUsedKeys.clear(); // 2 回の受付を同じ状態から始める
      const res = await POST(req(goodBody({ items: [{ name: 'x', qty, price: '500' }, { name: 'ブレンド', qty: 2, price: '500' }] })));
      const { ts: _ts, ...saved } = latestStoredOrder();
      return { status: res.status, body: await res.json(), saved };
    };
    expect(await post({ valueOf: 1, toString: 1 })).toEqual(await post({}));
  });
});
