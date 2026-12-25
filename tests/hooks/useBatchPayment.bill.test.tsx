// 請求の見出し (billRef) の違う支払いを、この画面の支払いにしないこと (Circle 以外のガスレス・money-path)。
// 見出しが違っても、前の支払いの結果が分かるまで新しい支払いは始めない。bundler と EntryPoint は偽物 (tests/_helpers)。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getAddress, type Address, type Hex } from 'viem';
import { baseSepolia } from 'viem/chains';
import type { ReactNode } from 'react';
import { PIMLICO_PENDING_KEY_PREFIX, useBatchPayment } from '@/hooks/useBatchPayment';
import { billHashOf } from '@/lib/batchTransferCalls';
import { defaultDeploymentForSymbol } from '@/lib/tokens';
import { createFakeBundlerWorld, fakePimlicoClients, fakePublicClient, lostResponse, routePimlicoReceiptApi, type FakeBundlerWorld } from '../_helpers/fakePimlicoBundler';
import { mockHook } from '../_helpers/wagmiMock';

vi.mock('@/hooks/useSmartAccount', () => ({ useSmartAccount: vi.fn() }));
vi.mock('wagmi', () => ({ useAccount: vi.fn(), useWalletClient: vi.fn(() => ({ data: undefined })), usePublicClient: vi.fn(() => undefined) }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useAccount, usePublicClient } from 'wagmi';

const dep = defaultDeploymentForSymbol('usdc');
const X: Address = getAddress('0x3333333333333333333333333333333333333333');
const Y: Address = getAddress('0x4444444444444444444444444444444444444444');
const PLAIN = {
  tokenAddress: getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e') as Address,
  merchant: getAddress('0x1111111111111111111111111111111111111111') as Address,
  merchantAmount: 10_000_000n,
  saleAmount: 10_000_000n,
  feeReceiver: getAddress('0x2222222222222222222222222222222222222222') as Address,
  feeAmount: 0n,
  gasMode: 'customer' as const,
};
const A = { ...PLAIN, billRef: 'order-A' };
const B = { ...PLAIN, billRef: 'order-B' };

let world: FakeBundlerWorld;
let fake: ReturnType<typeof fakePimlicoClients>;

const connect = (address: Address) => mockHook(useAccount, { chainId: baseSepolia.id, address });
const open = () => {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
  return renderHook(() => useBatchPayment(dep), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
};
type Screen = ReturnType<typeof open>;
const unknown = (screen: Screen) => waitFor(() => {
  expect(screen.result.current.isUnknown).toBe(true);
  expect(screen.result.current.isPending).toBe(false);
});
const recheck = async (screen: Screen) => {
  screen.result.current.retryReceipt();
  await waitFor(() => expect(screen.result.current.isSuccess).toBe(true));
};
const owner = ({ result: { current } }: Screen) => ({ other: current.settledOtherIntent, same: current.settledSameContent });
const MINE = { other: false, same: false };
const OTHER = { other: true, same: false };

/** 送って、応答だけを失う。戻り値は op の hash。 */
async function sendAndLose(screen: Screen, params: typeof PLAIN & { billRef?: string }): Promise<Hex> {
  let hash: Hex = '0x';
  fake.bundlerSend.mockImplementationOnce(async ({ params: sent }) => { hash = world.accept(sent[0]); throw lostResponse(); });
  screen.result.current.mutate(params);
  await unknown(screen);
  return hash;
}
const key = () => Object.keys(window.localStorage).find((name) => name.startsWith(PIMLICO_PENDING_KEY_PREFIX))!;
type Stored = { schemaVersion: number; send?: unknown; params: Record<string, unknown> };
const stored = () => JSON.parse(window.localStorage.getItem(key())!) as Stored;
const rewrite = (change: (record: Stored) => void) => {
  const record = stored();
  change(record);
  window.localStorage.setItem(key(), JSON.stringify(record));
};

/** 口座を替えて、元に戻す。 */
const switchAccounts = (screen: Screen) => {
  for (const account of [Y, X]) { connect(account); screen.rerender(); }
};

/** 再確認しても結果が分からないまま終わる。 */
const recheckScreen = async (screen: Screen) => {
  // 照合の後、receipt を待つところまで進む。
  const waits = vi.mocked(fake.waitForUserOperationReceipt).mock.calls;
  const waited = waits.length;
  screen.result.current.retryReceipt();
  await waitFor(() => expect(waits.length).toBeGreaterThan(waited));
  await unknown(screen);
};

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  world = createFakeBundlerWorld({ chainId: baseSepolia.id });
  fake = fakePimlicoClients({ world });
  mockHook(useSmartAccount, { data: fake.data, isLoading: false, error: null });
  // 送れない口座でも、確かめる (読むだけ) ための client。
  routePimlicoReceiptApi(world);
  vi.mocked(usePublicClient).mockReturnValue(fakePublicClient(world).client as never);
  connect(X);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('見出しの違う記録', () => {
  it.each<[string, () => void]>([
    ['送れる口座', () => {}],
    ['Smart Account の無い口座', () => mockHook(useSmartAccount, { data: undefined, isLoading: false, error: null })],
    ['Circle の経路', () => mockHook(useSmartAccount, { data: { ...fake.data, provider: 'circle' } as never, isLoading: false, error: null })],
    ['送信の控えの無い記録', () => rewrite((record) => { delete record.send; })],
  ])('開いたままの画面で押しても、署名も送信もせずに止まる。確定しても、この画面の支払いにしない (%s)', async (_name, change) => {
    const b = open();
    const a = open();
    const hash = await sendAndLose(a, A);
    change();
    b.rerender();
    world.mine(hash);
    b.result.current.mutate(B);
    await unknown(b);
    expect(b.result.current.data).toBeUndefined();
    await recheck(b);
    expect(owner(b)).toEqual(OTHER);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
  });

  it.each<[string, typeof PLAIN, typeof PLAIN]>([
    ['見出しの無い支払いの記録と、見出しのある画面', PLAIN, B],
    ['見出しのある支払いの記録と、見出しの無い画面', A, PLAIN],
  ])('%s も別の支払い', async (_name, first, second) => {
    const b = open();
    const hash = await sendAndLose(open(), first);
    world.mine(hash);
    b.result.current.mutate(second);
    await unknown(b);
    await recheck(b);
    expect(owner(b)).toEqual(OTHER);
  });

  it('別の口座で試みた後に、前の支払いの口座へ戻しても、同じ内容とみなさない', async () => {
    const a = open();
    const hash = await sendAndLose(a, A);
    a.unmount();
    connect(Y);
    const b = open();
    fake.signUserOperation.mockRejectedValueOnce(new Error('User rejected'));
    b.result.current.mutate(B);
    await waitFor(() => expect(b.result.current.isError).toBe(true));
    connect(X);
    b.rerender();
    await unknown(b);
    world.mine(hash);
    await recheck(b);
    expect(owner(b)).toEqual(OTHER);
  });
});

describe('別の請求の画面では、結果を確かめるだけ', () => {
  // A の 1 本目の答えを待つ間に B が記録を持ち、その後 A が断られて記録が消える。
  async function holdThenClose() {
    const a = open();
    const b = open();
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    fake.bundlerSend.mockImplementationOnce(async () => {
      await answered;
      return { error: { code: -32500, message: "AA21 didn't pay prefund" } };
    });
    a.result.current.mutate(A);
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(1));
    b.result.current.mutate(B);
    await unknown(b);
    answer();
    await waitFor(() => expect(a.result.current.isError).toBe(true));
    expect(key()).toBeUndefined();
    return { a, b };
  }

  it('送り直さず、記録も書き換えない。読み込み直した画面では、今までどおり送り直せる', async () => {
    const b = open();
    fake.bundlerSend.mockImplementationOnce(async () => { throw lostResponse(); });
    const a = open();
    a.result.current.mutate(A);
    await unknown(a);
    b.result.current.mutate(B);
    await unknown(b);
    const before = window.localStorage.getItem(key());
    await recheckScreen(b);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(key())).toBe(before);

    const again = open();
    await unknown(again);
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      const hash = world.accept(params[0]);
      world.mine(hash);
      return { result: hash };
    });
    await recheck(again);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(1);
  });

  const undelivered = async () => { throw lostResponse(); };

  it('その請求の画面が同じ nonce で作り直した記録も、送り直さない', async () => {
    const a = open();
    const b = open();
    fake.bundlerSend.mockImplementationOnce(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    b.result.current.mutate(B);
    await unknown(b);
    fake.bundlerSend.mockImplementationOnce(async () => ({ error: { code: -32500, message: 'AA32 paymaster expired or not due' } }));
    fake.bundlerSend.mockImplementationOnce(undelivered);
    a.result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(3));
    await unknown(a);
    switchAccounts(b);
    await unknown(b);
    await recheckScreen(b);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(3);
  });

  it('同じ nonce で後から始めた、この画面自身の支払いは送り直せる', async () => {
    fake.getNonce.mockResolvedValue(7n << 64n);
    const b = open();
    fake.bundlerSend.mockImplementationOnce(undelivered);
    const a = open();
    a.result.current.mutate(A);
    await unknown(a);
    b.result.current.mutate(B);
    await unknown(b);
    window.localStorage.clear();
    switchAccounts(b);
    await waitFor(() => expect(b.result.current.isUnknown).toBe(false));
    fake.bundlerSend.mockImplementationOnce(undelivered);
    b.result.current.mutate(B);
    await unknown(b);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(2);
    fake.bundlerSend.mockImplementationOnce(undelivered);
    b.result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(3));
    await unknown(b);
  });

  it('確かめるだけの押下では、印を付けない', async () => {
    fake.bundlerSend.mockImplementationOnce(undelivered);
    const a = open();
    a.result.current.mutate(A);
    await unknown(a);
    const b = open();
    b.result.current.mutate({ ...B, recoverOnly: true });
    await unknown(b);
    fake.bundlerSend.mockImplementationOnce(undelivered);
    b.result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(2));
    await unknown(b);
  });

  it('額も違う記録は、今までどおり再確認で送り直せる', async () => {
    fake.bundlerSend.mockImplementationOnce(undelivered);
    const a = open();
    a.result.current.mutate(A);
    await unknown(a);
    const b = open();
    b.result.current.mutate({ ...B, merchantAmount: 5_000_000n });
    await unknown(b);
    fake.bundlerSend.mockImplementationOnce(undelivered);
    b.result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(2));
    await unknown(b);
  });

  it('消えた記録の支払いは、再確認で送り直さない', async () => {
    const { b } = await holdThenClose();
    await recheckScreen(b);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(key()).toBeUndefined();
  });

  it('払い直しの記録に替わっていれば、送り直さず、その記録も書き換えない', async () => {
    const { a, b } = await holdThenClose();
    const hash = await sendAndLose(a, A);
    const before = window.localStorage.getItem(key());
    await recheckScreen(b);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem(key())).toBe(before);
    world.mine(hash);
    await recheck(a);
    expect(owner(a)).toEqual(MINE);
    expect(world.mined).toHaveLength(1);
  });
});

describe('再確認を押してから動き出すまでに、記録が替わったとき', () => {
  afterEach(() => { onlineManager.setOnline(true); });

  it('記録が片づいていれば、新しい支払いを始めない', async () => {
    const a = open();
    const hash = await sendAndLose(a, A);
    const b = open();
    b.result.current.mutate(B);
    await unknown(b);
    onlineManager.setOnline(false);
    b.result.current.retryReceipt();
    window.localStorage.clear();
    switchAccounts(b);
    world.mine(hash);
    onlineManager.setOnline(true);
    await waitFor(() => expect(b.result.current.status).toBe('error'));
    // 失敗とは伝えない。Circle の確認待ちが無くなった合図 (stoppedAttempt) も出さない。
    expect(b.result.current.error).toBeNull();
    expect(b.result.current.stoppedAttempt).toBeNull();
    expect(b.result.current.isUnknown).toBe(false);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
  });

  it('この画面の請求の記録に替わっていれば、次の再確認で送り直せる', async () => {
    const lost = async () => { throw lostResponse(); };
    fake.bundlerSend.mockImplementationOnce(lost);
    const first = open();
    first.result.current.mutate(B);
    await unknown(first);
    const mine = window.localStorage.getItem(key())!;
    window.localStorage.clear();

    const b = open();
    await sendAndLose(open(), A);
    b.result.current.mutate(B);
    await unknown(b);
    onlineManager.setOnline(false);
    b.result.current.retryReceipt();
    window.localStorage.setItem(key(), mine);
    switchAccounts(b);
    onlineManager.setOnline(true);
    await waitFor(() => expect(b.result.current.isPaused).toBe(false));
    await unknown(b);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(2);
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      const hash = world.accept(params[0]);
      world.mine(hash);
      return { result: hash };
    });
    await recheck(b);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(3);
    expect(owner(b)).toEqual(MINE);
  });

  it('別の請求の印は、口座を替えて別の記録を見つけた後も残る', async () => {
    const b = open();
    const a = open();
    fake.bundlerSend.mockImplementationOnce(async () => { throw lostResponse(); });
    a.result.current.mutate(A);
    await unknown(a);
    b.result.current.mutate(B);
    await unknown(b);
    const first = key();
    const record = JSON.parse(window.localStorage.getItem(first)!) as Stored & { customer: string; send: { nonceKey: string } };
    record.customer = Y.toLowerCase();
    record.send.nonceKey = String(BigInt(record.send.nonceKey) + 1n);
    window.localStorage.setItem(first.replace(X.toLowerCase(), Y.toLowerCase()), JSON.stringify(record));
    connect(Y);
    b.rerender();
    await unknown(b);
    b.result.current.mutate(B);
    await waitFor(() => expect(b.result.current.isPending).toBe(false));
    connect(X);
    b.rerender();
    await unknown(b);
    await recheckScreen(b);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
  });
});

describe('同じ見出しの記録', () => {
  it('送り直し・作り直しの後も見出しの hash が残り、この画面の支払いとして確定する', async () => {
    const screen = open();
    const hash = await sendAndLose(screen, A);
    // 送り直しは断られ、同じ nonce の作り直しは答えが失われる。
    fake.bundlerSend.mockImplementationOnce(async () => ({ error: { code: -32500, message: 'AA32 paymaster expired or not due' } }));
    fake.bundlerSend.mockImplementationOnce(async () => { throw lostResponse(); });
    screen.result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(3));
    await unknown(screen);
    expect(stored().params.billHash).toBe(billHashOf(A));
    world.mine(hash);
    await recheck(screen);
    expect(owner(screen)).toEqual(MINE);
  });


  it('別のタブが送った同じ請求は、今までどおりこの画面の支払いとして受け取る', async () => {
    const second = open();
    const hash = await sendAndLose(open(), A);
    world.mine(hash);
    second.result.current.mutate(A);
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true));
    expect(owner(second)).toEqual(MINE);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
  });

  it.each(['order-A', ' A ', '\n商品', '0x1'])('自分が送った支払いは、再確認でこの画面の支払いとして確定する (%j)', async (billRef) => {
    const screen = open();
    const hash = await sendAndLose(screen, { ...PLAIN, billRef });
    world.mine(hash);
    await recheck(screen);
    expect(owner(screen)).toEqual(MINE);
  });

  it('口座だけが違うときは、今までどおり同じ内容と分かる', async () => {
    const a = open();
    const hash = await sendAndLose(a, A);
    a.unmount();
    connect(Y);
    const again = open();
    fake.signUserOperation.mockRejectedValueOnce(new Error('User rejected'));
    again.result.current.mutate(A);
    await waitFor(() => expect(again.result.current.isError).toBe(true));
    connect(X);
    again.rerender();
    await unknown(again);
    world.mine(hash);
    await recheck(again);
    expect(owner(again)).toEqual({ other: true, same: true });
  });
});

describe('保存する形', () => {
  it('文字列の "null" が入った記録を、見出しの無い画面の支払いにしない', async () => {
    const screen = open();
    const hash = await sendAndLose(screen, PLAIN);
    screen.unmount();
    rewrite((record) => { record.params.billHash = 'null'; });
    const again = open();
    await unknown(again);
    again.result.current.mutate(PLAIN);
    await waitFor(() => expect(again.result.current.isPending).toBe(false));
    world.mine(hash);
    await recheck(again);
    expect(owner(again)).toEqual(OTHER);
  });

  it('見出しは hash だけを残し、版と送金の中身の hash は変えない', async () => {
    await sendAndLose(open(), { ...PLAIN, billRef: 'R-1\n秘密の商品' });
    const withBill = stored() as Stored & { callFingerprint: string };
    expect(JSON.stringify(withBill)).not.toMatch(/R-1|秘密/);
    expect(withBill.params.billHash).toBe(billHashOf({ billRef: 'R-1\n秘密の商品' }));
    expect(withBill.schemaVersion).toBe(1);
    window.localStorage.clear();
    await sendAndLose(open(), PLAIN);
    const plain = stored() as Stored & { callFingerprint: string };
    expect(plain.callFingerprint).toBe(withBill.callFingerprint);
    // この欄を足す前の版が、同じ送金に付けていた値。
    expect(plain.callFingerprint).toBe('0x29ff182ea0d09b73b852bf0951b0819ebb144aee6a462096a8a9501f5a1684c7');
    expect(plain.params).not.toHaveProperty('billHash');
  });

  it.each([undefined, 1, null, '', '0x12', 'order-A'])('見出しの hash が無い・崩れた記録 (%j) も捨てずに、再確認で確定できる', async (billHash) => {
    const hash = await sendAndLose(open(), A);
    rewrite((record) => { record.params.billHash = billHash; });
    const restored = open();
    await unknown(restored);
    world.mine(hash);
    await recheck(restored);
    expect(restored.result.current.data?.userOpHash).toBe(hash);
  });

  it('見出しの hash の作り方は変えない (記録に残っている)', () => {
    expect(billHashOf({ billRef: 'order-A' })).toBe('0xf0ebf8553f7ea5eb068244d830306be115624c08073fb713c48aa731afe5aee0');
    expect(billHashOf({ billRef: '\n商品' })).toBe('0xfde9275f2abad98792abe1a4c6d59243670459a1f453d5fae3a6705b13128c6f');
    expect(billHashOf({ billRef: ' \n ' })).toBeNull();
    expect(billHashOf({})).toBeNull();
    // 16 進に見える番号も、文字として扱う。
    expect(billHashOf({ billRef: '0x1' })).not.toBe(billHashOf({ billRef: '0x01' }));
  });
});
