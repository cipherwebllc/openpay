// Arc rail (Circle Gateway x402 facilitator) のフェンス — plans/arc-x402-gateway.md。
//   - flag ON: 402 の v2 accepts は [Base, Arc]・v1 body は Base 1 件のまま (Gateway は v2 のみ)
//   - Arc accepted の PAYMENT-SIGNATURE → Gateway URL へ認証なし v2 wire (verify → settle)
//   - Base accepted は従来どおり (CDP/payai wire・URL・ヘッダ不変 = 掟 12)
//   - Gateway の判定 (isValid:false / success:false) は 402 へ透過・5xx は 503 (課金なし)

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextResponse } from 'next/server';

vi.mock('server-only', () => ({}));
const ledger = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/lib/x402/settleLedger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/settleLedger')>()),
  recordSettleLedgerAfterResponse: ledger.record,
}));

// 購入ファネルの段階別カウンタ (lib/x402/funnel)。どの出口で何が計上されるかを固定する。
const funnel = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/lib/x402/funnel', () => ({ recordFunnelAfterResponse: funnel.record }));

const PAY_TO = '0x1111111111111111111111111111111111111111';
const GATEWAY_WALLET = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const ARC_USDC = '0x3600000000000000000000000000000000000000';
const configHold = vi.hoisted(() => ({
  arcEnabled: true,
}));

vi.mock('@/lib/x402/config', () => ({
  ARC_GATEWAY_MAX_TIMEOUT_SECONDS: 604_900,
  x402Config: {
    network: 'base-sepolia',
    payTo: '0x1111111111111111111111111111111111111111',
    testMode: false,
    vanillaFacilitator: { url: 'https://facilitator.payai.network' },
    get arcGateway() {
      return configHold.arcEnabled
        ? {
            enabled: true,
            chainId: 5042002,
            caip2: 'eip155:5042002',
            usdc: '0x3600000000000000000000000000000000000000',
            gatewayWallet: '0x0077777d7EBA4688BDeF3E311b846F25870A19B9',
            url: 'https://gateway-api-testnet.circle.com',
            payTo: '0x1111111111111111111111111111111111111111',
          }
        : { enabled: false };
    },
  },
}));

// resource 束縛 claim の KV は in-memory (vanillaGateFacilitator.test と同じ最小実装)。
const kvHold = vi.hoisted(() => ({
  store: new Map<string, string>(),
  claimed: 0,
  lastTtlSec: null as number | null,
  expires: [] as Array<{ key: string; ttlSec: number }>,
  expireOk: true,
  claimDown: false,
}));
vi.mock('@/lib/kv', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kv')>('@/lib/kv');
  return {
    ...actual,
    kvSetNxGet: async (key: string, value: string, ttlSec: number) => {
      if (kvHold.claimDown) return { ok: false, reason: 'network' };
      const existing = kvHold.store.get(key);
      if (existing !== undefined) return { ok: true, value: existing };
      kvHold.store.set(key, value);
      kvHold.claimed += 1;
      kvHold.lastTtlSec = ttlSec;
      return { ok: true, value: null };
    },
    kvEval: async (_script: string, keys: string[], args: string[]) => {
      // 残高の枠 (lib/x402/arcFunds.ts) は、この file では自分の金額だけを返す (本物の Lua は arcFunds-lua.test.ts)。
      if (keys[0].startsWith('x402:arc:funds:')) return { ok: true, value: args.length > 2 ? args[2] : 1 };
      const had = kvHold.store.delete(keys[0]);
      return { ok: true, value: had ? 1 : 0 };
    },
    kvExpire: async (key: string, ttlSec: number) => {
      kvHold.expires.push({ key, ttlSec });
      return kvHold.expireOk ? { ok: true, value: 1 } : { ok: false, reason: 'network' };
    },
  };
});

import { handleVanillaPaidGet } from '@/lib/x402/vanillaGate';

type Content = Parameters<typeof handleVanillaPaidGet>[2];

const RESOURCE = {
  resourceUrl: 'https://open-pay.jp/api/paid/hello',
  description: 'hello',
  price: '$0.001',
};

const ARC_ACCEPT = {
  scheme: 'exact',
  network: 'eip155:5042002',
  amount: '1000',
  asset: ARC_USDC,
  payTo: PAY_TO,
  maxTimeoutSeconds: 604_900,
  extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GATEWAY_WALLET },
};
const BASE_ACCEPT = {
  scheme: 'exact',
  network: 'eip155:84532',
  amount: '1000',
  asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: 'USDC', version: '2' },
};

const PAYER = '0x2222222222222222222222222222222222222222';
// 65 byte・v=27 の secp256k1 形 (fingerprint が受理する形。中身の真偽は facilitator mock が決める)
const SIG = `0x${'0'.repeat(63)}1${'0'.repeat(63)}21b`;
const nonceHex = (n: string): string => `0x${n.replace(/^0x/, '').padStart(64, '0')}`;

function v2Header(accepted: unknown, nonce = '0x01'): string {
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepted,
      payload: {
        signature: SIG,
        authorization: {
          from: PAYER,
          to: PAY_TO,
          value: '1000',
          validAfter: '0',
          validBefore: '9999999999',
          nonce: nonceHex(nonce),
        },
      },
    }),
  ).toString('base64');
}

const fetchMock = vi.fn();
function gatewayOk(): void {
  fetchMock.mockImplementation(async (url: string) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith('/verify')
        ? { isValid: true, payer: '0xabc' }
        : { success: true, transaction: '4b1d0f8e-uuid', network: 'eip155:5042002', payer: '0xabc' },
  }));
}

// 残高の確認 (lib/x402/arcFunds.ts) には、いつも足りる残高を返す。
function ampleBalance(init?: RequestInit): Response {
  const { sources } = JSON.parse(String(init?.body)) as { sources: [{ domain: number; depositor: string }] };
  return Response.json({ token: 'USDC', balances: [{ ...sources[0], balance: '1000', pendingBatch: '0' }] });
}

beforeEach(() => {
  fetchMock.mockReset();
  ledger.record.mockReset();
  funnel.record.mockReset();
  kvHold.store.clear();
  kvHold.claimed = 0;
  kvHold.lastTtlSec = null;
  kvHold.expires = [];
  kvHold.expireOk = true;
  kvHold.claimDown = false;
  configHold.arcEnabled = true;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    url.endsWith('/v1/balances') ? Promise.resolve(ampleBalance(init)) : fetchMock(url, init),
  );
  gatewayOk();
});

async function challenge(): Promise<{ status: number; v1: { accepts: unknown[] }; v2: { accepts: unknown[] } }> {
  const res = await handleVanillaPaidGet(new Request(RESOURCE.resourceUrl), RESOURCE, () =>
    NextResponse.json({ ok: true }),
  );
  const v1 = (await res.json()) as { accepts: unknown[] };
  const v2 = JSON.parse(
    Buffer.from(res.headers.get('PAYMENT-REQUIRED')!, 'base64').toString('utf8'),
  ) as { accepts: unknown[] };
  return { status: res.status, v1, v2 };
}

async function pay(accepted: unknown, nonce?: string): Promise<Response> {
  return handleVanillaPaidGet(
    new Request(RESOURCE.resourceUrl, { headers: { 'PAYMENT-SIGNATURE': v2Header(accepted, nonce) } }),
    RESOURCE,
    () => NextResponse.json({ ok: true }),
  );
}

// 第 8 回レビュー B-1: Gateway の verify は使用済み nonce を落とさない (7 日署名) ので、同じ署名の再送 ('match') が
// 毎回 content (RPC 読み・attestation 署名) を動かしていた。Arc では束縛を張った request だけが content に進む。
describe('vanillaGate Arc rail: 同じ署名の再送で content を動かさない', () => {
  function payWith(accepted: unknown, nonce: string, content: Content): Promise<Response> {
    return handleVanillaPaidGet(
      new Request(RESOURCE.resourceUrl, { headers: { 'PAYMENT-SIGNATURE': v2Header(accepted, nonce) } }),
      RESOURCE,
      content,
    );
  }

  it('Arc の購入が成立したあとの再送 → content も settle も呼ばずに 402 authorization_already_submitted', async () => {
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    expect((await payWith(ARC_ACCEPT, '0x31', content)).status).toBe(200);
    const calls = fetchMock.mock.calls.length;
    const res = await payWith(ARC_ACCEPT, '0x31', content);
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('authorization_already_submitted');
    // verify は通る (Gateway は使用済み nonce を落とさない) が、settle にも content にも進まない。
    expect(fetchMock.mock.calls.length).toBe(calls + 1);
    expect(fetchMock.mock.calls.at(-1)![0]).toMatch(/\/verify$/);
    expect(content).toHaveBeenCalledTimes(1);
  });

  it('同時に届いた同じ署名は、束縛を張った 1 本だけが content に進む', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const content = vi.fn<Content>(async () => {
      await gate;
      return NextResponse.json({ ok: true });
    });
    const first = payWith(ARC_ACCEPT, '0x35', content);
    const second = payWith(ARC_ACCEPT, '0x35', content);
    // 2 本目は 1 本目の content が終わる前に答える (content に入らない)。
    expect((await second).status).toBe(402);
    release();
    expect((await first).status).toBe(200);
    expect(content).toHaveBeenCalledTimes(1);
  });

  it('settle の結果が不明 (throw) のあとの再送でも content を動かさない', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/verify')) return { ok: true, status: 200, json: async () => ({ isValid: true, payer: PAYER }) };
      return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
    });
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    expect((await payWith(ARC_ACCEPT, '0x32', content)).status).toBe(503);
    const res = await payWith(ARC_ACCEPT, '0x32', content);
    expect(res.status).toBe(402);
    expect(content).toHaveBeenCalledTimes(1);
  });

  it('Gateway の settle success:false (broadcast 前) は claim を戻す → 同じ支払いの再挑戦は content が動く', async () => {
    let settleCalls = 0;
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.endsWith('/verify')
          ? { isValid: true, payer: '0xabc' }
          : ++settleCalls === 1
            ? { success: false, errorReason: 'insufficient_balance', transaction: '', network: 'eip155:5042002' }
            : { success: true, transaction: 'uuid-2', network: 'eip155:5042002', payer: '0xabc' },
    }));
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    expect((await payWith(ARC_ACCEPT, '0x33', content)).status).toBe(402);
    expect((await payWith(ARC_ACCEPT, '0x33', content)).status).toBe(200);
    expect(content).toHaveBeenCalledTimes(2);
  });

  // 第 9 回レビュー B-01: Gateway の verify は使用済み nonce を落とさないので、Gateway へ直接 settle して 1 回だけ払った
  // 署名を商品 API へ何度も送ると、nonce_already_used で claim が戻るたびに content (RPC 読み・attestation 署名) が
  // 署名の期限まで動いていた。nonce_already_used は使用済みの明言なので claim を残し、再送は content の前で止める。
  function settleNonceAlreadyUsed(settleStatus: number): void {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/verify')) return { ok: true, status: 200, json: async () => ({ isValid: true, payer: PAYER }) };
      return {
        ok: settleStatus < 400,
        status: settleStatus,
        json: async () => ({ success: false, errorReason: 'nonce_already_used', transaction: '' }),
      };
    });
  }
  const settleCalls = (): number => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/settle')).length;

  it.each([
    ['200 の判定', 200],
    ['4xx の素直な否定判定', 400],
  ])('Gateway の settle が nonce_already_used (%s) → claim を残す → 同じ署名の再送は content も settle も呼ばずに 402', async (_label, settleStatus) => {
    settleNonceAlreadyUsed(settleStatus);
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    const first = await payWith(ARC_ACCEPT, '0x3b', content);
    // この request への応答は従来どおり 402 (reason も Gateway の nonce_already_used のまま)。
    expect(first.status).toBe(402);
    expect((await first.json()).error).toBe('nonce_already_used');
    const replays: Response[] = [];
    for (let i = 0; i < 3; i += 1) replays.push(await payWith(ARC_ACCEPT, '0x3b', content));
    // content も settle も 1 回目の 1 回だけ (再送は verify の後の 'match' で止まる)。
    expect(content).toHaveBeenCalledTimes(1);
    expect(settleCalls()).toBe(1);
    for (const res of replays) {
      expect(res.status).toBe(402);
      expect((await res.json()).error).toBe('authorization_already_submitted');
    }
    // 束縛は戻されず、settle の直前に延ばした署名の有効期間の期限で残る。
    expect(kvHold.store.size).toBe(1);
    const key = [...kvHold.store.keys()][0];
    expect(kvHold.expires).toEqual([{ key, ttlSec: 604_900 }]);
    expect(ledger.record).not.toHaveBeenCalled();
    expect(funnel.record.mock.calls.map((c) => c[0])).toEqual(Array(4).fill('settle_failed'));
  });

  it('nonce_already_used の署名を別 resource へ回しても 409 で止まり content は動かない', async () => {
    settleNonceAlreadyUsed(200);
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    expect((await payWith(ARC_ACCEPT, '0x3c', content)).status).toBe(402);
    const other = { ...RESOURCE, resourceUrl: 'https://open-pay.jp/api/paid/usdc/stores' };
    const res = await handleVanillaPaidGet(
      new Request(other.resourceUrl, { headers: { 'PAYMENT-SIGNATURE': v2Header(ARC_ACCEPT, '0x3c') } }),
      other,
      content,
    );
    expect(content).toHaveBeenCalledTimes(1);
    expect(settleCalls()).toBe(1);
    expect(res.status).toBe(409);
  });

  // characterization: nonce_already_used 以外の Arc の settle 失敗は、reason を問わず従来どおり claim を戻す。
  it.each([
    ['insufficient_balance', { errorReason: 'insufficient_balance' }],
    ['未知の reason', { errorReason: 'some_future_reason' }],
    ['reason なし', {}],
  ])('Gateway の settle success:false (%s) は従来どおり claim を戻す → 同じ署名の再挑戦は content が動く', async (_label, extra) => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.endsWith('/verify') ? { isValid: true, payer: PAYER } : { success: false, transaction: '', ...extra }),
    }));
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    expect((await payWith(ARC_ACCEPT, '0x3d', content)).status).toBe(402);
    expect(kvHold.claimed).toBe(1);
    expect(kvHold.store.size).toBe(0);
    expect((await payWith(ARC_ACCEPT, '0x3d', content)).status).toBe(402);
    expect(content).toHaveBeenCalledTimes(2);
    expect(settleCalls()).toBe(2);
  });

  it('content が例外を投げたら束縛を戻す → 同じ署名の再挑戦は content が動く (支払いは起きていない)', async () => {
    let calls = 0;
    const content = vi.fn<Content>(() => {
      if (++calls === 1) throw new Error('upstream exploded');
      return NextResponse.json({ ok: true });
    });
    await expect(payWith(ARC_ACCEPT, '0x36', content)).rejects.toThrow('upstream exploded');
    expect(kvHold.store.size).toBe(0);
    expect((await payWith(ARC_ACCEPT, '0x36', content)).status).toBe(200);
    expect(content).toHaveBeenCalledTimes(2);
  });

  it('途中で放置された束縛は 15 分で切れ、切れた後は同じ署名で content が動く', async () => {
    // 1 本目は content の途中で止まったまま (関数が落ちた想定・束縛は戻されない)。
    void payWith(ARC_ACCEPT, '0x39', () => new Promise(() => {}));
    await vi.waitFor(() => expect(kvHold.store.size).toBe(1));
    expect(kvHold.lastTtlSec).toBe(900);
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    expect((await payWith(ARC_ACCEPT, '0x39', content)).status).toBe(402);
    // 15 分 (900 秒) の期限切れ = キーが消えた状態。
    kvHold.store.clear();
    expect((await payWith(ARC_ACCEPT, '0x39', content)).status).toBe(200);
    expect(content).toHaveBeenCalledTimes(1);
  });

  it('settle の結果が不明 (throw) のときも、延ばした長い期限の束縛が残る', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/verify')) return { ok: true, status: 200, json: async () => ({ isValid: true, payer: PAYER }) };
      return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
    });
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    expect((await payWith(ARC_ACCEPT, '0x3a', content)).status).toBe(503);
    const key = [...kvHold.store.keys()][0];
    expect(kvHold.expires).toEqual([{ key, ttlSec: 604_900 }]);
    expect(kvHold.store.has(key)).toBe(true);
  });

  it('束縛を延ばせなくても settle へ進む (付帯の KV 障害で検証済みの支払いを止めない)', async () => {
    kvHold.expireOk = false;
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    expect((await payWith(ARC_ACCEPT, '0x37', content)).status).toBe(200);
    expect(fetchMock.mock.calls.at(-1)![0]).toMatch(/\/settle$/);
  });

  it('claim の KV が使えないときは従来どおり content と settle へ進む (再送の抑止は KV が動いているあいだだけ)', async () => {
    kvHold.claimDown = true;
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    const [a, b] = await Promise.all([payWith(ARC_ACCEPT, '0x38', content), payWith(ARC_ACCEPT, '0x38', content)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(content).toHaveBeenCalledTimes(2);
  });

  it('Base の同じ束縛の再送は従来どおり content へ進む', async () => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.endsWith('/verify')
          ? { isValid: true, payer: PAYER }
          : { success: true, transaction: `0x${'ab'.repeat(32)}`, network: 'base-sepolia', payer: PAYER },
    }));
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    await payWith(BASE_ACCEPT, '0x34', content);
    await payWith(BASE_ACCEPT, '0x34', content);
    expect(content).toHaveBeenCalledTimes(2);
  });
});

describe('vanillaGate Arc rail (Circle Gateway)', () => {
  it('flag ON: v2 accepts は [Base, Arc]・v1 body は Base 1 件のまま', async () => {
    const { status, v1, v2 } = await challenge();
    expect(status).toBe(402);
    expect(v1.accepts).toHaveLength(1);
    expect((v1.accepts[0] as { network: string }).network).toBe('base-sepolia');
    expect(v2.accepts).toEqual([BASE_ACCEPT, ARC_ACCEPT]);
  });

  it('flag OFF: v2 accepts は Base だけ (従来と同一)', async () => {
    configHold.arcEnabled = false;
    const { v1, v2 } = await challenge();
    expect(v1.accepts).toHaveLength(1);
    expect(v2.accepts).toEqual([BASE_ACCEPT]);
  });

  it('Arc accepted → Gateway URL へ認証なし v2 wire で verify → settle・Base facilitator は呼ばれない', async () => {
    const res = await pay(ARC_ACCEPT);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://gateway-api-testnet.circle.com/v1/x402/verify');
    expect(fetchMock.mock.calls[1][0]).toBe('https://gateway-api-testnet.circle.com/v1/x402/settle');
    for (const call of fetchMock.mock.calls) {
      const init = call[1] as { headers: Record<string, string>; body: string };
      expect(init.headers.authorization).toBeUndefined();
      const body = JSON.parse(init.body);
      expect(body.x402Version).toBe(2);
      expect(body.paymentRequirements).toEqual(ARC_ACCEPT);
      expect(body.paymentPayload.accepted).toEqual(ARC_ACCEPT);
      expect(body.paymentPayload.payload.signature).toBe(SIG);
      expect(body.paymentPayload.resource.url).toBe(RESOURCE.resourceUrl);
      // Bazaar 拡張は CDP 専用・Gateway には載せない
      expect(body.paymentPayload.extensions).toBeUndefined();
    }
    // 応答: Gateway の transaction UUID と CAIP-2 network
    const pr = JSON.parse(Buffer.from(res.headers.get('PAYMENT-RESPONSE')!, 'base64').toString('utf8'));
    expect(pr).toEqual({ success: true, transaction: '4b1d0f8e-uuid', network: 'eip155:5042002', payer: '0xabc' });
    expect(ledger.record).toHaveBeenCalledTimes(1);
    expect(ledger.record.mock.calls[0][0]).toMatchObject({
      source: 'usdc-vanilla',
      network: 'eip155:5042002',
      payTo: PAY_TO,
      amount: '0.001',
      asset: 'USDC',
      tx: '4b1d0f8e-uuid',
    });
  });

  it('Base accepted は従来どおり payai へ v1 wire (Arc 有効でも不変)', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ isValid: true, payer: '0xabc', success: true, transaction: '0xtx' }),
    });
    const res = await pay(BASE_ACCEPT);
    expect(res.status).toBe(200);
    expect(fetchMock.mock.calls[0][0]).toBe('https://facilitator.payai.network/verify');
    expect(fetchMock.mock.calls[1][0]).toBe('https://facilitator.payai.network/settle');
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(body.x402Version).toBe(1);
    expect(body.paymentPayload.network).toBe('base-sepolia');
    expect(ledger.record.mock.calls[0][0]).toMatchObject({ network: 'base-sepolia', tx: '0xtx' });
  });

  it('flag OFF で Arc accepted を投げても照合されず 402 (invalid_payment_payload)・facilitator 未呼出', async () => {
    configHold.arcEnabled = false;
    const res = await pay(ARC_ACCEPT);
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('invalid_payment_payload');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Gateway verify isValid:false → 402 に reason 透過・settle なし・台帳なし', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ isValid: false, invalidReason: 'wallet_not_found', payer: '0xabc' }),
    });
    const res = await pay(ARC_ACCEPT);
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('wallet_not_found');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('Gateway settle success:false (insufficient_balance) → 402・claim は戻る (同じ支払いで再挑戦できる)', async () => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.endsWith('/verify')
          ? { isValid: true, payer: '0xabc' }
          : { success: false, errorReason: 'insufficient_balance', transaction: '', network: 'eip155:5042002' },
    }));
    const res = await pay(ARC_ACCEPT, '0x77');
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('insufficient_balance');
    // claim は張られてから戻された (KV を素通りしたのではない)
    expect(kvHold.claimed).toBeGreaterThan(0);
    expect(kvHold.store.size).toBe(0);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('Gateway 4xx + 判定 body は結果として扱う (400 {isValid:false})', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ isValid: false, invalidReason: 'invalid_signature' }),
    });
    const res = await pay(ARC_ACCEPT);
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('invalid_signature');
  });

  it('Gateway 5xx → 503 payment_facility_unavailable (課金なし)', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 502, json: async () => ({ error: 'bad gateway' }) });
    const res = await pay(ARC_ACCEPT);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('payment_facility_unavailable');
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('同じ authorization を別 resource へ同時再利用 → 2 本目は 409 (claim は Arc でも効く)', async () => {
    const other = { ...RESOURCE, resourceUrl: 'https://open-pay.jp/api/paid/usdc/stores' };
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.endsWith('/verify')
          ? { isValid: true, payer: '0xabc' }
          : new Promise(() => {}),
    }));
    const first = pay(ARC_ACCEPT, '0x99');
    await new Promise((r) => setTimeout(r, 10));
    const second = await handleVanillaPaidGet(
      new Request(other.resourceUrl, { headers: { 'PAYMENT-SIGNATURE': v2Header({ ...ARC_ACCEPT }, '0x99') } }),
      other,
      () => NextResponse.json({ ok: true }),
    );
    expect(second.status).toBe(409);
    expect(kvHold.claimed).toBe(1);
    // Gateway settle は 1 本目の 1 回だけ (2 本目は verify 後の claim で止まる)
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/settle'))).toHaveLength(1);
    void first;
  });

  // ---- 否定照合: accepted の改変は Arc accept に一致せず、facilitator 未呼出で 402 ----
  it.each([
    ['payTo を攻撃者へ', { ...ARC_ACCEPT, payTo: '0x9999999999999999999999999999999999999999' }],
    ['amount を減額', { ...ARC_ACCEPT, amount: '1' }],
    ['verifyingContract を別コントラクトへ', { ...ARC_ACCEPT, extra: { ...ARC_ACCEPT.extra, verifyingContract: '0x1234567890123456789012345678901234567890' } }],
    ['asset を別トークンへ', { ...ARC_ACCEPT, asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }],
    ['network を mainnet Arc へ', { ...ARC_ACCEPT, network: 'eip155:5042' }],
    ['extra を落とす', (() => { const { extra: _e, ...rest } = ARC_ACCEPT; return rest; })()],
  ])('accepted 改変 (%s) → 402 invalid_payment_payload・facilitator 未呼出', async (_label, tampered) => {
    const res = await pay(tampered);
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('invalid_payment_payload');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(kvHold.claimed).toBe(0);
  });

  it('Arc の claim は張った時点 15 分・settle に進む直前に署名の有効期間 (604900s) へ延ばす・Base は従来の 30 分', async () => {
    await pay(ARC_ACCEPT, '0x11');
    expect(kvHold.lastTtlSec).toBe(900);
    expect(kvHold.expires).toEqual([{ key: [...kvHold.store.keys()][0], ttlSec: 604_900 }]);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ isValid: true, payer: PAYER, success: true, transaction: '0xtx' }),
    });
    await pay(BASE_ACCEPT, '0x12');
    expect(kvHold.lastTtlSec).toBe(1800);
  });

  it('Gateway settle が throw (timeout/5xx) → 503・claim は保持 (使用済みかもしれない署名を別 resource へ回さない)', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/verify')) return { ok: true, status: 200, json: async () => ({ isValid: true, payer: PAYER }) };
      return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
    });
    const res = await pay(ARC_ACCEPT, '0x13');
    expect(res.status).toBe(503);
    expect(kvHold.claimed).toBe(1);
    expect(kvHold.store.size).toBe(1);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it.each<[string, () => Response]>([
    ['時間切れ', () => { throw new DOMException('timed out', 'TimeoutError'); }],
    ['判定の形でない 2xx', () => Response.json({ status: 'accepted' })],
    ['判定として届いた settlement_pending', () => Response.json({ success: false, errorReason: 'settlement_pending' })],
    ['settlement_pending の 500', () =>
      Response.json({ success: false, errorReason: 'settlement_pending', transaction: `0x${'ab'.repeat(32)}` }, { status: 500 })],
  ])('settle の結果が分からない (%s) → 503・claim は長い期限のまま残す・再送しない', async (_, reply) => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/verify') ? Response.json({ isValid: true, payer: PAYER }) : reply(),
    );
    const res = await pay(ARC_ACCEPT, '0x14');
    expect(res.status).toBe(503);
    expect(res.headers.has('PAYMENT-REQUIRED')).toBe(false);
    expect((await res.json()).settlement).toEqual({
      status: 'unknown',
      network: 'eip155:5042002',
      payer: PAYER,
      payTo: PAY_TO,
      amount: '1000',
      authorizationNonce: nonceHex('0x14'),
      validBefore: '9999999999',
      transaction: null,
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/settle'))).toHaveLength(1);
    expect(kvHold.store.size).toBe(1);
    expect(kvHold.expires).toEqual([{ key: [...kvHold.store.keys()][0], ttlSec: 604_900 }]);
    expect(funnel.record.mock.calls.at(-1)).toEqual(['facilitator_unavailable', 'arc-gateway', RESOURCE.resourceUrl]);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('Gateway 4xx + {success:true} は判定として信じない → 503 (fail-open 封鎖)', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/verify')) return { ok: true, status: 200, json: async () => ({ isValid: true, payer: PAYER }) };
      return { ok: false, status: 404, json: async () => ({ success: true, transaction: 'x', message: 'moved' }) };
    });
    const res = await pay(ARC_ACCEPT, '0x14');
    expect(res.status).toBe(503);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('Gateway 4xx + {isValid:true} も信じない → 503', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ isValid: true, payer: PAYER }) });
    const res = await pay(ARC_ACCEPT, '0x15');
    expect(res.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 第 7 回レビュー B5: 肯定・否定が混在する非 2xx 応答 (verify の否定語 isValid:false と settle の肯定語
  // success:true が同居する等) は「否定判定」として通すと、後段が endpoint ごとの肯定語だけを見て解錠する。
  // 肯定判定を運べるのは 2xx 経路だけ — 非 2xx は endpoint の否定語があり、かつ両肯定語とも true でないときだけ判定。
  it('Gateway settle 4xx + {isValid:false, success:true} (混在) は判定にしない → 503・解錠も台帳もなし', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/verify')) return { ok: true, status: 200, json: async () => ({ isValid: true, payer: PAYER }) };
      return { ok: false, status: 400, json: async () => ({ isValid: false, success: true, transaction: 'x' }) };
    });
    const res = await pay(ARC_ACCEPT, '0x1b');
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('payment_facility_unavailable');
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('Gateway verify 4xx + {isValid:true, success:false} (混在) も判定にしない → 503・content/settle は走らない', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ isValid: true, success: false, payer: PAYER }) });
    const content = vi.fn<Content>(() => NextResponse.json({ ok: true }));
    const res = await handleVanillaPaidGet(
      new Request(RESOURCE.resourceUrl, { headers: { 'PAYMENT-SIGNATURE': v2Header(ARC_ACCEPT, '0x1c') } }),
      RESOURCE,
      content,
    );
    expect(res.status).toBe(503);
    expect(content).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('Gateway 4xx の素直な否定判定 (settle {success:false}) は従来どおり 402 に透過', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/verify')) return { ok: true, status: 200, json: async () => ({ isValid: true, payer: PAYER }) };
      return { ok: false, status: 400, json: async () => ({ success: false, errorReason: 'insufficient_balance' }) };
    });
    const res = await pay(ARC_ACCEPT, '0x1d');
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('insufficient_balance');
  });

  it('settle 応答の network エコーは Arc では無視し、ローカルの eip155:5042002 を台帳/応答に使う', async () => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.endsWith('/verify')
          ? { isValid: true, payer: PAYER }
          : { success: true, transaction: 'uuid-1', network: 'eip155:8453', payer: PAYER },
    }));
    const res = await pay(ARC_ACCEPT, '0x16');
    expect(res.status).toBe(200);
    const pr = JSON.parse(Buffer.from(res.headers.get('PAYMENT-RESPONSE')!, 'base64').toString('utf8'));
    expect(pr.network).toBe('eip155:5042002');
    expect(ledger.record.mock.calls[0][0]).toMatchObject({ network: 'eip155:5042002', tx: 'uuid-1' });
  });

  it('settle 2xx で transaction 欠落 → 応答/台帳の tx は null (成功は success のみで判定)', async () => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.endsWith('/verify') ? { isValid: true, payer: PAYER } : { success: true }),
    }));
    const res = await pay(ARC_ACCEPT, '0x17');
    expect(res.status).toBe(200);
    const pr = JSON.parse(Buffer.from(res.headers.get('PAYMENT-RESPONSE')!, 'base64').toString('utf8'));
    expect(pr.transaction).toBeNull();
    expect(ledger.record.mock.calls[0][0]).toMatchObject({ tx: null });
  });

  it('flag ON でも v1 X-PAYMENT は Base rail (payai・v1 wire) のまま', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ isValid: true, payer: PAYER, success: true, transaction: '0xtx' }),
    });
    const v1 = Buffer.from(
      JSON.stringify({ x402Version: 1, scheme: 'exact', network: 'base-sepolia', payload: { signature: SIG, authorization: { from: PAYER, nonce: nonceHex('0x18') } } }),
    ).toString('base64');
    const res = await handleVanillaPaidGet(
      new Request(RESOURCE.resourceUrl, { headers: { 'x-payment': v1 } }),
      RESOURCE,
      () => NextResponse.json({ ok: true }),
    );
    expect(res.status).toBe(200);
    expect(fetchMock.mock.calls[0][0]).toBe('https://facilitator.payai.network/verify');
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(body).toMatchObject({ x402Version: 1, paymentPayload: { network: 'base-sepolia' }, paymentRequirements: { network: 'base-sepolia', maxTimeoutSeconds: 300 } });
  });

  it('6 桁端数の価格でも Arc の amount と台帳 amount が一致する', async () => {
    const tiny = { ...RESOURCE, price: '$0.000001' };
    const res = await handleVanillaPaidGet(new Request(tiny.resourceUrl), tiny, () => NextResponse.json({ ok: true }));
    const v2 = JSON.parse(Buffer.from(res.headers.get('PAYMENT-REQUIRED')!, 'base64').toString('utf8'));
    expect(v2.accepts[1].amount).toBe('1');
    await pay({ ...ARC_ACCEPT, amount: '1' }, '0x19').then(async (r) => {
      // resource の価格が違うので照合されない ($0.001 の RESOURCE に対して amount=1)
      expect(r.status).toBe(402);
    });
    const paid = await handleVanillaPaidGet(
      new Request(tiny.resourceUrl, { headers: { 'PAYMENT-SIGNATURE': v2Header({ ...ARC_ACCEPT, amount: '1' }, '0x1a') } }),
      tiny,
      () => NextResponse.json({ ok: true }),
    );
    expect(paid.status).toBe(200);
    expect(ledger.record.mock.calls[0][0]).toMatchObject({ amount: '0.000001' });
  });

  // ---- 購入ファネル: 各出口で stage / rail / resource が 1 回だけ計上される ----
  const stages = (): unknown[][] => funnel.record.mock.calls.map((c) => [c[0], c[1]]);

  it('funnel: 402 発行 → challenge|none・改変 accepted → invalid_payload|none', async () => {
    await challenge();
    expect(funnel.record.mock.calls).toEqual([['challenge', 'none', RESOURCE.resourceUrl]]);
    funnel.record.mockReset();
    await pay({ ...ARC_ACCEPT, amount: '1' });
    expect(stages()).toEqual([['invalid_payload', 'none']]);
  });

  it('funnel: Arc 成立 → settled|arc-gateway・Base 成立 → settled|base', async () => {
    await pay(ARC_ACCEPT, '0x31');
    expect(stages()).toEqual([['settled', 'arc-gateway']]);
    funnel.record.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ isValid: true, payer: PAYER, success: true, transaction: '0xtx' }),
    });
    await pay(BASE_ACCEPT, '0x32');
    expect(stages()).toEqual([['settled', 'base']]);
  });

  it('funnel: verify 失敗 / settle 失敗 / facilitator 障害 / content 4xx を段階別に計上', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ isValid: false, invalidReason: 'wallet_not_found' }) });
    await pay(ARC_ACCEPT, '0x33');
    expect(stages()).toEqual([['verify_failed', 'arc-gateway']]);

    funnel.record.mockReset();
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.endsWith('/verify') ? { isValid: true, payer: PAYER } : { success: false, errorReason: 'insufficient_balance' }),
    }));
    await pay(ARC_ACCEPT, '0x34');
    expect(stages()).toEqual([['settle_failed', 'arc-gateway']]);

    funnel.record.mockReset();
    fetchMock.mockResolvedValue({ ok: false, status: 502, json: async () => ({}) });
    await pay(ARC_ACCEPT, '0x35');
    expect(stages()).toEqual([['facilitator_unavailable', 'arc-gateway']]);

    funnel.record.mockReset();
    gatewayOk();
    const res = await handleVanillaPaidGet(
      new Request(RESOURCE.resourceUrl, { headers: { 'PAYMENT-SIGNATURE': v2Header(ARC_ACCEPT, '0x36') } }),
      RESOURCE,
      () => NextResponse.json({ error: 'bad_request' }, { status: 400 }),
    );
    expect(res.status).toBe(400);
    expect(stages()).toEqual([['content_error', 'arc-gateway']]);
  });
});

