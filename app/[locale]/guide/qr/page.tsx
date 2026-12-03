// /guide/qr: 「決済QR」シンプルな JPYC 受け取り向け LP 兼ガイド (P4 新設)。
//
// content SOT は lib/qrGuide.ts (ja/en 同梱)。利用料は掟 14 フェンス済みの
// Landing.supportFeePay* を、対応通貨・チェーンは Landing.faqA2 をそのまま描画する
// (数値・チェーン一覧の直書きを増やさない — plans/site-ia-guides-ruling.md N7)。
// ガイドには飾りの写真を置かない (ページの頭を軽くする・plans/guide-ux-polish-2.md P5)。写真はトップ (LP) に残す。
// SEO 価値がある集客コンテンツなので noindex は設定しない (guide/* 共通方針)。
// 掟 3: このファイルは default / generateMetadata 以外を export しない。

import { LANDING_PAYMENT_FEE_VALUES } from '@/lib/legal';
import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { AppShell } from '@/components/AppShell';
import { GuideFrame } from '@/components/guide/GuideFrame';
import { guideLinkFor, guideNavFor } from '@/lib/guideNav';
import { GuideFeeList } from '@/components/guide/GuideFee';
import { GUIDE_PRIMARY_ACTION, GUIDE_SECONDARY_ACTION, GuideLead, GuideSubtitle, GuideTitle, GuideAudience, GuideFeatureList } from '@/components/guide/GuideHeader';
import { GuideCta, GuideRelated } from '@/components/guide/GuideEnd';
import { BulletList, STEP_BADGE_CUSTOMER, Section, StepLines } from '@/components/guide/PosGuidePieces';
import { GuideVideo } from '@/components/guide/GuideVideo';
import { HOWTO_VIDEO_UI, howtoVideoFor } from '@/lib/howtoVideos';
import { qrGuideContentFor, qrGuideMetadata } from '@/lib/qrGuide';
import { GuideCallout } from '@/components/guide/GuideCallout';
import { GuideDisclosure } from '@/components/guide/GuideDisclosure';
import { splitBeforeSentence } from '@/lib/guideText';
import { GuideToc } from '@/components/guide/GuideToc';
import { GuideMoreLink } from '@/components/guide/GuideLink';

// JPYC 社の発表 (2026-10-09・割引などの優遇についての同社の考え方と導入店向け相談窓口)。窓口のメールアドレスは
// 載せずに発表へリンクする (公開の連絡先にメールアドレスを書かない方針)。
const JPYC_DISCOUNT_RELEASE_URL = 'https://prtimes.jp/main/html/rd/p/000000332.000054018.html';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  setRequestLocale(locale);
  return qrGuideMetadata(locale);
}

export default async function GuideQrPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const c = qrGuideContentFor(locale);
  const video = howtoVideoFor(locale, 'qr');
  const tLanding = await getTranslations({ locale, namespace: 'Landing' });
  // 対応通貨の開示 (faqA2・文言は不変) は、通貨とチェーンの文を見せ、他チェーンから払うとき (CCTP)・Arc の細部を「くわしく」へ。
  const [chainsHead, chainsDetails] = splitBeforeSentence(tLanding('faqA2', LANDING_PAYMENT_FEE_VALUES), 'CCTP');


  return (
    <AppShell wide pageHasH1>
      <GuideFrame locale={locale} current="qr">
      <article className="mx-auto max-w-3xl">

        <header>
          <GuideTitle>{guideNavFor(locale).items['qr'].label}</GuideTitle>
          <GuideSubtitle>{c.heroTitle}</GuideSubtitle>
          <GuideLead>
            {c.heroLead}
          </GuideLead>
          <div className="mt-6 flex flex-wrap gap-3">
            <Link
              href={`/${locale}/create`}
              prefetch={false}
              className={GUIDE_PRIMARY_ACTION}
            >
              {c.heroCtaCreate}
            </Link>
            <Link
              href={`/${locale}/scan`}
              prefetch={false}
              className={GUIDE_SECONDARY_ACTION}
            >
              {c.heroCtaScan}
            </Link>
          </div>
          {/* 対象者の札は行動ボタンの下 (主ボタンを札の 2〜3 行で押し下げない・P7)。 */}
          <GuideAudience title={c.forWhoTitle} chips={c.forWhoChips} />
        </header>

        <GuideToc title={guideNavFor(locale).tocTitle} />

        <Section title={c.featuresTitle}>
          {/* 「売上履歴」の項目は、履歴に出ない入金をまとめたガイド (/guide/history) へ続く。 */}
          <GuideFeatureList
            items={c.features.map(({ guide, ...f }) => (guide ? { ...f, link: guideLinkFor(locale, guide) } : f))}
          />
        </Section>

        {/* 動画は「できること」の後 (ページの頭は文字と行動ボタンだけにして軽くする・P5)。 */}
        {video && (
          <Section title={HOWTO_VIDEO_UI.sectionTitle} toc={false}>
            <GuideVideo video={video} />
          </Section>
        )}

        <Section title={c.receiveFlowTitle}>
          <StepLines steps={c.receiveFlowSteps} />
        </Section>

        <Section title={c.payFlowTitle}>
          <StepLines steps={c.payFlowSteps} badgeClassName={STEP_BADGE_CUSTOMER} />
        </Section>

        <Section title={c.feeTitle}>
          <GuideFeeList
            items={[
              {
                focal: tLanding('supportFeePayFocal', LANDING_PAYMENT_FEE_VALUES),
                title: tLanding('supportFeePayTitle'),
                body: tLanding('supportFeePayBody', LANDING_PAYMENT_FEE_VALUES),
              },
            ]}
            note={tLanding('supportFeeNote')}
            pricingHref={`/${locale}/pricing`}
            pricingLabel={tLanding('supportFeeDetailsLink')}
          />
        </Section>

        <Section title={c.discountTitle} id="jpyc-discount">
          <p className="mt-3 text-sm leading-relaxed text-slate-700">{c.discountLead}</p>
          <BulletList items={c.discountPoints} marker="•" />
          <GuideCallout kind="warn">
            <p>{c.discountCaution}</p>
            <p className="mt-1">
              <GuideMoreLink href={JPYC_DISCOUNT_RELEASE_URL} external>
                {c.discountSourceLabel}
              </GuideMoreLink>
            </p>
          </GuideCallout>
        </Section>

        <Section title={c.currenciesTitle}>
          <p className="mt-3 text-sm leading-relaxed text-slate-700">{chainsHead}</p>
          {chainsDetails ? (
            <GuideDisclosure variant="subtle" summary={c.currenciesDetailsLabel}>
              <p className="text-sm leading-relaxed">{chainsDetails}</p>
            </GuideDisclosure>
          ) : null}
        </Section>

        <GuideCta title={c.ctaTitle} action={{ href: `/${locale}/create`, label: c.ctaLabel }}>
          <p>{c.ctaBody}</p>
        </GuideCta>
        <GuideRelated locale={locale} current="qr" links={['start', 'shop', 'pos']} />
      </article>
      </GuideFrame>
    </AppShell>
  );
}
