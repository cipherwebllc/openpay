'use client';

// PaymentForm / TipForm / CheckoutForm の 3 つで同一に書かれていた
// 「ERC20 balanceOf 取得 + 顧客総 outflow との比較 + wallet chain 切替 trigger」
// を集約。各 form の wallet 接続状態 (useAccount) と要求 chain (deployment.chainId)
// を渡せば、insufficientBalance / wrongChain を導出し、必要なら自動 switch を試みる。

import { useEffect, useState } from 'react';
import { useAccount, useReadContract } from 'wagmi';
import { erc20Abi, type Chain } from 'viem';
import type { TokenDeployment } from '@/lib/tokens';
import { useAutoSwitchChain } from './useAutoSwitchChain';

/** 残高の最初の読み取りを待つ上限。過ぎたら、残高が分からないまま支払えるようにする。 */
export const BALANCE_WAIT_MS = 5_000;

export type Erc20BalanceAndChain = {
  balance: bigint | undefined;
  /** 残高の最初の読み取りを待っている (この間は支払いを始めさせない)。 */
  balanceLoading: boolean;
  insufficientBalance: boolean;
  wrongChain: boolean;
};

export function useErc20BalanceAndChain(
  deployment: TokenDeployment,
  requiredChain: Chain,
  totalCustomerOutflow: bigint,
): Erc20BalanceAndChain {
  const { address, isConnected, chainId } = useAccount();

  const balanceQuery = useReadContract({
    address: deployment.address,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: address ? [address] : undefined,
    chainId: deployment.chainId,
    query: { enabled: !!address && isConnected },
  });

  // 残高が分かる前に押すと、署名した後で残高不足と断られる。RPC の遅れや障害が支払いを止め続けないよう、待つ時間は区切る。
  // どの口座・トークンで待ち切ったかを持ち、ウォレットを替えたら最初の描画から待ち直す。
  const reading = balanceQuery.isLoading;
  const readKey = `${address}:${deployment.chainId}:${deployment.address}`;
  const [waitedOutKey, setWaitedOutKey] = useState<string | null>(null);
  useEffect(() => {
    if (!reading) return;
    const id = setTimeout(() => setWaitedOutKey(readKey), BALANCE_WAIT_MS);
    return () => clearTimeout(id);
  }, [reading, readKey]);

  const insufficientBalance =
    balanceQuery.data !== undefined &&
    totalCustomerOutflow > 0n &&
    balanceQuery.data < totalCustomerOutflow;

  const wrongChain = isConnected && chainId !== requiredChain.id;
  useAutoSwitchChain(requiredChain.id, wrongChain);

  return {
    balance: balanceQuery.data,
    balanceLoading: reading && waitedOutKey !== readKey,
    insufficientBalance,
    wrongChain,
  };
}
