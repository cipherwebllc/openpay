// /checkout の支払いの完了後だけ必要な受領控え (PayerReceiptCompletion) を First Load JS から外す (/pay の PaymentForm と同じ)。
// 初めの HTML には出ない部品なので ssr: false でよい。

import { Component, useState, type ComponentProps, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { logger } from '@/lib/logger';

const createReceipt = () =>
  dynamic(
    () =>
      import('../PayerReceiptCompletion')
        .then((m) => m.PayerReceiptCompletion)
        .catch((error) => {
          SharedReceipt = createReceipt();
          throw error;
        }),
    { ssr: false },
  );

// 読めた部品は使い回す。React.lazy は失敗を覚えたままになるので、読み込みに失敗した時点で (画面を離れた後でも)
// 作り直し、同じタブの次の会計で読み直す。
let SharedReceipt = createReceipt();

/**
 * 控えの読み込みの失敗 (通信断の ChunkLoadError など) や描画の例外を、控えの所だけで受け止める境界。受け止めないと例外が
 * 親へ伝わり、完了の画面 (受付番号・注文の知らせ・success_url への移動) ごと消える — その波及を断つための防御。
 * 控えの保存は親の usePaymentHistory が別に行い、保存できた控えは /scan で見られる。無音にしないよう warn (Sentry) に残す。
 * 描画の例外の文には控えの中身が入りうるので、記録するのは種類の名前だけ。
 */
class ReceiptBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    logger.warn('checkout.receipt.display_failed', { reason: error.name });
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function PayerReceiptCompletion(props: ComponentProps<typeof SharedReceipt>) {
  const [Receipt] = useState(() => SharedReceipt);
  return (
    <ReceiptBoundary>
      <Receipt {...props} />
    </ReceiptBoundary>
  );
}
