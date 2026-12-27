'use client';

// 店頭のお客様向け呼出モニター。受注閲覧トークンまたは受取ウォレットの SIWE で feed を読み、
// 未配膳注文の 6 桁受付番号だけを「準備中 / 呼出中」に表示する。品目・金額・メモは描画しない。

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { env } from '@/lib/env';
import { useOrderFeed } from '@/hooks/useOrderFeed';
import { useSiweSession } from '@/hooks/useSiweSession';
import { isInvalidOrderTokenError, useOrderStaffToken } from '@/hooks/useOrderStaffToken';
import { OrderTokenSwitchCard } from '@/components/OrderTokenSwitchCard';
import { orderRowKey, type StoredOrder } from '@/lib/orderRelay';

const orderReceivedAt = (order: StoredOrder): number =>
  order.ts > 0 ? order.ts : Number.MAX_SAFE_INTEGER;
const orderReadyAt = (order: StoredOrder): number =>
  order.readyAt && order.readyAt > 0 ? order.readyAt : Number.MAX_SAFE_INTEGER;

export function OrderPickupMonitor({ initialToken }: { initialToken?: string }) {
  const t = useTranslations('OrderPickupMonitor');
  const tFulfillment = useTranslations('OrderFulfillment');
  const {
    isSignedIn,
    sessionAddress,
    signIn,
    isSigningIn,
    signInError,
    signInCheck,
    signInLastKnown,
    refreshSession,
    recheckSession,
  } = useSiweSession();
  // 未サインインが確定しているか (URL のトークンを保存してよいか)。isSignedIn は /me の取得とウォレットの
  // 復元が終わるまで false なので、決まる途中 ('resolving') と /me を取れなかったとき ('failed') は確定に
  // 数えない。signInCheck は /me の取り直しの間と取り直しの失敗も数える (前回の「セッションなし」の cache で
  // 保存しない)。
  const signedOutConfirmed =
    !isSignedIn && signInCheck !== 'resolving' && signInCheck !== 'failed';
  // 画面の表示用: 最後に取れた /me で見た未サインイン。/me を取り直すたびに表示中のカードを消さないよう、
  // 表示には signInCheck を使わない (取り直しの間に止まるのは保存だけ)。
  const signedOutShown =
    !isSignedIn && signInLastKnown !== 'resolving' && signInLastKnown !== 'failed';
  // kitchen / hall と同じ受注閲覧トークンを保持し、URL からは取り込み後に除去する。URL のトークンを保存
  // するのは未サインインが確定している間だけで、保存済みと違うときは上書きせず切り替えの確認を待つ
  // (pendingToken = まだ保存していない URL のトークン)。
  const { token, pendingToken, switchToPending, keepCurrent, discardInvalidToken } =
    useOrderStaffToken(initialToken, signedOutConfirmed, isSignedIn);
  // 「切り替える」。未サインインが確定していない間に押されたら hook は保存せずに覚えておき、確定したら
  // 切り替える。/me の最後の取得が失敗のままだと確定しないので、そのときは取り直す。
  const onSwitchShop = () => {
    switchToPending();
    if (signInCheck === 'failed') void refreshSession();
  };

  // サインイン済みのオーナーは保存済み token より SIWE を優先し、店舗の取り違えを防ぐ。
  // サインイン中は URL のトークンを保存せず保留のまま持つ (確認のカードも出さない)。同じ画面で
  // サインアウトして未サインインが確定すると、下の確認のカード / 失効の切り替えを通る。
  const tokenMode = env.enableOrderToken && Boolean(token) && !isSignedIn;
  const { feed } = useOrderFeed(
    sessionAddress,
    isSignedIn,
    8_000,
    tokenMode ? token : null,
    recheckSession,
  );

  // rotate/revoke 済み token は保存から破棄してサインイン要求へ戻す。KV 障害では破棄しない。
  // 切り替えの確認待ちの間に保存済みのトークンが失効と分かったら、確認なしで URL のトークンに切り替える
  // (確認待ちの間だけは再試行の終わりを待たず、最初の 401 = failureReason で切り替える)。
  const tokenExpired =
    (feed.isError && isInvalidOrderTokenError(feed.error)) ||
    (pendingToken !== null && isInvalidOrderTokenError(feed.failureReason));
  useEffect(() => {
    if (tokenMode && tokenExpired) discardInvalidToken();
  }, [tokenMode, tokenExpired, discardInvalidToken]);

  // 店員用リンクを保留していて、まだ何も出せない間は、サインインの案内も番号もカードも出さず、既存の
  // 読み込みの表示にする: (1) サインインの判定が一度も決まっていない (2) 保存済みのトークンが無く、
  // 未サインインの確定 (/me の取り直しを含む) を待っている。/me を取れなかったとき ('failed') は待っても
  // 決まらないので、ここで止めず下の今までどおりの表示へ進む (リンクは保存しない)。
  if (
    pendingToken !== null &&
    !isSignedIn &&
    (signInLastKnown === 'resolving' ||
      (!tokenMode && signInCheck !== 'failed' && signInLastKnown !== 'failed'))
  ) {
    return (
      <p className="py-16 text-center text-base text-slate-500">
        {tFulfillment('loading')}
      </p>
    );
  }

  if (!tokenMode && !isSignedIn) {
    return (
      <div className="rounded-3xl border border-slate-200 bg-white p-8 text-center">
        <p className="text-base text-slate-600">{tFulfillment('signInPrompt')}</p>
        <button
          type="button"
          onClick={() => void signIn(tFulfillment('signInStatement')).catch(() => {})}
          disabled={isSigningIn}
          className="mt-4 rounded-xl bg-brand px-5 py-2.5 text-base font-semibold text-white hover:bg-brand-dark disabled:opacity-50"
        >
          {isSigningIn ? tFulfillment('signingIn') : tFulfillment('signIn')}
        </button>
        {signInError ? (
          <p className="mt-3 text-sm text-red-600">{tFulfillment('signInError')}</p>
        ) : null}
      </div>
    );
  }

  // 確認待ちの間に保存済みのトークンが失効と分かった瞬間は、切り替えが終わるまで読み込みの表示にする。
  const switchPending = tokenMode && pendingToken !== null && signedOutShown;

  const feedStale = !switchPending && feed.isRefetchError;
  if (feed.isError && !feedStale && !(switchPending && tokenExpired)) {
    return (
      <p className="rounded-2xl border border-amber-300 bg-amber-50 px-5 py-4 text-base text-amber-800">
        {tFulfillment('loadError')}
      </p>
    );
  }

  // 保存済みのトークンがまだ有効か (feed を読めるか) を確かめている間は、番号もカードも出さない。
  if (feed.isPending || (switchPending && (tokenExpired || feed.data === undefined))) {
    return (
      <p className="py-16 text-center text-base text-slate-500">
        {tFulfillment('loading')}
      </p>
    );
  }

  // 保存済みと違う店員用リンクを開いた端末: 受付番号の代わりに、切り替えの確認を出す。
  if (switchPending) {
    return <OrderTokenSwitchCard size="monitor" onSwitch={onSwitchShop} onKeep={keepCurrent} />;
  }

  const activeOrders = (feed.data ?? []).filter((order) => !order.fulfilled);
  const preparingOrders = activeOrders
    .filter((order) => order.ready !== true)
    .sort((a, b) => orderReceivedAt(a) - orderReceivedAt(b));
  const callingOrders = activeOrders
    .filter((order) => order.ready === true)
    .sort(
      (a, b) =>
        orderReadyAt(a) - orderReadyAt(b) || orderReceivedAt(a) - orderReceivedAt(b),
    );

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-xl font-bold text-slate-900">{t('title')}</h1>
        <p className="mt-2 text-sm text-slate-500">{tFulfillment('autoRefresh')}</p>
      </header>
      {feedStale ? (
        <p role="status" className="rounded-2xl border border-amber-300 bg-amber-50 px-5 py-4 text-base text-amber-800">
          {tFulfillment('staleError')}
        </p>
      ) : null}

      <div className="grid grid-cols-1 gap-5 md:grid-cols-3 md:gap-7">
        <section
          aria-labelledby="pickup-preparing-heading"
          className="rounded-3xl border border-slate-200 bg-slate-50 p-5 sm:p-7 md:col-span-1 md:min-h-[68vh]"
        >
          <h2
            id="pickup-preparing-heading"
            className="text-2xl font-bold text-slate-700 sm:text-3xl"
          >
            {t('preparing')}
          </h2>
          {preparingOrders.length === 0 ? (
            <p className="mt-10 text-center text-base text-slate-500">{t('preparingEmpty')}</p>
          ) : (
            <ul className="mt-6 grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-3">
              {preparingOrders.map((order) => (
                <li
                  key={orderRowKey(order)}
                  className="rounded-2xl border border-slate-200 bg-white px-3 py-5 text-center font-mono text-3xl font-bold tracking-wider text-slate-600 shadow-sm"
                >
                  {order.orderId}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section
          aria-labelledby="pickup-calling-heading"
          className="rounded-3xl border border-emerald-200 bg-emerald-50 p-5 sm:p-7 md:col-span-2 md:min-h-[68vh]"
        >
          <h2
            id="pickup-calling-heading"
            className="text-3xl font-bold text-emerald-900 sm:text-4xl"
          >
            {t('calling')}
          </h2>
          {callingOrders.length === 0 ? (
            <p className="mt-12 text-center text-lg text-emerald-700/60">{t('callingEmpty')}</p>
          ) : (
            <ul className="mt-6 grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-4">
              {callingOrders.map((order) => (
                <li
                  key={orderRowKey(order)}
                  // 番号は 6 桁固定。vw 基準の clamp はタイル幅 (列数依存) と連動せず中間幅で
                  // はみ出す (実機報告)。列側を auto-fill minmax(14rem) で下限保証し、フォントは
                  // 14rem に必ず収まる固定サイズにする (幅が余れば列数が増える)。
                  className="flex min-h-32 items-center justify-center rounded-3xl bg-emerald-600 px-4 py-7 text-center font-mono text-5xl font-black tracking-wide text-white shadow-lg shadow-emerald-900/10 sm:min-h-40"
                >
                  {order.orderId}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
