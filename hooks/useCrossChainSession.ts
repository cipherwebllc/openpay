import { useRef } from 'react';

// 別チェーン払いの部品 (CrossChainHint) の key。一度つなぐまでは undefined (出さない)。
// 切断しても、同じ口座でつなぎ直す間は同じ値を返す: 部品を外すと、送金の結果や止めた理由が消えて、つなぎ直した後にもう一度
// 送れてしまう。切断の後に別の口座でつないだときは値を変えて作り直す: 前の口座の実行の後始末・ロック・結果を、次の口座の回復に
// 混ぜない。切断を挟まない口座の切り替えは今までどおり同じ部品のまま (実行中の結果を親へ届ける)。
export function useCrossChainSession(address: string | undefined): string | undefined {
  const session = useRef({ account: '', connected: false, count: 0 });
  const s = session.current;
  if (address) {
    const account = address.toLowerCase();
    if (!s.connected && s.account && s.account !== account) s.count += 1;
    s.account = account;
  }
  s.connected = !!address;
  return s.account ? `session-${s.count}` : undefined;
}
