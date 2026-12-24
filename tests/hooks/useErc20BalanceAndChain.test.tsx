import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager, useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { polygon } from 'viem/chains';
import type { TokenDeployment } from '@/lib/tokens';

const A = '0x1111111111111111111111111111111111111111';
const B = '0x3333333333333333333333333333333333333333';
const wallet = vi.hoisted(() => ({ address: undefined as string | undefined }));
const readBalance = vi.hoisted(() => vi.fn<(address: string) => Promise<bigint>>());
// 残高の読み取りの状態 (読み込み中・再試行・一時停止) は、本物の TanStack Query に作らせる。
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: wallet.address, isConnected: !!wallet.address, chainId: 137 }),
  useReadContract: ({ args, query }: { args?: [string]; query: { enabled: boolean } }) =>
    useQuery({ queryKey: ['balance', args?.[0]], queryFn: () => readBalance(args![0]), ...query }),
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
  return renderHook(() => useErc20BalanceAndChain(deployment, polygon, 100n), { wrapper });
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
    rerender();
    await pass(4_999);
    expect(result.current.balanceLoading).toBe(true);
    await pass(1);
    expect(result.current.balanceLoading).toBe(false);
  });

  it('待ち切った口座から別の口座へ替えて戻っても、それぞれ待ち直す', async () => {
    const { result, rerender } = setup();
    await pass(5_000);
    expect(result.current.balanceLoading).toBe(false);
    for (const next of [B, A]) {
      wallet.address = next;
      rerender();
      expect(result.current.balanceLoading).toBe(true);
    }
  });
});
