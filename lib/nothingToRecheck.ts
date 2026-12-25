// 前に送った支払いの結果を確かめるだけの押下で、確かめる支払いが無かった (押す直前に別のタブで終わった・掃除された)。何も署名・
// 送信していないので失敗ではない。画面には出さず、普段の入力に戻す。もう一度押せば、新しい支払いになる。
// lib/walletErrors.ts に置かない: 全ページのヘッダーが読むファイルなので、増やすと全ページの JS が増える。
export class PaymentNothingToRecheckError extends Error {
  constructor() {
    super('nothing_to_recheck');
    this.name = 'PaymentNothingToRecheckError';
  }
}
