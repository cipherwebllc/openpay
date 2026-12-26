'use client';

import * as Sentry from '@sentry/nextjs';
import { useEffect, useSyncExternalStore } from 'react';

// 文言はここに直接置く: この画面は layout ごと置き換わるので next-intl の Provider が無く、messages を読めない。スタイルも、
// 読み込みに失敗した後で CSS が無いことがあるので、要素に直接書く。
const TEXT = {
  ja: {
    title: 'ページを表示できませんでした',
    body: '通信の状態を確かめて、読み込み直してください。',
    payment: 'お支払いの途中だった場合は、もう一度支払う前に、読み込み直した画面とウォレットの履歴で前の支払いを確かめてください。',
    reload: '読み込み直す',
  },
  en: {
    title: 'This page couldn’t be displayed',
    body: 'Check your connection and reload the page.',
    payment: 'If you were making a payment, check the reloaded page and your wallet history before paying again.',
    reload: 'Reload',
  },
} as const;

const subscribe = () => () => {};
const readLocale = () => (/^\/en(\/|$)/.test(window.location.pathname) ? 'en' : 'ja');

// React レンダリングエラーを Sentry に送信する Next.js App Router の境界。
// DSN 未設定時は Sentry.captureException が no-op になる。
export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  // 開いているページの言語 (URL の先頭)。server で描くときは URL を読めないので ja。
  const locale = useSyncExternalStore(subscribe, readLocale, () => 'ja' as const);
  const text = TEXT[locale];

  return (
    <html lang={locale}>
      <body style={{ margin: 0, background: '#f8fafc', color: '#0f172a', fontFamily: 'system-ui, sans-serif' }}>
        <title>{`${text.title} | OpenPay`}</title>
        <main style={{ maxWidth: '28rem', margin: '0 auto', padding: '20vh 1.5rem 2rem', lineHeight: 1.7 }}>
          <div role="alert">
            <h1 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700 }}>{text.title}</h1>
            <p style={{ margin: '1rem 0 0' }}>{text.body}</p>
            <p style={{ margin: '0.75rem 0 0', fontSize: '0.875rem', color: '#475569' }}>{text.payment}</p>
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ marginTop: '1.5rem', minHeight: '2.75rem', padding: '0 1.25rem', border: 0, borderRadius: '0.5rem', background: '#0f172a', color: '#fff', fontSize: '1rem', fontWeight: 600, cursor: 'pointer' }}
          >
            {text.reload}
          </button>
        </main>
      </body>
    </html>
  );
}
