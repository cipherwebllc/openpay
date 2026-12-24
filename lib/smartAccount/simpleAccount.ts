// Pimlico SimpleAccount (7702) 経路の SmartAccount client builder。
// 既存 hooks/useSmartAccount.ts の queryFn 内ロジックを純粋関数として抽出した
// もの。振る舞い無変更 (importable 形にしただけ)。
//
// AccountKind が 'none' (空 EOA) または 'pimlico-simple-7702' (既に Pimlico
// SimpleAccount に委任済) のときに使う。
//
// to7702SimpleSmartAccount は chain の EIP-7702 サポートを要求する。
// supportedChains の全 chain は対応済 (Kaia は Prague hardfork + KIP-228 で
// activated、memory:project_kaia_evaluation)。新規 chain 追加時は EIP-7702
// activation を必ず確認すること。

import { http, type Address, type PublicClient } from 'viem';
import { createSmartAccountClient, type SmartAccountClient } from 'permissionless';
import { to7702SimpleSmartAccount } from 'permissionless/accounts';
import { prepareUserOperationForErc20Paymaster } from 'permissionless/experimental/pimlico';
import type { GetWalletClientReturnType } from '@wagmi/core';
import { ceilingCheckedStandardFee } from '@/lib/gasCeiling';
import {
  assertGaslessSupported,
  createPimlico,
  pimlicoPaymasterContext,
  pimlicoUrl,
} from '@/lib/pimlico';
import type { TokenDeployment } from '@/lib/tokens';
import { assertBuiltFor } from '@/lib/accountDetection';

export type SimpleAccountClient = SmartAccountClient;

// Pimlico paymaster を使う bundle (3 builder で共有)。account builder により実 EntryPoint
// 版が異なる: simpleAccount (to7702SimpleSmartAccount)=**v0.8**、metamask
// (@metamask/delegation-toolkit)=v0.7、mav2 (Alchemy MAv2)=v0.7。よって entryPointVersion は
// union。Circle (v0.8) 経路とは provider を discriminant にして discriminated union
// (AnySmartAccountBundle) を成す。consumer (useBatchPayment) は **provider のみ**で分岐し、
// entryPointVersion ラベルには依存しない (各 builder が自 account の版に一致させて createPimlico を作る)。
export type SmartAccountBundle = {
  provider: 'pimlico';
  entryPointVersion: '0.7' | '0.8';
  smartAccountClient: SimpleAccountClient;
  pimlicoClient: ReturnType<typeof createPimlico>;
  paymasterMode: 'sponsorship' | 'erc20';
};

// wagmi の useWalletClient().data は WalletClient<..., ..., Account> (account 必須)。
// viem の生 WalletClient だと account が optional なので、wagmi 由来の型を使う。
// 3 つの SmartAccount builder (simple / metamask / mav2) で共有する。
export type ConnectedWalletClient = NonNullable<GetWalletClientReturnType>;

export async function buildSimpleSmartAccountClient(args: {
  walletClient: ConnectedWalletClient;
  publicClient: PublicClient;
  chainId: number;
  // 支払う口座 (useAccount の address)。組み立てた account がこの口座のものかを確かめる。
  account: Address;
  deployment: TokenDeployment;
}): Promise<SmartAccountBundle> {
  const { walletClient, publicClient, chainId, deployment } = args;
  // account は v0.8 (to7702SimpleSmartAccount)。erc20 paymaster の version 不一致
  // (approve spender と paymaster の食い違いによる postOp AA50) を防ぐため client も v0.8。
  const pimlicoClient = createPimlico(chainId, '0.8');
  const paymasterMode = assertGaslessSupported(
    deployment,
    chainId,
    'buildSimpleSmartAccountClient',
  );

  const account = await to7702SimpleSmartAccount({
    client: publicClient,
    owner: walletClient,
  });
  assertBuiltFor(account.address, args.account);

  const smartAccountClient = createSmartAccountClient({
    account,
    chain: walletClient.chain,
    bundlerTransport: http(pimlicoUrl(chainId)),
    paymaster: pimlicoClient,
    paymasterContext: pimlicoPaymasterContext(deployment),
    userOperation: {
      // standard tier で submit (gas quote 側 useGasQuote* も同 tier、見積と
      // 実費を揃える)。fast は priority fee 過剰で小額決済の UX 悪化要因。
      // 実際に UserOp に入れるこの standard に上限をかける (第 9 回レビュー A-5: 呼出元
      // useBatchPayment の fast の検査の後にガスが上がっても、検査していない値で署名させない)。
      // 呼出元の fast tier の検査はそのまま残る。
      estimateFeesPerGas: async () =>
        ceilingCheckedStandardFee(pimlicoClient, chainId),
      prepareUserOperation:
        paymasterMode === 'erc20'
          ? prepareUserOperationForErc20Paymaster(pimlicoClient)
          : undefined,
    },
  });

  return {
    provider: 'pimlico',
    entryPointVersion: '0.8',
    smartAccountClient,
    pimlicoClient,
    paymasterMode,
  };
}
