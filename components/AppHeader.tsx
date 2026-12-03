'use client';

// AppShell の sticky 上部ヘッダー。
// 左: Logo (alt='OpenPay')。ページが自分の h1 を持たないときだけ h1 にする (下の pageHasH1)。
// 中: TopNav (md+ のみ、mobile では BottomNav が代替)。
// 右: WalletBadge + LocaleSwitcher + env pill。

import Link from 'next/link';
import NextImage from 'next/image';
import { useLocale } from 'next-intl';
import { LocaleSwitcher } from './LocaleSwitcher';
import { NewsBell } from './NewsBell';
import { TopNav } from './TopNav';
import { WalletBadge } from './WalletBadge';
import { env } from '@/lib/env';
import type { Locale } from '@/i18n';

// ブランド名はロケール非依存 (alt / aria-label の logo a11y 名)。i18n 経由で
// 別 namespace の "title" key を借りる必要は無く、ここで literal を保持する方が
// 結合度が低い。
const BRAND_NAME = 'OpenPay';

/**
 * pageHasH1: ページが自分の h1 (ページの題) を描くとき true。ロゴを h1 にせず div にして、h1 をページの題の 1 つにする
 * (検索とスクリーンリーダーに、ロゴ画像ではなくページの題を見出しとして渡す)。自分の h1 が無いページ (決済QR・スキャン・
 * 履歴・AI ストア等) は既定の false のまま = ロゴが唯一の h1 (外すと h1 の無いページになる)。
 */
export function AppHeader({ wide = false, pageHasH1 = false }: { wide?: boolean; pageHasH1?: boolean } = {}) {
  const locale = useLocale() as Locale;
  const Brand = pageHasH1 ? 'div' : 'h1';

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/70 bg-white/80 backdrop-blur-md supports-[backdrop-filter]:bg-white/70 print:hidden">
      {/* モバイル (iPhone 等の狭幅) では右側クラスタ (接続バッジ + 🔔 + 言語切替) が
          増えて溢れたため、padding/gap/ロゴ高を base で詰め sm+ で従来値へ戻す。
          ロゴは min-w-0 + flex-shrink で最終手段の圧縮を許し、言語切替が画面外へ
          飛び出すのを防ぐ。 */}
      {/* wide = ガイドの docs 型 (AppShell と同じく xl 以上で max-w-7xl・本文の 3 列と端をそろえる)。 */}
      <div className={`mx-auto flex max-w-5xl items-center gap-2 px-3 py-3 sm:gap-4 sm:px-4${wide ? ' xl:max-w-7xl' : ''}`}>
        <Brand className="min-w-0 flex-shrink">
          <Link
            href={`/${locale}`}
            prefetch={false}
            aria-label={BRAND_NAME}
            className="block"
          >
            <NextImage
              src="/logo.svg"
              alt={BRAND_NAME}
              width={205}
              height={48}
              priority
              className="h-6 w-auto sm:h-8"
            />
          </Link>
        </Brand>

        <div className="flex-1">
          <TopNav />
        </div>

        <div className="flex flex-shrink-0 items-center gap-1.5 text-xs text-slate-500 sm:gap-2">
          <WalletBadge />
          <NewsBell />
          <LocaleSwitcher />
          {/* 接続後はアドレスとチェーン名が並ぶので、タブレット幅 (〜1023px) では環境の表示を外して横にはみ出さない
              (チェーン名 (Polygon Amoy 等) で testnet だと分かる)。 */}
          <span className="hidden rounded-full bg-slate-200 px-2 py-1 font-mono text-slate-600 lg:inline">
            {env.networkEnv}
          </span>
        </div>
      </div>
    </header>
  );
}
