// x402 facilitator: 予約の token ↔ その token の settle が送った取引の記録と、status の reservation。
//
// 依頼 (x402-jpyc-gateway): settle が 202・応答なしのとき、status に verify の token を付けて聞き、
// 「この token の settle が送った取引で決済された」ときだけ matched と答えてほしい。
// 外すのは KV (Map)・on-chain I/O (viem の client)・broadcast (selfHostRelayer)・予約の consume の結果だけ。
// route → forwarderSettleService → recoverViaForwarder → relayBroadcast → relayGuards → facilitatorSettleBinding →
// facilitatorStatus は実物を走らせる。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeAbiParameters,
  getAddress,
  keccak256,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const AMOY = 80002;
const CUSTOMER_PK = `0x${'3'.repeat(64)}` as Hex;
const FORWARDER = getAddress('0x752b7aad0089286eb7b553d84d05233d80c9fcb4');
const FEE_RECEIVER = getAddress('0xdead000000000000000000000000000000001234');
const MERCHANT = getAddress('0x1234567890123456789012345678901234567890');
const TX_1 = `0x${'a1'.repeat(32)}` as Hex;
const TX_2 = `0x${'b2'.repeat(32)}` as Hex;
const INTENT_SALT = `0x${'77'.repeat(32)}` as Hex;
const JPY = 10n ** 18n;
const TOKEN_X = `x402r1_${'1'.repeat(64)}`;
const SETTLED_TOPIC = keccak256(
  toHex('Settled(address,bytes32,address,uint256,address,uint256)'),
);

vi.hoisted(() => {
  process.env.RELAYER_PRIVATE_KEY = `0x${'1'.repeat(64)}`;
  delete process.env.GELATO_SPONSOR_API_KEY;
  process.env.NEXT_PUBLIC_JPYC_FORWARDER_AMOY =
    '0x752b7aad0089286eb7b553d84d05233d80c9fcb4';
  process.env.NEXT_PUBLIC_FEE_RECEIVER_ADDRESS =
    '0xdead000000000000000000000000000000001234';
  // 決済 relay (recover) と x402 facilitator が同じ feeValue (2 JPYC のフロア) を期待するようにそろえる。
  process.env.X402_FEE_BPS = '0';
  process.env.X402_FEE_FLOOR_JPYC = '2';
});

// broadcast は送った hash を順に返す。poll は 'success' / 'pending' / 'replaced' (同じ relayer の nonce の別の取引 =
// TX_2 が確定した) / 'hang' (関数の打ち切り = 応答しない)。pollAdvanceSec は poll のあいだに進む KV の時計、
// onPoll は poll が始まった時に呼ぶ観測。
const io = vi.hoisted(() => ({
  hashes: [] as Hex[],
  submits: [] as Hex[],
  pollMode: 'success' as 'success' | 'pending' | 'replaced' | 'hang',
  pollAdvanceSec: 0,
  onPoll: null as (() => void) | null,
}));

vi.mock('@/lib/relay/selfHostRelayer', () => ({
  submitSelfHost: vi.fn(async () => {
    const hash = io.hashes[io.submits.length];
    if (!hash) throw new Error('test: no more hashes');
    io.submits.push(hash);
    return { taskId: hash };
  }),
  pollSelfHost: vi.fn(async (_io: unknown, taskId: string) => {
    io.onPoll?.();
    if (io.pollMode === 'hang') return new Promise(() => {});
    kv.now += io.pollAdvanceSec;
    if (io.pollMode === 'pending') return { state: 'pending' as const, txHash: taskId };
    if (io.pollMode === 'replaced') {
      return { state: 'pending' as const, txHash: `0x${'b2'.repeat(32)}` };
    }
    return { state: 'success' as const, txHash: taskId };
  }),
}));

vi.mock('@/lib/relay/forwarderHealth', () => ({
  verifyForwarderHealth: vi.fn(async () => null),
}));

// チェーンの状態: どの取引で authorization が実行されたか (executedBy) と、取引ごとのレシート。
const chain = vi.hoisted(() => ({
  executedBy: null as Hex | null,
  receipts: new Map<string, { status: 'success' | 'reverted'; logs: unknown[] }>(),
}));

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: async (args: { functionName: string }) => {
        if (args.functionName === 'balanceOf') return 10_000n * JPY;
        if (args.functionName === 'authorizationState') return chain.executedBy !== null;
        return 0n;
      },
      getBalance: async () => 10n ** 18n,
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        const receipt = chain.receipts.get(hash.toLowerCase());
        if (!receipt) throw new Error('test: receipt not found');
        return { transactionHash: hash, ...receipt };
      },
      getBlockNumber: async () => 1_000n,
      getLogs: async () =>
        chain.executedBy === null ? [] : [{ transactionHash: chain.executedBy }],
    }),
    createWalletClient: () => ({}),
  };
});

const kv = vi.hoisted(() => ({
  now: 1_000,
  values: new Map<string, { value: string; expiresAt: number | null }>(),
  counters: new Map<string, number>(),
  // 予約の token ↔ 取引の記録 (x402fac:binding:) への SET だけを失敗 ('fail') か例外 ('throw') にする。
  bindingFault: null as 'fail' | 'throw' | null,
  // 記録への SET を遅らせる (poll の前に書き終えることを確かめる)。
  bindingDelayMs: 0,
}));

vi.mock('@/lib/kv', () => {
  const live = (key: string) => {
    const entry = kv.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && kv.now >= entry.expiresAt) {
      kv.values.delete(key);
      return null;
    }
    return entry.value;
  };
  return {
    isKvConfigured: () => true,
    kvGet: async (key: string) => ({ ok: true as const, value: live(key) }),
    kvSet: async (
      key: string,
      value: string,
      opts: { nx?: boolean; ttlSec?: number } = {},
    ) => {
      if (kv.bindingDelayMs > 0 && key.startsWith('x402fac:binding:')) {
        await new Promise((resolve) => setTimeout(resolve, kv.bindingDelayMs));
      }
      if (kv.bindingFault && key.startsWith('x402fac:binding:')) {
        if (kv.bindingFault === 'throw') throw new Error('kv boom');
        return { ok: false as const, reason: 'network_error' as const };
      }
      if (opts.nx && live(key) !== null) return { ok: true as const, value: null };
      kv.values.set(key, {
        value,
        expiresAt: opts.ttlSec === undefined ? null : kv.now + opts.ttlSec,
      });
      return { ok: true as const, value: 'OK' as const };
    },
    kvDel: async (key: string) => ({
      ok: true as const,
      value: kv.values.delete(key) ? 1 : 0,
    }),
    kvLpush: async () => ({ ok: true as const, value: 1 }),
    kvLrange: async () => ({ ok: true as const, value: [] }),
    kvLtrim: async () => ({ ok: true as const, value: 'OK' as const }),
    kvIncr: async (key: string) => {
      const value = (kv.counters.get(key) ?? 0) + 1;
      kv.counters.set(key, value);
      return { ok: true as const, value };
    },
    kvDecr: async (key: string) => {
      const value = (kv.counters.get(key) ?? 0) - 1;
      kv.counters.set(key, value);
      return { ok: true as const, value };
    },
    kvExpire: async () => ({ ok: true as const, value: 1 }),
    kvEval: async () => ({ ok: true as const, value: null }),
  };
});

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      enableJpycEip3009: true,
      enableX402Facilitator: true,
      feeReceiver: '0xdead000000000000000000000000000000001234',
      feeReceiverConfigured: true,
      enableUsageFee: false,
      enableMobileOrderFee: false,
      enablePushNotify: false,
      enableTipMessage: false,
      recoverFeeBps: 0,
    },
  };
});

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), record: vi.fn() },
}));
vi.mock('@/lib/metrics', () => ({
  recordMetric: vi.fn(async () => undefined),
  recordMetricAfterResponse: vi.fn(),
}));
vi.mock('@/lib/x402/registry', () => ({ recordSettlement: vi.fn(async () => undefined) }));
vi.mock('@/lib/x402/receipt', () => ({
  makeSettlementReceipt: vi.fn(() => ({})),
  signReceipt: vi.fn(async () => null),
}));
vi.mock('@/lib/x402/settleLedger', () => ({
  atomicToHuman: () => '0',
  recordSettleLedgerAfterResponse: vi.fn(),
}));
// 予約の consume の結果 (Lua) はテストごとに決める。
vi.mock('@/lib/x402/facilitatorReservation', () => ({
  consumeFacilitatorPayment: vi.fn(async () => ({ status: 'missing' })),
}));
vi.mock('@/lib/x402/purchaseSettleGate', () => ({
  checkHostedIntentSettleAdmission: vi.fn(async () => 'allow'),
}));

import { POST as relayPost } from '@/app/api/relay/jpyc/route';
import { POST as settlePost } from '@/app/api/facilitator/settle/route';
import { POST as statusPost } from '@/app/api/facilitator/status/route';
import {
  buildForwarderNonce,
  buildReceiveWithAuthorizationTypedData,
  type ForwarderSettleParams,
} from '@/lib/relay/forwarderIntent';
import { jpycAddressFor } from '@/lib/relay/relayProvider';
import { consumeFacilitatorPayment } from '@/lib/x402/facilitatorReservation';
import { settleBindingKey } from '@/lib/x402/facilitatorSettleBinding';
import { logger } from '@/lib/logger';

const customer = privateKeyToAccount(CUSTOMER_PK);
const consume = vi.mocked(consumeFacilitatorPayment);

function makeParams(): ForwarderSettleParams {
  return {
    from: getAddress(customer.address),
    merchant: MERCHANT,
    merchantValue: 1_000n * JPY,
    feeReceiver: FEE_RECEIVER,
    feeValue: 2n * JPY,
    validAfter: 0n,
    validBefore: BigInt(Math.floor(Date.now() / 1000) + 300),
    intentSalt: INTENT_SALT,
  };
}

async function signParams(params: ForwarderSettleParams): Promise<Hex> {
  const jpyc = jpycAddressFor(AMOY);
  if (!jpyc) throw new Error('JPYC address unresolved for Amoy');
  return customer.signTypedData(
    buildReceiveWithAuthorizationTypedData(params, AMOY, jpyc, FORWARDER),
  );
}

function topic(address: Address): Hex {
  return `0x${address.slice(2).toLowerCase().padStart(64, '0')}` as Hex;
}

// この支払いの Settled を含む成功レシート。
function settledReceipt(params: ForwarderSettleParams) {
  return {
    status: 'success' as const,
    logs: [
      {
        address: FORWARDER,
        topics: [
          SETTLED_TOPIC,
          topic(params.from),
          buildForwarderNonce(params, AMOY, FORWARDER),
          topic(params.merchant),
        ],
        data: encodeAbiParameters(
          [{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }],
          [params.merchantValue, params.feeReceiver, params.feeValue],
        ),
      },
    ],
  };
}

// tx で authorization が実行された (確定した) ことにする。
function confirm(params: ForwarderSettleParams, tx: Hex) {
  chain.executedBy = tx;
  chain.receipts.set(tx.toLowerCase(), settledReceipt(params));
}

function facilitatorBody(
  params: ForwarderSettleParams,
  signature: Hex,
  reservationToken?: unknown,
): Record<string, unknown> {
  return {
    x402Version: 1,
    paymentPayload: {
      x402Version: 1,
      scheme: 'exact',
      network: `eip155:${AMOY}`,
      payload: {
        signature,
        authorization: {
          from: params.from,
          validAfter: params.validAfter.toString(),
          validBefore: params.validBefore.toString(),
          intentSalt: params.intentSalt,
        },
      },
    },
    paymentRequirements: {
      scheme: 'exact',
      network: `eip155:${AMOY}`,
      maxAmountRequired: (params.merchantValue + params.feeValue).toString(),
      resource: 'https://gateway.example/api/consult',
      description: 'x',
      mimeType: '',
      payTo: FORWARDER,
      maxTimeoutSeconds: 600,
      asset: jpycAddressFor(AMOY),
      extra: {
        openpay: {
          merchant: params.merchant,
          merchantValue: params.merchantValue.toString(),
          feeReceiver: params.feeReceiver,
          feeValue: params.feeValue.toString(),
        },
      },
    },
    ...(reservationToken === undefined ? {} : { reservationToken }),
  };
}

function post(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
    body: JSON.stringify(body),
  });
}

function settle(params: ForwarderSettleParams, signature: Hex, token?: string) {
  return settlePost(
    post('http://localhost/api/facilitator/settle', facilitatorBody(params, signature, token)),
  );
}

async function status(params: ForwarderSettleParams, signature: Hex, token?: unknown) {
  const res = await statusPost(
    post('http://localhost/api/facilitator/status', facilitatorBody(params, signature, token)),
  );
  return { status: res.status, body: await res.json() };
}

function relayRequest(params: ForwarderSettleParams, signature: Hex): Request {
  return post('http://localhost/api/relay/jpyc', {
    chainId: AMOY,
    from: params.from,
    merchant: params.merchant,
    merchantValue: params.merchantValue.toString(),
    feeValue: params.feeValue.toString(),
    validAfter: params.validAfter.toString(),
    validBefore: params.validBefore.toString(),
    intentSalt: params.intentSalt,
    signature,
  });
}

function bindingKeyFor(params: ForwarderSettleParams): string {
  return settleBindingKey({
    chainId: AMOY,
    from: params.from,
    nonce: buildForwarderNonce(params, AMOY, FORWARDER),
  });
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(check()).toBe(true);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('IP_HASH_SECRET', 'binding-test-secret-32-bytes-long!!');
  kv.now = 1_000;
  kv.values.clear();
  kv.counters.clear();
  kv.bindingFault = null;
  kv.bindingDelayMs = 0;
  io.hashes = [TX_1, TX_2];
  io.submits.length = 0;
  io.pollMode = 'success';
  io.pollAdvanceSec = 0;
  io.onPoll = null;
  chain.executedBy = null;
  chain.receipts.clear();
  consume.mockResolvedValue({ status: 'missing' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('自分で送った settle は matched になる', () => {
  it('送った後に関数が打ち切られても (応答なし)、確定後に token で聞くと matched', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    io.pollMode = 'hang';

    // 応答は返らない (打ち切り)。記録は送った直後 (poll の前) に書かれる。
    void settle(params, signature, TOKEN_X);
    await until(() => io.submits.length === 1 && kv.values.has(bindingKeyFor(params)));

    // 確定前: レシートがないので matched にしない。
    expect((await status(params, signature, TOKEN_X)).body).toEqual({
      ok: true,
      state: 'indeterminate',
      reservation: 'unmatched',
    });

    confirm(params, TX_1);
    expect(await status(params, signature, TOKEN_X)).toEqual({
      status: 200,
      body: { ok: true, state: 'settled', txHash: TX_1, reservation: 'matched' },
    });
  });

  it('受領の待ちが時間切れで 202 になった場合も、確定後に matched', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    io.pollMode = 'pending';

    const res = await settle(params, signature, TOKEN_X);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ errorReason: 'pending', transaction: TX_1 });

    confirm(params, TX_1);
    expect((await status(params, signature, TOKEN_X)).body).toEqual({
      ok: true,
      state: 'settled',
      txHash: TX_1,
      reservation: 'matched',
    });
  });

  it('記録は poll が始まる前に書き終わっている (SET が遅くても待つ)', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    kv.bindingDelayMs = 20;
    let recordedBeforePoll: boolean | null = null;
    io.onPoll = () => {
      recordedBeforePoll = kv.values.has(bindingKeyFor(params));
    };
    expect((await settle(params, signature, TOKEN_X)).status).toBe(200);
    expect(recordedBeforePoll).toBe(true);
  });

  it('期限は送った時から 30 分 (poll の後に書き直して延ばさない)', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    io.pollAdvanceSec = 15; // 送ってから確定を見るまで 15 秒
    const sentAt = kv.now;
    expect((await settle(params, signature, TOKEN_X)).status).toBe(200);
    confirm(params, TX_1);

    kv.now = sentAt + 1799;
    expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
      reservation: 'matched',
    });
    kv.now = sentAt + 1800;
    expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
      reservation: 'unmatched',
    });
  });

  it('poll が置き換えの取引を見ても記録は書き直さない (置き換えで確定したら unmatched)', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    io.pollMode = 'replaced';
    const res = await settle(params, signature, TOKEN_X);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ errorReason: 'pending', transaction: TX_2 });

    confirm(params, TX_2);
    expect((await status(params, signature, TOKEN_X)).body).toEqual({
      ok: true,
      state: 'settled',
      txHash: TX_2,
      reservation: 'unmatched',
    });
  });

  it('settle が validBefore の直前に終わっても、記録は 30 分残る (過ぎると unmatched)', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    const res = await settle(params, signature, TOKEN_X);
    expect(res.status).toBe(200);
    confirm(params, TX_1);

    kv.now += 60;
    expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
      reservation: 'matched',
    });
    kv.now += 1800 - 60;
    expect((await status(params, signature, TOKEN_X)).body).toEqual({
      ok: true,
      state: 'settled',
      txHash: TX_1,
      reservation: 'unmatched',
    });
  });
});

describe('依頼の 3 つの経路は unmatched', () => {
  it('経路 1: 同じ resource の token なしの settle (Y) が先に送る → X は Y の取引番号の 202・status は unmatched', async () => {
    const params = makeParams();
    const signature = await signParams(params);

    // Y: verify で token を受け取れなかった要求が、token なしで予約を consume して送る。
    consume.mockResolvedValueOnce({ status: 'consumed' });
    const y = await settle(params, signature);
    expect(y.status).toBe(200);

    // X: token つき。予約は Y が consume 済みなので replay。冪等の重複として Y の取引番号の 202。
    consume.mockResolvedValueOnce({ status: 'replay' });
    const x = await settle(params, signature, TOKEN_X);
    expect(x.status).toBe(202);
    expect(await x.json()).toMatchObject({ errorReason: 'pending', transaction: TX_1 });
    expect(io.submits).toEqual([TX_1]);

    confirm(params, TX_1);
    // token なしの status は settled (自分の決済かは分からない)。token つきは unmatched。
    expect((await status(params, signature)).body).toEqual({
      ok: true,
      state: 'settled',
      txHash: TX_1,
    });
    expect((await status(params, signature, TOKEN_X)).body).toEqual({
      ok: true,
      state: 'settled',
      txHash: TX_1,
      reservation: 'unmatched',
    });
  });

  it('経路 1 (確定後): Y の取引が確定した後の X は取引番号なしの 202・status は unmatched', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    await settle(params, signature);
    confirm(params, TX_1);

    consume.mockResolvedValueOnce({ status: 'replay' });
    const x = await settle(params, signature, TOKEN_X);
    expect(x.status).toBe(202);
    expect(await x.json()).toMatchObject({ errorReason: 'pending', transaction: null });

    expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
      state: 'settled',
      reservation: 'unmatched',
    });
  });

  it('経路 2: 決済 relay の recover が先に送る → X (予約を consume) は recover の取引番号の 202・unmatched', async () => {
    const params = makeParams();
    const signature = await signParams(params);

    const first = await relayPost(relayRequest(params, signature));
    expect(first.status).toBe(200);

    // recover の確定前に verify が新しい予約と token を作り、X の settle はそれを consume する。
    consume.mockResolvedValueOnce({ status: 'consumed' });
    const x = await settle(params, signature, TOKEN_X);
    expect(x.status).toBe(202);
    expect(await x.json()).toMatchObject({ errorReason: 'pending', transaction: TX_1 });
    expect(io.submits).toEqual([TX_1]);
    expect(kv.values.has(bindingKeyFor(params))).toBe(false);

    confirm(params, TX_1);
    expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
      state: 'settled',
      txHash: TX_1,
      reservation: 'unmatched',
    });
  });

  it('経路 2: verify を呼ばない facilitator の settle (予約なし) が先に送る → X は unmatched', async () => {
    const params = makeParams();
    const signature = await signParams(params);

    consume.mockResolvedValueOnce({ status: 'missing' });
    expect((await settle(params, signature)).status).toBe(200);

    consume.mockResolvedValueOnce({ status: 'consumed' });
    const x = await settle(params, signature, TOKEN_X);
    expect(x.status).toBe(202);

    confirm(params, TX_1);
    expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
      state: 'settled',
      reservation: 'unmatched',
    });
  });

  it.each(['unavailable', 'missing'] as const)(
    '経路 3: 予約の照合を飛ばした (%s) settle が先に送る → X は unmatched',
    async (skipped) => {
      const params = makeParams();
      const signature = await signParams(params);

      consume.mockResolvedValueOnce({ status: skipped });
      expect((await settle(params, signature, 'x402r1_other')).status).toBe(200);

      consume.mockResolvedValueOnce({ status: 'consumed' });
      expect((await settle(params, signature, TOKEN_X)).status).toBe(202);

      confirm(params, TX_1);
      expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
        state: 'settled',
        reservation: 'unmatched',
      });
      // 照合を飛ばした settle の token でも matched にはならない (記録を書かない)。
      expect((await status(params, signature, 'x402r1_other')).body).toMatchObject({
        reservation: 'unmatched',
      });
    },
  );

  it('経路 1 (順序違い): token なしの Y が予約を consume した後、X (replay) が先に冪等の鍵を取って送っても記録しない', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    // Y は consume だけ済ませてまだ送っていない。X は replay だが冪等の鍵を先に取り、自分で送る。
    consume.mockResolvedValueOnce({ status: 'replay' });
    io.pollMode = 'pending';
    const x = await settle(params, signature, TOKEN_X);
    expect(x.status).toBe(202);
    expect(io.submits).toEqual([TX_1]);
    // 記録するのは自分の token で予約を使った (consumed) settle だけ (回答を渡さない側に倒す)。
    expect(kv.values.has(bindingKeyFor(params))).toBe(false);

    confirm(params, TX_1);
    expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
      state: 'settled',
      txHash: TX_1,
      reservation: 'unmatched',
    });
  });

  it('経路 3: X 自身の予約の照合が飛んだ (unavailable) ときは、X が送っても記録しない (unmatched に倒す)', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'unavailable' });
    io.pollMode = 'pending';
    expect((await settle(params, signature, TOKEN_X)).status).toBe(202);
    expect(kv.values.has(bindingKeyFor(params))).toBe(false);

    confirm(params, TX_1);
    expect((await status(params, signature, TOKEN_X)).body).toMatchObject({
      state: 'settled',
      reservation: 'unmatched',
    });
  });
});

describe('記録の書き込みに失敗しても settle の応答は変わらない', () => {
  async function runSettle(
    pollMode: 'success' | 'pending',
    fault: 'fail' | 'throw' | null,
  ) {
    kv.values.clear();
    kv.counters.clear();
    io.submits.length = 0;
    chain.executedBy = null;
    chain.receipts.clear();
    io.pollMode = pollMode;
    kv.bindingFault = fault;
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    const res = await settle(params, signature, TOKEN_X);
    return { params, signature, status: res.status, body: await res.json() };
  }

  it.each([
    ['success', 'fail'],
    ['success', 'throw'],
    ['pending', 'fail'],
    ['pending', 'throw'],
  ] as const)('poll=%s・書き込み=%s', async (pollMode, fault) => {
    const recorded = await runSettle(pollMode, null);
    const failed = await runSettle(pollMode, fault);

    expect(failed.status).toBe(recorded.status);
    expect(failed.body).toEqual(recorded.body);
    expect(io.submits).toEqual([TX_1]);
    expect(kv.values.has(bindingKeyFor(failed.params))).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      fault === 'fail'
        ? 'x402.facilitator.settle_binding_unrecorded'
        : 'relay.forwarder.submitted_hash_hook_failed',
      expect.objectContaining({ chainId: AMOY }),
    );

    // 記録がないので、確定しても unmatched。
    confirm(failed.params, TX_1);
    expect((await status(failed.params, failed.signature, TOKEN_X)).body).toMatchObject({
      state: 'settled',
      txHash: TX_1,
      reservation: 'unmatched',
    });
  });
});

describe('token なしの status は今と同じ', () => {
  it('reservation を付けず、settled / unused の形も従来どおり', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    expect(await status(params, signature)).toEqual({
      status: 200,
      body: { ok: true, state: 'unused' },
    });

    consume.mockResolvedValueOnce({ status: 'consumed' });
    await settle(params, signature, TOKEN_X);
    confirm(params, TX_1);
    expect(await status(params, signature)).toEqual({
      status: 200,
      body: { ok: true, state: 'settled', txHash: TX_1 },
    });
  });

  it('token なしの settle は記録を書かない', async () => {
    const params = makeParams();
    const signature = await signParams(params);
    consume.mockResolvedValueOnce({ status: 'consumed' });
    expect((await settle(params, signature)).status).toBe(200);
    expect(kv.values.has(bindingKeyFor(params))).toBe(false);
  });
});
