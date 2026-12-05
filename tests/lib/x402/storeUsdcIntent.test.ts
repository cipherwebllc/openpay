// @vitest-environment node
// TypeScript parser/reconciler coverage stays in the regular CI job. These fixed
// KV replies never evaluate, inspect, or simulate a Lua script's side effects.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import fixture from '../../fixtures/x402/storeUsdcIntent.json';

const h = vi.hoisted(() => ({
  reads: new Map<string, (string | null)[]>(),
  kvGet: vi.fn(), kvEval: vi.fn(), warn: vi.fn(),
  verify: vi.fn(), used: vi.fn(), expired: vi.fn(), anchor: vi.fn(), transactions: vi.fn(), cancel: vi.fn(), reached: vi.fn(), usedElsewhere: vi.fn(),
  associate: vi.fn(), select: vi.fn(), release: vi.fn(),
  bounded: vi.fn(), BOUNDED: { bounded: true },
}));
vi.mock('@/lib/kv', () => ({ kvGet: h.kvGet, kvEval: h.kvEval }));
vi.mock('@/lib/logger', () => ({ logger: { warn: h.warn } }));
vi.mock('@/lib/x402/hostedStore', () => ({ hostedContentKey: (id: string, rev: number) => `x402:hosted:${id}:content:${rev}` }));
vi.mock('@/lib/x402/storeRailSelection', () => ({ associateStoreRailIntent: h.associate, claimStoreRailSelection: h.select, releaseActiveStoreRail: h.release }));
vi.mock('@/lib/x402/storeUsdcOnchain', () => ({
  STORE_USDC_ADDRESS: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', STORE_USDC_CHAIN_ID: 8453,
  verifyStoreUsdcOnchain: h.verify, readStoreUsdcAuthorizationState: h.used,
  storeUsdcAuthorizationExpiredUnused: h.expired, readStoreUsdcAnchorBlock: h.anchor,
  findStoreUsdcAuthorizationTransactions: h.transactions, storeUsdcBoundedClient: h.bounded,
  findStoreUsdcAuthorizationCancel: h.cancel, storeUsdcBlockReachedTime: h.reached,
  proveStoreUsdcAuthorizationUsedElsewhere: h.usedElsewhere,
}));

import {
  claimSignedStoreUsdcIntent, claimStoreUsdcSettlement, createQuotedStoreUsdcIntent,
  finalizeStoreUsdcPurchase, findStoreUsdcIntentByNonce, getStoreUsdcIntent,
  markStoreUsdcIndeterminate, parseStoreUsdcIntent, readSettledStoreUsdcAccess,
  reconcilePendingStoreUsdcPurchases, reconcileStoreUsdcIntent, recordStoreUsdcTransaction,
  storeUsdcAuthorizationHash, storeUsdcIntentKey, storeUsdcNonce, storeUsdcNonceIntentKey,
  storeUsdcPendingKey, STORE_USDC_RECONCILE_BATCH_SIZE, STORE_USDC_RECONCILE_MAX_DEFERRED,
  type QuotedStoreUsdcIntent, type SettledStoreUsdcIntent, type SettlingStoreUsdcIntent,
  type StoreUsdcAuthorizationClaim,
} from '@/lib/x402/storeUsdcIntent';
import { hostedPurchaseRecordKey, purchaseOwnershipKey } from '@/lib/x402/purchaseIntent';
import { STORE_RECONCILE_CURSOR_RESERVE_MS, STORE_RECONCILE_PAGE_RPC_TIMEOUT_MS } from '@/lib/x402/reconcileBudget';
import { paymentClaimKey } from '@/lib/paymentClaim';

const quoted = fixture.quoted as QuotedStoreUsdcIntent;
const active = fixture.active as SettlingStoreUsdcIntent;
const settled = fixture.settled as SettledStoreUsdcIntent;
const signed = { ...active, state: 'signed' as const };
const SALT = active.intentSalt;
const TX = settled.txHash;
const NOW = active.leaseUntil + 10_000;
const key = storeUsdcIntentKey(SALT);
function reads(key: string, ...values: unknown[]) {
  h.reads.set(key, values.map((value) => value === null ? null : JSON.stringify(value)));
}
function accessReads() {
  reads(key, settled);
  reads(purchaseOwnershipKey(active.claim.payer, active.resourceId), fixture.ownership);
  reads(hostedPurchaseRecordKey(active.chainId, TX), fixture.purchase);
  h.reads.set(paymentClaimKey(active.chainId, TX), [`r:store:${SALT}`]);
}
const signInput = () => ({ intentSalt: SALT, claim: active.claim, authorizationHash: storeUsdcAuthorizationHash(active.claim), now: active.signedAt });

beforeEach(() => {
  vi.clearAllMocks();
  h.reads.clear();
  h.kvGet.mockReset().mockImplementation(async (key: string) => {
    const replies = h.reads.get(key);
    return { ok: true, value: replies && replies.length > 1 ? replies.shift()! : replies?.[0] ?? null };
  });
  h.kvEval.mockReset().mockResolvedValue({ ok: true, value: 1 });
  h.verify.mockReset().mockResolvedValue({ ok: true, state: 'confirmed', blockNumber: 100n });
  h.used.mockReset().mockResolvedValue(true);
  h.expired.mockReset().mockResolvedValue(false);
  h.anchor.mockReset().mockResolvedValue(114n);
  h.transactions.mockReset().mockResolvedValue([]);
  h.cancel.mockReset().mockResolvedValue({ evidence: null, unfinalized: false });
  // 既定は「ページの最後のブロックの時刻がまだ validBefore より前」= 取り消しを探さない (探索の前と同じ動き)。
  // 探す側は末尾の「取り消し」の describe が true にする。
  h.reached.mockReset().mockResolvedValue(false);
  h.usedElsewhere.mockReset().mockResolvedValue({ evidence: null, retry: false });
  // warn の実装 (記録の失敗を仕込むテスト) を次のテストへ持ち越さない。
  h.warn.mockReset();
  h.associate.mockReset().mockResolvedValue({ ok: true, parentIntentId: quoted.parentIntentId });
  h.select.mockReset().mockResolvedValue({ ok: true, kind: 'claimed' });
  h.release.mockReset().mockResolvedValue(true);
  h.bounded.mockReset().mockReturnValue(h.BOUNDED);
  reads(key, active);
});

describe('Store USDC parsers (regular coverage)', () => {
  it('nonce は server intentSalt から決定論的に導出し、別 intent では変わる', () => {
    expect(storeUsdcNonce(SALT)).toBe(quoted.nonce);
    expect(storeUsdcNonce(SALT)).not.toBe(storeUsdcNonce(`0x${'34'.repeat(32)}`));
  });

  it('parser は quote snapshot の amount/rate/fetchedAt/expiry/nonce 改竄を全て拒否', () => {
    for (const patch of [
      { usdcQuoteAtomic: '1999999' }, { rateScaled: '149999999' },
      { rateFetchedAt: quoted.rateFetchedAt - 1 }, { fxQuoteExpiresAt: quoted.fxQuoteExpiresAt - 1 },
      { nonce: `0x${'99'.repeat(32)}` },
    ]) expect(parseStoreUsdcIntent(JSON.stringify({ ...quoted, ...patch }))).toBeNull();
  });

  it.each([quoted, active, settled, signed, { ...active, state: 'indeterminate', indeterminateAt: NOW }, { ...active, state: 'failed_prebroadcast', failedAt: NOW, failureReason: 'authorization_expired_unused', txHash: TX }])('accepts a valid $state fixture', (intent) => {
    expect(parseStoreUsdcIntent(JSON.stringify(intent))).toMatchObject({ state: intent.state, bindingHash: quoted.bindingHash });
  });

  it.each(['wrong-failure-reason', 'malformed-expired-hash'] as const)('rejects a failed record with %s', (scenario) => {
    expect(parseStoreUsdcIntent(JSON.stringify({
      ...active, state: 'failed_prebroadcast', failedAt: NOW,
      failureReason: scenario === 'wrong-failure-reason' ? 'prebroadcast_rejection' : 'authorization_expired_unused',
      txHash: scenario === 'malformed-expired-hash' ? '0x1234' : TX,
    }))).toBeNull();
  });

  it.each([null, 42, '{broken', 'false', '42', '"scalar"'])('corrupt record %s fails before CAS instead of minting an entitlement', async (raw) => {
    expect(parseStoreUsdcIntent(raw)).toBeNull();
    h.reads.set(key, [String(raw)]);
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT })).toEqual({ ok: false, reason: 'corrupt' });
    expect(await recordStoreUsdcTransaction({ intentSalt: SALT, attemptId: active.attemptId, txHash: TX })).toBe('conflict');
    expect(await finalizeStoreUsdcPurchase({ intentSalt: SALT, txHash: TX })).toEqual({ ok: false, reason: 'corrupt' });
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  it.each([{ reconcileFromBlock: '01' }, { nextReconcileAt: -1 }, { chainId: 1 }, { contentRef: 'wrong' }, { rounding: 'floor' }, { state: 'other' }, { attemptId: 'bad' }, { txHash: 'bad' }])('rejects malformed fields %j', (patch) => {
    expect(parseStoreUsdcIntent(JSON.stringify({ ...active, ...patch }))).toBeNull();
  });
});

describe('Store USDC TypeScript admission and KV reply handling', () => {
  it('builds an immutable server quote and handles create conflicts', async () => {
    const input = { ...quoted, payer: quoted.payerHint, anchorBlock: BigInt(quoted.anchorBlock), now: quoted.createdAt };
    expect(await createQuotedStoreUsdcIntent(input)).toEqual({ ok: true, intent: quoted });
    h.kvEval.mockResolvedValue({ ok: true, value: 0 });
    expect(await createQuotedStoreUsdcIntent(input)).toEqual({ ok: false, reason: 'conflict' });
    h.kvEval.mockResolvedValue({ ok: false });
    expect(await createQuotedStoreUsdcIntent(input)).toEqual({ ok: false, reason: 'storage' });
  });

  it.each([[1, 'claimed'], [0, 'conflict'], [-1, 'conflict'], [-3, 'storage'], [-4, 'storage']] as const)('maps signing CAS reply %s to %s', async (code, outcome) => {
    reads(key, quoted);
    h.kvEval.mockResolvedValue({ ok: true, value: code });
    expect(await claimSignedStoreUsdcIntent(signInput())).toMatchObject(code === 1 ? { ok: true, kind: outcome } : { ok: false, reason: outcome });
  });

  it('quote expiry と validBefore safety の境界は broadcast admission 前に拒否', async () => {
    reads(key, quoted);
    for (const now of [quoted.fxQuoteExpiresAt, Number(active.claim.validBefore) * 1_000 - 5_000]) {
      expect(await claimSignedStoreUsdcIntent({ ...signInput(), now })).toEqual({ ok: false, reason: 'expired' });
    }
    expect(h.kvEval).not.toHaveBeenCalled();
    expect(await claimSignedStoreUsdcIntent({ ...signInput(), now: Number(active.claim.validBefore) * 1_000 - 5_001 })).toMatchObject({ ok: true, kind: 'claimed' });
  });

  it('returns signed replay but rejects a different signature', async () => {
    reads(key, signed);
    expect(await claimSignedStoreUsdcIntent(signInput())).toMatchObject({ ok: true, kind: 'idempotent' });
    const claim = { ...active.claim, signatureFingerprint: 'e'.repeat(64) };
    expect(await claimSignedStoreUsdcIntent({ ...signInput(), claim, authorizationHash: storeUsdcAuthorizationHash(claim) })).toEqual({ ok: false, reason: 'conflict' });
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  it.each([[1, 'claimed'], [-1, 'conflict'], [-4, 'storage']] as const)('maps settlement CAS reply %s to %s', async (code, outcome) => {
    reads(key, signed);
    h.kvEval.mockResolvedValue({ ok: true, value: code });
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now: active.settlementStartedAt })).toMatchObject(code === 1 ? { ok: true, kind: outcome } : { ok: false, reason: outcome });
  });

  it.each([active, settled, { ...active, state: 'indeterminate', indeterminateAt: NOW }])('does not resubmit a $state intent', async (intent) => {
    reads(key, intent);
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now: NOW })).toMatchObject({ ok: true, kind: intent.state === 'settled' ? 'settled' : 'pending' });
    expect(h.select).not.toHaveBeenCalled();
  });

  // 第 10 回レビュー B2-2: settling への CAS が負けたときのやり直し (本物の Lua を通す版は hostedUsdcClaimRace-lua.test.ts)。
  it('retries a lost settlement CAS from the re-read intent when the authorization is the same', async () => {
    const rescheduled = { ...signed, nextReconcileAt: active.settlementStartedAt + 30_000, reconcileFromBlock: '95' };
    reads(key, signed, rescheduled);
    h.kvEval.mockResolvedValueOnce({ ok: true, value: -1 }).mockResolvedValue({ ok: true, value: 1 });
    const result = await claimStoreUsdcSettlement({ intentSalt: SALT, now: active.settlementStartedAt });
    // reconcile が書いた cursor を消さない = 2 回目は読み直した値から作り、読み直した raw を CAS の基準にする。
    expect(result).toMatchObject({ ok: true, kind: 'claimed', intent: { state: 'settling', reconcileFromBlock: '95', authorizationHash: signed.authorizationHash } });
    expect(h.kvEval).toHaveBeenCalledTimes(2);
    expect(h.kvEval.mock.calls[0]![2][3]).toBe(JSON.stringify(signed));
    expect(h.kvEval.mock.calls[1]![2][3]).toBe(JSON.stringify(rescheduled));
    expect(h.select).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['settling', active, { ok: true, kind: 'pending' }],
    ['settled', settled, { ok: true, kind: 'settled' }],
    ['storage', 'storage', { ok: false, reason: 'storage' }],
  ] as const)('after a lost settlement CAS, a re-read %s intent is reported without a second CAS', async (_label, latest, expected) => {
    if (latest === 'storage') {
      h.kvGet.mockReset().mockResolvedValueOnce({ ok: true, value: JSON.stringify(signed) }).mockResolvedValue({ ok: false });
    } else {
      reads(key, signed, latest);
    }
    h.kvEval.mockResolvedValueOnce({ ok: true, value: -1 }).mockResolvedValue({ ok: true, value: 1 });
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now: active.settlementStartedAt })).toMatchObject(expected);
    expect(h.kvEval).toHaveBeenCalledTimes(1);
  });

  it('after a lost settlement CAS, an authorization that expired in the meantime is reported as expired', async () => {
    reads(key, signed, { ...signed, nextReconcileAt: active.settlementStartedAt + 30_000 });
    h.kvEval.mockResolvedValueOnce({ ok: true, value: -1 }).mockResolvedValue({ ok: true, value: 1 });
    // やり直しの回は時刻を取り直す (期限の判定は settling を取る回の入場条件)。
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(active.settlementStartedAt).mockReturnValue(signed.fxQuoteExpiresAt);
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT })).toEqual({ ok: false, reason: 'expired' });
    expect(h.kvEval).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });

  it('gives up with conflict after three retries of a lost settlement CAS', async () => {
    reads(key, signed);
    h.kvEval.mockResolvedValue({ ok: true, value: -1 });
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now: active.settlementStartedAt })).toEqual({ ok: false, reason: 'conflict' });
    expect(h.kvEval).toHaveBeenCalledTimes(4);
  });

  it('checks the attempt/hash before record and indeterminate CAS', async () => {
    const input = { intentSalt: SALT, attemptId: active.attemptId, txHash: TX, now: NOW };
    expect(await recordStoreUsdcTransaction(input)).toBe('updated');
    expect(await markStoreUsdcIndeterminate(input)).toBe('updated');
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ state: 'indeterminate', indeterminateAt: NOW, txHash: TX });
    h.kvEval.mockClear();
    expect(await recordStoreUsdcTransaction({ ...input, attemptId: 'other' })).toBe('conflict');
    expect(await markStoreUsdcIndeterminate({ ...input, attemptId: 'other' })).toBe('conflict');
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  it('resolves nonce mappings without accepting a different intent nonce', async () => {
    h.reads.set(storeUsdcNonceIntentKey(active.nonce), [SALT]);
    expect(await findStoreUsdcIntentByNonce(active.nonce)).toMatchObject({ intentSalt: SALT });
    h.reads.set(storeUsdcNonceIntentKey(active.nonce), ['not-a-salt']);
    expect(await findStoreUsdcIntentByNonce(active.nonce)).toBe('corrupt');
    h.kvGet.mockResolvedValue({ ok: false });
    expect(await getStoreUsdcIntent(SALT)).toBe('storage');
  });

  it.each(['chain_mismatch', 'rpc_unavailable', 'payment_mismatch'] as const)('maps chain verification failure %s without finalizing', async (reason) => {
    h.verify.mockResolvedValue({ ok: false, reason });
    expect(await finalizeStoreUsdcPurchase({ intentSalt: SALT, txHash: TX })).toEqual({ ok: false, reason: reason === 'chain_mismatch' ? 'invalid_chain' : reason === 'rpc_unavailable' ? 'storage' : 'conflict' });
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  it('safe/15 confirmations 未達は entitlement を発行せず pending', async () => {
    h.verify.mockResolvedValue({ ok: true, state: 'pending', reason: 'finality' });
    expect(await finalizeStoreUsdcPurchase({ intentSalt: SALT, txHash: TX })).toEqual({ ok: false, reason: 'pending_finality' });
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  it.each([1, 2])('builds confirmed entitlements after finalizer reply %s', async (code) => {
    h.kvEval.mockResolvedValue({ ok: true, value: code });
    expect(await finalizeStoreUsdcPurchase({ intentSalt: SALT, txHash: TX, now: settled.settledAt })).toMatchObject({
      ok: true, kind: code === 1 ? 'finalized' : 'idempotent', ownership: fixture.ownership, purchase: fixture.purchase,
    });
    expect(h.release).toHaveBeenCalledWith(expect.objectContaining({ rail: 'usdc', authorizationHash: active.authorizationHash }));
  });

  it('verifies settled access and preserves the exact payment snapshot on replay', async () => {
    accessReads();
    h.kvEval.mockResolvedValueOnce({ ok: true, value: 2 });
    expect(await finalizeStoreUsdcPurchase({ intentSalt: SALT, txHash: TX, now: NOW })).toMatchObject({ ok: true, kind: 'idempotent', purchase: fixture.purchase });
    h.kvEval.mockResolvedValue({ ok: true, value: String(settled.settledAt) });
    expect(await readSettledStoreUsdcAccess(SALT)).toMatchObject({ ok: true, purchase: fixture.purchase });
    h.kvEval.mockResolvedValue({ ok: true, value: null });
    expect(await readSettledStoreUsdcAccess(SALT)).toEqual({ ok: false, reason: 'conflict' });
  });
});

describe('Store USDC reconciler decisions (no Lua)', () => {
  it.each([quoted, settled, { ...active, state: 'failed_prebroadcast', failedAt: NOW, failureReason: 'authorization_expired_unused' }])('returns terminal/admission state for $state without a chain request', async (intent) => {
    reads(key, intent);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: intent.state === 'settled' ? 'settled' : intent.state === 'quoted' ? 'pending' : 'failed' });
    expect(h.used).not.toHaveBeenCalled();
  });

  it.each([false, 'unavailable'])('reschedules %s authorization evidence without releasing the rail', async (used) => {
    h.used.mockResolvedValue(used);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ nextReconcileAt: NOW + 30_000 });
    expect(h.release).not.toHaveBeenCalled();
  });

  it.each([1, -1, -4])('only releases finalized unused expiry after successful CAS (%s)', async (code) => {
    h.used.mockResolvedValue(false);
    h.expired.mockResolvedValue(true);
    h.kvEval.mockResolvedValue({ ok: true, value: code });
    expect(await reconcileStoreUsdcIntent(SALT, { now: Number(active.claim.validBefore) * 1_000 }))
      .toEqual(code === -4 ? { ok: false, reason: 'storage' } : { ok: true, state: code === 1 ? 'failed' : 'pending' });
    expect(h.release).toHaveBeenCalledTimes(code === 1 ? 1 : 0);
  });

  it('adopts a receipt-verified authorization transaction after a lost settle response', async () => {
    h.transactions.mockResolvedValue([TX]);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'settled' });
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({ txHash: TX, intent: expect.objectContaining({ nonce: active.nonce }) }));
    expect(h.kvEval).toHaveBeenCalledTimes(2);
  });

  it('moves a consumed signed intent to indeterminate before receipt verification', async () => {
    reads(key, signed);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(JSON.parse(h.kvEval.mock.calls[0][2][4])).toMatchObject({ state: 'indeterminate' });
  });

  it.each(['exhausted', 'rpc-page'] as const)('retains a resumable cursor on %s scans', async (scenario) => {
    h.anchor.mockResolvedValue(50_090n);
    if (scenario === 'rpc-page') h.transactions.mockResolvedValue('unavailable');
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.transactions).toHaveBeenCalledTimes(scenario === 'exhausted' ? 20 : 1);
    const next = JSON.parse(h.kvEval.mock.calls.at(-1)![2][4]);
    expect(next.nextReconcileAt).toBe(NOW + 30_000);
    if (scenario === 'exhausted') expect(next.reconcileFromBlock).toBe('40090');
  });

  // 第 7 回レビュー B4: cron の時間予算 (deadline) で page 取得を打ち切り、次の未取得 page を cursor に保存する。
  it('stops paging at the deadline and persists the cursor of the next unfetched page', async () => {
    h.anchor.mockResolvedValue(50_090n);
    let clock = NOW;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    h.transactions.mockImplementation(async () => { clock += 10_000; return []; });
    try {
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: NOW + 25_000 })).toEqual({ ok: true, state: 'pending' });
    } finally {
      spy.mockRestore();
    }
    expect(h.transactions).toHaveBeenCalledTimes(3);
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ reconcileFromBlock: String(Number(active.anchorBlock) + 6_000), nextReconcileAt: NOW + 30_000 });
  });

  // 第 7 回レビュー B4 (follow-up): 残り時間 − 予約が 1 回の RPC の最小に足りなければ取得せず cursor を保存し、
  // 取得するときは残り時間で切った timeout を渡す。
  it('does not start a page fetch that cannot finish before the reserve, and bounds each fetch by the remaining time', async () => {
    let clock = NOW;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    // authorizationState と head の RPC で 21 秒使うと、残り 4 秒 − 予約 3 秒 = 1 秒 < 最小 2 秒 → ページを取りに行かない。
    h.used.mockImplementation(async () => { clock += 10_000; return true; });
    h.anchor.mockImplementation(async () => { clock += 11_000; return 50_090n; });
    try {
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: NOW + 25_000 })).toEqual({ ok: true, state: 'pending' });
    } finally {
      spy.mockRestore();
    }
    expect(h.transactions).not.toHaveBeenCalled();
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ reconcileFromBlock: active.anchorBlock });
    // 最初の RPC にすら足りなければ、何も変えずに次回へ (cursor 不変・RPC なし)。
    h.used.mockClear().mockResolvedValue(true); h.anchor.mockClear().mockResolvedValue(50_090n);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: Date.now() + STORE_RECONCILE_CURSOR_RESERVE_MS + 1_000 })).toEqual({ ok: true, state: 'pending' });
    expect(h.used).not.toHaveBeenCalled();
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).not.toHaveProperty('reconcileFromBlock');
    clock = NOW;
    const spy2 = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    h.transactions.mockImplementation(async () => { clock += 15_000; return []; });
    try {
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: NOW + 25_000 })).toEqual({ ok: true, state: 'pending' });
    } finally {
      spy2.mockRestore();
    }
    expect(h.transactions).toHaveBeenCalledTimes(2);
    expect(h.transactions).toHaveBeenNthCalledWith(1, expect.objectContaining({ fromBlock: 90n, budget: { timeoutMs: STORE_RECONCILE_PAGE_RPC_TIMEOUT_MS, deadlineAt: NOW + STORE_RECONCILE_PAGE_RPC_TIMEOUT_MS } }));
    expect(h.transactions).toHaveBeenNthCalledWith(2, expect.objectContaining({ fromBlock: 2_090n, budget: { timeoutMs: 7_000, deadlineAt: NOW + 15_000 + 7_000 } }));
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ reconcileFromBlock: '4090' });
  });

  // B4 follow-up 2 (1): ページ取得の失敗では取得済みページの候補を照合してから失敗ページの先頭を cursor に保存する。
  it('a failing page after candidate-free pages saves the failed page start (no stall on the old cursor)', async () => {
    h.anchor.mockResolvedValue(50_090n);
    h.transactions.mockImplementation(async ({ fromBlock }: { fromBlock: bigint }) => fromBlock === 2_090n ? 'unavailable' : []);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.transactions).toHaveBeenCalledTimes(2);
    expect(h.verify).not.toHaveBeenCalled();
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ reconcileFromBlock: '2090' });
  });

  // 3 回目 (2): 予算付き (deadline) の走査は候補が出たページで止めて照合する (後続ページは取りに行かない)。
  // 予算なし (status route) は従来どおり全ページを集めてから照合する (候補の保留・巻き戻しの設計はここでは変えない)。
  it('a deadline-bound scan ends at the candidate page and verifies it; an unbounded scan still collects all pages first', async () => {
    h.anchor.mockResolvedValue(50_090n);
    h.transactions.mockImplementation(async ({ fromBlock }: { fromBlock: bigint }) => fromBlock === 90n ? [TX] : fromBlock === 2_090n ? 'unavailable' : []);
    h.verify.mockResolvedValue({ ok: false, reason: 'payment_mismatch' });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: Date.now() + 25_000 })).toEqual({ ok: true, state: 'pending' });
    expect(h.transactions).toHaveBeenCalledTimes(1);
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({ txHash: TX }));
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ reconcileFromBlock: '2090' });
    h.transactions.mockClear(); h.verify.mockClear();
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.transactions).toHaveBeenCalledTimes(2);
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ reconcileFromBlock: '2090' });
  });

  // 3 回目 (1): 照合後の finalize は同じ client を使い回さず、再照合時に予算 (残り時間) を計算し直した client を使う。
  it('the finalizer recomputes its RPC budget instead of reusing the verification client', async () => {
    h.anchor.mockResolvedValue(50_090n);
    h.transactions.mockImplementation(async ({ fromBlock }: { fromBlock: bigint }) => fromBlock === 90n ? [TX] : []);
    const clients: unknown[] = [];
    h.bounded.mockImplementation((budget: { timeoutMs: number; deadlineAt: number }) => { const client = { budget }; clients.push(client); return client; });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: Date.now() + 25_000 })).toEqual({ ok: true, state: 'settled' });
    // verify (候補照合) と finalize 内の再照合で、別々に作った client (それぞれの時点の予算) を渡す。
    const verifyClients = h.verify.mock.calls.map(([input]) => (input as { client?: unknown }).client);
    expect(verifyClients).toHaveLength(2);
    expect(clients).toContain(verifyClients[0]); expect(clients).toContain(verifyClients[1]);
    expect(verifyClients[1]).not.toBe(verifyClients[0]);
  });

  // B4 follow-up 2 (2): deadline 付きでは authorizationState・head・候補照合・finalize の RPC も残り時間で絞った client を使い、
  // 足りなければ照合せず候補ページから延期する。
  it('routes every RPC of a deadline-bound reconcile through a bounded client and none otherwise', async () => {
    h.anchor.mockResolvedValue(50_090n);
    h.transactions.mockImplementation(async ({ fromBlock }: { fromBlock: bigint }) => fromBlock === 90n ? [TX] : []);
    h.verify.mockResolvedValue({ ok: false, reason: 'payment_mismatch' });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: Date.now() + 25_000 })).toEqual({ ok: true, state: 'pending' });
    expect(h.bounded).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: STORE_RECONCILE_PAGE_RPC_TIMEOUT_MS, deadlineAt: expect.any(Number) }));
    expect(h.used).toHaveBeenCalledWith(expect.objectContaining({ client: h.BOUNDED }));
    expect(h.anchor).toHaveBeenCalledWith(h.BOUNDED);
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({ txHash: TX, client: h.BOUNDED }));
    h.bounded.mockClear(); h.used.mockClear();
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.bounded).not.toHaveBeenCalled();
    expect(h.used.mock.calls[0]![0]).not.toHaveProperty('client');
  });

  // Codex 9 回目 P2 (#776) で変更: 照合前の候補は保留候補として持ち越し、cursor は候補ページの先へ進める (候補ページへ
  // 戻すだけだと取得済みの候補を捨て、ログ取得の後に照合の時間が残らない遅延が続く限り同じページで停滞した)。
  it('carries a candidate it had no time to verify as a deferred candidate and moves past its page', async () => {
    h.anchor.mockResolvedValue(50_090n);
    let clock = NOW;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    // 候補ページの取得に 21 秒かかると、残り 4 秒 − 予約 3 秒 = 1 秒 < 最小 2 秒 → 照合せず保留候補として次回へ。
    h.transactions.mockImplementation(async ({ fromBlock }: { fromBlock: bigint }) => { clock += 21_000; return fromBlock === 90n ? [TX] : []; });
    try {
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: NOW + 25_000 })).toEqual({ ok: true, state: 'pending' });
    } finally {
      spy.mockRestore();
    }
    expect(h.transactions).toHaveBeenCalledTimes(1);
    expect(h.verify).not.toHaveBeenCalled();
    expect(JSON.parse(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ reconcileFromBlock: '2090', reconcileDeferred: [TX] });
  });

  it('a batch past its deadline defers the remaining due members without touching them', async () => {
    h.kvEval.mockResolvedValueOnce({ ok: true, value: [SALT, SALT] });
    // deadline は実時刻 (Date.now) で見る: fixture の NOW は未来なので、実時刻より前の値を渡す。
    expect(await reconcilePendingStoreUsdcPurchases({ now: NOW, deadline: Date.now() - 1 })).toEqual({ checked: 0, settled: 0, failed: 0, pending: 0, storageErrors: 0, deferred: 2 });
    expect(h.used).not.toHaveBeenCalled();
    expect(h.kvEval).toHaveBeenCalledTimes(1);
  });

  // 監査 R2-H-02 の残る形: 終端にならない記録が上限より多く溜まると、日次の予備の照合の 1 件あたりの間隔が延びる。
  // 動きは変えず、batch が上限に達した回を監視から見えるようにする (出たら滞留の有無を確かめる)。
  describe('batch が上限まで埋まった回の warn', () => {
    const FULL = 'creator_store.usdc_purchase_reconcile_batch_full';
    const members = (count: number) => Array.from({ length: count }, () => SALT);
    const past = () => Date.now() - 1; // 予算切れ = どの member にも触れずに deferred にする (warn だけを見る)

    it('上限と同じ数の member が返った回に、上限つきで 1 回だけ warn する', async () => {
      h.kvEval.mockResolvedValueOnce({ ok: true, value: members(3) });
      expect(await reconcilePendingStoreUsdcPurchases({ now: NOW, limit: 3, deadline: past() })).toMatchObject({ deferred: 3 });
      expect(h.warn.mock.calls.filter(([event]) => event === FULL)).toEqual([[FULL, { limit: 3 }]]);
    });

    it('既定の上限 (50 件) でも同じ。ZSET へは同じ上限を渡す', async () => {
      h.kvEval.mockResolvedValueOnce({ ok: true, value: members(STORE_USDC_RECONCILE_BATCH_SIZE) });
      await reconcilePendingStoreUsdcPurchases({ now: NOW, deadline: past() });
      expect(h.kvEval.mock.calls[0][2]).toEqual([String(NOW), String(STORE_USDC_RECONCILE_BATCH_SIZE)]);
      expect(h.warn).toHaveBeenCalledWith(FULL, { limit: STORE_USDC_RECONCILE_BATCH_SIZE });
    });

    it('上限より 1 件でも少ない回・0 件の回は warn しない', async () => {
      for (const count of [0, 2, STORE_USDC_RECONCILE_BATCH_SIZE - 1]) {
        h.kvEval.mockResolvedValueOnce({ ok: true, value: members(count) });
        await reconcilePendingStoreUsdcPurchases({ now: NOW, limit: count === 2 ? 3 : undefined, deadline: past() });
      }
      expect(h.warn).not.toHaveBeenCalledWith(FULL, expect.anything());
    });

    it('KV が読めない回・member の形が壊れている回は warn しない (storage を返す)', async () => {
      h.kvEval.mockResolvedValueOnce({ ok: false });
      expect(await reconcilePendingStoreUsdcPurchases({ now: NOW, limit: 1 })).toBe('storage');
      h.kvEval.mockResolvedValueOnce({ ok: true, value: [[SALT]] });
      expect(await reconcilePendingStoreUsdcPurchases({ now: NOW, limit: 1 })).toBe('storage');
      expect(h.warn).not.toHaveBeenCalledWith(FULL, expect.anything());
    });

    it('warn の記録に失敗しても、その回の照合を続ける', async () => {
      h.warn.mockImplementation(() => { throw new Error('logger down'); });
      h.kvEval.mockResolvedValueOnce({ ok: true, value: members(2) });
      expect(await reconcilePendingStoreUsdcPurchases({ now: NOW, limit: 2, deadline: past() })).toEqual({
        checked: 0, settled: 0, failed: 0, pending: 0, storageErrors: 0, deferred: 2,
      });
    });

    it('warn は、その回の member を全部処理した後に出す (記録にかかる時間で、締切の判定をずらさない)', async () => {
      // 2 件とも不正な member = それぞれ隔離の kvEval を 1 回ずつ呼ぶ。warn は 3 回の kvEval (読み取り + 隔離 2 回) の後。
      h.kvEval.mockResolvedValueOnce({ ok: true, value: ['invalid-salt', 'invalid-salt-2'] }).mockResolvedValue({ ok: true, value: 1 });
      await reconcilePendingStoreUsdcPurchases({ now: NOW, limit: 2 });
      const fullCall = h.warn.mock.calls.findIndex(([event]) => event === FULL);
      expect(fullCall).toBeGreaterThanOrEqual(0);
      expect(h.kvEval).toHaveBeenCalledTimes(3);
      expect(h.warn.mock.invocationCallOrder[fullCall]).toBeGreaterThan(Math.max(...h.kvEval.mock.invocationCallOrder));
      // 隔離の warn (member ごと) より後でもある。
      expect(fullCall).toBe(h.warn.mock.calls.length - 1);
    });

    it('warn は応答と照合の結果を変えない (上限ちょうどの回と、上限に届かない回で同じ集計)', async () => {
      const run = async (limit: number) => {
        h.kvEval.mockReset();
        h.kvEval.mockResolvedValueOnce({ ok: true, value: ['invalid-salt', 'invalid-salt-2'] }).mockResolvedValue({ ok: true, value: 1 });
        return reconcilePendingStoreUsdcPurchases({ now: NOW, limit });
      };
      expect(await run(2)).toEqual(await run(3));
    });
  });

  it('quarantines corrupt/not-found members and reports batch storage failures', async () => {
    h.kvEval.mockResolvedValueOnce({ ok: true, value: ['invalid-salt', SALT] }).mockResolvedValueOnce({ ok: true, value: 1 });
    reads(key, null);
    expect(await reconcilePendingStoreUsdcPurchases({ now: NOW })).toEqual({ checked: 2, settled: 0, failed: 0, pending: 0, storageErrors: 0, deferred: 0 });
    expect(h.warn).toHaveBeenCalledTimes(2);
    h.kvEval.mockResolvedValue({ ok: false });
    expect(await reconcilePendingStoreUsdcPurchases({ now: NOW })).toBe('storage');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// PR-20: 入場の条件と状態遷移のうち、これまで固定されていなかった所。
// 今の動き (main) をそのまま書いた characterization で、「あるべき姿」の裁定ではない。
// ---------------------------------------------------------------------------------------------------------------------
const OTHER_TX = `0x${'66'.repeat(32)}` as Hex;
const OTHER_ADDRESS = '0x3333333333333333333333333333333333333333' as const;
const OTHER_NONCE = `0x${'99'.repeat(32)}` as Hex;
const indeterminate = { ...active, state: 'indeterminate' as const, indeterminateAt: NOW };
const failed = { ...active, state: 'failed_prebroadcast' as const, failedAt: NOW, failureReason: 'authorization_expired_unused' };
const ownKey = purchaseOwnershipKey(active.claim.payer, active.resourceId);
const purchaseKey = hostedPurchaseRecordKey(active.chainId, TX);
const globalKey = paymentClaimKey(active.chainId, TX);
const CONFLICT = { ok: false, reason: 'conflict' } as const;
const finalize = (input: { txHash?: Hex; now?: number } = {}) =>
  finalizeStoreUsdcPurchase({ intentSalt: SALT, txHash: input.txHash ?? TX, now: input.now ?? settled.settledAt });
// 保存された intent の claim を差し替え、authorizationHash も claim に合わせて作り直す (hash の不一致では落ちない形にする)。
function withClaim<T extends { claim: StoreUsdcAuthorizationClaim }>(intent: T, patch: Partial<StoreUsdcAuthorizationClaim>) {
  const claim = { ...intent.claim, ...patch };
  return { ...intent, claim, authorizationHash: storeUsdcAuthorizationHash(claim) };
}
// 見積もりと食い違う claim (形は正しい)。claimSigned の入力と、保存された intent の parse の両方で使う。
const CLAIM_MISMATCHES: [string, Partial<StoreUsdcAuthorizationClaim>][] = [
  ['to', { to: OTHER_ADDRESS }],
  ['value', { value: '1999999' }],
  ['validAfter', { validAfter: '1' }],
  ['validBefore (above the quote limit)', { validBefore: String(BigInt(quoted.authorizationValidBeforeMax) + 1n) }],
  ['nonce', { nonce: OTHER_NONCE }],
  ['payer', { payer: OTHER_ADDRESS }],
];
const BELOW_LIMIT = String(BigInt(quoted.authorizationValidBeforeMax) - 80n);
// kvEval の 1 回の呼び出しに渡した引数のうち、intent の JSON として読めるもの。ARGV の何番目かは数えない
// (位置は Lua との契約で、本物の Lua を通す test と storeWireCharacterization が見る)。
const intentArgs = (call: unknown[]) => (call[2] as string[]).flatMap((arg) => parseStoreUsdcIntent(arg) ?? []);

describe('PR-20 G15: parser rejects a stored claim that no longer matches the quote', () => {
  it.each(CLAIM_MISMATCHES)('rejects a claimed intent whose stored claim %s differs, even when authorizationHash matches the claim', (_label, patch) => {
    for (const intent of [signed, active, indeterminate, settled, failed]) {
      expect(parseStoreUsdcIntent(JSON.stringify(withClaim(intent, patch)))).toBeNull();
    }
  });

  // 上の行の対照: claim を差し替えて hash を作り直す形そのものは通る (validBefore は上限以下なら見積もりと違ってよい)。
  it('accepts a stored claim whose validBefore is below the quote limit', () => {
    for (const intent of [signed, active, indeterminate, settled, failed]) {
      expect(parseStoreUsdcIntent(JSON.stringify(withClaim(intent, { validBefore: BELOW_LIMIT }))))
        .toMatchObject({ state: intent.state, claim: { validBefore: BELOW_LIMIT } });
    }
  });

  it.each([
    ['an authorizationHash that is not the hash of the claim', { authorizationHash: 'f'.repeat(64) }],
    ['a malformed authorizationHash', { authorizationHash: 'xyz' }],
    ['no authorizationHash', { authorizationHash: undefined }],
    ['no signedAt', { signedAt: undefined }],
    ['a negative signedAt', { signedAt: -1 }],
    ['no claim', { claim: undefined }],
  ])('rejects a claimed intent with %s', (_label, patch) => {
    for (const intent of [signed, active, indeterminate, settled, failed]) {
      expect(parseStoreUsdcIntent(JSON.stringify({ ...intent, ...patch }))).toBeNull();
    }
  });

  it.each([
    ['settled without settledAt', { ...settled, settledAt: undefined }],
    ['settled without txHash', { ...settled, txHash: undefined }],
    ['settling without settlementStartedAt', { ...active, settlementStartedAt: undefined }],
    ['settling without leaseUntil', { ...active, leaseUntil: undefined }],
    ['settling without attemptId', { ...active, attemptId: undefined }],
    ['indeterminate without indeterminateAt', { ...indeterminate, indeterminateAt: undefined }],
    ['failed without failedAt', { ...failed, failedAt: undefined }],
    ['failed without failureReason', { ...failed, failureReason: undefined }],
  ])('rejects %s', (_label, intent) => {
    expect(parseStoreUsdcIntent(JSON.stringify(intent))).toBeNull();
  });
});

describe('PR-20 G13: create stops when the parent rail intent cannot be associated', () => {
  const input = { ...quoted, payer: quoted.payerHint, anchorBlock: BigInt(quoted.anchorBlock), now: quoted.createdAt };

  it.each([['storage', 'storage'], ['invalid', 'invalid'], ['corrupt', 'invalid']] as const)('association failure %s is reported as %s and nothing is stored', async (reason, outcome) => {
    h.associate.mockResolvedValue({ ok: false, reason });
    expect(await createQuotedStoreUsdcIntent(input)).toEqual({ ok: false, reason: outcome });
    expect(h.associate).toHaveBeenCalledWith({
      intentSalt: SALT, intentKey: key, payer: quoted.payerHint,
      resourceId: quoted.resourceId, contentRevision: quoted.contentRevision, now: quoted.createdAt,
    });
    expect(h.kvEval).not.toHaveBeenCalled();
  });
});

describe('PR-20 G5・G6: claimSigned admission', () => {
  // 今の動きの固定で、仕様の裁定ではない。route (lib/x402/hostedUsdcPaidRoute.ts の `if (found.state === 'quoted')` の中)
  // は quoted を読んだときだけ claimSigned を呼ぶ。ここの 4 つの state を読んだ要求は、claimSigned の手前で応答が決まる:
  // settling / indeterminate / settled は期限の判定を飛ばし、保存済みの署名と完全に一致する再送なら 202 (settled は
  // 確定済みの応答)。failed は quoted と同じく exactClaim の期限の判定を先に通り、期限切れなら 409
  // purchase_intent_expired、通った場合は 409 purchase_intent_failed。だから同じ hash でここへ来るのは、route が quoted を
  // 読んだ後に並行の要求が先に進めた競り合いのときだけ (そのとき route は 409 purchase_intent_conflict を返す)。
  it.each([active, indeterminate, settled, failed])('reports conflict for a $state intent even when the authorization hash is the same', async (intent) => {
    reads(key, intent);
    expect(signInput().authorizationHash).toBe(intent.authorizationHash);
    expect(await claimSignedStoreUsdcIntent(signInput())).toEqual(CONFLICT);
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  const otherClaim = { ...active.claim, signatureFingerprint: 'e'.repeat(64) };
  // 下の 3 行目 (settling × 同じ hash) と 5 行目 (読み直しの storage) も今の動きの固定。3 行目は上の it.each と同じ競り合い、
  // 5 行目は読み直しの KV 障害が storage でなく conflict (route は 503 でなく 409) になる。
  it.each([
    ['a signed intent with the same authorization', signed, { ok: true, kind: 'idempotent', intent: { state: 'signed', authorizationHash: active.authorizationHash } }],
    ['a signed intent with another authorization', withClaim(signed, otherClaim), CONFLICT],
    ['a settling intent with the same authorization', active, CONFLICT],
    ['a missing intent', null, CONFLICT],
    ['a storage failure', 'storage', CONFLICT],
  ] as const)('after a lost signing CAS, re-reading %s decides the result without a second CAS', async (_label, latest, expected) => {
    if (latest === 'storage') {
      h.kvGet.mockReset().mockResolvedValueOnce({ ok: true, value: JSON.stringify(quoted) }).mockResolvedValue({ ok: false });
    } else {
      reads(key, quoted, latest);
    }
    h.kvEval.mockResolvedValue({ ok: true, value: -1 });
    // 読み直したことは、読み直した値 (latest) で結果が変わることで見る (GET の回数は数えない)。
    expect(await claimSignedStoreUsdcIntent(signInput())).toMatchObject(expected);
    expect(h.kvEval).toHaveBeenCalledTimes(1);
  });

  it.each(CLAIM_MISMATCHES)('refuses a well-formed claim whose %s differs from the quote, without a CAS', async (_label, patch) => {
    reads(key, quoted);
    const claim = { ...active.claim, ...patch };
    expect(await claimSignedStoreUsdcIntent({ intentSalt: SALT, claim, authorizationHash: storeUsdcAuthorizationHash(claim), now: active.signedAt })).toEqual(CONFLICT);
    // 形は正しいので intent を読むところまでは進む (読む前の拒否は下の件)。
    expect(h.kvGet).toHaveBeenCalled();
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  // 上の行の対照: validBefore は見積もりの上限以下なら受ける。
  it('accepts a claim whose validBefore is below the quote limit and stores that claim', async () => {
    reads(key, quoted);
    const claim = { ...active.claim, validBefore: BELOW_LIMIT };
    const authorizationHash = storeUsdcAuthorizationHash(claim);
    expect(await claimSignedStoreUsdcIntent({ intentSalt: SALT, claim, authorizationHash, now: active.signedAt }))
      .toMatchObject({ ok: true, kind: 'claimed', intent: { state: 'signed', claim, authorizationHash } });
    expect(intentArgs(h.kvEval.mock.calls[0]!))
      .toContainEqual(expect.objectContaining({ state: 'signed', claim, authorizationHash, signedAt: active.signedAt }));
  });

  it.each([
    ['an authorization hash that is not the hash of the claim', { authorizationHash: 'f'.repeat(64) }],
    ['a malformed claim', { claim: { ...active.claim, signatureFingerprint: 'xyz' } }],
  ])('refuses %s before reading the intent', async (_label, patch) => {
    reads(key, quoted);
    expect(await claimSignedStoreUsdcIntent({ ...signInput(), ...patch })).toEqual(CONFLICT);
    expect(h.kvGet).not.toHaveBeenCalled();
    expect(h.kvEval).not.toHaveBeenCalled();
  });
});

describe('PR-20 G7・G12: claimSettlement admission and the lease', () => {
  // fxQuoteExpiresAt 側の境界は既存の件が見ている。ここは保存された claim の validBefore 側 (期限の余白 5 秒)。
  it.each([active.claim.validBefore, BELOW_LIMIT])('applies the 5 second safety margin to the stored claim validBefore %s', async (validBefore) => {
    reads(key, withClaim(signed, { validBefore }));
    const edge = Number(validBefore) * 1_000 - 5_000;
    expect(edge).toBeLessThan(signed.fxQuoteExpiresAt);
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now: edge })).toEqual({ ok: false, reason: 'expired' });
    expect(h.select).not.toHaveBeenCalled();
    expect(h.kvEval).not.toHaveBeenCalled();
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now: edge - 1 })).toMatchObject({ ok: true, kind: 'claimed' });
  });

  it.each([quoted, failed])('reports conflict for a $state intent without touching the rail', async (intent) => {
    reads(key, intent);
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now: active.settlementStartedAt })).toEqual(CONFLICT);
    expect(h.select).not.toHaveBeenCalled();
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  it.each([['conflict', 'conflict'], ['storage', 'storage'], ['corrupt', 'storage'], ['not_found', 'storage']] as const)('rail selection failure %s is reported as %s and the intent stays signed (no CAS)', async (reason, outcome) => {
    reads(key, signed);
    h.select.mockResolvedValue({ ok: false, reason });
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now: active.settlementStartedAt })).toEqual({ ok: false, reason: outcome });
    expect(h.select).toHaveBeenCalledWith({
      parentIntentId: signed.parentIntentId, intentSalt: SALT, intentKey: key, payer: active.claim.payer,
      resourceId: active.resourceId, contentRevision: active.contentRevision, rail: 'usdc', authorizationHash: active.authorizationHash,
    });
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  // lease の 60 秒は動きの契約なので実値で固定する (定数を参照すると、値を変えても落ちない)。
  it('holds a claimed settlement for a 60 second lease and schedules the next reconcile at the lease end', async () => {
    reads(key, signed);
    const now = active.settlementStartedAt;
    expect(await claimStoreUsdcSettlement({ intentSalt: SALT, now })).toMatchObject({
      ok: true, kind: 'claimed', intent: { state: 'settling', settlementStartedAt: now, leaseUntil: now + 60_000, nextReconcileAt: now + 60_000 },
    });
    // lease の終わりを script にも渡す (pending の score になることは、本物の Lua を通す lua-machine の件が見る)。
    expect(h.kvEval.mock.calls[0]![2]).toContain(String(now + 60_000));
  });
});

describe('PR-20 G16: mark / record admission', () => {
  const input = { intentSalt: SALT, attemptId: active.attemptId, txHash: TX, now: NOW };

  it.each([['storage', 'storage'], ['missing', 'conflict'], ['corrupt', 'conflict']] as const)('a %s read is reported as %s by both, without a CAS', async (scenario, outcome) => {
    if (scenario === 'storage') h.kvGet.mockResolvedValue({ ok: false });
    if (scenario === 'missing') reads(key, null);
    if (scenario === 'corrupt') h.reads.set(key, ['{broken']);
    expect(await recordStoreUsdcTransaction(input)).toBe(outcome);
    expect(await markStoreUsdcIndeterminate(input)).toBe(outcome);
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  it.each([quoted, signed, settled, failed])('a $state intent is never recorded or marked indeterminate', async (intent) => {
    reads(key, intent);
    expect(await recordStoreUsdcTransaction(input)).toBe('conflict');
    expect(await markStoreUsdcIndeterminate(input)).toBe('conflict');
    expect(h.kvEval).not.toHaveBeenCalled();
  });
});

describe('PR-20 G8: nonce lookup', () => {
  it('a mapping that leads to an intent with another nonce is corrupt', async () => {
    h.reads.set(storeUsdcNonceIntentKey(OTHER_NONCE), [SALT]);
    expect(await findStoreUsdcIntentByNonce(OTHER_NONCE)).toBe('corrupt');
  });

  it('a missing mapping, or a mapping whose intent is gone, is null', async () => {
    expect(await findStoreUsdcIntentByNonce(active.nonce)).toBeNull();
    h.reads.set(storeUsdcNonceIntentKey(active.nonce), [SALT]);
    reads(key, null);
    expect(await findStoreUsdcIntentByNonce(active.nonce)).toBeNull();
  });

  it('a mapping whose intent cannot be parsed is corrupt', async () => {
    h.reads.set(storeUsdcNonceIntentKey(active.nonce), [SALT]);
    h.reads.set(key, ['{broken']);
    expect(await findStoreUsdcIntentByNonce(active.nonce)).toBe('corrupt');
  });
});

describe('PR-20 G1〜G4: finalize admission and finalizer reply handling', () => {
  it.each([quoted, signed, failed])('refuses a $state intent before any chain call or KV write', async (intent) => {
    reads(key, intent);
    expect(await finalize()).toEqual(CONFLICT);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.kvEval).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });

  it.each([
    ['settled', settled],
    ['settling', { ...active, txHash: TX }],
    ['indeterminate', { ...indeterminate, txHash: TX }],
  ] as const)('refuses a %s intent whose stored hash differs from the input, before chain verification', async (_label, intent) => {
    reads(key, intent);
    expect(await finalize({ txHash: OTHER_TX })).toEqual(CONFLICT);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.kvEval).not.toHaveBeenCalled();
  });

  it.each([
    [{ ok: true, value: 0 }, 'not_found'],
    [{ ok: true, value: -3 }, 'corrupt'],
    [{ ok: true, value: 7 }, 'conflict'],
    [{ ok: false }, 'storage'],
  ] as const)('maps finalizer reply %j to %s without releasing the rail', async (reply, reason) => {
    h.kvEval.mockResolvedValue(reply);
    expect(await finalize()).toEqual({ ok: false, reason });
    expect(h.kvEval).toHaveBeenCalledTimes(1);
    expect(h.release).not.toHaveBeenCalled();
  });

  // やり直しの上限は finalizer を呼んだ回数で見る (最初の 1 回 + やり直し 4 回)。その間のオンチェーンの照合や
  // GET の回数は上限の契約でないので数えない。
  it('retries a lost finalizer CAS four times, then reports conflict', async () => {
    h.kvEval.mockResolvedValue({ ok: true, value: -1 });
    expect(await finalize()).toEqual(CONFLICT);
    expect(h.kvEval).toHaveBeenCalledTimes(5);
    expect(h.release).not.toHaveBeenCalled();
  });

  it('retries a lost finalizer CAS from the re-read intent', async () => {
    const rescheduled = { ...active, nextReconcileAt: NOW + 30_000, reconcileFromBlock: '95' };
    reads(key, active, rescheduled);
    h.kvEval.mockResolvedValueOnce({ ok: true, value: -1 }).mockResolvedValue({ ok: true, value: 1 });
    expect(await finalize()).toMatchObject({ ok: true, kind: 'finalized', intent: { state: 'settled', txHash: TX, reconcileFromBlock: '95' } });
    expect(h.kvEval).toHaveBeenCalledTimes(2);
    // 1 回目は最初に読んだ全文を、2 回目は読み直した全文を finalizer に渡し (CAS の基準)、確定後の値も読み直した値から作る。
    const [first, second] = h.kvEval.mock.calls;
    expect(first![2]).toContain(JSON.stringify(active));
    expect(second![2]).toContain(JSON.stringify(rescheduled));
    expect(second![2]).not.toContain(JSON.stringify(active));
    expect(intentArgs(second!)).toContainEqual(expect.objectContaining({ state: 'settled', txHash: TX, reconcileFromBlock: '95' }));
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  // 下の 3 行の対照: 既にある ownership・購入の記録・global claim が今回の確定と同じ中身なら、そのまま finalizer へ進む。
  it('goes on to the finalizer when the existing ownership, purchase record and global claim match exactly', async () => {
    reads(ownKey, fixture.ownership);
    reads(purchaseKey, fixture.purchase);
    h.reads.set(globalKey, [`r:store:${SALT}`]);
    expect(await finalize()).toMatchObject({ ok: true, kind: 'finalized', ownership: fixture.ownership });
    expect(h.kvEval).toHaveBeenCalledTimes(1);
  });

  it.each(['grant of the same intent', 'purchase record', 'global claim'] as const)('refuses an existing %s that disagrees with this settlement, after verification and without writing', async (scenario) => {
    const earlier = settled.settledAt - 1;
    const grant = { ...fixture.ownership.grants[0]!, purchasedAt: earlier };
    reads(ownKey, scenario === 'grant of the same intent' ? { ...fixture.ownership, firstPurchasedAt: earlier, grants: [grant], latestGrant: grant } : fixture.ownership);
    reads(purchaseKey, scenario === 'purchase record' ? { ...fixture.purchase, purchasedAt: earlier } : fixture.purchase);
    h.reads.set(globalKey, [scenario === 'global claim' ? `r:store:0x${'77'.repeat(32)}` : `r:store:${SALT}`]);
    expect(await finalize()).toEqual(CONFLICT);
    expect(h.verify).toHaveBeenCalled();
    expect(h.kvEval).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });
});

describe('PR-20 G12・G14・G17: reconciler entry conditions', () => {
  it.each([quoted, settled, failed])('reconciling a $state intent writes nothing', async (intent) => {
    reads(key, intent);
    await reconcileStoreUsdcIntent(SALT, { now: NOW });
    expect(h.kvEval).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });

  // 期限切れ未使用の証明 (finalized block の RPC) は、壁時計が validBefore に達してからだけ求める。
  it('does not ask for the expired-unused proof while the wall clock is before validBefore', async () => {
    h.used.mockResolvedValue(false);
    h.expired.mockResolvedValue(true);
    const now = Number(active.claim.validBefore) * 1_000 - 1;
    expect(await reconcileStoreUsdcIntent(SALT, { now })).toEqual({ ok: true, state: 'pending' });
    expect(h.expired).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
    // 書くのは再試行の時刻の保存だけ: script に渡す intent はどれも settling のまま (failed にしない) で、次の照合は 30 秒後。
    // pending に残ることは、本物の Lua を通す reconcile-lua の「30 秒後にもう一度拾う」件が見る。
    const written = h.kvEval.mock.calls.flatMap(intentArgs);
    expect(written).toContainEqual(expect.objectContaining({ state: 'settling', nextReconcileAt: now + 30_000 }));
    expect(written.map((intent) => intent.state)).not.toContain('failed_prebroadcast');
  });

  // 走査の件数は引数で決まり、省略時は定数。値 (今は 50) そのものは運用で変えるので実値では縛らない。
  it('lists due pending intents up to the given limit, defaulting to the batch size constant', async () => {
    h.kvEval.mockResolvedValue({ ok: true, value: [] });
    const none = { checked: 0, settled: 0, failed: 0, pending: 0, storageErrors: 0, deferred: 0 };
    expect(await reconcilePendingStoreUsdcPurchases({ now: NOW })).toEqual(none);
    expect(await reconcilePendingStoreUsdcPurchases({ now: NOW, limit: 7 })).toEqual(none);
    // どちらも pending の index を、時刻 now までを上限に読む。件数は 1 回目が定数・2 回目が引数 (ARGV の位置は数えない)。
    const [byDefault, byLimit] = h.kvEval.mock.calls;
    for (const call of [byDefault!, byLimit!]) {
      expect(call[1]).toEqual([storeUsdcPendingKey()]);
      expect(call[2]).toContain(String(NOW));
    }
    expect(byDefault![2]).toContain(String(STORE_USDC_RECONCILE_BATCH_SIZE));
    expect(byLimit![2]).toContain('7');
    expect(h.kvEval).toHaveBeenCalledTimes(2);
  });
});

// 監査 R2-H-02: 取り消した署名 (cancelAuthorization) は authorizationState が使用済みになるが、AuthorizationUsed は出ない。
// 照合が取り消しを見ていなかったので、その購入の記録は「確認中」のまま残り、cron の先頭を占めた。
// finalized・canonical な取り消しの証拠があるときだけ終端 (failed_prebroadcast / authorization_canceled) にする。
describe('Store USDC reconciler: 取り消し (cancelAuthorization) の終端 (監査 R2-H-02)', () => {
  const CANCEL = { blockNumber: '95', blockHash: `0x${'77'.repeat(32)}` as Hex, transactionHash: `0x${'78'.repeat(32)}` as Hex };
  const MID = `0x${'79'.repeat(32)}` as Hex;
  const NONE = { evidence: null, unfinalized: false };
  const lastWritten = () => JSON.parse(h.kvEval.mock.calls.at(-1)![2][4]) as Record<string, unknown>;
  beforeEach(() => { h.anchor.mockResolvedValue(50_090n); h.reached.mockResolvedValue(true); });

  it('証拠があれば終端にして、cron の列から外し、rail を解き、warn に残す (以後のページは読まない)', async () => {
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    expect(h.transactions).toHaveBeenCalledTimes(1);
    expect(h.cancel).toHaveBeenCalledTimes(1);
    // 探すのは、使用の log が無かったページと同じ範囲。保存済みの hash が無い購入では txHash を渡さない。
    expect(h.cancel).toHaveBeenCalledWith({ payer: active.claim.payer, nonce: active.nonce, fromBlock: 90n, toBlock: 2_089n });
    expect(h.kvEval).toHaveBeenCalledTimes(1);
    const args = h.kvEval.mock.calls[0]![2] as string[];
    expect(args[3]).toBe(JSON.stringify(active));
    expect(lastWritten()).toMatchObject({ state: 'failed_prebroadcast', failureReason: 'authorization_canceled', failedAt: NOW });
    expect(args[5]).toBe('1');
    expect(parseStoreUsdcIntent(args[4])).toMatchObject({ state: 'failed_prebroadcast', failureReason: 'authorization_canceled' });
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(expect.objectContaining({ rail: 'usdc', intentSalt: SALT, authorizationHash: active.authorizationHash }));
    expect(h.warn).toHaveBeenCalledWith('creator_store.usdc_purchase_authorization_canceled', {
      intentSalt: SALT, cancelTransaction: CANCEL.transactionHash, cancelBlock: '95',
    });
  });

  // 保存 schema は failed の txHash を期限切れ未使用の証明のときだけ許す。残すと record が読めなくなる (parse が null)。
  it('保存済みの hash がある購入は、hash を探索に渡し、終端の record からは外す', async () => {
    const withHash = { ...active, txHash: TX };
    reads(key, withHash);
    h.verify.mockResolvedValue({ ok: false, reason: 'receipt_reverted' });
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    expect(h.cancel).toHaveBeenCalledWith({ payer: active.claim.payer, nonce: active.nonce, fromBlock: 90n, toBlock: 2_089n, txHash: TX });
    expect(lastWritten()).not.toHaveProperty('txHash');
    expect(parseStoreUsdcIntent(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ state: 'failed_prebroadcast' });
    // hash を残した record は読めない (この外し方が要る理由)。
    expect(parseStoreUsdcIntent(JSON.stringify({ ...lastWritten(), txHash: TX }))).toBeNull();
  });

  it('署名だけの購入 (signed) は、indeterminate にしてから同じ道で終端にする', async () => {
    reads(key, signed);
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    expect(h.kvEval).toHaveBeenCalledTimes(2);
    const [first, second] = h.kvEval.mock.calls as unknown as [unknown[], unknown[]];
    expect(JSON.parse((first[2] as string[])[4]!)).toMatchObject({ state: 'indeterminate' });
    // 終端の CAS は、直前に保存した indeterminate の record と比べる (古い signed の raw で比べない)。
    expect((second[2] as string[])[3]).toBe((first[2] as string[])[4]);
    expect(JSON.parse((second[2] as string[])[4]!)).toMatchObject({ state: 'failed_prebroadcast', failureReason: 'authorization_canceled' });
  });

  it('log はあるがまだ finalized でないページでは、終端にせず cursor をそのページに留める', async () => {
    h.cancel.mockImplementation(async ({ fromBlock }: { fromBlock: bigint }) => fromBlock === 2_090n ? { evidence: null, unfinalized: true } : NONE);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.transactions).toHaveBeenCalledTimes(2);
    expect(h.cancel).toHaveBeenCalledTimes(2);
    expect(lastWritten()).toMatchObject({ state: 'settling', reconcileFromBlock: '2090', nextReconcileAt: NOW + 30_000 });
    expect(h.release).not.toHaveBeenCalled();
  });

  it('証明できないページは今までどおり先へ進む (20 ページを走査し、cursor は走査の先)', async () => {
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.transactions).toHaveBeenCalledTimes(20);
    expect(h.cancel).toHaveBeenCalledTimes(20);
    expect(h.cancel.mock.calls.map(([input]) => (input as { fromBlock: bigint }).fromBlock)).toEqual(
      h.transactions.mock.calls.map(([input]) => (input as { fromBlock: bigint }).fromBlock),
    );
    expect(lastWritten()).toMatchObject({ state: 'settling', reconcileFromBlock: '40090' });
    expect(h.release).not.toHaveBeenCalled();
  });

  // 取り消しと使用は同じ nonce で両立しない。使用の log を見ている購入では探さない (支払いの照合の道のまま)。
  it('この回に使用の log を見たら、そのページからは探さない', async () => {
    h.transactions.mockImplementation(async ({ fromBlock }: { fromBlock: bigint }) => fromBlock === 2_090n ? [TX] : []);
    h.verify.mockResolvedValue({ ok: false, reason: 'transfer_missing' });
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    // 1 ページ目 (使用の log なし) では探す。ここで証拠が出れば終端になるので、このテストでは 1 ページ目だけ証拠なしにする。
    h.cancel.mockResolvedValueOnce(NONE);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.transactions).toHaveBeenCalledTimes(20);
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(h.cancel).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 90n }));
    expect(h.release).not.toHaveBeenCalled();
  });

  it('前の回から持ち越した保留候補 (使用の log で見つけた tx) がある購入では探さない', async () => {
    reads(key, { ...active, reconcileDeferred: [MID] });
    h.verify.mockResolvedValue({ ok: true, state: 'pending', reason: 'finality' });
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.cancel).not.toHaveBeenCalled();
    expect(lastWritten()).toMatchObject({ state: 'settling', reconcileDeferred: [MID] });
    expect(h.release).not.toHaveBeenCalled();
  });

  // 回の途中の再検証で保留候補が列から外れても (採用できない tx と分かった等)、その回は探さない: 「使用の log を見た購入」
  // かどうかは回の始めの列で決める (探すのは、列が空で始まった次の回から)。
  it('持ち越した保留候補が、この回の再検証で列から外れても、その回は探さない', async () => {
    reads(key, { ...active, reconcileDeferred: [MID] });
    h.verify.mockResolvedValue({ ok: false, reason: 'transfer_missing' });
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({ txHash: MID }));
    expect(h.transactions).toHaveBeenCalledTimes(20);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(lastWritten()).not.toHaveProperty('reconcileDeferred');
    expect(h.release).not.toHaveBeenCalled();
  });

  // 取り消しの探索は、後ろのページの読み取りを遅らせる。支払いの採用を遅らせないよう、探すのは「支払いの log がこの
  // ページより後ろには無い」と分かってから: 支払いは block の時刻が validBefore より前のブロックにしか採掘されないので、
  // ページの最後のブロックの時刻が validBefore 以上になったページから探す。
  it('ページの最後のブロックの時刻が validBefore より前の間は探さずに進み、越えたページから探す (時刻は 1 回確かめたら読まない)', async () => {
    h.reached.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.transactions).toHaveBeenCalledTimes(20);
    // 時刻を読むのは、越えたと分かるページまで (1〜3 ページ目)。4 ページ目以降は読まない。
    expect(h.reached.mock.calls.map(([input]) => input)).toEqual([
      { blockNumber: 2_089n, time: BigInt(active.claim.validBefore) },
      { blockNumber: 4_089n, time: BigInt(active.claim.validBefore) },
      { blockNumber: 6_089n, time: BigInt(active.claim.validBefore) },
    ]);
    // 探すのは 3 ページ目から。
    expect(h.cancel).toHaveBeenCalledTimes(18);
    expect((h.cancel.mock.calls[0]![0] as { fromBlock: bigint }).fromBlock).toBe(4_090n);
    expect(lastWritten()).toMatchObject({ state: 'settling', reconcileFromBlock: '40090' });
  });

  // 見積もりを作ったノードが遅れていて、支払いが 2 ページ目に載った購入。1 ページ目では探さないので、取り消しの読み取りを
  // 挟まずに 2 ページ目の使用の log を読む (証拠を返す mock を置いても、1 ページ目では呼ばれない)。
  it('支払いが後ろのページにありうる間は、取り消しの読み取りを挟まずに次のページの使用の log を読む', async () => {
    h.reached.mockResolvedValue(false);
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    h.transactions.mockImplementation(async ({ fromBlock }: { fromBlock: bigint }) => fromBlock === 2_090n ? [TX] : []);
    h.verify.mockResolvedValue({ ok: false, reason: 'transfer_missing' });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.cancel).not.toHaveBeenCalled();
    // 時刻を読むのは使用の log を見るまで (1 ページ目だけ)。
    expect(h.reached).toHaveBeenCalledTimes(1);
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({ txHash: TX }));
    expect(h.release).not.toHaveBeenCalled();
  });

  // cron (deadline 付き): 時刻を読む時間も無いページは探さずに進む (cursor の進み方は、この探索の前と同じ)。
  it('時刻を読む時間予算が無いページは探さず、cursor は今までどおり次のページへ進む', async () => {
    let clock = NOW;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    h.transactions.mockImplementation(async () => { clock += 22_000; return []; });
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    try {
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: NOW + 25_000 })).toEqual({ ok: true, state: 'pending' });
    } finally {
      spy.mockRestore();
    }
    expect(h.transactions).toHaveBeenCalledTimes(1);
    // 時刻を読む予算も無い = 支払いが後ろにありうるかを確かめられないので、留まらずに進む。
    expect(h.reached).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(lastWritten()).toMatchObject({ state: 'settling', reconcileFromBlock: '2090' });
  });

  // 支払いの log がもう後ろに無いと分かったページでは、探す時間が無ければ cursor をそのページに留める (留めても支払いの
  // 採用は遅れない。進むと、cron は通り過ぎたページへ戻らないので、そのページの取り消しは二度と見つからない)。
  it('支払いがもう無いページで探す時間予算が足りなければ、cursor をそのページに留めて次の回に探す', async () => {
    let clock = NOW;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    h.reached.mockImplementation(async () => { clock += 22_000; return true; });
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    try {
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: NOW + 25_000 })).toEqual({ ok: true, state: 'pending' });
      expect(h.transactions).toHaveBeenCalledTimes(1);
      expect(h.reached).toHaveBeenCalledTimes(1);
      expect(h.cancel).not.toHaveBeenCalled();
      expect(lastWritten()).toMatchObject({ state: 'settling', reconcileFromBlock: '90' });
      expect(h.release).not.toHaveBeenCalled();
      // 次の回 (時間がある) は同じページから探して終端にする。
      h.reached.mockResolvedValue(true);
      reads(key, lastWritten());
      clock = NOW + 60_000;
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW + 60_000, deadline: clock + 25_000 })).toEqual({ ok: true, state: 'failed' });
      expect(h.cancel).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 90n, toBlock: 2_089n }));
    } finally {
      spy.mockRestore();
    }
  });

  it('cron (deadline 付き) の探索は、その時点の残り時間で絞った client を使う', async () => {
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: Date.now() + 25_000 })).toEqual({ ok: true, state: 'failed' });
    expect(h.cancel).toHaveBeenCalledWith(expect.objectContaining({ client: h.BOUNDED, fromBlock: 90n }));
    // 探す前の時刻の読み取りも同じ。
    expect(h.reached).toHaveBeenCalledWith(expect.objectContaining({ client: h.BOUNDED, blockNumber: 2_089n }));
  });

  it.each([[-1, { ok: true, state: 'pending' }], [-4, { ok: false, reason: 'storage' }]] as const)(
    '終端の CAS が通らなければ (%s) 終端にせず、rail も解かない',
    async (code, expected) => {
      h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
      h.kvEval.mockResolvedValue({ ok: true, value: code });
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual(expected);
      // 終端の CAS の 1 回だけ (負けた raw で cursor を保存し直さない)。
      expect(h.kvEval).toHaveBeenCalledTimes(1);
      expect(h.release).not.toHaveBeenCalled();
      expect(h.warn).not.toHaveBeenCalledWith('creator_store.usdc_purchase_authorization_canceled', expect.anything());
    },
  );

  it('warn の記録に失敗しても、保存済みの終端の結果を返す', async () => {
    h.cancel.mockResolvedValue({ evidence: CANCEL, unfinalized: false });
    h.warn.mockImplementation(() => { throw new Error('logger down'); });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('authorizationState が未使用・読めない購入では探さない (取り消しは使用済みの印を立てる)', async () => {
    for (const used of [false, 'unavailable'] as const) {
      h.used.mockResolvedValue(used);
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    }
    expect(h.cancel).not.toHaveBeenCalled();
  });
});

// 監査 R2-H-02 (L-2): 同じ nonce が、お店への見積もりどおりの送金でない取引で使い切られた購入。nonce は 1 回しか使えないので、
// その取引が finalized・canonical なら、この購入が支払われることは二度と無い → 終端にして cron の列から外す。
describe('Store USDC reconciler: nonce が別の用途で使い切られた購入の終端 (監査 R2-H-02)', () => {
  const USED = { blockNumber: '100', blockHash: `0x${'7a'.repeat(32)}` as Hex, transactionHash: TX };
  const STORED = `0x${'7b'.repeat(32)}` as Hex;
  // verify の合図: 成功した receipt に、この購入の nonce の使用の log はあるが、お店への送金が無い。
  const ELSEWHERE = { ok: false, reason: 'transfer_missing', authorizationUsed: true };
  const PAID = { ok: true, state: 'confirmed', blockNumber: 100n };
  const TX2 = `0x${'7c'.repeat(32)}` as Hex;
  const lastWritten = () => JSON.parse(h.kvEval.mock.calls.at(-1)![2][4]) as Record<string, unknown>;
  beforeEach(() => {
    h.transactions.mockResolvedValue([TX]);
    h.verify.mockResolvedValue(ELSEWHERE);
  });

  it('証拠があれば終端にして、cron の列から外し、rail を解き、warn に残す', async () => {
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    expect(h.usedElsewhere).toHaveBeenCalledTimes(1);
    // 保存済みの hash が無い購入では storedTxHash を渡さない。
    expect(h.usedElsewhere).toHaveBeenCalledWith({ intent: { ...active, payer: active.claim.payer }, txHash: TX });
    // 1 回目 = 今までどおりの進捗の保存 (+ 証明待ちの hash)。証明は、その保存の後に始める。
    expect(h.kvEval).toHaveBeenCalledTimes(2);
    const progress = h.kvEval.mock.calls[0]![2] as string[];
    expect(progress[3]).toBe(JSON.stringify(active));
    expect(progress[5]).toBe('0');
    expect(JSON.parse(progress[4]!)).toMatchObject({ state: 'settling', reconcileFromBlock: '90', reconcileUsedElsewhere: TX, nextReconcileAt: NOW + 30_000 });
    expect(h.usedElsewhere.mock.invocationCallOrder[0]!).toBeGreaterThan(h.kvEval.mock.invocationCallOrder[0]!);
    // 2 回目 = 終端の CAS。保存した進捗の record と比べ、pending の ZSET から外す。
    const args = h.kvEval.mock.calls[1]![2] as string[];
    expect(args[3]).toBe(progress[4]);
    expect(lastWritten()).toMatchObject({ state: 'failed_prebroadcast', failureReason: 'authorization_used_elsewhere', failedAt: NOW });
    expect(args[5]).toBe('1');
    expect(parseStoreUsdcIntent(args[4])).toMatchObject({ state: 'failed_prebroadcast', failureReason: 'authorization_used_elsewhere' });
    // 終端の record = 保存した進捗の record に、終端の欄を足したもの (進捗を巻き戻さない)。
    expect(JSON.parse(args[4]!)).toEqual({ ...JSON.parse(progress[4]!), state: 'failed_prebroadcast', failedAt: NOW, failureReason: 'authorization_used_elsewhere' });
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(expect.objectContaining({ rail: 'usdc', intentSalt: SALT, authorizationHash: active.authorizationHash }));
    expect(h.warn).toHaveBeenCalledWith('creator_store.usdc_purchase_authorization_used_elsewhere', {
      intentSalt: SALT, usedTransaction: TX, usedBlock: '100',
    });
    // 取り消しは探さない (使用の log を見ている)。
    expect(h.cancel).not.toHaveBeenCalled();
  });

  // settle の tx が、先に載った別の用途の使用に負けて revert した場合。保存済みの hash は証明に渡し、終端の record からは外す
  // (保存 schema は failed の txHash を期限切れ未使用の証明のときだけ許す)。
  it('保存済みの支払い tx がある購入は、その hash を証明に渡し、終端の record からは外す', async () => {
    reads(key, { ...active, txHash: STORED });
    h.verify.mockImplementation(async ({ txHash }: { txHash: Hex }) =>
      txHash === STORED ? { ok: false, reason: 'receipt_reverted' } : ELSEWHERE);
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    expect(h.usedElsewhere).toHaveBeenCalledWith(expect.objectContaining({ txHash: TX, storedTxHash: STORED }));
    expect(lastWritten()).not.toHaveProperty('txHash');
    expect(parseStoreUsdcIntent(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ failureReason: 'authorization_used_elsewhere' });
  });

  it('署名だけの購入 (signed) は、indeterminate にしてから同じ道で終端にする', async () => {
    reads(key, signed);
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    // indeterminate → 進捗の保存 → 終端。どの CAS も、直前に保存した record と比べる (古い raw で比べない)。
    expect(h.kvEval).toHaveBeenCalledTimes(3);
    const [first, second, third] = h.kvEval.mock.calls.map((call) => call[2] as string[]) as [string[], string[], string[]];
    expect(JSON.parse(first[4]!)).toMatchObject({ state: 'indeterminate' });
    expect(second[3]).toBe(first[4]);
    expect(JSON.parse(second[4]!)).toMatchObject({ state: 'indeterminate', reconcileUsedElsewhere: TX });
    expect(third[3]).toBe(second[4]);
    expect(JSON.parse(third[4]!)).toMatchObject({ state: 'failed_prebroadcast', failureReason: 'authorization_used_elsewhere' });
  });

  // finalized 前・読み取りの障害。証明待ち (reconcileUsedElsewhere・1 件) として保存し、次の回の最後にも確かめる (cron は
  // 通り過ぎたページへ戻らないので、保存しないと二度と見つからない)。保留候補の列・cursor は今までと同じ。
  it('いまは証明できない (retry) 候補は、終端にせず証明待ちとして保存し、次の回に証明できたら終端にする', async () => {
    h.usedElsewhere.mockResolvedValue({ evidence: null, retry: true });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    const saved = lastWritten();
    expect(saved).toMatchObject({ state: 'settling', reconcileUsedElsewhere: TX, reconcileFromBlock: '90' });
    expect(saved).not.toHaveProperty('reconcileDeferred');
    expect(parseStoreUsdcIntent(JSON.stringify(saved))).toMatchObject({ reconcileUsedElsewhere: TX });
    // 書き込みは進捗の保存の 1 回だけ (証明待ちが変わらなければ書き直さない)。
    expect(h.kvEval).toHaveBeenCalledTimes(1);
    expect(h.release).not.toHaveBeenCalled();
    // 次の回: 使用の log のページをもう読まなくても (走査は空)、証明待ちの hash を確かめる。候補の照合はやり直さない。
    reads(key, saved);
    h.transactions.mockResolvedValue([]);
    h.verify.mockClear();
    h.usedElsewhere.mockClear().mockResolvedValue({ evidence: USED, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW + 60_000 })).toEqual({ ok: true, state: 'failed' });
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.usedElsewhere).toHaveBeenCalledTimes(1);
    expect(h.usedElsewhere).toHaveBeenCalledWith(expect.objectContaining({ txHash: TX }));
    expect(lastWritten()).toMatchObject({ state: 'failed_prebroadcast', failureReason: 'authorization_used_elsewhere' });
    // 終端の record に証明待ちの欄が残っていても読める (終端の後は使わない欄)。
    expect(parseStoreUsdcIntent(h.kvEval.mock.calls.at(-1)![2][4])).toMatchObject({ state: 'failed_prebroadcast', reconcileUsedElsewhere: TX });
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('証明待ちの hash が証拠にならないと分かったら、欄を消す', async () => {
    reads(key, { ...active, reconcileUsedElsewhere: TX });
    h.transactions.mockResolvedValue([]);
    h.usedElsewhere.mockResolvedValue({ evidence: null, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.usedElsewhere).toHaveBeenCalledTimes(1);
    expect(lastWritten()).not.toHaveProperty('reconcileUsedElsewhere');
  });

  it('証明待ちの hash がまだ証明できなければ、欄を保つ', async () => {
    reads(key, { ...active, reconcileUsedElsewhere: TX });
    h.transactions.mockResolvedValue([]);
    h.usedElsewhere.mockResolvedValue({ evidence: null, retry: true });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(lastWritten()).toMatchObject({ reconcileUsedElsewhere: TX });
  });

  // 証明待ちは 1 件だけ。この回に見つけた候補を先に確かめ、どちらも証明できなければ新しい方を残す (正規の使用は 1 つだけ)。
  it('証明待ちは 1 件: この回に見つけた候補を先に確かめ、新しい方を残す', async () => {
    reads(key, { ...active, reconcileUsedElsewhere: TX2 });
    h.usedElsewhere.mockResolvedValue({ evidence: null, retry: true });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.usedElsewhere.mock.calls.map(([arg]) => (arg as { txHash: Hex }).txHash)).toEqual([TX, TX2]);
    expect(lastWritten()).toMatchObject({ reconcileUsedElsewhere: TX });
  });

  it('この回の候補が証拠にならず、持ち越した hash がまだ証明できなければ、証明待ちを持ち越した hash に替える', async () => {
    reads(key, { ...active, reconcileUsedElsewhere: TX2 });
    h.usedElsewhere.mockImplementation(async ({ txHash }: { txHash: Hex }) => ({ evidence: null, retry: txHash === TX2 }));
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.kvEval).toHaveBeenCalledTimes(2);
    expect(JSON.parse((h.kvEval.mock.calls[0]![2] as string[])[4]!)).toMatchObject({ reconcileUsedElsewhere: TX });
    expect(lastWritten()).toMatchObject({ reconcileUsedElsewhere: TX2 });
  });

  it('この回の候補が証拠にならず、持ち越した hash が証明できれば終端にする', async () => {
    reads(key, { ...active, reconcileUsedElsewhere: TX2 });
    h.usedElsewhere.mockImplementation(async ({ txHash }: { txHash: Hex }) =>
      (txHash === TX2 ? { evidence: { ...USED, transactionHash: TX2 }, retry: false } : { evidence: null, retry: false }));
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    expect(h.warn).toHaveBeenCalledWith('creator_store.usdc_purchase_authorization_used_elsewhere', {
      intentSalt: SALT, usedTransaction: TX2, usedBlock: '100',
    });
  });

  it('同じ hash を走査がもう一度見つけた回は、証明を 1 回だけ行う', async () => {
    reads(key, { ...active, reconcileUsedElsewhere: TX });
    h.usedElsewhere.mockResolvedValue({ evidence: null, retry: true });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.usedElsewhere).toHaveBeenCalledTimes(1);
  });

  it.each([['文字列でない', 1], ['tx hash の形でない', '0x12'], ['大文字', `0x${'AB'.repeat(32)}`], ['null', null]])(
    '証明待ちの欄が壊れた record (%s) は読まない',
    (_label, value) => {
      expect(parseStoreUsdcIntent(JSON.stringify({ ...active, reconcileUsedElsewhere: value }))).toBeNull();
      // 欄は binding に含めない (正しい形なら、欄の有無にかかわらず同じ record として読める)。
      expect(parseStoreUsdcIntent(JSON.stringify({ ...active, reconcileUsedElsewhere: TX }))).toMatchObject({ bindingHash: active.bindingHash });
    },
  );

  it('証拠にならない取引 (retry なし) は、今までどおり飛ばして先へ進む (保存した証明待ちは消す)', async () => {
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.usedElsewhere).toHaveBeenCalledTimes(1);
    // 進捗の保存 (証明待ちつき) → 証明 → 証明待ちを消す保存。消す保存は、保存した進捗の record と比べ、ほかの欄は変えない。
    expect(h.kvEval).toHaveBeenCalledTimes(2);
    const [progress, cleared] = h.kvEval.mock.calls.map((call) => call[2] as string[]) as [string[], string[]];
    expect(cleared[3]).toBe(progress[4]);
    const { reconcileUsedElsewhere: _pending, ...rest } = JSON.parse(progress[4]!) as Record<string, unknown>;
    expect(_pending).toBe(TX);
    expect(JSON.parse(cleared[4]!)).toEqual(rest);
    expect(lastWritten()).toMatchObject({ state: 'settling' });
    expect(lastWritten()).not.toHaveProperty('reconcileDeferred');
    expect(lastWritten()).not.toHaveProperty('reconcileUsedElsewhere');
    expect(h.release).not.toHaveBeenCalled();
  });

  // 合図の無い transfer_missing (receipt に nonce の使用の log が無い) と、ほかの不一致は証明へ進まない。
  it.each([
    [{ ok: false, reason: 'transfer_missing' }],
    [{ ok: false, reason: 'authorization_missing' }],
    [{ ok: false, reason: 'receipt_reverted' }],
    [{ ok: false, reason: 'transaction_consumed' }],
    [{ ok: true, state: 'pending', reason: 'canonical' }],
  ])('%o は証明へ進まず、今までどおり飛ばす', async (verification) => {
    h.verify.mockResolvedValue(verification);
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.usedElsewhere).not.toHaveBeenCalled();
    expect(lastWritten()).not.toHaveProperty('reconcileDeferred');
    expect(lastWritten()).not.toHaveProperty('reconcileUsedElsewhere');
  });

  // 支払い (お店への送金がある) は、証明を呼ばずに今までどおり確定する。
  it('支払い済みの候補は証明へ進まず settled になる', async () => {
    h.verify.mockResolvedValue(PAID);
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'settled' });
    expect(h.usedElsewhere).not.toHaveBeenCalled();
  });

  // 証明は、保存済み hash・保留候補・走査のどれからも支払いを採用できなかった回の最後にだけ行う。証明の読み取りが、
  // 同じ回に採用できる支払いを遅らせない (証明を先に始めると、その時間ぶん後ろの候補の照合が次の回になる)。
  it('同じ回の後ろの候補が支払いなら、証明を始めずに settled にする', async () => {
    h.transactions.mockResolvedValue([TX, TX2]);
    h.verify.mockImplementation(async ({ txHash }: { txHash: Hex }) => (txHash === TX ? ELSEWHERE : PAID));
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'settled' });
    expect(h.usedElsewhere).not.toHaveBeenCalled();
    expect(h.warn.mock.calls.some(([event]) => event === 'creator_store.usdc_purchase_authorization_used_elsewhere')).toBe(false);
  });

  it('証明待ちを持ち越していた回も、走査で見つけた支払いを先に採用する (証明を始めない)', async () => {
    reads(key, { ...active, reconcileUsedElsewhere: TX });
    h.transactions.mockResolvedValue([TX2]);
    h.verify.mockResolvedValue(PAID);
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'settled' });
    expect(h.usedElsewhere).not.toHaveBeenCalled();
  });

  it('証明は、この回の候補を全部照合した後に始める', async () => {
    h.transactions.mockResolvedValue([TX, TX2]);
    h.verify.mockImplementation(async ({ txHash }: { txHash: Hex }) => (txHash === TX ? ELSEWHERE : { ok: false, reason: 'rpc_unavailable' }));
    h.usedElsewhere.mockResolvedValue({ evidence: null, retry: true });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.verify).toHaveBeenCalledTimes(2);
    expect(h.usedElsewhere).toHaveBeenCalledTimes(1);
    expect(h.usedElsewhere.mock.invocationCallOrder[0]!).toBeGreaterThan(h.verify.mock.invocationCallOrder[1]!);
    // 読めなかった支払いの候補は保留候補の列に、証明待ちは専用の欄に (列には入れない)。
    expect(lastWritten()).toMatchObject({ reconcileDeferred: [TX2], reconcileUsedElsewhere: TX });
  });

  // 支払いの採用を main と同じに保つ: 証明待ちの候補があっても無くても、保留候補の列・交替の印・cursor の保存は同じ。
  // (比べる相手 = 同じ取引を、合図の無い transfer_missing として飛ばした回 = この直しの前の動き)
  it.each([
    ['列が満杯', Array.from({ length: STORE_USDC_RECONCILE_MAX_DEFERRED }, (_, i) => `0x${(i + 1).toString(16).padStart(64, '0')}` as Hex)],
    ['列に 1 件', [`0x${'01'.padStart(64, '0')}` as Hex]],
    ['列が空', [] as Hex[]],
  ])('保留候補の列・交替の印・cursor の保存は、証明待ちの候補があっても変わらない (%s)', async (_label, stuck) => {
    const start = stuck.length > 0 ? { ...active, reconcileDeferred: stuck } : active;
    const run = async (verification: unknown) => {
      reads(key, start);
      h.kvEval.mockClear();
      h.transactions.mockResolvedValue([TX]);
      h.verify.mockImplementation(async ({ txHash }: { txHash: Hex }) => (txHash === TX ? verification : { ok: false, reason: 'rpc_unavailable' }));
      h.usedElsewhere.mockResolvedValue({ evidence: null, retry: true });
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: Date.now() + 25_000 })).toEqual({ ok: true, state: 'pending' });
      return lastWritten();
    };
    const before = await run({ ok: false, reason: 'transfer_missing' });
    const after = await run(ELSEWHERE);
    expect(before).not.toHaveProperty('reconcileUsedElsewhere');
    expect(after).toMatchObject({ reconcileUsedElsewhere: TX });
    const { reconcileUsedElsewhere: _pending, ...rest } = after;
    expect(rest).toEqual(before);
    expect(h.warn.mock.calls.some(([event]) => event === 'creator_store.usdc_purchase_deferred_overflow')).toBe(false);
  });

  // cron (deadline 付き): 証明の時間が無いときは、証明を始めずに証明待ちとして保存する (cursor の進み方は今までと同じ)。
  it('証明の時間予算が無ければ、証明を始めずに証明待ちとして保存する', async () => {
    let clock = NOW;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    h.verify.mockImplementation(async () => { clock += 23_000; return ELSEWHERE; });
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    try {
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: NOW + 25_000 })).toEqual({ ok: true, state: 'pending' });
      expect(h.usedElsewhere).not.toHaveBeenCalled();
      expect(lastWritten()).toMatchObject({ state: 'settling', reconcileUsedElsewhere: TX });
      expect(lastWritten()).not.toHaveProperty('reconcileDeferred');
      expect(h.release).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  // 候補の照合に使った client を使い回さず、証明を始める時点の残り時間で作り直した client を使う。
  it('cron (deadline 付き) の証明は、その時点の残り時間で絞った client を使う', async () => {
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    const clients: unknown[] = [];
    h.bounded.mockImplementation((budget: { timeoutMs: number; deadlineAt: number }) => { const client = { budget }; clients.push(client); return client; });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW, deadline: Date.now() + 25_000 })).toEqual({ ok: true, state: 'failed' });
    const verifyClient = (h.verify.mock.calls[0]![0] as { client: unknown }).client;
    const proofClient = (h.usedElsewhere.mock.calls[0]![0] as { client: unknown }).client;
    expect(clients).toContain(verifyClient);
    expect(proofClient).toBe(clients.at(-1));
    expect(proofClient).not.toBe(verifyClient);
  });

  // 進捗を保存できなかった回 (並行の更新に負けた・KV の障害) は、今までどおり pending を返して終わる。証明は始めない
  // (終端の CAS に使う record が無い)。
  it.each([-1, -4])('進捗の保存が通らなければ (%s)、証明を始めずに今までどおり pending を返す', async (code) => {
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    h.kvEval.mockResolvedValue({ ok: true, value: code });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.kvEval).toHaveBeenCalledTimes(1);
    expect(h.usedElsewhere).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });

  it.each([[-1, { ok: true, state: 'pending' }], [-4, { ok: false, reason: 'storage' }]] as const)(
    '終端の CAS が通らなければ (%s) 終端にせず、rail も解かない',
    async (code, expected) => {
      h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
      h.kvEval.mockResolvedValueOnce({ ok: true, value: 1 }).mockResolvedValue({ ok: true, value: code });
      expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual(expected);
      // 進捗の保存と、終端の CAS の 2 回だけ (負けた後に保存し直さない)。証明待ちは進捗の保存に載っている。
      expect(h.kvEval).toHaveBeenCalledTimes(2);
      expect(JSON.parse((h.kvEval.mock.calls[0]![2] as string[])[4]!)).toMatchObject({ reconcileUsedElsewhere: TX });
      expect(h.release).not.toHaveBeenCalled();
      expect(h.warn).not.toHaveBeenCalledWith('creator_store.usdc_purchase_authorization_used_elsewhere', expect.anything());
    },
  );

  // 証明待ちを直す保存 (証拠にならないと分かった hash を消す) が通らなくても、今までどおり pending を返す。
  it.each([-1, -4])('証明待ちを消す保存が通らなくても (%s) pending を返す', async (code) => {
    h.kvEval.mockResolvedValueOnce({ ok: true, value: 1 }).mockResolvedValue({ ok: true, value: code });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.kvEval).toHaveBeenCalledTimes(2);
  });

  // RPC の壊れた応答 (tx hash の形でない) は証明の候補にしない: 証明待ちの欄に保存すると record が読めなくなる。
  it('形の違う hash は証明の候補にせず、証明待ちにも保存しない', async () => {
    h.transactions.mockResolvedValue(['0x12' as Hex]);
    h.usedElsewhere.mockResolvedValue({ evidence: null, retry: true });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'pending' });
    expect(h.usedElsewhere).not.toHaveBeenCalled();
    expect(lastWritten()).not.toHaveProperty('reconcileUsedElsewhere');
    expect(parseStoreUsdcIntent(JSON.stringify(lastWritten()))).not.toBeNull();
  });

  it('warn の記録に失敗しても、保存済みの終端の結果を返す', async () => {
    h.usedElsewhere.mockResolvedValue({ evidence: USED, retry: false });
    h.warn.mockImplementation(() => { throw new Error('logger down'); });
    expect(await reconcileStoreUsdcIntent(SALT, { now: NOW })).toEqual({ ok: true, state: 'failed' });
    expect(h.release).toHaveBeenCalledTimes(1);
  });
});

