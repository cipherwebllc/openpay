// @vitest-environment node
// facilitator の補助 reservation (CONSUME_RESERVATION) を本物の Lua で実行する (第 7 回レビュー F10)。
// /api/facilitator/settle が使う money-path の Lua だが、これまでの test (facilitatorReservation.test.ts) は
// kvEval を JS で模倣していた。ここでは lib/kv.ts の実装ごと fake Upstash (tests/_helpers/redisLua) に繋ぐ。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Hex } from 'viem';
import { closeRedisLuaEngine, createFakeRedisStore, fakeUpstashFetch, type FakeRedisStore } from '@/tests/_helpers/redisLua';
import { consumeFacilitatorPayment, readFacilitatorReservation, reserveFacilitatorPayment } from '@/lib/x402/facilitatorReservation';

const NOW_SEC = 1_790_000_000;
const FROM = getAddress('0x1234567890123456789012345678901234567890');
const NONCE = `0x${'AB'.repeat(32)}` as Hex;
const IDENTITY = { chainId: 80002, from: FROM, nonce: NONCE };
const KEY = `x402fac:reservation:v1:80002:${FROM.toLowerCase()}:${NONCE.toLowerCase()}`;
const RESOURCE = 'https://seller.example/paid/report';

function rawPayment(resource = RESOURCE): Record<string, unknown> {
  return {
    x402Version: 1,
    paymentPayload: {
      scheme: 'exact',
      network: 'eip155:80002',
      payload: {
        authorization: { from: FROM, validAfter: '0', validBefore: String(NOW_SEC + 600), intentSalt: `0x${'12'.repeat(32)}` },
        signature: `0x${'34'.repeat(65)}`,
      },
    },
    paymentRequirements: { resource, network: 'eip155:80002', maxAmountRequired: '100' },
    reservation: { maxUpstreamSeconds: 60, settlementGraceSeconds: 30 },
  };
}

let store: FakeRedisStore;

async function reserve(): Promise<string> {
  const reserved = await reserveFacilitatorPayment({
    ...IDENTITY,
    raw: rawPayment(),
    validBefore: BigInt(NOW_SEC + 600),
    nowSec: NOW_SEC,
    nowMs: () => store.now(),
  });
  if (!reserved.ok) throw new Error(`reserve failed: ${reserved.reason}`);
  return reserved.token;
}

const record = () => JSON.parse(store.strings.get(KEY)!) as Record<string, unknown>;

beforeEach(() => {
  store = createFakeRedisStore(NOW_SEC * 1000);
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-only');
  vi.stubGlobal('fetch', vi.fn(fakeUpstashFetch(store)));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
afterAll(closeRedisLuaEngine);

describe('CONSUME_RESERVATION (real Lua)', () => {
  it('reserve → consume: 予約を consumed にし、残り TTL と束縛 (resource・token・paymentHash) を保つ', async () => {
    const token = await reserve();
    expect(record()).toMatchObject({ version: 1, state: 'reserved', resource: RESOURCE, token });
    expect(store.getTtl(KEY)).toBe(600);
    const reserved = record();
    store.advance(40_000);

    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: token }))
      .toEqual({ status: 'consumed' });
    expect(record()).toEqual({ ...reserved, state: 'consumed' });
    expect(store.getTtl(KEY)).toBe(560);
  });

  it('冪等: 同じ予約の 2 回目は replay で何も書かない (token 無しの互換経路も同じ resource なら replay)', async () => {
    const token = await reserve();
    await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: token });
    const consumed = store.strings.get(KEY);

    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: token }))
      .toEqual({ status: 'replay' });
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment() })).toEqual({ status: 'replay' });
    expect(store.strings.get(KEY)).toBe(consumed);
  });

  it('競合: 同時に 2 本の settle が consume しても consumed は 1 本だけ (もう 1 本は replay)', async () => {
    const token = await reserve();
    const results = await Promise.all([
      consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: token }),
      consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: token }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['consumed', 'replay']);
    expect(record().state).toBe('consumed');
  });

  it('別 resource・別 token・token の型違いは invalid で、予約を書き換えない', async () => {
    const token = await reserve();
    const before = store.strings.get(KEY);
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment('https://seller.example/other'), reservationToken: token }))
      .toEqual({ status: 'invalid' });
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: 'x402r1_other' }))
      .toEqual({ status: 'invalid' });
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: 42 }))
      .toEqual({ status: 'invalid' });
    expect(store.strings.get(KEY)).toBe(before);
  });

  it('同じ authorization の 2 本目の reserve は NX で弾かれ、最初の token だけが consume できる', async () => {
    const token = await reserve();
    expect(await reserveFacilitatorPayment({
      ...IDENTITY, raw: rawPayment(), validBefore: BigInt(NOW_SEC + 600), nowSec: NOW_SEC, nowMs: () => store.now(),
    })).toEqual({ ok: false, reason: 'authorization_reserved' });
    expect(record().token).toBe(token);
  });

  it('予約が無い・期限切れ・TTL の無い record は missing (消費を記録しない)', async () => {
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: 'x402r1_none' }))
      .toEqual({ status: 'missing' });

    const token = await reserve();
    store.advance(600_000);
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: token }))
      .toEqual({ status: 'missing' });
    expect(store.strings.has(KEY)).toBe(false);

    const again = await reserve();
    store.persist(KEY);
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: again }))
      .toEqual({ status: 'missing' });
    expect(record().state).toBe('reserved');
  });

  it('壊れた record (JSON でない・version 違い・未知の state) は unavailable で上書きしない', async () => {
    for (const raw of ['not-json', JSON.stringify({ version: 2, state: 'reserved', resource: RESOURCE, token: 't' }),
      JSON.stringify({ version: 1, state: 'settling', resource: RESOURCE, token: 't' })]) {
      store.strings.set(KEY, raw);
      store.setTtl(KEY, 600);
      expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: 't' }))
        .toEqual({ status: 'unavailable' });
      expect(store.strings.get(KEY)).toBe(raw);
    }
  });
});

// verify が前からある予約を読む関数 (readFacilitatorReservation) と、settle の consume を、同じ record・同じ要求で
// 本物の Lua に通して突き合わせる。約束: read が other_resource と言うのは、consume が resource の違いで断る
// (invalid) ときだけ。ほかの record (無い・壊れている・version 違い・同じ resource) では、consume も断らない。
describe('readFacilitatorReservation と CONSUME_RESERVATION の突き合わせ (real Lua)', () => {
  const OTHER = 'https://seller.example/other';
  const v1 = (fields: Record<string, unknown>) => JSON.stringify({ version: 1, token: 't', ...fields });
  const RECORDS: Array<[string, string | null]> = [
    ['record なし', null],
    ['JSON でない', 'not-json'],
    ['version 違い・同じ resource', JSON.stringify({ version: 2, state: 'reserved', resource: RESOURCE, token: 't' })],
    ['version 違い・別の resource', JSON.stringify({ version: 2, state: 'reserved', resource: OTHER, token: 't' })],
    ['version が文字列', JSON.stringify({ version: '1', state: 'reserved', resource: OTHER, token: 't' })],
    ['配列', '[]'],
    ['文字列', '"x"'],
    ['数値', '5'],
    ['null', 'null'],
    ['reserved・同じ resource', v1({ state: 'reserved', resource: RESOURCE })],
    ['consumed・同じ resource', v1({ state: 'consumed', resource: RESOURCE })],
    ['未知の state・同じ resource', v1({ state: 'settling', resource: RESOURCE })],
    ['reserved・別の resource', v1({ state: 'reserved', resource: OTHER })],
    ['consumed・別の resource', v1({ state: 'consumed', resource: OTHER })],
    ['未知の state・別の resource', v1({ state: 'settling', resource: OTHER })],
    ['resource が数値', v1({ state: 'reserved', resource: 42 })],
    ['resource が無い', v1({ state: 'reserved' })],
    ['resource が空文字', v1({ state: 'reserved', resource: '' })],
    ['query の順だけ違う resource', v1({ state: 'reserved', resource: `${RESOURCE}?b=2&a=1` })],
  ];
  const withoutResource = () => {
    const raw = rawPayment();
    delete (raw.paymentRequirements as Record<string, unknown>).resource;
    return raw;
  };
  const REQUESTS: Array<[string, () => Record<string, unknown>]> = [
    ['同じ resource', () => rawPayment()],
    ['別の resource', () => rawPayment(OTHER)],
    ['query つきの resource', () => rawPayment(`${RESOURCE}?a=1&b=2`)],
    ['resource が空文字', () => rawPayment('')],
    ['resource が無い', withoutResource],
  ];

  function seed(value: string | null, ttlSec: number | null = 600) {
    store.delete(KEY);
    if (value === null) return;
    store.strings.set(KEY, value);
    if (ttlSec !== null) store.setTtl(KEY, ttlSec);
  }

  it.each(RECORDS)('%s: read が other_resource ⇔ consume が invalid (read は record も TTL も変えない)', async (_label, value) => {
    for (const [request, raw] of REQUESTS) {
      seed(value);
      const read = await readFacilitatorReservation({ ...IDENTITY, raw: raw() });
      expect(store.strings.get(KEY) ?? null, request).toBe(value);
      expect(store.getTtl(KEY), request).toBe(value === null ? -2 : 600);

      const consumed = await consumeFacilitatorPayment({ ...IDENTITY, raw: raw() });
      expect(read === 'other_resource', `${request}: read=${read} consume=${consumed.status}`)
        .toBe(consumed.status === 'invalid');
      // resource の比較より手前で決まる結果は、consume と同じ読み方になる。
      if (value === null) expect([read, consumed.status], request).toEqual(['missing', 'missing']);
      if (read === 'invalid_record') expect(consumed.status, request).toBe('unavailable');
      if (read === 'same_resource') expect(['consumed', 'replay', 'unavailable'], request).toContain(consumed.status);
    }
  });

  it('同じ resource・別の resource の読み分け (予約を作った verify の後)', async () => {
    await reserve();
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment() })).toBe('same_resource');
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment(OTHER) })).toBe('other_resource');
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment(`${RESOURCE}?a=1`) })).toBe('other_resource');
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: withoutResource() })).toBe('other_resource');
    // 別の authorization (nonce) の予約は読まない。
    expect(await readFacilitatorReservation({ ...IDENTITY, nonce: `0x${'cd'.repeat(32)}`, raw: rawPayment(OTHER) })).toBe('missing');
    expect(record().state).toBe('reserved');
    expect(store.getTtl(KEY)).toBe(600);
  });

  it('consumed になった後・期限で消えた後も consume と同じ', async () => {
    const token = await reserve();
    await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(), reservationToken: token });
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment() })).toBe('same_resource');
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment(OTHER) })).toBe('other_resource');
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(OTHER) })).toEqual({ status: 'invalid' });

    store.advance(600_000);
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment(OTHER) })).toBe('missing');
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(OTHER) })).toEqual({ status: 'missing' });
  });

  it('TTL の無い record: 別の resource は consume も invalid・同じ resource は consume が missing (どちらも read とずれない)', async () => {
    seed(v1({ state: 'reserved', resource: RESOURCE }), null);
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment(OTHER) })).toBe('other_resource');
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(OTHER) })).toEqual({ status: 'invalid' });
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment() })).toBe('same_resource');
    expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment() })).toEqual({ status: 'missing' });
  });

  it('token つきの settle でも、resource の違いは token の照合より先に invalid になる', async () => {
    const token = await reserve();
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment(OTHER) })).toBe('other_resource');
    for (const reservationToken of [token, 'x402r1_other', undefined]) {
      expect(await consumeFacilitatorPayment({ ...IDENTITY, raw: rawPayment(OTHER), reservationToken }))
        .toEqual({ status: 'invalid' });
    }
  });

  it('KV が応答しないときは unavailable (違う resource とは言わない)', async () => {
    await reserve();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('KV offline'); }));
    expect(await readFacilitatorReservation({ ...IDENTITY, raw: rawPayment(OTHER) })).toBe('unavailable');
  });
});
