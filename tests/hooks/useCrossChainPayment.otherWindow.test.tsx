// 同じ請求の別チェーン払いを、2 つの画面で同時に進めさせないこと。
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { pad, type Address, type Hex } from 'viem';
import { useCrossChainPayment } from '@/hooks/useCrossChainPayment';
import { env } from '@/lib/env';
import { readAllCrossChainBalances } from '@/lib/crossChain/balance';
import { executeCctpTransfer, executeGatewayTransfer, CrossChainBurnUnresolvedError, type CctpResumeState, type ExecuteCctpTransferArgs, type GatewayResumeState } from '@/lib/crossChain/execute';
import { acceptForwardQuote } from '@/lib/crossChain/cctp';
import { clearResumeState, loadResumeState, saveResumeStateStrict, type ResumeSessionKey } from '@/lib/crossChain/resumeStore';
import { gatewayAttestation, gatewaySpec } from '../fixtures/gateway';
import fees from '../fixtures/cctp/arc-forwarding/fees-6-to-26-sandbox.json';
import { fakeLocks, installLocks } from '../_helpers/fakeLocks';

const account = '0x1111111111111111111111111111111111111111' as Address;
const recipient = '0x2222222222222222222222222222222222222222' as Address;
const hash = `0x${'ab'.repeat(32)}` as Hex;
const client = vi.hoisted(() => ({ chain: { id: 80002 }, getBlockNumber: vi.fn(), getTransactionReceipt: vi.fn() }));
vi.mock('wagmi', () => ({ useAccount: () => ({ address: account }), useWalletClient: () => ({ data: { chain: { id: 80002 } } }),
  usePublicClient: () => client, useSwitchChain: () => ({ switchChainAsync: vi.fn() }) }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/crossChain/balance', async (actual) => ({ ...await actual<object>(), readAllCrossChainBalances: vi.fn() }));
vi.mock('@/lib/crossChain/cctp', async (actual) => ({ ...await actual<object>(), fetchCctpBurnFees: vi.fn(async () => fees[0]) }));
vi.mock('@/lib/crossChain/execute', async (actual) => ({ ...await actual<object>(), executeCctpTransfer: vi.fn(), executeGatewayTransfer: vi.fn() }));

const args = { targetChainId: 80002, requiredAtomic: 1_000_000n, recipient, feeReceiver: account };
const key: ResumeSessionKey = { account, kind: 'cctp-v2', sourceChainId: 84532, destChainId: 80002, recipient, valueAtomic: 1_000_000n, feeAtomic: 0n };
const marker = (at: number, destinationDomain = 7) => ({ v: 1 as const, chainId: 84532, amount: '1000000', destinationDomain,
  depositor: account, burnToken: account, mintRecipient: recipient, block: '100', at, nonceLatest: 1, noncePending: 1 });
const attestation = gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(account), sourceSigner: pad(account), destinationRecipient: pad(recipient) });
const DONE = { path: 'cctp-v2', sourceChainId: 84532, destChainId: 80002, burnTxHash: hash, mintTxHash: hash } as never;

let qc: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
let locks: ReturnType<typeof fakeLocks>;
beforeEach(() => {
  localStorage.clear();
  vi.mocked(executeCctpTransfer).mockReset();
  vi.mocked(executeGatewayTransfer).mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(env, 'enableUsdcArc', 'get').mockReturnValue(true);
  vi.spyOn(env, 'enableUsdcArcCrossChain', 'get').mockReturnValue(true);
  vi.mocked(readAllCrossChainBalances).mockResolvedValue({ wallet: [{ target: { chainId: 84532, domain: 6, isTestnet: true, role: 'merchant-and-buyer' },
    balance: 3_000_000n, status: 'ok' }], gateway: { status: 'ok', perDomain: new Map(), total: 0n }, gatewayReadyDomains: new Set() } as never);
  locks = fakeLocks();
  installLocks(locks);
});
afterEach(() => { installLocks(undefined); qc.clear(); localStorage.clear(); vi.restoreAllMocks(); });

async function open(over: Partial<Parameters<typeof useCrossChainPayment>[0]> = {}) {
  const onAttemptStart = vi.fn();
  const { result } = renderHook(() => useCrossChainPayment({ ...args, onAttemptStart, ...over }), { wrapper });
  await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
  const pay = () => result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!);
  return { result, pay, onAttemptStart };
}
// 別のタブがこの請求を進めている (名前は、この画面が使う名前をそのまま持たせる)。
function otherTabHolds() {
  const { request } = locks;
  locks.request = function (name, options, callback) { locks.held.add(name); return request.call(this, name, options, callback) as never; };
}

it('片方がウォレットの承認を待つ間は、もう片方は送金せず、先の画面が終わった後も読み込み直すまで送らない', async () => {
  let finish!: (v: never) => void;
  vi.mocked(executeCctpTransfer).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const [a, b] = [await open(), await open()];
  let running!: Promise<unknown>;
  act(() => { running = a.pay(); });
  expect(a.result.current.isExecuting).toBe(true); // 排他を取る前から、親の直接の支払いを閉じる
  await waitFor(() => expect(executeCctpTransfer).toHaveBeenCalledOnce());
  await act(async () => { expect(await b.pay()).toBeNull(); });
  expect(b.result.current).toMatchObject({ inOtherWindow: true, isCommitted: true, isExecuting: false, error: undefined, result: undefined });
  expect(b.onAttemptStart).not.toHaveBeenCalled();
  expect(a.onAttemptStart).toHaveBeenCalledExactlyOnceWith(1_000_000n);
  expect(a.result.current).toMatchObject({ inOtherWindow: false, isExecuting: true });
  await act(async () => { finish(DONE); await running; });
  expect(a.result.current).toMatchObject({ result: DONE, isExecuting: false });
  await act(async () => { expect(await b.pay()).toBeNull(); });
  expect(executeCctpTransfer).toHaveBeenCalledOnce();
});

it('額の違う請求は、同時に進められる', async () => {
  let finish!: () => void;
  vi.mocked(executeCctpTransfer).mockReturnValue(new Promise((resolve) => { finish = () => resolve(DONE); }));
  const [a, b] = [await open(), await open({ requiredAtomic: 2_000_000n })];
  let running!: Promise<unknown>;
  act(() => { running = a.pay(); });
  await waitFor(() => expect(executeCctpTransfer).toHaveBeenCalledOnce());
  await act(async () => { vi.mocked(executeCctpTransfer).mockResolvedValue(DONE); expect(await b.pay()).toEqual(DONE); });
  expect(b.result.current.inOtherWindow).toBe(false);
  await act(async () => { finish(); await running; });
});

it('ウォレットで断ったら排他を外し、同じ画面でもう一度払える', async () => {
  vi.mocked(executeCctpTransfer).mockRejectedValueOnce(new Error('User rejected')).mockResolvedValueOnce(DONE);
  const a = await open();
  await act(async () => { await expect(a.pay()).rejects.toThrow('User rejected'); });
  expect(executeCctpTransfer).toHaveBeenCalledOnce();
  expect(a.result.current).toMatchObject({ isExecuting: false, inOtherWindow: false });
  await act(async () => { await a.pay(); });
  expect(a.result.current.result).toEqual(DONE);
});

it('別のタブが進めている間は、取引 ID の採用で記録を変えない', async () => {
  const state: CctpResumeState = { burnIntent: marker(1) };
  saveResumeStateStrict(key, state);
  vi.mocked(executeCctpTransfer).mockRejectedValueOnce(new CrossChainBurnUnresolvedError({ kind: 'wait', slot: 'merchant', row: 4,
    reburnable: false, sourceChainId: 84532, depositor: account } as never));
  const a = await open();
  await act(async () => { await a.pay().catch(() => undefined); });
  expect(a.result.current.burnUnresolved).toBeDefined();
  const before = a.result.current.error;
  otherTabHolds();
  await act(async () => { expect(await a.result.current.adoptBurnTxHash(hash)).toEqual({ ok: false, reason: 'unavailable' }); });
  expect(client.getTransactionReceipt).not.toHaveBeenCalled();
  expect(loadResumeState(key)).toEqual(state);
  expect(a.result.current).toMatchObject({ inOtherWindow: true, error: before });
  expect(a.result.current.burnUnresolved).toBeDefined();
});

it('取引 ID を確かめている間は、支払いを始めた扱いにしない', async () => {
  saveResumeStateStrict(key, { burnIntent: marker(1) });
  vi.mocked(executeCctpTransfer).mockRejectedValueOnce(new CrossChainBurnUnresolvedError({ kind: 'wait', slot: 'merchant', row: 4,
    reburnable: false, sourceChainId: 84532, depositor: account } as never));
  const a = await open();
  await act(async () => { await a.pay().catch(() => undefined); });
  expect(a.onAttemptStart).toHaveBeenCalledOnce();
  let fail!: () => void;
  client.getTransactionReceipt.mockReset().mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error('rpc')); }));
  let adopting!: Promise<unknown>;
  act(() => { adopting = a.result.current.adoptBurnTxHash(hash); });
  await waitFor(() => expect(client.getTransactionReceipt).toHaveBeenCalledOnce());
  const executing = a.result.current.isExecuting;
  await act(async () => { fail(); await adopting; });
  expect(executing).toBe(false);
  expect(a.onAttemptStart).toHaveBeenCalledOnce();
});

it('別のタブが進めている間は、Arc の再確認を始めない', async () => {
  const acceptedQuote = acceptForwardQuote({ sourceChainId: 84532, destChainId: 5042002, sourceDomain: 6, destDomain: 26, recipient, valueAtomic: '1000000' }, fees[0]);
  saveResumeStateStrict({ ...key, destChainId: 5042002 }, { burnTxHash: hash, burnIntent: { ...marker(1, 26), amount: acceptedQuote.grossAtomic },
    forward: { state: 'awaiting-forward', scanFromBlock: '100', acceptedQuote } });
  const { result } = renderHook(() => useCrossChainPayment({ ...args, targetChainId: 5042002 }), { wrapper });
  await waitFor(() => expect(result.current.pendingRecovery?.kind).toBe('pending'));
  otherTabHolds();
  await act(async () => { await result.current.recheckForward(); });
  expect(executeCctpTransfer).not.toHaveBeenCalled();
  expect(result.current.inOtherWindow).toBe(true);
});

it('別のタブが進めている間は、Gateway の再確認を始めない', async () => {
  saveResumeStateStrict({ ...key, kind: 'gateway' }, { merchantAttestation: attestation });
  const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
  await waitFor(() => expect(result.current.gatewayRecovery?.kind).toBe('pending'));
  otherTabHolds();
  await act(async () => { await result.current.recheckGateway(); });
  expect(executeGatewayTransfer).not.toHaveBeenCalled();
  expect(result.current).toMatchObject({ inOtherWindow: true, recordMissing: false });
});

// 排他を使えないブラウザで、実行中に別のタブが記録を書いた場合の最低線。
it.each([
  ['approve の記録を書くとき', (a: ExecuteCctpTransferArgs) => a.onStep!({ approveTxHash: hash })],
  ['burn の印を書くとき', (a: ExecuteCctpTransferArgs) => a.commitBurnIntent(marker(2), 'merchant')],
])('排他を使えなくても、%s別のタブの印があれば、消さずに止める', async (_name, step) => {
  installLocks(undefined);
  const other: CctpResumeState = { burnIntent: marker(1) };
  const a = await open();
  vi.mocked(executeCctpTransfer).mockImplementation(async (x) => { saveResumeStateStrict(key, other); step(x); return DONE; });
  await act(async () => { await expect(a.pay()).rejects.toThrow('新しい送金をしません'); });
  expect(loadResumeState(key)).toEqual(other);
  expect(a.result.current).toMatchObject({ inOtherWindow: true, isCommitted: true });
});

it.each([
  ['別の送金元で送っていれば', () => saveResumeStateStrict({ ...key, sourceChainId: 11155111 }, { burnTxHash: hash })],
  ['Gateway の認可を始めていれば', () => saveResumeStateStrict({ ...key, kind: 'gateway', sourceChainId: 11155111 }, { merchantAttestation: attestation })],
  ['同じ送金元の続きを終えて記録を消していれば', () => localStorage.clear()],
])('排他を使えなくても、burn の印を書くとき、別のタブが%s止め、相手の記録が消えた後も送らない', async (_name, other) => {
  installLocks(undefined);
  const a = await open();
  const sent = vi.fn();
  vi.mocked(executeCctpTransfer).mockImplementation(async (x) => {
    x.onStep!({ approveTxHash: hash });
    other();
    x.commitBurnIntent(marker(2), 'merchant');
    sent();
    return DONE;
  });
  await act(async () => { await expect(a.pay()).rejects.toThrow('新しい送金をしません'); });
  expect((loadResumeState(key) as CctpResumeState | undefined)?.burnIntent).toBeUndefined();
  localStorage.clear();
  saveResumeStateStrict(key, { approveTxHash: hash });
  await act(async () => { expect(await a.pay()).toBeNull(); });
  expect(sent).not.toHaveBeenCalled();
  expect(a.result.current).toMatchObject({ inOtherWindow: true, isCommitted: true });
});

it.each([
  ['始める前からあった記録', { approveTxHash: hash }, () => undefined],
  ['この画面が書いた印の記録', undefined, (x: ExecuteCctpTransferArgs) => x.commitBurnIntent(marker(2), 'merchant')],
])('排他を使えなくても、%sが実行中に消えていれば、burn の印を書かずに止める', async (_name, before, first) => {
  installLocks(undefined);
  if (before) saveResumeStateStrict(key, before);
  const a = await open();
  const sent = vi.fn();
  vi.mocked(executeCctpTransfer).mockImplementation(async (x) => {
    first(x);
    clearResumeState(key);
    x.commitBurnIntent(marker(3), 'merchant');
    sent();
    return DONE;
  });
  await act(async () => { await expect(a.pay()).rejects.toThrow('新しい送金をしません'); });
  expect(sent).not.toHaveBeenCalled();
  expect(loadResumeState(key)).toBeUndefined();
});

it.each([
  ['CCTP で送っていれば', () => saveResumeStateStrict({ ...key, sourceChainId: 11155111 }, { burnTxHash: hash }), true],
  ['別の送金元の Gateway の認可を始めていれば', () => saveResumeStateStrict({ ...key, kind: 'gateway', sourceChainId: 11155111 }, { merchantAttestation: attestation }), true],
  ['何もしていなければ (進める)', () => undefined, false],
])('排他を使えなくても、Gateway の署名の直前に、別のタブが%s', async (_name, other, stopped) => {
  installLocks(undefined);
  vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
  const { result } = await open();
  const sign = vi.fn();
  vi.mocked(executeGatewayTransfer).mockImplementation(async (x) => {
    other();
    x.onStep!(authorized('01', 'unknown'), {});
    sign();
    return DONE;
  });
  const option = { ...result.current.pathOptions[0], key: 'gateway-6', kind: 'gateway' } as never;
  await act(async () => { await result.current.executeOption(option).catch(() => undefined); });
  expect(executeGatewayTransfer).toHaveBeenCalledOnce();
  expect(sign).toHaveBeenCalledTimes(stopped ? 0 : 1);
  expect(result.current.inOtherWindow).toBe(stopped);
});

it('排他を使えなくても、approve を待つ間に別のタブが別の送金元で送っていれば、その記録が消える前に止める', async () => {
  installLocks(undefined);
  const a = await open();
  const sent = vi.fn();
  vi.mocked(executeCctpTransfer).mockImplementation(async (x) => {
    const other = { ...key, sourceChainId: 11155111 };
    saveResumeStateStrict(other, { burnTxHash: hash });
    x.onStep!({ approveTxHash: hash });
    clearResumeState(other); // 印を作る RPC を待つ間に、別のタブが完了した
    x.commitBurnIntent(marker(2), 'merchant');
    sent();
    return DONE;
  });
  await act(async () => { await expect(a.pay()).rejects.toThrow('新しい送金をしません'); });
  expect(sent).not.toHaveBeenCalled();
  expect(a.result.current.inOtherWindow).toBe(true);
});

it('burn の前に記録を読めなくなったら、また読めるようになっても、読み込み直すまで送らない', async () => {
  const a = await open();
  const sent = vi.fn();
  vi.mocked(executeCctpTransfer).mockImplementation(async (x) => {
    x.onStep!({ approveTxHash: hash });
    const denied = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    try { x.commitBurnIntent(marker(2), 'merchant'); } finally { denied.mockRestore(); }
    sent();
    return DONE;
  });
  await act(async () => { await expect(a.pay()).rejects.toThrow('新しい送金をしません'); });
  await act(async () => { expect(await a.pay()).toBeNull(); });
  expect(sent).not.toHaveBeenCalled();
  expect(a.result.current).toMatchObject({ inOtherWindow: true, isCommitted: true });
});

const other: ResumeSessionKey = { ...key, kind: 'gateway', sourceChainId: 11155111 };
const authorized = (byte: string, status = 'replaceable') => ({ merchant: { attempts: [{ transferSpecHash: `0x${byte.repeat(32)}`, status,
  spec: { value: '1000000' }, txHashes: [], observations: [] }] } }) as unknown as GatewayResumeState;
// 2 つの送金元の認可を確かめて、どちらも解除できると分かった画面。
async function openReleasable() {
  vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
  saveResumeStateStrict({ ...key, kind: 'gateway' }, authorized('01'));
  saveResumeStateStrict(other, authorized('02'));
  const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
  await waitFor(() => expect(result.current.gatewayRecovery?.entries).toHaveLength(2));
  vi.mocked(executeGatewayTransfer).mockImplementation(async (x) => {
    x.onStep!(authorized(x.sourceChainId === 84532 ? '01' : '02'));
    throw new Error('replaceable');
  });
  for (const source of [84532, 11155111]) await act(async () => { await result.current.recheckGateway(undefined, source, true); });
  expect(result.current.isCommitted).toBe(false);
  return result;
}

it.each([
  ['認可を替えていたら', () => saveResumeStateStrict(other, authorized('03'))], // 状態は同じで、認可だけが別
  ['支払いを終えて記録を消していたら', () => clearResumeState(other)],
])('確かめた後に別の画面が別の送金元の%s、再確認も置き換えも始めず、読み込み直しを案内する', async (_name, change) => {
  const result = await openReleasable();
  vi.mocked(executeGatewayTransfer).mockReset();
  change();
  await act(async () => { await result.current.recheckGateway({ merchant: `0x${'01'.repeat(32)}` }, 84532, true); });
  expect(executeGatewayTransfer).not.toHaveBeenCalled();
  expect(result.current).toMatchObject({ inOtherWindow: true, isCommitted: true });
});

it('まだ確かめていない別の送金元が残っていれば、置き換えずに確かめるだけにする', async () => {
  vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
  saveResumeStateStrict({ ...key, kind: 'gateway' }, authorized('01'));
  saveResumeStateStrict(other, authorized('02'));
  const { result } = renderHook(() => useCrossChainPayment(args), { wrapper });
  await waitFor(() => expect(result.current.gatewayRecovery?.entries).toHaveLength(2));
  vi.mocked(executeGatewayTransfer).mockImplementation(async (x) => { x.onStep!(authorized('01')); throw new Error('replaceable'); });
  await act(async () => { await result.current.recheckGateway({ merchant: `0x${'01'.repeat(32)}` }, 84532, true); });
  expect(executeGatewayTransfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recheckOnly: true }));
  expect(result.current).toMatchObject({ inOtherWindow: false, isCommitted: true });
});

it.each([
  ['認可を替えていたら', () => saveResumeStateStrict(other, authorized('03'))],
  ['支払いを終えて記録を消していたら', () => clearResumeState(other)],
  ['記録を読めなくしていたら', () => localStorage.setItem(`openpay.xchain.resume.gateway:421614:80002:${account}:${recipient}:1000000:0`, '{broken')],
])('再確認の途中で、別の画面が別の送金元の%s、その記録が消えた後も、読み込み直すまで署名も親の支払いもさせない', async (_name, change) => {
  const result = await openReleasable();
  const signed = vi.fn();
  vi.mocked(executeGatewayTransfer).mockReset().mockImplementation(async (x) => {
    change();
    x.onStep!(authorized('01'));
    signed();
    return DONE;
  });
  await act(async () => { await result.current.recheckGateway(undefined, 84532); });
  expect(result.current).toMatchObject({ inOtherWindow: true, isCommitted: true });
  expect(signed).not.toHaveBeenCalled(); // 気づいた実行も、そこで終わる
  // 記録が元どおりに見えるようになっても (この送金元の記録も残っていても)、もう始めない。
  localStorage.clear();
  saveResumeStateStrict({ ...key, kind: 'gateway' }, authorized('01'));
  saveResumeStateStrict(other, authorized('02'));
  await act(async () => { await result.current.recheckGateway({ merchant: `0x${'01'.repeat(32)}` }, 84532, true); });
  expect(executeGatewayTransfer).toHaveBeenCalledOnce();
  expect(result.current.isCommitted).toBe(true);
});

it('送った後に別の送金元の記録が変わっても、済んだ送金の結果を残す', async () => {
  const result = await openReleasable();
  vi.mocked(executeGatewayTransfer).mockReset().mockImplementation(async (x) => {
    x.onStep!(authorized('04', 'unknown'), authorized('01'));
    saveResumeStateStrict(other, authorized('03'));
    x.onStep!(authorized('04', 'awaiting-finality'));
    return DONE;
  });
  await act(async () => { await result.current.recheckGateway({ merchant: `0x${'01'.repeat(32)}` }, 84532, true); });
  expect(result.current).toMatchObject({ result: DONE, inOtherWindow: false, isCommitted: true });
});

it.each([
  ['置き換えていれば止める', authorized('03')], ['完了して消していれば止める', 'gone'], ['変えていなければ進める', undefined],
] as const)('排他を使えなくても、Gateway の署名の直前に、解除できると確かめた別の送金元の認可を別のタブが%s', async (_name, replaced) => {
  installLocks(undefined);
  const result = await openReleasable();
  const sign = vi.fn();
  vi.mocked(executeGatewayTransfer).mockImplementation(async (x) => {
    expect(x.recheckOnly).toBe(false);
    if (replaced === 'gone') clearResumeState(other); else if (replaced) saveResumeStateStrict(other, replaced); // 状態は同じで、認可だけが別
    x.onStep!(authorized('04', 'unknown'), authorized('01'));
    sign();
    return DONE;
  });
  await act(async () => { await result.current.recheckGateway({ merchant: `0x${'01'.repeat(32)}` }, 84532, true); });
  expect(sign).toHaveBeenCalledTimes(replaced ? 0 : 1);
  expect(result.current.inOtherWindow).toBe(!!replaced);
});

it.each([
  ['Gateway の署名の直前に', 'gateway', (x: ExecuteCctpTransferArgs) => (x.onStep as (...a: unknown[]) => void)({}, {})],
  ['CCTP の burn の印を書く直前に', 'cctp-v2', (x: ExecuteCctpTransferArgs) => x.commitBurnIntent(marker(2), 'merchant')],
] as const)('%s Gateway の記録を読めなくなったら、送らずに、親の支払いも塞ぐ', async (_name, kind, step) => {
  vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
  const a = await open();
  const sent = vi.fn();
  const run = async (x: unknown) => {
    localStorage.setItem(`openpay.xchain.resume.gateway:11155111:80002:${account}:${recipient}:1000000:0`, '{broken');
    step(x as ExecuteCctpTransferArgs);
    sent();
    return DONE;
  };
  vi.mocked(executeCctpTransfer).mockImplementation(run);
  vi.mocked(executeGatewayTransfer).mockImplementation(run);
  const option = { ...a.result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!, kind } as never;
  await act(async () => { await a.result.current.executeOption(option).catch(() => undefined); });
  expect(sent).not.toHaveBeenCalled();
  expect(a.result.current).toMatchObject({ inOtherWindow: true, isCommitted: true });
});

it('自分で書いた approve・印・hash の記録では止まらない', async () => {
  installLocks(undefined);
  const a = await open();
  vi.mocked(executeCctpTransfer).mockImplementation(async (x) => {
    x.onStep!({ approveTxHash: hash });
    x.commitBurnIntent(marker(2), 'merchant');
    x.onStep!({ approveTxHash: hash, burnIntent: marker(2), burnTxHash: hash });
    return DONE;
  });
  await act(async () => { await a.pay(); });
  expect(a.result.current).toMatchObject({ result: DONE, inOtherWindow: false });
});

it('支払い・取引 ID の採用・再確認は、同じ請求なら同じ名前で排他する', async () => {
  saveResumeStateStrict(key, { burnIntent: marker(1) });
  vi.mocked(executeCctpTransfer).mockRejectedValue(new CrossChainBurnUnresolvedError({ kind: 'wait', slot: 'merchant', row: 4,
    reburnable: false, sourceChainId: 84532, depositor: account } as never));
  const a = await open();
  await act(async () => { await a.pay().catch(() => undefined); });
  await act(async () => { await a.result.current.adoptBurnTxHash(hash); });
  localStorage.clear();
  saveResumeStateStrict({ ...key, kind: 'gateway' }, { merchantAttestation: attestation });
  vi.mocked(executeGatewayTransfer).mockResolvedValue(DONE);
  const b = renderHook(() => useCrossChainPayment(args), { wrapper });
  await waitFor(() => expect(b.result.current.gatewayRecovery?.kind).toBe('pending'));
  await act(async () => { await b.result.current.recheckGateway(); });
  expect(locks.names).toHaveLength(3);
  expect(new Set(locks.names).size).toBe(1);
});

it('排他を待つ間に請求の内容が変わっても、押した時点の内容で始まりを知らせる', async () => {
  vi.mocked(executeCctpTransfer).mockResolvedValue(DONE);
  const [pressed, later] = [vi.fn(), vi.fn()];
  const { result, rerender } = renderHook(({ cb }) => useCrossChainPayment({ ...args, onAttemptStart: cb }), { wrapper, initialProps: { cb: pressed } });
  await waitFor(() => expect(result.current.pathOptions.some((o) => o.kind === 'cctp-v2')).toBe(true));
  let running!: Promise<unknown>;
  act(() => { running = result.current.executeOption(result.current.pathOptions.find((o) => o.kind === 'cctp-v2')!); });
  rerender({ cb: later });
  await act(async () => { await running; });
  expect(pressed).toHaveBeenCalledOnce();
  expect(later).not.toHaveBeenCalled();
});
