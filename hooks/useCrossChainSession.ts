import { useRef, useState } from 'react';

// 別チェーン払いの部品 (CrossChainHint) の key。一度つなぐまでは undefined (出さない)。
// 切断しても、同じ口座でつなぎ直す間は同じ値を返す: 部品を外すと、送金の結果や止めた理由が消えて、つなぎ直した後にもう一度
// 送れてしまう。切断の後に別の口座でつないだときは値を変えて作り直す: 前の口座の実行の後始末・ロック・結果を、次の口座の回復に
// 混ぜない。切断を挟まない口座の切り替えは今までどおり同じ部品のまま (実行中の結果を親へ届ける)。
// ただし支払いの実行中は、途中で外すと成功が親に届かないので、終わるまで作り直さない。その間は suspended を返し (部品には切断中と
// 同じに見せて、次の口座の記録に触れさせない)、終わったら作り直す。実行を始めた口座に戻れば、そのまま続ける。
// running は、実行中にページがウォレットのチェーンを自動で戻さないためにも使う (useAutoSwitchChain)。
export function useCrossChainSession(address: string | undefined) {
  const [running, onRunningChange] = useState(false);
  // owner = 部品の口座 (実行中は、始めたときの口座のまま)。last = 最後につないでいた口座。
  const session = useRef({ owner: '', last: '', connected: false, count: 0, replaced: false });
  const s = session.current;
  const account = address?.toLowerCase();
  if (account) {
    if (account === s.owner) s.replaced = false;
    else if (!s.connected && s.last && s.last !== account) s.replaced = true;
    s.last = account;
    if (!running) {
      if (s.replaced) s.count += 1;
      s.replaced = false;
      s.owner = account;
    }
  }
  s.connected = !!account;
  return { key: s.owner ? `session-${s.count}` : undefined, suspended: !!account && s.replaced, running, onRunningChange };
}
