import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager, onlineManager, useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { polygon } from 'viem/chains';
import type { UseQueryOptions } from '@tanstack/react-query';
import type { TokenDeployment } from '@/lib/tokens';

const A = '0x1111111111111111111111111111111111111111';
const B = '0x3333333333333333333333333333333333333333';
const wallet = vi.hoisted(() => ({ address: undefined as string | undefined }));
const readBalance = vi.hoisted(() => vi.fn<(address: string) => Promise<bigint>>());
// 残高の読み取りの状態 (読み込み中・再試行・一時停止) は、本物の TanStack Query に作らせる。
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: wallet.address, isConnected: !!wallet.address, chainId: 137 }),
  useReadContract: ({ address, chainId, args, query }: { address: string; chainId: number; args?: [string]; query: Omit<UseQueryOptions<bigint>, 'queryKey' | 'queryFn'> }) =>
    useQuery({ queryKey: ['balance', chainId, address, args?.[0]], queryFn: () => readBalance(args![0]), ...query }),
}));
vi.mock('@/hooks/useAutoSwitchChain', () => ({ useAutoSwitchChain: vi.fn() }));

import { useErc20BalanceAndChain } from '@/hooks/useErc20BalanceAndChain';

const deployment = {
  symbol: 'jpyc',
  address: '0x2222222222222222222222222222222222222222',
  chainId: 137,
} as unknown as TokenDeployment;
const never = () => new Promise<bigint>(() => {});

function setup(retry: number | false = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 1_000, gcTime: 0 } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(({ token }) => useErc20BalanceAndChain(token, polygon, 100n), {
    wrapper,
    initialProps: { token: deployment },
  });
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('useErc20BalanceAndChain の balanceLoading', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    wallet.address = A;
    readBalance.mockImplementation(never);
  });
  afterEach(() => {
    act(() => onlineManager.setOnline(true));
    vi.useRealTimers();
  });

  it('残高が届くまで待つ', async () => {
    readBalance.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(40n), 300)));
    const { result } = setup();
    expect(result.current.balanceLoading).toBe(true);
    await pass(400);
    expect(result.current).toMatchObject({ balance: 40n, balanceLoading: false, insufficientBalance: true });
  });

  it('読めなかったら待たない (残高が分からないまま支払える)', async () => {
    readBalance.mockRejectedValue(new Error('rpc'));
    const { result } = setup();
    await pass(10);
    expect(result.current).toMatchObject({ balanceLoading: false, insufficientBalance: false });
  });

  it('未接続なら待たない', () => {
    wallet.address = undefined;
    expect(setup().result.current.balanceLoading).toBe(false);
  });

  it('返事が無くても 5 秒で待つのをやめ、後から届いた残高不足では止める', async () => {
    readBalance.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(40n), 7_000)));
    const { result } = setup();
    await pass(4_999);
    expect(result.current.balanceLoading).toBe(true);
    await pass(1);
    expect(result.current).toMatchObject({ balanceLoading: false, insufficientBalance: false });
    await pass(2_100);
    expect(result.current.insufficientBalance).toBe(true);
  });

  it('再試行の途中で通信が切れても、待つのは通しで 5 秒', async () => {
    readBalance.mockRejectedValueOnce(new Error('rpc'));
    const { result } = setup(3);
    await pass(500);
    act(() => onlineManager.setOnline(false));
    await pass(2_000);
    expect(result.current.balanceLoading).toBe(true);
    await pass(2_500);
    expect(result.current.balanceLoading).toBe(false);
    act(() => onlineManager.setOnline(true));
    await pass(100);
    expect(result.current.balanceLoading).toBe(false);
  });

  it('読めなかった後の読み直しでは、もう一度待たせない', async () => {
    readBalance.mockRejectedValueOnce(new Error('rpc'));
    const { result } = setup();
    await pass(10);
    expect(result.current.balanceLoading).toBe(false);
    act(() => onlineManager.setOnline(false));
    act(() => onlineManager.setOnline(true));
    await pass(10);
    expect(readBalance).toHaveBeenCalledTimes(2);
    expect(result.current.balanceLoading).toBe(false);
  });

  it('待っている途中で口座を替えたら、替えた時点から 5 秒待つ', async () => {
    const { result, rerender } = setup();
    await pass(4_999);
    wallet.address = B;
    rerender({ token: deployment });
    await pass(4_999);
    expect(result.current.balanceLoading).toBe(true);
    await pass(1);
    expect(result.current.balanceLoading).toBe(false);
  });

  it('待っている途中で別の口座へ替えて戻ったら、戻った時点から 5 秒待つ', async () => {
    const { result, rerender } = setup();
    await pass(4_000);
    wallet.address = B;
    rerender({ token: deployment });
    await pass(500);
    wallet.address = A;
    rerender({ token: deployment });
    // 最初の A の期限 (5 秒) を過ぎた所。その timer が残っていれば、ここで待ちが終わってしまう。
    await pass(1_000);
    expect(result.current.balanceLoading).toBe(true);
    await pass(3_999);
    expect(result.current.balanceLoading).toBe(true);
    await pass(1);
    expect(result.current.balanceLoading).toBe(false);
  });

  it.each([
    ['トークン', { address: '0x4444444444444444444444444444444444444444' as const }],
    ['チェーン (JPYC はどのチェーンでも同じアドレス)', { chainId: 8217 }],
  ])('待ち切った後で%sが変わったら待ち直す', async (_name, change) => {
    const { result, rerender } = setup();
    await pass(5_000);
    expect(result.current.balanceLoading).toBe(false);
    rerender({ token: { ...deployment, ...change } });
    expect(result.current.balanceLoading).toBe(true);
  });

  it('待ち切った口座から別の口座へ替えて戻っても、それぞれ待ち直す', async () => {
    const { result, rerender } = setup();
    await pass(5_000);
    expect(result.current.balanceLoading).toBe(false);
    for (const next of [B, A]) {
      wallet.address = next;
      rerender({ token: deployment });
      expect(result.current.balanceLoading).toBe(true);
    }
  });
});

describe('useErc20BalanceAndChain の読み直し', () => {
  // app/providers.tsx と同じ既定 (10 秒は新しいとみなす・タブに戻っても読み直さない)。再試行だけは、指定が無ければ止める。
  function setupLikeApp(outflow = 100n, retry: number | false = false) {
    const client = new QueryClient({ defaultOptions: { queries: { retry, staleTime: 10_000, refetchOnWindowFocus: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return renderHook(({ total }) => useErc20BalanceAndChain(deployment, polygon, total), {
      wrapper,
      initialProps: { total: outflow },
    });
  }
  const leaveAndReturn = () => {
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    readBalance.mockReset();
    wallet.address = A;
  });
  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  });

  it('足りない間にタブを離れて戻ると、すぐ読み直して払えるようになる', async () => {
    readBalance.mockResolvedValue(40n);
    const { result } = setupLikeApp();
    await pass(10);
    expect(result.current.insufficientBalance).toBe(true);
    readBalance.mockResolvedValue(500n);
    leaveAndReturn();
    await pass(10);
    expect(result.current).toMatchObject({ balance: 500n, insufficientBalance: false, balanceLoading: false });
  });

  it('タブを離れなくても、足りない間は 10 秒ごとに読み直し、足りたら止める', async () => {
    readBalance.mockResolvedValue(40n);
    const { result } = setupLikeApp();
    await pass(10);
    await pass(10_000);
    expect(readBalance).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ insufficientBalance: true, balanceLoading: false });
    readBalance.mockResolvedValue(500n);
    await pass(10_000);
    expect(readBalance).toHaveBeenCalledTimes(3);
    expect(result.current.insufficientBalance).toBe(false);
    await pass(60_000);
    expect(readBalance).toHaveBeenCalledTimes(3);
  });

  it('足りている間は、タブに戻っても時間が経っても読み直さない', async () => {
    readBalance.mockResolvedValue(100n);
    const { result } = setupLikeApp();
    await pass(10);
    readBalance.mockResolvedValue(0n);
    await pass(60_000);
    leaveAndReturn();
    await pass(10);
    expect(readBalance).toHaveBeenCalledTimes(1);
    expect(result.current.insufficientBalance).toBe(false);
  });

  it('隠れたタブでは読み直さない', async () => {
    readBalance.mockResolvedValue(40n);
    setupLikeApp();
    await pass(10);
    act(() => focusManager.setFocused(false));
    await pass(60_000);
    expect(readBalance).toHaveBeenCalledTimes(1);
  });

  it('途中で金額が残高を超えたら読み直しを始め、読み直しに失敗しても残高不足のまま続ける', async () => {
    readBalance.mockResolvedValue(40n);
    const { result, rerender } = setupLikeApp(40n);
    await pass(30_000);
    expect(readBalance).toHaveBeenCalledTimes(1);
    rerender({ total: 41n });
    readBalance.mockRejectedValueOnce(new Error('rpc'));
    await pass(9_999);
    expect(readBalance).toHaveBeenCalledTimes(1);
    await pass(100);
    expect(readBalance).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ balance: 40n, insufficientBalance: true, balanceLoading: false });
    readBalance.mockResolvedValue(500n);
    await pass(10_000);
    expect(readBalance).toHaveBeenCalledTimes(3);
    expect(result.current.insufficientBalance).toBe(false);
  });

  it('残高 0 で、読み直しが失敗して再試行している間に戻っても、二重に読まず、届いたら払えるようになる', async () => {
    readBalance.mockResolvedValue(0n);
    const { result } = setupLikeApp(100n, 3);
    await pass(10);
    expect(result.current.insufficientBalance).toBe(true);
    readBalance.mockRejectedValueOnce(new Error('rpc')).mockResolvedValue(500n);
    leaveAndReturn();
    await pass(500);
    leaveAndReturn();
    expect(readBalance).toHaveBeenCalledTimes(2);
    await pass(1_000);
    expect(readBalance).toHaveBeenCalledTimes(3);
    expect(result.current).toMatchObject({ balance: 500n, insufficientBalance: false });
  });
});
