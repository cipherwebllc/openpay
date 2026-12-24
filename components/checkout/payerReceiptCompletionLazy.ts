// /checkout の支払いの完了後だけ必要な受領控え (PayerReceiptCompletion) を First Load JS から外す (/pay の PaymentForm と同じ)。
// 初めの HTML には出ない部品なので ssr: false でよい。wrapper を 1 つだけ置く理由は ./paymentStatusPanelLazy.ts と同じ。

import dynamic from 'next/dynamic';

export const PayerReceiptCompletion = dynamic(
  () =>
    import('../PayerReceiptCompletion').then((m) => m.PayerReceiptCompletion),
  { ssr: false },
);
