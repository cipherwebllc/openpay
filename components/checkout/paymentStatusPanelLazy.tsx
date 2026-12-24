// 支払いの送信後の pending / unknown と同一 payload の復旧時だけ必要な UI (PaymentStatusPanel) を First Load JS
// から外す。状態判定・再送封鎖・retry handler の選択は親 (フォーム) に残す。
//
// 3 つの支払いフォームと、CheckoutForm から切り出した表示だけの部品 (./RelayStatusBanners) が同じ wrapper を使うよう、ここに
// 1 つだけ置く (第 9 回レビュー F-04)。next/dynamic の読み込みの状態は wrapper ごとに持つので、部品の側で別に dynamic() を
// 呼ぶと、ページの別の枠ですでに読み込んだあとでも部品の枠だけ 1 tick 遅れて出る (切り出しの前は同じ render で出ていた)。
//
// 結果不明は通信が切れたときに出るので、この部品の読み込みも同時に失敗しやすい。「もう一度支払わないで」の案内と再確認の
// ボタンが消えないよう、読めなければ同じ文言とボタンを最小の表示で出す。

import { PlainPanel } from '../PlainPanel';
import { safeDynamic } from '../safeDynamic';

export const PaymentStatusPanel = safeDynamic(
  'PaymentStatusPanel',
  () => import('../PaymentStatusPanel').then((m) => m.PaymentStatusPanel),
  ({ title, body, hint, identifier, explorerHref, explorerLabel, actionLabel, actionDisabled, onAction }) => (
    <PlainPanel
      title={title}
      lines={[body, hint, identifier]}
      href={explorerHref}
      hrefLabel={explorerLabel}
      actionLabel={actionLabel}
      actionDisabled={actionDisabled}
      onAction={onAction}
    />
  ),
);
