// チップの完了の欄 (完了後だけ・First Load JS から外す)。読めなければ、題・お礼・Tx・読み込み直しの案内とボタンを最小の表示で
// 出す。復元した支払いでは大きな完了画面が出ず、この欄だけが完了を伝える。

import { PlainPanel } from '../PlainPanel';
import { safeDynamic } from '../safeDynamic';

export const TipSuccessPanel = safeDynamic(
  'TipSuccessPanel',
  () => import('../TipSuccessPanel').then((m) => m.TipSuccessPanel),
  ({ title, reload, thanks, thanksUrl, openLinkLabel, txLabel, txHash }) => (
    <PlainPanel
      title={title}
      lines={[reload?.body, thanks, txHash && `${txLabel}: ${txHash}`]}
      href={thanksUrl}
      hrefLabel={openLinkLabel}
      actionLabel={reload?.label}
      onAction={() => window.location.reload()}
    />
  ),
);
