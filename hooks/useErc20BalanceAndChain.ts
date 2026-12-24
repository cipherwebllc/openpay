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

  const enabled = !!address && isConnected;
  const balanceQuery = useReadContract({
    address: deployment.address,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: address ? [address] : undefined,
    chainId: deployment.chainId,
    query: { enabled },
  });

  // 残高が分かる前に押すと、署名した後で残高不足と断られる。RPC の遅れや障害が支払いを止め続けないよう、待つ時間は区切る。
  // isLoading は通信の一時停止で false になり、待つ時間がやり直しになるので、結果がまだ無いこと (isPending) で見る。
  const reading = enabled && balanceQuery.isPending;
  // 口座・トークンが変わったら、描画の中で前の待ち切りを捨てる (A → B → A と戻っても残らない)。
  const readKey = `${address}:${deployment.chainId}:${deployment.address}`;
  const [wait, setWait] = useState({ key: readKey, over: false });
  if (wait.key !== readKey) setWait({ key: readKey, over: false });
  useEffect(() => {
    if (!reading) return;
    const id = setTimeout(() => setWait({ key: readKey, over: true }), BALANCE_WAIT_MS);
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
    balanceLoading: reading && !wait.over,
    insufficientBalance,
    wrongChain,
  };
}
