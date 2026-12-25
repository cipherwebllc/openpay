// 設定に無いチェーンで開き、walletClient の取得が error で終わった後に対応チェーンへ切り替えたら、取り直すこと (app/providers.tsx)。
// 本物で通すもの: Providers・wagmi・TanStack Query。ウォレット (EIP-1193 の provider) と RPC は偽物。
import { useQuery } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { custom, type Address } from 'viem';
import { base, polygon } from 'viem/chains';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConfig, useWalletClient } from 'wagmi';
import { connect, disconnect } from 'wagmi/actions';
import { injected } from 'wagmi/connectors';
import { Providers } from '@/app/providers';
import { wagmiConfig } from '@/lib/wagmi';

const PAYER: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const UNSUPPORTED = 56;

const { wallet } = vi.hoisted(() => ({
  wallet: { chain: 0, chainReads: 0, listeners: new Map<string, Set<(payload: unknown) => void>>() },
}));

vi.mock('@/lib/wagmi', () => {
  const provider = {
    request: async ({ method }: { method: string }) => {
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [PAYER.toLowerCase()];
      if (method === 'eth_chainId') {
        wallet.chainReads += 1;
        return `0x${wallet.chain.toString(16)}`;
      }
      throw Object.assign(new Error(`unsupported ${method}`), { code: 4200 });
    },
    on: (event: string, listener: (payload: unknown) => void) => {
      wallet.listeners.set(event, (wallet.listeners.get(event) ?? new Set()).add(listener));
    },
    removeListener: (event: string, listener: (payload: unknown) => void) => {
      wallet.listeners.get(event)?.delete(listener);
    },
  };
  const rpc = custom({ request: async () => { throw new Error('no rpc'); } });
  return {
    wagmiConfig: createConfig({
      chains: [base, polygon],
      connectors: [injected({ target: () => ({ id: 'fake', name: 'Fake', provider: provider as never }) })],
      transports: { [base.id]: rpc, [polygon.id]: rpc },
      storage: null,
    }),
  };
});

let seen: { status: string; chain?: number };
const unrelated = vi.fn(async () => { throw new Error('unrelated'); });
function Probe() {
  const { status, data } = useWalletClient();
  useQuery({ queryKey: ['unrelated'], queryFn: unrelated, retry: false });
  seen = { status, chain: data?.chain?.id };
  return null;
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const moveTo = async (chain: number) => {
  wallet.chain = chain;
  await act(async () => { wallet.listeners.get('chainChanged')?.forEach((listener) => listener(`0x${chain.toString(16)}`)); });
};

async function open(chain: number) {
  wagmiConfig.setState((state) => ({ ...state, chainId: base.id }));
  wallet.chain = chain;
  await connect(wagmiConfig, { connector: wagmiConfig.connectors[0]! });
  render(<Providers><Probe /></Providers>);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  await disconnect(wagmiConfig);
  vi.useRealTimers();
});

describe('Providers: チェーンの切り替えと walletClient', () => {
  it('設定に無いチェーンで取得が error で終わっても、対応チェーンへ切り替えたら取り直す', async () => {
    await open(UNSUPPORTED);
    await tick(10_000);
    expect(seen.status).toBe('error');
    const unrelatedCalls = unrelated.mock.calls.length;
    expect(unrelatedCalls).toBeGreaterThan(0);
    // 覚えているチェーンは切り替え先と同じ = key は変わらない。
    expect(wagmiConfig.state.chainId).toBe(base.id);
    await moveTo(base.id);
    await tick(100);
    expect(seen).toEqual({ status: 'success', chain: base.id });
    // ほかの、失敗で終わった取得は触らない。
    expect(unrelated).toHaveBeenCalledTimes(unrelatedCalls);
  });

  it('設定に無い別のチェーンへ移っただけなら、取り直さない', async () => {
    await open(UNSUPPORTED);
    await tick(10_000);
    const before = wallet.chainReads;
    await moveTo(250);
    await tick(10_000);
    expect(seen.status).toBe('error');
    expect(wallet.chainReads).toBe(before);
    await moveTo(base.id);
    await tick(100);
    expect(seen).toEqual({ status: 'success', chain: base.id });
  });

  it('取得できているときは、チェーンを切り替えて戻しても取り直さない', async () => {
    await open(base.id);
    await tick(100);
    await moveTo(polygon.id);
    await tick(100);
    expect(seen).toEqual({ status: 'success', chain: polygon.id });
    const before = wallet.chainReads;
    await moveTo(UNSUPPORTED);
    await tick(100);
    await moveTo(polygon.id);
    await tick(100);
    expect(wallet.chainReads).toBe(before);
    expect(seen).toEqual({ status: 'success', chain: polygon.id });
  });
});
