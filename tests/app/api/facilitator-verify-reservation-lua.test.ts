// @vitest-environment node
// /api/facilitator/verify と /settle の予約の照合が食い違わないことを、通しで確かめる。
//   同じ authorization に別の resource の予約が前からある → verify は isValid:false reservation_invalid、
//   settle も 409 reservation_invalid (verify が通ったのに settle が必ず断る、という組が無い)。
//   同じ resource の送り直し・予約なし・予約の読み取りの失敗 → verify は従来どおり isValid:true。
// 本物の verify / settle の route・本物の予約 (lib/x402/facilitatorReservation) と本物の Lua・本物の署名の検証、
// first-party の有料 route (/api/paid/demo) は本物の verify を in-process で呼ぶ。差し替えるのは境界だけ:
// KV の土台 (wasmoon のエミュレータ)・RPC (viem の createPublicClient)・relayer の submit / poll。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { getAddress, type Hex } from 'viem';
import { closeRedisLuaEngine, createFakeRedisStore, fakeUpstashFetch, type FakeRedisStore } from '@/tests/_helpers/redisLua';
import { buildReceiveWithAuthorizationTypedData, type ForwarderSettleParams } from '@/lib/relay/forwarderIntent';

const AMOY = 80002;
const JPYC_AMOY = getAddress('0x00000000000000000000000000000000000Ca11a');
const FORWARDER = getAddress('0x752b7aad0089286eb7b553d84d05233d80c9fcb4');
const FEE_RECEIVER = getAddress('0x428483d2bd5E9f0e9f8E9f8e9F8E9F8E9f8e9F8e');
const SELLER = getAddress('0x1234567890123456789012345678901234567890');
const TX_HASH = `0x${'ab'.repeat(32)}` as Hex;
const customer = privateKeyToAccount(`0x${'a1'.repeat(32)}`);
const CUSTOMER = getAddress(customer.address);
const DEMO_RESOURCE = 'https://open-pay.jp/api/paid/demo';
const OTHER_RESOURCE = 'https://other.example/api/paid/llm';
const RESERVATION_KEY_PREFIX = 'x402fac:reservation:v1:';
const REDELIVERY_KEY_PREFIX = 'x402:redelivery:';

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    createPublicClient: () => ({
      getBytecode: async () => '0x60' as Hex,
      readContract: async (args: { functionName?: string }) => {
        if (args.functionName === 'token') return JPYC_AMOY;
        if (args.functionName === 'feeReceiver') return FEE_RECEIVER;
        if (args.functionName === 'authorizationState') return false;
        return 1_000_000n * 10n ** 18n; // balanceOf
      },
      getBalance: async () => 10n ** 18n,
      estimateGas: async () => 21000n,
      getTransactionCount: async () => 0,
      waitForTransactionReceipt: async () => ({ status: 'success', transactionHash: TX_HASH }),
      sendRawTransaction: async () => TX_HASH,
    }),
  };
});
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/relay/selfHostRelayer', () => ({
  submitSelfHost: vi.fn(async () => ({ taskId: TX_HASH })),
  pollSelfHost: vi.fn(async () => ({ state: 'success', txHash: TX_HASH })),
  RELAYER_RECEIPT_TIMEOUT_MS: 1000,
}));
vi.mock('@/lib/x402/settleLedger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/settleLedger')>()),
  recordSettleLedgerAfterResponse: vi.fn(),
}));

type Accept = {
  resource: string;
  extra: { openpay: { merchant: string; merchantValue: string; feeReceiver: string; feeValue: string } };
} & Record<string, unknown>;
type Routes = {
  verify: (req: Request) => Promise<Response>;
  settle: (req: Request) => Promise<Response>;
  demo: (req: Request) => Promise<Response>;
  submit: Mock;
};

let store: FakeRedisStore;
// 予約を読む EVAL (書き込みの無い Lua) だけを失敗させる (KV の読み取りの障害)。
let failReservationRead = false;
let saltSeq = 0;

async function load(): Promise<Routes> {
  vi.stubEnv('NEXT_PUBLIC_ENABLE_X402_FACILITATOR', '1');
  vi.stubEnv('RELAYER_PRIVATE_KEY', `0x${'11'.repeat(32)}`);
  vi.stubEnv('NEXT_PUBLIC_JPYC_FORWARDER_AMOY', FORWARDER);
  vi.stubEnv('NEXT_PUBLIC_FEE_RECEIVER_ADDRESS', FEE_RECEIVER);
  vi.stubEnv('NEXT_PUBLIC_ENABLE_USAGE_FEE', '');
  vi.stubEnv('NEXT_PUBLIC_JPYC_TESTNET_ADDRESS', JPYC_AMOY);
  vi.stubEnv('X402_FEE_BPS', '100');
  vi.stubEnv('X402_FEE_FLOOR_JPYC', '2');
  vi.stubEnv('X402_PAY_TO_ADDRESS', SELLER);
  vi.stubEnv('X402_RECEIPT_SIGNING_KEY', `0x${'c3'.repeat(32)}`);
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-only');
  vi.stubEnv('KV_REST_API_URL', '');
  vi.stubEnv('KV_REST_API_TOKEN', '');
  vi.resetModules();
  const verify = await import('@/app/api/facilitator/verify/route');
  const settle = await import('@/app/api/facilitator/settle/route');
  const demo = await import('@/app/api/paid/demo/route');
  const relayer = await import('@/lib/relay/selfHostRelayer');
  const submit = relayer.submitSelfHost as unknown as Mock;
  submit.mockClear();
  return {
    verify: verify.POST as Routes['verify'],
    settle: settle.POST as Routes['settle'],
    demo: demo.GET as Routes['demo'],
    submit,
  };
}

// first-party の 402 が出す支払い条件 (本物) に合わせて、買い手の authorization を 1 つ作る。
async function signedPayment(routes: Routes, validForSec = 600) {
  const challenge = await routes.demo(new Request('http://test.local/api/paid/demo'));
  expect(challenge.status).toBe(402);
  const accept = ((await challenge.json()) as { accepts: Accept[] }).accepts[0];
  expect(accept.resource).toBe(DEMO_RESOURCE);
  saltSeq += 1;
  const params: ForwarderSettleParams = {
    from: CUSTOMER,
    merchant: getAddress(accept.extra.openpay.merchant),
    merchantValue: BigInt(accept.extra.openpay.merchantValue),
    feeReceiver: getAddress(accept.extra.openpay.feeReceiver),
    feeValue: BigInt(accept.extra.openpay.feeValue),
    validAfter: 0n,
    validBefore: BigInt(Math.floor(Date.now() / 1000) + validForSec),
    intentSalt: `0x${saltSeq.toString(16).padStart(64, '0')}` as Hex,
  };
  const typed = buildReceiveWithAuthorizationTypedData(params, AMOY, JPYC_AMOY, FORWARDER);
  const signature = await customer.signTypedData({
    domain: typed.domain, types: typed.types, primaryType: typed.primaryType, message: typed.message,
  });
  const paymentPayload = {
    x402Version: 1,
    scheme: 'exact',
    network: 'eip155:80002',
    payload: {
      signature,
      authorization: {
        from: params.from,
        validAfter: params.validAfter.toString(),
        validBefore: params.validBefore.toString(),
        intentSalt: params.intentSalt,
      },
    },
  };
  // 売り手が facilitator に送る本文。resource だけを差し替えられる (undefined なら resource の欄を落とす)。
  const body = (resource: string | undefined, extra: Record<string, unknown> = {}) => {
    const { resource: _dropped, ...rest } = accept;
    return {
      x402Version: 1,
      paymentPayload,
      paymentRequirements: resource === undefined ? rest : { ...rest, resource },
      ...extra,
    };
  };
  const header = Buffer.from(JSON.stringify(paymentPayload), 'utf8').toString('base64');
  return { body, header };
}

const post = (path: string, body: unknown) =>
  new Request(`http://test.local${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
async function verifyOf(routes: Routes, body: unknown) {
  const res = await routes.verify(post('/api/facilitator/verify', body));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function settleOf(routes: Routes, body: unknown) {
  const res = await routes.settle(post('/api/facilitator/settle', body));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const reservationKeys = () => store.keys().filter((key) => key.startsWith(RESERVATION_KEY_PREFIX));
const reservationRecord = () => JSON.parse(store.strings.get(reservationKeys()[0])!) as Record<string, unknown>;
const redeliveryKeys = () => store.keys().filter((key) => key.startsWith(REDELIVERY_KEY_PREFIX));

beforeEach(() => {
  store = createFakeRedisStore(Date.now());
  failReservationRead = false;
  const upstash = fakeUpstashFetch(store);
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const sent = JSON.parse(String(init?.body)) as unknown[];
    const isEval = !String(url).endsWith('/pipeline') && String(sent[0]).toUpperCase() === 'EVAL';
    if (failReservationRead && isEval && !/redis\.call\('(SET|DEL)'/.test(String(sent[1]))) {
      throw new Error('KV offline');
    }
    return upstash(url, init);
  }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});
afterAll(closeRedisLuaEngine);

describe('facilitator: verify と settle の予約の照合 (本物の route・本物の Lua)', () => {
  it('別の resource の予約が前からある authorization: verify は reservation_invalid・settle も 409 reservation_invalid', async () => {
    const routes = await load();
    const payment = await signedPayment(routes);

    // 買い手が、自分の authorization を別の resource として先に verify に通す (予約ができる)。
    const first = await verifyOf(routes, payment.body(OTHER_RESOURCE));
    expect(first).toMatchObject({ status: 200, body: { isValid: true, payer: CUSTOMER } });
    const token = first.body.reservationToken as string;
    expect(token).toMatch(/^x402r1_[0-9a-f]{64}$/);
    expect(reservationRecord()).toMatchObject({ state: 'reserved', resource: OTHER_RESOURCE });
    const reserved = store.strings.get(reservationKeys()[0]);

    // 同じ authorization を売り手 (DEMO_RESOURCE) に出す。売り手の verify は通らない (upstream を走らせない)。
    const seller = await verifyOf(routes, payment.body(DEMO_RESOURCE));
    expect(seller).toEqual({
      status: 200,
      body: { isValid: false, invalidReason: 'reservation_invalid', payer: CUSTOMER },
    });
    // verify の読み取りは予約を書き換えない。
    expect(store.strings.get(reservationKeys()[0])).toBe(reserved);

    // settle は同じ理由で断る (verify と食い違わない)。broadcast はしない。
    const sellerSettle = await settleOf(routes, payment.body(DEMO_RESOURCE));
    expect(sellerSettle).toMatchObject({ status: 409, body: { success: false, errorReason: 'reservation_invalid' } });
    expect(routes.submit).not.toHaveBeenCalled();

    // 予約を作った側 (別の resource) の settle は、今までどおり通る。
    const original = await settleOf(routes, payment.body(OTHER_RESOURCE, { reservationToken: token }));
    expect(original).toMatchObject({ status: 200, body: { success: true, transaction: TX_HASH } });
    expect(routes.submit).toHaveBeenCalledOnce();
  });

  it('同じ resource の送り直し: 2 回目の verify は isValid:true (token なし)・token なしの settle が通る', async () => {
    const routes = await load();
    const payment = await signedPayment(routes);

    const first = await verifyOf(routes, payment.body(DEMO_RESOURCE));
    expect(first.body).toMatchObject({ isValid: true, reservationToken: expect.stringMatching(/^x402r1_/) });
    const again = await verifyOf(routes, payment.body(DEMO_RESOURCE));
    expect(again).toEqual({ status: 200, body: { isValid: true, payer: CUSTOMER } });

    const settled = await settleOf(routes, payment.body(DEMO_RESOURCE));
    expect(settled).toMatchObject({ status: 200, body: { success: true } });
    expect(reservationRecord()).toMatchObject({ state: 'consumed', resource: DEMO_RESOURCE });

    // settle の後 (consumed) の verify も、同じ resource なら従来どおり通る。別の resource は settle と同じく断る。
    expect((await verifyOf(routes, payment.body(DEMO_RESOURCE))).body).toEqual({ isValid: true, payer: CUSTOMER });
    expect((await verifyOf(routes, payment.body(OTHER_RESOURCE))).body)
      .toEqual({ isValid: false, invalidReason: 'reservation_invalid', payer: CUSTOMER });
    expect(await settleOf(routes, payment.body(OTHER_RESOURCE)))
      .toMatchObject({ status: 409, body: { errorReason: 'reservation_invalid' } });
  });

  // 予約を作る前に早く返る verify (期限の余裕が足りない・予約の指定が不正・resource が無い) でも、前からある別の
  // resource の予約は生きていて、settle は 409 で断る。
  it.each([
    ['期限の余裕が足りない (insufficient_validity_window)', DEMO_RESOURCE, { reservation: { maxUpstreamSeconds: 100_000 } }],
    ['予約の指定が不正 (invalid_reservation)', DEMO_RESOURCE, { reservation: 'not-an-object' }],
    ['resource が無い (invalid_reservation)', undefined, {}],
    ['resource が空文字 (invalid_reservation)', '', {}],
  ] as const)('早く返る verify・%s: 別の resource の予約があれば reservation_invalid (settle も 409)', async (_label, resource, extra) => {
    const routes = await load();
    const payment = await signedPayment(routes);
    expect((await verifyOf(routes, payment.body(OTHER_RESOURCE))).body).toMatchObject({ isValid: true });

    expect(await verifyOf(routes, payment.body(resource, extra))).toEqual({
      status: 200,
      body: { isValid: false, invalidReason: 'reservation_invalid', payer: CUSTOMER },
    });
    expect(await settleOf(routes, payment.body(resource, extra)))
      .toMatchObject({ status: 409, body: { errorReason: 'reservation_invalid' } });
    expect(routes.submit).not.toHaveBeenCalled();
  });

  it.each([
    ['期限の余裕が足りない (insufficient_validity_window)', DEMO_RESOURCE, { reservation: { maxUpstreamSeconds: 100_000 } }],
    ['予約の指定が不正 (invalid_reservation)', DEMO_RESOURCE, { reservation: 'not-an-object' }],
    ['resource が無い (invalid_reservation)', undefined, {}],
  ] as const)('早く返る verify・%s: 予約が無ければ従来どおり isValid:true (settle は予約なしで進む)', async (_label, resource, extra) => {
    const routes = await load();
    const payment = await signedPayment(routes);

    expect(await verifyOf(routes, payment.body(resource, extra)))
      .toEqual({ status: 200, body: { isValid: true, payer: CUSTOMER } });
    expect(reservationKeys()).toEqual([]);
    expect(await settleOf(routes, payment.body(resource, extra)))
      .toMatchObject({ status: 200, body: { success: true } });
  });

  it('壊れた予約 (version 違い) は settle も照合を通すので、verify は従来どおり isValid:true', async () => {
    const routes = await load();
    const payment = await signedPayment(routes);
    await verifyOf(routes, payment.body(OTHER_RESOURCE));
    const key = reservationKeys()[0];
    store.strings.set(key, JSON.stringify({ ...reservationRecord(), version: 2 }));
    store.setTtl(key, 600);

    expect(await verifyOf(routes, payment.body(DEMO_RESOURCE)))
      .toEqual({ status: 200, body: { isValid: true, payer: CUSTOMER } });
    expect(await settleOf(routes, payment.body(DEMO_RESOURCE)))
      .toMatchObject({ status: 200, body: { success: true } });
  });

  // 受け入れる限界: 予約の読み取りが失敗したときは従来どおり isValid:true (KV の障害を verify の失敗にしない)。
  it('予約の読み取りが失敗したら従来どおり isValid:true (KV が戻れば settle は断る)', async () => {
    const routes = await load();
    const payment = await signedPayment(routes);
    await verifyOf(routes, payment.body(OTHER_RESOURCE));

    failReservationRead = true;
    expect(await verifyOf(routes, payment.body(DEMO_RESOURCE)))
      .toEqual({ status: 200, body: { isValid: true, payer: CUSTOMER } });
    failReservationRead = false;
    expect(await settleOf(routes, payment.body(DEMO_RESOURCE)))
      .toMatchObject({ status: 409, body: { errorReason: 'reservation_invalid' } });
  });
});

describe('first-party の有料 route: facilitator にだけ別の resource の予約がある支払い', () => {
  it('claim の前の 402 + PAYMENT-REQUIRED (reservation_invalid) で断り、settle へ進まない', async () => {
    const routes = await load();
    const payment = await signedPayment(routes);
    expect((await verifyOf(routes, payment.body(OTHER_RESOURCE))).body).toMatchObject({ isValid: true });

    const res = await routes.demo(new Request('http://test.local/api/paid/demo', { headers: { 'X-PAYMENT': payment.header } }));

    expect(res.status).toBe(402);
    const body = (await res.json()) as { error: string; accepts: Accept[] };
    expect(body.error).toBe('reservation_invalid');
    expect(body.accepts[0].resource).toBe(DEMO_RESOURCE);
    const required = JSON.parse(Buffer.from(res.headers.get('PAYMENT-REQUIRED')!, 'base64').toString()) as { error: string };
    expect(required.error).toBe('reservation_invalid');
    // first-party の側でこの支払いを押さえない (再配信の claim なし)・broadcast なし・予約は別の resource のまま。
    expect(redeliveryKeys()).toEqual([]);
    expect(routes.submit).not.toHaveBeenCalled();
    expect(reservationRecord()).toMatchObject({ state: 'reserved', resource: OTHER_RESOURCE });
  });

  it('予約の無い正常な購入は変わらない (verify → claim → settle → 200)', async () => {
    const routes = await load();
    const payment = await signedPayment(routes);

    const res = await routes.demo(new Request('http://test.local/api/paid/demo', { headers: { 'X-PAYMENT': payment.header } }));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ message: expect.stringContaining('Payment verified'), payer: CUSTOMER });
    expect(routes.submit).toHaveBeenCalledOnce();
    expect(reservationRecord()).toMatchObject({ state: 'consumed', resource: DEMO_RESOURCE });
    expect(redeliveryKeys()).toHaveLength(1);
  });
});
