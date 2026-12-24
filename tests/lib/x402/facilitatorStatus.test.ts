import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeAbiParameters,
  getAddress,
  keccak256,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import {
  buildForwarderNonce,
  type ForwarderSettleParams,
} from '@/lib/relay/forwarderIntent';

const h = vi.hoisted(() => ({
  parsed: null as unknown,
  signer: '0x1111111111111111111111111111111111111111' as Address,
  idem: { state: 'missing' } as
    | { state: 'missing' }
    | { state: 'hash'; txHash: Hex }
    | { state: 'indeterminate' },
  used: false,
  logHash: null as Hex | null,
  receipt: { status: 'success', logs: [] } as {
    status: 'success' | 'reverted';
    logs: Array<{ address: string; topics: string[]; data: string }>;
  },
  receiptOverrides: new Map<
    string,
    {
      status: 'success' | 'reverted';
      logs: Array<{ address: string; topics: string[]; data: string }>;
      transactionHash?: Hex;
    }
  >(),
  receiptThrows: false,
  receiptCalls: 0,
}));

// 予約の token ↔ 送った取引の記録 (lib/x402/facilitatorSettleBinding.ts) は実物を使い、その下の KV だけを
// 期限つきの Map にする (now は秒)。
const kvState = vi.hoisted(() => ({
  now: 1_000,
  values: new Map<string, { value: string; expiresAt: number | null }>(),
  getFails: false,
}));
vi.mock('@/lib/kv', () => ({
  kvGet: vi.fn(async (key: string) => {
    if (kvState.getFails) return { ok: false as const, reason: 'network_error' };
    const entry = kvState.values.get(key);
    if (!entry || (entry.expiresAt !== null && kvState.now >= entry.expiresAt)) {
      return { ok: true as const, value: null };
    }
    return { ok: true as const, value: entry.value };
  }),
  kvSet: vi.fn(
    async (key: string, value: string, opts: { ttlSec?: number } = {}) => {
      kvState.values.set(key, {
        value,
        expiresAt: opts.ttlSec === undefined ? null : kvState.now + opts.ttlSec,
      });
      return { ok: true as const, value: 'OK' as const };
    },
  ),
}));

vi.mock('@/lib/relay/statusLookupBudget', () => ({
  claimNonceLookupNarrowSearch: vi.fn(async () => false),
}));
vi.mock('@/lib/x402/facilitatorSettle', () => ({
  parseFacilitatorRequest: vi.fn(() => h.parsed),
}));
vi.mock('@/lib/relay/relayProvider', () => ({
  jpycAddressFor: () =>
    '0x2222222222222222222222222222222222222222' as Address,
  readAuthorizationUsed: vi.fn(async () => h.used),
  findAuthorizationUsedTransactionHash: vi.fn(async () => h.logHash),
}));
vi.mock('@/lib/relay/forwarderConfig', () => ({
  configuredJpycForwarderFor: () =>
    '0x3333333333333333333333333333333333333333' as Address,
}));
vi.mock('@/lib/relay/forwarderSettleService', () => ({
  feeReceiverFor: () =>
    '0x5555555555555555555555555555555555555555' as Address,
}));
vi.mock('@/lib/relay/relayGuards', () => ({
  readIdempotency: vi.fn(async () => h.idem),
}));
vi.mock('@/lib/relay/forwarderSettle', () => ({
  recoverReceiveWithAuthorizationSigner: vi.fn(async () => h.signer),
}));
vi.mock('@/lib/chains', () => ({
  chainObjectForId: () => ({ id: 80002 }),
  transportForChain: () => ({}),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), record: vi.fn() },
}));
vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    createPublicClient: () => ({
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        h.receiptCalls += 1;
        if (h.receiptThrows) throw new Error('rpc unavailable');
        return { transactionHash: hash, ...(h.receiptOverrides.get(hash) ?? h.receipt) };
      },
    }),
  };
});

import {
  findAuthorizationUsedTransactionHash,
  readAuthorizationUsed,
} from '@/lib/relay/relayProvider';
import { readIdempotency } from '@/lib/relay/relayGuards';
import { claimNonceLookupNarrowSearch } from '@/lib/relay/statusLookupBudget';
import {
  resolveFacilitatorPaymentStatus,
  resolveFacilitatorReservationStatus,
} from '@/lib/x402/facilitatorStatus';
import { recordSettleBinding } from '@/lib/x402/facilitatorSettleBinding';
import { logger } from '@/lib/logger';

const PAYER = getAddress('0x1111111111111111111111111111111111111111');
const TOKEN = getAddress('0x2222222222222222222222222222222222222222');
const FORWARDER = getAddress('0x3333333333333333333333333333333333333333');
const MERCHANT = getAddress('0x4444444444444444444444444444444444444444');
const FEE_RECEIVER = getAddress('0x5555555555555555555555555555555555555555');
const HASH = `0x${'a'.repeat(64)}` as Hex;
const LOG_HASH = `0x${'b'.repeat(64)}` as Hex;
const TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SETTLED_TOPIC = keccak256(
  toHex('Settled(address,bytes32,address,uint256,address,uint256)'),
);
const params: ForwarderSettleParams = {
  from: PAYER,
  merchant: MERCHANT,
  merchantValue: 100n,
  feeReceiver: FEE_RECEIVER,
  feeValue: 2n,
  validAfter: 0n,
  validBefore: 9999999999n,
  intentSalt: `0x${'1'.repeat(64)}`,
};

function topic(address: Address): Hex {
  return `0x${address.slice(2).padStart(64, '0')}` as Hex;
}

function transfer(from: Address, to: Address, value: bigint) {
  return {
    address: TOKEN,
    topics: [TRANSFER_TOPIC, topic(from), topic(to)],
    data: `0x${value.toString(16).padStart(64, '0')}`,
  };
}

function settledEvent(
  overrides: {
    emitter?: Address;
    from?: Address;
    nonce?: Hex;
    merchant?: Address;
    merchantValue?: bigint;
    feeReceiver?: Address;
    feeValue?: bigint;
  } = {},
) {
  const from = overrides.from ?? params.from;
  const nonce =
    overrides.nonce ?? buildForwarderNonce(params, 80002, FORWARDER);
  const merchant = overrides.merchant ?? params.merchant;
  const merchantValue = overrides.merchantValue ?? params.merchantValue;
  const feeReceiver = overrides.feeReceiver ?? params.feeReceiver;
  const feeValue = overrides.feeValue ?? params.feeValue;
  return {
    address: overrides.emitter ?? FORWARDER,
    topics: [SETTLED_TOPIC, topic(from), nonce, topic(merchant)],
    data: encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }],
      [merchantValue, feeReceiver, feeValue],
    ),
  };
}

function exactSettlementLogs() {
  return [
    transfer(FORWARDER, MERCHANT, params.merchantValue),
    transfer(FORWARDER, FEE_RECEIVER, params.feeValue),
    settledEvent(),
  ];
}

function batchedSettlementLogs() {
  const otherParams = {
    ...params,
    intentSalt: `0x${'9'.repeat(64)}` as Hex,
  };
  return [
    transfer(FORWARDER, MERCHANT, otherParams.merchantValue),
    transfer(FORWARDER, FEE_RECEIVER, otherParams.feeValue),
    settledEvent({
      nonce: buildForwarderNonce(otherParams, 80002, FORWARDER),
    }),
    ...exactSettlementLogs(),
  ];
}

function parsedWith(
  paramsOverride: Partial<ForwarderSettleParams> = {},
  expectedFeeValue = params.feeValue,
) {
  return {
    ok: true,
    parsed: {
      chainId: 80002,
      params: { ...params, ...paramsOverride },
      signature: `0x${'2'.repeat(130)}` as Hex,
      expectedFeeValue,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.parsed = parsedWith();
  h.signer = PAYER;
  h.idem = { state: 'missing' };
  h.used = false;
  h.logHash = null;
  h.receipt = { status: 'success', logs: exactSettlementLogs() };
  h.receiptOverrides.clear();
  h.receiptThrows = false;
  h.receiptCalls = 0;
  kvState.now = 1_000;
  kvState.values.clear();
  kvState.getFails = false;
});

describe('resolveFacilitatorPaymentStatus', () => {
  it('構造不正は invalid_payload', async () => {
    h.parsed = { ok: false, reason: 'invalid_body' };
    expect(await resolveFacilitatorPaymentStatus({})).toEqual({
      ok: false,
      error: 'invalid_payload',
    });
  });

  it('署名者が payer と不一致なら signature_mismatch', async () => {
    h.signer = '0x9999999999999999999999999999999999999999';
    expect(await resolveFacilitatorPaymentStatus({})).toEqual({
      ok: false,
      error: 'signature_mismatch',
    });
  });

  it('server 権威と異なる feeValue は settled とせず fee_value_mismatch', async () => {
    h.parsed = parsedWith({ feeValue: 1n }, 2n);
    expect(await resolveFacilitatorPaymentStatus({})).toEqual({
      ok: false,
      error: 'fee_value_mismatch',
    });
  });

  it('server 権威と異なる feeReceiver は settled とせず fee_receiver_mismatch', async () => {
    h.parsed = parsedWith({
      feeReceiver:
        '0x9999999999999999999999999999999999999999' as Address,
    });
    expect(await resolveFacilitatorPaymentStatus({})).toEqual({
      ok: false,
      error: 'fee_receiver_mismatch',
    });
  });

  it('KV hash があっても authorization 未使用なら indeterminate', async () => {
    h.idem = { state: 'hash', txHash: HASH };
    const status = await resolveFacilitatorPaymentStatus({});
    expect(status).toMatchObject({ ok: true, state: 'indeterminate' });
    expect(readAuthorizationUsed).toHaveBeenCalledOnce();
  });

  it('KV hash + authorization used + exact 分割 receipt のみ settled', async () => {
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    const status = await resolveFacilitatorPaymentStatus({});
    expect(status).toEqual({
      ok: true,
      chainId: 80002,
      payer: PAYER,
      state: 'settled',
      txHash: HASH,
    });
    expect(readIdempotency).toHaveBeenCalledWith(
      'x402fac:idem:',
      80002,
      PAYER,
      expect.stringMatching(/^0x[0-9a-f]{64}$/),
    );
    expect(findAuthorizationUsedTransactionHash).not.toHaveBeenCalled();
  });

  it('token 直送で authorization used でも分割 receipt 不在なら解錠しない', async () => {
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    h.receipt.logs = [
      transfer(PAYER, FORWARDER, params.merchantValue + params.feeValue),
    ];
    expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
      ok: true,
      state: 'indeterminate',
    });
  });

  it('同一 receipt の別 nonce による同一 split settle を対象 payment に誤帰属しない', async () => {
    h.used = true;
    h.logHash = LOG_HASH;
    const otherNonce = buildForwarderNonce(
      { ...params, intentSalt: `0x${'9'.repeat(64)}` },
      80002,
      FORWARDER,
    );
    h.receipt.logs = [
      transfer(FORWARDER, MERCHANT, params.merchantValue),
      transfer(FORWARDER, FEE_RECEIVER, params.feeValue),
      settledEvent({ nonce: otherNonce }),
    ];
    expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
      ok: true,
      state: 'indeterminate',
    });
  });

  it('Settled の発火元が expected forwarder でなければ解錠しない', async () => {
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    h.receipt.logs = [
      transfer(FORWARDER, MERCHANT, params.merchantValue),
      transfer(FORWARDER, FEE_RECEIVER, params.feeValue),
      settledEvent({
        emitter: getAddress('0x6666666666666666666666666666666666666666'),
      }),
    ];
    expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
      ok: true,
      state: 'indeterminate',
    });
  });

  it.each([
    [
      'payer',
      {
        from: getAddress('0x7777777777777777777777777777777777777777'),
      },
    ],
    [
      'merchant',
      {
        merchant: getAddress(
          '0x8888888888888888888888888888888888888888',
        ),
      },
    ],
    ['merchantValue', { merchantValue: params.merchantValue + 1n }],
    [
      'feeReceiver',
      {
        feeReceiver: getAddress(
          '0x9999999999999999999999999999999999999999',
        ),
      },
    ],
    ['feeValue', { feeValue: params.feeValue + 1n }],
  ])('Settled の %s が不一致なら解錠しない', async (_field, mismatch) => {
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    h.receipt.logs = [
      transfer(FORWARDER, MERCHANT, params.merchantValue),
      transfer(FORWARDER, FEE_RECEIVER, params.feeValue),
      settledEvent(mismatch),
    ];
    expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
      ok: true,
      state: 'indeterminate',
    });
  });

  it('KV hash 経路は同一 receipt の複数 settle を Transfer 合算せず対象 event で解錠する', async () => {
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    h.receipt.logs = batchedSettlementLogs();
    expect(await resolveFacilitatorPaymentStatus({})).toEqual({
      ok: true,
      chainId: 80002,
      payer: PAYER,
      state: 'settled',
      txHash: HASH,
    });
  });

  it('分割 log が揃っていても reverted receipt は解錠しない', async () => {
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    h.receipt.status = 'reverted';
    expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
      ok: true,
      state: 'indeterminate',
    });
  });

  it('KV hash 無し + authorization used は AuthorizationUsed log の tx を検証する', async () => {
    h.used = true;
    h.logHash = LOG_HASH;
    const status = await resolveFacilitatorPaymentStatus({});
    expect(status).toMatchObject({
      ok: true,
      state: 'settled',
      txHash: LOG_HASH,
    });
    expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledOnce();
    // 署名の有効期限と facilitator の有効窓の上限 (20 分) を渡す (RPC の範囲制限で拒まれたときに範囲を絞れる)
    const window = vi.mocked(findAuthorizationUsedTransactionHash).mock.calls[0][4];
    expect(window).toEqual({
      validAfter: 0n,
      validBefore: 9999999999n,
      maxWindowSec: 1230,
      allowNarrowSearch: expect.any(Function),
    });
    // 関門を引くのは finder が広い検索を拒まれたときだけ (ここでは呼ばれていない)
    expect(claimNonceLookupNarrowSearch).not.toHaveBeenCalled();
  });

  // 2026-12 の監査 R2-H-05: 広い検索を RPC に拒まれた finder は、小分けの探索の前に関門を引く。本物の finder と同じ順
  // (関門が断ったら元のエラーを投げる) を mock で再現し、resolver の応答まで確かめる。
  describe('小分けの探索の関門', () => {
    const rangeLimitedFinder = () =>
      vi.mocked(findAuthorizationUsedTransactionHash).mockImplementationOnce(
        async (_chainId, _token, _from, _nonce, window) => {
          if (!window?.allowNarrowSearch || !(await window.allowNarrowSearch())) {
            throw new Error('eth_getLogs is limited to a 100 block range');
          }
          return LOG_HASH;
        },
      );
    // 期待する nonce は finder の引数からでなく、支払いの中身から独立に作る
    const expectedNonce = () => buildForwarderNonce(params, 80002, FORWARDER);

    it("送った記録が無い照会は 'signed' の予算を forwarder の nonce で引き、断られたら indeterminate", async () => {
      h.used = true;
      rangeLimitedFinder();
      expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({ ok: true, state: 'indeterminate' });
      expect(vi.mocked(claimNonceLookupNarrowSearch).mock.calls).toEqual([[80002, PAYER, expectedNonce(), 'signed']]);
      // 断られただけなので、警告 (Sentry の event) にはせず log に残す。
      expect(logger.warn).not.toHaveBeenCalled();
      expect(vi.mocked(logger.record).mock.calls).toEqual([
        ['x402.facilitator.status.search_refused', { chainId: 80002, error: expect.any(Error) }],
      ]);
    });

    it('関門が許した探索が失敗したら、今までどおり警告にする', async () => {
      let allowed: boolean | undefined;
      h.used = true;
      vi.mocked(claimNonceLookupNarrowSearch).mockResolvedValueOnce(true);
      vi.mocked(findAuthorizationUsedTransactionHash).mockImplementationOnce(async (_c, _t, _f, _n, window) => {
        allowed = await window?.allowNarrowSearch?.();
        throw new Error('rpc down');
      });
      expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({ ok: true, state: 'indeterminate' });
      expect(allowed).toBe(true);
      expect(vi.mocked(logger.warn).mock.calls).toEqual([
        ['x402.facilitator.status.indeterminate', { chainId: 80002, error: expect.any(Error) }],
      ]);
      expect(logger.record).not.toHaveBeenCalled();
    });

    it('関門を通らない失敗 (authorizationState の読み取り) は、今までどおり警告にする', async () => {
      vi.mocked(readAuthorizationUsed).mockRejectedValueOnce(new Error('rpc down'));
      expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({ ok: true, state: 'indeterminate' });
      expect(claimNonceLookupNarrowSearch).not.toHaveBeenCalled();
      expect(vi.mocked(logger.warn).mock.calls).toEqual([
        ['x402.facilitator.status.indeterminate', { chainId: 80002, error: expect.any(Error) }],
      ]);
      expect(logger.record).not.toHaveBeenCalled();
    });

    it('関門が許せば探して settled', async () => {
      h.used = true;
      vi.mocked(claimNonceLookupNarrowSearch).mockResolvedValueOnce(true);
      rangeLimitedFinder();
      expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
        ok: true,
        state: 'settled',
        txHash: LOG_HASH,
      });
    });

    it("送った記録 (hash) の receipt が合わない照会は 'relayed' の予算を引く", async () => {
      h.idem = { state: 'hash', txHash: HASH };
      h.used = true;
      h.receiptOverrides.set(HASH, { status: 'reverted', logs: [] });
      rangeLimitedFinder();
      expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({ ok: true, state: 'indeterminate' });
      expect(vi.mocked(claimNonceLookupNarrowSearch).mock.calls).toEqual([[80002, PAYER, expectedNonce(), 'relayed']]);
    });

    it("'relayed' の関門が許せば、ログから探した tx を照合して settled", async () => {
      h.idem = { state: 'hash', txHash: HASH };
      h.used = true;
      h.receiptOverrides.set(HASH, { status: 'reverted', logs: [] });
      vi.mocked(claimNonceLookupNarrowSearch).mockResolvedValueOnce(true);
      rangeLimitedFinder();
      expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
        ok: true,
        state: 'settled',
        txHash: LOG_HASH,
      });
      expect(vi.mocked(claimNonceLookupNarrowSearch).mock.calls).toEqual([[80002, PAYER, expectedNonce(), 'relayed']]);
    });

    it('署名が payer に合わなければ、探しも関門も引かない', async () => {
      h.used = true;
      h.signer = MERCHANT;
      expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({ ok: false, error: 'signature_mismatch' });
      expect(findAuthorizationUsedTransactionHash).not.toHaveBeenCalled();
      expect(claimNonceLookupNarrowSearch).not.toHaveBeenCalled();
    });
  });

  it('AuthorizationUsed 再解決経路も複数 settle batch の対象 event で解錠する', async () => {
    h.used = true;
    h.logHash = LOG_HASH;
    h.receipt.logs = batchedSettlementLogs();
    expect(await resolveFacilitatorPaymentStatus({})).toEqual({
      ok: true,
      chainId: 80002,
      payer: PAYER,
      state: 'settled',
      txHash: LOG_HASH,
    });
  });

  it('KV の旧 hash が不成立なら AuthorizationUsed event の replacement tx を exact 検証する', async () => {
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    h.logHash = LOG_HASH;
    h.receiptOverrides.set(HASH, { status: 'reverted', logs: [] });
    const status = await resolveFacilitatorPaymentStatus({});
    expect(status).toMatchObject({
      ok: true,
      state: 'settled',
      txHash: LOG_HASH,
    });
    expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledOnce();
  });

  it('KV hash 無し + authorization unused は unused', async () => {
    expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
      ok: true,
      state: 'unused',
    });
  });

  it('receipt RPC 障害は既存処理へ throw せず indeterminate', async () => {
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    h.receiptThrows = true;
    expect(await resolveFacilitatorPaymentStatus({})).toMatchObject({
      ok: true,
      state: 'indeterminate',
    });
  });
});

describe('resolveFacilitatorReservationStatus (reservationToken つきの status)', () => {
  const RESERVATION_TOKEN = `x402r1_${'7'.repeat(64)}`;
  const OTHER_TOKEN = `x402r1_${'8'.repeat(64)}`;
  const NONCE = buildForwarderNonce(params, 80002, FORWARDER);
  const OTHER_PARAMS: ForwarderSettleParams = {
    ...params,
    intentSalt: `0x${'9'.repeat(64)}` as Hex,
  };
  const OTHER_NONCE = buildForwarderNonce(OTHER_PARAMS, 80002, FORWARDER);
  const BASE = { ok: true, chainId: 80002, payer: PAYER } as const;

  async function bind(
    token: string,
    txHash: Hex,
    nonce: Hex = NONCE,
    from: Address = PAYER,
  ) {
    expect(
      await recordSettleBinding({ chainId: 80002, from, nonce, token, txHash }),
    ).toBe(true);
  }

  it('この token の settle が送った取引で確定したら matched (txHash は記録した取引)', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: HASH, reservation: 'matched' });
  });

  it('token なしの解決が indeterminate でも、記録した取引のレシートで確かめられれば matched', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.idem = { state: 'indeterminate' };
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: HASH, reservation: 'matched' });
  });

  it('記録がない (この token の settle は送っていない) なら、token なしと同じ答えに unmatched', async () => {
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    const plain = await resolveFacilitatorPaymentStatus({});
    expect(plain).toEqual({ ...BASE, state: 'settled', txHash: HASH });
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...plain, reservation: 'unmatched' });
  });

  it('記録の token と違う token は unmatched', async () => {
    await bind(OTHER_TOKEN, HASH);
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: HASH, reservation: 'unmatched' });
  });

  it('別の支払いの token では matched にならない (記録は署名済みの本文から求めた支払いで引く)', async () => {
    // 支払い B の settle が B の token で送った記録がある。その取引は A と B をまとめて実行した (A の Settled も入る)
    // ので、token だけで記録を引くと A の本文 + B の token が matched になってしまう。
    await bind(OTHER_TOKEN, LOG_HASH, OTHER_NONCE);
    h.receiptOverrides.set(LOG_HASH, {
      status: 'success',
      logs: [settledEvent({ nonce: OTHER_NONCE }), ...exactSettlementLogs()],
    });
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    // 支払い A の本文に B の token を付けても、A の記録は無いので unmatched。
    expect(
      await resolveFacilitatorReservationStatus({}, OTHER_TOKEN),
    ).toMatchObject({ state: 'settled', txHash: HASH, reservation: 'unmatched' });

    // 支払い A の記録 (A の token) があっても、B の本文に A の token を付ければ B の記録は B の token なので unmatched。
    await bind(RESERVATION_TOKEN, HASH);
    h.parsed = parsedWith(OTHER_PARAMS);
    h.idem = { state: 'missing' };
    h.used = false;
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'unused', reservation: 'unmatched' });
  });

  it('送った取引が revert し、ほかの取引が同じ authorization を確定させたら unmatched', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.receiptOverrides.set(HASH, { status: 'reverted', logs: [] });
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    h.logHash = LOG_HASH;
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: LOG_HASH, reservation: 'unmatched' });
  });

  it('記録した取引が成功でも、その中にこの nonce の Settled がなければ unmatched', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.receiptOverrides.set(HASH, {
      status: 'success',
      logs: [settledEvent({ nonce: OTHER_NONCE })],
    });
    h.used = true;
    h.idem = { state: 'missing' };
    h.logHash = LOG_HASH;
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: LOG_HASH, reservation: 'unmatched' });
  });

  it('RPC が記録した取引と違う hash のレシートを返したら unmatched', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.receiptOverrides.set(HASH, {
      status: 'success',
      logs: exactSettlementLogs(),
      transactionHash: LOG_HASH,
    });
    h.used = true;
    h.idem = { state: 'missing' };
    h.logHash = LOG_HASH;
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: LOG_HASH, reservation: 'unmatched' });
  });

  it('記録した取引がまだ確定していない (レシートが読めない) あいだは unmatched', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.receiptThrows = true;
    h.idem = { state: 'hash', txHash: HASH };
    h.used = true;
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'indeterminate', reservation: 'unmatched' });
  });

  it('記録から 30 分を過ぎると unmatched (validBefore では消えない)', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    kvState.now += 60; // validBefore の直前に終わった settle の 1 分後でも読める
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toMatchObject({ reservation: 'matched' });
    kvState.now += 1800 - 60 - 1;
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toMatchObject({ reservation: 'matched' });
    kvState.now += 1;
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: HASH, reservation: 'unmatched' });
  });

  it('記録の KV が読めないときは unmatched にしてログを残す', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    kvState.getFails = true;
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: HASH, reservation: 'unmatched' });
    expect(logger.warn).toHaveBeenCalledWith(
      'x402.facilitator.status.binding_unavailable',
      { chainId: 80002 },
    );
  });

  it.each([
    ['空文字', ''],
    ['数値', 123],
    ['null', null],
  ])('token が文字列でない・空 (%s) なら unmatched', async (_label, token) => {
    await bind(RESERVATION_TOKEN, HASH);
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    expect(await resolveFacilitatorReservationStatus({}, token)).toMatchObject({
      state: 'settled',
      reservation: 'unmatched',
    });
  });

  it('matched のときは記録の照合だけで答え、冪等の記録・authorizationState・実行した取引の探索を読まない', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: HASH, reservation: 'matched' });
    expect(readIdempotency).not.toHaveBeenCalled();
    expect(readAuthorizationUsed).not.toHaveBeenCalled();
    expect(findAuthorizationUsedTransactionHash).not.toHaveBeenCalled();
    expect(claimNonceLookupNarrowSearch).not.toHaveBeenCalled();
    expect(h.receiptCalls).toBe(1);
  });

  it('unmatched のときは記録の照合の後に token なしと同じ解決を行う', async () => {
    await bind(OTHER_TOKEN, HASH);
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ...BASE, state: 'settled', txHash: HASH, reservation: 'unmatched' });
    expect(readIdempotency).toHaveBeenCalledTimes(1);
    expect(readAuthorizationUsed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['署名が合わない', () => {
      h.signer = '0x9999999999999999999999999999999999999999';
    }, 'signature_mismatch'],
    ['fee が server 権威と違う', () => {
      h.parsed = parsedWith({ feeValue: 1n }, 2n);
    }, 'fee_value_mismatch'],
    ['fee の受取口が違う', () => {
      h.parsed = parsedWith({ feeReceiver: getAddress('0x6666666666666666666666666666666666666666') });
    }, 'fee_receiver_mismatch'],
  ] as const)('%s本文は、記録を読む前に従来と同じ error で返す', async (_label, setup, error) => {
    await bind(RESERVATION_TOKEN, HASH);
    const kv = await import('@/lib/kv');
    vi.mocked(kv.kvGet).mockClear();
    setup();
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ok: false, error });
    expect(kv.kvGet).not.toHaveBeenCalled();
    expect(h.receiptCalls).toBe(0);
  });

  it('署名が合わない本文は token があっても従来と同じ error (reservation を付けない)', async () => {
    await bind(RESERVATION_TOKEN, HASH);
    h.signer = '0x9999999999999999999999999999999999999999';
    expect(
      await resolveFacilitatorReservationStatus({}, RESERVATION_TOKEN),
    ).toEqual({ ok: false, error: 'signature_mismatch' });
  });
});
