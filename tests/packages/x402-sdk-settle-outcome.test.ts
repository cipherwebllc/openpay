// settle の応答を「決済できた / 断られた / 分からない」に分けることを、SDK のゲートと貼り付け用コードの両方で確かめる。
// 402 (払い直して) は、断られたとはっきり分かるときだけ返す。

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPaywallSnippet } from '@/lib/x402/paywallSnippet';

const RESOURCE = 'https://seller.test/paid';
const ID = 'seller-id';
const SELLER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const USDC_SELLER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FORWARDER = '0x4444444444444444444444444444444444444444';
const TX = `0x${'ab'.repeat(32)}`;
const OPTIONS = {
  resourceUrl: RESOURCE,
  resourceId: ID,
  expectedRecipient: SELLER,
  expectedUsdcRecipient: USDC_SELLER,
};
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

const LISTING = {
  id: ID,
  resource: RESOURCE,
  accepts: [{
    scheme: 'exact', network: 'eip155:137', resource: RESOURCE, payTo: FORWARDER,
    asset: '0x1111111111111111111111111111111111111111', maxAmountRequired: '125',
    extra: { openpay: {
      mode: 'forwarder-split', forwarder: FORWARDER, merchant: SELLER, merchantValue: '100',
      feeReceiver: '0x3333333333333333333333333333333333333333', feeValue: '25', commitVersion: `0x${'a'.repeat(64)}`,
    } },
  }],
};
const V1 = {
  scheme: 'exact', network: 'base', resource: RESOURCE, payTo: USDC_SELLER,
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', maxAmountRequired: '1000',
};
const V2 = { ...V1, network: 'eip155:8453', amount: '1000' };
const FACE = {
  resourceId: ID, v1Accepts: V1, v2Accept: V2,
  paymentRequiredHeader: b64({ x402Version: 2, accepts: [V2] }),
};

type Paid = { paymentResponseHeader: string };
type Handle = (request: Request) => Promise<Response | Paid>;
type Sdk = Record<'createJpycGate' | 'createDualGate', (options: Record<string, unknown>) => { handle: Handle }>;

let sequence = 0;
beforeEach(() => { sequence += 1; });

/** USDC の claim はプロセス内で共有なので、test ごとに nonce を変える。 */
function paymentHeaders(rail: 'JPYC' | 'USDC'): HeadersInit {
  const unique = `0x${'5'.repeat(60)}${sequence.toString(16).padStart(4, '0')}`;
  const window = { validAfter: '0', validBefore: String(Math.ceil(Date.now() / 1000) + 600) };
  const signature = `0x${'c'.repeat(130)}`;
  if (rail === 'JPYC') {
    const authorization = { from: SELLER, ...window, intentSalt: unique };
    return { 'x-payment': b64({ x402Version: 1, scheme: 'exact', network: 'eip155:137', payload: { signature, authorization } }) };
  }
  const authorization = { from: SELLER, to: USDC_SELLER, value: '1000', ...window, nonce: unique };
  return { 'payment-signature': b64({ x402Version: 2, accepted: V2, payload: { signature, authorization } }) };
}

describe.each([
  ['SDK', 'JPYC', false],
  ['SDK', 'JPYC', true],
  ['SDK', 'USDC', true],
  ['貼り付け用コード', 'JPYC', false],
  ['貼り付け用コード', 'JPYC', true],
  ['貼り付け用コード', 'USDC', true],
] as const)('%s %s (両方の通貨で売る: %s) の settle の応答', (kind, rail, dual) => {
  async function buy(settle: () => Response) {
    const calls = { verify: 0, settle: 0 };
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith(`/api/discovery/${ID}`)) return Response.json(LISTING);
      if (url.includes('/relay/requirements?')) return Response.json(FACE);
      if (url.endsWith('/verify')) {
        calls.verify += 1;
        return Response.json({ isValid: true });
      }
      if (url.endsWith(rail === 'JPYC' ? '/api/facilitator/settle' : '/api/x402/relay/settle')) {
        calls.settle += 1;
        return settle();
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    let handle: Handle;
    if (kind === 'SDK') {
      const sdk = await import(pathToFileURL(resolve('packages/x402-sdk/src/index.mjs')).href) as Sdk;
      handle = sdk[dual ? 'createDualGate' : 'createJpycGate']({ ...OPTIONS, fetchImpl }).handle;
    } else {
      const code = buildPaywallSnippet(RESOURCE, { ...OPTIONS, dualRail: dual });
      handle = new Function('fetch', `${code.replaceAll('export async function', 'async function')}
return ${dual ? 'x402Gate' : 'jpycGate'};`)(fetchImpl) as Handle;
    }
    const headers = paymentHeaders(rail);
    const send = () => handle(new Request(RESOURCE, { headers }));
    return { result: await send(), calls, send };
  }
  const network = rail === 'JPYC' ? 'eip155:137' : 'eip155:8453';

  it.each<[string, 'unknown' | 'pending', string | null, () => Response]>([
    ['通信の失敗', 'unknown', null, () => { throw new TypeError('fetch failed'); }],
    ['JSON でない 504', 'unknown', null, () => new Response('An error occurred', { status: 504 })],
    ['JSON でない 200', 'unknown', null, () => new Response('<html>')],
    ['503', 'unknown', null, () => Response.json({ error: 'facilitator_unavailable' }, { status: 503 })],
    ['502 の relay_error', 'unknown', null, () => Response.json({ success: false, errorReason: 'relay_error' }, { status: 502 })],
    ['201 の success:true', 'unknown', TX, () => Response.json({ success: true, transaction: TX }, { status: 201 })],
    ['500 の success:true', 'unknown', TX, () => Response.json({ success: true, transaction: TX }, { status: 500 })],
    ['null', 'unknown', null, () => Response.json(null)],
    ['空の 200', 'unknown', null, () => Response.json({})],
    ['真偽値でない success', 'unknown', null, () => Response.json({ success: 'true', transaction: '<b>' })],
    ['202 の確定待ち', 'pending', TX, () => Response.json({ success: false, errorReason: 'pending', transaction: TX }, { status: 202 })],
    ['取引のない 202', 'pending', null, () => Response.json({ success: false, errorReason: 'pending', transaction: null }, { status: 202 })],
    ['空の 202', 'pending', null, () => Response.json({}, { status: 202 })],
    ['202 の success:true', 'pending', TX, () => Response.json({ success: true, transaction: TX }, { status: 202 })],
    ['200 の pending', 'pending', null, () => Response.json({ success: false, errorReason: 'pending' })],
    ['success:true と pending の混在', 'pending', TX, () => Response.json({ success: true, errorReason: 'pending', transaction: TX })],
    ['200 の settlement_pending', 'pending', TX, () => Response.json({ success: false, errorReason: 'settlement_pending', transaction: TX })],
    ['409 の settlement_pending', 'pending', TX, () => Response.json({ success: false, errorReason: 'settlement_pending', transaction: TX }, { status: 409 })],
  ])('%s: 503 で、支払い条件を付けず、払い直しを求めない', async (_, status, transaction, settle) => {
    const { result, calls, send } = await buy(settle);
    const response = result as Response;
    expect(response.status).toBe(503);
    expect(response.headers.has('PAYMENT-REQUIRED')).toBe(false);
    expect(await response.json()).toEqual({
      x402Version: 1,
      error: `settlement_${status}`,
      message: expect.stringMatching(/may already have been settled\. Do not sign a new payment/),
      settlement: { status, network, transaction },
    });
    expect(calls).toEqual({ verify: 1, settle: 1 });
    if (kind === 'SDK') {
      // 払われたかもしれない署名で、もう一度 verify や settle を動かさない (貼り付け用コードは、この記録を持たない)。
      const again = await send() as Response;
      expect([again.status, (await again.json()).error]).toEqual([402, 'authorization_reserved']);
      expect(calls).toEqual({ verify: 1, settle: 1 });
    }
  });

  it.each<[string, string, () => Response]>([
    ['200 の success:false', 'insufficient_balance', () => Response.json({ success: false, errorReason: 'insufficient_balance' })],
    ['理由のない success:false', 'settlement_failed', () => Response.json({ success: false })],
    ['400', 'invalid_payload', () => Response.json({ success: false, errorReason: 'invalid_payload' }, { status: 400 })],
    ['JSON でない 429', 'settlement_failed', () => new Response('slow down', { status: 429 })],
    ['409', rail === 'USDC' ? 'requirements_mismatch' : 'settlement_failed', () => Response.json({}, { status: 409 })],
  ])('%s: 断られたので 402 で払い直してもらう', async (_, error, settle) => {
    const { result, calls } = await buy(settle);
    const response = result as Response;
    expect(response.status).toBe(402);
    const body = await response.json();
    expect([body.error, body.accepts.length]).toEqual([error, dual ? 2 : 1]);
    expect(calls.settle).toBe(1);
  });

  it('200 の success:true だけが支払い済み', async () => {
    const receipt = { success: true, transaction: TX };
    const { result } = await buy(() => Response.json(receipt));
    expect(result).not.toBeInstanceOf(Response);
    expect(JSON.parse(Buffer.from((result as Paid).paymentResponseHeader, 'base64').toString('utf8'))).toEqual(receipt);
  });
});
