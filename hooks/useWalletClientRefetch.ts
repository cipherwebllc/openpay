'use client';

import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAccount } from 'wagmi';

/** ウォレットが対応チェーンに替わったら、取得できずに終わった walletClient (useWalletClient) を取り直す。
 *
 * wagmi の walletClient は、ウォレットが設定に無いチェーンにいる間は取得できず、約 7 秒の再試行の後に error で終わる。取得の key は
 * wagmi が覚えているチェーンで、設定に無いチェーンでは前の値のまま。そこから支払い先のチェーンに切り替えても key が変わらないことが
 * あり、そのときはチェーンの切り替えだけでは取り直しが起きず、署名できないままになる。取得できているものは触らない。 */
export function useWalletClientRefetch() {
  const queryClient = useQueryClient();
  // chain は、設定に無いチェーンでは undefined。
  const chainId = useAccount().chain?.id;
  useEffect(() => {
    if (chainId === undefined) return;
    void queryClient.refetchQueries({
      queryKey: ['walletClient'],
      type: 'active',
      predicate: (query) => query.state.status === 'error',
    });
  }, [chainId, queryClient]);
}
