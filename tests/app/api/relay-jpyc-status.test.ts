import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeAbiParameters,
  encodeEventTopics,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { buildForwarderNonce } from '@/lib/relay/forwarderIntent';

type Receipt = {
  status: 'success' | 'reverted';
  logs: Array<{ address: Address; topics: Hex[]; data: Hex }>;
};

const h = vi.hoisted(() => ({
  enabled: true,
  provider: 'self-host' as 'self-host' | 'gelato' | null,
  rateAllowed: true,
  idem: { state: 'missing' } as
    | { state: 'missing' }
    | { state: 'hash'; txHash: Hex }
    | { state: 'indeterminate' },
  used: false,
  logHash: null as Hex | null,
  rpcThrows: false,
  // 本物の findAuthorizationUsedTransactionHash の契約: 直近 10,000 ブロックの 1 回の検索が RPC の範囲制限で拒まれたとき、
  // 窓 (window) が無ければ throw、あれば狭い範囲で探す。true でこの拒否を再現する。
  rangeLimited: false,
  expiry: 'unknown' as 'expired' | 'live' | 'unknown',
  expiryDelayMs: 0,
  expiryThrows: false,
  receipt: { status: 'success', logs: [] } as Receipt,
  receipts: new Map<Hex, Receipt | Error>(),
  getReceipt: vi.fn(),
  forwarder: null as Address | null,
  signer: '0x1111111111111111111111111111111111111111' as Address,
  // 中継が残した 7 日の控え (lib/relay/relayTxHint.ts)。既定は無し (既存のテストは控えの無い経路)。
  hint: null as Hex | null,
  // 小分けの探索の関門 (lib/relay/statusLookupBudget.ts) の答え。既定は許す (既存のテストは予算の内側)。
  claimAllowed: true,
  claim: vi.fn(),
}));

vi.mock('@/lib/relay/statusLookupBudget', () => ({
  claimNonceLookupNarrowSearch: h.claim,
}));

vi.mock('viem', async (importOriginal) => ({
  ...(await importOriginal<typeof import('viem')>()),
  createPublicClient: () => ({ getTransactionReceipt: h.getReceipt }),
}));
vi.mock('@/lib/chains', () => ({
  chainObjectForId: () => ({ id: 80002 }),
  transportForChain: vi.fn(() => ({})),
}));
vi.mock('@/lib/env', () => ({
  env: {
    get enableJpycEip3009() {
      return h.enabled;
    },
  },
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), record: vi.fn() },
}));
vi.mock('@/lib/relay/relayGuards', () => ({
  checkIpRateLimit: vi.fn(async () => h.rateAllowed),
  readIdempotency: vi.fn(async () => h.idem),
}));
vi.mock('@/lib/relay/relayProvider', () => ({
  get PROVIDER() {
    return h.provider;
  },
  SUPPORTED_CHAINS: { 80002: {} },
  jpycAddressFor: () =>
    '0x2222222222222222222222222222222222222222' as Address,
  readAuthorizationUsed: vi.fn(async () => {
    if (h.rpcThrows) throw new Error('rpc down');
    return h.used;
  }),
  findAuthorizationUsedTransactionHash: vi.fn(
    async (
      _chainId: number,
      _token: Address,
      _from: Address,
      _nonce: Hex,
      window?: { allowNarrowSearch?: () => Promise<boolean> },
    ) => {
      if (h.rangeLimited) {
        // 本物と同じ順: 窓が無ければ throw・関門があって断られたら throw・それ以外は狭い範囲で探す
        if (!window) throw new Error('eth_getLogs: block range too large');
        if (window.allowNarrowSearch && !(await window.allowNarrowSearch())) {
          throw new Error('eth_getLogs: block range too large');
        }
      }
      return h.logHash;
    },
  ),
  readAuthorizationExpiry: vi.fn(async () => {
    if (h.expiryThrows) throw new Error('finality unavailable');
    if (h.expiryDelayMs > 0) await new Promise((r) => setTimeout(r, h.expiryDelayMs));
    return h.expiry;
  }),
}));
vi.mock('@/lib/relay/relayTxHint', () => ({
  readRelayTxHint: vi.fn(async () => h.hint),
}));
vi.mock('@/lib/relay/forwarderConfig', () => ({
  jpycForwarderFor: () => h.forwarder,
}));
vi.mock('@/lib/relay/forwarderSettleService', () => ({
  feeReceiverFor: () =>
    '0x3333333333333333333333333333333333333333' as Address,
}));
vi.mock('@/lib/jpycEip3009', async () => {
  const actual = await vi.importActual<typeof import('@/lib/jpycEip3009')>(
    '@/lib/jpycEip3009',
  );
  return {
    ...actual,
    recoverTransferAuthorizationSigner: vi.fn(async () => h.signer),
  };
});
vi.mock('@/lib/relay/forwarderSettle', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/relay/forwarderSettle')
  >('@/lib/relay/forwarderSettle');
  return {
    ...actual,
    recoverReceiveWithAuthorizationSigner: vi.fn(async () => h.signer),
  };
});

import {
  checkIpRateLimit,
  readIdempotency,
} from '@/lib/relay/relayGuards';
import {
  readAuthorizationUsed,
  readAuthorizationExpiry,
  findAuthorizationUsedTransactionHash,
} from '@/lib/relay/relayProvider';
import { recoverTransferAuthorizationSigner } from '@/lib/jpycEip3009';
import { recoverReceiveWithAuthorizationSigner } from '@/lib/relay/forwarderSettle';
import { readRelayTxHint } from '@/lib/relay/relayTxHint';
import { transportForChain } from '@/lib/chains';
import { logger } from '@/lib/logger';
import { POST } from '@/app/api/relay/jpyc/status/route';

const FROM = '0x1111111111111111111111111111111111111111';
const HASH = `0x${'a'.repeat(64)}` as Hex;
const LOG_HASH = `0x${'b'.repeat(64)}` as Hex;
const NONCE = `0x${'1'.repeat(64)}` as Hex;
const TOKEN = '0x2222222222222222222222222222222222222222';
const FEE_RECEIVER = '0x3333333333333333333333333333333333333333';
const MERCHANT = '0x4444444444444444444444444444444444444444';
const FORWARDER = '0x5555555555555555555555555555555555555555';
const OTHER = '0x9999999999999999999999999999999999999999';
const OTHER_NONCE = `0x${'9'.repeat(64)}` as Hex;
const intent = {
  chainId: 80002,
  from: FROM,
  to: '0x4444444444444444444444444444444444444444',
  value: '1000000000000000000',
  validAfter: '0',
  validBefore: '9999999999',
  nonce: NONCE,
  signature: `0x${'2'.repeat(130)}`,
};
const forwarderIntent = {
  chainId: 80002,
  from: FROM,
  merchant: MERCHANT,
  merchantValue: intent.value,
  feeValue: '2000000000000000000',
  validAfter: intent.validAfter,
  validBefore: intent.validBefore,
  intentSalt: `0x${'3'.repeat(64)}` as Hex,
  signature: intent.signature,
} as const;
const FORWARDER_NONCE = buildForwarderNonce({
  ...forwarderIntent,
  merchantValue: BigInt(forwarderIntent.merchantValue),
  feeValue: BigInt(forwarderIntent.feeValue),
  feeReceiver: FEE_RECEIVER,
  validAfter: BigInt(forwarderIntent.validAfter),
  validBefore: BigInt(forwarderIntent.validBefore),
}, 80002, FORWARDER);
const EVENTS = parseAbi([
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Settled(address indexed from, bytes32 indexed nonce, address indexed merchant, uint256 merchantValue, address feeReceiver, uint256 feeValue)',
]);

function authorizationEvent(overrides: {
  emitter?: Address;
  authorizer?: Address;
  nonce?: Hex;
  eventName?: 'AuthorizationUsed' | 'AuthorizationCanceled';
} = {}): Receipt['logs'][number] {
  return {
    address: overrides.emitter ?? TOKEN,
    topics: encodeEventTopics({
      abi: EVENTS,
      eventName: overrides.eventName ?? 'AuthorizationUsed',
      args: { authorizer: overrides.authorizer ?? FROM, nonce: overrides.nonce ?? NONCE },
    }) as Hex[],
    data: '0x',
  };
}

function transfer(overrides: {
  emitter?: Address;
  from?: Address;
  to?: Address;
  value?: bigint;
} = {}): Receipt['logs'][number] {
  return {
    address: overrides.emitter ?? TOKEN,
    topics: encodeEventTopics({
      abi: EVENTS,
      eventName: 'Transfer',
      args: { from: overrides.from ?? FROM, to: overrides.to ?? MERCHANT },
    }) as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }], [overrides.value ?? BigInt(intent.value)]),
  };
}

function settledEvent(overrides: {
  emitter?: Address;
  from?: Address;
  nonce?: Hex;
  merchant?: Address;
  merchantValue?: bigint;
  feeReceiver?: Address;
  feeValue?: bigint;
} = {}): Receipt['logs'][number] {
  return {
    address: overrides.emitter ?? FORWARDER,
    topics: encodeEventTopics({
      abi: EVENTS,
      eventName: 'Settled',
      args: {
        from: overrides.from ?? FROM,
        nonce: overrides.nonce ?? FORWARDER_NONCE,
        merchant: overrides.merchant ?? MERCHANT,
      },
    }) as Hex[],
    data: encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }],
      [
        overrides.merchantValue ?? BigInt(forwarderIntent.merchantValue),
        overrides.feeReceiver ?? FEE_RECEIVER,
        overrides.feeValue ?? BigInt(forwarderIntent.feeValue),
      ],
    ),
  };
}

function nonceIntent(nonce: Hex = NONCE) {
  return { lookup: 'nonce', chainId: 80002, from: FROM, nonce };
}

function req(body: unknown = intent) {
  return new Request('http://localhost/api/relay/jpyc/status', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.10',
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('IP_HASH_SECRET', 'status-test-secret-32-bytes-long!!');
  h.enabled = true;
  h.provider = 'self-host';
  h.rateAllowed = true;
  h.expiry = 'unknown';
  h.expiryDelayMs = 0;
  h.expiryThrows = false;
  h.idem = { state: 'missing' };
  h.used = false;
  h.logHash = null;
  h.rpcThrows = false;
  h.rangeLimited = false;
  h.receipt = { status: 'success', logs: [authorizationEvent(), transfer()] };
  h.receipts.clear();
  h.getReceipt.mockReset().mockImplementation(async ({ hash }: { hash: Hex }) => {
    const receipt = h.receipts.get(hash) ?? h.receipt;
    if (receipt instanceof Error) throw receipt;
    return receipt;
  });
  h.forwarder = null;
  h.signer = FROM;
  h.hint = null;
  h.claimAllowed = true;
  h.claim.mockReset().mockImplementation(async () => h.claimAllowed);
});

describe('POST /api/relay/jpyc/status', () => {
  it('署名が from に recover しなければ 400', async () => {
    h.signer = '0x9999999999999999999999999999999999999999';
    const res = await POST(req());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'signature_mismatch' });
  });

  it.each(['signed', 'nonce'] as const)('KV hash + authorization 未使用は %s lookup でも indeterminate', async (lookup) => {
    h.idem = { state: 'hash', txHash: HASH };
    const res = await POST(req(lookup === 'nonce' ? nonceIntent() : intent));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
    expect(readAuthorizationUsed).toHaveBeenCalledOnce();
  });

  it('KV 無し + authorization used + ログ発見で settled txHash', async () => {
    h.used = true;
    h.logHash = LOG_HASH;
    const res = await POST(req());
    expect(await res.json()).toEqual({
      ok: true,
      state: 'settled',
      txHash: LOG_HASH,
    });
    // tx 探しには署名の有効期限と中継の有効窓の上限 (20 分) を渡す (RPC の範囲制限で拒まれたときに範囲を絞れる)。
    // allowNarrowSearch は署名つきの照会の小分けの探索を始める前の関門 (署名つきの予算・lib/relay/statusLookupBudget.ts・
    // 本物の動きは tests/app/api/relay-jpyc-status-narrow-search.test.ts の (d))。
    expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledWith(
      80002,
      expect.any(String),
      FROM,
      expect.any(String),
      { validAfter: 0n, validBefore: 9999999999n, maxWindowSec: 1230, allowNarrowSearch: expect.any(Function) },
    );
  });

  it('used/cancelled だが有界ログ走査で見つからなければ indeterminate', async () => {
    h.used = true;
    const res = await POST(req());
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });

  it('authorization unused を返す', async () => {
    const res = await POST(req());
    expect(await res.json()).toEqual({ ok: true, state: 'unused' });
  });

  // 第 7 回レビュー A6 (再レビュー反映): 期限切れの判定を端末の時計から外すため、nonce lookup に署名の期限
  // (validBefore) を受け、unused かつ hash 記録が無いときだけ「期限切れ未使用の証明」(finalized の時刻 → その番号に
  // 固定した authorizationState → canonical hash) を取り expiry: 'expired' | 'live' を付ける。証明が取れなければ付けない。
  describe('unused の期限切れ証明 (expiry)', () => {
    const VALID_BEFORE = '1800000000';
    const withExpiry = () => req({ ...nonceIntent(), validBefore: VALID_BEFORE });

    it.each(['expired', 'live'] as const)('証明が %s なら unused に expiry を付け、署名の期限をそのまま渡す', async (expiry) => {
      h.expiry = expiry;
      const res = await POST(withExpiry());
      expect(await res.json()).toEqual({ ok: true, state: 'unused', expiry });
      expect(readAuthorizationExpiry).toHaveBeenCalledWith(80002, TOKEN, FROM, NONCE, 1800000000n);
    });

    it('証明が unknown なら従来どおりの unused (expiry なし)', async () => {
      const res = await POST(withExpiry());
      expect(await res.json()).toEqual({ ok: true, state: 'unused' });
    });

    it('validBefore の無い nonce lookup は証明を読まず従来どおり', async () => {
      const res = await POST(req(nonceIntent()));
      expect(await res.json()).toEqual({ ok: true, state: 'unused' });
      expect(readAuthorizationExpiry).not.toHaveBeenCalled();
    });

    it('証明の読み取りが遅い (3 秒超) ときは証明なしの unused を従来どおり返す', async () => {
      vi.useFakeTimers();
      try {
        h.expiry = 'expired';
        h.expiryDelayMs = 60_000;
        const pending = POST(withExpiry());
        await vi.advanceTimersByTimeAsync(3_000);
        const res = await pending;
        expect(await res.json()).toEqual({ ok: true, state: 'unused' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('証明の読み取りが失敗しても unused を従来どおり返す (status 本体へ波及させない)', async () => {
      h.expiryThrows = true;
      const res = await POST(withExpiry());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, state: 'unused' });
    });

    it('hash 記録があって unused (置換/未確定) は証明を読まず indeterminate のまま', async () => {
      h.expiry = 'expired';
      h.idem = { state: 'hash', txHash: HASH };
      const res = await POST(withExpiry());
      expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
      expect(readAuthorizationExpiry).not.toHaveBeenCalled();
    });

    it('settled 経路 (used) は証明を読まない', async () => {
      h.expiry = 'expired';
      h.used = true;
      h.logHash = LOG_HASH;
      const res = await POST(withExpiry());
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(readAuthorizationExpiry).not.toHaveBeenCalled();
    });

    it.each([['abc'], [12], ['-1'], ['']])('不正な validBefore (%j) は 400', async (validBefore) => {
      const res = await POST(req({ ...nonceIntent(), validBefore }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_payload' });
      expect(readIdempotency).not.toHaveBeenCalled();
    });
  });

  // 2026-11-24 外部の接続元が境界の値を試した: forwarder の照会の 4 つの欄は parse の中で buildForwarderNonce が uint256 として
  // 符号化するので、2^256 以上だと viem が投げて 500 になっていた。入らない値は 400 invalid_payload (署名の確認に進まない)。
  describe('forwarder の照会の数の欄は uint256 に入るものだけ', () => {
    const OVER = (2n ** 256n).toString();
    const MAX = (2n ** 256n - 1n).toString();

    it.each(['merchantValue', 'feeValue', 'validAfter', 'validBefore'])('%s が 2^256 なら 400 invalid_payload (署名の確認に進まない)', async (field) => {
      h.forwarder = FORWARDER;
      const res = await POST(req({ ...forwarderIntent, [field]: OVER }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_payload' });
      expect(recoverReceiveWithAuthorizationSigner).not.toHaveBeenCalled();
    });

    it.each(['merchantValue', 'feeValue', 'validAfter', 'validBefore'])('%s が 2^256 - 1 なら形の確認は通り、署名の確認に進む', async (field) => {
      h.forwarder = FORWARDER;
      const res = await POST(req({ ...forwarderIntent, [field]: MAX }));
      expect(await res.json()).not.toEqual({ ok: false, error: 'invalid_payload' });
      expect(recoverReceiveWithAuthorizationSigner).toHaveBeenCalledOnce();
    });

    it('先頭に 0 を並べた正しい値は、main と同じく受け付ける (署名の確認に進む)', async () => {
      h.forwarder = FORWARDER;
      const res = await POST(req({ ...forwarderIntent, validAfter: '0'.repeat(79) }));
      expect(await res.json()).not.toEqual({ ok: false, error: 'invalid_payload' });
      expect(recoverReceiveWithAuthorizationSigner).toHaveBeenCalledOnce();
    });

    it('1,000 桁の数も 400 invalid_payload (BigInt にする前に桁で断る)', async () => {
      h.forwarder = FORWARDER;
      const res = await POST(req({ ...forwarderIntent, merchantValue: '9'.repeat(1000) }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_payload' });
    });
  });

  it('nonce lookup は署名なしで同じ read-only 状態を照会する', async () => {
    h.used = true;
    h.logHash = LOG_HASH;
    const res = await POST(
      req({
        lookup: 'nonce',
        chainId: 80002,
        from: FROM,
        nonce: NONCE,
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      state: 'settled',
      txHash: LOG_HASH,
    });
    expect(readIdempotency).toHaveBeenCalledWith(
      'relay:idem:',
      80002,
      FROM,
      NONCE,
    );
    expect(readAuthorizationUsed).toHaveBeenCalledWith(
      80002,
      expect.any(String),
      FROM,
      NONCE,
    );
    // 再読み込み後の照会 (nonce だけ) は有効期限を持たないので、範囲を絞った検索 (window) は渡さない
    expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledWith(
      80002,
      expect.any(String),
      FROM,
      NONCE,
      undefined,
    );
    expect(recoverTransferAuthorizationSigner).not.toHaveBeenCalled();
  });

  // 第 9 回レビュー A-3: 再読み込み後の照会 (nonce だけ) も client は署名の validBefore を送る
  // (lib/relay/relayIntentRecovery.ts)。それがあれば tx 探しにも窓を渡し、RPC が直近 10,000 ブロックの 1 回の検索を
  // 範囲制限で拒んでも、署名が使われうる時刻のブロックに絞って探す (決済済みが期限まで indeterminate にならない)。
  describe('nonce lookup の validBefore から tx 探しの窓を作る (A-3)', () => {
    const VALID_BEFORE = '1800000000';
    // 照会の窓 = 中継の有効窓の上限 20 分 + 時計のずれの余裕 30 秒 (lib/relay/validityWindow.ts)
    const LOOKUP_WINDOW_SEC = 1230;
    const withValidBefore = (validBefore: string = VALID_BEFORE, nonce: Hex = NONCE) =>
      req({ ...nonceIntent(nonce), validBefore });
    // 探索は validAfter + 1 から探すので、validAfter = validBefore − 1230 − 1 にして validBefore − 1230 のブロックから探す。
    // allowNarrowSearch は署名なしの照会の小分けの探索を始める前の関門 (チェーン単位の予算・lib/relay/statusLookupBudget.ts)。
    const nonceWindow = (validAfter: bigint, validBefore: bigint) => ({
      validAfter,
      validBefore,
      maxWindowSec: LOOKUP_WINDOW_SEC,
      allowNarrowSearch: expect.any(Function),
    });

    it('validBefore があれば窓 (validBefore − 1230 秒 〜 validBefore・上限 1230 秒) と予算の関門つきで tx を探す', async () => {
      h.used = true;
      h.logHash = LOG_HASH;
      const res = await POST(withValidBefore());
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledWith(
        80002, TOKEN, FROM, NONCE, nonceWindow(1800000000n - BigInt(LOOKUP_WINDOW_SEC) - 1n, 1800000000n),
      );
    });

    it('validBefore が窓より小さければ下限は 0 (負にしない)', async () => {
      h.used = true;
      h.logHash = LOG_HASH;
      await POST(withValidBefore('1000'));
      expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledWith(80002, TOKEN, FROM, NONCE, nonceWindow(0n, 1000n));
    });

    it('10,000 ブロックの検索が範囲制限で拒まれても、窓で見つけた tx の receipt を照合して settled', async () => {
      h.used = true;
      h.logHash = LOG_HASH;
      h.rangeLimited = true;
      const res = await POST(withValidBefore());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(h.getReceipt).toHaveBeenCalledWith({ hash: LOG_HASH });
    });

    it('forwarder の nonce lookup も validBefore から窓を作る', async () => {
      h.forwarder = FORWARDER;
      h.used = true;
      h.logHash = LOG_HASH;
      h.rangeLimited = true;
      h.receipt.logs = [settledEvent()];
      const res = await POST(withValidBefore(VALID_BEFORE, FORWARDER_NONCE));
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledWith(
        80002, TOKEN, FROM, FORWARDER_NONCE, nonceWindow(1800000000n - BigInt(LOOKUP_WINDOW_SEC) - 1n, 1800000000n),
      );
    });

    it('窓で見つけた tx でも receipt が対象の支払いと合わなければ settled にしない (照合は従来どおり)', async () => {
      h.used = true;
      h.logHash = LOG_HASH;
      h.rangeLimited = true;
      h.receipt.logs = [authorizationEvent({ nonce: OTHER_NONCE }), transfer()];
      const res = await POST(withValidBefore());
      expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
    });

    it('validBefore の無い nonce lookup は従来どおり窓なしで探し、範囲制限で拒まれれば indeterminate', async () => {
      h.used = true;
      h.logHash = LOG_HASH;
      h.rangeLimited = true;
      const res = await POST(req(nonceIntent()));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
      expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledWith(80002, TOKEN, FROM, NONCE, undefined);
    });

    it('unused の期限切れ証明は従来どおり validBefore そのものを使い、tx 探しは呼ばない', async () => {
      h.expiry = 'expired';
      const res = await POST(withValidBefore());
      expect(await res.json()).toEqual({ ok: true, state: 'unused', expiry: 'expired' });
      expect(readAuthorizationExpiry).toHaveBeenCalledWith(80002, TOKEN, FROM, NONCE, 1800000000n);
      expect(findAuthorizationUsedTransactionHash).not.toHaveBeenCalled();
    });

    it('期限切れ証明は nonce lookup だけ (窓を持つ署名付き照会の unused は証明を読まない)', async () => {
      h.expiry = 'expired';
      const res = await POST(req());
      expect(await res.json()).toEqual({ ok: true, state: 'unused' });
      expect(readAuthorizationExpiry).not.toHaveBeenCalled();
    });
  });

  it.each([
    [{ lookup: 'nonce', chainId: 1, from: FROM, nonce: NONCE }],
    [{ lookup: 'nonce', chainId: 80002, from: 'not-an-address', nonce: NONCE }],
    [{ lookup: 'nonce', chainId: 80002, from: FROM, nonce: '0x1234' }],
  ])('不正な nonce lookup は 400', async (body) => {
    const res = await POST(req(body));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'invalid_payload' });
    expect(readIdempotency).not.toHaveBeenCalled();
  });

  it('RPC 障害は HTTP 200 indeterminate', async () => {
    h.rpcThrows = true;
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });

  it('構成済み KV の read 障害は HTTP 200 indeterminate', async () => {
    h.idem = { state: 'indeterminate' };
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });

  it('recover payload も relay route と同形で署名確認して判定する', async () => {
    h.forwarder = '0x5555555555555555555555555555555555555555';
    const res = await POST(
      req({
        chainId: 80002,
        from: FROM,
        merchant: '0x4444444444444444444444444444444444444444',
        merchantValue: '1000000000000000000',
        feeValue: '2000000000000000000',
        validAfter: '0',
        validBefore: '9999999999',
        intentSalt: `0x${'3'.repeat(64)}`,
        signature: `0x${'2'.repeat(130)}`,
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, state: 'unused' });
  });

  it('relay-status 30/60 の IP rate limit を適用する', async () => {
    h.rateAllowed = false;
    const res = await POST(req());
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ ok: false, error: 'ip_rate_limited' });
    expect(checkIpRateLimit).toHaveBeenCalledWith(
      'relay-status',
      expect.anything(),
      30,
      60,
    );
  });

  it('既存 JPYC EIP-3009 flag OFF は 404', async () => {
    h.enabled = false;
    const res = await POST(req());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'not_found' });
  });
});

describe('relay status の成功 on-chain 証拠 (A1)', () => {
  beforeEach(() => {
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
  });

  it.each(['signed', 'nonce'] as const)('KV hash でも %s lookup の成功 receipt と対象 authorization を確認する', async (lookup) => {
    const res = await POST(req(lookup === 'nonce' ? nonceIntent() : intent));
    expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: HASH });
    expect(h.getReceipt).toHaveBeenCalledWith({ hash: HASH });
    expect(readAuthorizationUsed).toHaveBeenCalledOnce();
    expect(findAuthorizationUsedTransactionHash).not.toHaveBeenCalled();
  });

  it.each(['KV', 'log'] as const)('%s hash の reverted receipt は settled にしない', async (source) => {
    if (source === 'log') h.idem = { state: 'missing' };
    h.logHash = LOG_HASH;
    h.receipt.status = 'reverted';
    const res = await POST(req());
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });

  it.each(['TransactionReceiptNotFoundError', 'rpc unavailable'])(
    'receipt が読めない (%s) 場合は KV hash に fallback しない',
    async (reason) => {
      h.logHash = LOG_HASH;
      const error = new Error(reason);
      error.name = reason;
      h.getReceipt.mockRejectedValue(error);
      const res = await POST(req());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
      expect(logger.warn).toHaveBeenCalledTimes(2);
      for (const txHash of [HASH, LOG_HASH]) {
        expect(logger.warn).toHaveBeenCalledWith(
          'relay.jpyc.status.receipt_unreadable',
          { chainId: 80002, txHash, error },
        );
      }
    },
  );

  // 第 8 回レビュー A-01: relay は自分の tx が revert し authorization が別の tx で使用済みのとき pending を返し、
  // client は intent を保ってこの照会で解決する。KV の hash は revert した relay の tx を指すので、それを成功に
  // せず、実際に authorization を使った tx (AuthorizationUsed log) の receipt を照合して settled にする。
  it.each(['signed', 'nonce'] as const)(
    'KV hash が revert した relay の tx でも、別の tx が nonce を使っていれば %s lookup で settled',
    async (lookup) => {
      h.logHash = LOG_HASH;
      h.receipts.set(HASH, { status: 'reverted', logs: [] });
      const res = await POST(req(lookup === 'nonce' ? nonceIntent() : intent));
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(h.getReceipt).toHaveBeenCalledWith({ hash: HASH });
      expect(h.getReceipt).toHaveBeenCalledWith({ hash: LOG_HASH });
      expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledOnce();
    },
  );

  it.each(['signed', 'nonce'] as const)(
    'forwarder: KV hash が revert した relay の settle でも、別の tx の Settled があれば %s lookup で settled',
    async (lookup) => {
      h.forwarder = FORWARDER;
      h.logHash = LOG_HASH;
      h.receipts.set(HASH, { status: 'reverted', logs: [] });
      h.receipt.logs = [settledEvent()];
      const res = await POST(req(lookup === 'nonce' ? nonceIntent(FORWARDER_NONCE) : forwarderIntent));
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(h.getReceipt).toHaveBeenCalledWith({ hash: HASH });
      expect(h.getReceipt).toHaveBeenCalledWith({ hash: LOG_HASH });
    },
  );

  it('KV hash があっても authorizationState の RPC 障害は indeterminate', async () => {
    h.rpcThrows = true;
    const res = await POST(req());
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });

  it.each(['different payment', 'missing receipt'] as const)(
    'KV の %s を使わず AuthorizationUsed log の成功 receipt へ回復する',
    async (reason) => {
      h.logHash = LOG_HASH;
      h.receipts.set(HASH, reason === 'missing receipt'
        ? new Error('receipt not found')
        : { status: 'success', logs: [authorizationEvent({ nonce: OTHER_NONCE }), transfer()] });
      const res = await POST(req());
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(h.getReceipt).toHaveBeenCalledWith({ hash: LOG_HASH });
      if (reason === 'missing receipt') {
        expect(logger.warn).toHaveBeenCalledOnce();
        expect(logger.warn).toHaveBeenCalledWith(
          'relay.jpyc.status.receipt_unreadable',
          { chainId: 80002, txHash: HASH, error: h.receipts.get(HASH) },
        );
      } else {
        expect(logger.warn).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ['no events', () => []],
    ['transfer only', () => [transfer()]],
    ['authorization only', () => [authorizationEvent()]],
    ['cancelled + unrelated transfer', () => [authorizationEvent({ eventName: 'AuthorizationCanceled' }), transfer()]],
    ['other nonce at same merchant', () => [authorizationEvent({ nonce: OTHER_NONCE }), transfer()]],
    ['other authorizer', () => [authorizationEvent({ authorizer: OTHER }), transfer()]],
    ['fake AuthorizationUsed emitter', () => [authorizationEvent({ emitter: OTHER }), transfer()]],
    ['wrong token transfer', () => [authorizationEvent(), transfer({ emitter: OTHER })]],
    ['wrong sender transfer', () => [authorizationEvent(), transfer({ from: OTHER })]],
  ] as const)('%s は signed / nonce lookup のどちらも成功証拠にしない', async (_reason, logs) => {
    h.receipt.logs = logs();
    h.logHash = LOG_HASH;
    for (const body of [intent, nonceIntent()]) {
      const res = await POST(req(body));
      expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
    }
  });

  it.each([
    ['recipient', { to: OTHER }],
    ['amount too low', { value: BigInt(intent.value) - 1n }],
    ['amount too high', { value: BigInt(intent.value) + 1n }],
  ] as const)('signed free intent の %s 不一致は settled にしない', async (_field, override) => {
    h.receipt.logs = [authorizationEvent(), transfer(override)];
    const res = await POST(req());
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });

  it('free batch 内に同じ宛先への別 Transfer があっても対象送金を照合する', async () => {
    h.receipt.logs.push(authorizationEvent({ nonce: OTHER_NONCE }), transfer());
    const res = await POST(req());
    expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: HASH });
  });

  it.each(['signed', 'nonce'] as const)('forwarder の %s lookup は一致する Settled event で成功する', async (lookup) => {
    h.forwarder = FORWARDER;
    h.receipt.logs = [settledEvent({ nonce: OTHER_NONCE }), settledEvent()];
    const res = await POST(req(lookup === 'nonce' ? nonceIntent(FORWARDER_NONCE) : forwarderIntent));
    expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: HASH });
    expect(h.getReceipt).toHaveBeenCalledWith({ hash: HASH });
  });

  // 2026-12 の監査 R2-H-05: 署名つきの照会 (素の transfer・forwarder の settlement の 2 つの形) も、小分けの探索の前に
  // 関門を通す。本物の finder と予算での動きは tests/app/api/relay-jpyc-status-narrow-search.test.ts の (d)。
  describe('署名つきの照会の小分けの探索の関門', () => {
    // 既定は「中継が送った記録が無い」照会 (外側の describe は hash を置く)
    const rangeLimitedUsed = () => {
      h.used = true;
      h.idem = { state: 'missing' };
      h.logHash = LOG_HASH;
      h.rangeLimited = true;
    };

    it('素の transfer の形: 署名の nonce で signed の予算を引き、断られたら indeterminate', async () => {
      rangeLimitedUsed();
      h.claimAllowed = false;
      const res = await POST(req());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
      expect(h.claim.mock.calls).toEqual([[80002, FROM, NONCE, 'signed']]);
    });

    it('forwarder の settlement の形: forwarder の nonce で signed の予算を引き、断られたら indeterminate', async () => {
      h.forwarder = FORWARDER;
      rangeLimitedUsed();
      h.receipt.logs = [settledEvent()];
      h.claimAllowed = false;
      const res = await POST(req(forwarderIntent));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
      expect(h.claim.mock.calls).toEqual([[80002, FROM, FORWARDER_NONCE, 'signed']]);
    });

    it('forwarder の settlement の形: 関門が許せば探して settled', async () => {
      h.forwarder = FORWARDER;
      rangeLimitedUsed();
      h.receipt.logs = [settledEvent()];
      const res = await POST(req(forwarderIntent));
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(h.claim.mock.calls).toEqual([[80002, FROM, FORWARDER_NONCE, 'signed']]);
    });

    it('中継が送った記録 (hash) があり、その receipt が合わないときは relayed の予算を引く', async () => {
      rangeLimitedUsed();
      h.idem = { state: 'hash', txHash: HASH };
      h.receipts.set(HASH, { status: 'reverted', logs: [] });
      const res = await POST(req());
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(h.claim.mock.calls).toEqual([[80002, FROM, NONCE, 'relayed']]);
    });

    it.each([
      ['素の transfer', null, () => req()],
      ['forwarder の settlement', FORWARDER, () => req(forwarderIntent)],
    ] as const)('%s の形: 署名が合わなければ 400 signature_mismatch で、探しも関門も引かない', async (_name, forwarder, build) => {
      h.forwarder = forwarder;
      rangeLimitedUsed();
      h.signer = '0x9999999999999999999999999999999999999999';
      const res = await POST(build());
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'signature_mismatch' });
      expect(findAuthorizationUsedTransactionHash).not.toHaveBeenCalled();
      expect(h.claim).not.toHaveBeenCalled();
    });

    it('広い検索が通れば関門を引かない', async () => {
      h.idem = { state: 'missing' };
      h.logHash = LOG_HASH;
      expect(await (await POST(req())).json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
      expect(h.claim).not.toHaveBeenCalled();
    });
  });

  it('forwarder は AuthorizationUsed log から再解決した receipt も照合する', async () => {
    h.forwarder = FORWARDER;
    h.logHash = LOG_HASH;
    h.receipts.set(HASH, { status: 'success', logs: [settledEvent({ nonce: OTHER_NONCE })] });
    h.receipt.logs = [settledEvent()];
    const res = await POST(req(forwarderIntent));
    expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
  });

  it.each([
    ['other nonce', () => [settledEvent({ nonce: OTHER_NONCE })]],
    ['other payer', () => [settledEvent({ from: OTHER })]],
    ['fake emitter', () => [settledEvent({ emitter: OTHER })]],
    ['direct transfer without Settled', () => [
      authorizationEvent({ nonce: FORWARDER_NONCE }),
      transfer({ to: FORWARDER, value: BigInt(intent.value) + BigInt(forwarderIntent.feeValue) }),
      transfer({ from: FORWARDER }),
    ]],
  ] as const)('forwarder %s は signed / nonce lookup のどちらも成功証拠にしない', async (_reason, logs) => {
    h.forwarder = FORWARDER;
    h.receipt.logs = logs();
    h.logHash = LOG_HASH;
    for (const body of [forwarderIntent, nonceIntent(FORWARDER_NONCE)]) {
      const res = await POST(req(body));
      expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
    }
  });

  it.each([
    ['merchant', { merchant: OTHER }],
    ['merchantValue', { merchantValue: 1n }],
    ['feeReceiver', { feeReceiver: OTHER }],
    ['feeValue', { feeValue: 1n }],
  ] as const)('signed forwarder intent の %s 不一致は settled にしない', async (_field, override) => {
    h.forwarder = FORWARDER;
    h.receipt.logs = [settledEvent(override)];
    const res = await POST(req(forwarderIntent));
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });

  it('Settled event が一致しても forwarder receipt が reverted なら indeterminate', async () => {
    h.forwarder = FORWARDER;
    h.receipt = { status: 'reverted', logs: [settledEvent()] };
    const res = await POST(req(forwarderIntent));
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });
});

// 2026-11-24: 冪等の記録 (relay:idem:・30 分) が消えた後は、中継が残した 7 日の控え (relay:txhint:) で tx の receipt を
// 直接読む。無料枠の RPC は getLogs を範囲の制限で拒むので、控えが無いと決済済みでも「確認中」のままだった。
// 控えは used を確かめた後の手がかりで、unused の判定には使わない (落ちた tx の支払いを払い直せなくしない)。
describe('中継の tx の控え (冪等の記録が消えた後)', () => {
  const HINT = `0x${'c'.repeat(64)}` as Hex;

  beforeEach(() => {
    h.hint = HINT;
  });

  it.each(['signed', 'nonce'] as const)(
    '控えがあっても authorization が未使用なら %s lookup は unused のまま (控えも receipt も読まない)',
    async (lookup) => {
      const res = await POST(req(lookup === 'nonce' ? nonceIntent() : intent));
      expect(await res.json()).toEqual({ ok: true, state: 'unused' });
      expect(readRelayTxHint).not.toHaveBeenCalled();
      expect(h.getReceipt).not.toHaveBeenCalled();
    },
  );

  it('控えがあっても未使用で期限切れなら、期限切れの証明つきの unused (払い直せる)', async () => {
    h.expiry = 'expired';
    const res = await POST(req({ ...nonceIntent(), validBefore: '1800000000' }));
    expect(await res.json()).toEqual({ ok: true, state: 'unused', expiry: 'expired' });
    expect(readRelayTxHint).not.toHaveBeenCalled();
  });

  it.each(['signed', 'nonce'] as const)(
    '使用済みで控えの receipt が一致すれば %s lookup は settled (getLogs を使わない)',
    async (lookup) => {
      h.used = true;
      h.rangeLimited = true;
      const res = await POST(req(lookup === 'nonce' ? nonceIntent() : intent));
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: HINT });
      expect(readRelayTxHint).toHaveBeenCalledExactlyOnceWith(80002, FROM, NONCE);
      expect(h.getReceipt).toHaveBeenCalledExactlyOnceWith({ hash: HINT });
      expect(findAuthorizationUsedTransactionHash).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith('relay.jpyc.status.settled_by_tx_hint', { chainId: 80002 });
      // 控えの receipt は 1 回だけ・2 秒まで (再試行で止まらず、今の経路へ進める)
      expect(transportForChain).toHaveBeenCalledExactlyOnceWith(80002, { timeout: 2_000, retryCount: 0 });
    },
  );

  it.each(['signed', 'nonce'] as const)(
    'forwarder: 控えの receipt の Settled が一致すれば %s lookup は settled',
    async (lookup) => {
      h.forwarder = FORWARDER;
      h.used = true;
      h.receipt.logs = [settledEvent()];
      const res = await POST(req(lookup === 'nonce' ? nonceIntent(FORWARDER_NONCE) : forwarderIntent));
      expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: HINT });
      expect(findAuthorizationUsedTransactionHash).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['別の nonce', () => h.receipts.set(HINT, { status: 'success', logs: [authorizationEvent({ nonce: OTHER_NONCE }), transfer()] })],
    ['reverted', () => h.receipts.set(HINT, { status: 'reverted', logs: [] })],
    ['読めない', () => h.receipts.set(HINT, new Error('rpc down'))],
  ] as const)('控えの receipt が%sなら今までどおり getLogs で探す', async (_label, setup) => {
    h.used = true;
    h.logHash = LOG_HASH;
    setup();
    const res = await POST(req());
    expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
    expect(h.getReceipt).toHaveBeenCalledWith({ hash: HINT });
    expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledOnce();
  });

  it('署名付きの照会の宛先・額と控えの receipt の送金が合わなければ settled にしない (今までどおり探す)', async () => {
    h.used = true;
    h.receipts.set(HINT, { status: 'success', logs: [authorizationEvent(), transfer({ value: 1n })] });
    const res = await POST(req(intent));
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
    expect(h.getReceipt).toHaveBeenCalledWith({ hash: HINT });
    expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledOnce();
    expect(logger.info).not.toHaveBeenCalledWith('relay.jpyc.status.settled_by_tx_hint', expect.anything());
  });

  it('控えの receipt が合わず getLogs も範囲の制限で拒まれれば、今までどおり indeterminate', async () => {
    h.used = true;
    h.rangeLimited = true;
    h.receipts.set(HINT, { status: 'reverted', logs: [] });
    const res = await POST(req(nonceIntent()));
    expect(await res.json()).toEqual({ ok: true, state: 'indeterminate' });
  });

  it('冪等の記録の hash の receipt は従来どおりの transport (期限・再試行は既定) で読む', async () => {
    h.used = true;
    h.idem = { state: 'hash', txHash: HASH };
    await POST(req());
    expect(transportForChain).toHaveBeenCalledExactlyOnceWith(80002, undefined);
  });

  it('控えが無ければ今と同じ経路 (getLogs) で探す', async () => {
    h.hint = null;
    h.used = true;
    h.logHash = LOG_HASH;
    const res = await POST(req());
    expect(await res.json()).toEqual({ ok: true, state: 'settled', txHash: LOG_HASH });
    expect(readRelayTxHint).toHaveBeenCalledOnce();
    expect(findAuthorizationUsedTransactionHash).toHaveBeenCalledOnce();
  });

  it.each([
    ['hash (receipt が一致)', () => { h.idem = { state: 'hash', txHash: HASH }; }, { ok: true, state: 'settled', txHash: HASH }],
    ['hash (receipt が reverted)', () => {
      h.idem = { state: 'hash', txHash: HASH };
      h.receipts.set(HASH, { status: 'reverted', logs: [] });
      h.logHash = LOG_HASH;
    }, { ok: true, state: 'settled', txHash: LOG_HASH }],
    ['indeterminate (KV の読み取り障害)', () => { h.idem = { state: 'indeterminate' }; }, { ok: true, state: 'indeterminate' }],
  ] as const)('冪等の記録が %s のときは控えを読まず、今までどおり', async (_label, setup, expected) => {
    h.used = true;
    setup();
    const res = await POST(req());
    expect(await res.json()).toEqual(expected);
    expect(readRelayTxHint).not.toHaveBeenCalled();
  });
});
