// USDC ガスレスの支払いを見分ける hash (記録の callHash) が、版をまたいで変わらないことを固定する。変わると、前の版で送って確認待ちの
// 支払いを見つけられず、押し直しが別の支払いになる。値は、この test を足す前の版の hook が書いた記録から採った。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getAddress } from 'viem';
import { baseSepolia } from 'viem/chains';
import type { ReactNode } from 'react';
import { useAccount, usePublicClient, useWalletClient } from 'wagmi';
import { useBatchPayment } from '@/hooks/useBatchPayment';
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { PENDING_KEY_PREFIX } from '@/lib/circlePending';
import { getCircleUserOpGasPrice, signUsdcPermit } from '@/lib/smartAccount/circleAccount';
import { defaultDeploymentForSymbol } from '@/lib/tokens';
import { mockHook } from '../_helpers/wagmiMock';

vi.mock('@/hooks/useSmartAccount', () => ({ useSmartAccount: vi.fn() }));
vi.mock('wagmi', () => ({ useAccount: vi.fn(), useWalletClient: vi.fn(), usePublicClient: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/smartAccount/circleAccount', () => ({
  signUsdcPermit: vi.fn(),
  prepareAndSignCircleUserOp: vi.fn(),
  broadcastCircleUserOp: vi.fn(),
  prepareCircleBroadcast: vi.fn(),
  waitForCircleReceipt: vi.fn(),
  getCircleUserOpGasPrice: vi.fn(),
  entryPoint08Address: '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108',
}));

const deployment = defaultDeploymentForSymbol('usdc');
const CUSTOMER = getAddress('0x3333333333333333333333333333333333333333');
const BASE = {
  tokenAddress: getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e'),
  merchant: getAddress('0x1111111111111111111111111111111111111111'),
  merchantAmount: 99_000_000n,
  feeReceiver: getAddress('0x2222222222222222222222222222222222222222'),
  feeAmount: 0n,
  circlePermitAmount: 5_000_000n,
};
const SPLIT = getAddress('0x4444444444444444444444444444444444444444');

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  mockHook(useSmartAccount, {
    data: {
      provider: 'circle',
      entryPointVersion: '0.8',
      chainId: baseSepolia.id,
      paymasterAddress: getAddress('0x3BA9A96eE3eFf3A69E2B18886AcF52027EFF8966'),
      account: {} as never,
      bundlerClient: {} as never,
      deployment,
    },
    isLoading: false,
    error: null,
  });
  mockHook(useAccount, { chainId: baseSepolia.id, address: CUSTOMER });
  vi.mocked(useWalletClient).mockReturnValue({ data: {} } as never);
  vi.mocked(usePublicClient).mockReturnValue({} as never);
  vi.mocked(getCircleUserOpGasPrice).mockResolvedValue({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
  vi.mocked(signUsdcPermit).mockReturnValue(new Promise(() => {})); // 署名待ちのまま (記録だけを見る)
});

describe('記録の callHash は版をまたいで同じ', () => {
  it.each([
    ['お客様負担', BASE, '0x208e26205a1526b659daffab2250378c97b7f725d4c3c689424c68a5d5855c48'],
    ['お客様負担・番号つき', { ...BASE, billRef: 'R-1' }, '0x2f7c93c3820f3c1f0f87cdc097ec0b1d657efb4f4aed7ca19517d02ea02061b2'],
    [
      'お客様負担・利用料と分け方つき',
      { ...BASE, feeAmount: 1_000_000n, extraRecipients: [{ to: SPLIT, amount: 2_000_000n }] },
      '0xcc30c5f260e93b225ddc5e45cc93992e1ec7b72cd0768b19a159cfd4cb5ba49c',
    ],
    ['お店負担', { ...BASE, gasMode: 'merchant' as const, saleAmount: 100_000_000n, billRef: 'R-1' }, '0xc3cc63bf126e49d06afa98d761f6bf89475e1c10d82ce918c2017a286b7c1626'],
    [
      'お店負担・分け方つき',
      {
        ...BASE,
        gasMode: 'merchant' as const,
        saleAmount: 100_000_000n,
        splits: [{ to: SPLIT, percent: 20 }],
        extraRecipients: [{ to: SPLIT, amount: 2_000_000n }],
      },
      '0x2467bac25ea8bb08084bd7a293b23204466d50ca850eb9d823f8c9efb4c43580',
    ],
  ])('%s', async (_label, params, expected) => {
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const { result } = renderHook(() => useBatchPayment(deployment), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
    result.current.mutate(params);
    const records = () =>
      Object.keys(window.localStorage).filter((key) => key.startsWith(PENDING_KEY_PREFIX));
    await waitFor(() => expect(records()).toHaveLength(1));
    const { callHash } = JSON.parse(window.localStorage.getItem(records()[0])!) as { callHash: string };
    expect(callHash).toBe(expected);
  });
});
