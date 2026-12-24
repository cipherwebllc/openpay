// /pay の支払いの結果の欄 (完了後だけ・First Load JS から外す)。読めなければ、題・結果の行・読み込み直しの案内とボタンを最小の
// 表示で出す。復元した支払いでは大きな完了画面が出ず、この欄だけが完了を伝える。

import { PlainPanel } from '../PlainPanel';
import { safeDynamic } from '../safeDynamic';

export const PaymentResultPanel = safeDynamic(
  'PaymentResultPanel',
  () => import('../PaymentResultPanel').then((m) => m.PaymentResultPanel),
  ({ title, reload, rows }) => (
    <PlainPanel
      title={title}
      lines={[reload?.body, ...rows.map((row) => `${row.label}: ${row.value}`)]}
      actionLabel={reload?.label}
      onAction={() => window.location.reload()}
    />
  ),
);
