// Alchemy Modular Account v2 (EIP-7702 委任先) を使う SmartAccount client
// adapter。HashPort wallet (内部 Alchemy Account Kit) ユーザのように EOA が
// 既に MAv2 へ 7702 委任済みのケースで動く。
//
// 設計方針:
// - Bundler / Paymaster は引き続き **Pimlico** を共有する (account 層だけ差替)。
//   Pimlico の bundler endpoint は ERC-7677 (`pm_getPaymasterStubData` /
//   `pm_getPaymasterData`) を同 URL で expose しているので、aa-sdk の
//   `erc7677Middleware()` をそのまま使うと sponsorship policy も erc20
//   token paymaster も透過に動く。
// - permissionless 経路の `sendUserOperation({ calls })` 互換 API を露出して
//   `useBatchPayment` 以下の consumer は無変更で動かす。aa-sdk の native API
//   は `{ uo: [{ target, data, value }] }` なので map する。
// - phase 1 では sponsorship (JPYC) のみ。USDC ERC20 paymaster + MAv2 は
//   組合せ未検証のため `IncompatibleSmartAccountError` に倒す (plan §10)。
// - Pimlico bundler が MAv2 sender を実際に accept するかは publicly 未保証
//   (調査 task #22 / R1)。Polygon Amoy + HashPort 実機 smoke ではまだ確かめていない。
//   feature flag (NEXT_PUBLIC_ENABLE_MAV2) はコードの既定 OFF だが、本番は ON
//   (2026-10-11 に本番の bundle で確認)。JPYC は flag に関係なく EIP-3009 relay を通るので、
//   本番でここに届くのは relay が OFF のときの JPYC sponsorship だけ (USDC は上のとおり incompatible)。

import {
  http,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
} from 'viem';
import {
  createSmartAccountClient as createAaSmartAccountClient,
  WalletClientSigner,
  erc7677Middleware,
  split,
  type ClientMiddlewareFn,
} from '@aa-sdk/core';
import { createModularAccountV2 } from '@account-kit/smart-contracts';
import { kaia, kairos } from 'viem/chains';
import { ceilingCheckedStandardFee } from '@/lib/gasCeiling';
import {
  assertGaslessSupported,
  createPimlico,
  pimlicoPaymasterContext,
  pimlicoUrl,
} from '@/lib/pimlico';
import type { TokenDeployment } from '@/lib/tokens';
import { assertBuiltFor, IncompatibleSmartAccountError } from '@/lib/accountDetection';
import { logger } from '@/lib/logger';
import type {
  ConnectedWalletClient,
  SmartAccountBundle,
} from '@/lib/smartAccount/simpleAccount';

type Mav2BatchCall = { to: Address; data: Hex; value?: bigint };

type Mav2SmartAccountClientFacade = {
  sendUserOperation: (params: { calls: Mav2BatchCall[] }) => Promise<Hex>;
};

export async function buildMav2SmartAccountClient(args: {
  walletClient: ConnectedWalletClient;
  publicClient: PublicClient;
  chain: Chain;
  chainId: number;
  // 支払う口座 (useAccount の address)。組み立てた account がこの口座のものかを確かめる。
  account: Address;
  deployment: TokenDeployment;
}): Promise<SmartAccountBundle> {
  const { walletClient, publicClient, chain, chainId, deployment } = args;
  const paymasterMode = assertGaslessSupported(
    deployment,
    chainId,
    'buildMav2SmartAccountClient',
  );

  // Pimlico Kaia は MAv2 非対応 (Simple Account / Safe / Thirdweb のみ)。
  // 2026-05 時点で MAv2 wallet で Kaia 対応のものは確認されていない (HashPort は
  // Ethereum/Polygon/Base/BNB/Avalanche/Arbitrum/Aptos のみで Kaia 非対応)。
  // 本ガードは defensive: 将来 MAv2 系 wallet が Kaia 対応した場合に sponsorship
  // 不能を fail-safe で UI 案内 (errorMav2KaiaPolygon) に倒すため。Sentry 観測で
  // smart_account.mav2_kaia_rejected が実発火し始めたら需要評価のトリガーになる。
  if (chainId === kaia.id || chainId === kairos.id) {
    logger.warn('smart_account.mav2_kaia_rejected', {
      chainId,
      symbol: deployment.symbol,
    });
    throw new IncompatibleSmartAccountError({
      delegateAddress: null,
      i18nKey: 'errorMav2KaiaPolygon',
    });
  }

  // phase 1: USDC ERC20 paymaster + MAv2 は未検証のため拒否する。
  // sponsorship (JPYC) のみ通す。USDC + MAv2 の解放は smoke (plan Step 9 (f))
  // 完了後に別 commit で。
  if (paymasterMode === 'erc20') {
    throw new IncompatibleSmartAccountError({
      delegateAddress: null,
      i18nKey: 'errorIncompatibleSmartAccount',
    });
  }

  const pimlicoClient = createPimlico(chainId);
  const paymasterContext = pimlicoPaymasterContext(deployment);

  // Pimlico bundler endpoint は ERC-4337 + ERC-7677 (pm_*) + pimlico_* のみで、
  // 標準 eth_* (eth_getCode / eth_getTransactionCount / eth_call) は expose
  // しない。aa-sdk の SmartAccountClient は同一 transport で bundler ops と
  // chain reads の両方を行うため、bundler URL をそのまま渡すと chain reads が
  // "method does not exist" で reject される (HashPort 実機 2026-05-10 観測)。
  // → split transport で method 名で route 分け:
  //   - bundler / paymaster methods → Pimlico
  //   - その他 (eth_*) → chain RPC (publicClient と同じ endpoint)
  const bundlerOnlyTransport: Transport = http(pimlicoUrl(chainId));
  const chainRpcUrl =
    (publicClient.transport as { url?: string }).url ??
    chain.rpcUrls.default.http[0];
  const chainTransport: Transport = http(chainRpcUrl);
  const splitTransport: Transport = split({
    overrides: [
      {
        methods: [
          // ERC-4337 bundler RPC
          'eth_sendUserOperation',
          'eth_estimateUserOperationGas',
          'eth_getUserOperationReceipt',
          'eth_getUserOperationByHash',
          'eth_supportedEntryPoints',
          // Pimlico 拡張
          'pimlico_getUserOperationGasPrice',
          'pimlico_sendUserOperationNow',
          // ERC-7677 paymaster (Pimlico は同 URL で expose)
          'pm_getPaymasterStubData',
          'pm_getPaymasterData',
        ],
        transport: bundlerOnlyTransport,
      },
    ],
    fallback: chainTransport,
  });

  // wagmi の WalletClient を aa-sdk の SmartAccountSigner に wrap。
  // signMessage / signTypedData / signAuthorization を提供する。
  const signer = new WalletClientSigner(walletClient, 'wagmi');

  // EOA はすでに 7702 で MAv2 に委任済 (caller が detectAccountKind で確認)。
  // mode: '7702' で createModularAccountV2 を構築すると account.address は
  // signer.getAddress() (= EOA) と等しくなる。
  const account = await createModularAccountV2({
    transport: chainTransport,
    chain,
    signer,
    mode: '7702',
  });
  assertBuiltFor(account.address, args.account);

  // Pimlico bundler URL は ERC-7677 paymaster method を同 endpoint で expose。
  // erc7677Middleware が pm_getPaymasterStubData / pm_getPaymasterData を
  // 自動で呼ぶ。context は sponsorship なら { sponsorshipPolicyId: ... }。
  const paymasterMiddleware = erc7677Middleware({
    context: async () => paymasterContext as Record<string, unknown>,
  });

  // fee: Pimlico の standard tier を使う (gas quote 側と同 tier に揃え、見積と
  // 実費を一致させる)。fast は priority fee が過剰で小額決済の UX 悪化要因。
  // 実際に UserOp に入れるこの standard に上限をかける (第 9 回レビュー A-5: 呼び出し元
  // useBatchPayment の fast の検査の後にガスが上がっても、検査していない値で署名させない)。
  // aa-sdk の middleware はこの throw を包まずに sendUserOperation の reject にする。
  const feeEstimator: ClientMiddlewareFn = async (struct) => {
    const standard = await ceilingCheckedStandardFee(pimlicoClient, chainId);
    return {
      ...struct,
      maxFeePerGas: standard.maxFeePerGas,
      maxPriorityFeePerGas: standard.maxPriorityFeePerGas,
    };
  };

  const aaClient = createAaSmartAccountClient({
    chain,
    transport: splitTransport,
    account,
    feeEstimator,
    ...paymasterMiddleware,
  });

  const facade: Mav2SmartAccountClientFacade = {
    sendUserOperation: async ({ calls }) => {
      // permissionless の `{ calls: [{ to, data, value }] }` から
      // aa-sdk の `{ uo: [{ target, data, value }] }` 形式へ変換 (1 件以上を array で渡す)。
      const uo = calls.map((c) => ({
        target: c.to,
        data: c.data,
        value: c.value,
      }));
      const { hash } = await aaClient.sendUserOperation({ uo });
      return hash;
    },
  };

  return {
    provider: 'pimlico',
    entryPointVersion: '0.7',
    // facade を SmartAccountBundle 型に流し込む。本物の SmartAccountClient
    // ではないが、useBatchPayment が呼ぶのは sendUserOperation のみなので
    // 型上の不整合は cast で吸収する (consumer 側に変更を入れないための妥協)。
    smartAccountClient: facade as unknown as SmartAccountBundle['smartAccountClient'],
    pimlicoClient,
    paymasterMode,
  };
}
