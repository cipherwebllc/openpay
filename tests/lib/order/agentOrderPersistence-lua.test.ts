// @vitest-environment node
import { afterAll, describe, expect, it, vi } from 'vitest';
import { closeRedisLuaEngine, runRedisLua } from '../../_helpers/redisLua';
import { h, PAYER, UNIT, NOW, TX, pay, notify, listKey, orders, reservationKeys, request, publicRequest, transfer, authorization, beginPending, drain } from './agentOrderFixture';

// 下限 (B1) を入れる前に作られた予約を再現するため、受注の最低着金だけを差し替えられるようにする (既定は実値)。
const floor = vi.hoisted(() => ({ wei: null as bigint | null }));
vi.mock('@/lib/orderRelay', async (original) => {
  const actual = await original<typeof import('@/lib/orderRelay')>();
  return { ...actual, get ORDER_DUST_FLOOR_WEI() { return floor.wei ?? actual.ORDER_DUST_FLOOR_WEI; } };
});
afterAll(closeRedisLuaEngine);

describe('A2b persistence and compatibility (real Lua)', () => {
  it('retry-attempt and settlement-cache CAS reject stale ownership and expired reservation', async () => {
    h.settle.mockResolvedValueOnce(Response.json({ errorReason: 'rate_limited' }, { status: 429 }));
    expect((await pay.GET(request())).status).toBe(429);
    const retry = [...h.scripts.entries()].find(([script]) => script.includes("ARGV[3],'PX'"))!;
    expect(retry).toBeDefined();
    expect(await runRedisLua(retry[0], retry[1].keys, retry[1].args, h.db!)).toBe(0);
    expect((await pay.GET(request())).status).toBe(200);
    const remember = [...h.scripts.entries()].find(([script]) => script.includes("ARGV[2],'PX'"))!;
    expect(remember).toBeDefined();
    h.db!.delete(reservationKeys()[0]);
    expect(await runRedisLua(remember[0], remember[1].keys, remember[1].args, h.db!)).toBe(0);
  });

  it('finalizer Lua duplicate and expired reservation paths never append another list entry', async () => {
    expect((await pay.GET(request())).status).toBe(200);
    const save = [...h.scripts.entries()].find(([script]) => script.includes('LPUSH'))!;
    expect(await runRedisLua(save[0], save[1].keys, save[1].args, h.db!)).toBe(2);
    h.db!.advance(86400_000);
    expect(await runRedisLua(save[0], save[1].keys, save[1].args, h.db!)).toBe(-1);
    expect(orders()).toHaveLength(1);
  });

  it('reserved duplicates retain public response and skip deferred fee reconciliation', async () => {
    expect((await pay.GET(request())).status).toBe(200);
    await drain(); h.receipt.mockClear(); h.tasks = [];
    expect(await (await notify.POST(publicRequest({ feeTxHash: TX }))).json()).toEqual({ ok: true, duplicate: true });
    await drain(); expect(h.receipt).not.toHaveBeenCalled(); expect(orders()).toHaveLength(1);
  });

  it('unreserved human AuthorizationUsed remains accepted; storage outage blocks it without side effects', async () => {
    await beginPending();
    h.logs = [transfer(PAYER), authorization(`0x${'ff'.repeat(32)}`)];
    h.fail = (op, keys) => op === 'GET' && keys[0].startsWith('order:agentres:') ? 'before' : undefined;
    expect((await notify.POST(publicRequest())).status).toBe(503); expect(orders()).toEqual([]); expect(h.tasks).toEqual([]);
    h.fail = null; expect((await notify.POST(publicRequest())).status).toBe(200);
  });
  it.each([false, true])('pins inline fee claiming and existing global-claim conflict (claimed=%s)', async (claimed) => {
    vi.stubEnv('NEXT_PUBLIC_ENABLE_MOBILE_ORDER_FEE', '1'); vi.resetModules();
    const { GET } = await import('@/app/api/agent-order/pay/route');
    const { paymentClaimKey } = await import('@/lib/paymentClaim');
    const key = paymentClaimKey(80002, TX);
    if (claimed) h.db!.strings.set(key, 'billing');
    expect(await (await GET(request())).json()).toMatchObject({ orderRegistered: true });
    expect(orders()[0].feeUncollected).toBe(claimed ? true : undefined);
    expect(h.db!.strings.has(key)).toBe(true);
    expect(h.db!.getTtl(key)).toBe(-1);
  });

  // 第 7 回レビュー B2: x402 の手数料 (買い手上乗せ・max(1 JPYC, 1%)) を人払いのモバイル注文の料金式で判定し直して、
  // 支払い済みの注文に「OpenPay 手数料未収」を付けていた (既存テストは floor=2・100 JPYC で隠れていた)。
  it.each([
    ['storefront', 'merchant', '100'],
    ['preorder', 'customer', '1000'],
  ] as const)('x402 fee is judged by the x402 schedule, not the human mobile-order fee (%s / %s / %s JPYC)', async (mode, feePayer, price) => {
    vi.stubEnv('NEXT_PUBLIC_ENABLE_MOBILE_ORDER_FEE', '1'); vi.stubEnv('X402_FEE_FLOOR_JPYC', '1'); vi.resetModules();
    h.shop = { ...h.shop!, storefront: { ...(h.shop!.storefront as Record<string, unknown>), mode, feePayer, menu: [{ id: 'food', name: 'original', price }] } };
    const { GET } = await import('@/app/api/agent-order/pay/route');
    expect(await (await GET(request())).json()).toMatchObject({ orderRegistered: true });
    expect(orders()[0].feeUncollected).toBeUndefined();
    expect(orders()[0].feeExpectedAmount).toBeUndefined();
  });

  // 第 7 回レビュー B1: 合計が受注の最低着金 (1 JPYC) 未満の注文は、支払い後に受注が残らない → quote (402 を出す前) で断る。
  it('an order below the 1 JPYC minimum is refused before any challenge or reservation (no paid-but-unregistered order)', async () => {
    h.shop = { ...h.shop!, storefront: { ...(h.shop!.storefront as Record<string, unknown>), menu: [{ id: 'food', name: 'candy', price: '0.5' }] } };
    const res = await pay.GET(request());
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'order_below_minimum' });
    expect(reservationKeys()).toEqual([]);
    expect(h.settle).not.toHaveBeenCalled();
  });

  it('a pre-floor reservation below 1 JPYC is refused on its proven-unsent retry (never settles into an unregistered order)', async () => {
    h.shop = { ...h.shop!, storefront: { ...(h.shop!.storefront as Record<string, unknown>), menu: [{ id: 'food', name: 'candy', price: '0.5' }] } };
    floor.wei = 0n;
    try {
      // 下限が無かったころ: 予約され、settle が送信前に断られて (429) 再試行できる状態で残る。
      h.settle.mockResolvedValueOnce(Response.json({ success: false, errorReason: 'rate_limited' }, { status: 429 }));
      expect((await pay.GET(request())).status).toBe(429);
    } finally {
      floor.wei = null;
    }
    expect(reservationKeys()).toHaveLength(1);
    const res = await pay.GET(request());
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'order_below_minimum' });
    expect(h.verify).toHaveBeenCalledTimes(1); expect(h.settle).toHaveBeenCalledTimes(1);
    expect(orders()).toEqual([]);
  });

  // 送信前に断られた (429) 支払いは、保存した予約から verify をやり直す。
  it.each([
    ['the payment is no longer valid', () => Response.json({ isValid: false, invalidReason: 'insufficient_balance', payer: PAYER }), 402, { error: 'insufficient_balance' }],
    ['verify is rate limited', () => Response.json({ isValid: false, invalidReason: 'rate_limited' }, { status: 429 }), 429, { isValid: false, invalidReason: 'rate_limited' }],
  ])('a proven-unsent retry does not settle when %s, and the same payment can settle later', async (_label, verdict, status, body) => {
    h.settle.mockResolvedValueOnce(Response.json({ success: false, errorReason: 'rate_limited', network: 'eip155:80002', payer: PAYER }, { status: 429 }));
    expect((await pay.GET(request())).status).toBe(429);
    expect(h.verify).toHaveBeenCalledTimes(1); expect(h.settle).toHaveBeenCalledTimes(1);

    h.verify.mockResolvedValueOnce(verdict());
    const refused = await pay.GET(request());
    expect(refused.status).toBe(status);
    expect(await refused.json()).toMatchObject(body);
    expect(h.verify).toHaveBeenCalledTimes(2); expect(h.settle).toHaveBeenCalledTimes(1);
    expect(orders()).toEqual([]);

    // 断ったときに再試行の印を戻しているので、同じ支払いをもう一度試せる。
    const settled = await pay.GET(request());
    expect(settled.status).toBe(200);
    expect(await settled.json()).toMatchObject({ orderRegistered: true });
    expect(h.settle).toHaveBeenCalledTimes(2);
    expect(orders()).toHaveLength(1);
  });

  it('agent list retains 200 newest orders with a sliding 72-hour TTL', async () => {
    h.db!.lists.set(listKey, Array.from({ length: 200 }, (_, i) => JSON.stringify({ orderId: 'old-' + i })));
    h.db!.setTtl(listKey, 1);
    expect(await (await pay.GET(request())).json()).toMatchObject({ orderRegistered: true });
    expect(orders()).toHaveLength(200); expect(orders()[0].orderId).toMatch(/^agent-/);
    expect(orders().at(-1).orderId).toBe('old-198'); expect(h.db!.getTtl(listKey)).toBe(72 * 3600);
  });

});
