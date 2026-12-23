// @vitest-environment node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { FORWARDER_COMMIT_VERSION } from '@/lib/relay/forwarderIntent';

// pay() の signal: 送る前の取消は送らずに終え、送った後の取消は「結果は受け取られなかった」として扱う。
type Result = Record<string, unknown>;
type PayOptions = { maxTotalJpyc: string; retryUnresolved?: boolean; signal?: unknown };
type Client = { pay: (url: string, options: PayOptions) => Promise<Result> };
type Sdk = {
  createPaymentExecutor: (options: Record<string, unknown>) => Client;
  createPaymentSession: () => unknown;
  createSigner: (env: Record<string, string>) => { address: string; signTypedData: (data: unknown) => Promise<Hex> };
  readRuntimeConfig: (env: Record<string, string>) => Record<string, unknown>;
};
const sdk = (await import(
  pathToFileURL(resolve(process.cwd(), 'packages/x402-sdk/src/index.mjs')).href
)) as unknown as Sdk;

const RESOURCE = 'https://open-pay.jp/api/paid/demo';
const JPYC = 10n ** 18n;
const PRIVATE_KEY = `0x${'1'.repeat(64)}` as Hex;
const PAYER = privateKeyToAccount(PRIVATE_KEY).address;
const CANCELLED = { ok: false, reasons: ['cancelled_before_payment'] };
const REFUSED = { ok: false, reasons: ['previous_payment_unresolved'], payer: PAYER };

const accept = (resource: string) => ({
  scheme: 'exact',
  network: 'eip155:80002',
  maxAmountRequired: (7n * JPYC).toString(),
  resource,
  payTo: '0x752B7AaD0089286EB7b553d84D05233d80c9FCB4',
  maxTimeoutSeconds: 600,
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
// Readable, so that the client asks for the signer it has to check it against.
const RECEIPT = Buffer.from(JSON.stringify({
  success: true, transaction: `0x${'4'.repeat(64)}`, network: 'eip155:80002', payer: PAYER,
})).toString('base64');
const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Step = 'challenge' | 'sign' | 'reserve' | 'dns' | 'paid' | 'confirm' | 'receipt';

// at[step] は、その段階に入ったとき 1 回だけ呼ぶ。
function setup({ at = {}, maxSession = '100', rewriteId }: {
  at?: Partial<Record<Step, () => unknown>>;
  maxSession?: string;
  rewriteId?: string;
} = {}) {
  const once = async (step: Step) => {
    const run = at[step];
    delete at[step];
    await run?.();
  };
  const clock = { now: Math.floor(Date.now() / 1000) };
  const requests = { challenge: 0, paid: 0 };
  const signatures = { count: 0 };
  const daily = { reserved: 0, total: 0n };
  const env = {
    BUYER_PRIVATE_KEY: PRIVATE_KEY,
    MAX_SESSION_JPYC: maxSession,
    MAX_DAILY_JPYC: '1000',
    CATALOG_TRUST: 'false',
  };
  const config = sdk.readRuntimeConfig(env);
  const inner = sdk.createSigner(env);
  const client = sdk.createPaymentExecutor({
    config,
    session: sdk.createPaymentSession(),
    signer: {
      address: inner.address,
      signTypedData: async (data: unknown) => {
        signatures.count += 1;
        const signature = await inner.signTypedData(data);
        await once('sign');
        return signature;
      },
    },
    lookup: async () => {
      if (signatures.count > requests.paid) await once('dns');
      return [{ address: '93.184.216.34', family: 4 }];
    },
    fetchImpl: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!new Headers(init?.headers).has('X-PAYMENT')) {
        requests.challenge += 1;
        await once('challenge');
        return json({ accepts: [accept(String(input))] }, 402);
      }
      requests.paid += 1;
      await once('paid');
      const response = json({ unlocked: true }, 200);
      response.headers.set('x-payment-response', RECEIPT);
      return response;
    }),
    nowSec: () => clock.now,
    resolveReceiptSigner: async () => { await once('receipt'); return null; },
    spendStore: {
      load: async () => daily.total.toString(),
      save: async () => {},
      reserve: async (_key: string, amount: string, _cap: string, reservation: { id: string }) => {
        daily.reserved += 1;
        daily.total += BigInt(amount);
        await once('reserve');
        if (rewriteId !== undefined) reservation.id = rewriteId;
        return { ok: true, totalAtomic: daily.total.toString() };
      },
      confirm: async () => { await once('confirm'); },
    },
  });
  const pay = (options: Partial<PayOptions> = {}, url = RESOURCE) =>
    client.pay(url, { maxTotalJpyc: '7', ...options });
  return { pay, clock, requests, daily, signatures };
}

// The daily limit compares the UTC day of the authorization with Date: stay away from midnight.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T12:00:00Z') }); });
afterEach(() => { vi.useRealTimers(); });

describe('SDK: pay() with a signal', () => {
  it.each<[Step, number, number]>([['challenge', 0, 0], ['sign', 1, 0], ['reserve', 1, 1], ['dns', 1, 1]])(
    'a cancel during "%s" sends no payment and gives the session amount back',
    async (step, signed, reserved) => {
      const controller = new AbortController();
      // The cap leaves room for one payment only: a reservation that was kept would refuse the next one.
      const { pay, requests, daily, signatures } = setup({ at: { [step]: () => controller.abort() }, maxSession: '10' });
      expect(await pay({ signal: controller.signal })).toMatchObject(CANCELLED);
      expect(requests.paid).toBe(0);
      expect(signatures.count).toBe(signed);
      expect(daily.reserved).toBe(reserved);
      expect(await pay()).toMatchObject({ status: 200 });
      expect(requests.paid).toBe(1);
    },
  );

  it('gives the session amount back when the name lookup fails during the cancel, or the store rewrites its reservation', async () => {
    for (const [fail, rewriteId] of [[true, undefined], [false, 'other']] as const) {
      const controller = new AbortController();
      const { pay, requests } = setup({
        at: { dns: () => { controller.abort(); if (fail) throw new Error('lookup failed'); } }, maxSession: '10', rewriteId,
      });
      expect(await pay({ signal: controller.signal })).toMatchObject(CANCELLED);
      expect(await pay()).toMatchObject({ status: 200 });
      expect(requests.paid).toBe(1);
    }
  });

  it.each<[Step, number]>([['challenge', 0], ['sign', 0], ['reserve', 1], ['dns', 1]])(
    'a payment that becomes unresolved while the next call is at "%s" stops that call',
    async (step, reserved) => {
      const first = new AbortController();
      const at: Partial<Record<Step, () => unknown>> = {};
      const { pay, requests, daily } = setup({ at, maxSession: '20' });
      expect(await pay({ signal: first.signal })).toMatchObject({ status: 200 });
      at[step] = () => first.abort();
      expect(await pay()).toMatchObject(REFUSED);
      expect(requests.paid).toBe(1);
      expect(daily.reserved).toBe(1 + reserved);
      // Another URL still fits the session limit: the stopped call kept nothing.
      expect(await pay({}, `${RESOURCE}/other`)).toMatchObject({ status: 200 });
    },
  );

  it('a call cancelled before it starts, or while it waits for another one, makes no request', async () => {
    const controller = new AbortController();
    const { pay, requests } = setup({ at: { paid: () => controller.abort() } });
    const first = pay();
    const waiting = pay({ signal: controller.signal });
    expect(await first).toMatchObject({ status: 200 });
    expect(await waiting).toMatchObject(CANCELLED);
    expect(await pay({ signal: AbortSignal.abort() })).toMatchObject(CANCELLED);
    expect(requests).toEqual({ challenge: 1, paid: 1 });
  });

  it.each<Step>(['paid', 'confirm', 'receipt'])(
    'after a cancel during "%s" the same URL is refused until the authorization expires',
    async (step) => {
      const controller = new AbortController();
      const { pay, requests, clock } = setup({ at: { [step]: () => controller.abort() } });
      // The payment itself is not interrupted: whoever still waits gets the result.
      expect(await pay({ signal: controller.signal })).toMatchObject({ status: 200, body: { unlocked: true } });
      expect(await pay()).toMatchObject(REFUSED);
      expect(requests.paid).toBe(1);
      clock.now += 601;
      expect(await pay()).toMatchObject({ status: 200 });
    },
  );

  it('a cancel after pay() returned refuses the same URL too, and no other one', async () => {
    const controller = new AbortController();
    const { pay, requests } = setup();
    expect(await pay({ signal: controller.signal })).toMatchObject({ status: 200 });
    controller.abort();
    expect(await pay()).toMatchObject(REFUSED);
    expect(await pay({}, `${RESOURCE}/other`)).toMatchObject({ status: 200 });
    expect(requests.paid).toBe(2);
  });

  it('a signal that is never aborted changes nothing', async () => {
    const { pay, requests } = setup();
    const { signal } = new AbortController();
    const result = await pay({ signal });
    expect(Object.keys(result).sort()).toEqual(Object.keys(await pay()).sort());
    expect(await pay({ signal: undefined })).toMatchObject({ status: 200 });
    expect(requests.paid).toBe(3);
  });

  it('with retryUnresolved, a cancel brings back only the payment it belongs to', async () => {
    const first = new AbortController();
    const second = new AbortController();
    const { pay, clock } = setup({ at: { paid: () => first.abort() } });
    await pay({ signal: first.signal });
    const refused = await pay();
    clock.now += 300;
    expect(await pay({ retryUnresolved: true, signal: second.signal })).toMatchObject({ status: 200 });
    expect((await pay()).authorizationNonce).toBe(refused.authorizationNonce);
    second.abort();
    const latest = await pay();
    expect(latest).toMatchObject(REFUSED);
    expect(latest.authorizationNonce).not.toBe(refused.authorizationNonce);
  });

  it.each([{}, null, 'abort', { aborted: false, addEventListener: () => {} }])('refuses a signal that is not an AbortSignal before any request (%j)', async (signal) => {
    const { pay, requests } = setup();
    await expect(pay({ signal })).rejects.toThrow('signal must be an AbortSignal');
    expect(requests).toEqual({ challenge: 0, paid: 0 });
  });
});
