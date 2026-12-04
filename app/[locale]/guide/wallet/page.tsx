// /guide/wallet: 「ウォレットを選ぶ」お客様向けガイド (2026-10-13 user「ウォレットを選ぶだけでページ作った方が良い」)。
//
// content SOT は lib/walletGuide.ts (ja/en)。h1 は目次の名前 (lib/guideNav.ts)。「JPYC で支払う」と「モバイルオーダーのやり方」
// には短い案内とこのページへのリンクだけを置く (components/guide/WalletSummary)。
// お店の QR は、ウォレットのアプリの QR 読み取りでは開かないものがある (MetaMask は開ける・マイナウォレットなどは開けない) ので、
// 読み取り方の節で「スマホのカメラ」か「スキャンして支払う」を案内する。
// おすすめのウォレットの次に「お店の受け取り用」(#store-wallet・UPBOND Wallet) を置く (選ぶ話をまとめ、使い方の節の前に)。
// お客様の手順なので番号のバッジは blue (STEP_BADGE_CUSTOMER)。aria-label は使わない (名前は可視の文字・掟 8)。
// SEO 価値がある集客コンテンツなので noindex は設定しない (guide/* 共通方針)。
// 掟 3: このファイルは default / generateMetadata 以外を export しない。

import type { ReactNode } from 'react';
import type { Metadata } from 'next';
import { Camera, Globe, IdCard, ScanLine, Smartphone, Wallet } from 'lucide-react';
import { setRequestLocale } from 'next-intl/server';
import { AppShell } from '@/components/AppShell';
import { GuideFrame } from '@/components/guide/GuideFrame';
import { GuideCallout } from '@/components/guide/GuideCallout';
import { GuideActions, GuideLead, GuideSubtitle, GuideTitle } from '@/components/guide/GuideHeader';
import { GuideToc } from '@/components/guide/GuideToc';
import { STEP_BADGE_CUSTOMER, Section, StepList } from '@/components/guide/PosGuidePieces';
import { guideNavFor } from '@/lib/guideNav';
import { walletGuideContentFor, walletGuideMetadata } from '@/lib/walletGuide';
import { payGuideContentFor } from '@/lib/payGuide';
import { GuideCta } from '@/components/guide/GuideEnd';
import { GuideMoreLink } from '@/components/guide/GuideLink';
import { env } from '@/lib/env';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  setRequestLocale(locale);
  return walletGuideMetadata(locale);
}

// カードの左のマーク (飾りなので読み上げない・名前は隣の可視の文字)。MetaMask は接続ボタンと同じ同梱の公式 SVG
// (public/wallets/MetaMask.svg)。マイナウォレット・HashPort Wallet・Saify・UPBOND Wallet は公式ロゴの素材を入手していないので、一般のアイコン
// (マイナンバーカード = IdCard・財布 = Wallet・スマホのアプリ = Smartphone・ブラウザで使う = Globe) で代える。公式ロゴの素材を使ってよいと確かめられたら差し替える。
const ICON_TILE = 'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-50 ring-1 ring-slate-200/70';
const ICON_CLASS = 'h-5 w-5 text-slate-600';
const CARD_ICONS: Record<string, ReactNode> = {
  metamask: (
    // eslint-disable-next-line @next/next/no-img-element
    <img src="/wallets/MetaMask.svg" alt="" aria-hidden width={24} height={24} className="h-6 w-6 object-contain" />
  ),
  myna: <IdCard aria-hidden className={ICON_CLASS} />,
  hashport: <Wallet aria-hidden className={ICON_CLASS} />,
  saify: <Smartphone aria-hidden className={ICON_CLASS} />,
  upbond: <Globe aria-hidden className={ICON_CLASS} />,
  camera: <Camera aria-hidden className={ICON_CLASS} />,
  scan: <ScanLine aria-hidden className={ICON_CLASS} />,
};

// howTo (使い方の補足) があるカードは、本文の下に段落を分けて出す (長い本文を 1 段落に詰めない)。
function NamedCards({
  items,
}: {
  items: readonly { readonly id: string; readonly name: string; readonly body: string; readonly howTo?: string }[];
}) {
  return (
    <ul className="mt-4 space-y-3">
      {items.map((item) => (
        <li key={item.id} className="flex gap-3 rounded-xl bg-white p-4 shadow-card ring-1 ring-slate-200/70">
          <span className={ICON_TILE}>{CARD_ICONS[item.id]}</span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-900">{item.name}</p>
            <p className="mt-1 text-sm leading-relaxed text-slate-700">{item.body}</p>
            {item.howTo ? <p className="mt-2 text-sm leading-relaxed text-slate-700">{item.howTo}</p> : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

export default async function GuideWalletPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const c = walletGuideContentFor(locale);
  const pay = payGuideContentFor(locale);
  const nav = guideNavFor(locale);

  return (
    <AppShell wide pageHasH1>
      <GuideFrame locale={locale} current="wallet">
      <article className="mx-auto max-w-3xl">

        <header>
          <GuideTitle>{nav.items['wallet'].label}</GuideTitle>
          <GuideSubtitle>{c.subtitle}</GuideSubtitle>
          <GuideLead>{c.lead}</GuideLead>
          <GuideActions actions={[{ href: `/${locale}${c.scanCta.path}`, label: c.scanCta.label }]} />
        </header>

        <GuideToc title={nav.tocTitle} />

        <Section title={c.walletsTitle}>
          <p className="mt-3 text-sm leading-relaxed text-slate-700">{c.walletLead}</p>
          <NamedCards items={c.wallets} />
          <p className="mt-3 text-xs leading-relaxed text-slate-500">{c.walletNote}</p>
          {/* ウォレットの公式リンクは置かず、ウォレット準備〜換金・運用をまとめた運営者の note 記事へ (「JPYC で支払う」と同じ記事)。 */}
          <p className="mt-4">
            <GuideMoreLink href={c.noteLink.href} external>
              {c.noteLink.label}
            </GuideMoreLink>
          </p>
        </Section>

        {/* お店の受け取り用 (UPBOND Wallet)。/create の受取先の欄が空のときの「ウォレットをお持ちでない方へ」から #store-wallet で
            飛んでくる。注意 (受け取るチェーン・売上の移し方) を読んでから開けるよう、外のリンクは最後に置く。
            ガス代が無いときの「売上をほかのウォレットへ移す」(/create) への案内は flag が ON のときだけ (flag を外したら、見えない
            機能へのリンクを残さない・NEXT_PUBLIC_ なので build 時に決まり、flag を変えたら再デプロイで追従する)。2026-11-07 に UPBOND
            Wallet で署名が通らず外し、2026-12-04 に UPBOND Wallet から移せた (user 実機) ので戻した (DEPLOY_CHECKLIST §18.6)。 */}
        <Section title={c.storeTitle} id="store-wallet">
          <p className="mt-3 text-sm leading-relaxed text-slate-700">{c.storeBody}</p>
          <GuideCallout kind="warn">
            <p>{c.storeNote}</p>
            {env.enableSalesMove && (
              <>
                <p className="mt-2">{c.storeMoveNote}</p>
                <p className="mt-1">
                  <GuideMoreLink href={`/${locale}${c.storeMoveLink.path}`}>{c.storeMoveLink.label}</GuideMoreLink>
                </p>
              </>
            )}
          </GuideCallout>
          <p className="mt-4">
            <GuideMoreLink href={c.storeLink.href} external>
              {c.storeLink.label}
            </GuideMoreLink>
          </p>
        </Section>

        <Section title={c.scanTitle}>
          <p className="mt-3 text-sm leading-relaxed text-slate-700">{c.scanLead}</p>
          <NamedCards items={c.scanWays} />
          <GuideCallout kind="warn">{c.scanNote}</GuideCallout>
        </Section>

        <Section title={c.wcTitle}>
          <StepList steps={c.wcSteps} badgeClassName={STEP_BADGE_CUSTOMER} />
          <GuideCallout kind="tip">{c.wcTip}</GuideCallout>
        </Section>

        {/* 終わり方は「JPYC で支払う」と同じ帯 (文言も同じ・ほかのガイドと同じ型にそろえる・P6)。 */}
        <GuideCta title={pay.ctaTitle} action={{ href: `/${locale}${c.scanCta.path}`, label: c.scanCta.label }}>
          <p>{pay.ctaBody}</p>
        </GuideCta>
      </article>
      </GuideFrame>
    </AppShell>
  );
}
