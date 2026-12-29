// @vitest-environment node
// Arc (Circle Gateway) の支払いを通す前の残高の確認 (lib/x402/arcFunds.ts)。
// relay (dualRailRelay.ts) と first-party (vanillaGate.ts) の handler を、残高と使用済み nonce を持つ偽の Gateway と、
// 本物の Lua で動く fake Upstash に繋いで確かめる。

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { formatUnits, getAddress } from 'viem';
import { closeRedisLuaEngine, createFakeRedisStore, fakeUpstashFetch, type FakeRedisStore } from '@/tests/_helpers/redisLua';

vi.mock('@/lib/env', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/env')>();
  const on = { enableX402DualRail: true, enableX402Facilitator: true, enableX402DualRailArc: true };
  return { ...mod, env: { ...mod.env, ...on } };
});

// after() に登録された処理。null の間は、リクエストスコープの外と同じに throw する。
const afterQueue = vi.hoisted(() => ({ current: null as null | Array<() => unknown> }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => unknown) => {
    if (!afterQueue.current) throw new Error('outside a request scope');
    afterQueue.current.push(task);
  },
}));

const GATEWAY = 'https://gateway.example';
vi.mock('@/lib/x402/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/config')>()),
  x402Config: {
    network: 'base',
    payTo: '0x00000000000000000000000000000000000000FE',
    testMode: false,
    vanillaFacilitator: { url: 'https://cdp.example', cdpAuth: { keyId: 'k', keySecret: 's' } },
    arcGateway: {
      enabled: true,
      chainId: 5042,
      caip2: 'eip155:5042',
      usdc: '0x3600000000000000000000000000000000000000',
      gatewayWallet: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE',
      url: 'https://gateway.example',
      payTo: '0x00000000000000000000000000000000000000FE',
    },
  },
}));
vi.mock('@/lib/x402/cdpJwt', () => ({ generateCdpJwt: () => 'test-jwt' }));
vi.mock('@/lib/x402/settleLedger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/settleLedger')>()),
  recordSettleLedgerAfterResponse: vi.fn(),
}));
const funnel = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/lib/x402/funnel', () => ({ recordFunnelAfterResponse: funnel.record }));
vi.mock('@/lib/relay/relayGuards', () => ({ checkIpRateLimit: vi.fn(async () => true) }));

const SELLER = getAddress('0x1111111111111111111111111111111111111111');
const SELLER_USDC = getAddress('0x2222222222222222222222222222222222222222');
vi.mock('@/lib/x402/registry', () => ({
  getResource: vi.fn(async (id: string) => ({
    id,
    merchant: '0x1111111111111111111111111111111111111111',
    url: `https://seller.example/${id}`,
    description: 'Seller paid API',
    priceJpyc: '10',
    category: 'api',
    payTo: '0x1111111111111111111111111111111111111111',
    network: 'eip155:137',
    active: true,
    createdAt: 1,
    usdc: { payTo: '0x2222222222222222222222222222222222222222', priceUsd: '0.005', arc: true },
  })),
}));
vi.mock('@/lib/x402/bazaarMeta', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/bazaarMeta')>()),
  readBazaarMeta: vi.fn(async () => ({ ok: true, meta: null })),
}));

import { logger } from '@/lib/logger';
import { __resetWarnThrottleForTest } from '@/lib/warnThrottle';
import { ARC_FUNDS_TTL_SEC, arcFundsClaim, holdArcFunds, releaseSettledArcFunds } from '@/lib/x402/arcFunds';
import { handleDualRailRelay } from '@/lib/x402/dualRailRelay';
import { arcMarkIdentity, markArcSettled } from '@/lib/x402/relayArcMarks';
import { buildRelayAccepts, handleVanillaPaidGet } from '@/lib/x402/vanillaGate';
import { toV2Accept } from '@/lib/x402/v2';

const BUYER = getAddress('0x3333333333333333333333333333333333333333');
const OTHER_BUYER = getAddress('0x4444444444444444444444444444444444444444');
const FIRST_PARTY = { resourceUrl: 'https://open-pay.jp/api/paid/hello', description: 'hello', price: '$0.005' };
const PRICE = 5000n;

const sellerAccept = toV2Accept(
  buildRelayAccepts({ resourceUrl: 'x', description: 'x', price: '0.005', payTo: SELLER_USDC, arc: true }).arc!,
);
const firstPartyAccept = { ...sellerAccept, payTo: '0x00000000000000000000000000000000000000FE' };

// ---- 偽の Gateway: settle は nonce と残高を見て引く ----
const gateway = {
  balances: new Map<string, bigint>(),
  used: new Set<string>(),
  calls: [] as string[],
  /** null 以外なら、その応答をそのまま返す。 */
  balanceReply: null as null | ((init?: RequestInit) => Response | Promise<Response>),
  settleReply: null as null | (() => Response | Promise<Response>),
  verifyValid: true,
  /** 残高の値が決まったあと・応答が届く前に走る。 */
  onBalanceRead: null as null | (() => Promise<void>),
};
const setBalance = (atomic: bigint, buyer: string = BUYER) => gateway.balances.set(buyer.toLowerCase(), atomic);
const count = (path: string) => gateway.calls.filter((called) => called === path).length;

async function gatewayFetch(path: string, init?: RequestInit): Promise<Response> {
  gateway.calls.push(path);
  const body = JSON.parse(String(init?.body)) as Record<string, any>;
  if (path === '/v1/balances') {
    if (gateway.balanceReply) return gateway.balanceReply(init);
    const [{ domain, depositor }] = body.sources;
    const balance = formatUnits(gateway.balances.get(String(depositor).toLowerCase()) ?? 0n, 6);
    await gateway.onBalanceRead?.();
    return Response.json({ token: 'USDC', balances: [{ domain, depositor: getAddress(depositor), balance, pendingBatch: '0' }] });
  }
  const { from, nonce, value } = body.paymentPayload.payload.authorization;
  if (path === '/v1/x402/verify') {
    if (value !== body.paymentRequirements.amount) return Response.json({ isValid: false, invalidReason: 'amount_mismatch' });
    return Response.json(gateway.verifyValid ? { isValid: true, payer: from } : { isValid: false, invalidReason: 'invalid_signature' });
  }
  if (gateway.settleReply) return gateway.settleReply();
  const balance = gateway.balances.get(String(from).toLowerCase()) ?? 0n;
  const refuse = (errorReason: string) => Response.json({ success: false, errorReason, transaction: '' });
  if (gateway.used.has(`${from}:${nonce}`)) return refuse('nonce_already_used');
  if (balance < BigInt(value)) return refuse('insufficient_balance');
  gateway.used.add(`${from}:${nonce}`);
  gateway.balances.set(String(from).toLowerCase(), balance - BigInt(value));
  return Response.json({ success: true, transaction: 'gw-uuid', payer: from });
}

let store: FakeRedisStore;
let kvDown = false;
/** 印の読み書き (GET / SET) だけを失敗させる。'GET' = 読み取りだけ。 */
let marksDown: boolean | 'GET' = false;
/** RESERVE の応答だけを差し替える (書き込みは済んでいる)。 */
let reserveReply: null | (() => Response) = null;
/** 次の枠の解放 1 回を失敗に見せ、実行は渡した関数に任せる。 */
let lateRelease: null | ((run: () => Promise<Response>) => void) = null;
/** KV に届いた EVAL の鍵 (順番どおり)。解放の順番の確認に使う。 */
let evalKeys: string[] = [];

function kvFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (kvDown) return Promise.resolve(new Response('down', { status: 503 }));
  const command = JSON.parse(String(init?.body)) as unknown[];
  if (marksDown === 'GET' ? command[0] === 'GET' : marksDown && command[0] !== 'EVAL') return Promise.resolve(new Response('down', { status: 503 }));
  if (reserveReply && command[0] === 'EVAL' && String(command[1]).includes("'HSET'")) {
    const reply = reserveReply;
    return fakeUpstashFetch(store)(url, init).then(() => reply());
  }
  if (command[0] === 'EVAL' && String(command[3]).startsWith('x402:arc:funds:') && !String(command[1]).includes("'HSET'")) {
    const run = () => fakeUpstashFetch(store)(url, init);
    if (lateRelease) {
      lateRelease(run);
      lateRelease = null;
      return Promise.resolve(new Response('down', { status: 504 }));
    }
  }
  if (command[0] === 'EVAL') evalKeys.push(String(command[3]).split(':v1:')[0].split(':claim:')[0]);
  return fakeUpstashFetch(store)(url, init);
}

const nonceOf = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const SIGNATURE = `0x${'cd'.repeat(32)}${'22'.repeat(32)}1b`;
const OTHER_SIGNATURE = `0x${'ee'.repeat(32)}${'22'.repeat(32)}1b`;

function paymentHeader(accepted: { payTo: string }, n: number, from: string = BUYER, signature: string = SIGNATURE): string {
  const authorization = { from, to: accepted.payTo, value: String(PRICE), nonce: nonceOf(n) };
  return Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { authorization, signature } })).toString('base64');
}

function relay(action: 'verify' | 'settle', n: number, opts: { from?: string; resourceId?: string; accepted?: unknown; signature?: string } = {}) {
  return handleDualRailRelay(
    new Request(`https://open-pay.jp/api/x402/relay/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceId: opts.resourceId ?? 'res-1',
        paymentSignatureHeader: paymentHeader((opts.accepted as { payTo: string }) ?? sellerAccept, n, opts.from, opts.signature),
      }),
    }),
    action,
  );
}
const verdict = async (res: Response | Promise<Response>) => (await (await res).json()) as Record<string, unknown>;

const content = vi.fn<(ctx: { payer?: string }) => Promise<NextResponse> | NextResponse>();
function buy(n: number, opts: { from?: string; header?: string; signature?: string } = {}) {
  return handleVanillaPaidGet(
    new Request(FIRST_PARTY.resourceUrl, {
      headers: { 'PAYMENT-SIGNATURE': opts.header ?? paymentHeader(firstPartyAccept, n, opts.from, opts.signature) },
    }),
    FIRST_PARTY,
    content,
  );
}

const fundsKeys = () => [...store.hashes.keys()].filter((key) => key.startsWith('x402:arc:funds:v1:'));
/** 生きている枠の数 (支払い者をまたいだ合計)。 */
const holds = () => fundsKeys().reduce((sum, key) => sum + store.hashes.get(key)!.size, 0);
const marks = () => [...store.strings.keys()].filter((key) => /^x402:(relay:arc|vanilla:claim):/.test(key));

function advance(ms: number): void {
  store.advance(ms);
  vi.setSystemTime(Date.now() + ms);
}

const INSUFFICIENT = { isValid: false, invalidReason: 'insufficient_balance' };
const IN_USE = { isValid: false, invalidReason: 'authorization_in_use' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_798_500_000_000 });
  store = createFakeRedisStore(Date.now());
  kvDown = false;
  marksDown = false;
  reserveReply = null;
  afterQueue.current = null;
  lateRelease = null;
  evalKeys = [];
  Object.assign(gateway, { calls: [], balanceReply: null, settleReply: null, verifyValid: true, onBalanceRead: null });
  gateway.balances.clear();
  gateway.used.clear();
  content.mockReset().mockImplementation(() => NextResponse.json({ ok: true }));
  funnel.record.mockReset();
  __resetWarnThrottleForTest();
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-only');
  vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.startsWith('https://redis.example')) return kvFetch(url, init);
    if (target.startsWith(GATEWAY)) return gatewayFetch(target.slice(GATEWAY.length), init);
    gateway.calls.push(target);
    return Promise.resolve(Response.json({ isValid: true, success: true, transaction: '0xtx' }));
  });
});

afterAll(closeRedisLuaEngine);

describe('残高と金額の比較', () => {
  it.each([
    ['0', 0n, false],
    ['1 atomic の不足', PRICE - 1n, false],
    ['ちょうど', PRICE, true],
    ['十分', PRICE * 3n, true],
  ])('残高が %s', async (_, balance, passes) => {
    setBalance(balance);
    expect(await verdict(relay('verify', 1))).toEqual(passes ? { isValid: true, payer: BUYER } : INSUFFICIENT);
    expect((await buy(2, { from: BUYER })).status).toBe(balance >= PRICE * 2n ? 200 : 402);
    expect(content).toHaveBeenCalledTimes(balance >= PRICE * 2n ? 1 : 0);
    expect(count('/v1/x402/settle')).toBe(balance >= PRICE * 2n ? 1 : 0);
  });

  it('first-party は残高が足りなければ content を 1 度も呼ばず、理由を 402 で返す', async () => {
    const res = await buy(1);
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('insufficient_balance');
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeTruthy();
    expect(content).not.toHaveBeenCalled();
    expect(count('/v1/x402/settle')).toBe(0);
    expect(funnel.record.mock.calls).toEqual([['verify_failed', 'arc-gateway', FIRST_PARTY.resourceUrl]]);
    expect([holds(), marks().length]).toEqual([0, 0]);
  });

  it('断ったあとで残高が増えれば、同じ署名で通る', async () => {
    expect(await verdict(relay('verify', 1))).toEqual(INSUFFICIENT);
    expect((await buy(2)).status).toBe(402);
    expect([holds(), marks().length]).toEqual([0, 0]);
    setBalance(PRICE * 2n);
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    expect((await buy(2)).status).toBe(200);
  });

  it('別の支払い者の枠とは混ざらない', async () => {
    setBalance(PRICE);
    setBalance(PRICE, OTHER_BUYER);
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    expect(await verdict(relay('verify', 1, { from: OTHER_BUYER }))).toMatchObject({ isValid: true });
    expect(fundsKeys()).toHaveLength(2);
  });

  it('アドレスの大文字と小文字が違っても、同じ支払い者の枠になる', async () => {
    const mixed = '0xaBcDeFaBcDeFaBcDeFaBcDeFaBcDeFaBcDeFaBcD';
    setBalance(PRICE, mixed);
    expect(await verdict(relay('verify', 1, { from: mixed }))).toMatchObject({ isValid: true });
    expect(await verdict(relay('verify', 2, { from: mixed.toLowerCase() }))).toEqual(INSUFFICIENT);
  });
});

describe('同時の支払い', () => {
  it.each([
    [1n, 1],
    [3n, 3],
  ])('同時の支払いは、残高で払える件数だけ通る (残高 %s 件分 → %s 件)', async (units, expected) => {
    setBalance(PRICE * units);
    const verdicts = await Promise.all(
      Array.from({ length: 20 }, (_, i) => verdict(relay('verify', i + 1, { resourceId: `res-${i % 4}` }))),
    );
    expect(verdicts.filter((v) => v.isValid === true)).toHaveLength(expected);
    expect(verdicts.filter((v) => v.isValid !== true)).toEqual(Array(20 - expected).fill(INSUFFICIENT));
    expect([holds(), marks().length]).toEqual([expected, expected]);
  });

  it('relay と first-party をまたいでも、残高 1 件分で通るのは 1 件だけ', async () => {
    setBalance(PRICE);
    // content は全部の判定が出るまで終わらせない (先に決済されると、後の件は減った残高で断られる)。
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    content.mockImplementation(async () => { await gate; return NextResponse.json({ ok: true }); });
    const relayed = Array.from({ length: 5 }, (_, i) => verdict(relay('verify', i + 1)));
    const bought = Array.from({ length: 5 }, (_, i) => buy(i + 101));
    const valid = (await Promise.all(relayed)).filter((v) => v.isValid === true).length;
    await vi.waitFor(() => expect(count('/v1/balances')).toBe(10));
    finish();
    await Promise.all(bought);
    expect(valid + content.mock.calls.length).toBe(1);
  });

  it.each([['同じ署名', SIGNATURE], ['別の署名', OTHER_SIGNATURE]])('同じ nonce の支払いは、経路をまたいでも 1 件だけ通る (%s)', async (_, signature) => {
    setBalance(PRICE * 5n);
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    const res = await buy(1, { signature });
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('authorization_already_submitted');
    expect(content).not.toHaveBeenCalled();
    // 断った側は、先に通った支払いの枠を消さない。
    expect(holds()).toBe(1);
    expect(marks()).toHaveLength(1);
  });

  it('first-party が先なら、relay の verify が authorization_in_use になる', async () => {
    setBalance(PRICE * 5n);
    let judged: Record<string, unknown> | undefined;
    content.mockImplementation(async () => {
      judged = await verdict(relay('verify', 1));
      return NextResponse.json({ ok: true });
    });
    expect((await buy(1)).status).toBe(200);
    expect(judged).toEqual(IN_USE);
  });

  it('枠を取ってから残高を読む: 読んだ直後に別の支払いが決済されて枠が消えても、減る前の残高で通さない', async () => {
    setBalance(PRICE);
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    // 2 件目が減る前の残高を読んだ直後に 1 件目が決済され、枠も消える。
    let settled = false;
    gateway.onBalanceRead = async () => {
      if (settled) return;
      settled = true;
      expect(await verdict(relay('settle', 1))).toMatchObject({ success: true });
    };
    expect(await verdict(relay('verify', 2))).toEqual(INSUFFICIENT);
    expect(holds()).toBe(0);
  });
});

describe('残高の確認と印の順番', () => {
  it('確認が終わるまでは、同じ支払いの settle に進めない', async () => {
    setBalance(PRICE);
    let early: Record<string, unknown> | undefined;
    gateway.onBalanceRead = async () => { early = await verdict(relay('settle', 1)); };
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    expect(early).toMatchObject({ success: false, errorReason: 'authorization_not_verified' });
    expect(count('/v1/x402/settle')).toBe(0);
    gateway.onBalanceRead = null;
    expect(await verdict(relay('settle', 1))).toMatchObject({ success: true });
  });

  it('確認の間に決済済みになった支払いは、枠を戻して断る', async () => {
    setBalance(PRICE);
    const id = arcMarkIdentity(
      'eip155:5042',
      { signature: SIGNATURE, authorization: { from: BUYER, nonce: nonceOf(1) } },
      { resourceId: 'res-1', accept: sellerAccept },
    )!;
    gateway.onBalanceRead = () => markArcSettled(id);
    expect(await verdict(relay('verify', 1))).toEqual({ isValid: false, invalidReason: 'authorization_already_used' });
    expect([holds(), marks().length]).toEqual([0, 1]);
  });
});

describe('枠を戻す時', () => {
  it('relay の settle が成功したら枠を消し、次の支払いは減った残高だけで判定する', async () => {
    setBalance(PRICE * 2n);
    await relay('verify', 1);
    expect(holds()).toBe(1);
    expect(await verdict(relay('settle', 1))).toMatchObject({ success: true });
    expect(holds()).toBe(0);
    expect(await verdict(relay('verify', 2))).toMatchObject({ isValid: true });
    expect(await verdict(relay('verify', 3))).toEqual(INSUFFICIENT);
  });

  it.each([
    ['insufficient_balance', 0],
    ['nonce_already_used', 1],
  ])('relay の settle が %s で断られたら枠を消す', async (errorReason, marksLeft) => {
    setBalance(PRICE);
    await relay('verify', 1);
    gateway.settleReply = () => Response.json({ success: false, errorReason });
    expect(await verdict(relay('settle', 1))).toMatchObject({ success: false });
    expect([holds(), marks().length]).toEqual([0, marksLeft]);
  });

  it.each([
    ['5xx', () => new Response('down', { status: 503 })],
    ['判定の形でない 2xx', () => Response.json({})],
  ])('relay の settle の結果が分からない (%s) ときは、枠を期限まで残す', async (_, reply) => {
    setBalance(PRICE);
    await relay('verify', 1);
    gateway.settleReply = reply;
    expect((await relay('settle', 1)).status).toBe(503);
    expect(holds()).toBe(1);
    gateway.settleReply = null;
    expect(await verdict(relay('verify', 2))).toEqual(INSUFFICIENT);
    advance(ARC_FUNDS_TTL_SEC * 1000);
    expect(await verdict(relay('verify', 3))).toMatchObject({ isValid: true });
  });

  it('枠は、290 秒かかった上流の決済が終わるまで切れない', async () => {
    setBalance(PRICE);
    await relay('verify', 1);
    advance(290_000);
    gateway.settleReply = async () => {
      // 決済の応答を待つ上限 (20 秒) の直前。残高はまだ減っていない。
      advance(19_900);
      expect(await verdict(relay('verify', 2))).toEqual(INSUFFICIENT);
      return Response.json({ success: true, transaction: 'gw-uuid' });
    };
    expect(await verdict(relay('settle', 1))).toMatchObject({ success: true });
    expect(holds()).toBe(0);
    expect.assertions(3);
  });

  it('settle が来なければ 330 秒で切れ、その後は別の nonce で払える', async () => {
    setBalance(PRICE);
    await relay('verify', 1);
    advance(329_000);
    expect(await verdict(relay('verify', 2))).toEqual(INSUFFICIENT);
    advance(1000);
    expect(await verdict(relay('verify', 3))).toMatchObject({ isValid: true });
    expect(store.getTtl(fundsKeys()[0])).toBe(330);
  });

  it('後から足した枠が期限を延ばしても、先の枠は自分の期限で切れる', async () => {
    setBalance(PRICE * 2n);
    await relay('verify', 1);
    advance(200_000);
    await relay('verify', 2);
    advance(130_000);
    // 1 件目は 330 秒で切れ、2 件目はまだ 200 秒残る。
    expect(await verdict(relay('verify', 3))).toMatchObject({ isValid: true });
    expect(holds()).toBe(2);
    expect(await verdict(relay('verify', 4))).toEqual(INSUFFICIENT);
  });

  it('first-party の決済が成立したら枠を消す', async () => {
    setBalance(PRICE * 2n);
    expect((await buy(1)).status).toBe(200);
    await vi.waitFor(() => expect(holds()).toBe(0));
    expect((await buy(2)).status).toBe(200);
  });

  it.each<[string, () => NextResponse, number | 'throws']>([
    ['400 を返した', () => NextResponse.json({ error: 'bad_request' }, { status: 400 }), 400],
    ['500 を返した', () => NextResponse.json({ error: 'internal' }, { status: 500 }), 500],
    ['例外を投げた', () => { throw new Error('upstream exploded'); }, 'throws'],
  ])('first-party の content が%sら、枠も束縛も戻して同じ署名で買い直せる', async (_, fail, outcome) => {
    setBalance(PRICE);
    content.mockImplementationOnce(fail);
    expect(await buy(1).then((res) => res.status, () => 'throws')).toBe(outcome);
    expect([holds(), marks().length]).toEqual([0, 0]);
    expect((await buy(1)).status).toBe(200);
  });

  it.each([
    ['insufficient_balance', 0],
    ['nonce_already_used', 1],
  ])('first-party の settle が %s で断られたら枠を消す', async (errorReason, marksLeft) => {
    setBalance(PRICE);
    gateway.settleReply = () => Response.json({ success: false, errorReason });
    expect((await buy(1)).status).toBe(402);
    expect([holds(), marks().length]).toEqual([0, marksLeft]);
  });

  it.each<[string, () => Response, number]>([
    ['5xx', () => new Response('down', { status: 503 }), 503],
    ['空の 2xx', () => Response.json({}), 402],
    ['真偽値でない success', () => Response.json({ success: 'true' }), 402],
    ['success の無い nonce_already_used', () => Response.json({ errorReason: 'nonce_already_used' }), 402],
  ])('first-party の settle の結果が分からない (%s) ときは、枠を期限まで残す', async (_, reply, status) => {
    setBalance(PRICE);
    gateway.settleReply = reply;
    expect((await buy(1)).status).toBe(status);
    expect(holds()).toBe(1);
    gateway.settleReply = null;
    // 残した枠は、別の nonce でも同じ署名の再試行でも使えない。
    expect((await buy(2)).status).toBe(402);
    expect((await buy(1)).status).toBe(402);
    expect(content).toHaveBeenCalledTimes(1);
    expect(holds()).toBe(1);
  });

  // 印を先に戻すと、同じ署名の再試行が、まだ残っている自分の枠に当たって断られる。
  it('必ず枠を先に戻し、印をあとに戻す', async () => {
    const released = (keys: string[]) => keys.slice(-2);
    await buy(2);
    expect(released(evalKeys)).toEqual(['x402:arc:funds', 'x402:vanilla']);
    setBalance(PRICE);
    await relay('verify', 3);
    gateway.settleReply = () => Response.json({ success: false, errorReason: 'insufficient_balance' });
    await relay('settle', 3);
    expect(released(evalKeys)).toEqual(['x402:arc:funds', 'x402:relay:arc']);
    await buy(4);
    expect(released(evalKeys)).toEqual(['x402:arc:funds', 'x402:vanilla']);
  });

  it('verify と内容の違う settle は、枠を消せない', async () => {
    setBalance(PRICE);
    await relay('verify', 1);
    expect(await verdict(relay('settle', 1, { signature: OTHER_SIGNATURE }))).toMatchObject({ success: false });
    expect(holds()).toBe(1);
  });

  it('決済が成立した応答は枠の解放を待たず、after() に登録する', async () => {
    setBalance(PRICE);
    afterQueue.current = [];
    expect((await buy(1)).status).toBe(200);
    expect(holds()).toBe(1);
    for (const task of afterQueue.current) await task();
    expect(holds()).toBe(0);
  });

  it.each([['すぐ後', 0], ['期限のあと', 330_000]])('失敗に見えた解放が遅れて (%s) 実行されても、取り直した枠は消えない', async (_, wait) => {
    let run!: () => Promise<Response>;
    lateRelease = (late) => { run = late; };
    expect(await verdict(relay('verify', 1))).toEqual(INSUFFICIENT);
    setBalance(PRICE);
    // 残っている間は、同じ署名でも取り直せない。
    expect(await verdict(relay('verify', 1))).toEqual(IN_USE);
    if (wait) {
      advance(wait);
      expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
      await run();
    } else {
      await run();
      expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    }
    expect(holds()).toBe(1);
    expect(await verdict(relay('verify', 2))).toEqual(INSUFFICIENT);
  });

  it('settle からの解放は、枠を取った支払いだけができる', async () => {
    setBalance(PRICE * 2n);
    const terms = { network: 'eip155:5042', payer: BUYER, nonce: nonceOf(1), amount: '5000' };
    const mine = arcFundsClaim({ ...terms, owner: ['a', 'bc'] });
    expect((await holdArcFunds(mine)).status).toBe('ok');
    const other = arcFundsClaim({ ...terms, owner: ['ab', 'c'] });
    await releaseSettledArcFunds(other);
    expect(holds()).toBe(1);
    expect(await holdArcFunds(other)).toEqual({ status: 'in_use' });
    expect(await holdArcFunds(mine)).toEqual({ status: 'in_use' });
    await releaseSettledArcFunds(mine);
    expect(holds()).toBe(0);
  });
});

describe('確かめられないとき', () => {
  it('Gateway の verify が断った支払いでは、枠も印も置かず、残高も読まない', async () => {
    gateway.verifyValid = false;
    setBalance(PRICE);
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: false, invalidReason: 'invalid_signature' });
    expect((await buy(2)).status).toBe(402);
    expect([holds(), marks().length, count('/v1/balances')]).toEqual([0, 0, 0]);
  });

  const row = (over: Record<string, unknown> = {}) => ({ domain: 26, depositor: BUYER, balance: '1', ...over });
  it.each<[string, () => Response | Promise<Response>]>([
    ['5xx', () => new Response('down', { status: 503 })],
    ['429', () => new Response('slow down', { status: 429 })],
    ['時間切れ', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
    ['JSON でない本文', () => new Response('<html>')],
    ['行なし', () => Response.json({ token: 'USDC', balances: [] })],
    ['別のアドレスの行', () => Response.json({ balances: [row({ depositor: SELLER })] })],
    ['別の domain の行', () => Response.json({ balances: [row({ domain: 6 })] })],
    ['数値の残高', () => Response.json({ balances: [row({ balance: 1 })] })],
    ['7 桁の小数', () => Response.json({ balances: [row({ balance: '1.0000001' })] })],
  ])('残高の応答が %s なら 503 で何も動かさず、直れば同じ署名で通る', async (_, reply) => {
    setBalance(PRICE * 2n);
    gateway.balanceReply = reply;
    const res = await relay('verify', 1);
    expect([res.status, await res.json()]).toEqual([503, { error: 'facilitator_unavailable' }]);
    const paid = await buy(2);
    expect([paid.status, (await paid.json()).error]).toEqual([503, 'payment_facility_unavailable']);
    expect(content).not.toHaveBeenCalled();
    expect(funnel.record.mock.calls.at(-1)).toEqual(['facilitator_unavailable', 'arc-gateway', FIRST_PARTY.resourceUrl]);
    expect([holds(), marks().length]).toEqual([0, 0]);

    gateway.balanceReply = null;
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    expect((await buy(2)).status).toBe(200);
  });

  it('KV の障害中も、残高は確かめる', async () => {
    kvDown = true;
    setBalance(PRICE - 1n);
    expect(await verdict(relay('verify', 1))).toEqual(INSUFFICIENT);
    expect((await buy(2)).status).toBe(402);
    expect(content).not.toHaveBeenCalled();
    setBalance(PRICE * 2n);
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    expect((await buy(2)).status).toBe(200);
  });

  it('印の KV が使えない間も、枠は働く', async () => {
    setBalance(PRICE);
    marksDown = true;
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
    expect(await verdict(relay('verify', 1))).toEqual(IN_USE);
    expect(await verdict(relay('verify', 2))).toEqual(INSUFFICIENT);
    expect((await buy(3)).status).toBe(402);
    expect(content).not.toHaveBeenCalled();
    expect(holds()).toBe(1);
  });

  it('枠の書き込みの応答を失った要求が断られても、先に通った同じ署名の枠は残る', async () => {
    setBalance(PRICE);
    await relay('verify', 1);
    marksDown = true;
    reserveReply = () => new Response('down', { status: 504 });
    setBalance(0n);
    expect(await verdict(relay('verify', 1))).toEqual(INSUFFICIENT);
    expect([holds(), marks().length]).toEqual([1, 1]);
  });

  it('枠の書き込みの応答を失った重複が印で断られても、先に通った枠は残る', async () => {
    setBalance(PRICE);
    await relay('verify', 1);
    marksDown = 'GET';
    reserveReply = () => new Response('down', { status: 504 });
    expect(await verdict(relay('verify', 1))).toEqual(IN_USE);
    reserveReply = null;
    expect(holds()).toBe(1);
    expect(await verdict(relay('verify', 2))).toEqual(INSUFFICIENT);
  });

  it.each<[string, () => NextResponse, null | (() => Response), number]>([
    ['content が 400 を返した', () => NextResponse.json({}, { status: 400 }), null, 400],
    ['settle が使用済みで断られた', () => NextResponse.json({}), () => Response.json({ success: false, errorReason: 'nonce_already_used' }), 402],
    ['settle が成功した', () => NextResponse.json({}), null, 200],
  ])('枠の書き込みの応答を失った first-party の重複の%s後も、先に通った枠は残る', async (_, second, settleReply, status) => {
    setBalance(PRICE);
    let duplicate: number | undefined;
    content.mockImplementationOnce(async () => {
      marksDown = true;
      reserveReply = () => new Response('down', { status: 504 });
      content.mockImplementationOnce(second);
      gateway.settleReply = settleReply;
      afterQueue.current = [];
      duplicate = (await buy(1)).status;
      for (const task of afterQueue.current) await task();
      expect(holds()).toBe(1);
      marksDown = false;
      reserveReply = null;
      return NextResponse.json({ ok: true });
    });
    await buy(1);
    expect(duplicate).toBe(status);
    expect.assertions(2);
  });

  it.each<[string, () => Response]>([
    ['時間切れに見える失敗', () => new Response('down', { status: 504 })],
    ['数でない値', () => Response.json({ result: 'oops' })],
    ['配列', () => Response.json({ result: ['1'] })],
  ])('枠の書き込みの応答が%sでも、残高を確かめ、断るときは書けていた枠を戻す', async (_, reply) => {
    reserveReply = reply;
    setBalance(PRICE - 1n);
    expect(await verdict(relay('verify', 1))).toEqual(INSUFFICIENT);
    expect([holds(), marks().length]).toEqual([0, 0]);
    setBalance(PRICE);
    expect(await verdict(relay('verify', 1))).toMatchObject({ isValid: true });
  });

  it('残高の読み取りに 3 秒の上限を渡す', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    let signal: AbortSignal | null | undefined;
    gateway.balanceReply = (init) => { signal = init?.signal; return new Response('down', { status: 503 }); };
    await relay('verify', 1);
    const made = timeout.mock.calls.findIndex(([ms]) => ms === 3000);
    expect(signal).toBe(timeout.mock.results[made].value);
    timeout.mockRestore();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['支払い者が無い', { from: undefined }, SIGNATURE],
    ['支払い者の形が違う', { from: '0x1234' }, SIGNATURE],
    ['nonce が無い', { nonce: undefined }, SIGNATURE],
    ['nonce の形が違う', { nonce: '0x01' }, SIGNATURE],
    ['署名の形が違う', {}, '0x1234'],
  ])('%s Arc の支払いは、first-party でも content の前に断り、残高も読まない', async (_, over, signature) => {
    setBalance(PRICE);
    const authorization = { from: BUYER, to: firstPartyAccept.payTo, value: String(PRICE), nonce: nonceOf(1), ...over };
    const header = Buffer.from(
      JSON.stringify({ x402Version: 2, accepted: firstPartyAccept, payload: { authorization, signature } }),
    ).toString('base64');
    const res = await buy(1, { header });
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('invalid_payment_payload');
    expect(content).not.toHaveBeenCalled();
    expect(count('/v1/balances')).toBe(0);
  });

  it('Base の支払いでは残高を読まず、枠も置かない', async () => {
    const base = toV2Accept(buildRelayAccepts({ resourceUrl: 'x', description: 'x', price: '0.005', payTo: SELLER_USDC }).v1Caip2);
    expect(await verdict(relay('verify', 1, { accepted: base }))).toMatchObject({ isValid: true });
    expect((await buy(2, { header: paymentHeader({ ...base, payTo: firstPartyAccept.payTo }, 2) })).status).toBe(200);
    expect(gateway.calls.filter((called) => called.startsWith('/'))).toEqual([]);
    expect(holds()).toBe(0);
  });
});

it.each<[unknown]>([[{ toString: null }], [['insufficient_balance']], [undefined]])(
  'settle の拒否理由が文字列でなくても (%j)、Gateway の応答をそのまま返す',
  async (errorReason) => {
    setBalance(PRICE);
    await relay('verify', 1);
    const reply = { success: false, ...(errorReason === undefined ? {} : { errorReason }) };
    gateway.settleReply = () => Response.json(reply);
    const record = vi.spyOn(logger, 'record').mockImplementation(() => undefined);
    expect(await verdict(relay('settle', 1))).toEqual(reply);
    expect(record).toHaveBeenCalledWith('x402.dualrail.arc_settle_refused', { resourceId: 'res-1', reason: 'other' });
    record.mockRestore();
  },
);

it('残高 API の応答の中身はログに書かない', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  gateway.balanceReply = () => new Response(BUYER);
  await relay('verify', 1);
  __resetWarnThrottleForTest();
  gateway.balanceReply = () => new Response('slow down', { status: 429 });
  await relay('verify', 1);
  expect(warn.mock.calls.filter(([event]) => event === 'x402.arc.balance_unavailable').map(([, data]) => data?.reason)).toEqual(['failed', 'http_429']);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(BUYER);
  warn.mockRestore();
});

it('断った理由だけを記録し、支払い者のアドレスは書かない', async () => {
  const record = vi.spyOn(logger, 'record').mockImplementation(() => undefined);
  await relay('verify', 1);
  await buy(2);
  setBalance(PRICE);
  await relay('verify', 3);
  gateway.settleReply = () => Response.json({ success: false, errorReason: `bad ${BUYER}` });
  await relay('settle', 3);
  expect(record.mock.calls).toEqual([
    ['x402.dualrail.arc_funds_refused', { resourceId: 'res-1', reason: 'insufficient' }],
    ['x402.vanilla.arc_funds_refused', { resource: FIRST_PARTY.resourceUrl, reason: 'insufficient' }],
    ['x402.dualrail.arc_settle_refused', { resourceId: 'res-1', reason: 'other' }],
  ]);
  record.mockRestore();
});
