// 押したときと別の口座がつながっているので、署名を求めずに止めた。
// 保留された送信 (offline で押した・押した後に準備を待った) は、react-query が最新の描画の処理で動かすので、その間に口座が
// 替わると、替わった後の口座に署名を求めてしまう。何も署名・送信していないので画面には失敗として出さず (hook が error を null に
// する)、もう一度押せば今の口座で払える。
export class PaymentWalletChangedError extends Error {
  constructor() {
    super('wallet_changed');
    this.name = 'PaymentWalletChangedError';
  }
}

/** 押したときの口座 (pressed) と今の口座 (current) が違えば投げる。 */
export function assertSameWallet(pressed: string | undefined, current: string | undefined): void {
  if (pressed?.toLowerCase() !== current?.toLowerCase()) throw new PaymentWalletChangedError();
}

/** 画面に出す error。口座が替わって止めたものは出さない。 */
export function visiblePaymentError(error: Error | null): Error | null {
  return error instanceof PaymentWalletChangedError ? null : error;
}
