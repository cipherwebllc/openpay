import { gatewayAttestation, gatewaySpec } from '../fixtures/gateway';
import { pad } from 'viem';
import { act, configure, fireEvent, renderHook, waitFor, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ReactNode } from 'react';
import { createPublicClient, type Address, type Hex } from 'viem';
import { useCrossChainPayment } from '@/hooks/useCrossChainPayment';
import { CrossChainHint } from '@/components/CrossChainHint';
import { renderWithIntl } from '../_helpers/i18n';
import { env } from '@/lib/env';
import * as chains from '@/lib/chains';
import { readAllCrossChainBalances } from '@/lib/crossChain/balance';
import { executeCctpTransfer, executeGatewayTransfer, CrossChainBurnUnresolvedError, CrossChainQuoteExpiredError, CrossChainRecoveryBurnBlockedError, type CctpResumeState } from '@/lib/crossChain/execute';
import { acceptForwardQuote, fetchCctpBurnFees, pollIrisAttestation } from '@/lib/crossChain/cctp';
import { requestAttestation } from '@/lib/crossChain/gateway';
import { BUYER_SOURCE_TARGETS } from '@/lib/crossChain/config';
import { __resetContractDeployedCacheForTest } from '@/lib/crossChain/deploycheck';
import { saveResumeStateStrict, loadResumeState, loadGatewayReceipts, ResumeStoreReadError, type ResumeSessionKey } from '@/lib/crossChain/resumeStore';
import { logPaymentEvent } from '@/lib/paymentLog';
import fees from '../fixtures/cctp/arc-forwarding/fees-6-to-26-sandbox.json';

const account = '0x1111111111111111111111111111111111111111' as Address;
const recipient = '0x2222222222222222222222222222222222222222' as Address;
const hash = `0x${'ab'.repeat(32)}` as Hex;
const { publicClientFor, publicClients, connection, wallet, switchChainAsync, gatewayMint } = vi.hoisted(() => {
  const gatewayMint: { hash?: `0x${string}` } = {};
  const blockHash = `0x${'01'.repeat(32)}` as `0x${string}`;
  const makeClient = (chainId: number) => ({
    chain: { id: chainId },
    getCode: vi.fn().mockResolvedValue('0x6000'),
    readContract: vi.fn().mockResolvedValue(302_400n),
    getBlockNumber: vi.fn().mockResolvedValue(chainId === 84532 ? 1234n : 900000n),
    getTransactionCount: vi.fn().mockResolvedValue(1),
    request: vi.fn(async (a: { method: string; params?: unknown[] }) => a.method === 'eth_call'
      ? `0x${'0'.repeat(63)}${gatewayMint.hash ? '1' : '0'}`
      : { hash: blockHash, number: '0x01', l1BlockNumber: '0x01' }),
    getLogs: vi.fn(async () => gatewayMint.hash ? [{ transactionHash: gatewayMint.hash, blockHash, blockNumber: 1n, removed: false }] : []),
    getTransactionReceipt: vi.fn().mockResolvedValue({ status: 'success', logs: [] }),
    waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: `0x${string}` }) => { gatewayMint.hash = hash; return { status: 'success', transactionHash: hash }; }),
  });
  const publicClients = new Map<number, ReturnType<typeof makeClient>>();
  const publicClientFor = (chainId: number) => {
    if (!publicClients.has(chainId)) publicClients.set(chainId, makeClient(chainId));
    return publicClients.get(chainId)!;
  };
  const connection = { chainId: 5042002 };
  return {
    gatewayMint, publicClientFor, publicClients, connection,
    wallet: { getChainId: vi.fn(), writeContract: vi.fn(), sendTransaction: vi.fn(), signTypedData: vi.fn() },
    switchChainAsync: vi.fn(),
  };
});
vi.mock('viem', async (actual) => ({ ...await actual<typeof import('viem')>(),
  createPublicClient: vi.fn(({ chain }: { chain: { id: number } }) => publicClientFor(chain.id)) }));
vi.mock('wagmi', () => ({ useAccount: () => ({ address: account }),
  useWalletClient: () => ({ data: { ...wallet, chain: { id: connection.chainId } } }),
  usePublicClient: (options?: { chainId?: number }) => publicClientFor(options?.chainId ?? connection.chainId),
  useSwitchChain: () => ({ switchChainAsync }) }));
vi.mock('@/lib/crossChain/balance', async (actual) => ({ ...await actual<typeof import('@/lib/crossChain/balance')>(), readAllCrossChainBalances: vi.fn() }));
vi.mock('@/lib/crossChain/cctp', async (actual) => ({ ...await actual<typeof import('@/lib/crossChain/cctp')>(), fetchCctpBurnFees: vi.fn(), pollIrisAttestation: vi.fn() }));
vi.mock('@/lib/crossChain/gateway', async (actual) => ({ ...await actual<typeof import('@/lib/crossChain/gateway')>(), requestAttestation: vi.fn() }));
vi.mock('@/lib/crossChain/execute', async (actual) => ({ ...await actual<typeof import('@/lib/crossChain/execute')>(), executeCctpTransfer: vi.fn(), executeGatewayTransfer: vi.fn() }));
vi.mock('@/lib/paymentLog', async (actual) => ({ ...await actual<typeof import('@/lib/paymentLog')>(), logPaymentEvent: vi.fn() }));
const args = { targetChainId: 5042002, requiredAtomic: 1000000n, recipient, feeReceiver: account };
const key: ResumeSessionKey = { account, kind: 'cctp-v2', sourceChainId: 84532, destChainId: 5042002, recipient, valueAtomic: 1000000n, feeAtomic: 0n };
function saved(): CctpResumeState {
  return { burnTxHash: hash, burnIntent: { v: 1, chainId: 84532, amount: '1020632', destinationDomain: 26,
    depositor: account, burnToken: account, mintRecipient: recipient, block: '100', at: 0, nonceLatest: 1, noncePending: 1 },
  forward: { state: 'awaiting-forward', scanFromBlock: '100', acceptedQuote: acceptForwardQuote({ sourceChainId: 84532,
    destChainId: 5042002, sourceDomain: 6, destDomain: 26, recipient, valueAtomic: '1000000' }, fees[0]) } };
}
let qc: QueryClient;
function wrapper({ children }: { children: ReactNode }) { return <QueryClientProvider client={qc}>{children}</QueryClientProvider>; }
beforeEach(() => {
  publicClients.clear();
  gatewayMint.hash = undefined;
  connection.chainId = 5042002;
  vi.mocked(executeCctpTransfer).mockReset();
  vi.mocked(executeGatewayTransfer).mockReset();
  wallet.getChainId.mockImplementation(async () => connection.chainId);
  switchChainAsync.mockImplementation(async ({ chainId }: { chainId: number }) => { connection.chainId = chainId; });
  __resetContractDeployedCacheForTest();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(env, 'enableUsdcArc', 'get').mockReturnValue(true);
  vi.spyOn(env, 'enableUsdcArcCrossChain', 'get').mockReturnValue(true);
  vi.mocked(fetchCctpBurnFees).mockResolvedValue(fees[0]);
  vi.mocked(readAllCrossChainBalances).mockResolvedValue({ wallet: [{ target: { chainId: 84532, domain: 6, isTestnet: true, role: 'merchant-and-buyer' },
    balance: 3000000n, status: 'ok' }], gateway: { status: 'ok', perDomain: new Map(), total: 0n }, gatewayReadyDomains: new Set() } as never);
});
afterEach(() => { qc.clear(); localStorage.clear(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it.each([80002, 5042002])('requires explicit option selection for target %s (no auto-execute API)', (targetChainId) => {
  const { result } = renderHook(() => useCrossChainPayment({ ...args, targetChainId, enabled: false }), { wrapper });
  expect(result.current.executeOption).toBeTypeOf('function');
  expect(result.current).not.toHaveProperty('execute');
  expect(executeGatewayTransfer).not.toHaveBeenCalled();
  expect(executeCctpTransfer).not.toHaveBeenCalled();
});

describe.each([false, true])('D9 Gateway committed recovery independent of readiness (flag=%s)', (enabled) => {
  beforeEach(() => vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(enabled));
  const legacyArgs = { ...args, targetChainId: 80002 };
  const merchantAttestation = gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) });

  it.each(BUYER_SOURCE_TARGETS)('restores the committed lock for source $chainId when its readiness probe fails', async (target) => {
    const gatewayKey: ResumeSessionKey = { ...key, kind: 'gateway', sourceChainId: target.chainId, destChainId: legacyArgs.targetChainId };
    saveResumeStateStrict(gatewayKey, { merchantAttestation });
    const source = publicClientFor(target.chainId);
    source.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'withdrawalDelay') throw new Error('Gateway readiness RPC unavailable');
      return 3_000_000n;
    });
    const actual = await vi.importActual<typeof import('@/lib/crossChain/balance')>('@/lib/crossChain/balance');
    vi.mocked(readAllCrossChainBalances).mockImplementation((account) => actual.readAllCrossChainBalances(account, {
      fetch: vi.fn(async () => new Response(JSON.stringify({ balances: [{ domain: target.domain, balance: '3' }] }))),
    }));

    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.isFetchingBalances).toBe(false));

    expect(source.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'withdrawalDelay' }));
    expect(result.current.pathOptions.some((option) => option.kind === 'gateway' && !option.recoveryOnly)).toBe(false);
    expect(result.current.pathOptions).toContainEqual(expect.objectContaining({
      kind: 'gateway', sourceChainId: target.chainId, recoveryOnly: true,
    }));
    expect(result.current.isCommitted).toBe(true);
    expect(loadResumeState(gatewayKey)).toEqual({ merchantAttestation });
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it('restores the lock before balances are available, with the query disabled', () => {
    saveResumeStateStrict({ ...key, kind: 'gateway', destChainId: legacyArgs.targetChainId }, { merchantAttestation });
    const { result } = renderHook(() => useCrossChainPayment({ ...legacyArgs, enabled: false }), { wrapper });
    expect(result.current.pathOptions).toEqual([expect.objectContaining({
      kind: 'gateway', sourceChainId: key.sourceChainId, recoveryOnly: true,
    })]);
    expect(result.current.isCommitted).toBe(true);
    expect(readAllCrossChainBalances).not.toHaveBeenCalled();
  });

  it('does not restore another recipient’s payment lock', () => {
    saveResumeStateStrict({ ...key, kind: 'gateway', destChainId: legacyArgs.targetChainId, recipient: account }, { merchantAttestation });
    const { result } = renderHook(() => useCrossChainPayment({ ...legacyArgs, enabled: false }), { wrapper });
    expect(result.current.isCommitted).toBe(false);
  });
});

describe('Gateway rollout preserves saved recovery with the flag OFF', () => {
  const legacyArgs = { ...args, targetChainId: 80002 };
  const gatewayKey: ResumeSessionKey = { ...key, kind: 'gateway', destChainId: 80002 };
  const state = { merchantAttestation: gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) }) };

  beforeEach(async () => {
    connection.chainId = 80002;
    const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
    vi.mocked(executeGatewayTransfer).mockImplementation(actual.executeGatewayTransfer);
    wallet.sendTransaction.mockResolvedValue(hash);
    saveResumeStateStrict(gatewayKey, state);
  });

  it.each(['empty', 'failed', 'loading'])(
    'exposes and resumes a saved attestation when balances are %s', async (status) => {
      if (status === 'loading') vi.mocked(readAllCrossChainBalances).mockImplementation(() => new Promise(() => {}));
      else if (status === 'failed') vi.mocked(readAllCrossChainBalances).mockRejectedValue(new Error('offline'));
      else vi.mocked(readAllCrossChainBalances).mockResolvedValue({
        wallet: [], gateway: { status: 'ok', depositor: account, total: 0n, perDomain: new Map() }, gatewayReadyDomains: new Set(),
      });
      const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
      await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'gateway')).toBe(true));
      await waitFor(() => expect(result.current.isCommitted).toBe(true));
      const option = result.current.pathOptions.find((o) => o.kind === 'gateway')!;
      expect(result.current.isOptionResumable(option)).toBe(true);
      await act(async () => { await result.current.executeOption(option); });
      expect(executeGatewayTransfer).toHaveBeenCalledWith(expect.objectContaining({ resume: state }));
      expect(wallet.signTypedData).not.toHaveBeenCalled();
      expect(requestAttestation).not.toHaveBeenCalled();
      expect(wallet.sendTransaction).toHaveBeenCalledTimes(1);
      expect(result.current.result).toMatchObject({ path: 'gateway', mintTxHash: hash });
      expect(loadResumeState(gatewayKey)).toBeUndefined();
      expect(loadGatewayReceipts(account, 80002)[0].state.merchantAttestation).toEqual(state.merchantAttestation);
    },
  );

  it.each(['loading', 'empty', 'failed'])('shows a usable resume button while balances are %s', async (status) => {
    if (status === 'loading') vi.mocked(readAllCrossChainBalances).mockImplementation(() => new Promise(() => {}));
    else if (status === 'failed') vi.mocked(readAllCrossChainBalances).mockRejectedValue(new Error('offline'));
    else vi.mocked(readAllCrossChainBalances).mockResolvedValue({
      wallet: [], gateway: { status: 'ok', depositor: account, total: 0n, perDomain: new Map() }, gatewayReadyDomains: new Set(),
    });
    renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled
      tokenAddress={account} displayDecimals={6} directIsGasless={false} /> }));
    expect(await screen.findByRole('button', { name: '送金状態を再確認' })).toBeEnabled();
    expect(screen.queryByText(/残高: 0/)).not.toBeInTheDocument();
  });

  it('does not reuse recovery for a different invoice amount', async () => {
    const { result } = renderHook(() => useCrossChainPayment({ ...legacyArgs, requiredAtomic: 2_000_000n }), { wrapper });
    await waitFor(() => expect(result.current.isFetchingBalances).toBe(false));
    expect(result.current.pathOptions.some((o) => o.kind === 'gateway')).toBe(false);
  });

  it('rejects a stale Gateway option if its saved attestation has disappeared', async () => {
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'gateway')).toBe(true));
    const option = result.current.pathOptions.find((o) => o.kind === 'gateway')!;
    localStorage.clear();
    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toThrow('Gateway cross-chain is disabled');
    });
    expect(executeGatewayTransfer).not.toHaveBeenCalled();
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });
});

describe('source-chain client routing with the wallet connected to the destination', () => {
  const legacyArgs = { ...args, targetChainId: 80002 };
  const legacyKey = { ...key, destChainId: legacyArgs.targetChainId };
  const burnHash = `0x${'bc'.repeat(32)}` as Hex;
  const mintHash = `0x${'cd'.repeat(32)}` as Hex;

  beforeEach(async () => {
    vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
    connection.chainId = legacyArgs.targetChainId;
    const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
    vi.mocked(executeCctpTransfer).mockImplementation(actual.executeCctpTransfer);
    vi.mocked(executeGatewayTransfer).mockImplementation(actual.executeGatewayTransfer);
    wallet.writeContract.mockResolvedValue(hash);
    wallet.sendTransaction.mockImplementation(async ({ chain }: { chain: { id: number } }) =>
      chain.id === legacyKey.sourceChainId ? burnHash : mintHash);
    wallet.signTypedData.mockResolvedValue(hash);
    vi.mocked(pollIrisAttestation).mockResolvedValue({ status: 'complete', message: '0x1234', attestation: '0x5678' });
    vi.mocked(requestAttestation).mockImplementation(async ({ burnIntent }) => gatewayAttestation(burnIntent.spec, 1_000_000n));
    vi.mocked(readAllCrossChainBalances).mockResolvedValue({
      wallet: [{ target: { chainId: 84532, domain: 6, isTestnet: true, role: 'merchant-and-buyer' },
        balance: 3000000n, status: 'ok' }],
      gateway: { status: 'ok', perDomain: new Map([[6, 3000000n]]), total: 3000000n },
      gatewayReadyDomains: new Set([6]),
    } as never);
  });

  it.each(['cctp-v2', 'gateway'] as const)('rejects a missing source chain definition before constructing the %s client or executing', async (kind) => {
    vi.spyOn(chains, 'chainObjectForId').mockReturnValue(undefined);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === kind)).toBe(true));

    await act(async () => {
      await expect(result.current.executeOption(result.current.pathOptions.find((o) => o.kind === kind)!))
        .rejects.toThrow(`Unsupported source chainId ${legacyKey.sourceChainId}`);
    });

    expect(createPublicClient).not.toHaveBeenCalled();
    expect(executeCctpTransfer).not.toHaveBeenCalled();
    expect(executeGatewayTransfer).not.toHaveBeenCalled();
    expect(switchChainAsync).not.toHaveBeenCalled();
  });

  it('reads legacy CCTP approval and burn receipts on the selected source, then the mint on the destination', async () => {
    const source = publicClientFor(legacyKey.sourceChainId);
    const dest = publicClientFor(legacyArgs.targetChainId);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;

    await act(async () => { await result.current.executeOption(option); });

    expect(source.waitForTransactionReceipt).toHaveBeenNthCalledWith(1, { hash });
    expect(source.waitForTransactionReceipt).toHaveBeenNthCalledWith(2, { hash: burnHash });
    expect(dest.waitForTransactionReceipt.mock.calls).toEqual([[{ hash: mintHash }]]);
    expect(wallet.writeContract).toHaveBeenCalledWith(expect.objectContaining({ chain: expect.objectContaining({ id: 84532 }) }));
    expect(result.current.result).toMatchObject({ path: 'cctp-v2', burnTxHash: burnHash, mintTxHash: mintHash });
  });

  it('reconciles a persisted burn receipt on the source without approving or burning again', async () => {
    saveResumeStateStrict(legacyKey, { approveTxHash: hash, burnTxHash: burnHash });
    const source = publicClientFor(legacyKey.sourceChainId);
    const dest = publicClientFor(legacyArgs.targetChainId);
    dest.getTransactionReceipt.mockRejectedValue(Object.assign(new Error('not on destination'), { name: 'TransactionReceiptNotFoundError' }));
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));

    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!); });

    expect(source.getTransactionReceipt.mock.calls).toEqual([[{ hash: burnHash }]]);
    expect(dest.getTransactionReceipt).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction.mock.calls).toEqual([[expect.objectContaining({ chain: expect.objectContaining({ id: legacyArgs.targetChainId }) })]]);
    expect(loadResumeState(legacyKey)).toBeUndefined();
  });

  it('probes a persisted unresolved burn using source nonces, height and logs before switching the wallet', async () => {
    const marker = { ...saved().burnIntent!, amount: '1000000', destinationDomain: 7, block: '1200', at: Date.now() };
    saveResumeStateStrict(legacyKey, { burnIntent: marker, burnTxHash: burnHash });
    const source = publicClientFor(legacyKey.sourceChainId);
    const dest = publicClientFor(legacyArgs.targetChainId);
    source.getTransactionReceipt.mockRejectedValue(Object.assign(new Error('not mined'), { name: 'TransactionReceiptNotFoundError' }));
    dest.getTransactionReceipt.mockRejectedValue(Object.assign(new Error('not on destination'), { name: 'TransactionReceiptNotFoundError' }));
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));

    await act(async () => {
      await expect(result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!)).rejects.toBeInstanceOf(CrossChainBurnUnresolvedError);
    });

    expect(source.getTransactionReceipt).toHaveBeenCalledWith({ hash: burnHash });
    expect(source.getTransactionCount).toHaveBeenCalledWith({ address: account, blockTag: 'pending' });
    expect(source.getTransactionCount).toHaveBeenCalledWith({ address: account, blockTag: 'latest' });
    expect(source.getBlockNumber).toHaveBeenCalledOnce();
    expect(source.getLogs).toHaveBeenCalledWith(expect.objectContaining({ toBlock: 1234n }));
    expect(dest.getTransactionReceipt).not.toHaveBeenCalled();
    expect(dest.getTransactionCount).not.toHaveBeenCalled();
    expect(dest.getBlockNumber).not.toHaveBeenCalled();
    expect(dest.getLogs).not.toHaveBeenCalled();
    expect(switchChainAsync).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(loadResumeState(legacyKey)).toMatchObject({ burnIntent: marker, burnTxHash: burnHash });

    // Manual hash adoption is also source-scoped while the wallet stays on the destination.
    source.getTransactionReceipt.mockResolvedValue({ status: 'reverted' });
    await act(async () => { expect(await result.current.adoptBurnTxHash(burnHash)).toEqual({ ok: false, reason: 'reverted' }); });
    expect(source.getTransactionReceipt).toHaveBeenCalledTimes(2);
    expect(dest.getTransactionReceipt).not.toHaveBeenCalled();
  });

  it('builds the Gateway burn intent from the selected source height', async () => {
    const source = publicClientFor(legacyKey.sourceChainId);
    const dest = publicClientFor(legacyArgs.targetChainId);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'gateway')).toBe(true));

    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'gateway')!); });

    expect(source.getBlockNumber).toHaveBeenCalledOnce();
    expect(source.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'withdrawalDelay' }));
    expect(dest.readContract).not.toHaveBeenCalled();
    expect(dest.getBlockNumber).not.toHaveBeenCalled();
    expect(wallet.signTypedData).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.objectContaining({ maxBlockHeight: 1234n + 302_400n + 30_240n }),
    }));
    expect(dest.waitForTransactionReceipt.mock.calls).toEqual([[{ hash: mintHash }]]);
    expect(result.current.result).toMatchObject({ path: 'gateway', mintTxHash: mintHash });
  });

  it.each(['cctp-v2', 'gateway'] as const)('keeps the %s executor on the source client across a wallet-switch rerender and reuses it', async (kind) => {
    const source = publicClientFor(legacyKey.sourceChainId);
    const { result, rerender } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === kind)).toBe(true));
    const option = result.current.pathOptions.find((o) => o.kind === kind)!;
    const executor = kind === 'gateway' ? executeGatewayTransfer : executeCctpTransfer;
    let release!: (value: Hex) => void;
    const walletPrompt = new Promise<Hex>((resolve) => { release = resolve; });
    const prompt = kind === 'gateway' ? wallet.signTypedData : wallet.writeContract;
    prompt.mockReturnValueOnce(walletPrompt);
    let execution!: Promise<unknown>;
    await act(async () => { execution = result.current.executeOption(option); });
    await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    expect(connection.chainId).toBe(legacyKey.sourceChainId);

    rerender();
    const capturedClient = vi.mocked(executor).mock.calls[0][0].sourcePublicClient;
    await act(async () => { release(hash); await execution; });

    expect(capturedClient).toBe(source);
    expect(vi.mocked(executor).mock.calls[0][0].sourcePublicClient).toBe(capturedClient);
    expect(kind === 'gateway' ? source.getBlockNumber : source.waitForTransactionReceipt).toHaveBeenCalled();
    rerender();
    await act(async () => { await result.current.executeOption(option); });
    expect(vi.mocked(executor).mock.calls[1][0].sourcePublicClient).toBe(capturedClient);
    expect(vi.mocked(createPublicClient).mock.calls).toEqual([[expect.objectContaining({ chain: expect.objectContaining({ id: legacyKey.sourceChainId }) })]]);
  });
});

describe('Arc hook recovery and authorization', () => {
  it('mount scan is independent of disabled queries, balances, options and flag OFF', async () => {
    saveResumeStateStrict(key, saved());
    vi.spyOn(env, 'enableUsdcArcCrossChain', 'get').mockReturnValue(false);
    const { result } = renderHook(() => useCrossChainPayment({ ...args, enabled: false }), { wrapper });
    await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
    expect(result.current.pathOptions).toEqual([]); expect(readAllCrossChainBalances).not.toHaveBeenCalled();
    expect(result.current).not.toHaveProperty('execute');
  });
  it('scans all buyer sources, including sources missing from balances', async () => {
    const state = saved(); state.burnIntent!.chainId = 998;
    state.forward!.acceptedQuote = { ...state.forward!.acceptedQuote, sourceChainId: 998, sourceDomain: 19 };
    saveResumeStateStrict({ ...key, sourceChainId: 998 }, state);
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pendingRecovery?.sourceChainId).toBe(998));
    expect(fetchCctpBurnFees).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.pathOptions).toHaveLength(1));
    await act(async () => { await expect(result.current.executeOption(result.current.pathOptions[0])).rejects.toThrow('unavailable'); });
    expect(result.current.pendingRecovery?.sourceChainId).toBe(998);
    expect(executeCctpTransfer).not.toHaveBeenCalled();
  });
  it('unreadable entry blocks new execution without clearing the lock', async () => {
    saveResumeStateStrict(key, saved()); localStorage.setItem(localStorage.key(0)!, '{invalid');
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('unreadable'));
    await waitFor(() => expect(result.current.pathOptions).toHaveLength(1));
    await act(async () => { await expect(result.current.executeOption(result.current.pathOptions[0])).rejects.toThrow('unavailable'); });
    expect(executeCctpTransfer).not.toHaveBeenCalled(); expect(result.current.pendingRecovery?.kind).toBe('unreadable');
  });
  it('rejects forged and stale options before state reset; binds quote to payment', async () => {
    const { result, rerender } = renderHook((amount) => useCrossChainPayment({ ...args, requiredAtomic: amount }), { initialProps: 1000000n, wrapper });
    await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
    const original = result.current.pathOptions[0];
    await act(async () => { await expect(result.current.executeOption({ ...original })).rejects.toThrow('unavailable'); });
    rerender(2000000n);
    await act(async () => { await expect(result.current.executeOption(original)).rejects.toThrow(); });
    expect(executeCctpTransfer).not.toHaveBeenCalled();
  });
  it.each(['recipient', 'valueAtomic', 'sourceChainId', 'destChainId'] as const)('rejects current option whose quote has mismatched %s', async (field) => {
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
    const option = result.current.pathOptions[0];
    option.acceptedQuote = { ...option.acceptedQuote!, [field]: field === 'recipient' ? account : field === 'valueAtomic' ? '1' : 1 };
    await act(async () => { await expect(result.current.executeOption(option)).rejects.toThrow('binding'); });
    expect(executeCctpTransfer).not.toHaveBeenCalled();
  });
  it('verified but interrupted record remains recoverable and cleans up after accounting', async () => {
    const state = saved(); state.forward!.state = 'verified'; state.mintTxHash = hash;
    saveResumeStateStrict(key, state);
    vi.mocked(executeCctpTransfer).mockImplementation(async (a) => {
      a.onStep?.(state);
      a.onMerchantMint?.({ mintTxHash: hash, burnTxHash: hash, forward: { grossAtomic: '1020632', maxFeeAtomic: '20632', verifiedNetAtomic: '1000632', feeCollectedAtomic: '20000' } });
      return { path: 'cctp-v2', approveTxHash: hash, burnTxHash: hash, mintTxHash: hash, destChainId: 5042002 };
    });
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pendingRecovery?.state?.forward?.state).toBe('verified'));
    expect(fetchCctpBurnFees).not.toHaveBeenCalled();
    await act(async () => { await result.current.recheckForward(); });
    expect(logPaymentEvent).toHaveBeenCalledTimes(1); expect(loadResumeState(key)).toBeUndefined();
  });
  it('selected source client + accepted quote; atomic commit and actual cap accounting', async () => {
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
    const option = result.current.pathOptions[0];
    vi.mocked(executeCctpTransfer).mockImplementation(async (a) => {
      expect(a.sourcePublicClient).toBe(publicClientFor(option.sourceChainId));
      expect(a.destPublicClient).toBe(publicClientFor(args.targetChainId));
      expect(a.forward?.acceptedQuote).toBe(option.acceptedQuote);
      const state = saved(); state.forward!.acceptedQuote = a.forward!.acceptedQuote;
      a.commitBurnIntent(state.burnIntent!, 'merchant', { forward: { ...state.forward!, state: 'intent' } });
      expect(loadResumeState<CctpResumeState>(key)).toMatchObject({ burnIntent: state.burnIntent, forward: { acceptedQuote: option.acceptedQuote } });
      state.forward!.state = 'verified'; state.mintTxHash = hash; a.onStep?.(state);
      a.onMerchantMint?.({ mintTxHash: hash, burnTxHash: hash, forward: { grossAtomic: '1020632', maxFeeAtomic: '20632', verifiedNetAtomic: '1000632', feeCollectedAtomic: '20000' } });
      return { path: 'cctp-v2', approveTxHash: hash, burnTxHash: hash, mintTxHash: hash, destChainId: 5042002 };
    });
    await act(async () => { await result.current.executeOption(option); });
    expect(createPublicClient).toHaveBeenCalledWith(expect.objectContaining({ chain: expect.objectContaining({ id: 84532 }) }));
    expect(logPaymentEvent).toHaveBeenCalledWith(expect.objectContaining({ bridgeFeeMax: '20632', bridgedAmount: '1020632', merchantAmount: '1000632', saleAmount: '1000000' }));
    expect(loadResumeState(key)).toBeUndefined();
  });
  it('rejects competing execution synchronously without unlocking an in-flight attempt', async () => {
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
    const option = result.current.pathOptions[0]; let finish!: () => void;
    vi.mocked(executeCctpTransfer).mockImplementation(() => new Promise((_resolve, reject) => { finish = () => reject(new Error('pending')); }));
    let first!: Promise<unknown>;
    await act(async () => { first = result.current.executeOption(option).catch(() => {}); });
    await act(async () => { await expect(result.current.executeOption(option)).rejects.toThrow('already running'); });
    expect(result.current.isExecuting).toBe(true); expect(executeCctpTransfer).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); await first; });
  });
  it('post-confirmation recheck uses saved quote with no quote fetch when flag OFF', async () => {
    const state = saved(); saveResumeStateStrict(key, state);
    vi.spyOn(env, 'enableUsdcArcCrossChain', 'get').mockReturnValue(false);
    vi.mocked(executeCctpTransfer).mockImplementation(async (a) => {
      expect(a.sourcePublicClient).toBe(publicClientFor(key.sourceChainId));
      expect(a.forward).toEqual({ acceptedQuote: state.forward!.acceptedQuote, allowBurn: false });
      throw new Error('still pending');
    });
    const { result } = renderHook(() => useCrossChainPayment({ ...args, enabled: false }), { wrapper });
    await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
    await act(async () => { await result.current.recheckForward(); });
    expect(fetchCctpBurnFees).not.toHaveBeenCalled(); expect(loadResumeState(key)).toBeDefined();
  });
  it('expired quote is discarded and refreshed on the same route key', async () => {
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
    const old = result.current.pathOptions[0];
    vi.mocked(executeCctpTransfer).mockRejectedValue(new CrossChainQuoteExpiredError());
    await act(async () => { await expect(result.current.executeOption(old)).rejects.toThrow(); });
    await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
    expect(result.current.pathOptions[0].key).toBe(old.key);
    expect(result.current.pathOptions[0].acceptedQuote).not.toBe(old.acceptedQuote);
  });
  it('recovery panel precedes enabled/empty exits and propagates parent lock', async () => {
    saveResumeStateStrict(key, saved());
    vi.spyOn(env, 'enableUsdcArcCrossChain', 'get').mockReturnValue(false);
    const onExecutingChange = vi.fn();
    renderWithIntl(<QueryClientProvider client={qc}><CrossChainHint {...args} token="usdc" enabled={false}
      displayDecimals={6} tokenAddress={account} directIsGasless={false} onExecutingChange={onExecutingChange} /></QueryClientProvider>);
    await screen.findByText('前回の Arc 支払いを確認');
    expect(onExecutingChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByText('Circle の応答待ちです。nonce 未取得のため宛先探索はまだできません。')).toBeInTheDocument();
  });
});

describe('X12 Gateway reload and parent lock', () => {
  const legacyArgs = { ...args, targetChainId: 80002 };
  const gatewayKey: ResumeSessionKey = { ...key, kind: 'gateway', destChainId: 80002 };
  const att = gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) });
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
    vi.mocked(executeGatewayTransfer).mockImplementation(actual.executeGatewayTransfer);
    vi.mocked(readAllCrossChainBalances).mockRejectedValue(new Error('discovery offline'));
    saveResumeStateStrict(gatewayKey, { merchantAttestation: att });
  });
  it.each(['expired-funded', 'rpc-failed', 'balance-failed'])('rechecks %s without signing; reload never trusts old replacement eligibility', async (scenario) => {
    const dest = publicClientFor(80002);
    dest.request.mockImplementation(async (a) => a.method === 'eth_call' ? pad('0x00') : { hash, number: '0x65', l1BlockNumber: '0x65' });
    if (scenario === 'rpc-failed') dest.request.mockRejectedValue(new Error('RPC down'));
    vi.stubGlobal('fetch', vi.fn(async () => scenario === 'balance-failed' ? new Response('offline', { status: 503 }) :
      new Response(JSON.stringify({ balances: [{ domain: 6, balance: '2' }] }))));
    const h = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(h.result.current.isCommitted).toBe(true));
    await act(async () => { await h.result.current.recheckGateway(); });
    expect(h.result.current.isCommitted).toBe(scenario !== 'expired-funded');
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    h.unmount();
    const reloaded = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(reloaded.result.current.isCommitted).toBe(true));
    expect(reloaded.result.current.gatewayRecovery?.kind).toBe('pending');
  });
  it('S-A: interrupted paid without completion stays locked, shows paid, and completes on recheck', async () => {
    const { decodeGatewayAttestation } = await import('@/lib/crossChain/gatewayAttestation');
    const d = decodeGatewayAttestation(att.attestation);
    saveResumeStateStrict(gatewayKey, { merchantAttestation: att, merchant: { attempts: [{
      transferSpecHash: d.transferSpecHash, spec: { ...d.spec, value: String(d.spec.value) }, attestation: att,
      maxBlockHeight: String(d.maxBlockHeight), status: 'paid', txHashes: [],
      observations: [{ status: 'paid', used: true, blockHash: hash, blockNumber: '101', height: '101' }],
    }] } });
    gatewayMint.hash = hash;
    const onSuccess = vi.fn(); const onExecutingChange = vi.fn();
    renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} enabled={false} token="usdc" tokenAddress={account}
      displayDecimals={6} directIsGasless={false} onSuccess={onSuccess} onExecutingChange={onExecutingChange} /> }));
    expect(await screen.findByText('送金は確定しています。取引の詳細を再取得できます。追加の支払いは不要です。')).toBeInTheDocument();
    expect(onExecutingChange).toHaveBeenLastCalledWith(true);
    expect(onSuccess).not.toHaveBeenCalled();
    const user = (await import('@testing-library/user-event')).default.setup();
    await user.click(screen.getByRole('button', { name: '送金状態を再確認' }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(loadResumeState(gatewayKey)).toBeUndefined();
    expect(wallet.signTypedData).not.toHaveBeenCalled(); expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });
  it.each(['expired', 'crossChain=false'])('S-B: refuses a new authorization for %s but allows existing recovery', async () => {
    vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
    const h = renderHook(() => useCrossChainPayment({ ...legacyArgs, enabled: false }), { wrapper });
    await waitFor(() => expect(h.result.current.isCommitted).toBe(true));
    const { decodeGatewayAttestation } = await import('@/lib/crossChain/gatewayAttestation');
    await act(async () => { await h.result.current.recheckGateway({ merchant: decodeGatewayAttestation(att.attestation).transferSpecHash }, 84532, false); });
    expect(executeGatewayTransfer).not.toHaveBeenCalled();
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    gatewayMint.hash = hash;
    await act(async () => { await h.result.current.recheckGateway(undefined, 84532, false); });
    expect(h.result.current.result?.path).toBe('gateway');
    expect(wallet.signTypedData).not.toHaveBeenCalled(); expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });
  it.each(['malformed', 'read-error', 'scan-error'])('holds the lock and shows recovery for %s storage', async (scenario) => {
    if (scenario === 'malformed') localStorage.setItem(localStorage.key(0)!, '{broken');
    if (scenario === 'read-error') vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    if (scenario === 'scan-error') vi.spyOn(Storage.prototype, 'key').mockImplementation(() => { throw new Error('denied'); });
    const h = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(h.result.current.gatewayRecovery?.kind).toBe('unreadable'));
    expect(h.result.current.isCommitted).toBe(true);
    await act(async () => { await h.result.current.recheckGateway(); });
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });
  it('shows hashless success with flags disabled and no explorer transaction link', async () => {
    const dest = publicClientFor(80002);
    dest.request.mockImplementation(async (a) => a.method === 'eth_call' ? pad('0x01') : { hash, number: '0x65', l1BlockNumber: '0x65' });
    dest.getLogs.mockRejectedValue(new Error('archive unavailable'));
    const onSuccess = vi.fn();
    renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled={false}
      tokenAddress={account} displayDecimals={6} directIsGasless={false} onSuccess={onSuccess} /> }));
    const user = (await import('@testing-library/user-event')).default.setup();
    await user.click(await screen.findByRole('button', { name: '送金状態を再確認' }));
    expect(await screen.findByText(/Circle Gateway 経由で着金しました/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Explorer/ })).not.toBeInTheDocument();
    expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ settlement: 'hashless', transferSpecHash: expect.any(String) }));
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  });
});

it('X12 does not unlock or replace one source while another persisted source remains unresolved', async () => {
  const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
  vi.mocked(executeGatewayTransfer).mockImplementation(actual.executeGatewayTransfer);
  const { resolveDeployment } = await import('@/lib/tokens');
  const att = gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) });
  const firstKey: ResumeSessionKey = { ...key, kind: 'gateway', destChainId: 80002 };
  saveResumeStateStrict(firstKey, { merchantAttestation: att });
  saveResumeStateStrict({ ...firstKey, sourceChainId: 11155420 }, { merchantAttestation: gatewayAttestation({ ...gatewaySpec,
    sourceDomain: 2, sourceToken: pad(resolveDeployment('usdc', 11155420)!.address),
    sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) }) });
  const dest = publicClientFor(80002);
  dest.request.mockImplementation(async (a) => a.method === 'eth_call' ? pad('0x00') : { hash, number: '0x65', l1BlockNumber: '0x65' });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ balances: [{ domain: 6, balance: '2' }] }))));
  const h = renderHook(() => useCrossChainPayment({ ...args, targetChainId: 80002 }), { wrapper });
  await waitFor(() => expect(h.result.current.gatewayRecovery?.entries).toHaveLength(2));
  await act(async () => { await h.result.current.recheckGateway(undefined, 84532); });
  expect(h.result.current.isCommitted).toBe(true);
  const current = h.result.current.gatewayRecovery!;
  expect(current.replacementAllowed).toBe(false);
  await act(async () => {
    await expect(h.result.current.executeOption({ kind: 'direct', key: 'direct' } as never)).rejects.toThrow('Gateway recovery pending');
    await expect(h.result.current.executeOption({ kind: 'gateway', key: 'gateway-0', sourceChainId: 11155111, sourceDomain: 0 } as never)).rejects.toThrow('Gateway recovery pending');
  });
  const specHash = current.state!.merchant!.attempts[0].transferSpecHash;
  await act(async () => { await h.result.current.recheckGateway({ merchant: specHash }, 84532, true); });
  expect(wallet.signTypedData).not.toHaveBeenCalled();
  expect(wallet.sendTransaction).not.toHaveBeenCalled();
  // After independently rechecking the second source with its own domain balance, both can release.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ balances: [{ domain: 2, balance: '2' }] }))));
  await act(async () => { await h.result.current.recheckGateway(undefined, 11155420); });
  expect(h.result.current.isCommitted).toBe(false);
  expect(h.result.current.gatewayRecovery?.replacementAllowed).toBe(true);
  expect(wallet.signTypedData).not.toHaveBeenCalled();
});


describe('review B1/S1: completed receipts are independent of the next invoice', () => {
  const gatewayArgs = { ...args, targetChainId: 80002, enabled: false };
  const gatewayKey: ResumeSessionKey = { ...key, kind: 'gateway', destChainId: 80002 };
  const option = { key: 'gateway-6', kind: 'gateway' as const, sourceChainId: 84532, sourceDomain: 6 as const,
    sourceBalanceAtomic: 3_000_000n, serviceFeeAtomic: 1000n, estimatedGasUnits: 150000n, gasOnChainId: 80002, etaSeconds: 5 };
  beforeEach(async () => {
    vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
    const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
    vi.mocked(executeGatewayTransfer).mockImplementation(actual.executeGatewayTransfer);
    wallet.signTypedData.mockResolvedValue(hash); wallet.sendTransaction.mockResolvedValue(hash);
    vi.mocked(requestAttestation).mockImplementation(async ({ burnIntent }) => gatewayAttestation(burnIntent.spec, 1000n));
  });
  it('B1: success -> remount has no lock/panel/replayed success and allows a second same-amount payment', async () => {
    const first = renderHook(() => useCrossChainPayment(gatewayArgs), { wrapper });
    await act(async () => { await first.result.current.executeOption(option); });
    const firstIdentity = first.result.current.result;
    expect(firstIdentity?.path).toBe('gateway');
    expect(loadResumeState(gatewayKey)).toBeUndefined();
    expect(loadGatewayReceipts(account, 80002)).toHaveLength(1);
    first.unmount();
    const second = renderHook(() => useCrossChainPayment(gatewayArgs), { wrapper });
    expect(second.result.current.isCommitted).toBe(false);
    expect(second.result.current.gatewayRecovery).toBeUndefined();
    const onSuccess = vi.fn();
    const panel = renderWithIntl(wrapper({ children: <CrossChainHint {...gatewayArgs} token="usdc" tokenAddress={account}
      displayDecimals={6} directIsGasless={false} onSuccess={onSuccess} /> }));
    expect(screen.queryByRole('button', { name: '送金状態を再確認' })).not.toBeInTheDocument();
    wallet.signTypedData.mockClear();
    await act(async () => { await second.result.current.recheckGateway(); });
    expect(second.result.current.result).toBeUndefined();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    panel.unmount(); gatewayMint.hash = undefined;
    await act(async () => { await second.result.current.executeOption(option); });
    expect(wallet.signTypedData).toHaveBeenCalledOnce();
    expect(second.result.current.result).not.toEqual(firstIdentity);
    expect(loadGatewayReceipts(account, 80002)).toHaveLength(2);
  });
  it('S1: immediate success/accounting, automatic finalized settlement, and no lock on another amount', async () => {
    vi.useFakeTimers();
    try {
      let finalized = false; const latest = pad('0x02'); const old = pad('0x01');
      const dest = publicClientFor(80002);
      dest.request.mockImplementation(async (a) => {
        if (a.method === 'eth_call') return pad(gatewayMint.hash && (finalized || (a.params?.[1] as { blockHash: Hex }).blockHash === latest) ? '0x01' : '0x00');
        return a.params?.[0] === 'latest' || a.params?.[0] === '0x2' || finalized
          ? { number: '0x02', hash: latest, l1BlockNumber: '0x02' } : { number: '0x01', hash: old, l1BlockNumber: '0x01' };
      });
      const h = renderHook((props) => useCrossChainPayment(props), { wrapper, initialProps: gatewayArgs });
      await act(async () => { await h.result.current.executeOption(option); });
      expect(h.result.current.result).toMatchObject({ settlement: 'transaction', mintTxHash: hash });
      expect(logPaymentEvent).toHaveBeenCalledOnce();
      expect(loadGatewayReceipts(account, 80002)).toHaveLength(0);
      expect(loadResumeState(gatewayKey)).toMatchObject({ completion: 'confirming' });
      const sameInvoice = renderHook(() => useCrossChainPayment(gatewayArgs), { wrapper });
      expect(sameInvoice.result.current.isCommitted).toBe(true);
      wallet.signTypedData.mockClear(); wallet.sendTransaction.mockClear();
      await act(async () => { await sameInvoice.result.current.recheckGateway(); });
      expect(sameInvoice.result.current.result).toBeUndefined();
      expect(wallet.signTypedData).not.toHaveBeenCalled();
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
      sameInvoice.unmount();
      h.rerender({ ...gatewayArgs, requiredAtomic: 2_000_000n });
      expect(h.result.current.isCommitted).toBe(false);
      expect(h.result.current.gatewayRecovery).toBeUndefined();
      expect(h.result.current.result).toBeUndefined();
      wallet.signTypedData.mockClear(); wallet.sendTransaction.mockClear();
      // Let the in-flight old snapshot finish before advancing the fixture's finalized head.
      await act(async () => {});
      finalized = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(loadGatewayReceipts(account, 80002)[0].state.completion).toBe('settled');
      expect(h.result.current.result).toBeUndefined();
      expect(logPaymentEvent).toHaveBeenCalledOnce();
      expect(wallet.signTypedData).not.toHaveBeenCalled();
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
      h.unmount();
    } finally { vi.useRealTimers(); }
  });
  it('B2: rejecting a fresh signature releases the parent lock and permits Pay again', async () => {
    wallet.signTypedData.mockRejectedValueOnce(new Error('User rejected'));
    const h = renderHook(() => useCrossChainPayment(gatewayArgs), { wrapper });
    await act(async () => { await expect(h.result.current.executeOption(option)).rejects.toThrow('User rejected'); });
    expect(h.result.current.isCommitted).toBe(false);
    expect(h.result.current.gatewayRecovery).toBeUndefined();
    wallet.signTypedData.mockClear();
    await act(async () => { await h.result.current.recheckGateway(); });
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    await act(async () => { await h.result.current.executeOption(option); });
    expect(wallet.signTypedData).toHaveBeenCalledOnce();
    expect(h.result.current.result?.path).toBe('gateway');
  });
});


it('backfills a settled hashless payer receipt on remount without a panel, lock, signing, or onSuccess', async () => {
  const { appendPayerReceipt, buildPayerReceipt, loadPayerReceipts } = await import('@/lib/payerReceipt');
  const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
  vi.mocked(executeGatewayTransfer).mockImplementation(actual.executeGatewayTransfer);
  const legacyArgs = { ...args, targetChainId: 80002, enabled: false };
  const { decodeGatewayAttestation } = await import('@/lib/crossChain/gatewayAttestation');
  const attestation = gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) });
  const d = decodeGatewayAttestation(attestation.attestation);
  saveResumeStateStrict({ ...key, kind: 'gateway', destChainId: 80002 }, { merchant: { attempts: [{
    transferSpecHash: d.transferSpecHash, spec: { ...d.spec, value: String(d.spec.value) }, attestation,
    receiptScanFrom: '0', maxBlockHeight: String(d.maxBlockHeight), status: 'unknown', txHashes: [], observations: [],
  }] } });
  const dest = publicClientFor(80002);
  gatewayMint.hash = hash;
  dest.getLogs.mockRejectedValue(new Error('archive unavailable'));
  const h = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
  await act(async () => { await h.result.current.recheckGateway(); });
  const completed = h.result.current.result;
  expect(completed).toMatchObject({ settlement: 'hashless' });
  if (completed?.path !== 'gateway') throw new Error('Expected Gateway completion');
  appendPayerReceipt(buildPayerReceipt({ chainId: 80002, asset: 'usdc', amount: '1', merchantAddress: recipient,
    gatewayTransferSpecHash: completed.transferSpecHash }));
  h.unmount();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25000);
  dest.getLogs.mockResolvedValue([{ transactionHash: hash, blockHash: `0x${'01'.repeat(32)}`, blockNumber: 1n, removed: false }]);
  const onSuccess = vi.fn();
  renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" tokenAddress={account}
    displayDecimals={6} directIsGasless={false} onSuccess={onSuccess} /> }));
  await waitFor(() => expect(loadPayerReceipts()[0].txHash).toBe(hash));
  expect(loadPayerReceipts()).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '送金状態を再確認' })).not.toBeInTheDocument();
  expect(onSuccess).not.toHaveBeenCalled();
  expect(logPaymentEvent).toHaveBeenCalledOnce();
  expect(wallet.signTypedData).not.toHaveBeenCalled();
  expect(wallet.sendTransaction).not.toHaveBeenCalled();
});


it('Gateway scope changes preserve the existing CCTP completion and commitment', async () => {
  const completed = { path: 'cctp-v2' as const, mintTxHash: hash, burnTxHash: hash, destChainId: 80002 };
  vi.mocked(executeCctpTransfer).mockImplementation(async (input) => {
    input.onStep?.({ burnTxHash: hash });
    return completed as never;
  });
  const legacyArgs = { ...args, targetChainId: 80002, enabled: false };
  const h = renderHook((props) => useCrossChainPayment(props), { wrapper, initialProps: legacyArgs });
  await act(async () => { await h.result.current.executeOption({ kind: 'cctp-v2', key: 'cctp-v2-6', sourceChainId: 84532, sourceDomain: 6 } as never); });
  expect(h.result.current.isCommitted).toBe(true);
  h.rerender({ ...legacyArgs, requiredAtomic: 2_000_000n });
  expect(h.result.current.result).toEqual(completed);
  expect(h.result.current.isCommitted).toBe(true);
});

describe('A-1: CCTP recovery survives a source balance below the invoice', () => {
  // 請求額の 1.5 倍を Base に持つ買い手が Arc 以外へ払い、burn 後に mint が終わらないまま
  // 再読込した状態。Base の残高は 0.5 倍になり、enumerator は選択肢を落とす。
  const legacyArgs = { ...args, targetChainId: 80002 };
  const legacyKey: ResumeSessionKey = { ...key, destChainId: 80002 };
  const burnHash = `0x${'bc'.repeat(32)}` as Hex;
  const mintHash = `0x${'cd'.repeat(32)}` as Hex;
  const balancesOf = (balance: bigint) => vi.mocked(readAllCrossChainBalances).mockResolvedValue({
    wallet: [{ target: { chainId: 84532, domain: 6, isTestnet: true, role: 'merchant-and-buyer' }, balance, status: 'ok' }],
    gateway: { status: 'ok', perDomain: new Map(), total: 0n }, gatewayReadyDomains: new Set(),
  } as never);
  const cctpOptions = <T extends { kind: string }>(options: T[]) => options.filter((o) => o.kind === 'cctp-v2');

  beforeEach(async () => {
    connection.chainId = 80002;
    const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
    vi.mocked(executeCctpTransfer).mockImplementation(actual.executeCctpTransfer);
    vi.mocked(pollIrisAttestation).mockResolvedValue({ status: 'complete', message: '0x1234', attestation: '0x5678' });
    saveResumeStateStrict(legacyKey, { approveTxHash: hash, burnTxHash: burnHash });
  });

  it.each(['insufficient', 'failed', 'loading'])('restores the lock and a recovery-only option when balances are %s', async (status) => {
    if (status === 'loading') vi.mocked(readAllCrossChainBalances).mockImplementation(() => new Promise(() => {}));
    else if (status === 'failed') vi.mocked(readAllCrossChainBalances).mockRejectedValue(new Error('offline'));
    else balancesOf(500_000n);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    if (status === 'insufficient') {
      await waitFor(() => expect(result.current.decision?.path).toBe('onramp'));
    }

    await waitFor(() => expect(result.current.isCommitted).toBe(true));
    expect(cctpOptions(result.current.pathOptions)).toEqual([expect.objectContaining({
      key: 'cctp-v2-84532', kind: 'cctp-v2', sourceChainId: 84532, sourceDomain: 6, recoveryOnly: true,
    })]);
    expect(result.current.isOptionResumable(result.current.pathOptions[0])).toBe(true);
    expect(executeCctpTransfer).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it('keeps the existing option untouched while the balance still covers the invoice', async () => {
    balancesOf(3_000_000n);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.isFetchingBalances).toBe(false));
    await waitFor(() => expect(result.current.isCommitted).toBe(true));
    const options = cctpOptions(result.current.pathOptions);
    expect(options).toHaveLength(1);
    expect(options[0].recoveryOnly).toBeUndefined();
    expect(options[0].sourceBalanceAtomic).toBe(3_000_000n);
  });

  it('resumes the saved burn from the recovery-only option without approving or burning again', async () => {
    balancesOf(500_000n);
    wallet.sendTransaction.mockResolvedValue(mintHash);
    const source = publicClientFor(84532);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2' && o.recoveryOnly)).toBe(true));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;

    await act(async () => { await result.current.executeOption(option); });

    expect(source.getTransactionReceipt).toHaveBeenCalledWith({ hash: burnHash });
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction.mock.calls).toEqual([[expect.objectContaining({ chain: expect.objectContaining({ id: 80002 }) })]]);
    expect(result.current.result).toMatchObject({ path: 'cctp-v2', burnTxHash: burnHash, mintTxHash: mintHash });
    expect(loadResumeState(legacyKey)).toBeUndefined();
  });

  it('refuses to start a new burn from a recovery-only option whose saved burn disappeared', async () => {
    balancesOf(500_000n);
    wallet.writeContract.mockResolvedValue(hash);
    wallet.sendTransaction.mockResolvedValue(burnHash);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.isCommitted).toBe(true));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2' && o.recoveryOnly)!;
    localStorage.clear();

    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toMatchObject({ name: 'CrossChainRecoveryBurnBlockedError', reason: 'record-missing' });
    });

    expect(executeCctpTransfer).not.toHaveBeenCalled();
    expect(switchChainAsync).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    // 拒否したクリックは親のロックを外さない。保存が無いので選択肢は読み直しで消える。
    expect(result.current.isCommitted).toBe(true);
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toEqual([]));
  });

  it('keeps the resume reachable in the same mount when a failed mint is followed by a lower balance', async () => {
    localStorage.clear();
    balancesOf(3_000_000n);
    wallet.writeContract.mockResolvedValue(hash);
    wallet.sendTransaction.mockResolvedValue(burnHash);
    vi.mocked(pollIrisAttestation).mockRejectedValue(new Error('Iris timeout'));
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toHaveLength(1));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;
    expect(option.recoveryOnly).toBeUndefined();

    await act(async () => { await expect(result.current.executeOption(option)).rejects.toThrow('Iris timeout'); });
    expect(loadResumeState(legacyKey)).toMatchObject({ burnTxHash: burnHash });
    expect(result.current.isCommitted).toBe(true);

    balancesOf(500_000n);
    await act(async () => { await result.current.refetchBalances(); });

    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toEqual([expect.objectContaining({
      key: 'cctp-v2-84532', sourceChainId: 84532, recoveryOnly: true,
    })]));
    expect(result.current.isCommitted).toBe(true);
  });

  it.each(['insufficient', 'failed', 'loading'])('shows a usable resume button and never releases the parent lock while balances are %s', async (status) => {
    if (status === 'loading') vi.mocked(readAllCrossChainBalances).mockImplementation(() => new Promise(() => {}));
    else if (status === 'failed') vi.mocked(readAllCrossChainBalances).mockRejectedValue(new Error('offline'));
    else balancesOf(500_000n);
    const onExecutingChange = vi.fn();
    renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled tokenAddress={account}
      displayDecimals={6} directIsGasless={false} onExecutingChange={onExecutingChange} /> }));

    const button = await screen.findByRole('button', { name: '続きから支払う' });
    await waitFor(() => expect(button).toBeEnabled());
    await act(async () => {});
    expect(onExecutingChange).toHaveBeenCalled();
    // 初回の通知から最後まで、一度も false (= 親の直接払いの解錠) を挟まない。
    expect(onExecutingChange.mock.calls.map(([locked]) => locked)).not.toContain(false);
  });

  // 鍵の列挙はできて値の読取だけが失敗する (getItem の例外・JSON の破損)。既存の loadResumeState は
  // それを「なし」にするが、送金済みかを判定できないので、親のロックは一度も外さずに理由を出す。
  const breakSavedRecord = (mode: string) => {
    if (mode === 'corrupt JSON') {
      const name = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
        .find((k) => k.startsWith('openpay.xchain.resume.cctp-v2:'))!;
      localStorage.setItem(name, '{broken');
    } else {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    }
  };

  it.each(['getItem throws', 'corrupt JSON'])('keeps the parent lock and explains why when the saved record is unreadable (%s)', async (mode) => {
    balancesOf(500_000n);
    breakSavedRecord(mode);
    const onExecutingChange = vi.fn();
    renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled tokenAddress={account}
      displayDecimals={6} directIsGasless={false} onExecutingChange={onExecutingChange} /> }));

    expect(await screen.findByText(/前回の支払いの記録を確かめられないため/)).toBeInTheDocument();
    await act(async () => {});
    expect(onExecutingChange).toHaveBeenCalled();
    expect(onExecutingChange.mock.calls.map(([locked]) => locked)).not.toContain(false);
    expect(executeCctpTransfer).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it.each(['getItem throws', 'corrupt JSON'])('refuses a new burn from the normal option while its saved record is unreadable (%s)', async (mode) => {
    balancesOf(3_000_000n);
    wallet.writeContract.mockResolvedValue(hash);
    wallet.sendTransaction.mockResolvedValue(burnHash);
    breakSavedRecord(mode);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.cctpRecoveryUnreadable).toBe(true));
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toHaveLength(1));
    expect(result.current.isCommitted).toBe(true);
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;
    expect(option.recoveryOnly).toBeUndefined();

    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toBeInstanceOf(ResumeStoreReadError);
    });

    expect(executeCctpTransfer).not.toHaveBeenCalled();
    expect(switchChainAsync).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(result.current.isCommitted).toBe(true);
  });

  it('shows the resume control next to the unreadable notice when only another source’s record is broken', async () => {
    // 送金元 A (Arbitrum Sepolia) の記録は壊れ、B (Base Sepolia) には正常な burn の記録がある。どちらも残高は
    // 請求額以上なので、B は recoveryOnly ではなく通常の選択肢になる。
    vi.mocked(readAllCrossChainBalances).mockResolvedValue({
      wallet: [
        { target: { chainId: 84532, domain: 6, isTestnet: true, role: 'merchant-and-buyer' }, balance: 3_000_000n, status: 'ok' },
        { target: { chainId: 421614, domain: 3, isTestnet: true, role: 'merchant-and-buyer' }, balance: 5_000_000n, status: 'ok' },
      ],
      gateway: { status: 'ok', perDomain: new Map(), total: 0n }, gatewayReadyDomains: new Set(),
    } as never);
    wallet.sendTransaction.mockResolvedValue(mintHash);
    saveResumeStateStrict({ ...legacyKey, sourceChainId: 421614 }, { burnTxHash: hash });
    const brokenName = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
      .find((k) => k.includes('cctp-v2:421614:80002:'))!;
    localStorage.setItem(brokenName, '{broken');
    const onExecutingChange = vi.fn();
    const user = (await import('@testing-library/user-event')).default.setup();
    renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled tokenAddress={account}
      displayDecimals={6} directIsGasless={false} onExecutingChange={onExecutingChange} /> }));

    expect(await screen.findByText(/前回の支払いの記録を確かめられないため/)).toBeInTheDocument();
    // 残高が読めて両方とも通常の選択肢になった後も、chooser と B の再開が出る。
    const optionA = await screen.findByRole('button', { name: /Arbitrum/ });
    const optionB = screen.getByRole('button', { name: /Base/ });
    // 壊れた記録の A を選んでも「続きから」にはならず、押せない。
    await user.click(optionA);
    expect(screen.queryByRole('button', { name: '続きから支払う' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '選択したチェーンで支払う' })).toBeDisabled();
    await user.click(optionB);
    const resume = screen.getByRole('button', { name: '続きから支払う' });
    expect(resume).toBeEnabled();
    expect(onExecutingChange.mock.calls.map(([locked]) => locked)).not.toContain(false);

    await user.click(resume);
    expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction.mock.calls).toEqual([[expect.objectContaining({ chain: expect.objectContaining({ id: 80002 }) })]]);
  });

  it.each([true, false])('a re-burn on B passes the shared checkpoint only when no other source is unresolved (A broken=%s)', async (aBroken) => {
    // B (Base Sepolia) の記録は revert 済みの burn (決定表 row 3・二段確認で再 burn)。残高は足りるので通常の選択肢。
    balancesOf(3_000_000n);
    publicClientFor(84532).getTransactionReceipt.mockResolvedValue({ status: 'reverted', logs: [] });
    wallet.writeContract.mockResolvedValue(hash);
    wallet.sendTransaction.mockResolvedValue(burnHash);
    if (aBroken) {
      saveResumeStateStrict({ ...legacyKey, sourceChainId: 421614 }, { burnTxHash: hash });
      const name = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
        .find((k) => k.includes('cctp-v2:421614:80002:'))!;
      localStorage.setItem(name, '{broken');
    }
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toHaveLength(1));
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;
    expect(option.recoveryOnly).toBeUndefined();
    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toBeInstanceOf(CrossChainBurnUnresolvedError);
    });
    act(() => result.current.armManualReburn());

    if (aBroken) {
      // B の未送金の確認では、読めない A から送っていないことは証明できない → 関所で止める。
      await act(async () => {
        await expect(result.current.executeOption(option)).rejects.toMatchObject({ name: 'CrossChainRecoveryBurnBlockedError', reason: 'cctp-unreadable' });
      });
      expect(switchChainAsync).not.toHaveBeenCalled();
      expect(wallet.writeContract).not.toHaveBeenCalled();
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
    } else {
      // 別の未解決の記録が無ければ、B 自身の再 burn は既存の決定表どおり進む (関所の対照)。
      await act(async () => { await result.current.executeOption(option).catch(() => {}); });
      expect(wallet.writeContract).toHaveBeenCalledOnce();
    }
  });

  it('同じ請求の同一チェーンの支払いが未確定の間は、自分の記録の再 burn も新しい送金として止める (押した後に分かった場合も)', async () => {
    balancesOf(3_000_000n);
    publicClientFor(84532).getTransactionReceipt.mockResolvedValue({ status: 'reverted', logs: [] });
    const { result, rerender } = renderHook((props) => useCrossChainPayment(props), { wrapper, initialProps: { ...legacyArgs, newTransferBlocked: false } });
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toHaveLength(1));
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;
    const execute = result.current.executeOption;
    await act(async () => {
      await expect(execute(option)).rejects.toBeInstanceOf(CrossChainBurnUnresolvedError);
    });
    act(() => result.current.armManualReburn());
    const armed = result.current.executeOption;
    rerender({ ...legacyArgs, newTransferBlocked: true });
    await act(async () => {
      await expect(armed(option)).rejects.toMatchObject({ name: 'CrossChainRecoveryBurnBlockedError', reason: 'same-chain-unsettled' });
    });
    expect(switchChainAsync).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it('実行の途中で別の口座につなぎ直しても、その口座の未確定の支払いを理由に、前の口座の実行を止めない', async () => {
    balancesOf(3_000_000n);
    publicClientFor(84532).getTransactionReceipt.mockResolvedValue({ status: 'reverted', logs: [] });
    const { result, rerender } = renderHook((props) => useCrossChainPayment(props), { wrapper, initialProps: { ...legacyArgs, newTransferBlocked: false, suspended: false } });
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toHaveLength(1));
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;
    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toBeInstanceOf(CrossChainBurnUnresolvedError);
    });
    act(() => result.current.armManualReburn());
    // 前の送金を確かめている (送る前の) 途中で、別の口座につなぎ直す。
    let answer!: () => void;
    const receipt = publicClientFor(84532).getTransactionReceipt.mockReset().mockReturnValue(new Promise((resolve) => { answer = () => resolve({ status: 'reverted', logs: [] }); }));
    let running!: Promise<unknown>;
    act(() => { running = result.current.executeOption(option).catch(() => undefined); });
    await waitFor(() => expect(receipt).toHaveBeenCalled());
    rerender({ ...legacyArgs, newTransferBlocked: true, suspended: true });
    expect(wallet.writeContract).not.toHaveBeenCalled();
    await act(async () => { answer(); await running; });
    expect(wallet.writeContract).toHaveBeenCalledOnce();
  });

  it('この画面の支払いが済んだ後は、二段確認をしても本送金の burn をやり直さない', async () => {
    balancesOf(3_000_000n);
    publicClientFor(84532).getTransactionReceipt.mockResolvedValue({ status: 'reverted', logs: [] });
    const { result, rerender } = renderHook((props) => useCrossChainPayment(props), { wrapper, initialProps: { ...legacyArgs, paymentCompleted: false } });
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toHaveLength(1));
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;
    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toBeInstanceOf(CrossChainBurnUnresolvedError);
    });
    act(() => result.current.armManualReburn());
    rerender({ ...legacyArgs, paymentCompleted: true });
    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toMatchObject({ name: 'CrossChainRecoveryBurnBlockedError', reason: 'payment-completed' });
    });
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it('この画面の支払いが済んだ後でも、送り終えた burn の続き (mint) は通す', async () => {
    balancesOf(3_000_000n);
    wallet.sendTransaction.mockResolvedValue(mintHash);
    const { result } = renderHook(() => useCrossChainPayment({ ...legacyArgs, paymentCompleted: true }), { wrapper });
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toHaveLength(1));
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    await act(async () => { await result.current.executeOption(cctpOptions(result.current.pathOptions)[0]); });
    expect(result.current.result).toMatchObject({ mintTxHash: mintHash });
    expect(wallet.writeContract).not.toHaveBeenCalled();
  });

  it('同一チェーンの支払いが未確定でも、送り終えた burn の続き (mint) は通す', async () => {
    balancesOf(3_000_000n);
    wallet.sendTransaction.mockResolvedValue(mintHash);
    const { result } = renderHook(() => useCrossChainPayment({ ...legacyArgs, newTransferBlocked: true }), { wrapper });
    await waitFor(() => expect(cctpOptions(result.current.pathOptions)).toHaveLength(1));
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    await act(async () => { await result.current.executeOption(cctpOptions(result.current.pathOptions)[0]); });
    expect(result.current.result).toMatchObject({ mintTxHash: mintHash });
    expect(wallet.writeContract).not.toHaveBeenCalled();
  });

  it('finds the readable record again after browser storage denial recovers and resumes it', async () => {
    balancesOf(500_000n);
    wallet.sendTransaction.mockResolvedValue(mintHash);
    const onExecutingChange = vi.fn();
    const user = (await import('@testing-library/user-event')).default.setup();
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new Error('SecurityError'); } });
    try {
      renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled tokenAddress={account}
        displayDecimals={6} directIsGasless={false} onExecutingChange={onExecutingChange} /> }));
      // 取得拒否の間は Gateway も CCTP も読めないのでロックし、Gateway の回復パネルが先に出る。
      await screen.findByRole('button', { name: '送金状態を再確認' });
    } finally {
      if (original) Object.defineProperty(window, 'localStorage', original);
    }
    // storage が戻った。Gateway の再確認で Gateway の理由が外れても、CCTP の理由で閉じたまま理由が出る。
    await user.click(screen.getByRole('button', { name: '送金状態を再確認' }));
    await user.click(await screen.findByRole('button', { name: '記録をもう一度確かめる' }));
    // 読み直すと正常な burn の記録が見つかり、残高が足りなくても再開できる。
    const resume = await screen.findByRole('button', { name: '続きから支払う' });
    await waitFor(() => expect(resume).toBeEnabled());
    expect(screen.queryByText(/前回の支払いの記録を確かめられないため/)).not.toBeInTheDocument();
    await user.click(resume);
    expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    // 解錠は成功の後だけ (それまでの通知に false は無い)。
    const locks = onExecutingChange.mock.calls.map(([locked]) => locked);
    expect(locks.slice(0, locks.lastIndexOf(true) + 1)).not.toContain(false);
  });

  it('does not offer the destination chain itself as a CCTP recovery source', async () => {
    expect(BUYER_SOURCE_TARGETS.some((t) => t.chainId === 80002)).toBe(true);
    localStorage.clear();
    saveResumeStateStrict({ ...legacyKey, sourceChainId: 80002 }, { approveTxHash: hash, burnTxHash: burnHash });
    balancesOf(500_000n);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    await waitFor(() => expect(result.current.isFetchingBalances).toBe(false));
    expect(cctpOptions(result.current.pathOptions)).toEqual([]);
    expect(result.current.isCommitted).toBe(false);
  });

  it('stops a manually confirmed re-burn on a recovery-only option before switching chains or approving', async () => {
    balancesOf(500_000n);
    // 旧 state (marker なし) の burn が revert・mempool 空 → 決定表 row 3 (manual・二段確認で再 burn 可)。
    publicClientFor(84532).getTransactionReceipt.mockResolvedValue({ status: 'reverted', logs: [] });
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.isCommitted).toBe(true));
    const option = result.current.pathOptions.find((o) => o.kind === 'cctp-v2' && o.recoveryOnly)!;
    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toBeInstanceOf(CrossChainBurnUnresolvedError);
    });
    expect(result.current.burnUnresolved).toMatchObject({ kind: 'manual', row: 3, reburnable: true });

    act(() => result.current.armManualReburn());
    await act(async () => {
      await expect(result.current.executeOption(option)).rejects.toBeInstanceOf(CrossChainRecoveryBurnBlockedError);
    });

    expect(switchChainAsync).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(result.current.error).toBeInstanceOf(CrossChainRecoveryBurnBlockedError);
    expect(result.current.isCommitted).toBe(true);
    expect(loadResumeState(legacyKey)).toEqual({ approveTxHash: hash, burnTxHash: burnHash });
  });

  it('explains the blocked re-burn in the panel instead of sending', async () => {
    balancesOf(500_000n);
    publicClientFor(84532).getTransactionReceipt.mockResolvedValue({ status: 'reverted', logs: [] });
    const user = (await import('@testing-library/user-event')).default.setup();
    const onExecutingChange = vi.fn();
    renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled tokenAddress={account}
      displayDecimals={6} directIsGasless={false} onExecutingChange={onExecutingChange} /> }));

    await user.click(await screen.findByRole('button', { name: '続きから支払う' }));
    await user.click(await screen.findByRole('checkbox', { name: /USDC が減っていないことを確認しました/ }));
    await user.click(screen.getByRole('button', { name: /確認したので、もう一度送金する/ }));
    await user.click(screen.getByRole('button', { name: '続きから支払う' }));

    expect(await screen.findByText(/今回の操作では新しい送金をしていません/)).toBeInTheDocument();
    expect(switchChainAsync).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(onExecutingChange).toHaveBeenLastCalledWith(true);
  });
});

describe('A-1: Gateway and CCTP lock reasons are independent', () => {
  // X12 と同じ「期限切れ・残高あり」の Gateway の記録。再確認すると Gateway は自分のロックを外す。
  const legacyArgs = { ...args, targetChainId: 80002 };
  const gatewayKey: ResumeSessionKey = { ...key, kind: 'gateway', destChainId: 80002 };
  const cctpKey: ResumeSessionKey = { ...key, destChainId: 80002 };
  const att = gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) });
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
    vi.mocked(executeGatewayTransfer).mockImplementation(actual.executeGatewayTransfer);
    vi.mocked(readAllCrossChainBalances).mockRejectedValue(new Error('discovery offline'));
    saveResumeStateStrict(gatewayKey, { merchantAttestation: att });
    publicClientFor(80002).request.mockImplementation(async (a: { method: string }) =>
      a.method === 'eth_call' ? pad('0x00') : { hash, number: '0x65', l1BlockNumber: '0x65' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ balances: [{ domain: 6, balance: '2' }] }))));
  });

  it.each([false, true])('a Gateway recheck releases only its own lock (broken CCTP record=%s)', async (broken) => {
    if (broken) {
      saveResumeStateStrict(cctpKey, { burnTxHash: hash });
      const name = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
        .find((k) => k.startsWith('openpay.xchain.resume.cctp-v2:'))!;
      localStorage.setItem(name, '{broken');
    }
    const h = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(h.result.current.cctpRecoveryScanning).toBe(false));
    await waitFor(() => expect(h.result.current.isCommitted).toBe(true));
    expect(h.result.current.cctpRecoveryUnreadable).toBe(broken);

    await act(async () => { await h.result.current.recheckGateway(); });

    // 壊れた CCTP の記録が無ければ Gateway の再確認で開く (Gateway が自分のロックを外した証拠)。
    // あれば CCTP の理由が残り、開かない。
    expect(h.result.current.isCommitted).toBe(broken);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it('keeps the lock after browser storage denial recovers and a Gateway recheck releases its own lock', async () => {
    // CCTP の正常な記録はあるが、mount 時はブラウザが storage の取得を拒否している (今書けない ≠ 記録が無い)。
    saveResumeStateStrict(cctpKey, { burnTxHash: hash });
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new Error('SecurityError'); } });
    let h!: ReturnType<typeof renderHook<ReturnType<typeof useCrossChainPayment>, unknown>>;
    try {
      h = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
      await waitFor(() => expect(h.result.current.cctpRecoveryScanning).toBe(false));
      expect(h.result.current.cctpRecoveryUnreadable).toBe(true);
      expect(h.result.current.isCommitted).toBe(true);
    } finally {
      if (original) Object.defineProperty(window, 'localStorage', original);
    }
    // storage が戻った後の Gateway の再確認は、Gateway の理由だけを外す (1 回目は、読めるようになった記録を表示する)。
    await act(async () => { await h.result.current.recheckGateway(); });
    await act(async () => { await h.result.current.recheckGateway(); });
    expect(h.result.current.gatewayReleasable).toBe(true);
    expect(h.result.current.isCommitted).toBe(true);
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it('never exposes an unlocked render while a Gateway recheck releases its own lock over a broken CCTP record', async () => {
    saveResumeStateStrict(cctpKey, { burnTxHash: hash });
    const name = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
      .find((k) => k.startsWith('openpay.xchain.resume.cctp-v2:'))!;
    localStorage.setItem(name, '{broken');
    const seen: boolean[] = [];
    const h = renderHook(() => { const r = useCrossChainPayment(legacyArgs); seen.push(r.isCommitted); return r; }, { wrapper });
    await waitFor(() => expect(h.result.current.cctpRecoveryUnreadable).toBe(true));
    await act(async () => { await h.result.current.recheckGateway(); });
    await act(async () => {});
    // 最初にロックが立ってから最後まで、どの描画でも外れない (親への通知の元になる値)。
    expect(seen.slice(seen.indexOf(true))).not.toContain(false);
  });

  describe('a releasable Gateway panel does not cover the CCTP recovery', () => {
    const burnHash = `0x${'bc'.repeat(32)}` as Hex;
    const mintHash = `0x${'cd'.repeat(32)}` as Hex;
    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
      vi.mocked(executeCctpTransfer).mockImplementation(actual.executeCctpTransfer);
      vi.mocked(pollIrisAttestation).mockResolvedValue({ status: 'complete', message: '0x1234', attestation: '0x5678' });
      wallet.sendTransaction.mockResolvedValue(mintHash);
    });
    const renderHint = () => renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled
      tokenAddress={account} displayDecimals={6} directIsGasless={false} /> }));

    it('offers “続きから支払う” under the Gateway panel after the Gateway recheck and resumes the burn to mint', async () => {
      saveResumeStateStrict(cctpKey, { approveTxHash: hash, burnTxHash: burnHash });
      const user = (await import('@testing-library/user-event')).default.setup();
      renderHint();
      // 確かめる前は Gateway のパネルだけ (Gateway の記録は未確認・解除できるとはまだ分からない)。
      const gatewayRecheck = await screen.findByRole('button', { name: '送金状態を再確認' });
      await act(async () => {});
      expect(screen.queryByRole('button', { name: '続きから支払う' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '記録をもう一度確かめる' })).not.toBeInTheDocument();
      await user.click(gatewayRecheck);
      // Gateway は解除できると分かったが記録は残る → パネルを残したまま、その下に CCTP の再開が出る。
      const resume = await screen.findByRole('button', { name: '続きから支払う' });
      expect(screen.getByRole('button', { name: '送金状態を再確認' })).toBeInTheDocument();
      await waitFor(() => expect(resume).toBeEnabled());
      await user.click(resume);
      expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
      expect(wallet.signTypedData).not.toHaveBeenCalled();
      expect(wallet.writeContract).not.toHaveBeenCalled();
      expect(wallet.sendTransaction.mock.calls).toEqual([[expect.objectContaining({ chain: expect.objectContaining({ id: 80002 }) })]]);
    });

    it('offers “記録をもう一度確かめる” under the Gateway panel after the Gateway recheck and rescans the record', async () => {
      saveResumeStateStrict(cctpKey, { approveTxHash: hash, burnTxHash: burnHash });
      const name = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
        .find((k) => k.startsWith('openpay.xchain.resume.cctp-v2:'))!;
      const valid = localStorage.getItem(name)!;
      localStorage.setItem(name, '{broken');
      const user = (await import('@testing-library/user-event')).default.setup();
      renderHint();
      // 確かめる前は Gateway のパネルだけ。
      const gatewayRecheck = await screen.findByRole('button', { name: '送金状態を再確認' });
      await act(async () => {});
      expect(screen.queryByRole('button', { name: '記録をもう一度確かめる' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '続きから支払う' })).not.toBeInTheDocument();
      await user.click(gatewayRecheck);
      const recheck = await screen.findByRole('button', { name: '記録をもう一度確かめる' });
      expect(screen.getByRole('button', { name: '送金状態を再確認' })).toBeInTheDocument();
      // 記録が読めるようになってから確かめ直すと、正常な burn の記録として再開できる。
      localStorage.setItem(name, valid);
      await user.click(recheck);
      expect(await screen.findByRole('button', { name: '続きから支払う' })).toBeInTheDocument();
      expect(screen.queryByText(/前回の支払いの記録を確かめられないため/)).not.toBeInTheDocument();
      expect(wallet.signTypedData).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])('refuses a Gateway re-authorization while a CCTP record remains (CCTP record=%s)', async (withCctp) => {
    vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
    if (withCctp) saveResumeStateStrict(cctpKey, { burnTxHash: hash });
    const h = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(h.result.current.cctpRecoveryScanning).toBe(false));
    await waitFor(() => expect(h.result.current.gatewayRecovery?.kind).toBe('pending'));
    // 期限切れ・残高あり → 置き換えられる状態にする (署名はしない)。
    await act(async () => { await h.result.current.recheckGateway(); });
    expect(h.result.current.gatewayRecovery?.replacementAllowed).toBe(!withCctp);
    const { decodeGatewayAttestation } = await import('@/lib/crossChain/gatewayAttestation');
    const transferSpecHash = decodeGatewayAttestation(att.attestation).transferSpecHash;
    wallet.signTypedData.mockClear();

    await act(async () => { await h.result.current.recheckGateway({ merchant: transferSpecHash }, 84532, true); });

    if (withCctp) {
      expect(h.result.current.error).toBeInstanceOf(CrossChainRecoveryBurnBlockedError);
      expect(h.result.current.error).toMatchObject({ reason: 'cctp-record' });
      expect(wallet.signTypedData).not.toHaveBeenCalled();
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
      expect(h.result.current.isCommitted).toBe(true);
    } else {
      // CCTP の記録が無ければ、既存の置き換えはそのまま署名まで進む (関所が止めていたことの対照)。
      expect(wallet.signTypedData).toHaveBeenCalled();
    }
  });
});

describe('A-1: a fresh Gateway authorization also passes the checkpoint', () => {
  // review B1/S1 と同じ「新しい Gateway の支払い」(fresh)。置き換えだけでなく fresh の署名も関所を通る。
  const gatewayArgs = { ...args, targetChainId: 80002, enabled: false };
  const option = { key: 'gateway-6', kind: 'gateway' as const, sourceChainId: 84532, sourceDomain: 6 as const,
    sourceBalanceAtomic: 3_000_000n, serviceFeeAtomic: 1000n, estimatedGasUnits: 150000n, gasOnChainId: 80002, etaSeconds: 5 };
  const cctpKey: ResumeSessionKey = { ...key, destChainId: 80002, sourceChainId: 421614 };
  beforeEach(async () => {
    vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
    const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
    vi.mocked(executeGatewayTransfer).mockImplementation(actual.executeGatewayTransfer);
    wallet.signTypedData.mockResolvedValue(hash); wallet.sendTransaction.mockResolvedValue(hash);
    vi.mocked(requestAttestation).mockImplementation(async ({ burnIntent }) => gatewayAttestation(burnIntent.spec, 1000n));
  });

  it.each(['none', 'burn record', 'unreadable record'] as const)('signs a fresh Gateway payment only without a CCTP record (CCTP %s)', async (record) => {
    if (record !== 'none') {
      saveResumeStateStrict(cctpKey, { burnTxHash: hash });
      if (record === 'unreadable record') {
        const name = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
          .find((k) => k.startsWith('openpay.xchain.resume.cctp-v2:'))!;
        localStorage.setItem(name, '{broken');
      }
    }
    const h = renderHook(() => useCrossChainPayment(gatewayArgs), { wrapper });
    await waitFor(() => expect(h.result.current.cctpRecoveryScanning).toBe(false));

    if (record === 'none') {
      // 対照: CCTP の記録が無ければ fresh の署名・送信まで進む。
      await act(async () => { await h.result.current.executeOption(option); });
      expect(wallet.signTypedData).toHaveBeenCalledOnce();
      expect(h.result.current.result?.path).toBe('gateway');
      return;
    }
    await act(async () => {
      await expect(h.result.current.executeOption(option)).rejects.toMatchObject({
        name: 'CrossChainRecoveryBurnBlockedError', reason: record === 'burn record' ? 'cctp-record' : 'cctp-unreadable' });
    });
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(requestAttestation).not.toHaveBeenCalled();
    expect(switchChainAsync).not.toHaveBeenCalled();
  });
});

describe('前の送金の続きを押したときに、その記録がもう無い (別のタブで完了した等)', () => {
  const legacyArgs = { ...args, targetChainId: 80002 };
  const legacyKey: ResumeSessionKey = { ...key, destChainId: 80002 };
  const burnHash = `0x${'bc'.repeat(32)}` as Hex;
  const TITLE = '前の送金は、別の画面で完了した可能性があります';
  const locked = vi.fn();
  let lockedBefore = 0;
  const press = (button: HTMLElement) => { lockedBefore = locked.mock.calls.length; fireEvent.click(button); };
  const balancesOf = (balance: bigint) => vi.mocked(readAllCrossChainBalances).mockResolvedValue({
    wallet: [{ target: { chainId: 84532, domain: 6, isTestnet: true, role: 'merchant-and-buyer' }, balance, status: 'ok' }],
    gateway: { status: 'ok', perDomain: new Map(), total: 0n }, gatewayReadyDomains: new Set(),
  } as never);
  const mount = (over = {}) => renderWithIntl(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled
    tokenAddress={account} displayDecimals={6} directIsGasless={false} onExecutingChange={locked} {...over} /> }));
  // どの test も、残高は請求額に足りている (= 回復専用ではない通常の選択肢で押される)。
  const expectStopped = async () => {
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['読み込み直す']);
    // 押した後に、親のロックが一瞬も外れない。
    expect(locked.mock.calls.slice(lockedBefore).every(([v]) => v === true)).toBe(true);
    expect(locked).toHaveBeenLastCalledWith(true);
    expect(switchChainAsync).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(wallet.signTypedData).not.toHaveBeenCalled();
  };
  const waitMarker = () => ({ ...saved().burnIntent!, amount: '1000000', destinationDomain: 7, block: '1200', at: Date.now() });
  const saveWaitRecord = () => {
    saveResumeStateStrict(legacyKey, { burnTxHash: burnHash, burnIntent: waitMarker() });
    const source = publicClientFor(84532);
    source.getTransactionReceipt.mockRejectedValue(Object.assign(new Error('not mined'), { name: 'TransactionReceiptNotFoundError' }));
    source.getTransactionCount.mockImplementation((async ({ blockTag }: { blockTag: string }) => blockTag === 'pending' ? 2 : 1) as never);
  };
  const openWaitPanel = async () => {
    saveWaitRecord();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '続きから支払う' }));
    return screen.findByRole('button', { name: 'もう一度確認する' }, { timeout: 5000 });
  };

  beforeEach(async () => {
    connection.chainId = 80002;
    const actual = await vi.importActual<typeof import('@/lib/crossChain/execute')>('@/lib/crossChain/execute');
    vi.mocked(executeCctpTransfer).mockImplementation(actual.executeCctpTransfer);
    vi.mocked(pollIrisAttestation).mockResolvedValue({ status: 'complete', message: '0x1234', attestation: '0x5678' });
    wallet.writeContract.mockResolvedValue(hash);
    wallet.sendTransaction.mockResolvedValue(burnHash);
    balancesOf(3_000_000n);
  });

  it('「続きから支払う」は送金せず、理由を出して親の支払いも塞ぐ (残高が減って選択肢が消えても残る)', async () => {
    saveResumeStateStrict(legacyKey, { approveTxHash: hash, burnTxHash: burnHash });
    mount();
    const resume = await screen.findByRole('button', { name: '続きから支払う' });
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    localStorage.clear();
    press(resume);
    await expectStopped();
    balancesOf(0n);
    await act(async () => { await qc.refetchQueries(); });
    await expectStopped();
  });

  it('確認待ちの「もう一度確認する」も同じ', async () => {
    const retry = await openWaitPanel();
    localStorage.clear();
    press(retry);
    await expectStopped();
  });

  it('「もう一度確認する」は、chooser で別の送金元を選んでいても、未確定になった送金元の続きとして扱う', async () => {
    vi.mocked(readAllCrossChainBalances).mockResolvedValue({
      wallet: [84532, 421614].map((chainId) => ({ target: { chainId, domain: chainId === 84532 ? 6 : 3, isTestnet: true, role: 'merchant-and-buyer' }, balance: 3_000_000n, status: 'ok' })),
      gateway: { status: 'ok', perDomain: new Map(), total: 0n }, gatewayReadyDomains: new Set(),
    } as never);
    saveResumeStateStrict(legacyKey, { burnTxHash: burnHash });
    vi.mocked(executeCctpTransfer).mockRejectedValue(new CrossChainBurnUnresolvedError({ kind: 'wait', slot: 'merchant', detail: 'x', row: 5,
      reburnable: false, sourceChainId: 84532, depositor: account, burnTxHash: burnHash }));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '続きから支払う' }));
    const retry = await screen.findByRole('button', { name: 'もう一度確認する' }, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Arbitrum/ }));
    // 記録がある間は、選んだ送金元ではなく、未確定になった送金元を確かめ直す。
    fireEvent.click(retry);
    await waitFor(() => expect(executeCctpTransfer).toHaveBeenCalledTimes(2));
    expect(vi.mocked(executeCctpTransfer).mock.calls[1][0].sourceChainId).toBe(84532);
    const again = await screen.findByRole('button', { name: 'もう一度確認する' });
    localStorage.clear();
    press(again);
    await expectStopped();
    expect(executeCctpTransfer).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['記録が消えた', () => localStorage.clear()],
    ['別の試みの approve だけの記録に替わった', () => { localStorage.clear(); saveResumeStateStrict(legacyKey, { approveTxHash: hash }); }],
  ])('開いた後に別のタブで始まった送金の「続きから支払う」も、%sら止める', async (_label, change) => {
    const view = mount();
    await screen.findByRole('button', { name: '選択したチェーンで支払う' });
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    saveResumeStateStrict(legacyKey, { approveTxHash: hash, burnTxHash: burnHash });
    view.rerender(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled tokenAddress={account}
      displayDecimals={6} directIsGasless onExecutingChange={locked} /> }));
    const resume = await screen.findByRole('button', { name: '続きから支払う' });
    change();
    press(resume);
    await expectStopped();
  });

  it('approve だけで中断した続きは、記録が残っていれば進める', async () => {
    saveResumeStateStrict(legacyKey, { approveTxHash: hash });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '続きから支払う' }));
    await waitFor(() => expect(wallet.sendTransaction).toHaveBeenCalled());
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it('続きの記録を実行の直前だけ読めなければ、初回の送金に進めずに止め、理由を出す', async () => {
    saveResumeStateStrict(legacyKey, { approveTxHash: hash, burnTxHash: burnHash });
    mount();
    const resume = await screen.findByRole('button', { name: '続きから支払う' });
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    const store = await import('@/lib/crossChain/resumeStore');
    const real = store.readResumeStateForScan;
    let reads = 0;
    vi.spyOn(store, 'readResumeStateForScan').mockImplementation((k) => { reads += 1; return reads === 3 ? { kind: 'unreadable' } : real(k); });
    // 1 = 押した直後の確認 (safeExecuteOption) / 2 = state reset の前の既存の検査 / 3 = 実行に使う state
    fireEvent.click(resume);
    expect(await screen.findByText(/今回の操作では新しい送金をしていません/)).toBeInTheDocument();
    expect(executeCctpTransfer).not.toHaveBeenCalled();
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(locked).toHaveBeenLastCalledWith(true);
  });

  it('残高が足りない回復専用の「続きから支払う」も、同じ案内を出す', async () => {
    balancesOf(500_000n);
    saveResumeStateStrict(legacyKey, { approveTxHash: hash, burnTxHash: burnHash });
    mount();
    const resume = await screen.findByRole('button', { name: '続きから支払う' });
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    localStorage.clear();
    press(resume);
    await expectStopped();
  });

  it.each(['採用の前', '確かめている間'])('tx hash の採用: %sに記録が消えたら、書き戻さずに止める', async (when) => {
    saveWaitRecord();
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    expect(result.current.burnUnresolved?.sourceChainId).toBe(84532);
    const verify = vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash')
      .mockImplementation(async () => { localStorage.clear(); return { ok: true } as never; });
    if (when === '採用の前') localStorage.clear();
    await act(async () => { expect(await result.current.adoptBurnTxHash(burnHash)).toEqual({ ok: false, reason: 'unavailable' }); });
    expect(verify).toHaveBeenCalledTimes(when === '採用の前' ? 0 : 1);
    expect(loadResumeState(legacyKey)).toBeUndefined();
    expect(result.current.recordMissing).toBe(true);
  });

  it('案内を出すのはその請求だけ。同じ請求に戻れば、止めたままにする', async () => {
    saveResumeStateStrict(legacyKey, { approveTxHash: hash, burnTxHash: burnHash });
    const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment({ ...legacyArgs, requiredAtomic: p.amount }), { wrapper, initialProps: { amount: 1_000_000n } });
    await waitFor(() => expect(result.current.cctpRecoverySources).toEqual([84532]));
    await waitFor(() => expect(result.current.pathOptions.length).toBeGreaterThan(0));
    localStorage.clear();
    await act(async () => { await result.current.executeOption(result.current.pathOptions[0], 'sent').catch(() => {}); });
    expect(result.current.recordMissing).toBe(true);
    rerender({ amount: 2_000_000n });
    expect(result.current.recordMissing).toBe(false);
    rerender({ amount: 1_000_000n });
    expect(result.current.recordMissing).toBe(true);
  });

  it.each(['両方とも進めて、mint の前で止まった', '両方とも開いただけ'])('ある請求の記録が消えて止めても、別の請求で送った分のロックは外さない (%s)', async (when) => {
    vi.mocked(pollIrisAttestation).mockRejectedValue(new Error('timeout'));
    const shop1 = recipient as Hex;
    const shop2 = `0x${'44'.repeat(20)}` as Hex;
    const keys = [legacyKey, { ...legacyKey, recipient: shop2 }];
    for (const k of keys) saveResumeStateStrict(k, { approveTxHash: hash, burnTxHash: burnHash });
    const { result, rerender } = renderHook((p: { to: Hex }) => useCrossChainPayment({ ...legacyArgs, recipient: p.to }), { wrapper, initialProps: { to: shop1 } });
    const ready = () => waitFor(() => {
      expect(result.current.cctpRecoveryScanning).toBe(false);
      expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true);
    });
    const resume = () => act(async () => {
      await expect(result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent')).rejects.toThrow();
    });
    vi.mocked(pollIrisAttestation).mockClear();
    for (const to of [shop1, shop2]) {
      rerender({ to });
      await ready();
      if (when.includes('進めて')) await resume();
      expect(result.current.isCommitted).toBe(true);
    }
    expect(pollIrisAttestation).toHaveBeenCalledTimes(when.includes('進めて') ? 2 : 0);
    expect(result.current.result).toBeUndefined();
    for (const k of keys) expect(loadResumeState<CctpResumeState>(k)?.burnTxHash).toBe(burnHash);
    const [pressed, kept] = when.includes('進めて') ? [shop2, shop1] : [shop1, shop2];
    rerender({ to: pressed });
    await ready();
    localStorage.clear();
    await resume();
    expect(result.current.recordMissing).toBe(true);
    rerender({ to: kept });
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    expect(result.current.recordMissing).toBe(false);
    expect(result.current.isCommitted).toBe(true);
  });

  it('Arc の再確認も、executor を呼ばずに同じ理由で止める', async () => {
    connection.chainId = 5042002;
    saveResumeStateStrict(key, saved());
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
    localStorage.clear();
    await act(async () => { await result.current.recheckForward(); });
    expect(executeCctpTransfer).not.toHaveBeenCalled();
    expect(result.current.error).toMatchObject({ name: 'CrossChainRecoveryBurnBlockedError', reason: 'record-missing' });
    expect(result.current.isCommitted).toBe(true);
    expect(result.current.recordMissing).toBe(true);
  });

  it('Arc 宛ても、この画面の支払いが済んだ後は新しい送金を始めない', async () => {
    connection.chainId = 5042002;
    const { result } = renderHook(() => useCrossChainPayment({ ...args, paymentCompleted: true }), { wrapper });
    await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
    await act(async () => { await expect(result.current.executeOption(result.current.pathOptions[0])).rejects.toThrow('unavailable'); });
    expect(executeCctpTransfer).not.toHaveBeenCalled();
  });

  it('Arc の記録は、この画面の支払いが済んだ後も確かめられるが、新しい見積もりへの同意では送らない', async () => {
    connection.chainId = 5042002;
    saveResumeStateStrict(key, saved());
    const replacement = { ...saved().forward!.acceptedQuote };
    vi.mocked(executeCctpTransfer).mockRejectedValue(new CrossChainQuoteExpiredError(replacement));
    const { result } = renderHook(() => useCrossChainPayment({ ...args, paymentCompleted: true }), { wrapper });
    await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
    await act(async () => { await result.current.recheckForward(); });
    expect(executeCctpTransfer).toHaveBeenCalledOnce();
    expect(vi.mocked(executeCctpTransfer).mock.calls[0][0].forward).toMatchObject({ allowBurn: false });
    expect(result.current.recoveryQuote).toEqual(replacement);
    await act(async () => { await result.current.recheckForward(true); });
    expect(executeCctpTransfer).toHaveBeenCalledOnce();
  });

  it('Arc の選択画面の続きも、記録が無ければ止める', async () => {
    connection.chainId = 5042002;
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
    await act(async () => {
      await expect(result.current.executeOption(result.current.pathOptions[0], 'record')).rejects.toMatchObject({ reason: 'record-missing' });
    });
    expect(executeCctpTransfer).not.toHaveBeenCalled();
  });

  it('Gateway の再確認の途中で記録が片づいたら、新しい認可に進めずに止める', async () => {
    vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
    const gatewayKey: ResumeSessionKey = { ...legacyKey, kind: 'gateway' };
    saveResumeStateStrict(gatewayKey, { merchantAttestation: gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) }) });
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.gatewayRecovery?.kind).toBe('pending'));
    // 押した時点では残っていて、実行に使う読み取りまでに片づいた。
    const store = await import('@/lib/crossChain/resumeStore');
    vi.spyOn(store, 'loadGatewayResumeState').mockReturnValueOnce(store.loadGatewayResumeState(gatewayKey)).mockReturnValue({ kind: 'absent' });
    await act(async () => { await result.current.recheckGateway(); });
    expect(executeGatewayTransfer).not.toHaveBeenCalled();
    expect(wallet.signTypedData).not.toHaveBeenCalled();
    expect(result.current.recordMissing).toBe(true);
  });

  it.each([undefined, 84532])('Gateway の再確認を押したときに、その送金元の記録がもう無ければ、別の送金元を進めずに止める (送金元の指定=%s)', async (sourceChainId) => {
    vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
    const gatewayKey: ResumeSessionKey = { ...legacyKey, kind: 'gateway' };
    const state = { merchantAttestation: gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) }) };
    saveResumeStateStrict(gatewayKey, state);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.gatewayRecovery?.kind).toBe('pending'));
    localStorage.clear();
    saveResumeStateStrict({ ...gatewayKey, sourceChainId: 421614 }, state);
    await act(async () => { await result.current.recheckGateway(undefined, sourceChainId); });
    expect(executeGatewayTransfer).not.toHaveBeenCalled();
    expect(result.current.recordMissing).toBe(true);
    expect(result.current.isCommitted).toBe(true);
  });

  it('実行中に請求が変わったら、前の請求の走査結果を新しい請求に混ぜない', async () => {
    saveResumeStateStrict(legacyKey, { burnTxHash: burnHash });
    let fail!: () => void;
    vi.mocked(executeCctpTransfer).mockImplementation(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('x')); }));
    const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment({ ...legacyArgs, requiredAtomic: p.amount }), { wrapper, initialProps: { amount: 1_000_000n } });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    let running!: Promise<unknown>;
    act(() => { running = result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    rerender({ amount: 2_000_000n });
    await act(async () => { fail(); await running; });
    expect(result.current.cctpRecoverySources).toEqual([]);
    expect(result.current.cctpRecoveryScanning).toBe(false);
  });

  it('未確定の送金の記録を走査で読めなかっただけなら、「消えた」とは扱わない', async () => {
    balancesOf(500_000n);
    saveWaitRecord();
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    const spy = vi.spyOn(await import('@/lib/crossChain/resumeStore'), 'readResumeStateForScan').mockReturnValue({ kind: 'unreadable' });
    act(() => result.current.recheckCctpRecords());
    expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(false);
    spy.mockRestore();
    vi.mocked(executeCctpTransfer).mockReset().mockRejectedValue(new Error('stop'));
    await act(async () => { await result.current.continueUnresolved().catch(() => {}); });
    // 読めるようになっていれば、そのまま同じ送金元の続きを進める。
    expect(vi.mocked(executeCctpTransfer).mock.calls.map(([a]) => a.sourceChainId)).toEqual([84532]);
    expect(result.current.recordMissing).toBe(false);
    expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2' && o.recoveryOnly)).toBe(true);
  });

  it('二段確認の同意は、それを出した請求の送金元にだけ効く', async () => {
    const otherKey = { ...legacyKey, valueAtomic: 2_000_000n };
    saveResumeStateStrict(legacyKey, { burnTxHash: burnHash });
    saveResumeStateStrict(otherKey, { burnTxHash: burnHash });
    vi.mocked(executeCctpTransfer).mockRejectedValue(new CrossChainBurnUnresolvedError({ kind: 'manual', slot: 'merchant', detail: 'x', row: 3,
      reburnable: true, sourceChainId: 84532, depositor: account, burnTxHash: burnHash }));
    const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment({ ...legacyArgs, requiredAtomic: p.amount }), { wrapper, initialProps: { amount: 1_000_000n } });
    const run = async () => {
      await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
      await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
      return vi.mocked(executeCctpTransfer).mock.lastCall![0].allowManualReburn;
    };
    expect(await run()).toBe(false);
    act(() => result.current.armManualReburn());
    expect(result.current.isManualReburnArmed).toBe(true);
    rerender({ amount: 2_000_000n });
    expect(result.current.isManualReburnArmed).toBe(false);
    expect(result.current.burnUnresolved).toBeUndefined();
    expect(await run()).toBe(false);
    // 同じ請求なら、同意した次の 1 回だけ効く。
    act(() => result.current.armManualReburn());
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
  });

  it.each(['別のタブが同じ hash で mint まで進めた', '別のタブが違う hash を入れた', '別のタブが違う hash で mint まで進めた', '別のタブが転送の証拠 (nonce) を足した', '別のタブが転送の証拠 (sourceEvidence) を足した', '別のタブが転送の証拠 (candidateHash) を足した', '請求が変わった'])('tx hash を確かめている間に%s場合、記録を古い内容に戻さない', async (when) => {
    saveWaitRecord();
    const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment({ ...legacyArgs, requiredAtomic: p.amount }), { wrapper, initialProps: { amount: 1_000_000n } });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    const before = loadResumeState<CctpResumeState>(legacyKey)!;
    const adoptedHash = `0x${'ee'.repeat(32)}` as Hex;
    act(() => result.current.armManualReburn());
    const evidence = /転送の証拠 \((.+)\)/.exec(when)?.[1];
    const progressed = evidence ? { ...before, forward: { [evidence]: hash } as unknown as CctpResumeState['forward'] }
      : { ...before, burnTxHash: when.includes('同じ hash') ? adoptedHash : hash, ...(when.includes('mint') ? { mintTxHash: hash } : {}) };
    let finish!: () => void;
    vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash').mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ok: true } as never); }));
    let adopted!: ReturnType<typeof result.current.adoptBurnTxHash>;
    act(() => { adopted = result.current.adoptBurnTxHash(adoptedHash); });
    if (when === '請求が変わった') rerender({ amount: 2_000_000n });
    else saveResumeStateStrict(legacyKey, progressed);
    await act(async () => { finish(); await adopted; });
    if (when.includes('違う hash')) {
      // 案内を出したときの記録と比べるので、同じ hash をもう一度貼っても上書きしない。
      await act(async () => { const again = result.current.adoptBurnTxHash(adoptedHash); await Promise.resolve(); finish(); expect((await again).ok).toBe(false); });
    }
    expect((await adopted).ok).toBe(when.includes('同じ hash'));
    expect(loadResumeState(legacyKey)).toEqual(when === '請求が変わった' ? before : progressed);
    if (when === '請求が変わった') return;
    // 送金済みと確かめた後は、採用できてもできなくても、前に出した再送金への同意を使わない。
    vi.mocked(executeCctpTransfer).mockReset().mockRejectedValue(new Error('stop'));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    expect(executeCctpTransfer).toHaveBeenCalledOnce();
    expect(vi.mocked(executeCctpTransfer).mock.calls[0][0]).toMatchObject({ allowManualReburn: false, resume: progressed });
  });

  it('採用した hash の続きは、残高が足りていても新しい burn をしない', async () => {
    saveWaitRecord();
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2' && !o.recoveryOnly)).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    vi.mocked(executeCctpTransfer).mockReset().mockRejectedValue(new Error('stop'));
    await act(async () => { await result.current.continueUnresolved(true).catch(() => {}); });
    const call = vi.mocked(executeCctpTransfer).mock.calls[0][0];
    expect(call.sourceChainId).toBe(84532);
    expect(() => call.assertNewBurnAllowed!({ slot: 'merchant', row: 18 })).toThrow(CrossChainRecoveryBurnBlockedError);
    // 採用していない続きは、決定表が未送金と確かめたら従来どおり送り直せる。
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    expect(() => vi.mocked(executeCctpTransfer).mock.lastCall![0].assertNewBurnAllowed!({ slot: 'merchant', row: 18 })).not.toThrow();
  });

  it('tx hash を確かめている間は、同じ画面の続きを並行して始めない。請求が変わっても、前の同意は取り消す', async () => {
    saveWaitRecord();
    const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment({ ...legacyArgs, requiredAtomic: p.amount }), { wrapper, initialProps: { amount: 1_000_000n } });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    const option = () => result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;
    await act(async () => { await result.current.executeOption(option(), 'sent').catch(() => {}); });
    act(() => result.current.armManualReburn());
    let finish!: () => void;
    vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash').mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ok: true } as never); }));
    vi.mocked(executeCctpTransfer).mockReset();
    let adopted!: Promise<unknown>;
    act(() => { adopted = result.current.adoptBurnTxHash(`0x${'ee'.repeat(32)}`); });
    await act(async () => { await expect(result.current.executeOption(option(), 'sent')).rejects.toThrow('already running'); });
    expect(executeCctpTransfer).not.toHaveBeenCalled();
    rerender({ amount: 2_000_000n });
    await act(async () => { finish(); await adopted; });
    rerender({ amount: 1_000_000n });
    expect(result.current.burnUnresolved?.sourceChainId).toBe(84532);
    expect(result.current.isManualReburnArmed).toBe(false);
  });

  it('Gateway の再確認を押したときに、表示していない送金元の記録が増えていたら、先に全部を表示してロックを保つ', async () => {
    vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
    const gatewayKey: ResumeSessionKey = { ...legacyKey, kind: 'gateway' };
    const state = { merchantAttestation: gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) }) };
    saveResumeStateStrict(gatewayKey, state);
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.gatewayRecovery?.kind).toBe('pending'));
    saveResumeStateStrict({ ...gatewayKey, sourceChainId: 421614 }, state);
    await act(async () => { await result.current.recheckGateway(); });
    expect(executeGatewayTransfer).not.toHaveBeenCalled();
    expect(result.current.gatewayRecovery?.entries).toHaveLength(2);
    expect(result.current.isCommitted).toBe(true);
  });

  it('前の送金の記録が初めから無い、新しい支払いは止めない', async () => {
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!); });
    expect(wallet.sendTransaction).toHaveBeenCalledWith(expect.objectContaining({ chain: expect.objectContaining({ id: 84532 }) }));
    expect(result.current.result).toMatchObject({ path: 'cctp-v2' });
  });

  const twoSources = () => vi.mocked(readAllCrossChainBalances).mockResolvedValue({
    wallet: [84532, 421614].map((chainId) => ({ target: { chainId, domain: chainId === 84532 ? 6 : 3, isTestnet: true, role: 'merchant-and-buyer' }, balance: 3_000_000n, status: 'ok' })),
    gateway: { status: 'ok', perDomain: new Map(), total: 0n }, gatewayReadyDomains: new Set(),
  } as never);
  const manualErr = () => new CrossChainBurnUnresolvedError({ kind: 'manual', slot: 'merchant', detail: 'x', row: 8,
    reburnable: true, sourceChainId: 84532, depositor: account });

  it('取引 ID の採用の後は、別の送金元を選んでいても、未確定の送金元の続きを進める', async () => {
    twoSources();
    saveResumeStateStrict(legacyKey, { burnIntent: waitMarker() });
    vi.mocked(executeCctpTransfer).mockRejectedValueOnce(manualErr()).mockResolvedValue({ path: 'cctp-v2', approveTxHash: hash, burnTxHash: burnHash, mintTxHash: hash, destChainId: 80002 } as never);
    vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash').mockResolvedValue({ ok: true } as never);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '続きから支払う' }));
    const input = await screen.findByLabelText('送金済みの取引 ID (tx hash) を貼り付ける', {}, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Arbitrum/ }));
    const adopted = `0x${'ee'.repeat(32)}`;
    fireEvent.change(input, { target: { value: adopted } });
    fireEvent.click(screen.getByRole('button', { name: 'この取引で続きから支払う' }));
    await waitFor(() => expect(executeCctpTransfer).toHaveBeenCalledTimes(2));
    const second = vi.mocked(executeCctpTransfer).mock.calls[1][0];
    expect(second.sourceChainId).toBe(84532);
    expect(second.resume?.burnTxHash).toBe(adopted);
    expect(() => second.assertNewBurnAllowed!({ slot: 'merchant', row: 18 })).toThrow(CrossChainRecoveryBurnBlockedError);
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it.each([['同じ送金元', undefined], ['別の送金元', /Arbitrum/]])('「もう一度確認する」が新しい burn まで進めるのは、その送金元を選んでいるときだけ: %s', async (label, other) => {
    twoSources();
    saveWaitRecord();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '続きから支払う' }));
    const retry = await screen.findByRole('button', { name: 'もう一度確認する' }, { timeout: 5000 });
    if (other) fireEvent.click(screen.getByRole('button', { name: other }));
    vi.mocked(executeCctpTransfer).mockClear();
    fireEvent.click(retry);
    await waitFor(() => expect(executeCctpTransfer).toHaveBeenCalledOnce());
    const call = vi.mocked(executeCctpTransfer).mock.calls[0][0];
    expect(call.sourceChainId).toBe(84532);
    const guard = expect(() => call.assertNewBurnAllowed!({ slot: 'merchant', row: 12 }));
    if (label === '同じ送金元') guard.not.toThrow(); else guard.toThrow(CrossChainRecoveryBurnBlockedError);
  });

  it('証拠があった送金元の通常の選択肢は、continuation なしで呼んでも続きとして扱う', async () => {
    saveResumeStateStrict(legacyKey, { approveTxHash: hash, burnTxHash: burnHash });
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.cctpRecoverySources).toEqual([84532]));
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2' && !o.recoveryOnly)).toBe(true));
    localStorage.clear();
    await act(async () => {
      await expect(result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!)).rejects.toMatchObject({ reason: 'record-missing' });
    });
    expect(wallet.writeContract).not.toHaveBeenCalled();
    expect(result.current.recordMissing).toBe(true);
  });

  it('二段確認の同意は、別の送金元の実行には効かない', async () => {
    twoSources();
    saveResumeStateStrict(legacyKey, { burnIntent: waitMarker() });
    vi.mocked(executeCctpTransfer).mockRejectedValue(manualErr());
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.filter((o) => o.kind === 'cctp-v2').length).toBe(2));
    const a = result.current.pathOptions.find((o) => o.sourceChainId === 84532)!;
    await act(async () => { await result.current.executeOption(a, 'sent').catch(() => {}); });
    act(() => result.current.armManualReburn());
    const b = result.current.pathOptions.find((o) => o.sourceChainId === 421614)!;
    await act(async () => { await result.current.executeOption(b).catch(() => {}); });
    expect(vi.mocked(executeCctpTransfer).mock.lastCall![0].sourceChainId).toBe(421614);
    expect(vi.mocked(executeCctpTransfer).mock.lastCall![0].allowManualReburn).toBe(false);
  });

  it('請求 A→B→A と戻り、A の記録が消えて選択肢も無いときの「もう一度確認する」は止める', async () => {
    saveWaitRecord();
    const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment({ ...legacyArgs, requiredAtomic: p.amount }), { wrapper, initialProps: { amount: 1_000_000n } });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    expect(result.current.burnUnresolved?.kind).toBe('wait');
    rerender({ amount: 2_000_000n });
    localStorage.clear();
    balancesOf(0n);
    await act(async () => { await qc.refetchQueries(); });
    rerender({ amount: 1_000_000n });
    await waitFor(() => expect(result.current.cctpRecoveryScanning).toBe(false));
    expect(result.current.burnUnresolved?.kind).toBe('wait');
    expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(false);
    await act(async () => { await expect(result.current.continueUnresolved()).rejects.toMatchObject({ reason: 'record-missing' }); });
    expect(result.current.recordMissing).toBe(true);
    expect(result.current.burnUnresolved).toBeUndefined();
    expect(result.current.isCommitted).toBe(true);
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
  });

  it('tx hash を確かめている間に別の試みの marker に替わったら、書き込まずに止める', async () => {
    saveWaitRecord();
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    const other = { burnIntent: { ...waitMarker(), block: '9999' } };
    vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash').mockImplementation(async () => { saveResumeStateStrict(legacyKey, other); return { ok: true } as never; });
    await act(async () => { expect(await result.current.adoptBurnTxHash(`0x${'ee'.repeat(32)}`)).toEqual({ ok: false, reason: 'unavailable' }); });
    expect(loadResumeState(legacyKey)).toEqual(other);
    expect(result.current.recordMissing).toBe(true);
  });

  it('Arc の再確認で、記録が forwarding の形でなくなっていたら executor に渡さない', async () => {
    connection.chainId = 5042002;
    saveResumeStateStrict(key, saved());
    const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
    await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
    saveResumeStateStrict(key, { burnTxHash: hash });
    await act(async () => { await result.current.recheckForward(); });
    expect(executeCctpTransfer).not.toHaveBeenCalled();
  });

  it('親が実行を止めている間は「もう一度確認する」も進めない', async () => {
    saveWaitRecord();
    const view = mount();
    fireEvent.click(await screen.findByRole('button', { name: '続きから支払う' }));
    const retry = await screen.findByRole('button', { name: 'もう一度確認する' }, { timeout: 5000 });
    const calls = vi.mocked(executeCctpTransfer).mock.calls.length;
    view.rerender(wrapper({ children: <CrossChainHint {...legacyArgs} token="usdc" enabled tokenAddress={account}
      displayDecimals={6} directIsGasless={false} onExecutingChange={locked} executionDisabled /> }));
    fireEvent.click(retry);
    await new Promise((r) => setTimeout(r, 50));
    expect(vi.mocked(executeCctpTransfer).mock.calls.length).toBe(calls);
  });

  it('StrictMode でも、実行後の読み直しと取引 ID の採用が止まらない', async () => {
    // wrapper に <StrictMode> を置くだけでは effect が二重に走らないので、root ごと StrictMode にする。
    configure({ reactStrictMode: true });
    onTestFinished(() => configure({ reactStrictMode: false }));
    // 記録なしで始め、実行の途中で marker だけが保存されてから失敗する
    vi.mocked(executeCctpTransfer).mockImplementationOnce(async (a) => {
      a.commitBurnIntent(waitMarker() as never, 'merchant');
      a.onStep?.({ burnIntent: waitMarker() as never });
      throw new CrossChainBurnUnresolvedError({ kind: 'manual', slot: 'merchant', detail: 'x', row: 8, reburnable: true, sourceChainId: 84532, depositor: account });
    });
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    expect(result.current.cctpRecoverySources).toEqual([]);
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!).catch(() => {}); });
    // 実行後の読み直しが動いていれば、保存された証拠が見える
    expect(result.current.cctpRecoverySources).toEqual([84532]);
    expect(result.current.burnUnresolved?.kind).toBe('manual');
    vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash').mockResolvedValue({ ok: true } as never);
    const adopted = `0x${'ee'.repeat(32)}` as Hex;
    await act(async () => { expect(await result.current.adoptBurnTxHash(adopted)).toEqual({ ok: true }); });
    expect(loadResumeState<CctpResumeState>(legacyKey)?.burnTxHash).toBe(adopted);
  });

  it('unmount の後に確かめ終わった取引 ID は、記録に書かない', async () => {
    saveWaitRecord();
    const { result, unmount } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    const before = loadResumeState<CctpResumeState>(legacyKey)!;
    let finish!: () => void;
    vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash').mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ok: true } as never); }));
    let adopted!: ReturnType<typeof result.current.adoptBurnTxHash>;
    act(() => { adopted = result.current.adoptBurnTxHash(`0x${'ee'.repeat(32)}`); });
    unmount();
    finish();
    expect((await adopted).ok).toBe(false);
    expect(loadResumeState(legacyKey)).toEqual(before);
  });

  it.each([
    ['違う hash だけが入った (mint には進んでいない)', (before: CctpResumeState) => ({ ...before, burnTxHash: hash })],
    ['案内と同じ hash のまま mint に進んだ', (before: CctpResumeState) => ({ ...before, mintTxHash: hash })],
  ])('tx hash を確かめている間に%s場合も、採用しない', async (_label, change) => {
    saveWaitRecord();
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    await act(async () => { await result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, 'sent').catch(() => {}); });
    const changed = change(loadResumeState<CctpResumeState>(legacyKey)!);
    vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash').mockImplementation(async () => { saveResumeStateStrict(legacyKey, changed); return { ok: true } as never; });
    await act(async () => { expect(await result.current.adoptBurnTxHash(`0x${'ee'.repeat(32)}`)).toEqual({ ok: false, reason: 'unavailable' }); });
    expect(loadResumeState(legacyKey)).toEqual(changed);
    expect(result.current.recordMissing).toBe(false);
  });

  it('実行中は、取引 ID の採用を始めない', async () => {
    saveWaitRecord();
    const { result } = renderHook(() => useCrossChainPayment(legacyArgs), { wrapper });
    await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
    const option = () => result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!;
    await act(async () => { await result.current.executeOption(option(), 'sent').catch(() => {}); });
    const adopt = result.current.adoptBurnTxHash;
    const verify = vi.spyOn(await import('@/lib/crossChain/burnMarker'), 'verifyBurnTxHash').mockResolvedValue({ ok: true } as never);
    let fail!: () => void;
    vi.mocked(executeCctpTransfer).mockReset().mockImplementation(() => new Promise((_r, reject) => { fail = () => reject(new Error('x')); }));
    let running!: Promise<unknown>;
    act(() => { running = result.current.executeOption(option(), 'sent').catch(() => {}); });
    await act(async () => { expect(await adopt(`0x${'ee'.repeat(32)}`)).toEqual({ ok: false, reason: 'unavailable' }); });
    expect(verify).not.toHaveBeenCalled();
    await act(async () => { fail(); await running; });
  });

  describe('Arc: 実行中に請求が変わった', () => {
    const arcArgs = (amount: bigint) => ({ ...args, requiredAtomic: amount });
    beforeEach(() => { connection.chainId = 5042002; });

    it('新しい支払いの途中の進捗 (onStep) を、新しい請求の回復パネルに書かない', async () => {
      let step!: () => void; let fail!: () => void;
      vi.mocked(executeCctpTransfer).mockReset().mockImplementation((a) => new Promise((_r, reject) => {
        step = () => { a.commitBurnIntent(saved().burnIntent!, 'merchant', { forward: saved().forward! }); a.onStep?.(saved()); };
        fail = () => reject(new Error('x'));
      }));
      const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment(arcArgs(p.amount)), { wrapper, initialProps: { amount: 1_000_000n } });
      await waitFor(() => expect(result.current.pathOptions[0]?.acceptedQuote).toBeDefined());
      let running!: Promise<unknown>;
      act(() => { running = result.current.executeOption(result.current.pathOptions[0]).catch(() => {}); });
      rerender({ amount: 2_000_000n });
      await waitFor(() => expect(result.current.pendingRecovery).toBeUndefined());
      await act(async () => { step(); fail(); await running; });
      expect(result.current.pendingRecovery).toBeUndefined();
      rerender({ amount: 1_000_000n });
      await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
    });

    it.each(['失敗', '見積の期限切れ'])('再確認が%sで終わっても、新しい請求の走査結果・見積を前の請求で上書きしない', async (how) => {
      saveResumeStateStrict(key, saved());
      let fail!: () => void;
      vi.mocked(executeCctpTransfer).mockReset().mockImplementation(() => new Promise((_r, reject) => {
        fail = () => reject(how === '失敗' ? new Error('x') : new CrossChainQuoteExpiredError(saved().forward!.acceptedQuote));
      }));
      const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment(arcArgs(p.amount)), { wrapper, initialProps: { amount: 1_000_000n } });
      await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
      let running!: Promise<unknown>;
      act(() => { running = result.current.recheckForward(); });
      rerender({ amount: 2_000_000n });
      await waitFor(() => expect(result.current.pendingRecovery).toBeUndefined());
      await act(async () => { fail(); await running; });
      expect(result.current.pendingRecovery).toBeUndefined();
      expect(result.current.recoveryQuote).toBeUndefined();
    });

    it('再確認が完了で終わっても、新しい請求の走査結果を前の請求で上書きしない', async () => {
      saveResumeStateStrict(key, saved());
      let done!: () => void;
      vi.mocked(executeCctpTransfer).mockReset().mockImplementation(() => new Promise((resolve) => {
        done = () => resolve({ path: 'cctp-v2', burnTxHash: hash, mintTxHash: hash, destChainId: 5042002 } as never);
      }));
      const { result, rerender } = renderHook((p: { amount: bigint }) => useCrossChainPayment(arcArgs(p.amount)), { wrapper, initialProps: { amount: 1_000_000n } });
      await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
      let running!: Promise<unknown>;
      act(() => { running = result.current.recheckForward(); });
      rerender({ amount: 2_000_000n });
      await waitFor(() => expect(result.current.pendingRecovery).toBeUndefined());
      await act(async () => { done(); await running; });
      expect(result.current.pendingRecovery).toBeUndefined();
    });
  });
});
