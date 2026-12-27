'use client';

import { useEffect, useRef } from 'react';
import { useSwitchChain } from 'wagmi';

/**
 * URL 指定の chain と wallet が乖離していたら初回 1 回だけ自動切替を試みる。
 * 拒否や手動で別 chain に戻した場合に popup ループしないよう requiredChainId 単位で gate。
 * crossChainRunning (別チェーン払いの実行中・再確認も含む) は、支払い元へ切り替えた wallet を戻さない。終わった後も、失敗してやり直す
 * 支払いとまた重ならないよう自動では戻さず、画面の切り替えのボタンに任せる (= その 1 回を使ったことにする)。
 */
export function useAutoSwitchChain(
  requiredChainId: number,
  wrongChain: boolean,
  crossChainRunning = false,
): void {
  const { switchChain, isPending } = useSwitchChain();
  const autoSwitchedTo = useRef<number | null>(null);
  useEffect(() => {
    if (crossChainRunning) autoSwitchedTo.current = requiredChainId;
    else if (
      wrongChain &&
      !isPending &&
      autoSwitchedTo.current !== requiredChainId
    ) {
      autoSwitchedTo.current = requiredChainId;
      switchChain({ chainId: requiredChainId });
    }
  }, [wrongChain, isPending, switchChain, requiredChainId, crossChainRunning]);
}
