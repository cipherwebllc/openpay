// @vitest-environment node
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Hex } from 'viem';
import { SUPPORTED_JPYC_ASSETS, SUPPORTED_JPYC_FORWARDERS } from 'openpay-x402-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// client が待つのをやめた (timeout・取消) x402_pay。createServer と実物の MCP SDK の Client をつないで確かめる。
type Row = Record<string, unknown>;
type Runtime = {
  callTool: (name: string, args: Row, options?: { signal?: AbortSignal }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  walletInit: (args: unknown) => Promise<Row>;
  walletHistory: (args: unknown) => Promise<{ items: Row[] }>;
};
type CallOptions = { signal?: AbortSignal; timeout?: number };
type McpClient = {
  connect: (transport: unknown) => Promise<void>;
  callTool: (params: Row, schema?: undefined, options?: CallOptions) => Promise<{ content: Array<{ text: string }> }>;
  close: () => Promise<void>;
};
const load = async <T,>(path: string) => (await import(pathToFileURL(resolve(path)).href)) as T;
const mcpSdk = 'node_modules/@modelcontextprotocol/sdk/dist/esm';
const { createServer } = await load<{ createServer: (profile: string, runtime: Runtime) => { connect: (transport: unknown) => Promise<void> } }>('packages/x402-mcp/src/index.mjs');
const { createToolRuntime } = await load<{ createToolRuntime: (options: Row) => Runtime }>('packages/x402-mcp/src/tools.mjs');
const { Client } = await load<{ Client: new (info: Row) => McpClient }>(`${mcpSdk}/client/index.js`);
const { InMemoryTransport } = await load<{ InMemoryTransport: { createLinkedPair: () => [unknown, unknown] } }>(`${mcpSdk}/inMemory.js`);

const unit = 10n ** 18n;
const key = `0x${'1'.repeat(64)}` as Hex;
const url = 'https://open-pay.jp/api/paid/demo';
const token = SUPPORTED_JPYC_ASSETS['eip155:137'];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const accept = (resource: string) => {
  const forwarder = SUPPORTED_JPYC_FORWARDERS['eip155:137'];
  return {
    scheme: 'exact', network: 'eip155:137', resource, maxAmountRequired: String(3n * unit),
    payTo: forwarder, asset: token.address, maxTimeoutSeconds: 600,
    extra: {
      ...token, assetTransferMethod: 'eip3009',
      openpay: { mode: 'forwarder-split', forwarder, merchant: `0x${'3'.repeat(40)}`, merchantValue: String(2n * unit),
        feeReceiver: `0x${'7'.repeat(40)}`, feeValue: String(unit), commitVersion: `0x${'a'.repeat(64)}` },
    },
  };
};
function gate() {
  let open = () => {};
  let reach = () => {};
  const opened = new Promise<void>((done) => { open = done; });
  const reached = new Promise<void>((done) => { reach = done; });
  return { open: () => open(), reached, wait: () => { reach(); return opened; } };
}
const settle = () => new Promise((done) => { setTimeout(done, 20); });

let home: string;
let client: McpClient | undefined;
beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), 'x402-cancelled-'));
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T12:00:00Z') }); // the daily cap uses the UTC day
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await fs.rm(home, { recursive: true, force: true });
});

async function connect(hold: { challenge?: ReturnType<typeof gate>; paid?: ReturnType<typeof gate> }, mode = 'env-key') {
  const requests = { challenge: 0, paid: 0 };
  const runtime = createToolRuntime({
    env: {
      HOME: home, OPENPAY_X402_HOME: join(home, 'storage'), SIGNER_MODE: mode, CATALOG_TRUST: 'false',
      ...(mode === 'env-key' ? { BUYER_PRIVATE_KEY: key } : {}),
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
      const step = new Headers(init?.headers).has('X-PAYMENT') ? 'paid' : 'challenge';
      requests[step] += 1;
      const held = hold[step];
      delete hold[step];
      await held?.wait();
      return step === 'paid' ? json({ unlocked: true }) : json({ accepts: [accept(String(input))] }, 402);
    },
  });
  if (mode === 'keystore') await runtime.walletInit({});
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer('x402', runtime).connect(serverSide);
  client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  const call = async (options?: CallOptions, name = 'x402_pay', args: Row = { url }) =>
    JSON.parse((await client!.callTool({ name, arguments: { maxTotalJpyc: '4', ...args } }, undefined, options)).content[0].text) as Row;
  const outcomes = async () => (await runtime.walletHistory({})).items.map((item) => item.outcome).sort();
  return { call, requests, outcomes };
}
const REFUSED = { ok: false, reasons: ['previous_payment_unresolved'], nextStep: expect.stringContaining('Do not pay again') };

describe('MCP: a call the client stopped waiting for', () => {
  it('a call that is cancelled already is answered without starting anything', async () => {
    const fetchImpl = vi.fn();
    const runtime = createToolRuntime({ env: { HOME: home, OPENPAY_X402_HOME: join(home, 'storage'), BUYER_PRIVATE_KEY: key }, fetchImpl });
    const result = await runtime.callTool('x402_pay', { url, maxTotalJpyc: '4' }, { signal: AbortSignal.abort() });
    expect(JSON.parse(result.content[0].text)).toEqual({ ok: false, reasons: ['cancelled_before_payment'] });
    expect(result.isError).not.toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await runtime.walletHistory({})).items).toEqual([]);
  });

  it.each(['env-key', 'keystore'])('cancelled before the payment is sent: nothing is paid, and the URL can be paid later (%s)', async (mode) => {
    const challenge = gate();
    const { call, requests } = await connect({ challenge }, mode);
    const controller = new AbortController();
    const cancelled = expect(call({ signal: controller.signal })).rejects.toThrow();
    await challenge.reached;
    controller.abort();
    await cancelled;
    challenge.open();
    await settle();
    expect(requests.paid).toBe(0);
    expect(await call()).toMatchObject({ status: 200 });
    expect(requests.paid).toBe(1);
  });

  it.each(['env-key', 'keystore'])('cancelled while it waits behind another payment: no request at all (%s)', async (mode) => {
    const paid = gate();
    const { call, requests, outcomes } = await connect({ paid }, mode);
    const first = call();
    await paid.reached;
    const controller = new AbortController();
    const cancelled = expect(call({ signal: controller.signal }, 'x402_pay', { url: `${url}/2` })).rejects.toThrow();
    await settle();
    controller.abort();
    await cancelled;
    paid.open();
    expect(await first).toMatchObject({ status: 200 });
    await settle();
    expect(requests).toEqual({ challenge: 1, paid: 1 });
    // With a keystore the whole call waits, so one that never started leaves no record.
    expect(await outcomes()).toEqual(mode === 'keystore' ? ['paid_unverified'] : ['not_paid', 'paid_unverified']);
  });

  it('cancelled while it waits for the history of an earlier call to start: no request and no record', async () => {
    const { call, requests, outcomes } = await connect({});
    const starting = gate();
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      await starting.wait();
      return open(...args);
    });
    syncBuiltinESMExports();
    const first = call();
    await starting.reached;
    const controller = new AbortController();
    const cancelled = expect(call({ signal: controller.signal }, 'x402_pay', { url: `${url}/2` })).rejects.toThrow();
    await settle();
    controller.abort();
    await cancelled;
    starting.open();
    expect(await first).toMatchObject({ status: 200 });
    await settle();
    expect(requests).toEqual({ challenge: 1, paid: 1 });
    expect(await outcomes()).toEqual(['paid_unverified']);
  });

  it.each([
    ['x402_pay', { url }],
    ['search_shops', { q: 'a' }],
  ])('timed out after the payment was sent: %s for the same URL is refused, and the history has the payment', async (name, args) => {
    const paid = gate();
    const { call, requests, outcomes } = await connect({ paid });
    const timedOut = expect(call({ timeout: 150 }, name, args)).rejects.toThrow('timed out');
    await paid.reached;
    await timedOut;
    paid.open();
    await settle();
    expect(await outcomes()).toEqual(['paid_unverified']);
    expect(await call(undefined, name, args)).toMatchObject(REFUSED);
    expect(requests.paid).toBe(1);
    vi.setSystemTime(Date.now() + 601_000);
    expect(await call(undefined, name, args)).toMatchObject({ status: 200 });
  });

  it.each([
    ['the next call', false],
    ['a call that has already asked for the price', true],
  ])('cancelled while the history of a finished payment is written: %s for the same URL is refused', async (_name, early) => {
    const paid = gate();
    const hold: { challenge?: ReturnType<typeof gate>; paid?: ReturnType<typeof gate> } = { paid };
    const { call, requests } = await connect(hold);
    const controller = new AbortController();
    const cancelled = expect(call({ signal: controller.signal })).rejects.toThrow();
    await paid.reached;
    const writing = gate();
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      await writing.wait();
      return open(...args);
    });
    syncBuiltinESMExports();
    paid.open();
    await writing.reached; // pay() has returned the content
    const challenge = gate();
    if (early) hold.challenge = challenge;
    const other = early ? call() : null;
    if (early) await challenge.reached;
    controller.abort();
    await cancelled;
    writing.open();
    await settle();
    challenge.open();
    expect(await (other ?? call())).toMatchObject(REFUSED);
    expect(requests.paid).toBe(1);
  });

  it('a cancel that arrives after the answer changes nothing', async () => {
    const { call, requests } = await connect({});
    const controller = new AbortController();
    expect(await call({ signal: controller.signal })).toMatchObject({ status: 200 });
    await settle();
    controller.abort();
    await settle();
    expect(await call()).toMatchObject({ status: 200 });
    expect(requests.paid).toBe(2);
  });
});
