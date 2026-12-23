// POST /api/order/notify: 1 つの取引に複数の支払いが束ねられた receipt (AuthorizationUsed が 2 つ以上) の注文の登録。
//
// Forwarder の settle は誰でも呼べるので、第三者がお客様の settle を自分の支払いと 1 つの取引に束ねて先に通せる。
// そのとき、取引ごとの冪等 (order:used:<chainId>:<txHash>) と取引ごとの予約の柵が束ねた側に当たっても、bind で
// 確かめた支払いの注文はそのお店に保存されること (支払いごとの鍵 order:used:auth:…) を、実ルートで確かめる。
//
// 前半 (「普通の注文は今までと同じ」) は、AuthorizationUsed が 1 つの receipt と、bind で確かめられない注文の
// 応答・KV の呼び出しの列を固定する。この部分は直す前の route でも同じ結果になる (支払いごとの鍵に触れない)。
//
// mock の形は order-notify.test.ts に合わせる (chains/tokens は実値・verifyJpycTransferToOnChain と KV は mock)。
// KV は状態を持つ (SET NX・TTL・list)。呼び出しは kv.calls に全部残る。

import type { FeeReceiptLog } from '@/lib/feeVerify';
import { bindingFixture, BIND_FORWARDER, BIND_PAYER, BIND_TX, bindTransfer } from '../../_helpers/orderBinding';
import { resolveDeployment } from '@/lib/tokens';
import { orderBindSalt, orderDigest } from '@/lib/orderBind';
import { buildForwarderNonce } from '@/lib/relay/forwarderIntent';
import { resolveOrderDelivery } from '@/lib/orderDelivery';
import { parseStoredOrder } from '@/lib/orderRelay';
import { buildOrderSaleEntry, readOrderSaleEvidence } from '@/lib/orderFeedHistory';
import { toLineItemsCsv } from '@/lib/lineItemsCsv';
import { encodeAbiParameters, encodeEventTopics, parseAbi, parseUnits, type Address, type Hex } from 'viem';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const JPYC = 10n ** 18n;
const MERCHANT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'; // お客様が払ったお店 (@alice)
const OTHER_SHOP = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81'; // 束ねた側のお店 (@mallory)
const FEE_RECEIVER = '0x1111111111111111111111111111111111111111'; // = BIND_FEE
const FEE_TXHASH = `0x${'f'.repeat(64)}`;
const CHAIN = 80002;
const DONE_TTL = 7 * 24 * 60 * 60;
const TX_KEY = `order:used:${CHAIN}:${BIND_TX}`;
const AUTH_PREFIX = 'order:used:auth:';

type KvCall = { op: string; key: string; args: unknown[] };

const hold = vi.hoisted(() => ({
  forwarder: null as `0x${string}` | null,
  kvConfigured: true,
  enablePushNotify: false,
  enableMobileOrderFee: true,
  handles: {} as Record<string, { config: { to: string }; storefront?: unknown }>,
  verify: null as unknown,
}));
const kv = vi.hoisted(() => ({
  strings: new Map<string, string>(),
  ttls: new Map<string, number | undefined>(),
  lists: new Map<string, string[]>(),
  calls: [] as { op: string; key: string; args: unknown[] }[],
  // true を返すと、その呼び出しは何も実行せずに ok:false を返す。
  fail: null as ((op: string, key: string, args: unknown[]) => boolean) | null,
  // true を返すと、その呼び出しは実行したうえで ok:false を返す (KV には届いたが、応答だけが失われた)。
  failAfter: null as ((op: string, key: string, args: unknown[]) => boolean) | null,
  // 呼び出しの直前に走る (別の通知や、エージェントの保存を差し込む)。
  before: null as ((op: string, key: string, args: unknown[]) => void | Promise<void>) | null,
}));
const spies = vi.hoisted(() => ({
  after: vi.fn(),
  warn: vi.fn(),
  getBlock: vi.fn(),
  binding: vi.fn(),
  feePair: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init: ResponseInit = {}) =>
      new Response(JSON.stringify(body), { ...init, headers: { 'content-type': 'application/json', ...init.headers } }),
  },
  // 応答の後の処理は実行しない (呼ばれたかどうかだけを見る)。
  after: (cb: () => unknown) => { spies.after(cb); },
}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    isMainnet: false,
    env: {
      ...actual.env,
      enableOrderRelay: true,
      enableOrderPickup: true,
      get enablePushNotify() { return hold.enablePushNotify; },
      get enableMobileOrderFee() { return hold.enableMobileOrderFee; },
      feeReceiver: '0x1111111111111111111111111111111111111111',
      feeReceiverConfigured: true,
    },
  };
});
vi.mock('viem', async (importOriginal) => ({
  ...await importOriginal<typeof import('viem')>(),
  createPublicClient: () => ({ getBlock: spies.getBlock }),
}));
vi.mock('@/lib/feeVerify', () => ({
  verifyJpycTransferToOnChain: async () => hold.verify,
  verifyJpycStandardFeePairOnChain: async (...a: unknown[]) => { spies.feePair(...a); return { ok: false, reason: 'rpc_error' }; },
}));
vi.mock('@/lib/relay/forwarderConfig', async (original) => ({
  ...await original<typeof import('@/lib/relay/forwarderConfig')>(),
  configuredJpycForwarderFor: () => hold.forwarder,
}));
// verifyOrderBinding は本物。呼ばれた回数だけを数える。
vi.mock('@/lib/order/orderBindingVerify', async (original) => {
  const actual = await original<typeof import('@/lib/order/orderBindingVerify')>();
  return {
    ...actual,
    verifyOrderBinding: (...a: Parameters<typeof actual.verifyOrderBinding>) => {
      spies.binding();
      return actual.verifyOrderBinding(...a);
    },
  };
});
vi.mock('@/lib/handleStore', () => ({
  resolveHandle: async (handle: string) => ({ ok: true, record: hold.handles[handle] ?? null }),
}));
vi.mock('@/lib/relay/relayGuards', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/relay/relayGuards')>(),
  checkRateLimit: async () => true,
  checkReadRateLimit: async () => true,
}));
vi.mock('@/lib/kv', () => {
  const run = async <T>(op: string, key: string, args: unknown[], apply: () => T) => {
    kv.calls.push({ op, key, args });
    await kv.before?.(op, key, args);
    if (kv.fail?.(op, key, args)) return { ok: false, reason: 'network_error' };
    const value = apply();
    if (kv.failAfter?.(op, key, args)) return { ok: false, reason: 'network_error' };
    return { ok: true, value };
  };
  return {
    isKvConfigured: () => hold.kvConfigured,
    kvSet: (key: string, value: string, opts: { nx?: boolean; ttlSec?: number } = {}) => run('SET', key, [value, opts], () => {
      if (opts.nx && kv.strings.has(key)) return null;
      kv.strings.set(key, value);
      kv.ttls.set(key, opts.ttlSec);
      return 'OK';
    }),
    kvGet: (key: string) => run('GET', key, [], () => kv.strings.get(key) ?? null),
    kvDel: (key: string) => run('DEL', key, [], () => {
      kv.ttls.delete(key);
      return kv.strings.delete(key) ? 1 : 0;
    }),
    kvLpush: (key: string, value: string) => run('LPUSH', key, [value], () => {
      const list = kv.lists.get(key) ?? [];
      list.unshift(value);
      kv.lists.set(key, list);
      return list.length;
    }),
    kvLrange: (key: string, start: number, end: number) => run('LRANGE', key, [start, end], () => (kv.lists.get(key) ?? []).slice(start, end + 1)),
    kvLtrim: (key: string, start: number, end: number) => run('LTRIM', key, [start, end], () => 'OK'),
    kvExpire: (key: string, ttl: number) => run('EXPIRE', key, [ttl], () => 1),
    // inline の利用料つきの保存 (STORE_ORDER_WITH_INLINE_FEE_CLAIM) を JS でなぞる: 利用料の claim が空いていれば
    // 徴収済み版を保存して 1、ふさがっていれば未収版を保存して 0。本物の Lua は order-notify-lua.test.ts が実行する。
    kvEval: (script: string, keys: string[], args: string[]) => run('EVAL', keys[0], [keys, args], () => {
      if (!script.includes("redis.call('LPUSH'")) throw new Error('この test は保存の Lua だけをなぞる');
      const claimed = !kv.strings.has(keys[1]) && !kv.strings.has(keys[2]);
      if (claimed) kv.strings.set(keys[1], args[2]);
      const list = kv.lists.get(keys[0]) ?? [];
      list.unshift(claimed ? args[1] : args[0]);
      kv.lists.set(keys[0], list);
      return claimed ? 1 : 0;
    }),
    kvIncr: async () => ({ ok: true, value: 1 }),
  };
});
vi.mock('@/lib/metrics', () => ({ recordMetric: vi.fn(), recordMetricAfterResponse: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: spies.warn, error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/push/notify', () => ({ notifyPaymentReceived: vi.fn() }));

import { POST } from '@/app/api/order/notify/route';

const TOKEN = resolveDeployment('jpyc', CHAIN)!.address;
type Fixture = ReturnType<typeof bindingFixture>;

/** recover (forwarder の settle) で払った、bind つきの注文。お店ごとに handle・merchant・orderId が違うので nonce も違う。 */
function payment(handle: 'alice' | 'mallory', over: Record<string, unknown> = {}, value = 1000n * JPYC, feeValue = 13n * JPYC, feeReceiver?: Address): Fixture {
  return bindingFixture('recover', {
    chainId: CHAIN,
    tokenAddress: TOKEN,
    merchant: handle === 'alice' ? MERCHANT : OTHER_SHOP,
    handle,
    orderId: `${handle}-order`,
    items: [{ name: 'ブレンド', qty: 2, price: '500' }],
    description: 'テーブル 5',
    ...over,
  }, value, feeValue, feeReceiver);
}
/** base と同じ注文の内容 (digest が同じ) を、別の署名者と別の secret で払った支払い (既存の helper は署名者と secret が固定)。 */
const SETTLE_ABI = parseAbi([
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Settled(address indexed from, bytes32 indexed nonce, address indexed merchant, uint256 merchantValue, address feeReceiver, uint256 feeValue)',
]);
function sameOrderPaidBy(base: Fixture, payer: Address, secret: Hex, value = 1000n * JPYC, feeValue = 13n * JPYC) {
  const bind = { ...base.bind, secret };
  const nonce = buildForwarderNonce({
    from: payer, merchant: base.order.merchant, merchantValue: value, feeReceiver: FEE_RECEIVER, feeValue,
    validAfter: BigInt(bind.validAfter), validBefore: BigInt(bind.validBefore), intentSalt: orderBindSalt(orderDigest(base.order), secret),
  }, CHAIN, BIND_FORWARDER);
  const logs: FeeReceiptLog[] = [
    { address: TOKEN, topics: encodeEventTopics({ abi: SETTLE_ABI, eventName: 'AuthorizationUsed', args: { authorizer: payer, nonce } }) as Hex[], data: '0x' },
    bindTransfer(TOKEN, payer, BIND_FORWARDER, value + feeValue),
    bindTransfer(TOKEN, BIND_FORWARDER, base.order.merchant, value),
    bindTransfer(TOKEN, BIND_FORWARDER, FEE_RECEIVER, feeValue),
    {
      address: BIND_FORWARDER,
      topics: encodeEventTopics({ abi: SETTLE_ABI, eventName: 'Settled', args: { from: payer, nonce, merchant: base.order.merchant } }) as Hex[],
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }], [value, FEE_RECEIVER, feeValue]),
    },
  ];
  const authKey = `${AUTH_PREFIX}${CHAIN}:${TOKEN.toLowerCase()}:${payer.toLowerCase()}:${nonce.toLowerCase()}`;
  return { nonce, logs, authKey, body: { ...base.body, bind } };
}
const authKeyOf = (f: Fixture) => `${AUTH_PREFIX}${CHAIN}:${TOKEN.toLowerCase()}:${BIND_PAYER.toLowerCase()}:${f.nonce.toLowerCase()}`;
const reservationKeyOf = (f: Fixture) => `order:agentres:${CHAIN}:${TOKEN.toLowerCase()}:${BIND_PAYER.toLowerCase()}:${f.nonce.toLowerCase()}`;
const listKeyOf = (merchant: string) => `order:list:${merchant.toLowerCase()}`;
const orders = (merchant: string) => (kv.lists.get(listKeyOf(merchant)) ?? []).map((raw) => JSON.parse(raw) as Record<string, unknown>);
const callsOn = (prefix: string): KvCall[] => kv.calls.filter((call) => call.key.startsWith(prefix));
const writesOn = (key: string): KvCall[] => kv.calls.filter((call) => call.key === key && (call.op === 'SET' || call.op === 'DEL'));
const opsAndKeys = () => kv.calls.map((call) => [call.op, call.key]);

function receipt(logs: FeeReceiptLog[], over: Record<string, unknown> = {}) {
  hold.verify = { ok: true, value: 1000n * JPYC, blockNumber: 123n, receiptLogs: logs, ...over };
}
function req(body: Record<string, unknown>, handle: 'alice' | 'mallory' = 'alice'): Request {
  return new Request(`http://localhost/api/order/notify?h=${handle}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' },
    body: JSON.stringify(body),
  });
}
async function post(body: Record<string, unknown>, handle: 'alice' | 'mallory' = 'alice') {
  const response = await POST(req(body, handle));
  return { status: response.status, json: await response.json() as Record<string, unknown> };
}
function blockAgeSec(ageSec: number) {
  spies.getBlock.mockResolvedValue({ timestamp: BigInt(Math.floor(Date.now() / 1000) - ageSec) });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
  vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'true'); // 本番と同じ (bind なしの relay の通知は断る)
  hold.forwarder = BIND_FORWARDER;
  hold.kvConfigured = true;
  hold.enablePushNotify = false;
  hold.enableMobileOrderFee = true;
  hold.handles = {
    alice: { config: { to: MERCHANT }, storefront: { chain: 'polygon', mode: 'preorder', feePayer: 'merchant' } },
    mallory: { config: { to: OTHER_SHOP }, storefront: { chain: 'polygon', mode: 'preorder', feePayer: 'merchant' } },
  };
  hold.verify = null;
  kv.strings.clear();
  kv.ttls.clear();
  kv.lists.clear();
  kv.calls = [];
  kv.fail = null;
  kv.failAfter = null;
  kv.before = null;
  spies.after.mockClear();
  spies.warn.mockClear();
  spies.binding.mockClear();
  spies.feePair.mockClear();
  spies.getBlock.mockReset();
  blockAgeSec(60);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------------------------------------------
// 普通の注文は今までと同じ: 応答・鍵・順番・KV の読み書き。支払いごとの鍵 (order:used:auth:…) は読みも書きもしない。
// この describe は直す前の route でも同じ結果になる (支払いごとの鍵が無かったときの動きを固定している)。
// ---------------------------------------------------------------------------------------------------------------
describe('普通の注文は今までと同じ (支払いごとの鍵に触れない)', () => {
  afterEach(() => {
    expect(callsOn(AUTH_PREFIX)).toEqual([]);
    // 束ねられた取引を運営に知らせる warn も、普通の注文では出さない。
    expect(spies.warn.mock.calls.filter(([event]) => event === 'order.notify.multi_settle_stored')).toEqual([]);
  });

  it('AuthorizationUsed が 1 つの bind つきの注文: 保存 → txHash の鍵を done に (KV の呼び出しの列を固定)', async () => {
    const f = payment('alice');
    receipt(f.logs);
    expect(await post(f.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
    expect(kv.calls).toEqual([
      { op: 'SET', key: TX_KEY, args: ['pending', { nx: true, ttlSec: 120 }] },
      { op: 'GET', key: reservationKeyOf(f), args: [] },
      { op: 'LPUSH', key: listKeyOf(MERCHANT), args: [expect.any(String)] },
      { op: 'SET', key: TX_KEY, args: ['done', { ttlSec: DONE_TTL }] },
      { op: 'LTRIM', key: listKeyOf(MERCHANT), args: [0, 199] },
      { op: 'EXPIRE', key: listKeyOf(MERCHANT), args: [72 * 60 * 60] },
    ]);
    expect(orders(MERCHANT)).toHaveLength(1);
    expect(orders(MERCHANT)[0]).toMatchObject({ orderId: 'alice-order', amount: String(1000n * JPYC), txHash: BIND_TX });
    expect(spies.binding).toHaveBeenCalledTimes(1);
    expect(spies.getBlock).toHaveBeenCalledTimes(1);
  });

  it('inline の利用料つき (AuthorizationUsed が 1 つ): 保存の Lua → txHash の鍵を done に', async () => {
    const f = payment('alice', {}, 1000n * JPYC, 40n * JPYC);
    receipt(f.logs);
    expect(await post(f.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
    expect(opsAndKeys()).toEqual([
      ['SET', TX_KEY], ['GET', reservationKeyOf(f)], ['EVAL', listKeyOf(MERCHANT)], ['SET', TX_KEY],
      ['LTRIM', listKeyOf(MERCHANT)], ['EXPIRE', listKeyOf(MERCHANT)],
    ]);
    expect(kv.strings.get(TX_KEY)).toBe('done');
  });

  it.each([
    ['done', { status: 200, json: { ok: true, duplicate: true } }],
    ['pending', { status: 409, json: { ok: false, error: 'processing' } }],
  ] as const)('AuthorizationUsed が 1 つ・txHash の鍵が %s: 重複の応答 (鮮度は見ない・何も書かない)', async (marker, expected) => {
    const f = payment('alice');
    receipt(f.logs);
    kv.strings.set(TX_KEY, marker);
    expect(await post(f.body)).toEqual(expected);
    expect(opsAndKeys()).toEqual([
      ['SET', TX_KEY], ['GET', TX_KEY], ['GET', reservationKeyOf(f)],
      // done のときだけ、束縛なしの注文との衝突の確認で受注の一覧を読む。
      ...(marker === 'done' ? [['LRANGE', listKeyOf(MERCHANT)]] : []),
    ]);
    expect(kv.strings.get(TX_KEY)).toBe(marker);
    expect(spies.getBlock).not.toHaveBeenCalled();
    expect(orders(MERCHANT)).toEqual([]);
  });

  it('AuthorizationUsed が 1 つ・その支払いにエージェントの予約: binding を計算する前に 409 reserved_order', async () => {
    const f = payment('alice');
    receipt(f.logs);
    kv.strings.set(reservationKeyOf(f), '{}');
    expect(await post(f.body)).toEqual({ status: 409, json: { ok: false, error: 'reserved_order' } });
    expect(spies.binding).not.toHaveBeenCalled();
    expect(opsAndKeys()).toEqual([['SET', TX_KEY], ['GET', reservationKeyOf(f)], ['DEL', TX_KEY]]);
    expect(kv.strings.has(TX_KEY)).toBe(false);
    expect(orders(MERCHANT)).toEqual([]);
  });

  it('AuthorizationUsed が 1 つ・予約が読めない: binding を計算する前に 503 storage_unavailable', async () => {
    const f = payment('alice');
    receipt(f.logs);
    kv.fail = (op, key) => op === 'GET' && key === reservationKeyOf(f);
    expect(await post(f.body)).toEqual({ status: 503, json: { ok: false, error: 'storage_unavailable' } });
    expect(spies.binding).not.toHaveBeenCalled();
    expect(opsAndKeys()).toEqual([['SET', TX_KEY], ['GET', reservationKeyOf(f)], ['DEL', TX_KEY]]);
  });

  it('AuthorizationUsed が 1 つ・30 分を過ぎた取引: 422 tx_too_old (予約も binding も見ない)', async () => {
    const f = payment('alice');
    receipt(f.logs);
    blockAgeSec(30 * 60 + 1);
    expect(await post(f.body)).toEqual({ status: 422, json: { ok: false, error: 'tx_too_old' } });
    expect(spies.binding).not.toHaveBeenCalled();
    expect(opsAndKeys()).toEqual([['SET', TX_KEY], ['DEL', TX_KEY]]);
    expect(orders(MERCHANT)).toEqual([]);
  });

  it('AuthorizationUsed が 1 つ・bind が合わない: 422 order_binding_mismatch・txHash の鍵を戻す', async () => {
    const f = payment('alice');
    receipt(f.logs);
    expect(await post({ ...f.body, items: [{ name: 'すり替え', qty: 1, price: '1' }] }))
      .toEqual({ status: 422, json: { ok: false, error: 'order_binding_mismatch' } });
    expect(opsAndKeys()).toEqual([['SET', TX_KEY], ['GET', reservationKeyOf(f)], ['DEL', TX_KEY]]);
  });

  it('通常の送金 (relay の証拠なし): 保存 → 利用料の後追いの照合を応答の後に予約する', async () => {
    receipt([bindTransfer(TOKEN, BIND_PAYER, MERCHANT, 1000n * JPYC)]);
    const body = { token: 'jpyc', merchantTxHash: BIND_TX, merchant: MERCHANT, chainId: CHAIN, orderId: 'std-1', items: [{ name: 'ブレンド', qty: 2, price: '500' }], feeTxHash: FEE_TXHASH };
    expect(await post(body)).toEqual({ status: 200, json: { ok: true, orderId: 'std-1' } });
    expect(opsAndKeys()).toEqual([
      ['SET', TX_KEY], ['LPUSH', listKeyOf(MERCHANT)], ['SET', TX_KEY], ['LTRIM', listKeyOf(MERCHANT)], ['EXPIRE', listKeyOf(MERCHANT)],
    ]);
    expect(orders(MERCHANT)[0]).toMatchObject({ orderId: 'std-1', unboundPayment: true, feeUncollected: true });
    expect(spies.after).toHaveBeenCalledTimes(1);
  });

  it('AuthorizationUsed が 1 つの bind つきの注文で利用料が未収・feeTxHash つき: 今までどおり後追いの照合を予約する', async () => {
    const f = payment('alice');
    receipt(f.logs);
    expect(await post({ ...f.body, feeTxHash: FEE_TXHASH })).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
    expect(orders(MERCHANT)[0]).toMatchObject({ feeUncollected: true });
    expect(spies.after).toHaveBeenCalledTimes(1);
  });

  // ここから下は AuthorizationUsed が 2 つある receipt だが、bind で確かめた支払いが無いので今までの道のまま。
  it('2 つの支払いの receipt・bind なし (ENFORCE オフの移行の道)・txHash の鍵が done: 検証の前に duplicate', async () => {
    vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'false');
    const victim = payment('alice');
    const attacker = payment('mallory');
    receipt([...attacker.logs, ...victim.logs]);
    kv.strings.set(TX_KEY, 'done');
    const { bind: _bind, ...body } = victim.body;
    expect(await post(body)).toEqual({ status: 200, json: { ok: true, duplicate: true } });
    expect(opsAndKeys()).toEqual([['SET', TX_KEY], ['GET', TX_KEY]]);
    expect(spies.binding).not.toHaveBeenCalled();
  });

  it.each([
    ['bind なし (ENFORCE オフ)', false],
    ['bind が合わない', true],
  ])('2 つの支払いの receipt・よその予約あり・%s: 今までと同じ 409 reserved_order', async (_label, withBind) => {
    if (!withBind) vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'false');
    const victim = payment('alice');
    const attacker = payment('mallory');
    receipt([...attacker.logs, ...victim.logs]);
    kv.strings.set(reservationKeyOf(attacker), '{}');
    const { bind: _bind, ...bare } = victim.body;
    const body = withBind ? { ...victim.body, orderId: 'すり替え' } : bare;
    expect(await post(body)).toEqual({ status: 409, json: { ok: false, error: 'reserved_order' } });
    expect(opsAndKeys()).toEqual([['SET', TX_KEY], ['GET', reservationKeyOf(attacker)], ['DEL', TX_KEY]]);
    expect(orders(MERCHANT)).toEqual([]);
  });

  it('2 つの支払いの receipt・bind なし・30 分を過ぎた取引: 422 tx_too_old (予約の鍵も binding も見ない)', async () => {
    const victim = payment('alice');
    const attacker = payment('mallory');
    receipt([...attacker.logs, ...victim.logs]);
    kv.strings.set(reservationKeyOf(attacker), '{}');
    blockAgeSec(30 * 60 + 1);
    const { bind: _bind, ...body } = victim.body;
    expect(await post(body)).toEqual({ status: 422, json: { ok: false, error: 'tx_too_old' } });
    expect(callsOn('order:agentres:')).toEqual([]);
    expect(opsAndKeys()).toEqual([['SET', TX_KEY], ['DEL', TX_KEY]]);
    expect(spies.binding).not.toHaveBeenCalled();
  });

  it('2 つの支払いの receipt・bind が合わない・30 分を過ぎた取引: 422 tx_too_old (予約の鍵を読まない)', async () => {
    const victim = payment('alice');
    const attacker = payment('mallory');
    receipt([...attacker.logs, ...victim.logs]);
    kv.strings.set(reservationKeyOf(attacker), '{}');
    blockAgeSec(30 * 60 + 1);
    expect(await post({ ...victim.body, orderId: 'すり替え' })).toEqual({ status: 422, json: { ok: false, error: 'tx_too_old' } });
    expect(callsOn('order:agentres:')).toEqual([]);
    expect(opsAndKeys()).toEqual([['SET', TX_KEY], ['DEL', TX_KEY]]);
  });

  it('KV の無い環境: 2 つの支払いの receipt でも鍵を取らず保存もしない (今までと同じ 200)', async () => {
    hold.kvConfigured = false;
    const victim = payment('alice');
    const attacker = payment('mallory');
    receipt([...attacker.logs, ...victim.logs]);
    expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
    expect(kv.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 複数の支払いの receipt (multi): bind で確かめた支払いの注文は、支払いごとの鍵で数える。
// ---------------------------------------------------------------------------------------------------------------
describe('複数の支払いの receipt: bind で確かめた支払いの注文', () => {
  /** お客様 (alice) の settle と、束ねた側 (mallory) の settle が 1 つの取引に入った receipt。 */
  function bundled(victimOver: Record<string, unknown> = {}, victimFee = 13n * JPYC) {
    const victim = payment('alice', victimOver, 1000n * JPYC, victimFee);
    const attacker = payment('mallory', {}, 5n * JPYC, 1n * JPYC);
    receipt([...attacker.logs, ...victim.logs]);
    return { victim, attacker };
  }

  describe('人 + 人 (別のお店)', () => {
    it('束ねた側が先に txHash の鍵を done にしていても、お客様の注文はお店に保存される', async () => {
      const { victim, attacker } = bundled();
      // 束ねた側が自分のお店で先に通知する (本物の route を通す)。
      expect(await post(attacker.body, 'mallory')).toEqual({ status: 200, json: { ok: true, orderId: 'mallory-order' } });
      expect(kv.strings.get(TX_KEY)).toBe('done');
      expect(kv.strings.get(authKeyOf(attacker))).toBe('done');
      kv.calls = [];
      spies.after.mockClear();
      spies.getBlock.mockClear();

      expect(await post({ ...victim.body, feeTxHash: FEE_TXHASH })).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(orders(MERCHANT)[0]).toMatchObject({
        orderId: 'alice-order', amount: String(1000n * JPYC), txHash: BIND_TX, chainId: CHAIN, feeUncollected: true,
      });
      expect(orders(MERCHANT)[0].bindingDigest).toMatch(/^0x[0-9a-f]{64}$/);
      // 支払いごとの鍵は pending → done (7 日)。
      expect(callsOn(AUTH_PREFIX)).toEqual([
        { op: 'SET', key: authKeyOf(victim), args: ['pending', { nx: true, ttlSec: 120 }] },
        { op: 'SET', key: authKeyOf(victim), args: ['done', { ttlSec: DONE_TTL }] },
      ]);
      expect(kv.ttls.get(authKeyOf(victim))).toBe(DONE_TTL);
      // txHash の鍵は束ねた側のもの。取ろうとした nx (空振り) と読みだけで、書き換えも削除もしない。
      expect(callsOn(TX_KEY)).toEqual([
        { op: 'SET', key: TX_KEY, args: ['pending', { nx: true, ttlSec: 120 }] },
        { op: 'GET', key: TX_KEY, args: [] },
      ]);
      expect(kv.strings.get(TX_KEY)).toBe('done');
      // 利用料が未収で feeTxHash があっても、standard 用の後追いの照合は予約しない。
      expect(spies.after).not.toHaveBeenCalled();
      expect(spies.feePair).not.toHaveBeenCalled();
      expect(spies.getBlock).toHaveBeenCalledTimes(1);
      // 束ねられた取引の注文を保存したことを、運営が気づけるように warn で残す (bind・署名・IP は載せない)。
      expect(spies.warn).toHaveBeenCalledWith('order.notify.multi_settle_stored', {
        chainId: CHAIN, merchant: MERCHANT, txHash: BIND_TX, txMarker: 'done', foreignReservation: false,
      });
    });

    it('お客様が先: txHash の鍵と支払いごとの鍵の両方が done・束ねた側は自分のお店に保存される (害なし)', async () => {
      const { victim, attacker } = bundled();
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(kv.strings.get(TX_KEY)).toBe('done');
      expect(kv.ttls.get(TX_KEY)).toBe(DONE_TTL);
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
      expect(kv.ttls.get(authKeyOf(victim))).toBe(DONE_TTL);
      expect(kv.strings.has(authKeyOf(attacker))).toBe(false);

      expect(await post(attacker.body, 'mallory')).toEqual({ status: 200, json: { ok: true, orderId: 'mallory-order' } });
      expect(kv.strings.get(authKeyOf(attacker))).toBe('done');
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(orders(OTHER_SHOP)).toHaveLength(1);
      expect(orders(OTHER_SHOP)[0]).toMatchObject({ orderId: 'mallory-order', amount: String(5n * JPYC) });
    });

    it('最初に届いた通知 (txHash の鍵を自分で取った・予約なし): 鍵の取り方と昇格の順', async () => {
      const { victim, attacker } = bundled();
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(opsAndKeys()).toEqual([
        ['SET', TX_KEY],
        ['GET', reservationKeyOf(attacker)], ['GET', reservationKeyOf(victim)], // 柵 (どちらも予約なし)
        ['SET', authKeyOf(victim)], // 支払いごとの鍵を pending で取る
        ['LPUSH', listKeyOf(MERCHANT)],
        ['SET', TX_KEY], ['SET', authKeyOf(victim)], // 保存の後に両方を done へ
        ['LTRIM', listKeyOf(MERCHANT)], ['EXPIRE', listKeyOf(MERCHANT)],
      ]);
      expect(spies.binding).toHaveBeenCalledTimes(1);
    });

    it('inline の利用料つきの注文も保存の Lua を通って保存され、支払いごとの鍵が done になる', async () => {
      const { victim } = bundled({}, 40n * JPYC);
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(callsOn(listKeyOf(MERCHANT)).map((call) => call.op)).toEqual(['EVAL', 'LTRIM', 'EXPIRE']);
      expect(orders(MERCHANT)[0]).not.toHaveProperty('feeUncollected');
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
    });

    it('同じお店・同じ注文の内容で、署名者と secret が違う 2 つの支払い: 両方が保存され、再送しても 2 件のまま', async () => {
      const first = payment('alice');
      const second = sameOrderPaidBy(first, '0x4444444444444444444444444444444444444444', `0x${'34'.repeat(32)}`);
      receipt([...first.logs, ...second.logs]);
      // 注文の内容は同じ (bind の secret だけが違う)。支払いごとの鍵は署名者と nonce で分かれる。
      const { bind: _a, ...firstOrder } = first.body;
      const { bind: _b, ...secondOrder } = second.body;
      expect(secondOrder).toEqual(firstOrder);
      expect(second.nonce).not.toBe(first.nonce);
      expect(second.authKey).not.toBe(authKeyOf(first));
      expect(second.authKey).toContain(':0x4444444444444444444444444444444444444444:');
      expect(authKeyOf(first)).toContain(`:${BIND_PAYER.toLowerCase()}:`);

      expect(await post(first.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(await post(second.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(orders(MERCHANT)).toHaveLength(2);
      const digest = orderDigest(first.order);
      expect(digest).toMatch(/^0x[0-9a-f]{64}$/);
      expect(orders(MERCHANT).map((order) => order.bindingDigest)).toEqual([digest, digest]);
      expect(kv.strings.get(authKeyOf(first))).toBe('done');
      expect(kv.strings.get(second.authKey)).toBe('done');
      expect(callsOn(AUTH_PREFIX).map((call) => [call.op, call.key])).toEqual([
        ['SET', authKeyOf(first)], ['SET', authKeyOf(first)], ['SET', second.authKey], ['SET', second.authKey],
      ]);

      // それぞれの再送は duplicate。合計は 2 件のまま。
      expect(await post(first.body)).toEqual({ status: 200, json: { ok: true, duplicate: true } });
      expect(await post(second.body)).toEqual({ status: 200, json: { ok: true, duplicate: true } });
      expect(await post(second.body)).toEqual({ status: 200, json: { ok: true, duplicate: true } });
      expect(orders(MERCHANT)).toHaveLength(2);
    });

    it('status token つきの注文は、注文状況のポインタも今までどおり保存する', async () => {
      const token = 'p'.repeat(43);
      const { victim } = bundled({ statusToken: token });
      kv.strings.set(TX_KEY, 'done');
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(JSON.parse(kv.strings.get(`order:sv:${token}`)!)).toEqual({
        merchant: MERCHANT, chainId: CHAIN, txHash: BIND_TX, orderId: 'alice-order', ts: orders(MERCHANT)[0].ts,
      });
    });

    it('同じ tx・同じ status token の 2 件: ポインタは先に保存した注文の受付番号と保存時刻を指したまま (1 token 1 注文)', async () => {
      const token = 'q'.repeat(43);
      const first = payment('alice', { statusToken: token });
      const second = sameOrderPaidBy(first, '0x4444444444444444444444444444444444444444', `0x${'34'.repeat(32)}`);
      receipt([...first.logs, ...second.logs]);
      expect(await post(first.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      const firstTs = orders(MERCHANT)[0].ts;
      vi.setSystemTime(new Date(Date.now() + 7));
      expect(await post(second.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      // リストは新しい注文が先頭。2 件は txHash も受付番号も同じで、保存時刻だけが違う。
      expect(orders(MERCHANT).map((order) => [order.txHash, order.orderId, order.ts])).toEqual([
        [BIND_TX, 'alice-order', (firstTs as number) + 7],
        [BIND_TX, 'alice-order', firstTs],
      ]);
      expect(JSON.parse(kv.strings.get(`order:sv:${token}`)!)).toEqual({
        merchant: MERCHANT, chainId: CHAIN, txHash: BIND_TX, orderId: 'alice-order', ts: firstTs,
      });
    });
  });

  describe('同じ支払いの再送', () => {
    it('支払いごとの鍵が done: duplicate (もう 1 件は保存しない)', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      expect((await post(victim.body)).status).toBe(200);
      kv.calls = [];
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, duplicate: true } });
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(callsOn(AUTH_PREFIX).map((call) => call.op)).toEqual(['SET', 'GET']);
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
      expect(writesOn(TX_KEY).filter((call) => call.op === 'DEL')).toEqual([]);
    });

    it('先の 1 通が保存の途中 (支払いごとの鍵が pending): 2 通目は 409 processing・保存は 1 件だけ', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let reached = () => {};
      const atSave = new Promise<void>((resolve) => { reached = resolve; });
      let stopped = false;
      kv.before = async (op) => {
        if (op !== 'LPUSH' || stopped) return;
        stopped = true;
        reached();
        await gate;
      };
      const first = post(victim.body);
      await atSave;
      expect(kv.strings.get(authKeyOf(victim))).toBe('pending');
      expect(await post(victim.body)).toEqual({ status: 409, json: { ok: false, error: 'processing' } });
      expect(kv.strings.get(authKeyOf(victim))).toBe('pending'); // 2 通目は 1 通目の鍵を消さない
      release();
      expect(await first).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
    });

    it('自分で txHash の鍵を取った 2 通目は、支払いごとの鍵が取れなければ txHash の鍵を戻す', async () => {
      const { victim } = bundled();
      kv.strings.set(authKeyOf(victim), 'pending'); // 先の 1 通が処理中
      expect(await post(victim.body)).toEqual({ status: 409, json: { ok: false, error: 'processing' } });
      expect(kv.strings.has(TX_KEY)).toBe(false);
      expect(kv.strings.get(authKeyOf(victim))).toBe('pending');
      expect(orders(MERCHANT)).toEqual([]);
    });
  });

  describe('txHash の鍵に既存の印があるときの鮮度 (30 分の窓)', () => {
    it('30 分を過ぎた取引・txHash の鍵が pending (よその 1 通が処理中): 今までと同じ 409 (保存しない・支払いごとの鍵に触れない)', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'pending');
      blockAgeSec(30 * 60 + 1);
      expect(await post({ ...victim.body, feeTxHash: FEE_TXHASH })).toEqual({ status: 409, json: { ok: false, error: 'processing' } });
      expect(orders(MERCHANT)).toEqual([]);
      expect(callsOn(AUTH_PREFIX)).toEqual([]);
      expect(kv.strings.get(TX_KEY)).toBe('pending');
      expect(spies.after).not.toHaveBeenCalled();
    });

    // 2026-12 の監査 R2-M-03: txHash の鍵の done は、束ねられたほかの支払いの注文のものでありうる。窓の外では、
    // 支払いごとの鍵 (この支払いの注文が保存済みか) を読んで答える。保存していない注文に duplicate を返さない。
    describe('30 分を過ぎた取引・txHash の鍵が done: 支払いごとの鍵で答える', () => {
      const AUTH_GET = (f: Fixture) => [{ op: 'GET', key: authKeyOf(f), args: [] }];

      it('支払いごとの鍵が無い (この支払いの注文は保存していない): 422 tx_too_old (保存しない・鍵を書かない)', async () => {
        const { victim, attacker } = bundled();
        kv.strings.set(TX_KEY, 'done');
        kv.strings.set(authKeyOf(attacker), 'done'); // done は束ねた側の注文のもの
        blockAgeSec(30 * 60 + 1);
        expect(await post({ ...victim.body, feeTxHash: FEE_TXHASH })).toEqual({ status: 422, json: { ok: false, error: 'tx_too_old' } });
        expect(orders(MERCHANT)).toEqual([]);
        expect(callsOn(AUTH_PREFIX)).toEqual(AUTH_GET(victim));
        expect(kv.strings.get(TX_KEY)).toBe('done');
        expect(kv.strings.has(authKeyOf(victim))).toBe(false);
        expect(spies.after).not.toHaveBeenCalled();
        expect(spies.warn).toHaveBeenCalledWith('order.notify.verify_failed', expect.objectContaining({ reason: 'tx_too_old', multi: true }));
      });

      it('支払いごとの鍵が done (保存済みの注文の再送): 今までと同じ duplicate', async () => {
        const { victim } = bundled();
        kv.strings.set(TX_KEY, 'done');
        kv.strings.set(authKeyOf(victim), 'done');
        blockAgeSec(30 * 60 + 1);
        expect(await post({ ...victim.body, feeTxHash: FEE_TXHASH })).toEqual({ status: 200, json: { ok: true, duplicate: true } });
        expect(orders(MERCHANT)).toEqual([]);
        expect(callsOn(AUTH_PREFIX)).toEqual(AUTH_GET(victim));
        expect(kv.strings.get(TX_KEY)).toBe('done');
        expect(spies.after).not.toHaveBeenCalled();
      });

      it('支払いごとの鍵が pending (この支払いの 1 通が保存の途中): 409 processing', async () => {
        const { victim } = bundled();
        kv.strings.set(TX_KEY, 'done');
        kv.strings.set(authKeyOf(victim), 'pending');
        blockAgeSec(30 * 60 + 1);
        expect(await post({ ...victim.body, feeTxHash: FEE_TXHASH })).toEqual({ status: 409, json: { ok: false, error: 'processing' } });
        expect(orders(MERCHANT)).toEqual([]);
        expect(kv.strings.get(authKeyOf(victim))).toBe('pending');
        expect(callsOn(AUTH_PREFIX)).toEqual(AUTH_GET(victim));
        expect(spies.after).not.toHaveBeenCalled();
      });

      it('支払いごとの鍵が読めない: 503 kv_error (保存済みとも未保存とも決めない)', async () => {
        const { victim } = bundled();
        kv.strings.set(TX_KEY, 'done');
        kv.strings.set(authKeyOf(victim), 'done');
        kv.fail = (op, key) => op === 'GET' && key === authKeyOf(victim);
        blockAgeSec(30 * 60 + 1);
        expect(await post({ ...victim.body, feeTxHash: FEE_TXHASH })).toEqual({ status: 503, json: { ok: false, error: 'kv_error' } });
        expect(orders(MERCHANT)).toEqual([]);
        expect(kv.strings.get(TX_KEY)).toBe('done');
        expect(kv.strings.get(authKeyOf(victim))).toBe('done');
        expect(callsOn(AUTH_PREFIX)).toEqual(AUTH_GET(victim));
        expect(spies.after).not.toHaveBeenCalled();
      });

      it('ちょうど 30 分 + 1 秒で、支払いごとの鍵が無い 2 件目は、再送しても 422 のまま (保存されない)', async () => {
        const { victim } = bundled();
        kv.strings.set(TX_KEY, 'done');
        blockAgeSec(30 * 60 + 1);
        for (let i = 0; i < 2; i++) {
          expect(await post(victim.body)).toEqual({ status: 422, json: { ok: false, error: 'tx_too_old' } });
        }
        expect(orders(MERCHANT)).toEqual([]);
        expect(kv.strings.has(authKeyOf(victim))).toBe(false);
      });
    });

    it.each([
      ['done', { status: 422, json: { ok: false, error: 'tx_too_old' } }, true],
      ['pending', { status: 409, json: { ok: false, error: 'processing' } }, false],
    ] as const)('30 分を過ぎた取引・txHash の鍵が %s・ほかの支払いにエージェントの予約: 予約の 409 ではなく窓の外の応答 (保存しない)', async (marker, expected, readsAuthKey) => {
      const { victim, attacker } = bundled();
      kv.strings.set(TX_KEY, marker);
      kv.strings.set(reservationKeyOf(attacker), '{}');
      blockAgeSec(30 * 60 + 1);
      expect(await post(victim.body)).toEqual(expected);
      expect(orders(MERCHANT)).toEqual([]);
      // 支払いごとの鍵は取らない。done のときだけ読む (pending は読みもしない)。
      expect(callsOn(AUTH_PREFIX)).toEqual(readsAuthKey ? [{ op: 'GET', key: authKeyOf(victim), args: [] }] : []);
      expect(kv.strings.get(TX_KEY)).toBe(marker);
      expect(writesOn(TX_KEY)).toEqual([{ op: 'SET', key: TX_KEY, args: ['pending', { nx: true, ttlSec: 120 }] }]);
      // 柵はほかの支払いの予約で reserved。自分の支払いの予約 (無い) を読んでから、鮮度で終わる。
      expect(callsOn('order:agentres:').map((call) => call.key)).toEqual([reservationKeyOf(attacker), reservationKeyOf(victim)]);
      expect(spies.getBlock).toHaveBeenCalledTimes(1);
    });

    it('ちょうど 30 分は窓の中: 保存される', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      blockAgeSec(30 * 60);
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
    });

    it.each([
      ['block の番号が無い', () => { hold.verify = { ...(hold.verify as object), blockNumber: undefined }; }],
      ['block が読めない', () => { spies.getBlock.mockRejectedValue(new Error('rpc down')); }],
      ['block の時刻が許容 (2 分) を超えて未来', () => { blockAgeSec(-(2 * 60 + 1)); }],
    ])('%s: 503 rpc_error (保存しない・支払いごとの鍵に触れない・txHash の鍵を消さない)', async (_label, arrange) => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      arrange();
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'rpc_error' } });
      expect(orders(MERCHANT)).toEqual([]);
      expect(callsOn(AUTH_PREFIX)).toEqual([]);
      expect(kv.strings.get(TX_KEY)).toBe('done');
    });

    it('block の時刻が 2 分ちょうど未来は許容の中: 保存される', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      blockAgeSec(-2 * 60);
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
    });
  });

  describe('txHash の鍵が pending (よその 1 通が処理中)', () => {
    it('待たずに保存される。よその pending には触れない', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'pending');
      kv.ttls.set(TX_KEY, 120);
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(kv.strings.get(TX_KEY)).toBe('pending');
      expect(kv.ttls.get(TX_KEY)).toBe(120);
      expect(writesOn(TX_KEY)).toEqual([{ op: 'SET', key: TX_KEY, args: ['pending', { nx: true, ttlSec: 120 }] }]);
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
    });
  });

  describe('receipt にエージェントの予約がある', () => {
    it('よその支払いの予約・自分の支払いは予約なし: 保存される。txHash の鍵は消えていて、支払いごとの鍵だけが done', async () => {
      const { victim, attacker } = bundled();
      kv.strings.set(reservationKeyOf(attacker), '{}');
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(kv.strings.has(TX_KEY)).toBe(false);
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
      expect(opsAndKeys()).toEqual([
        ['SET', TX_KEY],
        ['GET', reservationKeyOf(attacker)], // 柵: よその予約で reserved
        ['GET', reservationKeyOf(victim)], // 自分の支払いの予約だけを読む
        ['DEL', TX_KEY], // txHash の鍵を done にしない (エージェントの保存を衝突させない)
        ['SET', authKeyOf(victim)],
        ['LPUSH', listKeyOf(MERCHANT)],
        ['SET', authKeyOf(victim)],
        ['LTRIM', listKeyOf(MERCHANT)], ['EXPIRE', listKeyOf(MERCHANT)],
      ]);
      // txHash の鍵に done を書いていない。
      expect(writesOn(TX_KEY).some((call) => call.args[0] === 'done')).toBe(false);
    });

    it('よその予約があり、txHash の鍵はエージェントが done にした後: 保存される。txHash の鍵には触れない', async () => {
      const { victim, attacker } = bundled();
      kv.strings.set(reservationKeyOf(attacker), '{}');
      kv.strings.set(TX_KEY, 'done');
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(kv.strings.get(TX_KEY)).toBe('done');
      expect(writesOn(TX_KEY)).toEqual([{ op: 'SET', key: TX_KEY, args: ['pending', { nx: true, ttlSec: 120 }] }]);
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
    });

    it('自分の支払いにエージェントの予約: 409 reserved_order (txHash の鍵を戻す・支払いごとの鍵に触れない)', async () => {
      const { victim } = bundled();
      kv.strings.set(reservationKeyOf(victim), '{}');
      expect(await post(victim.body)).toEqual({ status: 409, json: { ok: false, error: 'reserved_order' } });
      expect(orders(MERCHANT)).toEqual([]);
      expect(kv.strings.has(TX_KEY)).toBe(false);
      expect(callsOn(AUTH_PREFIX)).toEqual([]);
    });

    it('自分の支払いの予約が読めない: 503 storage_unavailable (txHash の鍵を戻す・保存しない)', async () => {
      const { victim, attacker } = bundled();
      kv.strings.set(reservationKeyOf(attacker), '{}');
      kv.fail = (op, key) => op === 'GET' && key === reservationKeyOf(victim);
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'storage_unavailable' } });
      expect(orders(MERCHANT)).toEqual([]);
      expect(kv.strings.has(TX_KEY)).toBe(false);
      expect(callsOn(AUTH_PREFIX)).toEqual([]);
    });

    it('柵そのものが読めない: 今までと同じ 503 storage_unavailable (binding を計算しない)', async () => {
      const { victim, attacker } = bundled();
      kv.fail = (op, key) => op === 'GET' && key === reservationKeyOf(attacker);
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'storage_unavailable' } });
      expect(spies.binding).not.toHaveBeenCalled();
      expect(callsOn(AUTH_PREFIX)).toEqual([]);
    });

    describe('txHash の鍵を消した後は、後始末がもう一度消さない', () => {
      // 消した後にエージェントの保存が txHash の鍵を done にした、という並び。支払いごとの鍵を取る直前に差し込む。
      function agentSavesAfterRelease(victim: Fixture, failAt: 'authClaim' | 'save' | 'throw') {
        kv.before = (op, key) => {
          if (op === 'SET' && key === authKeyOf(victim) && kv.strings.get(TX_KEY) !== 'done') kv.strings.set(TX_KEY, 'done');
          if (failAt === 'throw' && op === 'LPUSH') throw new Error('boom');
        };
        const failing = kv.fail;
        kv.fail = (op, key, args) => failing?.(op, key, args) === true ||
          (failAt === 'authClaim' && op === 'SET' && key === authKeyOf(victim)) ||
          (failAt === 'save' && op === 'LPUSH');
      }

      it.each([
        ['支払いごとの鍵が取れない (KV の失敗)', 'authClaim', { status: 503, json: { ok: false, error: 'kv_error' } }],
        ['保存の失敗', 'save', { status: 503, json: { ok: false, error: 'kv_error' } }],
        ['保存の途中の例外', 'throw', { status: 503, json: { ok: false, error: 'internal_error' } }],
      ] as const)('%s: エージェントが done にした txHash の鍵は残る', async (_label, failAt, expected) => {
        const { victim, attacker } = bundled();
        kv.strings.set(reservationKeyOf(attacker), '{}');
        agentSavesAfterRelease(victim, failAt);
        expect(await post(victim.body)).toEqual(expected);
        expect(kv.strings.get(TX_KEY)).toBe('done');
        expect(callsOn(TX_KEY).filter((call) => call.op === 'DEL')).toHaveLength(1);
        expect(kv.strings.has(authKeyOf(victim))).toBe(false); // 自分が取った支払いごとの鍵は戻す
        expect(orders(MERCHANT)).toEqual([]);
      });

      it('txHash の鍵は消えたが応答だけが失われた → エージェントが done にした → 後始末は消し直さない', async () => {
        const { victim, attacker } = bundled();
        kv.strings.set(reservationKeyOf(attacker), '{}');
        // 実際の順: (1) 人の側の DEL は KV に届いて鍵は消えるが、応答は失敗で返る。
        kv.failAfter = (op, key) => op === 'DEL' && key === TX_KEY;
        // (2) その後、エージェントの保存が txHash の鍵を done にする。(3) 人の側は保存に失敗して後始末をする。
        let txKeyWhenAgentSaved: string | undefined = 'まだ';
        agentSavesAfterRelease(victim, 'save');
        const agentSaves = kv.before;
        kv.before = (op, key, args) => {
          if (op === 'SET' && key === authKeyOf(victim)) txKeyWhenAgentSaved = kv.strings.get(TX_KEY);
          return agentSaves?.(op, key, args);
        };
        expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'kv_error' } });
        expect(txKeyWhenAgentSaved).toBeUndefined(); // エージェントが書く前に、人の側の pending は消えていた
        expect(callsOn(TX_KEY).filter((call) => call.op === 'DEL')).toHaveLength(1);
        expect(kv.strings.get(TX_KEY)).toBe('done');
        expect(kv.strings.has(authKeyOf(victim))).toBe(false);
      });

      it('txHash の鍵は消えたが応答だけが失われ、保存は成功: txHash の鍵を作り直さない (done を書かない)', async () => {
        const { victim, attacker } = bundled();
        kv.strings.set(reservationKeyOf(attacker), '{}');
        kv.failAfter = (op, key) => op === 'DEL' && key === TX_KEY;
        expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
        expect(kv.strings.has(TX_KEY)).toBe(false);
        expect(writesOn(TX_KEY).some((call) => call.args[0] === 'done')).toBe(false);
        expect(kv.strings.get(authKeyOf(victim))).toBe('done');
      });

      it('txHash の鍵を消す要求が KV に届かず (鍵は pending のまま) 保存は成功: txHash の鍵に done を書かない', async () => {
        const { victim, attacker } = bundled();
        kv.strings.set(reservationKeyOf(attacker), '{}');
        kv.fail = (op, key) => op === 'DEL' && key === TX_KEY;
        expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
        expect(kv.strings.get(TX_KEY)).toBe('pending'); // 120 秒で自然に切れる
        expect(writesOn(TX_KEY).some((call) => call.args[0] === 'done')).toBe(false);
        expect(kv.strings.get(authKeyOf(victim))).toBe('done');
      });
    });
  });

  describe('束縛なしの注文との衝突 (既存の確認)', () => {
    it('txHash の鍵が done で、同じ取引の束縛なしの注文が一覧にある: 今までと同じ bindingConflict (支払いごとの鍵に触れない)', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      const stored = JSON.stringify({
        orderId: 'unbound', items: [], table: null, amount: String(1000n * JPYC), txHash: BIND_TX, chainId: CHAIN,
        from: '', ts: 1, fulfilled: false, bindingMissing: true,
      });
      kv.lists.set(listKeyOf(MERCHANT), [stored]);
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, duplicate: true, bindingConflict: true } });
      expect(kv.lists.get(listKeyOf(MERCHANT))).toEqual([stored]);
      expect(callsOn(AUTH_PREFIX)).toEqual([]);
      expect(spies.getBlock).not.toHaveBeenCalled();
    });

    it('一覧が読めない: 今までと同じ 503 kv_error', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      kv.fail = (op) => op === 'LRANGE';
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'kv_error' } });
      expect(callsOn(AUTH_PREFIX)).toEqual([]);
    });
  });

  describe('KV の失敗', () => {
    it('支払いごとの鍵の昇格だけが失敗: 200 のまま warn (保存は止めない)', async () => {
      const { victim } = bundled();
      kv.fail = (op, key, args) => op === 'SET' && key === authKeyOf(victim) && args[0] === 'done';
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(spies.warn).toHaveBeenCalledWith('order.notify.promote_failed', {
        reason: 'network_error', chainId: CHAIN, merchant: MERCHANT, key: 'authorization',
      });
      expect(kv.strings.get(authKeyOf(victim))).toBe('pending');
      expect(kv.strings.get(TX_KEY)).toBe('done');
    });

    // 受け入れた限界の characterization (2026-12 の監査 R2-M-03 の直しの後): 保存は済んだが支払いごとの鍵が done に
    // ならなかった注文の、窓の外の再送。txHash の鍵は done (よその注文か自分の昇格) のまま。
    it('昇格が失敗した注文の、30 分を過ぎた再送: pending が残るあいだは 409・失効した後は 422 (保存は 1 件のまま)', async () => {
      const { victim } = bundled();
      kv.fail = (op, key, args) => op === 'SET' && key === authKeyOf(victim) && args[0] === 'done';
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      kv.fail = null;
      blockAgeSec(30 * 60 + 1);
      expect(await post(victim.body)).toEqual({ status: 409, json: { ok: false, error: 'processing' } });
      kv.strings.delete(authKeyOf(victim)); // pending の失効 (120 秒)
      expect(await post(victim.body)).toEqual({ status: 422, json: { ok: false, error: 'tx_too_old' } });
      expect(orders(MERCHANT)).toHaveLength(1);
    });

    it('保存を知らせる warn が例外を出しても、保存の後の処理は済んでいる (2 つの鍵は done・一覧の TTL・ポインタ・再送は duplicate)', async () => {
      const token = 'p'.repeat(43);
      const { victim } = bundled({ statusToken: token });
      spies.warn.mockImplementation((event: string) => {
        if (event === 'order.notify.multi_settle_stored') throw new Error('logger down');
      });
      try {
        // 保存の後の例外の応答は今までの catch のまま (503)。鍵の昇格は warn より先に済んでいる。
        expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'internal_error' } });
      } finally {
        spies.warn.mockReset();
      }
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(kv.strings.get(TX_KEY)).toBe('done');
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
      // 受注の一覧の上限と 72 時間の TTL、注文状況のポインタも、warn より先に済んでいる。
      expect(callsOn(listKeyOf(MERCHANT)).filter((call) => call.op !== 'LPUSH')).toEqual([
        { op: 'LTRIM', key: listKeyOf(MERCHANT), args: [0, 199] },
        { op: 'EXPIRE', key: listKeyOf(MERCHANT), args: [72 * 60 * 60] },
      ]);
      expect(JSON.parse(kv.strings.get(`order:sv:${token}`)!)).toEqual({
        merchant: MERCHANT, chainId: CHAIN, txHash: BIND_TX, orderId: 'alice-order', ts: orders(MERCHANT)[0].ts,
      });
      expect(kv.ttls.get(`order:sv:${token}`)).toBe(72 * 60 * 60);
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, duplicate: true } });
      expect(orders(MERCHANT)).toHaveLength(1);
    });

    it('支払いごとの鍵を取るときの KV の失敗: 503 kv_error・自分が取った txHash の鍵を戻す', async () => {
      const { victim } = bundled();
      kv.fail = (op, key) => op === 'SET' && key === authKeyOf(victim);
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'kv_error' } });
      expect(kv.strings.has(TX_KEY)).toBe(false);
      expect(orders(MERCHANT)).toEqual([]);
    });

    it('支払いごとの鍵を取るときの KV の失敗・txHash の鍵はよそのもの: 503 kv_error・txHash の鍵を消さない', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      kv.fail = (op, key) => op === 'SET' && key === authKeyOf(victim);
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'kv_error' } });
      expect(kv.strings.get(TX_KEY)).toBe('done');
      expect(callsOn(TX_KEY).filter((call) => call.op === 'DEL')).toEqual([]);
    });

    it('支払いごとの鍵が取れず、既存の値も読めない: 503 kv_error・よその鍵を消さない', async () => {
      const { victim } = bundled();
      kv.strings.set(authKeyOf(victim), 'done');
      kv.fail = (op, key) => op === 'GET' && key === authKeyOf(victim);
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'kv_error' } });
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
      expect(kv.strings.has(TX_KEY)).toBe(false); // 自分が取った txHash の鍵だけを戻す
    });

    it('保存の失敗: 503 kv_error・自分が取った 2 つの鍵を戻す (再送で保存できる)', async () => {
      const { victim } = bundled();
      kv.fail = (op) => op === 'LPUSH';
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'kv_error' } });
      expect(kv.strings.has(TX_KEY)).toBe(false);
      expect(kv.strings.has(authKeyOf(victim))).toBe(false);
      kv.fail = null;
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, orderId: 'alice-order' } });
      expect(orders(MERCHANT)).toHaveLength(1);
    });

    it('保存の失敗・txHash の鍵はよそのもの: 支払いごとの鍵だけを戻す', async () => {
      const { victim } = bundled();
      kv.strings.set(TX_KEY, 'done');
      kv.fail = (op) => op === 'LPUSH';
      expect(await post(victim.body)).toEqual({ status: 503, json: { ok: false, error: 'kv_error' } });
      expect(kv.strings.get(TX_KEY)).toBe('done');
      expect(kv.strings.has(authKeyOf(victim))).toBe(false);
    });
  });

  describe('30 分を過ぎた再送で、txHash の鍵が無い (支払いごとの鍵だけで保存された注文)', () => {
    it('支払いごとの鍵が done: duplicate (保存しない・取った txHash の鍵を戻す)', async () => {
      const { victim } = bundled();
      kv.strings.set(authKeyOf(victim), 'done');
      blockAgeSec(30 * 60 + 1);
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, duplicate: true } });
      expect(orders(MERCHANT)).toEqual([]);
      expect(kv.strings.has(TX_KEY)).toBe(false);
      expect(kv.strings.get(authKeyOf(victim))).toBe('done');
      // 支払いごとの鍵は読むだけ。
      expect(callsOn(AUTH_PREFIX)).toEqual([{ op: 'GET', key: authKeyOf(victim), args: [] }]);
    });

    it('よその予約があって txHash の鍵を消して保存した注文の、30 分後の再送も duplicate', async () => {
      const { victim, attacker } = bundled();
      kv.strings.set(reservationKeyOf(attacker), '{}');
      expect((await post(victim.body)).status).toBe(200);
      expect(kv.strings.has(TX_KEY)).toBe(false);
      blockAgeSec(30 * 60 + 1);
      expect(await post(victim.body)).toEqual({ status: 200, json: { ok: true, duplicate: true } });
      expect(orders(MERCHANT)).toHaveLength(1);
      expect(kv.strings.has(TX_KEY)).toBe(false);
    });

    it.each([
      ['支払いごとの鍵が無い', (_victim: Fixture) => {}],
      ['支払いごとの鍵が pending', (victim: Fixture) => { kv.strings.set(authKeyOf(victim), 'pending'); }],
      ['支払いごとの鍵が読めない', (victim: Fixture) => {
        kv.strings.set(authKeyOf(victim), 'done');
        kv.fail = (op, key) => op === 'GET' && key === authKeyOf(victim);
      }],
      ['柵が読めない', (victim: Fixture) => {
        kv.strings.set(authKeyOf(victim), 'done');
        kv.fail = (op, key) => op === 'GET' && key.startsWith('order:agentres:');
      }],
      ['自分の支払いにエージェントの予約がある', (victim: Fixture) => {
        kv.strings.set(authKeyOf(victim), 'done');
        kv.strings.set(reservationKeyOf(victim), '{}');
      }],
    ])('%s: 今までと同じ 422 tx_too_old (保存しない・txHash の鍵を戻す)', async (_label, arrange) => {
      const { victim } = bundled();
      arrange(victim);
      blockAgeSec(30 * 60 + 1);
      const before = new Map(kv.strings);
      expect(await post(victim.body)).toEqual({ status: 422, json: { ok: false, error: 'tx_too_old' } });
      expect(orders(MERCHANT)).toEqual([]);
      expect(kv.strings).toEqual(before); // txHash の鍵は戻り、ほかの鍵は書き換えていない
      expect(writesOn(authKeyOf(victim))).toEqual([]);
    });

    it('bind が合わない通知は、支払いごとの鍵が done でも 422 tx_too_old (鍵を読まない)', async () => {
      const { victim } = bundled();
      kv.strings.set(authKeyOf(victim), 'done');
      blockAgeSec(30 * 60 + 1);
      expect(await post({ ...victim.body, orderId: 'すり替え' })).toEqual({ status: 422, json: { ok: false, error: 'tx_too_old' } });
      expect(callsOn(AUTH_PREFIX)).toEqual([]);
      expect(callsOn('order:agentres:')).toEqual([]);
    });
  });
});

// 店舗の値引き (公開 storefront の設定) を当てて払った注文に、受注の「値引き −X」と明細の値引きが付くこと。relay の通知は
// 正準の注文 (値引きの欄を持たない) を送るので、body の値引きでなく receipt の額で決める。
describe('値引きして払った relay の注文', () => {
  const shop = (over: object) => {
    hold.handles.alice = { config: { to: MERCHANT }, storefront: { chain: 'polygon', mode: 'preorder', ...over } };
  };
  const percent = (value: string) => ({ kind: 'percent', value });
  const yen = (value: string) => parseUnits(value, 18);
  const notify = async (paid: Fixture, value: bigint, logs = paid.logs) => {
    receipt(logs, { value });
    // 本物の送り手 (lib/orderDelivery) が作る本文。値引きの欄は無い。
    const body = JSON.parse(resolveOrderDelivery(paid.record, BIND_TX).notifyBody!) as Record<string, unknown>;
    expect(body).not.toHaveProperty('discount');
    expect((await post(body)).status).toBe(200);
    return orders(MERCHANT)[0];
  };

  // 利用料は preorder 3%・店頭 1% (lib/mobileOrderFee)。お店が負担 = 着金から引かれる・お客様が負担 = 上に乗る。
  it.each([
    ['お店が負担・10%引き', '1000', { feePayer: 'merchant', discount: percent('10') }, '873', '27', '100'],
    ['お客様が負担・10%引き', '1000', { feePayer: 'customer', discount: percent('10') }, '900', '27', '100'],
    ['店頭 1%・10%引き', '1000', { mode: 'storefront', discount: percent('10') }, '891', '9', '100'],
    ['端数を丸めた値引き (999 の 12.5% = 124)', '999', { feePayer: 'merchant', discount: percent('12.5') }, '848.75', '26.25', '124'],
    ['お店が負担・定価 (値引きの前に開いた画面)', '1000', { feePayer: 'merchant', discount: percent('10') }, '970', '30', null],
    ['お客様が負担・定価', '1000', { feePayer: 'customer', discount: percent('10') }, '1000', '30', null],
    ['お店が負担・定価で、利用料が今の値引きと同じ額', '1000', { feePayer: 'merchant', discount: percent('3') }, '970', '30', null],
    ['お客様が負担・値引き後の利用料を足すと定価と同じ額', '1030', { feePayer: 'customer', discount: { kind: 'amount', value: '30' } }, '1000', '30', '30'],
    ['5%引きで払い、今は 10%引き', '1000', { feePayer: 'merchant', discount: percent('10') }, '921.5', '28.5', null],
    ['お客様が負担・10%引きで払い、今は 7.3%引き (着金 + 利用料が今の値引き後の額と同じ)', '1000', { feePayer: 'customer', discount: percent('7.3') }, '900', '27', null],
    ['値引きの無いお店', '1000', { feePayer: 'merchant' }, '970', '30', null],
  ] as const)('%s', async (_name, price, storefront, value, fee, discount) => {
    shop(storefront);
    const paid = payment('alice', { items: [{ name: 'ブレンド', qty: 1, price }] }, yen(value), yen(fee));
    const stored = await notify(paid, yen(value));
    expect(stored.discount).toBe(discount === null ? undefined : yen(discount).toString());
    // 着金の額 (権威) は値引きの判定で変わらない。
    expect(stored.amount).toBe(yen(value).toString());
  });

  it.each([['900', '100'], ['1000', null]] as const)('forwarder を通らない relay (利用料なし): 着金 %s', async (value, discount) => {
    hold.enableMobileOrderFee = false;
    shop({ discount: percent('10') });
    const { order } = payment('alice');
    const paid = bindingFixture('free', { ...order }, yen(value));
    const stored = await notify(paid, yen(value));
    expect(stored.discount).toBe(discount === null ? undefined : yen(discount).toString());
  });

  it('本文の値引き (bind の対象でない) では決めない', async () => {
    shop({ feePayer: 'merchant', discount: percent('10') });
    const paid = payment('alice', {}, yen('970'), yen('30')); // 定価で払った
    receipt(paid.logs, { value: yen('970') });
    expect((await post({ ...paid.body, discount: '100' })).status).toBe(200);
    expect(orders(MERCHANT)[0].discount).toBeUndefined();
  });

  it('Settled の利用料の受取先が server の設定と違うときは、注文の額を決めずに付けない', async () => {
    shop({ feePayer: 'merchant', discount: percent('3') });
    // 定価 1,000 を払い、着金 970 = 今の 3%引き後の額。利用料を 0 と読んで「970 の注文」と取り違えない。
    const paid = payment('alice', {}, yen('970'), yen('30'), OTHER_SHOP);
    const stored = await notify(paid, yen('970'));
    expect(stored.discount).toBeUndefined();
    // 逆向き: 10%引きで払っていても、受取先の違う利用料を足して 900 とはしない。
    shop({ feePayer: 'merchant', discount: percent('10') });
    const discounted = payment('alice', { orderId: 'second' }, yen('873'), yen('27'), OTHER_SHOP);
    kv.strings.clear();
    expect((await notify(discounted, yen('873'))).discount).toBeUndefined();
  });

  it('1 つの取引に束ねられた、同じお店のほかの支払いの額では決めない', async () => {
    shop({ feePayer: 'merchant', discount: percent('10') });
    const paid = payment('alice', {}, yen('873'), yen('27'));
    const other = payment('mallory', { merchant: MERCHANT }, yen('970'), yen('30'));
    // receipt 全体の額 (2 つの合計) を渡しても、この注文の Settled の額で決める。
    const stored = await notify(paid, yen('1843'), [...other.logs, ...paid.logs]);
    expect(stored.amount).toBe(yen('873').toString());
    expect(stored.discount).toBe(yen('100').toString());
  });

  it('履歴の明細と明細 CSV の行に、配った値引きの額が入る', async () => {
    shop({ feePayer: 'merchant', discount: percent('10') });
    const paid = payment('alice', {}, 873n * JPYC, 27n * JPYC);
    receipt(paid.logs, { value: 873n * JPYC });
    await post(JSON.parse(resolveOrderDelivery(paid.record, BIND_TX).notifyBody!) as Record<string, unknown>);
    const stored = parseStoredOrder(kv.lists.get(listKeyOf(MERCHANT))![0])!;
    const evidence = readOrderSaleEvidence(stored, MERCHANT, {
      transactionHash: stored.txHash, status: 'success', blockNumber: 1n, logs: paid.logs,
    } as never)!;
    const entry = buildOrderSaleEntry(stored, MERCHANT, evidence)!;
    expect(entry.lineItems?.map(({ name, amount, discount }) => [name, amount, discount])).toEqual([['ブレンド', '1000', '100']]);
    const csv = toLineItemsCsv([entry]);
    if (!csv.ok) throw new Error(csv.reason);
    const [header, row] = csv.csv.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.split(','));
    expect(row[header.findIndex((name) => name.includes('値引'))].replace(/"/g, '')).toBe('100');
  });
});
