// x402 facilitator route の end-to-end テスト (/supported /verify /settle)。
// recover e2e (relay-jpyc-recover-e2e.test.ts) と同型: viem は createPublicClient のみ最小モック
// (forwarder 健全性 getBytecode/token/feeReceiver + balanceOf + authorizationState) し、署名 recover
// (recoverTypedDataAddress) は実物。顧客署名は privateKeyToAccount(...).signTypedData(...) で本物を作る
// (buildReceiveWithAuthorizationTypedData = hook/facilitator と同式)。submit/poll は selfHostRelayer を
// モックして success に倒す。Amoy(80002・testnet) を使い MAINNET_CHAINS の KV/gas-ceiling 前提を回避。

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { getAddress, type Hex } from 'viem';
import {
  buildReceiveWithAuthorizationTypedData,
  type ForwarderSettleParams,
} from '@/lib/relay/forwarderIntent';

const JPYC = 10n ** 18n;
const AMOY = 80002;
const JPYC_AMOY = getAddress('0x00000000000000000000000000000000000Ca11a');
const FORWARDER = getAddress('0x752b7aad0089286eb7b553d84d05233d80c9fcb4');
const FEE_RECEIVER = getAddress('0x428483d2bd5E9f0e9f8E9f8e9F8E9F8E9f8e9F8e');
const MERCHANT = getAddress('0x1234567890123456789012345678901234567890');
const TX_HASH = `0x${'ab'.repeat(32)}` as Hex;
const BIG_BALANCE = 1_000_000n * JPYC;
const RESERVATION_TOKEN = `x402r1_${'cd'.repeat(32)}`;

// pinnedUnavailable: revert のブロックに固定した読み取りだけが失敗する (そのブロックを持たない RPC ノード等・A-01)。
// pinnedReads: blockHash に固定した authorizationState の読み取りの引数 (A-01 の固定読み取りの確認用)。
const authorizationState = vi.hoisted(() => ({
  used: false,
  unavailable: false,
  pinnedUnavailable: false,
  pinnedReads: [] as Array<{ blockHash?: string; requireCanonical?: boolean }>,
}));
const REVERT_BLOCK_HASH = `0x${'5e'.repeat(32)}` as Hex;
const reservationState = vi.hoisted(() => ({
  reserved: false,
  consumed: false,
  reserve: vi.fn(),
  consume: vi.fn(),
  read: vi.fn(),
}));

const ledger = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/lib/x402/settleLedger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/x402/settleLedger')>()),
  recordSettleLedgerAfterResponse: ledger.record,
}));

vi.mock('@/lib/x402/facilitatorReservation', () => ({
  reserveFacilitatorPayment: reservationState.reserve,
  consumeFacilitatorPayment: reservationState.consume,
  readFacilitatorReservation: reservationState.read,
}));

// 残高/健全性/authState だけ stub: viem は importOriginal で実物を保ち (recoverTypedDataAddress は実物)、
// createPublicClient のみ差し替える。createWalletClient は実物 (selfHostIoFor が組むが submit はモック)。
vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    createPublicClient: () => ({
      getBytecode: async () => '0x60' as `0x${string}`,
      readContract: async (args: { functionName?: string; blockHash?: string; requireCanonical?: boolean }) => {
        if (args.functionName === 'token') return JPYC_AMOY;
        if (args.functionName === 'feeReceiver') return FEE_RECEIVER;
        if (args.functionName === 'authorizationState') {
          if (args.blockHash !== undefined) {
            authorizationState.pinnedReads.push({ blockHash: args.blockHash, requireCanonical: args.requireCanonical });
            if (authorizationState.pinnedUnavailable) throw new Error('header not found');
          }
          if (authorizationState.unavailable) throw new Error('rpc unavailable');
          return authorizationState.used;
        }
        return BIG_BALANCE; // balanceOf → 残高十分 (success/verify を通す)
      },
      // A-01: relay の tx が revert した後の固定読み取りが使う (revert の receipt のブロックと canonical の確認)。
      getTransactionReceipt: async () => ({
        status: 'reverted',
        blockNumber: 77n,
        blockHash: REVERT_BLOCK_HASH,
      }),
      getBlock: async () => ({ hash: REVERT_BLOCK_HASH }),
      getBalance: async () => 10n ** 18n,
      estimateGas: async () => 21000n,
      getTransactionCount: async () => 0,
      waitForTransactionReceipt: async () => ({
        status: 'success',
        transactionHash: TX_HASH,
      }),
      sendRawTransaction: async () => TX_HASH,
    }),
  };
});
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// submit/poll は success に倒す (selfHostIoFor が組む io は submitSelfHost モックが無視する)。
vi.mock('@/lib/relay/selfHostRelayer', () => ({
  submitSelfHost: vi.fn(async () => ({ taskId: TX_HASH })),
  pollSelfHost: vi.fn(async () => ({ state: 'success', txHash: TX_HASH })),
  RELAYER_RECEIPT_TIMEOUT_MS: 1000,
}));

const CUSTOMER_PK = `0x${'a1'.repeat(32)}` as Hex;
const RELAYER_PK = `0x${'11'.repeat(32)}` as Hex;
const WRONG_PK = `0x${'b2'.repeat(32)}` as Hex;
const customerAccount = privateKeyToAccount(CUSTOMER_PK);
const wrongAccount = privateKeyToAccount(WRONG_PK);
const CUSTOMER = getAddress(customerAccount.address);
const RECEIPT_PK = `0x${'c3'.repeat(32)}` as Hex;
const RECEIPT_SIGNER = getAddress(privateKeyToAccount(RECEIPT_PK).address);

async function signReceive(
  params: ForwarderSettleParams,
  signer = customerAccount,
): Promise<Hex> {
  const typed = buildReceiveWithAuthorizationTypedData(
    params,
    AMOY,
    JPYC_AMOY,
    FORWARDER,
  );
  return signer.signTypedData({
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
  });
}

type Handlers = {
  supported: () => Promise<Response>;
  verify: (req: Request) => Promise<Response>;
  settle: (req: Request) => Promise<Response>;
  verifyReceipt: (req: Request) => Promise<Response>;
};

async function loadFacilitator(opts?: {
  flag?: string;
  relayerKey?: string;
  forwarder?: string; // '' で forwarder 未設定 (not-ready 枝の検証用)
}): Promise<Handlers> {
  authorizationState.used = false;
  authorizationState.unavailable = false;
  authorizationState.pinnedUnavailable = false;
  authorizationState.pinnedReads = [];
  reservationState.reserved = false;
  reservationState.consumed = false;
  reservationState.reserve.mockReset();
  reservationState.reserve.mockImplementation(async () => {
    if (reservationState.reserved || reservationState.consumed) {
      return { ok: false, reason: 'authorization_reserved' };
    }
    reservationState.reserved = true;
    return { ok: true, token: RESERVATION_TOKEN };
  });
  // 既定: この模擬の予約は 1 つの resource しか持たないので、前からある予約は「同じ resource」か「無い」。
  reservationState.read.mockReset();
  reservationState.read.mockImplementation(async () =>
    reservationState.reserved || reservationState.consumed
      ? 'same_resource'
      : 'missing',
  );
  reservationState.consume.mockReset();
  reservationState.consume.mockImplementation(
    async ({ reservationToken }: { reservationToken?: unknown }) => {
      if (!reservationState.reserved) {
        if (reservationState.consumed) return { status: 'replay' };
        return { status: 'missing' };
      }
      if (
        reservationToken !== undefined &&
        reservationToken !== RESERVATION_TOKEN
      ) {
        return { status: 'invalid' };
      }
      reservationState.reserved = false;
      reservationState.consumed = true;
      return { status: 'consumed' };
    },
  );
  vi.stubEnv(
    'NEXT_PUBLIC_ENABLE_X402_FACILITATOR',
    opts?.flag === undefined ? '1' : opts.flag,
  );
  vi.stubEnv('RELAYER_PRIVATE_KEY', opts?.relayerKey ?? RELAYER_PK);
  vi.stubEnv('NEXT_PUBLIC_JPYC_FORWARDER_AMOY', opts?.forwarder ?? FORWARDER);
  vi.stubEnv('NEXT_PUBLIC_FEE_RECEIVER_ADDRESS', FEE_RECEIVER);
  vi.stubEnv('NEXT_PUBLIC_ENABLE_USAGE_FEE', '');
  vi.stubEnv('NEXT_PUBLIC_JPYC_TESTNET_ADDRESS', JPYC_AMOY);
  vi.stubEnv('X402_FEE_BPS', '100'); // 1%
  vi.stubEnv('X402_FEE_FLOOR_JPYC', '2'); // 2 JPYC floor
  vi.stubEnv('X402_RECEIPT_SIGNING_KEY', RECEIPT_PK); // receipt 署名鍵
  vi.resetModules();
  // 自己検証: route が解決する JPYC アドレスが署名 domain と一致 (ずれると署名検証が通らず LARP)。
  const { resolveDeployment } = await import('@/lib/tokens');
  const resolved = resolveDeployment('jpyc', AMOY);
  if (!resolved || getAddress(resolved.address) !== JPYC_AMOY) {
    throw new Error(`JPYC address drift: ${resolved?.address} != ${JPYC_AMOY}`);
  }
  const supported = await import('@/app/api/facilitator/supported/route');
  const verify = await import('@/app/api/facilitator/verify/route');
  const settle = await import('@/app/api/facilitator/settle/route');
  const verifyReceipt = await import(
    '@/app/api/facilitator/verify-receipt/route'
  );
  return {
    supported: supported.GET as () => Promise<Response>,
    verify: verify.POST as (req: Request) => Promise<Response>,
    settle: settle.POST as (req: Request) => Promise<Response>,
    verifyReceipt: verifyReceipt.POST as (req: Request) => Promise<Response>,
  };
}

function reqOf(url: string, body: Record<string, unknown>): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// C6: limiter に渡す IP は clientIp (lib/net/ipHash) 経由で取る。checkReadRateLimit を
// 差し替えてキーだけ捕まえる (許可は true 固定なので route 本体の分岐には影響しない)。
const IP_PRECEDENCE_HEADERS = {
  'content-type': 'application/json',
  'x-vercel-forwarded-for': '198.51.100.7',
  'x-forwarded-for': '203.0.113.9',
} as const;

async function captureRateLimitKey(
  run: (handlers: Handlers) => Promise<unknown>,
): Promise<string> {
  const keys: string[] = [];
  vi.doMock('@/lib/relay/relayGuards', async (importOriginal) => {
    const actual =
      await importOriginal<typeof import('@/lib/relay/relayGuards')>();
    return {
      ...actual,
      checkReadRateLimit: async (key: string) => {
        keys.push(key);
        return true;
      },
    };
  });
  try {
    await run(await loadFacilitator());
  } finally {
    vi.doUnmock('@/lib/relay/relayGuards');
  }
  return keys[0] ?? '';
}

function facilitatorBody(
  params: ForwarderSettleParams,
  signature: Hex,
  network = 'eip155:80002',
): Record<string, unknown> {
  return {
    x402Version: 1,
    paymentPayload: {
      x402Version: 1,
      scheme: 'exact',
      network,
      payload: {
        signature,
        authorization: {
          from: params.from,
          validAfter: params.validAfter.toString(),
          validBefore: params.validBefore.toString(),
          intentSalt: params.intentSalt,
        },
      },
    },
    paymentRequirements: {
      scheme: 'exact',
      network,
      maxAmountRequired: (params.merchantValue + params.feeValue).toString(),
      resource: 'https://api.example.jp/paid/translate',
      description: 'test',
      mimeType: '',
      payTo: FORWARDER,
      maxTimeoutSeconds: 600,
      asset: JPYC_AMOY,
      extra: {
        name: 'JPY Coin',
        version: '1',
        decimals: 18,
        assetTransferMethod: 'eip3009',
        openpay: {
          mode: 'forwarder-split',
          forwarder: FORWARDER,
          merchant: params.merchant,
          merchantValue: params.merchantValue.toString(),
          feeReceiver: params.feeReceiver,
          feeValue: params.feeValue.toString(),
          commitVersion: `0x${'00'.repeat(32)}`,
        },
      },
    },
  };
}

const validBefore = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const SALT = `0x${'22'.repeat(32)}` as Hex;

// merchantValue=1000 JPYC → x402FeeValue = max(2, 1%×1000=10) = 10 JPYC。
function goodParams(feeValueOverride?: bigint): ForwarderSettleParams {
  return {
    from: CUSTOMER,
    merchant: MERCHANT,
    merchantValue: 1000n * JPYC,
    feeReceiver: FEE_RECEIVER,
    feeValue: feeValueOverride ?? 10n * JPYC,
    validAfter: 0n,
    validBefore: validBefore(),
    intentSalt: SALT,
  };
}

afterAll(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('x402 facilitator /supported', () => {
  it('flag OFF → 404 (完全 inert)', async () => {
    const { supported } = await loadFacilitator({ flag: '' });
    const res = await supported();
    expect(res.status).toBe(404);
  });

  it('flag ON → kinds に JPYC exact / eip155:80002 / forwarder 分割記述子', async () => {
    const { supported } = await loadFacilitator();
    const res = await supported();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      x402Version: number;
      receiptSigner: string;
      kinds: Array<{
        scheme: string;
        network: string;
        asset: string;
        extra: {
          assetTransferMethod: string;
          feeModel: { bps: number };
          openpay: { forwarder: string; feeReceiver: string };
        };
      }>;
    };
    expect(body.kinds).toHaveLength(1);
    const k = body.kinds[0];
    expect(k.scheme).toBe('exact');
    expect(k.network).toBe('eip155:80002');
    expect(getAddress(k.asset)).toBe(JPYC_AMOY);
    expect(k.extra.assetTransferMethod).toBe('eip3009');
    expect(k.extra.feeModel.bps).toBe(100);
    expect(getAddress(k.extra.openpay.forwarder)).toBe(FORWARDER);
    expect(getAddress(k.extra.openpay.feeReceiver)).toBe(FEE_RECEIVER);
    // 受領証明の公開 signer (オフライン検証の期待値)。
    expect(getAddress(body.receiptSigner)).toBe(RECEIPT_SIGNER);
  });
});

describe('x402 facilitator /verify', () => {
  it('flag OFF → 404', async () => {
    const { verify } = await loadFacilitator({ flag: '' });
    const res = await verify(reqOf('http://x/verify', {}));
    expect(res.status).toBe(404);
  });

  it('正しい署名 + 正しい fee + 残高十分 → isValid:true + payer', async () => {
    const { verify } = await loadFacilitator();
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await verify(reqOf('http://x/verify', facilitatorBody(params, sig)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      isValid: true,
      payer: CUSTOMER,
      reservationToken: RESERVATION_TOKEN,
    });
  });

  it('limiter キーの IP は x-vercel-forwarded-for が x-forwarded-for に優先する', async () => {
    const key = await captureRateLimitKey(({ verify }) =>
      verify(
        new Request('http://x/verify', {
          method: 'POST',
          headers: IP_PRECEDENCE_HEADERS,
          body: '{}',
        }),
      ),
    );
    expect(key).toBe('x402verify:198.51.100.0/24');
  });

  it('authorizationState を追加の verify 必須条件にしない', async () => {
    const { verify } = await loadFacilitator();
    authorizationState.used = true;
    authorizationState.unavailable = true;
    const params = goodParams();
    const sig = await signReceive(params);

    const res = await verify(reqOf('http://x/verify', facilitatorBody(params, sig)));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      isValid: true,
      payer: CUSTOMER,
      reservationToken: RESERVATION_TOKEN,
    });
    expect(reservationState.reserve).toHaveBeenCalledOnce();
  });

  it('同一 authorization の予約競合でも従来の verify 成功を保つ', async () => {
    const { verify } = await loadFacilitator();
    const params = goodParams();
    const body = facilitatorBody(params, await signReceive(params));

    const first = await verify(reqOf('http://x/verify', body));
    const duplicate = await verify(reqOf('http://x/verify', body));

    expect(await first.json()).toMatchObject({
      isValid: true,
      reservationToken: RESERVATION_TOKEN,
    });
    expect(await duplicate.json()).toEqual({
      isValid: true,
      payer: CUSTOMER,
    });
  });

  it('予約 KV 障害でも従来の verify 成功を保つ', async () => {
    const { verify } = await loadFacilitator();
    reservationState.reserve.mockResolvedValueOnce({
      ok: false,
      reason: 'reservation_unavailable',
    });
    const params = goodParams();
    const sig = await signReceive(params);

    const res = await verify(reqOf('http://x/verify', facilitatorBody(params, sig)));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      isValid: true,
      payer: CUSTOMER,
    });
  });

  it('予約処理が throw しても従来の verify 成功を保つ', async () => {
    const { verify } = await loadFacilitator();
    reservationState.reserve.mockRejectedValueOnce(new Error('KV offline'));
    const params = goodParams();
    const sig = await signReceive(params);

    const res = await verify(reqOf('http://x/verify', facilitatorBody(params, sig)));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      isValid: true,
      payer: CUSTOMER,
    });
  });

  it('期限余裕は現在時刻の端数秒を切り上げて予約する', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_500);
    try {
      const { verify } = await loadFacilitator();
      const params = goodParams();
      const sig = await signReceive(params);

      const res = await verify(
        reqOf('http://x/verify', facilitatorBody(params, sig)),
      );

      expect(res.status).toBe(200);
      expect(reservationState.reserve).toHaveBeenCalledWith(
        expect.objectContaining({ nowSec: 1_700_000_001 }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('誤った fee (5 JPYC) → isValid:false fee_value_mismatch (server 権威)', async () => {
    const { verify } = await loadFacilitator();
    const params = goodParams(5n * JPYC); // expected は 10 JPYC
    const sig = await signReceive(params);
    const res = await verify(reqOf('http://x/verify', facilitatorBody(params, sig)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      isValid: false,
      invalidReason: 'fee_value_mismatch',
      payer: CUSTOMER,
    });
  });

  it('別鍵で署名 → isValid:false signature_mismatch (実 recover が走る)', async () => {
    const { verify } = await loadFacilitator();
    const params = goodParams();
    const sig = await signReceive(params, wrongAccount);
    const res = await verify(reqOf('http://x/verify', facilitatorBody(params, sig)));
    expect(await res.json()).toEqual({
      isValid: false,
      invalidReason: 'signature_mismatch',
      payer: CUSTOMER,
    });
  });

  it('対象外 network → isValid:false unsupported_network', async () => {
    const { verify } = await loadFacilitator();
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await verify(
      reqOf('http://x/verify', facilitatorBody(params, sig, 'eip155:1')),
    );
    expect(await res.json()).toMatchObject({
      isValid: false,
      invalidReason: 'unsupported_network',
    });
  });

  it('不正 JSON → 400 invalid_json', async () => {
    const { verify } = await loadFacilitator();
    const bad = new Request('http://x/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    const res = await verify(bad);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ isValid: false, invalidReason: 'invalid_json' });
  });

  it('facilitator 未準備 (forwarder 未設定) → 503 forwarder_unconfigured', async () => {
    const { verify } = await loadFacilitator({ forwarder: '' });
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await verify(reqOf('http://x/verify', facilitatorBody(params, sig)));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      isValid: false,
      invalidReason: 'forwarder_unconfigured',
    });
  });
});

// 自分で予約を作れなかった verify は、同じ authorization に前からある予約を読む。別の resource の予約だと
// 読めたときだけ isValid:false (settle が必ず reservation_invalid で断る組)。ほかは従来どおり isValid:true。
describe('x402 facilitator /verify: 前からある予約との照合', () => {
  type ReserveReason =
    | 'authorization_reserved'
    | 'insufficient_validity_window'
    | 'invalid_reservation';
  const NOT_RESERVED: ReserveReason[] = [
    'authorization_reserved',
    'insufficient_validity_window',
    'invalid_reservation',
  ];

  async function verifyWith(
    reserve: () => Promise<unknown>,
    read: () => Promise<unknown>,
  ): Promise<{ status: number; body: unknown; raw: Record<string, unknown> }> {
    const { verify } = await loadFacilitator();
    reservationState.reserve.mockImplementationOnce(reserve);
    reservationState.read.mockImplementationOnce(read);
    const params = goodParams();
    const raw = facilitatorBody(params, await signReceive(params));
    const res = await verify(reqOf('http://x/verify', raw));
    return { status: res.status, body: await res.json(), raw };
  }

  it.each(NOT_RESERVED)(
    '%s + 別の resource の予約 → 200 isValid:false reservation_invalid (token なし)',
    async (reason) => {
      const { status, body, raw } = await verifyWith(
        async () => ({ ok: false, reason }),
        async () => 'other_resource',
      );

      expect(status).toBe(200);
      expect(body).toEqual({
        isValid: false,
        invalidReason: 'reservation_invalid',
        payer: CUSTOMER,
      });
      // 読む相手は、予約を作ろうとしたのと同じ authorization (chainId / from / nonce) と同じ本文。
      expect(reservationState.read).toHaveBeenCalledOnce();
      const reserveInput = reservationState.reserve.mock.calls[0][0] as {
        chainId: number;
        from: string;
        nonce: string;
      };
      expect(reservationState.read.mock.calls[0]).toEqual([
        {
          raw,
          chainId: AMOY,
          from: CUSTOMER,
          nonce: reserveInput.nonce,
        },
      ]);
      expect(reserveInput).toMatchObject({ chainId: AMOY, from: CUSTOMER });
    },
  );

  it.each(
    NOT_RESERVED.flatMap((reason) =>
      (['same_resource', 'missing', 'invalid_record', 'unavailable'] as const).map(
        (existing) => [reason, existing] as const,
      ),
    ),
  )('%s + 前からある予約が %s → 従来どおり isValid:true (token なし)', async (reason, existing) => {
    const { status, body } = await verifyWith(
      async () => ({ ok: false, reason }),
      async () => existing,
    );

    expect(status).toBe(200);
    expect(body).toEqual({ isValid: true, payer: CUSTOMER });
    expect(reservationState.read).toHaveBeenCalledOnce();
  });

  it.each(NOT_RESERVED)(
    '%s で予約の読み取りが throw しても従来どおり isValid:true',
    async (reason) => {
      const { status, body } = await verifyWith(
        async () => ({ ok: false, reason }),
        async () => {
          throw new Error('KV offline');
        },
      );

      expect(status).toBe(200);
      expect(body).toEqual({ isValid: true, payer: CUSTOMER });
    },
  );

  it('予約 KV 障害 (reservation_unavailable) では読まない (別の resource の予約があっても従来どおり)', async () => {
    const { status, body } = await verifyWith(
      async () => ({ ok: false, reason: 'reservation_unavailable' }),
      async () => 'other_resource',
    );

    expect(status).toBe(200);
    expect(body).toEqual({ isValid: true, payer: CUSTOMER });
    expect(reservationState.read).not.toHaveBeenCalled();
  });

  it('予約処理が throw したときは読まない', async () => {
    const { status, body } = await verifyWith(
      async () => {
        throw new Error('KV offline');
      },
      async () => 'other_resource',
    );

    expect(status).toBe(200);
    expect(body).toEqual({ isValid: true, payer: CUSTOMER });
    expect(reservationState.read).not.toHaveBeenCalled();
  });

  it('自分で予約を作れた verify は読まない (token つきの従来の応答)', async () => {
    const { verify } = await loadFacilitator();
    reservationState.read.mockResolvedValue('other_resource');
    const params = goodParams();
    const res = await verify(
      reqOf('http://x/verify', facilitatorBody(params, await signReceive(params))),
    );

    expect(await res.json()).toEqual({
      isValid: true,
      payer: CUSTOMER,
      reservationToken: RESERVATION_TOKEN,
    });
    expect(reservationState.read).not.toHaveBeenCalled();
  });

  it('署名の検証で落ちた要求は予約も読み取りもしない (理由は従来どおり)', async () => {
    const { verify } = await loadFacilitator();
    reservationState.read.mockResolvedValue('other_resource');
    const params = goodParams();
    const res = await verify(
      reqOf(
        'http://x/verify',
        facilitatorBody(params, await signReceive(params, wrongAccount)),
      ),
    );

    expect(await res.json()).toEqual({
      isValid: false,
      invalidReason: 'signature_mismatch',
      payer: CUSTOMER,
    });
    expect(reservationState.reserve).not.toHaveBeenCalled();
    expect(reservationState.read).not.toHaveBeenCalled();
  });

  // 既存の「同一 authorization の予約競合でも従来の verify 成功を保つ」と同じ流れを、読み取りの回数まで確かめる。
  it('同じ resource の 2 回目の verify は 1 回だけ読み、token なしの isValid:true', async () => {
    const { verify } = await loadFacilitator();
    const params = goodParams();
    const body = facilitatorBody(params, await signReceive(params));

    await verify(reqOf('http://x/verify', body));
    const duplicate = await verify(reqOf('http://x/verify', body));

    expect(await duplicate.json()).toEqual({ isValid: true, payer: CUSTOMER });
    expect(reservationState.read).toHaveBeenCalledOnce();
  });
});

describe('x402 facilitator /settle', () => {
  it('flag OFF → 404', async () => {
    const { settle } = await loadFacilitator({ flag: '' });
    const res = await settle(reqOf('http://x/settle', {}));
    expect(res.status).toBe(404);
  });

  it('relayer 鍵なし (PROVIDER!=self-host) → 503 relay_not_configured', async () => {
    const { settle } = await loadFacilitator({ relayerKey: '' });
    const res = await settle(reqOf('http://x/settle', {}));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      success: false,
      errorReason: 'relay_not_configured',
    });
  });

  it('不正 JSON → 400 invalid_json', async () => {
    const { settle } = await loadFacilitator();
    const bad = new Request('http://x/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    const res = await settle(bad);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, errorReason: 'invalid_json' });
  });

  it('巨大ボディ (>4KB) → 413 payload_too_large', async () => {
    const { settle } = await loadFacilitator();
    const big = new Request('http://x/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(5000) }), // MAX_BODY_BYTES=4096 超
    });
    const res = await settle(big);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ success: false, errorReason: 'payload_too_large' });
  });

  it('正しい署名 + 正しい fee → success + receipt 発行 → verify-receipt が valid', async () => {
    const { settle, verifyReceipt } = await loadFacilitator();
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      transaction: string;
      network: string;
      payer: string;
      receipt: {
        signature: string;
        amount: string;
        fee: string;
        payTo: string;
        txHash: string;
      } | null;
    };
    expect(body.success).toBe(true);
    expect(body.transaction).toBe(TX_HASH);
    expect(body.network).toBe('eip155:80002');
    expect(body.payer).toBe(CUSTOMER);
    // 受領証明: seller=表示額(1000)・手数料(10)・実 seller・on-chain tx を束ねて署名。
    expect(body.receipt).not.toBeNull();
    expect(body.receipt!.amount).toBe((1000n * JPYC).toString());
    expect(body.receipt!.fee).toBe((10n * JPYC).toString());
    expect(getAddress(body.receipt!.payTo)).toBe(MERCHANT);
    expect(body.receipt!.txHash).toBe(TX_HASH);
    expect(body.receipt!.signature).toBeTruthy();
    // round-trip: 発行された receipt を verify-receipt が valid と判定 (signer = 公開 facilitator signer)。
    const vr = await verifyReceipt(
      reqOf('http://x/verify-receipt', {
        receipt: body.receipt,
        signature: body.receipt!.signature,
      }),
    );
    expect(await vr.json()).toEqual({ valid: true, signer: RECEIPT_SIGNER });
    // 運営台帳: JPYC 表示単位 (1000 / 手数料 10)・payTo=merchant・要求の resource を写す。
    expect(ledger.record).toHaveBeenCalledTimes(1);
    expect(ledger.record.mock.calls[0][0]).toMatchObject({
      source: 'jpyc-facilitator',
      network: 'eip155:80002',
      payer: CUSTOMER,
      payTo: MERCHANT,
      amount: '1000',
      fee: '10',
      asset: 'JPYC',
      tx: TX_HASH,
    });
  });

  it('同じ token の consumed tombstone を既存 settle 冪等処理へ replay する', async () => {
    const { verify, settle } = await loadFacilitator();
    const params = goodParams();
    const body = facilitatorBody(params, await signReceive(params));
    const verified = (await (
      await verify(reqOf('http://x/verify', body))
    ).json()) as { reservationToken: string };
    const reservedBody = {
      ...body,
      reservationToken: verified.reservationToken,
    };

    const first = await settle(reqOf('http://x/settle', reservedBody));
    authorizationState.used = true;
    const replay = await settle(reqOf('http://x/settle', reservedBody));

    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ success: true });
    expect(replay.status).toBe(202);
    expect(await replay.json()).toMatchObject({
      success: false,
      errorReason: 'pending',
    });
    expect(reservationState.consume).toHaveBeenCalledTimes(2);
  });

  it('同じ token は確実な pre-broadcast 失敗後に再 settle できる', async () => {
    const { verify, settle } = await loadFacilitator();
    const relayer = await import('@/lib/relay/selfHostRelayer');
    (relayer.submitSelfHost as unknown as Mock).mockRejectedValueOnce(
      new Error('rpc down before broadcast'),
    );
    const params = goodParams();
    const body = facilitatorBody(params, await signReceive(params));
    const verified = (await (
      await verify(reqOf('http://x/verify', body))
    ).json()) as { reservationToken: string };
    const reservedBody = {
      ...body,
      reservationToken: verified.reservationToken,
    };

    const failed = await settle(reqOf('http://x/settle', reservedBody));
    const retried = await settle(reqOf('http://x/settle', reservedBody));

    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({
      success: false,
      errorReason: 'relay_error',
    });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ success: true });
  });

  it('同じ payment でも別 token は reservation_invalid で拒否する', async () => {
    const { verify, settle } = await loadFacilitator();
    const params = goodParams();
    const body = facilitatorBody(params, await signReceive(params));
    await verify(reqOf('http://x/verify', body));

    const res = await settle(
      reqOf('http://x/settle', {
        ...body,
        reservationToken: `x402r1_${'ef'.repeat(32)}`,
      }),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      success: false,
      errorReason: 'reservation_invalid',
    });
  });

  it('公開済み旧 client の token 無し settle も同一予約を consume できる', async () => {
    const { verify, settle } = await loadFacilitator();
    const params = goodParams();
    const body = facilitatorBody(params, await signReceive(params));
    const verified = await verify(reqOf('http://x/verify', body));
    expect(verified.status).toBe(200);

    const settled = await settle(reqOf('http://x/settle', body));

    expect(settled.status).toBe(200);
    expect(await settled.json()).toMatchObject({ success: true });
    expect(reservationState.consume).toHaveBeenCalledWith(
      expect.objectContaining({ reservationToken: undefined }),
    );
  });

  it('予約のない token 無し直接 settle も従来の core へ進める', async () => {
    const { settle } = await loadFacilitator();
    const params = goodParams();
    const body = facilitatorBody(params, await signReceive(params));

    const res = await settle(reqOf('http://x/settle', body));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true });
    expect(reservationState.consume).toHaveBeenCalledOnce();
  });

  it('予約 consume の KV 障害でも従来の core へ進める', async () => {
    const { settle } = await loadFacilitator();
    const relayer = await import('@/lib/relay/selfHostRelayer');
    const submit = relayer.submitSelfHost as unknown as Mock;
    const callsBefore = submit.mock.calls.length;
    reservationState.consume.mockResolvedValueOnce({ status: 'unavailable' });
    const params = goodParams();
    const body = {
      ...facilitatorBody(params, await signReceive(params)),
      reservationToken: RESERVATION_TOKEN,
    };

    const res = await settle(reqOf('http://x/settle', body));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true });
    expect(submit).toHaveBeenCalledTimes(callsBefore + 1);
  });

  it('予約 consume が throw しても従来の core へ進める', async () => {
    const { settle } = await loadFacilitator();
    reservationState.consume.mockRejectedValueOnce(new Error('KV offline'));
    const params = goodParams();
    const body = facilitatorBody(params, await signReceive(params));

    const res = await settle(reqOf('http://x/settle', body));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true });
  });

  it('誤った fee → 400 fee_value_mismatch (改竄 requirements は broadcast しない)', async () => {
    const { settle } = await loadFacilitator();
    const params = goodParams(5n * JPYC);
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      success: false,
      errorReason: 'fee_value_mismatch',
    });
  });

  // fund-safety (server 権威・最重要): 悪意の resource-server が requirements.extra.openpay.feeReceiver を
  // 攻撃者アドレスにし、買い手がその上に **本物の署名** をしても、facilitator は params.feeReceiver !==
  // server の feeReceiver で broadcast 前に拒否する (手数料 1% は攻撃者へ流れない)。署名は有効でも settle
  // されないので買い手資金は安全。
  it('改竄 feeReceiver (攻撃者) + 実署名 → 400 fee_receiver_mismatch (broadcast しない)', async () => {
    const { settle } = await loadFacilitator();
    const ATTACKER = getAddress('0x9999999999999999999999999999999999999999');
    const params = { ...goodParams(), feeReceiver: ATTACKER };
    const sig = await signReceive(params); // 攻撃者 feeReceiver を含む split の上に本物で署名
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      success: false,
      errorReason: 'fee_receiver_mismatch',
    });
  });

  it('構造不正ボディ → 400 invalid_body (broadcast しない)', async () => {
    const { settle } = await loadFacilitator();
    const res = await settle(reqOf('http://x/settle', { paymentPayload: 'nope' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, errorReason: 'invalid_body' });
  });

  it('facilitator 未準備 (forwarder 未設定) → 503 forwarder_unconfigured', async () => {
    const { settle } = await loadFacilitator({ forwarder: '' });
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      success: false,
      errorReason: 'forwarder_unconfigured',
    });
  });

  // on-chain 確定が revert: broadcast 済 tx を添えて success:false (再送不可) を 200 で返す。
  it('settle が reverted → 200 success:false errorReason:reverted + transaction', async () => {
    const { settle } = await loadFacilitator();
    const relayer = await import('@/lib/relay/selfHostRelayer');
    (relayer.pollSelfHost as unknown as Mock).mockResolvedValueOnce({
      state: 'reverted',
      txHash: TX_HASH,
    });
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: false,
      errorReason: 'reverted',
      transaction: TX_HASH,
      network: 'eip155:80002',
      payer: CUSTOMER,
    });
    // A-01: 200 reverted を返すのは、revert のブロックに固定して「未使用」と読めたときだけ。
    expect(authorizationState.pinnedReads).toEqual([{ blockHash: REVERT_BLOCK_HASH, requireCanonical: true }]);
  });

  // 第 8 回レビュー A-01 (x402 wire の応答が変わる条件): relay の tx が revert したとき、200 reverted は買い手に
  // 「別の署名で払い直してよい」と伝える。revert のブロックに固定して「未使用」と読めたときだけ 200 reverted (従来)、
  // 使用済み (mempool から写した settle の前走り等で支払いは成立)・固定して読めないときは 202 errorReason:'pending'
  // (transaction なし) にする。
  it('settle が reverted でも authorization が別の tx で使用済み → 202 errorReason:pending・transaction:null', async () => {
    const { settle } = await loadFacilitator();
    const relayer = await import('@/lib/relay/selfHostRelayer');
    (relayer.pollSelfHost as unknown as Mock).mockImplementationOnce(async () => {
      // relay の tx が revert した時点で、同じ authorization は別の tx が実行済み。
      authorizationState.used = true;
      return { state: 'reverted', txHash: TX_HASH };
    });
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      success: false,
      errorReason: 'pending',
      transaction: null,
      network: 'eip155:80002',
      payer: CUSTOMER,
    });
    expect(ledger.record).not.toHaveBeenCalled();
    // revert のブロックに固定して読んでいる (latest の読み取りではない)。
    expect(authorizationState.pinnedReads).toEqual([{ blockHash: REVERT_BLOCK_HASH, requireCanonical: true }]);
  });

  it('settle が reverted で固定した再確認の読み取りが失敗 → 202 errorReason:pending (分からないは払い直してよいではない)', async () => {
    const { settle } = await loadFacilitator();
    const relayer = await import('@/lib/relay/selfHostRelayer');
    const { logger } = await import('@/lib/logger');
    (relayer.pollSelfHost as unknown as Mock).mockImplementationOnce(async () => {
      authorizationState.pinnedUnavailable = true;
      return { state: 'reverted', txHash: TX_HASH };
    });
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      success: false,
      errorReason: 'pending',
      transaction: null,
      network: 'eip155:80002',
      payer: CUSTOMER,
    });
    expect(logger.warn).toHaveBeenCalledWith('relay.forwarder.revert_recheck_unavailable', {
      chainId: AMOY,
      txHash: TX_HASH,
      error: expect.any(Error),
    });
  });

  // broadcast 済だが未確定 → 202 (client は再送してはならない = 二重支払い防止)。
  it('settle が pending → 202 success:false errorReason:pending', async () => {
    const { settle } = await loadFacilitator();
    const relayer = await import('@/lib/relay/selfHostRelayer');
    (relayer.pollSelfHost as unknown as Mock).mockResolvedValueOnce({
      state: 'pending',
      txHash: TX_HASH,
    });
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      success: false,
      errorReason: 'pending',
      transaction: TX_HASH,
    });
  });

  // poll が確実な失敗 (未送信) → 502 relay_error。
  it('settle の poll が error → 502 relay_error', async () => {
    const { settle } = await loadFacilitator();
    const relayer = await import('@/lib/relay/selfHostRelayer');
    (relayer.pollSelfHost as unknown as Mock).mockResolvedValueOnce({
      state: 'error',
      detail: 'rpc_unavailable',
    });
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ success: false, errorReason: 'relay_error' });
  });

  // submit (broadcast) 自体が throw → broadcast 前失敗 → 502 relay_error。
  it('settle の submit が throw → 502 relay_error (broadcast 前失敗)', async () => {
    const { settle } = await loadFacilitator();
    const relayer = await import('@/lib/relay/selfHostRelayer');
    (relayer.submitSelfHost as unknown as Mock).mockRejectedValueOnce(
      new Error('rpc down'),
    );
    const params = goodParams();
    const sig = await signReceive(params);
    const res = await settle(reqOf('http://x/settle', facilitatorBody(params, sig)));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ success: false, errorReason: 'relay_error' });
  });
});

// verify-receipt の正常系 (valid:true round-trip) は /settle テストで担保。ここは入力検証の枝。
describe('x402 facilitator /verify-receipt (入力検証)', () => {
  // parseReceipt が受理する最小の正当な receipt 形 (署名検証前の形チェック用)。
  const VALID_RECEIPT = {
    txHash: TX_HASH,
    payer: CUSTOMER,
    payTo: MERCHANT,
    amount: (1000n * JPYC).toString(),
    fee: (10n * JPYC).toString(),
    asset: JPYC_AMOY,
    chainId: AMOY,
    timestamp: 1_700_000_000,
    nonce: SALT,
  };

  it('flag OFF → 404', async () => {
    const { verifyReceipt } = await loadFacilitator({ flag: '' });
    const res = await verifyReceipt(reqOf('http://x/verify-receipt', {}));
    expect(res.status).toBe(404);
  });

  it('不正 JSON → 400 invalid_json', async () => {
    const { verifyReceipt } = await loadFacilitator();
    const bad = new Request('http://x/verify-receipt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    const res = await verifyReceipt(bad);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ valid: false, error: 'invalid_json' });
  });

  // DoS ガード (兄弟 verify/settle と同型): 無認証 route なので body 上限を前段で強制する。
  it('巨大ボディ (>4KB) → 413 payload_too_large', async () => {
    const { verifyReceipt } = await loadFacilitator();
    const big = new Request('http://x/verify-receipt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(5000) }), // MAX_BODY_BYTES=4096 超
    });
    const res = await verifyReceipt(big);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ valid: false, error: 'payload_too_large' });
  });

  // レート制限が route に配線され、超過時に 429 で弾く (KV 未設定の平常時は fail-open で通過 —
  // 正常系は他の verify-receipt テストが 200 応答で担保)。checkReadRateLimit を false に固定して発火させる。
  it('rate limit 超過 → 429 rate_limited', async () => {
    vi.doMock('@/lib/relay/relayGuards', async (importOriginal) => {
      const actual =
        await importOriginal<typeof import('@/lib/relay/relayGuards')>();
      return { ...actual, checkReadRateLimit: async () => false };
    });
    try {
      const { verifyReceipt } = await loadFacilitator();
      const res = await verifyReceipt(
        reqOf('http://x/verify-receipt', {
          receipt: VALID_RECEIPT,
          signature: `0x${'11'.repeat(65)}`,
        }),
      );
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ valid: false, error: 'rate_limited' });
    } finally {
      vi.doUnmock('@/lib/relay/relayGuards');
    }
  });

  it('limiter キーの IP は x-vercel-forwarded-for が x-forwarded-for に優先する', async () => {
    const key = await captureRateLimitKey(({ verifyReceipt }) =>
      verifyReceipt(
        new Request('http://x/verify-receipt', {
          method: 'POST',
          headers: IP_PRECEDENCE_HEADERS,
          body: '{}',
        }),
      ),
    );
    expect(key).toBe('x402receipt:198.51.100.0/24');
  });

  it('object でない body (JSON number) → {valid:false, signer:null}', async () => {
    const { verifyReceipt } = await loadFacilitator();
    const req = new Request('http://x/verify-receipt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '5',
    });
    const res = await verifyReceipt(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ valid: false, signer: null });
  });

  it('receipt 欠落/不正形 → {valid:false, signer:null}', async () => {
    const { verifyReceipt } = await loadFacilitator();
    const res = await verifyReceipt(
      reqOf('http://x/verify-receipt', { receipt: { bogus: 1 }, signature: `0x${'11'.repeat(65)}` }),
    );
    expect(await res.json()).toEqual({ valid: false, signer: null });
  });

  it('signature が hex でない → {valid:false, signer:null}', async () => {
    const { verifyReceipt } = await loadFacilitator();
    const res = await verifyReceipt(
      reqOf('http://x/verify-receipt', { receipt: VALID_RECEIPT, signature: 'not-hex' }),
    );
    expect(await res.json()).toEqual({ valid: false, signer: null });
  });

  it('壊れた署名 (recover 不能) → {valid:false, signer:null} (例外を握る)', async () => {
    const { verifyReceipt } = await loadFacilitator();
    // hex だが復元不能な署名 (r=s=0)。verifyReceipt の recover が throw → catch。
    const res = await verifyReceipt(
      reqOf('http://x/verify-receipt', {
        receipt: VALID_RECEIPT,
        signature: `0x${'00'.repeat(65)}`,
      }),
    );
    expect(await res.json()).toEqual({ valid: false, signer: null });
  });

  it('正当 receipt + 別 receipt の本物署名 → valid:false (中身と署名が不整合)', async () => {
    const { settle, verifyReceipt } = await loadFacilitator();
    // settle 成功で発行された本物 receipt を 2 つ作り、receipt 本体と署名を入れ替える。
    // 署名は本物 (facilitator 鍵) だが対象 receipt が違う → 復元 signer は別アドレス → valid:false。
    const params = goodParams();
    const settled = (await (
      await settle(reqOf('http://x/settle', facilitatorBody(params, await signReceive(params))))
    ).json()) as { receipt: Record<string, unknown> };
    const other = { ...goodParams(), intentSalt: `0x${'33'.repeat(32)}` as Hex };
    const otherSettled = (await (
      await settle(reqOf('http://x/settle', facilitatorBody(other, await signReceive(other))))
    ).json()) as { receipt: { signature: string } };
    const res = await verifyReceipt(
      reqOf('http://x/verify-receipt', {
        receipt: settled.receipt, // 中身は 1 つ目の receipt
        signature: otherSettled.receipt.signature, // 署名は 2 つ目の receipt のもの
      }),
    );
    expect(((await res.json()) as { valid: boolean }).valid).toBe(false);
  });
});

// B-R6e: limiter 自体は差し替えず、R6a (#613) と同じ実 KV transport へ障害を注入する。
// fail-open は付帯 limiter だけ。署名検証まで成功扱いにしないことを本物の recover で固定する。
// limiter は INCR と期限 (EXPIRE NX) を pipeline の 1 往復で送る (第 8 回レビュー E-5)。往復ごとの障害 (throw/reject) と、
// 往復は届いて期限の要素だけがエラーの場合を注入する。
describe('B-R6e facilitator limiter transport failures', () => {
  const fetchMock = vi.fn();
  const cases = [
    { command: 'INCR+EXPIRE', failure: 'throw', fail: () => { throw new Error('KV offline'); } },
    { command: 'INCR+EXPIRE', failure: 'reject', fail: () => Promise.reject(new Error('KV offline')) },
    {
      command: 'EXPIRE NX',
      failure: 'element error',
      fail: () => Promise.resolve(new Response('[{"result":1},{"error":"ERR injected"}]')),
    },
  ];

  beforeEach(() => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://r6e-kv.test');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'r6e-test-token');
    vi.stubEnv('KV_REST_API_URL', '');
    vi.stubEnv('KV_REST_API_TOKEN', '');
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function transportFailure(fail: () => Promise<Response>): void {
    fetchMock.mockImplementation(fail);
  }

  function expectLimiterCalls(scope: string): void {
    const key = expect.stringMatching(new RegExp(`^rl:read:${scope}:unknown:\\d+$`));
    const trip = [['INCR', key], ['EXPIRE', key, '120', 'NX']];
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['https://r6e-kv.test/pipeline', 'https://r6e-kv.test/pipeline']);
    const calls = fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
    expect(calls).toEqual([trip, trip]);
  }

  it.each([
    { handler: 'verify', scope: 'x402verify', body: { isValid: false, invalidReason: 'rate_limited' } },
    { handler: 'verifyReceipt', scope: 'x402receipt', body: { valid: false, error: 'rate_limited' } },
  ] as const)('$handler: INCR の結果 61 は本文解析より先に既存の 429 を返す', async ({ handler, scope, body }) => {
    const handlers = await loadFacilitator();
    fetchMock.mockResolvedValue(new Response('[{"result":61},{"result":0}]'));
    const req = new Request(`http://x/${handler}`, { method: 'POST', body: '{invalid json' });
    const readBody = vi.spyOn(req, 'text');

    const response = await handlers[handler](req);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual(body);
    expect(readBody).not.toHaveBeenCalled();
    expect(reservationState.reserve).not.toHaveBeenCalled();
    const calls = fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
    const key = expect.stringMatching(new RegExp(`^rl:read:${scope}:unknown:\\d+$`));
    expect(calls).toEqual([[['INCR', key], ['EXPIRE', key, '120', 'NX']]]);
  });

  it.each(cases)('/verify: $command $failure でも署名の成功/拒否応答を保つ', async ({ fail }) => {
    const { verify } = await loadFacilitator();
    transportFailure(fail);
    const params = goodParams();
    const valid = await verify(reqOf('http://x/verify', facilitatorBody(params, await signReceive(params))));
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ isValid: true, payer: CUSTOMER, reservationToken: RESERVATION_TOKEN });

    const invalid = await verify(reqOf('http://x/verify', facilitatorBody(params, await signReceive(params, wrongAccount))));
    expect(invalid.status).toBe(200);
    expect(await invalid.json()).toEqual({ isValid: false, invalidReason: 'signature_mismatch', payer: CUSTOMER });
    expect(reservationState.reserve).toHaveBeenCalledOnce();
    expectLimiterCalls('x402verify');
  });

  it.each(cases)('/verify-receipt: $command $failure でも署名の成功/拒否応答を保つ', async ({ fail }) => {
    const { verifyReceipt } = await loadFacilitator();
    const { makeSettlementReceipt, signReceipt } = await import('@/lib/x402/receipt');
    const receipt = makeSettlementReceipt(TX_HASH, AMOY, FORWARDER, JPYC_AMOY, goodParams());
    const signature = await signReceipt(receipt);
    expect(signature).not.toBeNull();
    transportFailure(fail);

    const valid = await verifyReceipt(reqOf('http://x/verify-receipt', { receipt, signature }));
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ valid: true, signer: RECEIPT_SIGNER });

    const invalid = await verifyReceipt(reqOf('http://x/verify-receipt', { receipt, signature: `0x${'00'.repeat(65)}` }));
    expect(invalid.status).toBe(200);
    expect(await invalid.json()).toEqual({ valid: false, signer: null });
    expectLimiterCalls('x402receipt');
  });
});
