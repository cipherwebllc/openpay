import { describe, it, expect, vi } from 'vitest';
import {
  getAddress,
  parseSignature,
  serializeCompactSignature,
  signatureToCompactSignature,
  type Address,
  type Hex,
} from 'viem';
import { logger } from '@/lib/logger';
import { privateKeyToAccount } from 'viem/accounts';
import {
  buildForwarderNonce,
  buildReceiveWithAuthorizationTypedData,
  type ForwarderSettleParams,
} from '@/lib/relay/forwarderIntent';
import {
  recoverViaForwarder,
  verifyForwarderSettle,
  type ForwarderRecoverDeps,
  type ForwarderRecoverInput,
} from '@/lib/relay/forwarderRecover';
import type {
  BudgetCheckResult,
  GasBudgetRefundToken,
  SubfloorBudgetRefundToken,
} from '@/lib/relay/relayGuards';

const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const account = privateKeyToAccount(PK);
const JPYC: Address = '0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29';
const FORWARDER: Address = '0x4444444444444444444444444444444444444444';
const FEE_RECEIVER: Address = '0x3333333333333333333333333333333333333333';
const MERCHANT: Address = '0x2222222222222222222222222222222222222222';
const CHAIN = 80002;
const NOW = 1_800_000_000;
const FEE = 2n * 10n ** 18n;
const GAS_BUDGET_TOKEN =
  'relay:budget:80002:20260725' as GasBudgetRefundToken;
const SUBFLOOR_BUDGET_TOKEN =
  'relay:subfloor:budget:80002:20260725' as SubfloorBudgetRefundToken;

function gasBudget(
  allowed: boolean,
  consumed: boolean,
): BudgetCheckResult<GasBudgetRefundToken> {
  return consumed
    ? { allowed, consumed: true, refundToken: GAS_BUDGET_TOKEN }
    : { allowed, consumed: false, refundToken: null };
}

function subfloorBudget(
  allowed: boolean,
  consumed: boolean,
): BudgetCheckResult<SubfloorBudgetRefundToken> {
  return consumed
    ? { allowed, consumed: true, refundToken: SUBFLOOR_BUDGET_TOKEN }
    : { allowed, consumed: false, refundToken: null };
}

function makeParams(
  over: Partial<ForwarderSettleParams> = {},
): ForwarderSettleParams {
  return {
    from: account.address,
    merchant: MERCHANT,
    merchantValue: 1000n * 10n ** 18n,
    feeReceiver: FEE_RECEIVER,
    feeValue: FEE,
    validAfter: 0n,
    validBefore: BigInt(NOW + 60),
    intentSalt: `0x${'22'.repeat(32)}`,
    ...over,
  };
}

async function sign(params: ForwarderSettleParams): Promise<Hex> {
  const t = buildReceiveWithAuthorizationTypedData(params, CHAIN, JPYC, FORWARDER);
  return account.signTypedData({
    domain: t.domain,
    types: t.types,
    primaryType: t.primaryType,
    message: t.message,
  });
}

async function makeInput(
  over: Partial<ForwarderSettleParams> = {},
): Promise<ForwarderRecoverInput> {
  const params = makeParams(over);
  return {
    chainId: CHAIN,
    params,
    signature: await sign(params),
    rateLimitKeys: [params.from, '1.2.3.0/24'],
  };
}

function makeDeps(
  over: Partial<ForwarderRecoverDeps> = {},
): ForwarderRecoverDeps {
  return {
    nowSec: () => NOW,
    expectedFeeValue: FEE,
    maxValue: 10n ** 30n,
    maxValidityWindowSec: 20 * 60,
    jpycAddressFor: (c) => (c === CHAIN ? JPYC : null),
    forwarderFor: (c) => (c === CHAIN ? FORWARDER : null),
    feeReceiverFor: (c) => (c === CHAIN ? FEE_RECEIVER : null),
    getBalance: vi.fn(async () => 10_000n * 10n ** 18n),
    checkRateLimit: vi.fn(async () => true),
    submit: vi.fn(async () => ({ taskId: '0xtask' })),
    pollTask: vi.fn(async () => ({
      state: 'success' as const,
      txHash: `0x${'ab'.repeat(32)}` as Hex,
    })),
    ...over,
  };
}

describe('recoverViaForwarder', () => {
  it('正常: 検証通過 → forwarder.settle submit → success', async () => {
    const deps = makeDeps();
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('success');
    expect(deps.submit).toHaveBeenCalledOnce();
    const [chainId, target] = (deps.submit as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(chainId).toBe(CHAIN);
    expect(getAddress(target)).toBe(getAddress(FORWARDER));
  });

  it('未対応 chain (forwarder 未 deploy) → rejected unsupported_chain', async () => {
    const deps = makeDeps({ forwarderFor: () => null });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'unsupported_chain' });
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('feeValue が server 権威額と不一致 → rejected fee_value_mismatch (submit せず)', async () => {
    const deps = makeDeps();
    const res = await recoverViaForwarder(await makeInput({ feeValue: FEE + 1n }), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'fee_value_mismatch' });
    expect(deps.submit).not.toHaveBeenCalled();
  });

  // CDX-2: expectedFeeValue=0 (NEXT_PUBLIC_RELAY_GAS_FEE_JPYC=0 等の誤設定) は、Eip3009Forwarder.settle が
  // feeValue==0 で ZeroValue revert する guaranteed-revert。submit 前に fee_misconfigured で弾く
  // (feeValue も 0 で一致させ fee_value_mismatch を回避し、fv=0 ガードに到達することを確認)。
  it('expectedFeeValue=0 (誤設定) → rejected fee_misconfigured (submit せず・guaranteed-revert 回避)', async () => {
    const deps = makeDeps({ expectedFeeValue: 0n });
    const res = await recoverViaForwarder(await makeInput({ feeValue: 0n }), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'fee_misconfigured' });
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('feeReceiver が config と不一致 → rejected fee_receiver_mismatch', async () => {
    const deps = makeDeps();
    const res = await recoverViaForwarder(
      await makeInput({ feeReceiver: '0x9999999999999999999999999999999999999999' }),
      deps,
    );
    expect(res).toMatchObject({ kind: 'rejected', reason: 'fee_receiver_mismatch' });
  });

  it('merchant == feeReceiver → rejected', async () => {
    const deps = makeDeps();
    const res = await recoverViaForwarder(await makeInput({ merchant: FEE_RECEIVER }), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'merchant_is_fee_receiver' });
  });

  it('merchant == address(0) → rejected zero_merchant', async () => {
    const deps = makeDeps();
    const res = await recoverViaForwarder(
      await makeInput({ merchant: '0x0000000000000000000000000000000000000000' }),
      deps,
    );
    expect(res).toMatchObject({ kind: 'rejected', reason: 'zero_merchant' });
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('merchant == forwarder → rejected (Codex P2・資金閉じ込め防止)', async () => {
    const deps = makeDeps();
    const res = await recoverViaForwarder(await makeInput({ merchant: FORWARDER }), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'merchant_is_forwarder' });
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('intentSalt=0 → rejected zero_salt', async () => {
    const deps = makeDeps();
    const res = await recoverViaForwarder(
      await makeInput({ intentSalt: `0x${'00'.repeat(32)}` }),
      deps,
    );
    expect(res).toMatchObject({ kind: 'rejected', reason: 'zero_salt' });
  });

  it('署名 mismatch (送信後に merchantValue 改竄) → rejected signature_mismatch', async () => {
    const deps = makeDeps();
    const input = await makeInput();
    // 署名は merchantValue=1000 に対して。改竄すると recover が別 nonce → 別署名者に。
    const res = await recoverViaForwarder(
      { ...input, params: { ...input.params, merchantValue: 900n * 10n ** 18n } },
      deps,
    );
    expect(res).toMatchObject({ kind: 'rejected', reason: 'signature_mismatch' });
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('残高不足 → rejected insufficient_balance', async () => {
    const deps = makeDeps({ getBalance: vi.fn(async () => 1n) });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'insufficient_balance' });
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('残高 RPC 例外は submit 前の preflight_unavailable に正規化する', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const rpcError = new Error('rpc down');
    const deps = makeDeps({
      getBalance: vi.fn(async () => {
        throw rpcError;
      }),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({
      kind: 'rejected',
      reason: 'preflight_unavailable',
      httpStatus: 503,
    });
    expect(deps.submit).not.toHaveBeenCalled();
    // 握った RPC 障害を運営が観測できる (例外は応答ではなく warn にだけ載せる)。
    expect(warn).toHaveBeenCalledWith('relay.forwarder.preflight_unavailable', {
      chainId: CHAIN,
      step: 'balanceOf',
      error: rpcError,
    });
    warn.mockRestore();
  });

  it('期限切れ (validBefore <= now) → rejected expired', async () => {
    const deps = makeDeps();
    const res = await recoverViaForwarder(
      await makeInput({ validBefore: BigInt(NOW - 1) }),
      deps,
    );
    expect(res).toMatchObject({ kind: 'rejected', reason: 'expired' });
  });

  it('rate-limit 超過 → rejected rate_limited (429)', async () => {
    const deps = makeDeps({ checkRateLimit: vi.fn(async () => false) });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'rate_limited', httpStatus: 429 });
  });

  it('rate-limit 超過は claim 後に判定され、429 では claim を release する', async () => {
    const releaseIdempotency = vi.fn(async () => {});
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      claimIdempotency: vi.fn(async () => ({ status: 'first' as const })),
      checkRateLimit: vi.fn(async () => false),
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      releaseIdempotency,
      refundGasBudget,
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'rate_limited', httpStatus: 429 });
    expect(deps.claimIdempotency).toHaveBeenCalledOnce();
    expect(releaseIdempotency).toHaveBeenCalledOnce();
    expect(deps.checkGasBudget).not.toHaveBeenCalled();
    expect(deps.submit).not.toHaveBeenCalled();
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  it('authorizationState 既使用 → pending (submit せず・二重支払い防止)', async () => {
    const deps = makeDeps({
      checkAuthorizationUsed: vi.fn(async () => true),
      checkRateLimit: vi.fn(async () => false),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('pending');
    expect(deps.checkRateLimit).not.toHaveBeenCalled();
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('authorizationState RPC 例外は submit 前の preflight_unavailable に正規化する', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const rpcError = new Error('rpc down');
    const deps = makeDeps({
      checkAuthorizationUsed: vi.fn(async () => {
        throw rpcError;
      }),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({
      kind: 'rejected',
      reason: 'preflight_unavailable',
      httpStatus: 503,
    });
    expect(deps.submit).not.toHaveBeenCalled();
    // 握った RPC 障害を運営が観測できる (例外は応答ではなく warn にだけ載せる)。
    expect(warn).toHaveBeenCalledWith('relay.forwarder.preflight_unavailable', {
      chainId: CHAIN,
      step: 'authorizationState',
      error: rpcError,
    });
    warn.mockRestore();
  });

  it('B4: 日次予算超過 (checkGasBudget false) → rejected daily_budget_exceeded (submit せず)', async () => {
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(false, false)),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({
      kind: 'rejected',
      reason: 'daily_budget_exceeded',
      httpStatus: 503,
    });
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('B4: 予算内 (checkGasBudget true) → 通常どおり submit', async () => {
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('success');
    expect(deps.submit).toHaveBeenCalledOnce();
  });

  it('B4: 予算チェックは重複ガードの後 (claim 済で予算超過 → release・Codex P1)', async () => {
    const releaseIdempotency = vi.fn(async () => {});
    const deps = makeDeps({
      claimIdempotency: vi.fn(async () => ({ status: 'first' as const })),
      checkGasBudget: vi.fn(async () => gasBudget(false, false)),
      releaseIdempotency,
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'daily_budget_exceeded' });
    expect(releaseIdempotency).toHaveBeenCalledOnce();
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('冪等性: duplicate → pending (記録済 txHash を同梱・submit せず)', async () => {
    const dupHash = `0x${'ef'.repeat(32)}` as Hex;
    const claimIdempotency = vi.fn<
      (c: number, from: Address, nonce: Hex) => Promise<{ status: 'duplicate'; txHash: Hex }>
    >(async () => ({ status: 'duplicate', txHash: dupHash }));
    const deps = makeDeps({ claimIdempotency });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({ kind: 'pending', txHash: dupHash });
    expect(deps.checkRateLimit).not.toHaveBeenCalled();
    expect(deps.submit).not.toHaveBeenCalled();
    const [, from, nonce] = claimIdempotency.mock.calls[0];
    expect(getAddress(from)).toBe(getAddress(account.address));
    expect(nonce).toMatch(/^0x[0-9a-f]{64}$/i);
  });

  it('冪等性: first → submit → success で recordRelayHash 記録', async () => {
    const recordRelayHash = vi.fn(async () => {});
    const deps = makeDeps({
      claimIdempotency: vi.fn(async () => ({ status: 'first' as const })),
      recordRelayHash,
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('success');
    expect(deps.submit).toHaveBeenCalledOnce();
    expect(recordRelayHash).toHaveBeenCalledOnce();
  });

  it('冪等性: submit throw (broadcast 前) → relay_error + claim release', async () => {
    const releaseIdempotency = vi.fn(async () => {});
    const deps = makeDeps({
      claimIdempotency: vi.fn(async () => ({ status: 'first' as const })),
      releaseIdempotency,
      submit: vi.fn(async () => {
        throw new Error('rpc down');
      }),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('relay_error');
    expect(releaseIdempotency).toHaveBeenCalledOnce();
  });

  it('poll reverted → reverted', async () => {
    const deps = makeDeps({
      pollTask: vi.fn(async () => ({ state: 'reverted' as const })),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('reverted');
  });

  it('poll pending (broadcast 後未確定) → pending', async () => {
    const deps = makeDeps({
      pollTask: vi.fn(async () => ({
        state: 'pending' as const,
        txHash: `0x${'cd'.repeat(32)}` as Hex,
      })),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('pending');
  });

  it('submit 失敗 (broadcast 前) → relay_error', async () => {
    const deps = makeDeps({
      submit: vi.fn(async () => {
        throw new Error('rpc down');
      }),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('relay_error');
  });
});

describe('recoverViaForwarder — sub-floor 専用ガード', () => {
  it('payer cap 超過は専用/共有 budget より前に既存 rate_limited で止める', async () => {
    const checkSubfloorBudget = vi.fn(async () =>
      subfloorBudget(true, true),
    );
    const checkGasBudget = vi.fn(async () => gasBudget(true, true));
    const releaseIdempotency = vi.fn(async () => {});
    const deps = makeDeps({
      claimIdempotency: vi.fn(async () => ({ status: 'first' as const })),
      releaseIdempotency,
      checkSubfloorPayerRateLimit: vi.fn(async () => false),
      checkSubfloorBudget,
      checkGasBudget,
    });

    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res).toMatchObject({
      kind: 'rejected',
      reason: 'rate_limited',
      httpStatus: 429,
    });
    expect(deps.checkSubfloorPayerRateLimit).toHaveBeenCalledWith(
      CHAIN,
      account.address,
    );
    expect(checkSubfloorBudget).not.toHaveBeenCalled();
    expect(checkGasBudget).not.toHaveBeenCalled();
    expect(releaseIdempotency).toHaveBeenCalledOnce();
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('専用日次 cap 超過は共有 budget を触らず既存 daily_budget_exceeded で止める', async () => {
    const checkGasBudget = vi.fn(async () => gasBudget(true, true));
    const refundSubfloorBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkSubfloorPayerRateLimit: vi.fn(async () => true),
      checkSubfloorBudget: vi.fn(async () => subfloorBudget(false, true)),
      refundSubfloorBudget,
      checkGasBudget,
    });

    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res).toMatchObject({
      kind: 'rejected',
      reason: 'daily_budget_exceeded',
      httpStatus: 503,
    });
    expect(checkGasBudget).not.toHaveBeenCalled();
    // cap 超過を refund すると攻撃 request 自身が枠を再び開けるため、拒否時は戻さない。
    expect(refundSubfloorBudget).not.toHaveBeenCalled();
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it('専用枠通過後に共有 cap で止まったら、未 broadcast の専用枠だけを返す', async () => {
    const refundSubfloorBudget = vi.fn(async () => {});
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkSubfloorPayerRateLimit: vi.fn(async () => true),
      checkSubfloorBudget: vi.fn(async () => subfloorBudget(true, true)),
      refundSubfloorBudget,
      checkGasBudget: vi.fn(async () => gasBudget(false, true)),
      refundGasBudget,
    });

    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res).toMatchObject({
      kind: 'rejected',
      reason: 'daily_budget_exceeded',
    });
    expect(refundSubfloorBudget).toHaveBeenCalledOnce();
    expect(refundSubfloorBudget).toHaveBeenCalledWith(
      SUBFLOOR_BUDGET_TOKEN,
    );
    // 共有 cap 超過の INCR は consumed=true でも refund しない既存契約を維持する。
    expect(refundGasBudget).not.toHaveBeenCalled();
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it.each([
    ['submit throw', undefined],
    ['poll error', { state: 'error' as const, detail: 'not broadcast' }],
  ])('%s は未 broadcast が確実なので専用/共有 budget を両方返す', async (_label, outcome) => {
    const refundSubfloorBudget = vi.fn(async () => {});
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkSubfloorPayerRateLimit: vi.fn(async () => true),
      checkSubfloorBudget: vi.fn(async () => subfloorBudget(true, true)),
      refundSubfloorBudget,
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget,
      ...(outcome
        ? { pollTask: vi.fn(async () => outcome) }
        : {
            submit: vi.fn(async () => {
              throw new Error('rpc down');
            }),
          }),
    });

    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res.kind).toBe('relay_error');
    expect(refundSubfloorBudget).toHaveBeenCalledOnce();
    expect(refundGasBudget).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'success',
      {
        state: 'success' as const,
        txHash: `0x${'ab'.repeat(32)}` as Hex,
      },
    ],
    ['reverted', { state: 'reverted' as const }],
    [
      'pending',
      {
        state: 'pending' as const,
        txHash: `0x${'cd'.repeat(32)}` as Hex,
      },
    ],
  ])('%s は broadcast 済みなので専用/共有 budget を返さない', async (
    expectedKind,
    outcome,
  ) => {
    const refundSubfloorBudget = vi.fn(async () => {});
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkSubfloorPayerRateLimit: vi.fn(async () => true),
      checkSubfloorBudget: vi.fn(async () => subfloorBudget(true, true)),
      refundSubfloorBudget,
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget,
      pollTask: vi.fn(async () => outcome),
    });

    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res.kind).toBe(expectedKind);
    expect(refundSubfloorBudget).not.toHaveBeenCalled();
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  it('専用 INCR fail-open consumed=false は submit 失敗でも refund しない', async () => {
    const refundSubfloorBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkSubfloorPayerRateLimit: vi.fn(async () => true),
      checkSubfloorBudget: vi.fn(async () => subfloorBudget(true, false)),
      refundSubfloorBudget,
      submit: vi.fn(async () => {
        throw new Error('rpc down');
      }),
    });

    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res.kind).toBe('relay_error');
    expect(refundSubfloorBudget).not.toHaveBeenCalled();
  });
});

// L3: recover 経路の日次予算 refund 配線 (free 経路 jpycRelay と同一セマンティクス)。
// refund は tx が 1 件も broadcast されなかったことが確実な失敗 ((a) submit throw → relay_error /
// (b) poll 'error' terminal → relay_error) でのみ呼び、checkGasBudget を通過した場合に限る。
// pending/reverted/success では呼ばない (broadcast 済の可能性があり枠を戻すのは不正)。
describe('recoverViaForwarder — 日次予算 refund 配線 (L3)', () => {
  it('submit throw (予算消費後) → refundGasBudget が 1 回だけ呼ばれる', async () => {
    const checkGasBudget = vi.fn(async () => gasBudget(true, true));
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget,
      refundGasBudget,
      submit: vi.fn(async () => {
        throw new Error('rpc down');
      }),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('relay_error');
    expect(checkGasBudget).toHaveBeenCalledOnce();
    expect(refundGasBudget).toHaveBeenCalledOnce();
    expect(refundGasBudget).toHaveBeenCalledWith(GAS_BUDGET_TOKEN);
  });

  it("poll 'error' terminal (予算消費後) → refundGasBudget が 1 回だけ呼ばれる", async () => {
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget,
      pollTask: vi.fn(async () => ({ state: 'error' as const, detail: 'Cancelled' })),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('relay_error');
    expect(refundGasBudget).toHaveBeenCalledOnce();
  });

  it('success → refundGasBudget は呼ばれない (broadcast 済・枠は消費したまま)', async () => {
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget,
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('success');
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  it('reverted (broadcast 済) → refundGasBudget は呼ばれない', async () => {
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget,
      pollTask: vi.fn(async () => ({ state: 'reverted' as const })),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('reverted');
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  it('pending (broadcast 後未確定) → refundGasBudget は呼ばれない (二重支払い防止)', async () => {
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget,
      pollTask: vi.fn(async () => ({
        state: 'pending' as const,
        txHash: `0x${'cd'.repeat(32)}` as Hex,
      })),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('pending');
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  it('checkGasBudget 未提供 (枠未消費) で submit throw → refundGasBudget は呼ばれない', async () => {
    const refundGasBudget = vi.fn(async () => {});
    // checkGasBudget を渡さない (= gasBudgetConsumed=false)。refund は提供されていても呼ばれない。
    const deps = makeDeps({
      refundGasBudget,
      submit: vi.fn(async () => {
        throw new Error('rpc down');
      }),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('relay_error');
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  it('予算超過 (checkGasBudget false・未消費) → refundGasBudget は呼ばれない (枠を取れていない)', async () => {
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(false, false)),
      refundGasBudget,
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'daily_budget_exceeded' });
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  // CDX-5: INCR 失敗の fail-open allow (allowed:true, consumed:false) は枠を消費していない。
  // submit が throw しても refundGasBudget を呼んではならない (INCR していないカウンタを DECR すると
  // 負に振れ cap 超過の余剰枠を与える)。recover 経路も free 経路と同一セマンティクス。
  it('INCR 失敗の fail-open allow (consumed:false) → 許可されるが submit throw でも refund しない', async () => {
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(true, false)),
      refundGasBudget,
      submit: vi.fn(async () => {
        throw new Error('rpc down');
      }),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('relay_error'); // 許可された (submit まで到達して throw)
    expect(deps.submit).toHaveBeenCalledOnce();
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  // CDX-5: INCR 成功で cap 超過 (allowed:false, consumed:true) → submit せず reject・refund しない。
  it('INCR 成功・cap 超過 (allowed:false, consumed:true) → daily_budget_exceeded・submit せず・refund しない', async () => {
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(false, true)),
      refundGasBudget,
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res).toMatchObject({ kind: 'rejected', reason: 'daily_budget_exceeded' });
    expect(deps.submit).not.toHaveBeenCalled();
    expect(refundGasBudget).not.toHaveBeenCalled();
  });

  // CDX-5: INCR 成功で cap 内 (consumed:true) で submit throw → refund する (消費枠を戻す)。
  it('INCR 成功・cap 内 (consumed:true) で submit throw → refundGasBudget 1 回', async () => {
    const refundGasBudget = vi.fn(async () => {});
    const deps = makeDeps({
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget,
      submit: vi.fn(async () => {
        throw new Error('rpc down');
      }),
    });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe('relay_error');
    expect(refundGasBudget).toHaveBeenCalledTimes(1);
  });
});

// 第 8 回レビュー A-01: forwarder.settle は誰でも呼べるので、relay の tx を mempool から写した別の tx が先に
// settle すると relay の tx は revert するが支払いは成立している。revert のときだけ commitment nonce の
// authorizationState を revert のブロックに固定して読み直し、「固定して未使用」のときだけ reverted、使用済み・
// 読めない・hash が無いときは pending (txHash なし) にする。readAuthorizationUsedAtRevert を渡さなければ従来どおり。
// x402 facilitator の settle もこの経路を通る (route の応答は tests/app/api/facilitator.test.ts)。
describe('recoverViaForwarder — revert 後の authorization 再確認 (A-01)', () => {
  const RELAY_TX = `0x${'ef'.repeat(32)}` as Hex;
  type ReadAtRevert = NonNullable<ForwarderRecoverDeps['readAuthorizationUsedAtRevert']>;

  // txHash: null = revert の hash が分からない。
  function revertedDeps(
    readAuthorizationUsedAtRevert: ReadAtRevert | undefined,
    txHash: Hex | null = RELAY_TX,
  ) {
    const checkAuthorizationUsed = vi.fn(async () => false);
    const deps = makeDeps({
      checkAuthorizationUsed,
      ...(readAuthorizationUsedAtRevert ? { readAuthorizationUsedAtRevert } : {}),
      claimIdempotency: vi.fn(async () => ({ status: 'first' as const })),
      releaseIdempotency: vi.fn(async () => {}),
      recordRelayHash: vi.fn(async () => {}),
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget: vi.fn(async () => {}),
      pollTask: vi.fn(async () => ({ state: 'reverted' as const, txHash: txHash ?? undefined })),
    });
    return { deps, checkAuthorizationUsed };
  }

  it('revert + 固定して使用済み → pending (txHash なし)・claim と予算はそのまま', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const readAtRevert = vi.fn<ReadAtRevert>(async () => true);
    const { deps } = revertedDeps(readAtRevert);
    const input = await makeInput();
    const nonce = buildForwarderNonce(input.params, CHAIN, FORWARDER);
    const res = await recoverViaForwarder(input, deps);

    expect(res).toEqual({ kind: 'pending' });
    // 再確認は poll (revert の確定) の後に、commitment nonce と revert した tx の hash で読む。
    expect(readAtRevert).toHaveBeenCalledExactlyOnceWith(CHAIN, JPYC, input.params.from, nonce, RELAY_TX);
    expect(readAtRevert.mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(deps.pollTask).mock.invocationCallOrder[0],
    );
    expect(deps.submit).toHaveBeenCalledOnce();
    // broadcast 済みの結果なので claim の解放・予算の返却はしない (従来の reverted と同じ)。
    expect(deps.releaseIdempotency).not.toHaveBeenCalled();
    expect(deps.refundGasBudget).not.toHaveBeenCalled();
    expect(deps.recordRelayHash).toHaveBeenCalledWith(CHAIN, input.params.from, nonce, RELAY_TX);
    // 運営が追えるよう revert した relay の tx を warn に残す (応答には付けない)。
    expect(warn).toHaveBeenCalledWith('relay.forwarder.reverted_authorization_used', {
      chainId: CHAIN,
      txHash: RELAY_TX,
    });
    warn.mockRestore();
  });

  it('revert + 固定して未使用 → 従来どおり reverted (txHash つき)', async () => {
    const readAtRevert = vi.fn<ReadAtRevert>(async () => false);
    const { deps } = revertedDeps(readAtRevert);
    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res).toEqual({ kind: 'reverted', txHash: RELAY_TX });
    expect(readAtRevert).toHaveBeenCalledOnce();
    expect(deps.releaseIdempotency).not.toHaveBeenCalled();
    expect(deps.refundGasBudget).not.toHaveBeenCalled();
  });

  it('revert + 固定して読めない (読み取り失敗) → pending (分からないは払い直してよいではない)・warn に残す', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const rpcError = new Error('header not found');
    const { deps } = revertedDeps(vi.fn<ReadAtRevert>(async () => {
      throw rpcError;
    }));
    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res).toEqual({ kind: 'pending' });
    expect(deps.releaseIdempotency).not.toHaveBeenCalled();
    expect(deps.refundGasBudget).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('relay.forwarder.revert_recheck_unavailable', {
      chainId: CHAIN,
      txHash: RELAY_TX,
      error: rpcError,
    });
    warn.mockRestore();
  });

  it('revert の hash が無い (固定できない) → 読まずに pending・warn に残す', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const readAtRevert = vi.fn<ReadAtRevert>(async () => false);
    const { deps } = revertedDeps(readAtRevert, null);
    const res = await recoverViaForwarder(await makeInput(), deps);

    expect(res).toEqual({ kind: 'pending' });
    expect(readAtRevert).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('relay.forwarder.revert_recheck_unavailable', {
      chainId: CHAIN,
      reason: 'no_tx_hash',
    });
    warn.mockRestore();
  });

  it('readAuthorizationUsedAtRevert を渡さなければ従来どおり reverted・読み直さない', async () => {
    for (const txHash of [RELAY_TX, null]) {
      const { deps, checkAuthorizationUsed } = revertedDeps(undefined, txHash);
      const res = await recoverViaForwarder(await makeInput(), deps);
      expect(res).toEqual({ kind: 'reverted', txHash: txHash ?? undefined });
      expect(checkAuthorizationUsed).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ['success', { state: 'success' as const, txHash: RELAY_TX }],
    ['pending', { state: 'pending' as const, txHash: RELAY_TX }],
    ['error', { state: 'error' as const, detail: 'rpc_unavailable' }],
  ])('poll が %s のときは再確認しない', async (_label, outcome) => {
    const readAtRevert = vi.fn<ReadAtRevert>(async () => true);
    const deps = makeDeps({ readAuthorizationUsedAtRevert: readAtRevert, pollTask: vi.fn(async () => outcome) });
    const res = await recoverViaForwarder(await makeInput(), deps);
    expect(res.kind).toBe(outcome.state === 'error' ? 'relay_error' : outcome.state);
    expect(readAtRevert).not.toHaveBeenCalled();
  });
});

// 外部の監査 M-09: 入口は isHex だけなので、65 byte でない署名が共有の検証 (verifyForwarderSettle) まで届く。viem の
// recover は 1 文字欠けた署名 (0x + 129 文字) を 65 byte と数えて受け付け、v が 28 (末尾 1c → 1) なら from を返す。
// そのまま進むと relayBroadcast の encodeCalldata が冪等の claim と日次予算の確保の後で throw し、枠が戻らないまま 500 に
// なる。recover の前に形で断る (recover relay・売上の移動・x402 facilitator・お店の端末の受け渡しが同じ検証を通る)。
describe('verifyForwarderSettle / recoverViaForwarder — 署名は 65 byte (0x + 130 文字) だけ', () => {
  // 末尾の v が 28 (1c) の署名: 末尾 1 文字を落とすと v = 1 と読まれ、recover が from を返す (形の確かめが無ければ先へ進む)。
  async function inputWithV28(): Promise<ForwarderRecoverInput> {
    for (let i = 1; i <= 64; i++) {
      const input = await makeInput({ intentSalt: `0x${i.toString(16).padStart(64, '0')}` });
      if (input.signature.endsWith('1c')) return input;
    }
    throw new Error('v = 28 の署名を作れなかった');
  }

  function guardedDeps() {
    return makeDeps({
      checkAuthorizationUsed: vi.fn(async () => false),
      claimIdempotency: vi.fn(async () => ({ status: 'first' as const })),
      releaseIdempotency: vi.fn(async () => {}),
      recordRelayHash: vi.fn(async () => {}),
      checkSubfloorPayerRateLimit: vi.fn(async () => true),
      checkSubfloorBudget: vi.fn(async () => subfloorBudget(true, true)),
      refundSubfloorBudget: vi.fn(async () => {}),
      checkGasBudget: vi.fn(async () => gasBudget(true, true)),
      refundGasBudget: vi.fn(async () => {}),
    });
  }

  const MANGLED: [string, (sig: Hex) => Hex, number][] = [
    ['129 文字 (末尾の 1 文字が欠けた)', (sig) => sig.slice(0, -1) as Hex, 129],
    ['131 文字 (1 文字多い)', (sig) => `${sig}0` as Hex, 131],
    [
      '128 文字 (EIP-2098 の 64 byte)',
      (sig) => serializeCompactSignature(signatureToCompactSignature(parseSignature(sig))),
      128,
    ],
    ['132 文字 (1 byte 多い)', (sig) => `${sig}00` as Hex, 132],
  ];

  it.each(MANGLED)(
    '%s → 400 signature_invalid (claim・rate-limit・予算・RPC に触れない)',
    async (_label, mangle, hexLength) => {
      const input = await inputWithV28();
      const signature = mangle(input.signature);
      expect(signature.length - 2).toBe(hexLength);
      const deps = guardedDeps();
      const res = await recoverViaForwarder({ ...input, signature }, deps);
      expect(res).toEqual({ kind: 'rejected', httpStatus: 400, reason: 'signature_invalid' });
      expect(deps.getBalance).not.toHaveBeenCalled();
      expect(deps.checkAuthorizationUsed).not.toHaveBeenCalled();
      expect(deps.claimIdempotency).not.toHaveBeenCalled();
      expect(deps.releaseIdempotency).not.toHaveBeenCalled();
      expect(deps.checkRateLimit).not.toHaveBeenCalled();
      expect(deps.checkSubfloorPayerRateLimit).not.toHaveBeenCalled();
      expect(deps.checkSubfloorBudget).not.toHaveBeenCalled();
      expect(deps.refundSubfloorBudget).not.toHaveBeenCalled();
      expect(deps.checkGasBudget).not.toHaveBeenCalled();
      expect(deps.refundGasBudget).not.toHaveBeenCalled();
      expect(deps.submit).not.toHaveBeenCalled();
    },
  );

  // x402 facilitator の /verify とお店の端末の受け渡しは、broadcast を伴わない verifyForwarderSettle だけを呼ぶ。
  it.each(MANGLED)('検証だけの入口 (verifyForwarderSettle) でも %s は signature_invalid', async (_label, mangle) => {
    const input = await inputWithV28();
    const deps = guardedDeps();
    const res = await verifyForwarderSettle({ ...input, signature: mangle(input.signature) }, deps);
    expect(res).toEqual({
      ok: false,
      result: { kind: 'rejected', httpStatus: 400, reason: 'signature_invalid' },
    });
    expect(deps.getBalance).not.toHaveBeenCalled();
  });

  it('形より前の検証の応答は変えない (手数料の不一致は 65 byte でない署名でも fee_value_mismatch)', async () => {
    const input = await inputWithV28();
    const deps = guardedDeps();
    const res = await recoverViaForwarder(
      {
        ...input,
        params: { ...input.params, feeValue: FEE + 1n },
        signature: input.signature.slice(0, -1) as Hex,
      },
      deps,
    );
    expect(res).toMatchObject({ kind: 'rejected', reason: 'fee_value_mismatch' });
  });

  it('130 文字の正しい署名は今までどおり claim → 予算 → submit へ進む', async () => {
    const input = await inputWithV28();
    expect(input.signature).toMatch(/^0x[0-9a-f]{130}$/);
    const deps = guardedDeps();
    const res = await recoverViaForwarder(input, deps);
    expect(res.kind).toBe('success');
    expect(deps.claimIdempotency).toHaveBeenCalledOnce();
    expect(deps.checkGasBudget).toHaveBeenCalledOnce();
    expect(deps.submit).toHaveBeenCalledOnce();
  });
});
