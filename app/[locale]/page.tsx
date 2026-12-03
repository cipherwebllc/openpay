// トップページ = 紹介 LP。Server Component (LCP / SEO 優先)。
// AppShell (Client) の中に Server-rendered の各 Landing* セクションを並べる。
// 並び: ヒーロー → モバイルオーダー → 本文 → 使い方 → 料金 (5 つの場合) → FAQ → 信頼 (応援カードを含む締め) → スポンサー募集の小さな案内。

import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import { RouteMessages } from '@/i18n/RouteMessages';
import { AppShell } from '@/components/AppShell';
import { StructuredData } from '@/components/StructuredData';
import { LandingHero } from '@/components/LandingHero';
import { LandingAiAgents } from '@/components/LandingAiAgents';
import { LandingBenefits } from '@/components/LandingBenefits';
import { LandingFeatures } from '@/components/LandingFeatures';
import { LandingWhyStablecoin } from '@/components/LandingWhyStablecoin';
import { LandingCashComparison } from '@/components/LandingCashComparison';
import { LandingSellables } from '@/components/LandingSellables';
import { LandingUseCases } from '@/components/LandingUseCases';
import { LandingHowItWorks } from '@/components/LandingHowItWorks';
import { LandingMobileOrder } from '@/components/LandingMobileOrder';
import { LandingOrderLink } from '@/components/LandingOrderLink';
import { LandingFaq } from '@/components/LandingFaq';
import { LandingSupport } from '@/components/LandingSupport';
import { LandingTrust } from '@/components/LandingTrust';
import { LandingSponsorsNote } from '@/components/LandingSponsorsNote';
import { LandingBand } from '@/components/LandingSectionHeader';
import { LandingYourOpenPay } from '@/components/LandingYourOpenPay';

// トップの canonical と言語別 URL (2026-11-27)。layout に置くと全下層に継承されるので
// ページ単位で置く (app/[locale]/layout.tsx の注記)。title・OG は layout のものを継ぐ。
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const l = locale === 'en' ? 'en' : 'ja';
  return {
    alternates: {
      canonical: `/${l}`,
      languages: { ja: '/ja', en: '/en' },
    },
  };
}

export default async function HomePage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);

  return (
    <RouteMessages route="">
      <AppShell pageHasH1>
        {/* SEO/AIEO: SoftwareApplication + FAQPage の JSON-LD (表示 UI なし) */}
        <StructuredData />
        {/* 再訪の接続者だけに、ヒーローより前に「あなたの OpenPay」(道具への近道 + 今日の売上・plans/lp-polish-2026-09.md P4a)。
            出すかどうかは描画前 script で決め、最初の描画から場所を取る (後から押し下げない)。未接続の訪問者には描かない (LP 不変)。
            ヒーローの下だと PC ではヒーローの画像の下 (1 画面目の外) になり、戻ってきた人が自分の道具へすぐ行けない。 */}
        <LandingYourOpenPay />
        <LandingHero />
        {/* 市場レートの帯はトップから外した (初めての訪問者の判断に要らない・2026-10-12 user 裁定)。 */}
        {/* 決済 QR はコモディティ化 (競合も 0% JPYC QR)。差別化はその先の店舗オペレーション =
            モバイル注文を Hero 直下へ昇格し「決済だけでない深さ」を最初に見せる (定番/インフラ positioning)。 */}
        <LandingMobileOrder />
        {/* 注文リンク (LINE・DM の通販の注文) の入口を 1 枚だけ。モバイルオーダーの章の隣に置き、主役は割らない (2026-11-05)。 */}
        <LandingOrderLink />
        {/* モバイル注文の直後に「売上を待たない。」を見出しにした導入メリット (旧: 1 行だけの独立節を統合・
            plans/lp-polish-2026-09.md P1)。即時着金の価値と、店舗・顧客の実利を 1 か所で見せる。 */}
        {/* 章「店舗の実利」を白の帯でまとめる (地色と交互にしてリズムを作る・plans/lp-polish-2026-09.md P2)。 */}
        <LandingBand>
          <LandingBenefits />
          <LandingCashComparison />
          {/* 総合案内化 P1 (plans/site-ia-guides-ruling.md): 初訪問者の前提知識「なぜステーブルコイン/JPYCとは」。
              お店向けの 2 節 (導入メリット・現金比較) を続けて読ませ、前提知識はその後ろに置く (2026-10-25)。 */}
          <LandingWhyStablecoin />
        </LandingBand>
        {/* 販売セクション (plans/lp-restructure-ruling.md P2)。店舗向けの後に
            「決済だけでなく販売プラットフォーム」への広がりを見せる。カテゴリは
            storeMeta から自動生成 (裁定 M2)・Store flag OFF では非表示。 */}
        <LandingSellables />
        {/* 販売の直後に AI 時代 (x402/AIストア/API 販売) を続け、「人にも AI にも売れる」
            流れで読ませる (LP 再構成 P3・提案順: 販売→AI→シーン→3 ステップ)。 */}
        <LandingAiAgents />
        {/* 特長 3 カードは FAQ 等と一部重複するが「わかりやすさ優先で残す」(2026-08-05 user 裁定)。 */}
        {/* 章「しくみと活用例」も白の帯。 */}
        <LandingBand>
          <LandingFeatures />
          <LandingUseCases />
        </LandingBand>
        {/* 3 ステップは「使いたくなった読者」への締め (シーンの後・料金と FAQ の前)。ガイドへの入口 4 枚 (導入前チェックリスト・
            決済QR・レジとモバイルオーダー・クリエイター) もここだけに置く (入口を 1 か所に・plans/lp-polish-2026-10.md P1-2)。 */}
        <LandingHowItWorks />
        {/* 料金 (5 つの場合) は FAQ の前: 「はじめ方」を読んだ直後の判断材料として数字を先に見せる (2026-10-12)。
            運営の応援カードは料金の話ではないので、締め (LandingTrust) に置く。 */}
        <LandingSupport />
        <LandingFaq />
        <LandingTrust />
        {/* 締めの後に、スポンサー・広告掲載の募集 (/sponsors) への小さな案内 (節にしない・2026-11-18 user 裁定の第 1 段)。 */}
        <LandingSponsorsNote />
      </AppShell>
    </RouteMessages>
  );
}
