import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { polygon } from 'viem/chains';
import type { TokenDeployment } from '@/lib/tokens';

const wallet = vi.hoisted(() => ({ address: '0x1111111111111111111111111111111111111111' }));
const read = vi.hoisted(() => ({ data: undefined as bigint | undefined, isLoading: true }));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: wallet.address, isConnected: true, chainId: 137 }),
  useReadContract: () => read,
}));
vi.mock('@/hooks/useAutoSwitchChain', () => ({ useAutoSwitchChain: vi.fn() }));

import { BALANCE_WAIT_MS, useErc20BalanceAndChain } from '@/hooks/useErc20BalanceAndChain';

const deployment = {
  symbol: 'jpyc',
  address: '0x2222222222222222222222222222222222222222',
  chainId: 137,
} as unknown as TokenDeployment;
const render = () => {
  const seen: boolean[] = [];
  const view = renderHook(() => {
    const result = useErc20BalanceAndChain(deployment, polygon, 100n);
    seen.push(result.balanceLoading);
    return result;
  });
  return { ...view, seen };
};

describe('useErc20BalanceAndChain の balanceLoading', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    wallet.address = '0x1111111111111111111111111111111111111111';
    Object.assign(read, { data: undefined, isLoading: true });
  });
  afterEach(() => vi.useRealTimers());

  it('最初の読み取りの間は待ち、残高が届いたら終わる', () => {
    const { result, rerender } = render();
    expect(result.current.balanceLoading).toBe(true);
    Object.assign(read, { data: 40n, isLoading: false });
    rerender();
    expect(result.current).toMatchObject({ balanceLoading: false, insufficientBalance: true });
  });

  it('読めなかったら待たない (残高が分からないまま支払える)', () => {
    Object.assign(read, { data: undefined, isLoading: false });
    expect(render().result.current).toMatchObject({ balanceLoading: false, insufficientBalance: false });
  });

  it('読み取りが終わらなくても、上限の時間で待つのをやめる', () => {
    const { result } = render();
    act(() => vi.advanceTimersByTime(BALANCE_WAIT_MS - 1));
    expect(result.current.balanceLoading).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.balanceLoading).toBe(false);
  });

  it('待ち切った後でウォレットを替えたら、最初の描画から待ち直す', () => {
    const { rerender, seen } = render();
    act(() => vi.advanceTimersByTime(BALANCE_WAIT_MS));
    expect(seen.at(-1)).toBe(false);
    const before = seen.length;
    wallet.address = '0x3333333333333333333333333333333333333333';
    rerender();
    expect(seen.slice(before)).not.toContain(false);
  });
});
