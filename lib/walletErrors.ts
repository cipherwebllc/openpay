// ウォレット由来のエラー分類。
// - isUserRejection: 計測で「顧客が署名を拒否した」(= 想定内・離脱) と「署名処理が技術的に失敗
//   した」(= 要調査) を区別する。
// - isConnectRejection: 接続 (wagmi の useConnect) のエラーを画面に出さない判定。ConnectButton と
//   WalletBadge が同じ実装を別々に持っていたものを 1 つにした (全レビュー第 8 回 F-5 / PR-17)。
//
// viem の UserRejectedRequestError も message に 'User rejected the request.' を含むので
// message ベースで拾える (型 import せず message 判定に倒すことで viem version 差にも頑健)。
//
// 2 つは判定が違うので 1 つにしていない: isConnectRejection は 'user denied' を拒否に数えず、
// Error でない object (message だけを持つ) もそのまま判定する。寄せると接続エラーの表示が変わる。
// components/NativeTipForm.tsx の isUserRejection も判定語 ('rejected the request') と引数の型
// (null 可) が違うので、ここへは寄せていない (tests/lib/walletErrors.test.ts が違いを固定する)。

export function isUserRejection(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('user rejected') ||
    msg.includes('user denied') ||
    msg.includes('connection request reset')
  );
}

export function isConnectRejection(err: Error): boolean {
  const msg = err.message.toLowerCase();
  return msg.includes('user rejected') || msg.includes('connection request reset');
}

// 押したときと別の口座がつながっているので、署名を求めずに止めた。
// 保留された送信 (offline で押した・押した後に準備を待った) は、react-query が最新の描画の処理で動かすので、その間に口座が
// 替わると、替わった後の口座に署名を求めてしまう。何も署名・送信していないので画面には失敗として出さず (hook が error を null に
// する)、もう一度押せば今の口座で払える。
export class PaymentWalletChangedError extends Error {
  // 結果の分からない支払いの確認 (useBatchPayment の retryReceipt) を止めたとき true。元の支払いは送信済みかもしれない。
  constructor(readonly recheck = false) {
    super('wallet_changed');
    this.name = 'PaymentWalletChangedError';
  }
}

/** 押したときの口座 (pressed) と今の口座 (current) が違えば投げる。今つながっていないとき (current なし) は、呼ぶ側の未接続の扱いに任せる。 */
export function assertSameWallet(pressed: string | undefined, current: string | undefined, recheck = false): void {
  if (current && pressed?.toLowerCase() !== current.toLowerCase()) throw new PaymentWalletChangedError(recheck);
}

// 前に送った支払いの結果を確かめるだけの押下で、確かめる支払いが無かった (押す直前に別のタブで終わった・掃除された)。何も署名・
// 送信していないので失敗ではない。画面には出さず、普段の入力に戻す。もう一度押せば、新しい支払いになる。
export class PaymentNothingToRecheckError extends Error {
  constructor() {
    super('nothing_to_recheck');
    this.name = 'PaymentNothingToRecheckError';
  }
}

/** 何も署名・送信せずに止めた (支払いの失敗ではない) か。 */
export function isStoppedBeforeSend(error: Error | null): boolean {
  return error instanceof PaymentWalletChangedError || error instanceof PaymentNothingToRecheckError;
}

/** 画面に出す error。何も送らずに止めたものは出さない。 */
export function visiblePaymentError(error: Error | null): Error | null {
  return isStoppedBeforeSend(error) ? null : error;
}

/** 何も送らずに止めた支払いの試み (止めるたびに別の物)。無ければ null。 */
export function stoppedAttemptOf(error: Error | null): Error | null {
  if (error instanceof PaymentWalletChangedError && error.recheck) return null;
  return isStoppedBeforeSend(error) ? error : null;
}
