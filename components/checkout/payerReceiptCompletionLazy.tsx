// /checkout の支払いの完了後だけ必要な受領控え (PayerReceiptCompletion) を First Load JS から外す (/pay の PaymentForm と同じ)。
// 初めの HTML には出ない部品なので ssr: false でよい。

import { Component, type ComponentProps, type ReactNode } from 'react';
import dynamic from 'next/dynamic';

const LazyPayerReceiptCompletion = dynamic(
  () =>
    import('../PayerReceiptCompletion').then((m) => m.PayerReceiptCompletion),
  { ssr: false },
);

/**
 * 控えの読み込みの失敗 (通信断の ChunkLoadError など) を、控えの所だけで受け止める境界。受け止めないと例外が親へ伝わり、
 * 完了の画面 (受付番号・注文の知らせ・success_url への移動) ごと消える — その波及を断つための防御。
 * 控えそのものは usePaymentHistory が端末に保存済みで、/scan で見られる。例外は React が console に出す。
 */
class ReceiptBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function PayerReceiptCompletion(props: ComponentProps<typeof LazyPayerReceiptCompletion>) {
  return (
    <ReceiptBoundary>
      <LazyPayerReceiptCompletion {...props} />
    </ReceiptBoundary>
  );
}
