'use client';

// 決済成功時の PayPay 風 大型 overlay (SuccessOverlay) の「描画するか / どの値で出すか」を
// 1 箇所に集約した薄いラッパ (Phase 1.4)。PaymentForm / CheckoutForm / TipForm がそれぞれ
// gasless / relay / standard の各経路ごとに `{!overlayDismissed && <経路ガード> && <SuccessOverlay .../>}`
// を 3 連 (tip は 1) で複製していたのを、mode 中立に正規化した overlay payload 1 個 + dismissed
// フラグへ寄せる。
//
// 各 form 側で経路に応じた payload (= 表示額 / 各 hash / block / explorer / 店舗アドレス) を
// 解決して渡し、未成功 (txHash 無し等) のときは payload=null にする。描画条件・SuccessOverlay へ
// 渡す props は従来と byte 一致 (relay は userOpHash/blockNumber を省く = undefined、standard は
// userOpHash を省く、tip は merchantAddress を省く — いずれも payload に該当フィールドを載せない
// ことで再現する)。
//
// SuccessOverlay は遅延ロードする (bundle 予算・読めなければ最小の完了の表示 = safeDynamic)。各 form は
// 個別に dynamic import していたが、本ラッパ内に 1 度だけ集約する。ラッパ自身は描画選択のみで
// 重い依存を持たないため、各 form は静的 import して良い (SuccessOverlay の重いグラフは dynamic
// chunk に残る = First Load JS は不変)。

import { useTranslations } from 'next-intl';
import { PayerReceiptCompletion } from './checkout/payerReceiptCompletionLazy';
import { PaymentStatusPanel } from './checkout/paymentStatusPanelLazy';
import type { NotifyShopData } from './NotifyShopButton';
import { safeDynamic } from './safeDynamic';

// 出たら focus を移す (画面の外にあっても見える所へ動き、読み上げもされる)。描き直しで奪わないよう module に 1 つだけ置く。
const focusOnMount = (el: HTMLElement | null) => el?.focus();

/** 大きな完了画面を出せなかったときの、最小の完了の表示。 */
function MinimalSuccess({ amountDisplay, txHash, orderNo }: PaymentSuccessOverlayPayload) {
  const t = useTranslations('SuccessOverlay');
  return (
    <div
      ref={focusOnMount}
      tabIndex={-1}
      role="status"
      data-minimal-success
      className="rounded-xl bg-emerald-700 p-4 text-center text-white"
    >
      <p className="text-2xl font-bold">{t('title')}</p>
      <p className="text-3xl font-bold">{amountDisplay}</p>
      {orderNo && <p>{t('orderNoLabel')}: {orderNo}</p>}
      <p className="break-all text-xs">{t('txHashLabel')}: {txHash}</p>
    </div>
  );
}

const SuccessOverlay = safeDynamic(
  'SuccessOverlay',
  () => import('./SuccessOverlay').then((m) => m.SuccessOverlay),
  (props) => <MinimalSuccess {...props} />,
);

/**
 * 支払いのボタンを押した時に、完了・確認待ちの部品を先に読んでおく (通信が切れてからでは読めない。押さない人の読み込みは
 * 増やさない)。待たず、失敗も投げない。
 */
export function preloadPaymentParts(resultPanel?: { preload: () => void }): void {
  SuccessOverlay.preload();
  PaymentStatusPanel.preload();
  PayerReceiptCompletion.preload();
  resultPanel?.preload();
}

/**
 * mode 中立に正規化した overlay 表示 payload。各経路の差異 (relay は userOpHash/blockNumber 無し、
 * standard は userOpHash 無し、tip は merchantAddress 無し) は該当フィールドを省く (undefined) ことで
 * 表現し、SuccessOverlay 側の「undefined なら行を省く」挙動でそのまま再現する。
 */
export type PaymentSuccessOverlayPayload = {
  /** 巨大表示する支払額 (各 form が fmt 済の文字列。tip は submit 時点の固定値)。 */
  amountDisplay: string;
  txHash: string;
  userOpHash?: string;
  blockNumber?: bigint;
  explorerBase?: string;
  merchantAddress?: string;
  /** 受付番号 (受け渡し照合用)。checkout で order_id があるときのみ。無ければ行を省く。 */
  orderNo?: string;
};

export function PaymentSuccessOverlay({
  dismissed,
  payload,
  notify,
  onDismiss,
}: {
  /** ユーザが 1 度閉じたか (閉じたら以降は inline panel のみ)。 */
  dismissed: boolean;
  /** 成功時の正規化 payload。未成功 (txHash 未確定等) のときは null で何も描画しない。 */
  payload: PaymentSuccessOverlayPayload | null;
  /** 遠隔の注文で「注文を送る / お店に知らせる」を出す (checkout の注文リンクなど・SuccessOverlay へ素通し)。 */
  notify?: NotifyShopData;
  onDismiss: () => void;
}) {
  if (dismissed || !payload) return null;
  return (
    <SuccessOverlay
      amountDisplay={payload.amountDisplay}
      txHash={payload.txHash}
      userOpHash={payload.userOpHash}
      blockNumber={payload.blockNumber}
      explorerBase={payload.explorerBase}
      merchantAddress={payload.merchantAddress}
      orderNo={payload.orderNo}
      notify={notify}
      onDismiss={onDismiss}
    />
  );
}
