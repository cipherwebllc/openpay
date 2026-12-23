import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { FORWARDER_COMMIT_VERSION } from '@/lib/relay/forwarderIntent';

// 署名を送った後に中身が返らなかった支払いは、validBefore まで成立しうる。同じ URL への払い直しを既定で断る。
type Result = Record<string, unknown>;
type Client = {
  pay: (url: string, options: { maxTotalJpyc: string; retryUnresolved?: boolean }) => Promise<Result>;
};
const SDK_ENTRY = resolve(process.cwd(), 'packages/x402-sdk/src/index.mjs');
const RESOURCE = 'https://open-pay.jp/api/paid/demo';
const JPYC = 10n ** 18n;
const PRIVATE_KEY = `0x${'1'.repeat(64)}` as Hex;
const PAYER = privateKeyToAccount(PRIVATE_KEY).address;
const TIMEOUT_SEC = 600;
const START = 1_000_000_000;

const accept = (resource: string) => ({
  scheme: 'exact',
  network: 'eip155:80002',
  maxAmountRequired: (7n * JPYC).toString(),
  resource,
  description: 'demo',
  mimeType: 'application/json',
  payTo: '0x752B7AaD0089286EB7b553d84D05233d80c9FCB4',
  maxTimeoutSeconds: TIMEOUT_SEC,
  asset: '0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29',
  extra: {
    name: 'JPY Coin',
    version: '1',
    decimals: 18,
    assetTransferMethod: 'eip3009',
    openpay: {
      mode: 'forwarder-split',
      forwarder: '0x752B7AaD0089286EB7b553d84D05233d80c9FCB4',
      merchant: '0x2222222222222222222222222222222222222222',
      merchantValue: (5n * JPYC).toString(),
      feeReceiver: '0x3333333333333333333333333333333333333333',
      feeValue: (2n * JPYC).toString(),
      commitVersion: FORWARDER_COMMIT_VERSION,
    },
  },
});
const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const OK = () => json({ unlocked: true }, 200);
const TIMEOUT = (): Response => { throw new Error('timed out'); };

const lookup = async () => [{ address: '93.184.216.34', family: 4 }];

// paid = 署名つきの要求への応答 (送った順)。
async function setup(paid: Array<() => Response>, options: Record<string, unknown> = {}) {
  const sdk = (await import(pathToFileURL(SDK_ENTRY).href)) as {
    createOpenPayClient: (options: Record<string, unknown>) => Client;
    createPaymentExecutor: (options: Record<string, unknown>) => Client;
    createPaymentSession: () => unknown;
    createSigner: (env: Record<string, string>) => unknown;
    readRuntimeConfig: (env: Record<string, string>) => unknown;
    buildTypedDataFromPaymentRequirements: (accept: unknown, authorization: unknown) => {
      typedData: { message: { nonce: string } };
    };
  };
  const clock = { now: START };
  const sent: Array<{ nonce: string; validBefore: string }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const payment = new Headers(init?.headers).get('X-PAYMENT');
    if (payment === null) return json({ accepts: [accept(String(input))] }, 402);
    // The nonce is not on the wire: the seller's side derives it from the authorization.
    const { authorization } = JSON.parse(Buffer.from(payment, 'base64').toString('utf8')).payload;
    const { typedData } = sdk.buildTypedDataFromPaymentRequirements(accept(String(input)), authorization);
    sent.push({ nonce: typedData.message.nonce, validBefore: String(authorization.validBefore) });
    return paid[sent.length - 1]();
  });
  const client = sdk.createOpenPayClient({
    privateKey: PRIVATE_KEY,
    maxSessionJpyc: '100',
    catalogTrust: false,
    fetchImpl,
    nowSec: () => clock.now,
    lookup,
    ...options,
  });
  const pay = (url = RESOURCE, retryUnresolved?: boolean) =>
    client.pay(url, { maxTotalJpyc: '7', ...(retryUnresolved === undefined ? {} : { retryUnresolved }) });
  return { sdk, client, pay, sent, clock, fetchImpl };
}
const idsOf = (authorization: { nonce: string; validBefore: string }) => ({
  authorizationNonce: authorization.nonce,
  validBefore: authorization.validBefore,
  payer: PAYER,
  network: 'eip155:80002',
});

describe('SDK: a payment that was sent without its content coming back', () => {
  it('a thrown error keeps its message and names the payment that was sent', async () => {
    const { pay, sent } = await setup([TIMEOUT]);
    const error = await pay().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('timed out');
    expect(error).toMatchObject({ paymentSent: true, ...idsOf(sent[0]) });
  });

  it('an error thrown before anything was sent carries none of these fields, and does not block', async () => {
    let fail = true;
    const { pay, sent, fetchImpl } = await setup([OK]);
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (input, init) => {
      if (fail) throw new Error('offline');
      return original(input, init);
    });
    const error = (await pay().catch((reason: unknown) => reason)) as Error;
    expect(error.message).toBe('offline');
    expect(error).not.toHaveProperty('paymentSent');
    expect(error).not.toHaveProperty('authorizationNonce');
    fail = false;
    expect(await pay()).toMatchObject({ status: 200 });
    expect(sent).toHaveLength(1);
  });

  it.each<[string, () => Response, Record<string, unknown>]>([
    ['a timeout', TIMEOUT, {}],
    ['a 503', () => json({ error: 'temporary' }, 503), {}],
    ['a second 402', () => json({ error: 'payment_failed' }, 402), {}],
    ['a body over the cap', () => json('x'.repeat(200), 200), { maxPaidBodyBytes: 64 }],
  ])('after %s, the same URL is refused without contacting the seller', async (_name, outcome, options) => {
    const { pay, sent, fetchImpl } = await setup([outcome, OK], options);
    const first = await pay().catch((reason: unknown) => reason);
    expect(first).toMatchObject(idsOf(sent[0]));
    const requests = fetchImpl.mock.calls.length;

    const second = await pay();
    expect(second).toMatchObject({
      url: RESOURCE,
      ok: false,
      reasons: ['previous_payment_unresolved'],
      ...idsOf(sent[0]),
    });
    // Neither a fragment nor an empty query makes a different resource.
    for (const same of [`${RESOURCE}#again`, `${RESOURCE}?`]) {
      expect(await pay(same)).toMatchObject({ reasons: ['previous_payment_unresolved'] });
    }
    expect(fetchImpl.mock.calls).toHaveLength(requests);
    expect(sent).toHaveLength(1);
  });

  it('a call queued behind the failing one is refused too', async () => {
    const { pay, sent } = await setup([TIMEOUT, OK]);
    const [first, second] = await Promise.allSettled([pay(), pay()]);
    expect(first.status).toBe('rejected');
    expect(second).toMatchObject({ value: { reasons: ['previous_payment_unresolved'] } });
    expect(sent).toHaveLength(1);
  });

  it('two executors on one session send one authorization while the first is unresolved', async () => {
    const { sdk, sent, clock, fetchImpl } = await setup([() => json({ error: 'temporary' }, 503), OK]);
    const env = { BUYER_PRIVATE_KEY: PRIVATE_KEY, ALLOWED_HOSTS: 'open-pay.jp', MAX_SESSION_JPYC: '100' };
    const session = sdk.createPaymentSession();
    const executor = () => sdk.createPaymentExecutor({
      config: sdk.readRuntimeConfig(env), signer: sdk.createSigner(env), session, fetchImpl, lookup, nowSec: () => clock.now,
    });
    const results = await Promise.all([executor(), executor()].map((one) => one.pay(RESOURCE, { maxTotalJpyc: '7' })));
    expect(sent).toHaveLength(1);
    expect(results.map((result) => result.status).sort()).toEqual([0, 503]);
    for (const result of results) expect(result).toMatchObject(idsOf(sent[0]));
  });

  it('a signed request refused before the transport was not sent, and is not reported as unresolved', async () => {
    let lookups = 0;
    const { pay, sent } = await setup([OK], {
      lookup: async () => {
        lookups += 1;
        if (lookups === 2) throw new Error('lookup failed');
        return lookup();
      },
    });
    const error = (await pay().catch((reason: unknown) => reason)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty('paymentSent');
    expect(sent).toHaveLength(0);
    expect(await pay()).toMatchObject({ status: 200 });
  });

  it('a failure after the body was read still refuses the next call', async () => {
    const { pay, sent } = await setup([() => {
      const response = OK();
      Object.defineProperty(response, 'headers', { value: { get: () => { throw new Error('headers'); } } });
      return response;
    }, OK]);
    expect(await pay().catch((reason: unknown) => reason)).toMatchObject({ paymentSent: true, ...idsOf(sent[0]) });
    expect(await pay()).toMatchObject({ reasons: ['previous_payment_unresolved'] });
  });

  it('the refusal names the payment even when the URL is no longer admitted', async () => {
    const { sdk, sent, clock, fetchImpl } = await setup([TIMEOUT]);
    const env = { BUYER_PRIVATE_KEY: PRIVATE_KEY, ALLOWED_HOSTS: 'open-pay.jp', CATALOG_TRUST: 'false' };
    const config = sdk.readRuntimeConfig(env) as { allowedHosts: string[] };
    const executor = sdk.createPaymentExecutor({
      config, signer: sdk.createSigner(env), session: sdk.createPaymentSession(), fetchImpl, lookup, nowSec: () => clock.now,
    });
    await executor.pay(RESOURCE, { maxTotalJpyc: '7' }).catch(() => {});
    config.allowedHosts = [];
    expect(await executor.pay(RESOURCE, { maxTotalJpyc: '7' })).toMatchObject({
      reasons: ['previous_payment_unresolved'], ...idsOf(sent[0]),
    });
  });

  it('a queued executor refused this way does not use up the daily limit', async () => {
    const { sdk, sent, clock, fetchImpl } = await setup([() => json({ error: 'temporary' }, 503), OK]);
    const env = { BUYER_PRIVATE_KEY: PRIVATE_KEY, ALLOWED_HOSTS: 'open-pay.jp', MAX_SESSION_JPYC: '100', MAX_DAILY_JPYC: '14' };
    const session = sdk.createPaymentSession();
    const totals = new Map<string, string>();
    const spendStore = {
      load: async (key: string) => totals.get(key) ?? '0',
      save: async (key: string, value: string) => { totals.set(key, value); },
    };
    const executor = () => sdk.createPaymentExecutor({
      config: sdk.readRuntimeConfig(env), signer: sdk.createSigner(env), session, spendStore, fetchImpl, lookup,
      nowSec: () => clock.now, now: () => new Date(clock.now * 1000),
    });
    await Promise.all([executor(), executor()].map((one) => one.pay(RESOURCE, { maxTotalJpyc: '7' })));
    expect([...totals.values()]).toEqual([(7n * JPYC).toString()]);
    expect(await executor().pay(`${RESOURCE}?page=2`, { maxTotalJpyc: '7' })).toMatchObject({ status: 200 });
    expect(sent).toHaveLength(2);
  });

  it('another URL is not affected', async () => {
    const { pay } = await setup([TIMEOUT, OK]);
    await pay().catch(() => {});
    expect(await pay(`${RESOURCE}?page=2`)).toMatchObject({ status: 200 });
  });

  it('retryUnresolved pays again for that call only: the first payment keeps refusing until it expires', async () => {
    const { pay, sent, clock } = await setup([TIMEOUT, OK, OK]);
    await pay().catch(() => {});
    expect(await pay(RESOURCE, false)).toMatchObject({ reasons: ['previous_payment_unresolved'] });
    clock.now += 10;
    expect(await pay(RESOURCE, true)).toMatchObject({ status: 200 });
    expect(await pay()).toMatchObject({ reasons: ['previous_payment_unresolved'], ...idsOf(sent[0]) });
    clock.now = Number(sent[0].validBefore);
    expect(await pay()).toMatchObject({ status: 200 });
    expect(new Set(sent.map(({ nonce }) => nonce)).size).toBe(3);
  });

  it('a forced retry that fails is unresolved too, and the one that expires last is named', async () => {
    const { pay, sent, clock } = await setup([TIMEOUT, TIMEOUT, OK]);
    await pay().catch(() => {});
    clock.now += 100;
    await pay(RESOURCE, true).catch(() => {});
    expect(await pay()).toMatchObject(idsOf(sent[1]));
    clock.now = Number(sent[0].validBefore);
    expect(await pay()).toMatchObject({ reasons: ['previous_payment_unresolved'], ...idsOf(sent[1]) });
    clock.now = Number(sent[1].validBefore);
    expect(await pay()).toMatchObject({ status: 200 });
  });

  it('a queued call keeps the time and the options it was called with', async () => {
    let release = () => {};
    const { client, pay, sent, clock, fetchImpl } = await setup([TIMEOUT, OK]);
    await pay().catch(() => {});
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementationOnce(async (input, init) => {
      await new Promise<void>((done) => { release = done; });
      return original(input, init);
    });
    const ahead = pay(`${RESOURCE}?page=2`);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    clock.now = Number(sent[0].validBefore) - 1;
    const options = { maxTotalJpyc: '7', retryUnresolved: false };
    const waiting = client.pay(RESOURCE, options);
    options.retryUnresolved = true;
    clock.now += 1;
    release();
    expect(await ahead).toMatchObject({ status: 200 });
    expect(await waiting).toMatchObject({ reasons: ['previous_payment_unresolved'] });
    expect(sent).toHaveLength(2);
  });

  it('a queued call keeps the limit it was called with', async () => {
    const { client, sent } = await setup([OK]);
    const options = { maxTotalJpyc: '1' };
    const waiting = client.pay(RESOURCE, options);
    options.maxTotalJpyc = '7';
    expect(await waiting).toMatchObject({ reasons: ['total_exceeds_max_total'] });
    expect(sent).toHaveLength(0);
  });

  it('only retryUnresolved: true pays again', async () => {
    const { client } = await setup([TIMEOUT]);
    await client.pay(RESOURCE, { maxTotalJpyc: '7' }).catch(() => {});
    for (const value of ['true', 1, null, {}]) {
      expect(await client.pay(RESOURCE, { maxTotalJpyc: '7', retryUnresolved: value as never }))
        .toMatchObject({ reasons: ['previous_payment_unresolved'] });
    }
  });

  it.each([
    ['after the call', 0, -1],
    ['before the call and reaches the expiry again', -1, 1],
  ])('a clock set back %s does not end the refusal', async (_name, before, after) => {
    let release = () => {};
    const { client, pay, sent, clock, fetchImpl } = await setup([TIMEOUT, OK, OK]);
    await pay().catch(() => {});
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementationOnce(async (input, init) => {
      await new Promise<void>((done) => { release = done; });
      return original(input, init);
    });
    const ahead = pay(`${RESOURCE}?page=2`);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    clock.now = Number(sent[0].validBefore);
    const other = client.pay('https://not-allowed.example/x', { maxTotalJpyc: '7' });
    clock.now += before;
    const waiting = pay();
    clock.now += after;
    release();
    await Promise.all([ahead, other]);
    expect(await waiting).toMatchObject({ reasons: ['previous_payment_unresolved'] });
  });

  it('an error from reading the options is redacted like any other', async () => {
    const { client } = await setup([]);
    const secret = `0x${'c'.repeat(64)}`;
    const options = { get maxTotalJpyc(): string { throw new Error(`failed ${secret}`); } };
    const error = (await client.pay(RESOURCE, options).catch((reason: unknown) => reason)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toContain(secret);
  });

  it('a spendStore that rewrites its reservation changes neither the report nor the record', async () => {
    const { sent, client } = await setup([TIMEOUT, TIMEOUT], {
      maxDailyJpyc: '100',
      now: () => new Date(START * 1000),
      spendStore: {
        load: async () => '0',
        save: async () => {},
        reserve: async (_key: string, amount: string, _limit: string, reservation: { id: string; network: string }) => {
          reservation.network = '80002';
          reservation.id = 'same-for-all';
          return { ok: true, totalAtomic: amount };
        },
      },
    });
    const error = await client.pay(RESOURCE, { maxTotalJpyc: '7' }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ paymentSent: true, ...idsOf(sent[0]) });
    await client.pay(`${RESOURCE}?page=2`, { maxTotalJpyc: '7' }).catch(() => {});
    expect(sent).toHaveLength(2);
    expect(await client.pay(RESOURCE, { maxTotalJpyc: '7' }))
      .toMatchObject({ reasons: ['previous_payment_unresolved'], ...idsOf(sent[0]) });
  });

  it('the refusal ends when the authorization expires', async () => {
    const { pay, sent, clock } = await setup([TIMEOUT, OK]);
    await pay().catch(() => {});
    const validBefore = Number(sent[0].validBefore);
    expect(validBefore).toBeGreaterThan(START);
    clock.now = validBefore - 1;
    expect(await pay()).toMatchObject({ reasons: ['previous_payment_unresolved'] });
    clock.now = validBefore;
    expect(await pay()).toMatchObject({ status: 200 });
  });

  it('repeated purchases whose content came back are not refused, and carry no extra fields', async () => {
    const { pay } = await setup([OK, OK]);
    expect(await pay()).toEqual({ status: 200, body: { unlocked: true }, receipt: null, settlement: 'receipt_unavailable' });
    expect(await pay()).toMatchObject({ status: 200 });
  });
});
