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
/** 残高が足りない間の読み直しの間隔。 */
export const BALANCE_RECHECK_MS = 10_000;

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
  crossChainRunning = false,
): Erc20BalanceAndChain {
  const { address, isConnected, chainId } = useAccount();

  const enabled = !!address && isConnected;
  const isShort = (value: bigint | undefined) =>
    value !== undefined && totalCustomerOutflow > 0n && value < totalCustomerOutflow;
  const balanceQuery = useReadContract({
    address: deployment.address,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: address ? [address] : undefined,
    chainId: deployment.chainId,
    query: {
      enabled,
      // 残高が足りないと出した後で入金した人が、ページを開き直さなくても払えるようにする。足りている間は、この 2 つの
      // 読み直しを始めない (支払いの直後に減った残高を読んで、完了の画面に「残高不足」を出さないため)。隠れたタブでは止まる (react-query の既定)。
      refetchInterval: (query) => (isShort(query.state.data) ? BALANCE_RECHECK_MS : false),
      refetchOnWindowFocus: (query) => (isShort(query.state.data) ? 'always' : false),
    },
  });

  // 残高が分かる前に押すと、署名した後で残高不足と断られる。RPC の遅れや障害が支払いを止め続けないよう、待つ時間は区切る。
  // isLoading は通信の一時停止で false になり、待つ時間がやり直しになるので、結果がまだ無いこと (isPending) で見る。
  // 一度終わった待ち (届いた・読めなかった・時間切れ) は、同じ口座・トークンの読み直しでは繰り返さない。口座・トークンが
  // 変わったら、描画の中で前の結果を捨てる (A → B → A と戻っても残らない)。
  const readKey = `${address}:${deployment.chainId}:${deployment.address}`;
  const [wait, setWait] = useState({ key: readKey, over: false });
  const over = enabled && ((wait.key === readKey && wait.over) || !balanceQuery.isPending);
  if (wait.key !== readKey || wait.over !== over) setWait({ key: readKey, over });
  const balanceLoading = enabled && !over;
  useEffect(() => {
    if (!balanceLoading) return;
    const id = setTimeout(() => setWait({ key: readKey, over: true }), BALANCE_WAIT_MS);
    return () => clearTimeout(id);
  }, [balanceLoading, readKey]);

  const insufficientBalance = isShort(balanceQuery.data);

  const wrongChain = isConnected && chainId !== requiredChain.id;
  useAutoSwitchChain(requiredChain.id, wrongChain, crossChainRunning);

  return {
    balance: balanceQuery.data,
    balanceLoading,
    insufficientBalance,
    wrongChain,
  };
}
