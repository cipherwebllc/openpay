import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeEventTopics, encodeAbiParameters, getAddress, TransactionReceiptNotFoundError, zeroAddress, type Hex } from 'viem';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { JPYC_PAYMENT_ATTESTATION_RESPONSE_SCHEMA } from '@/lib/jpyc/liveSchema';

const mocks = vi.hoisted(() => ({ receipt: vi.fn(), block: vi.fn(), latest: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/jpyc/live', async () => ({
  ...await vi.importActual<typeof import('@/lib/jpyc/live')>('@/lib/jpyc/live'),
  clientFor: () => ({ getTransactionReceipt: mocks.receipt, getBlock: mocks.block, getBlockNumber: mocks.latest }),
}));
const ajv = new Ajv2020({ strict: true });
addFormats(ajv);
const validate = ajv.compile(JPYC_PAYMENT_ATTESTATION_RESPONSE_SCHEMA);
const SELLER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const PAYER = SELLER.toLowerCase();
const TX = `0x${'ab'.repeat(32)}` as Hex;
// receipt のブロックの hash は tx の hash と別の値にする (比べる先を取り違えたら落ちる・Codex)。
const BLOCK_HASH = `0x${'bc'.repeat(32)}` as Hex;
const PATH = '/api/paid/usdc/jpyc/attest';
const FAC = 'https://facilitator.payai.network';
let route: { GET: (request: Request) => Promise<Response> };
let token: Hex;
let event: typeof import('@/lib/jpyc/live').TRANSFER_EVENT;

function request(query = `?chain=polygon&tx=${TX}`, version: 0 | 1 | 2 = 1) {
  const payload = { signature: '0x' + '11'.repeat(65), authorization: {
    from: PAYER, to: SELLER, value: '100000', validAfter: '0', validBefore: '99999999999', nonce: '0x' + '22'.repeat(32),
  } };
  const payment = version === 1 ? { x402Version: 1, scheme: 'exact', network: 'base', payload } : {
    x402Version: 2, resource: { url: 'https://open-pay.jp' + PATH },
    accepted: { scheme: 'exact', network: 'eip155:8453', amount: '100000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: SELLER, maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' } }, payload,
  };
  return new Request('https://open-pay.jp' + PATH + query, { headers: version ? {
    [version === 1 ? 'x-payment' : 'payment-signature']: Buffer.from(JSON.stringify(payment)).toString('base64'),
  } : {} });
}
function log(value: bigint, index: number, address = token) {
  return { address, topics: encodeEventTopics({ abi: [event], eventName: 'Transfer', args: { from: zeroAddress, to: SELLER } }),
    data: encodeAbiParameters([{ type: 'uint256' }], [value]), logIndex: index,
    blockNumber: 100n, blockHash: BLOCK_HASH, transactionHash: TX, transactionIndex: 0, removed: false };
}
function receipt(status = 'success', logs = [log(10n ** 18n, 2), log(5n * 10n ** 17n, 4), log(99n, 5, zeroAddress)]) {
  return { status, logs, blockNumber: 100n, blockHash: BLOCK_HASH, transactionHash: TX, from: PAYER, to: token };
}
function onlyVerify() {
  expect(mocks.fetch.mock.calls.map(([url]) => String(url))).toEqual([FAC + '/verify']);
}
// 証明の署名の回数を数える (署名鍵は lib/x402/receipt の共有の account・route と同じ module instance)。
async function spyOnAttestationSigning() {
  const account = (await import('@/lib/x402/receipt')).receiptSigningAccount();
  if (!account) throw new Error('signing account is not configured');
  return vi.spyOn(account, 'signTypedData');
}
beforeEach(async () => {
  vi.resetModules(); vi.resetAllMocks();
  vi.stubEnv('NEXT_PUBLIC_NETWORK_ENV', 'mainnet');
  vi.stubEnv('NEXT_PUBLIC_ENABLE_JPYC_ETHEREUM', 'true');
  vi.stubEnv('NEXT_PUBLIC_ENABLE_JPYC_AVALANCHE', 'true');
  vi.stubEnv('X402_NETWORK', 'base'); vi.stubEnv('X402_PAY_TO_ADDRESS', SELLER);
  vi.stubEnv('X402_FACILITATOR_URL', FAC); vi.stubEnv('X402_TEST_MODE', '');
  vi.stubEnv('X402_RECEIPT_SIGNING_KEY', '0x' + 'c3'.repeat(32));
  vi.stubEnv('KV_REST_API_URL', ''); vi.stubEnv('KV_REST_API_TOKEN', '');
  vi.stubEnv('UPSTASH_REDIS_REST_URL', ''); vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
  vi.stubGlobal('fetch', mocks.fetch);
  const live = await import('@/lib/jpyc/live');
  token = live.deploymentFor('polygon').address; event = live.TRANSFER_EVENT;
  route = await import('@/app/api/paid/usdc/jpyc/attest/route') as unknown as typeof route;
  mocks.receipt.mockResolvedValue(receipt()); mocks.latest.mockResolvedValue(110n);
  // 同じ高さの今の正規のブロックの hash は receipt のブロックと同じ (BLOCK_HASH)。
  mocks.block.mockImplementation(async ({ blockTag }) => ({ number: blockTag ? 105n : 100n, hash: BLOCK_HASH, timestamp: 1_750_000_000n }));
  mocks.fetch.mockImplementation(async (url) => {
    if (String(url).endsWith('/verify')) return Response.json({ isValid: true, payer: PAYER });
    if (String(url).endsWith('/settle')) return Response.json({ success: true, transaction: TX, network: 'base', payer: PAYER });
    throw new Error('Unexpected fetch');
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('JPYC attestation gate and RPC record', () => {
  it.each([false, null])('finality=%s stays unsigned and does not change the signed observation or settlement', async (finalized) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-24T00:00:00.000Z'));
    try {
      const baseline = await (await route.GET(request())).json();
      mocks.latest.mockResolvedValue(100n);
      mocks.block.mockImplementation(async ({ blockTag }) => {
        if (blockTag && finalized === null) throw new Error('unsupported finalized');
        return { number: blockTag ? 99n : 100n, timestamp: 1_750_000_000n };
      });
      const response = await route.GET(request());
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
      expect(body.finality.finalized).toBe(finalized);
      expect(body.blockNumber).toBe('100');
      expect(body.confirmations).toBe('1');
      expect(body.attestation).toEqual(baseline.attestation);
      expect(Object.keys(body.attestation.message)).toEqual(['chainId', 'txHash', 'blockNumber', 'transfersHash', 'issuedAt', 'licensee']);
      expect(body.verify.domain).toEqual({ name: 'OpenPay JPYC Payment Attestation', version: '1' });
      expect(mocks.fetch.mock.calls.map(([url]) => String(url))).toEqual([FAC + '/verify', FAC + '/settle', FAC + '/verify', FAC + '/settle']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['?chain=bad', '?chain=', '?tx=', '?tx=0x12', '?foo=1', '?chain=polygon&chain=polygon', `?tx=${TX}&tx=${TX}`])('400 before payment: %s', async (query) => {
    expect((await route.GET(request(query, 0))).status).toBe(400);
    expect(mocks.fetch).not.toHaveBeenCalled(); expect(mocks.receipt).not.toHaveBeenCalled();
  });
  it.each(['', '?chain=polygon', `?tx=${TX}`])('missing query produces 402, then paid 400: %s', async (query) => {
    const res = await route.GET(request(query, 0));
    expect(res.status).toBe(402);
    expect((await res.json()).accepts[0].maxAmountRequired).toBe('100000');
    const v2 = JSON.parse(Buffer.from(res.headers.get('PAYMENT-REQUIRED')!, 'base64').toString());
    expect(v2.accepts[0]).toMatchObject({ amount: '100000', network: 'eip155:8453' });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect((await route.GET(request(query))).status).toBe(400); onlyVerify();
    expect(mocks.receipt).not.toHaveBeenCalled();
  });
  for (const version of [1, 2] as const) {
    it.each(['missing', 'reverted', 'empty', 'rpc', 'block', 'latest'])(`v${version}: failure %s never settles`, async (kind) => {
      if (kind === 'missing') mocks.receipt.mockRejectedValue(new TransactionReceiptNotFoundError({ hash: TX }));
      if (kind === 'reverted') mocks.receipt.mockResolvedValue(receipt('reverted'));
      if (kind === 'empty') mocks.receipt.mockResolvedValue(receipt('success', [log(1n, 0, zeroAddress)]));
      if (kind === 'rpc') mocks.receipt.mockRejectedValue(new Error('rpc unavailable'));
      if (kind === 'block') mocks.block.mockRejectedValue(new Error('rpc unavailable'));
      if (kind === 'latest') mocks.latest.mockRejectedValue(new Error('rpc unavailable'));
      const res = await route.GET(request(undefined, version));
      expect(res.status).toBe(['rpc', 'block', 'latest'].includes(kind) ? 503 : 404);
      expect((await res.json()).error).toBe(kind === 'missing' ? 'tx_not_found' : ['reverted', 'empty'].includes(kind) ? 'no_jpyc_transfer' : 'rpc_unavailable');
      onlyVerify();
    });
    it(`v${version}: exact transfers, totals, signature and schema after verify before settle`, async () => {
      const res = await route.GET(request(undefined, version)); const body = await res.json();
      expect(res.status).toBe(200); expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
      expect(body.transfers).toEqual([1n * 10n ** 18n, 5n * 10n ** 17n].map((value, i) => ({ logIndex: i ? 4 : 2, from: zeroAddress, to: SELLER, value: value.toString(), valueJpyc: i ? '0.5' : '1' })));
      expect(body.totals).toEqual({ count: 2, valueJpyc: '1.5' });
      expect(body.confirmations).toBe('11'); expect(body.finality).toEqual({ finalized: true, method: 'finalized-tag', finalizedBlock: '105' });
      expect(body.licensee).toBe(getAddress(PAYER)); expect(body.attestation.message.licensee).toBe(body.licensee);
      const signing = await import('@/lib/jpyc/paymentAttestation');
      expect(body.attestation.message.transfersHash).toBe(signing.transfersHash(body.transfers));
      expect(await signing.verifyJpycPaymentAttestation(body.attestation.message, body.attestation.signature)).toEqual({ valid: true, signer: body.signer });
      expect(body.verify.domain).toEqual(signing.JPYC_PAYMENT_ATTESTATION_EIP712_DOMAIN);
      expect(body.verify.types).toEqual(signing.JPYC_PAYMENT_ATTESTATION_TYPES);
      expect(mocks.fetch.mock.calls.map(([url]) => String(url))).toEqual([FAC + '/verify', FAC + '/settle']);
      expect(mocks.receipt.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.fetch.mock.invocationCallOrder[0]);
      expect(mocks.block.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.fetch.mock.invocationCallOrder[1]);
      expect(res.headers.get('cache-control')).toBe('no-store');
    });
  }
  // 第 7 回レビュー E3: 署名付きの証明が商品なので、署名鍵が無い・不正なら課金しない (503 = settle しない)。
  it.each(['', '0xnothex'])('signing key %j: paid request is 503 signer_unavailable before any RPC read, never settles', async (key) => {
    vi.stubEnv('X402_RECEIPT_SIGNING_KEY', key); vi.resetModules();
    route = await import('@/app/api/paid/usdc/jpyc/attest/route') as unknown as typeof route;
    const res = await route.GET(request());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'signer_unavailable' });
    onlyVerify();
    expect(mocks.receipt).not.toHaveBeenCalled();
  });
  it('signing key missing: unpaid request still gets the 402 offer', async () => {
    vi.stubEnv('X402_RECEIPT_SIGNING_KEY', ''); vi.resetModules();
    route = await import('@/app/api/paid/usdc/jpyc/attest/route') as unknown as typeof route;
    const res = await route.GET(request(undefined, 0));
    expect(res.status).toBe(402);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('unknown payer uses null licensee and signs zero address', async () => {
    mocks.fetch.mockImplementation(async (url) => Response.json(String(url).endsWith('/verify') ? { isValid: true } : { success: true, transaction: TX, network: 'base' }));
    const body = await (await route.GET(request())).json();
    expect(body.licensee).toBeNull(); expect(body.attestation.message.licensee).toBe(zeroAddress);
  });
  it.each(['polygon', 'ethereum', 'kaia', 'avalanche'] as const)('finality for %s', async (slug) => {
    const live = await import('@/lib/jpyc/live');
    token = live.deploymentFor(slug).address; mocks.receipt.mockResolvedValue(receipt());
    mocks.block.mockImplementation(async ({ blockTag }) => {
      if (blockTag) throw new Error('unsupported finalized');
      return { timestamp: 1_750_000_000n };
    });
    const { readJpycPaymentRecord } = await import('@/lib/jpyc/paymentRecord');
    const result = await readJpycPaymentRecord(slug, TX);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') expect(result.record.finality).toEqual({ finalized: ['kaia', 'avalanche'].includes(slug) ? true : null, method: 'confirmations' });
  });
  // 確定の高さに届いていて、receipt のブロックが今の正規のブロックでないと読めたら、今のチェーンには無い取引として返す
  // (未採掘と同じ 404・課金も署名もしない)。以前は finalized: false をつけて署名し、課金していた。
  it.each([1, 2] as const)('v%i: receipt の高さの今の正規のブロックが別の hash (組み替えで外れた) なら 404 tx_not_found (署名しない・settle しない)', async (version) => {
    // 確定のブロック (高さ 105) は別の hash・receipt の hash で読むブロックは BLOCK_HASH・高さ 100 の今の正規のブロックは別の hash。
    mocks.block.mockImplementation(async ({ blockTag, blockNumber }) => ({
      number: blockTag ? 105n : 100n,
      hash: blockTag ? `0x${'ef'.repeat(32)}` : blockNumber === 100n ? `0x${'cd'.repeat(32)}` : BLOCK_HASH,
      timestamp: 1_750_000_000n,
    }));
    const sign = await spyOnAttestationSigning();
    const res = await route.GET(request(undefined, version));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'tx_not_found' });
    expect(sign).not.toHaveBeenCalled();
    onlyVerify();
  });
  it('組み替えで外れたと読めた receipt は記録を作らない (not_found)・同じ hash なら記録を作る', async () => {
    const { readJpycPaymentRecord } = await import('@/lib/jpyc/paymentRecord');
    mocks.block.mockImplementation(async ({ blockTag, blockNumber }) => ({
      number: blockTag ? 105n : 100n, hash: blockNumber === 100n ? `0x${'cd'.repeat(32)}` : BLOCK_HASH, timestamp: 1_750_000_000n,
    }));
    expect(await readJpycPaymentRecord('polygon', TX)).toEqual({ kind: 'not_found' });
    // 大文字と小文字だけ違う hash は同じブロック。
    mocks.block.mockImplementation(async ({ blockTag, blockNumber }) => ({
      number: blockTag ? 105n : 100n, hash: blockNumber === 100n ? BLOCK_HASH.toUpperCase().replace('0X', '0x') : BLOCK_HASH, timestamp: 1_750_000_000n,
    }));
    const same = await readJpycPaymentRecord('polygon', TX);
    expect(same.kind === 'ok' && same.record.finality).toEqual({ finalized: true, method: 'finalized-tag', finalizedBlock: '105' });
  });
  // 受け入れる限界: 確定の高さに届く前は、同じ高さの hash が違っても「外れた」とは決めない (今までどおり署名して課金する)。
  it('確定の高さに届いていなければ、hash が違っても今までどおり finalized: false で署名する', async () => {
    mocks.block.mockImplementation(async ({ blockTag, blockNumber }) => ({
      number: blockTag ? 99n : 100n, hash: blockNumber === 100n ? `0x${'cd'.repeat(32)}` : BLOCK_HASH, timestamp: 1_750_000_000n,
    }));
    const sign = await spyOnAttestationSigning();
    const res = await route.GET(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(body.finality).toEqual({ finalized: false, method: 'finalized-tag', finalizedBlock: '99' });
    expect(sign).toHaveBeenCalledOnce();
    expect(mocks.fetch.mock.calls.map(([url]) => String(url))).toEqual([FAC + '/verify', FAC + '/settle']);
  });
  // finalized タグを使わないチェーン (Kaia・Avalanche) は正規のブロックを読まないので、この判定の対象外。
  it.each(['kaia', 'avalanche'] as const)('%s は同じ高さの hash が違っても記録を作る (正規のブロックを読まない)', async (slug) => {
    const live = await import('@/lib/jpyc/live');
    token = live.deploymentFor(slug).address; mocks.receipt.mockResolvedValue(receipt());
    mocks.block.mockImplementation(async ({ blockTag, blockNumber }) => ({
      number: blockTag ? 105n : 100n, hash: blockNumber === 100n ? `0x${'cd'.repeat(32)}` : BLOCK_HASH, timestamp: 1_750_000_000n,
    }));
    const { readJpycPaymentRecord } = await import('@/lib/jpyc/paymentRecord');
    const result = await readJpycPaymentRecord(slug, TX);
    expect(result.kind === 'ok' && result.record.finality).toEqual({ finalized: true, method: 'confirmations' });
    expect(mocks.block).not.toHaveBeenCalledWith({ blockNumber: 100n });
  });
  // 遅れた node が返す latest は receipt の高さ (100) より低いことがある。確認数は負にしない (スキーマは 0 以上)。
  it.each([[98n, '0'], [99n, '0'], [100n, '1'], [110n, '11']] as const)('latest %s のとき confirmations は %s', async (latest, confirmations) => {
    mocks.latest.mockResolvedValue(latest);
    const res = await route.GET(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(body.confirmations).toBe(confirmations);
  });
  it.each([
    ['読めない', () => { throw new Error('block not found'); }],
    ['hash が 32 byte の形でない', () => ({ number: 100n, hash: '0x', timestamp: 1_750_000_000n })],
    ['hash が無い', () => ({ number: 100n, timestamp: 1_750_000_000n })],
  ])('今の正規のブロックが %s なら finalized: null (確定とも未確定とも言わない)', async (_label, canonicalBlock) => {
    mocks.block.mockImplementation(async ({ blockTag, blockNumber }) => {
      if (blockNumber === 100n) return canonicalBlock();
      return { number: blockTag ? 105n : 100n, hash: BLOCK_HASH, timestamp: 1_750_000_000n };
    });
    const body = await (await route.GET(request())).json();
    expect(body.finality).toEqual({ finalized: null, method: 'finalized-tag', finalizedBlock: '105' });
  });
  // settle の前に足す待ちの約束 (Codex): 確定の高さに届いていなければ正規のブロックを待たない・届いたときだけ最大 1 秒待つ。
  it('確定の高さに届いていなければ、正規のブロックが返らなくても待たない', async () => {
    vi.useFakeTimers();
    try {
      mocks.block.mockImplementation(({ blockTag, blockNumber }) => {
        if (blockNumber === 100n) return new Promise(() => {});
        return Promise.resolve({ number: blockTag ? 99n : 100n, hash: BLOCK_HASH, timestamp: 1_750_000_000n });
      });
      const { readJpycPaymentRecord } = await import('@/lib/jpyc/paymentRecord');
      let done = false;
      const pending = readJpycPaymentRecord('polygon', TX).then((result) => { done = true; return result; });
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
      const result = await pending;
      expect(result.kind === 'ok' && result.record.finality).toEqual({ finalized: false, method: 'finalized-tag', finalizedBlock: '99' });
    } finally {
      vi.useRealTimers();
    }
  });
  it('確定の高さに届いて正規のブロックが返らないときは、最大 1 秒だけ待って finalized: null', async () => {
    vi.useFakeTimers();
    try {
      mocks.block.mockImplementation(({ blockTag, blockNumber }) => {
        if (blockNumber === 100n) return new Promise(() => {});
        return Promise.resolve({ number: blockTag ? 105n : 100n, hash: BLOCK_HASH, timestamp: 1_750_000_000n });
      });
      const { readJpycPaymentRecord, CANONICAL_WAIT_MS } = await import('@/lib/jpyc/paymentRecord');
      expect(CANONICAL_WAIT_MS).toBe(1_000);
      let done = false;
      const pending = readJpycPaymentRecord('polygon', TX).then((result) => { done = true; return result; });
      await vi.advanceTimersByTimeAsync(CANONICAL_WAIT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      const result = await pending;
      expect(result.kind === 'ok' && result.record.finality).toEqual({ finalized: null, method: 'finalized-tag', finalizedBlock: '105' });
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['success', 'reverted'])('receipt (%s) のブロックの hash が壊れていれば rpc_error (503・settle しない)', async (status) => {
    mocks.receipt.mockResolvedValue({ ...receipt(status, status === 'success' ? undefined : []), blockHash: null });
    const res = await route.GET(request());
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('rpc_unavailable');
    onlyVerify();
  });
  it('1 秒は確定の高さが返ってから数える (確定の高さ 800 ms・正規のブロック 1,500 ms なら確定)', async () => {
    vi.useFakeTimers();
    try {
      mocks.block.mockImplementation(({ blockTag, blockNumber }) => {
        const block = { number: blockTag ? 105n : 100n, hash: BLOCK_HASH, timestamp: 1_750_000_000n };
        if (blockTag) return new Promise((resolve) => setTimeout(() => resolve(block), 800));
        if (blockNumber === 100n) return new Promise((resolve) => setTimeout(() => resolve(block), 1_500));
        return Promise.resolve(block);
      });
      const { readJpycPaymentRecord } = await import('@/lib/jpyc/paymentRecord');
      const pending = readJpycPaymentRecord('polygon', TX);
      await vi.advanceTimersByTimeAsync(1_500);
      const result = await pending;
      expect(result.kind === 'ok' && result.record.finality).toEqual({ finalized: true, method: 'finalized-tag', finalizedBlock: '105' });
    } finally {
      vi.useRealTimers();
    }
  });
  it('正規のブロックは確定の高さと同時に読む (settle の前の待ちを足さない・Codex)', async () => {
    let releaseFinalized!: () => void;
    const finalizedGate = new Promise<void>((resolve) => { releaseFinalized = resolve; });
    mocks.block.mockImplementation(async ({ blockTag }) => {
      if (blockTag) await finalizedGate;
      return { number: blockTag ? 105n : 100n, hash: BLOCK_HASH, timestamp: 1_750_000_000n };
    });
    const { readJpycPaymentRecord } = await import('@/lib/jpyc/paymentRecord');
    const pending = readJpycPaymentRecord('polygon', TX);
    // 確定の高さの応答を待っている間に、同じ高さの正規のブロックの読み取りが始まっている。
    await vi.waitFor(() => expect(mocks.block).toHaveBeenCalledWith({ blockNumber: 100n }));
    releaseFinalized();
    const result = await pending;
    expect(result.kind === 'ok' && result.record.finality).toEqual({ finalized: true, method: 'finalized-tag', finalizedBlock: '105' });
  });
  it('finalized block behind receipt reports false', async () => {
    mocks.block.mockResolvedValue({ number: 99n, timestamp: 1_750_000_000n });
    const body = await (await route.GET(request())).json();
    expect(body.finality).toEqual({ finalized: false, method: 'finalized-tag', finalizedBlock: '99' });
  });
});
