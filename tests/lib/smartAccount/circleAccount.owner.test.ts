// Circle の経路 (USDC ガスレス) も、支払う口座と違う口座の account を返さないこと。permissionless と viem は実物。
import { createPublicClient, createWalletClient, custom, type Address } from 'viem';
import { arbitrumSepolia } from 'viem/chains';
import { expect, it, vi } from 'vitest';

// paymaster の code の照合は circleAccount.test.ts が見る。ここでは通す。
vi.mock('@/lib/circlePermit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/circlePermit')>()),
  assertCirclePaymasterDeployed: async () => undefined,
}));

import { buildCircleSmartAccountClient } from '@/lib/smartAccount/circleAccount';
import type { ConnectedWalletClient } from '@/lib/smartAccount/simpleAccount';
import { resolveDeployment } from '@/lib/tokens';

const A: Address = '0x9999999999999999999999999999999999999999';
const B: Address = '0x8888888888888888888888888888888888888888';

function build(selected: Address) {
  const transport = custom({
    request: async ({ method }: { method: string }) => {
      if (method === 'eth_requestAccounts') return [selected];
      throw new Error(`unexpected ${method}`);
    },
  });
  return buildCircleSmartAccountClient({
    walletClient: createWalletClient({
      account: A,
      chain: arbitrumSepolia,
      transport,
    }) as unknown as ConnectedWalletClient,
    publicClient: createPublicClient({ chain: arbitrumSepolia, transport }) as never,
    chainId: arbitrumSepolia.id,
    account: A,
    deployment: resolveDeployment('usdc', arbitrumSepolia.id)!,
  });
}

it('ウォレットの今の口座が支払う口座なら、その account を返す', async () => {
  expect((await build(A)).account.address).toBe(A);
});

it('ウォレットの今の口座が別の口座なら、account を返さない', async () => {
  await expect(build(B)).rejects.toThrow('Smart Account がまだ初期化されていません');
});
