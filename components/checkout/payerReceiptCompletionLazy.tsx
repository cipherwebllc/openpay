// 支払いの完了後だけ必要な受領控え (PayerReceiptCompletion) を First Load JS から外す (/pay・/checkout・店の端末で共通)。
// 読み込みや描画に失敗しても、完了の画面 (受付番号・注文の知らせ・success_url への移動) は残す (safeDynamic)。控えの保存は
// 親の usePaymentHistory が別に行い、保存できた控えは /scan で見られるので、代わりの表示は出さない。

import { safeDynamic } from '../safeDynamic';

export const PayerReceiptCompletion = safeDynamic('PayerReceiptCompletion', () =>
  import('../PayerReceiptCompletion').then((m) => m.PayerReceiptCompletion),
);
