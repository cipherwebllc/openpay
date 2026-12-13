import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import { createTranslator } from 'next-intl';
import { renderWithIntl } from '../_helpers/i18n';
import { expectTipFeeScopedByToken } from '../_helpers/tipDisclosure';
import TermsPage from '@/app/[locale]/terms/page';
import PrivacyPage from '@/app/[locale]/privacy/page';
import DisclaimerPage from '@/app/[locale]/disclaimer/page';
import TokuteiPage from '@/app/[locale]/tokutei/page';
import { polygon, avalanche } from 'viem/chains';
import {
  LEGAL_ENTITY,
  DISCLOSED_TIP_FEE_MODELS,
  DISCLOSED_RECOVER_FEE,
  DISCLOSED_STORE_USDC_PAYMENT,
  DISCLOSED_DUAL_RAIL_USDC,
  DISCLOSED_LICENSE_NFT,
  LANDING_PAYMENT_FEE_VALUES,
} from '@/lib/legal';
import { TOKEN_DEPLOYMENTS } from '@/lib/tokens';
import { USDC_CHAINS, arc, arcTestnet, chainForSlug } from '@/lib/chains';

// Arc は merchant USDC でも paymasterMode='unavailable' (standard 固定・顧客が USDC でガスを直接負担)。
const ARC_CHAIN_IDS = new Set<number>([arc.id, arcTestnet.id]);

describe('Legal pages', () => {
  // 2026-10-07: レジの通常決済の利用料 (2026 年 7 月から 1%) を廃止。無料の例外はモバイル注文だけになり、
  // レジの廃止は日付と過去分の注記つきで明記する (値下げでも過去分の課金を黙って消さない)。
  it.each(['ja', 'en'] as const)('%s: Terms/特商法/免責は レジの通常決済の利用料の廃止日と過去分を明記する', async (locale) => {
    const m = locale === 'ja' ? (await import('@/messages/ja.json')).default : (await import('@/messages/en.json')).default;
    for (const body of [m.Terms.article3.body, m.Terms.article5.body, m.Disclaimer.section7.body, m.Tokutei.rows.price.value]) {
      expect(body).toContain(locale === 'ja'
        ? '2026 年 10 月 7 日以降のご利用分から OpenPay 利用料は発生しません (2026 年 7 月のご利用分から同年 10 月 6 日までのご利用分には'
        : 'also have no OpenPay usage fee for usage from October 7, 2026 (for usage from July 2026 through October 6, 2026, 1% of the payment was charged');
      expect(body).toContain(locale === 'ja' ? 'モバイル注文以外の通常決済では、レジ (店頭POS)・決済QR (/pay)' : 'For standard payments outside mobile orders, the register (in-store POS), payment QR (/pay)');
    }
  });

  it.each(['ja', 'en'] as const)('%s: standard fee exemptions exclude only mobile orders; register standard is free from 2026-10-07', async (locale) => {
    const m = locale === 'ja' ? (await import('@/messages/ja.json')).default : (await import('@/messages/en.json')).default;
    for (const body of [m.Terms.article3.body, m.Terms.article5.body, m.Disclaimer.intro, m.Disclaimer.section7.body, m.Tokutei.rows.price.value]) {
      expect(body).toMatch(locale === 'ja'
        ? /モバイル注文を除[くき]/
        : /outside mobile orders/);
      expect(body).not.toMatch(locale === 'ja' ? /レジ・モバイル注文を除/ : /outside register JPYC/);
      expect(body).not.toContain(locale === 'ja'
        ? '通常決済 (ガスあり) モードであっても、2026 年 7 月のご利用分から、ガスレス決済と同じ'
        : 'from the July 2026 usage period the same OpenPay usage fee as gasless');
      expect(body).not.toContain(locale === 'ja'
        ? 'および通常決済（ガスあり）モードのご利用は無料です'
        : 'and the use of Standard Payment (with Gas) mode are free');
    }
  });

  describe('Terms (利用規約)', () => {
    it.each(['ja', 'en'] as const)('%s: Article 13 (18) and privacy explain external delivery and holder disclosure', async (locale) => {
      const messages = locale === 'ja' ? (await import('@/messages/ja.json')).default : (await import('@/messages/en.json')).default;
      const body = messages.Terms.article13.body;
      expect(body.match(/\(18\)/g)).toHaveLength(1);
      const clause = body.split('(18)')[1];
      for (const text of locale === 'ja'
        ? ['出品者が運営', '可用性', '60秒', 'ウォレットアドレス・商品・版・時刻', '保管・配信しません', '引渡し義務', '(6)', '第三者', '即時に回収', '購入歴のない保有者', '(14)', '(7)', '(11)']
        : ['seller operates', 'availability', '60 seconds', 'wallet address, product, revision and timestamps', 'does not store or serve', 'responsible for delivery', '(6)', 'third parties', 'not immediately recalled', 'holder without a purchase history', '(14)', '(7)', '(11)']) expect(clause).toContain(text);
      renderWithIntl(<TermsPage />, { locale });
      expect(screen.getByText((_, element) => element?.tagName === 'P' && !!element.textContent?.includes('(18)'))).toHaveTextContent(clause);
      expect(LEGAL_ENTITY.termsEffectiveDate).toBe('2026-11-20');
      expect(messages.Privacy.section3.body).toContain(locale === 'ja' ? '購入歴のないライセンス保有者' : 'license holders without a purchase history');
      expect(LEGAL_ENTITY.privacyEffectiveDate).toBe('2026-12-02');
    });

    it('第13条: license の政策値・売り手・権利・返金・公開情報を同じ namespace 内で固定する', async () => {
      const ja = (await import('@/messages/ja.json')).default.Terms.article13.body;
      const en = (await import('@/messages/en.json')).default.Terms.article13.body;
      const d = DISCLOSED_LICENSE_NFT;
      const clause = (body: string, n: number) => body.split('(' + n + ')')[1]?.split('(' + (n + 1) + ')')[0] ?? '';
      for (const body of [ja, en]) {
        for (const fact of [d.chainName, d.testChainName, d.asset, d.standard, d.minPriceJpyc.toLocaleString('en-US'), d.maxSupply.toLocaleString('en-US')]) expect(clause(body, 16)).toContain(fact);
      }
      expect(d).toMatchObject({ chainId: 137, testChainId: 80002, minSupply: 1, transferableByDefault: false, usageCountsOrBalances: false });
      expect(clause(ja, 11)).toContain('当社は売り手'); expect(clause(en, 11)).toContain('acts as the seller');
      expect(clause(ja, 12)).toContain('当事者ではなく'); expect(clause(en, 12)).toContain('not a party');
      expect(clause(ja, 12)).toContain('保証しません'); expect(clause(en, 12)).toContain('does not guarantee');
      expect(clause(ja, 13)).toContain('発行遅延・失敗により無効にはなりません'); expect(clause(en, 13)).toContain('Rights arise at purchase');
      expect(clause(ja, 14)).toContain('購入ウォレット'); expect(clause(en, 14)).toContain('bound to the purchasing wallet');
      expect(clause(ja, 14)).toContain('ライセンスの移転'); expect(clause(en, 14)).toContain('transfers that license');
      expect(clause(ja, 14)).toContain('投資'); expect(clause(en, 14)).toContain('not offered for investment');
      expect(clause(ja, 15)).toContain('出品者の負担による別送金'); expect(clause(en, 15)).toContain('separate transfers funded by the seller');
      expect(clause(ja, 15)).toContain('利用回数・残高を持たせません'); expect(clause(en, 15)).toContain('usage counts or balances');
      expect(clause(ja, 17)).toContain('公開台帳'); expect(clause(en, 17)).toContain('public ledger');
      expect(clause(ja, 17)).toContain('公開 Verify API'); expect(clause(en, 17)).toContain('public Verify API');
      expect(clause(ja, 16)).toContain('法的適合性の認定を意味しません'); expect(clause(en, 16)).toContain('not legal clearance');
      expect(LEGAL_ENTITY.termsEffectiveDate).toBe('2026-11-20');
    });
    it.each(['ja', 'en'] as const)('%s: 第 14 条 (アップロードした画像) が render され、プライバシーに画像の取得・公開・委託・外部送信・保管がある', async (locale) => {
      const messages = locale === 'ja' ? (await import('@/messages/ja.json')).default : (await import('@/messages/en.json')).default;
      const article = messages.Terms.article14.body;
      for (const text of locale === 'ja'
        ? ['画像の欄から画像をアップロード', '表明し保証', '予告なく削除', '自動では削除されず', 'キャッシュ', '継続を保証せず']
        : ['upload images from the image fields', 'represent and warrant', 'without notice, delete', 'not deleted automatically', 'caches', 'does not guarantee continued']) {
        expect(article).toContain(text);
      }
      renderWithIntl(<TermsPage />, { locale });
      expect(screen.getByText(messages.Terms.article14.title)).toBeInTheDocument();
      expect(screen.getByText((_, element) => element?.tagName === 'P' && element.textContent === article)).toBeInTheDocument();
      const privacy = messages.Privacy;
      const ja14 = locale === 'ja';
      expect(privacy.section1.body).toContain(ja14 ? '(12) 画像のアップロード機能' : '(12) When the image upload feature is used');
      expect(privacy.section1.body).toContain(ja14 ? '端末内で描き直し' : "redrawn on the user's device");
      expect(privacy.section1.body).toContain(ja14 ? '複数の URL を知る第三者は、それらが同じウォレットからアップロードされたことを知り得ます' : 'a third party who knows several of the URLs can tell');
      expect(privacy.section2.body).toContain(ja14 ? '(14) アップロードされた画像は' : '(14) Uploaded images are published');
      expect(privacy.section2.body).toContain(ja14 ? 'URL を知る誰でも閲覧できる' : 'anyone who knows the URL');
      // (10) の非公開は商品本文だけ (購入者・有効なライセンスの保有者に提供・出品者は管理画面で確認)。一覧には表紙・商品ページには追加の画像も。
      expect(privacy.section2.body).toContain(ja14 ? '有効なライセンスの保有者への提供' : 'holders of a valid license');
      expect(privacy.section2.body).toContain(ja14 ? '表紙の画像はストアの一覧に、追加の画像を含む画像は商品ページに掲載します' : 'together with the cover image, is shown in the Store list');
      expect(privacy.section3.body).toContain('Vercel Blob');
      expect(privacy.sectionExternal.body).toContain('Vercel Blob');
      expect(privacy.sectionExternal.body).toContain(ja14 ? '画像の URL を含む閲覧の情報' : 'including the image URL');
      expect(privacy.section4.body).toContain(locale === 'ja' ? '「アップロードした画像」から削除するまで' : 'until the user deletes them from “Uploaded images”');
    });
    it('ja: h1 と 11 条すべての title が render される', () => {
      renderWithIntl(<TermsPage />, { locale: 'ja' });
      expect(
        screen.getByRole('heading', { level: 1, name: '利用規約' }),
      ).toBeInTheDocument();
      // 11 条すべて
      for (let n = 1; n <= 11; n++) {
        expect(
          screen.getByRole('heading', {
            level: 2,
            name: new RegExp(`第 ${n} 条`),
          }),
        ).toBeInTheDocument();
      }
      // 事業者名が footer 領域に表示
      expect(screen.getAllByText(LEGAL_ENTITY.companyName).length).toBeGreaterThan(0);
    });

    it('en: h1 が Terms of Service、第 1..11 条の英訳 heading が出る', () => {
      renderWithIntl(<TermsPage />, { locale: 'en' });
      expect(
        screen.getByRole('heading', { level: 1, name: 'Terms of Service' }),
      ).toBeInTheDocument();
      for (let n = 1; n <= 11; n++) {
        // "Article 1" は "Article 10" / "Article 11" にも prefix match して
        // しまうので、直後に space + open-paren を要求して anchored にする。
        expect(
          screen.getByRole('heading', {
            level: 2,
            name: new RegExp(`^Article ${n} \\(`),
          }),
        ).toBeInTheDocument();
      }
    });

    it('施行日が表示される', () => {
      renderWithIntl(<TermsPage />, { locale: 'ja' });
      expect(
        screen.getByText(
          new RegExp(`施行日:\\s*${LEGAL_ENTITY.termsEffectiveDate}`),
        ),
      ).toBeInTheDocument();
    });

    it('第13条: Store USDC の Base・0%・JPYC換算・取消不能・損失帰属を ja/en で固定する', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      const disclosed = DISCLOSED_STORE_USDC_PAYMENT;
      const feePercent = disclosed.openPayFeeBps / 100;

      expect(disclosed.chainId).toBe(8453);
      expect(ja.Terms.article13.body).toContain(disclosed.chainName);
      expect(ja.Terms.article13.body).toContain(disclosed.asset);
      expect(ja.Terms.article13.body).toContain(`${feePercent}%（無料）`);
      expect(ja.Terms.article13.body).toContain(
        `${disclosed.priceAsset} 建ての表示価格`,
      );
      expect(ja.Terms.article13.body).toContain('技術上取り消すことができません');
      expect(ja.Terms.article13.body).toContain('受取後の USDC の価格変動および保有リスクは出品者が負担');
      expect(ja.Terms.article13.body).toContain('脱ペッグ');

      expect(en.Terms.article13.body).toContain(disclosed.chainName);
      expect(en.Terms.article13.body).toContain(disclosed.asset);
      expect(en.Terms.article13.body).toContain(`${feePercent}% (free)`);
      expect(en.Terms.article13.body).toContain(
        `${disclosed.priceAsset}-denominated listed price`,
      );
      expect(en.Terms.article13.body).toMatch(/technically irreversible/i);
      expect(en.Terms.article13.body).toMatch(
        /seller bears USDC price and holding risk after receipt/i,
      );
      expect(en.Terms.article13.body).toMatch(/de-peg/i);
    });

    it('第5条(10): dual-rail USDC 併売の Base・0%・直接送金・(9) 不適用・取消不能を ja/en で固定する', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      const disclosed = DISCLOSED_DUAL_RAIL_USDC;
      const feePercent = disclosed.openPayFeeBps / 100;

      expect(disclosed.chainId).toBe(8453);
      expect(ja.Terms.article5.body).toContain(`${disclosed.chainName} チェーン上の ${disclosed.asset}`);
      expect(ja.Terms.article5.body).toContain(`USDC 決済における当社の利用料は ${feePercent}%（無料）`);
      expect(ja.Terms.article5.body).toContain('出品者の指定ウォレットへ直接送金');
      expect(ja.Terms.article5.body).toContain('x402 ファシリテーター利用料（JPYC）は適用されません');
      expect(ja.Terms.article5.body).toContain('第 10 条の変更手続に従い事前に告知');
      expect(ja.Terms.article5.body).toContain('USDC 送金は技術上取り消すことができません');

      expect(en.Terms.article5.body).toContain(`${disclosed.asset} on the ${disclosed.chainName} chain`);
      expect(en.Terms.article5.body).toContain(`fee on these USDC payments is ${feePercent}% (free)`);
      expect(en.Terms.article5.body).toMatch(/directly from the buyer to the lister's designated wallet/);
      expect(en.Terms.article5.body).toMatch(/x402 facilitator fee \(JPYC\) in paragraph \(9\) does not apply/);
      expect(en.Terms.article5.body).toMatch(/amendment procedure in Article 10/);
      expect(en.Terms.article5.body).toMatch(/USDC transfers are technically irreversible/);

      // 出品者が Arc も有効にした出品: Circle Gateway の残高から払い、売上は出品者の Gateway 残高 (引き出しは出品者)。
      // (4) が「本条 (10)」を参照するので、段落は書き出しで切り出す。
      const clause10 = (body: string, head: string) => body.includes(head) ? body.slice(body.indexOf(head)).split('(11)')[0] : '';
      for (const fact of [`${disclosed.arcChainName} チェーン上の ${disclosed.asset}`, `あらかじめ ${disclosed.arcSettlement}`, '入金した残高から行われ', '出品者の指定ウォレットの Circle Gateway 上の残高', '自ら引き出す', '引き出しを代行しません', 'Circle Gateway で精算された支払いも、当社が取り消すことはできません']) expect(clause10(ja.Terms.article5.body, '(10) AI ストアへの出品者')).toContain(fact);
      for (const fact of [`${disclosed.asset} on the ${disclosed.arcChainName} chain`, `deposited in advance with ${disclosed.arcSettlement}`, 'credited to the Circle Gateway balance of the lister\'s designated wallet', 'withdrawing it from Circle Gateway themselves', 'does not withdraw on the lister\'s behalf', 'cannot reverse payments settled through Circle Gateway']) expect(clause10(en.Terms.article5.body, '(10) For resources whose lister')).toContain(fact);
      // 引き出しの画面 (2026-10-21): 当社は画面を出すだけで、署名と受け取りの取引は出品者・手数料も出品者負担・コントラクトは不可。
      for (const fact of ['引き出しのための画面を提供します', '出品者の指定ウォレットによる署名', '出品者が送信する受け取りの取引', 'Circle Gateway の手数料および受け取りの取引のネットワーク手数料は出品者が負担', 'コントラクトウォレットの場合は、Arc での販売を有効にできません']) expect(clause10(ja.Terms.article5.body, '(10) AI ストアへの出品者')).toContain(fact);
      for (const fact of ['provides a screen for withdrawing', 'signature of the lister\'s designated wallet', 'receiving transaction sent by the lister', 'the lister bears the Circle Gateway fee charged on each withdrawal and the network fee of the receiving transaction', 'If the designated wallet is a contract wallet, selling on Arc cannot be enabled']) expect(clause10(en.Terms.article5.body, '(10) For resources whose lister')).toContain(fact);
      expect(ja.Tokutei.rows.additionalFees.value).toContain('引き出した売上の受け取りには Arc のネットワーク手数料 (USDC) がかかりますが、当社はいずれも徴収しません');
      expect(en.Tokutei.rows.additionalFees.value).toContain('receiving withdrawn proceeds incurs an Arc network fee (in USDC); the Company collects none of them');
    });
  });

  describe('Privacy (プライバシーポリシー)', () => {
    it('ja: h1 と 9 section の title が render される', () => {
      renderWithIntl(<PrivacyPage />, { locale: 'ja' });
      expect(
        screen.getByRole('heading', {
          level: 1,
          name: 'プライバシーポリシー',
        }),
      ).toBeInTheDocument();
      for (let n = 1; n <= 9; n++) {
        expect(
          screen.getByRole('heading', {
            level: 2,
            name: new RegExp(`^${n}\\.`),
          }),
        ).toBeInTheDocument();
      }
    });

    it('en: h1 が Privacy Policy', () => {
      renderWithIntl(<PrivacyPage />, { locale: 'en' });
      expect(
        screen.getByRole('heading', { level: 1, name: 'Privacy Policy' }),
      ).toBeInTheDocument();
    });

    it('section 8 (お問い合わせ窓口) に連絡先 email が含まれる', () => {
      renderWithIntl(<PrivacyPage />, { locale: 'ja' });
      // text node 全体に email が含まれる
      expect(
        screen.getAllByText(new RegExp(LEGAL_ENTITY.contactEmail)).length,
      ).toBeGreaterThan(0);
    });

    it('section 3 (第三者提供) に Vercel / Pimlico / Alchemy / Circle が含まれる', () => {
      renderWithIntl(<PrivacyPage />, { locale: 'ja' });
      const section3Heading = screen.getByRole('heading', {
        level: 2,
        name: /^3\./,
      });
      const sectionBody = section3Heading.nextElementSibling;
      expect(sectionBody?.textContent).toContain('Vercel');
      expect(sectionBody?.textContent).toContain('Pimlico');
      expect(sectionBody?.textContent).toContain('Alchemy');
      // Circle Paymaster (USDC ガスレス) を委託先として開示 (provider 次元・C4)。
      expect(sectionBody?.textContent).toContain('Circle');
      expect(sectionBody?.textContent).toMatch(/Paymaster/);
      // 当社徴収0の明示 (paymasterMode='erc20' の真正性: 顧客が USDC で gas 負担)。
      expect(sectionBody?.textContent).toMatch(/徴収・取得することはありません/);
      // x402 の USDC の検証・精算の送信先 (2026-10-20)。CDP は委託先 (規約上のデータ処理者)、Circle Gateway は委託先ではない。
      expect(sectionBody?.textContent).toContain('- Coinbase, Inc. およびその関連会社 (米国): x402 による Base の USDC の支払いの検証および精算 (Coinbase Developer Platform)。');
      expect(sectionBody?.textContent).toContain('Circle Technology Services, LLC (米国) が提供する Circle Gateway に送信します');
      expect(sectionBody?.textContent).toContain('買い手が Circle Gateway を通じた支払いを選んだ場合に限り');
      expect(sectionBody?.textContent).toContain('同社は、この支払いに関する情報を、当社の委託先としてではなく、同社のプライバシーポリシーに従って');
      expect(sectionBody?.textContent).toContain('買い手の署名および承認の情報 (有効期間・nonce 等)、購入する API の URL・説明等');
    });

    it('en: section 3 に Circle Paymaster 委託先開示 + 当社徴収0', () => {
      renderWithIntl(<PrivacyPage />, { locale: 'en' });
      const section3Heading = screen.getByRole('heading', {
        level: 2,
        name: /^3\./,
      });
      const sectionBody = section3Heading.nextElementSibling;
      expect(sectionBody?.textContent).toContain('Circle');
      expect(sectionBody?.textContent).toMatch(/Paymaster/);
      expect(sectionBody?.textContent).toMatch(/does not collect or receive/i);
      expect(sectionBody?.textContent).toContain('- Coinbase, Inc. and its affiliates (United States): verification and settlement of USDC payments on Base made via x402 (Coinbase Developer Platform).');
      expect(sectionBody?.textContent).toContain('to Circle Gateway, provided by Circle Technology Services, LLC (United States)');
      expect(sectionBody?.textContent).toContain('only where the buyer chooses to pay through Circle Gateway');
      expect(sectionBody?.textContent).toContain('For these payments, Circle does not act as our data processor and handles this information under its own privacy policy');
      expect(sectionBody?.textContent).toContain('authorization details (including validity times and nonce), the URL, description and similar details of the API being purchased');
    });

    // 外部レビュー対応: Cookie/localStorage 正確化 + 要配慮個人情報 非取得 +
    // プロファイリング非実施 (1節) + 安全管理措置 (新5節) + 番号繰下げ。
    it('ja: 1節に localStorage 実態・要配慮非取得・プロファイリング非実施がある', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const body = ja.Privacy.section1.body;
      expect(body).toContain('ローカルストレージ');
      // 「Cookie/localStorage を利用しません」という事実誤認を書いていないこと
      expect(body).not.toMatch(/ローカルストレージを利用しません/);
      expect(body).toContain('追跡または広告目的の Cookie を利用しません');
      expect(body).toContain('要配慮個人情報');
      expect(body).toContain('プロファイリング');
      // カメラ開示 (i18nKeys.test の法的要件) が維持されていること
      expect(body).toMatch(/カメラ/);
    });

    it('en: 1節に local storage / special-care info / profiling 文がある', async () => {
      const en = (await import('@/messages/en.json')).default;
      const body = en.Privacy.section1.body;
      expect(body).toMatch(/local storage/i);
      expect(body).toMatch(/tracking or advertising cookies/i);
      expect(body).toMatch(/special-care-required/i);
      expect(body).toMatch(/profiling/i);
    });

    it('安全管理措置の節 (sectionSecurity) が ja/en に存在し SSL/TLS を含む', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Privacy.sectionSecurity.title).toContain('安全管理措置');
      expect(ja.Privacy.sectionSecurity.body).toContain('SSL/TLS');
      expect(en.Privacy.sectionSecurity.title).toMatch(/Security Measures/i);
      expect(en.Privacy.sectionSecurity.body).toMatch(/SSL\/TLS/);
    });

    it('安全管理措置=6/開示請求=7/問い合わせ=8/改定=9 に繰下げ済 (Web Push 5 節挿入・ja)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      expect(ja.Privacy.sectionPush.title).toMatch(/^5\./);
      expect(ja.Privacy.sectionSecurity.title).toMatch(/^6\./);
      expect(ja.Privacy.section5.title).toMatch(/^7\./);
      expect(ja.Privacy.section6.title).toMatch(/^8\./);
      expect(ja.Privacy.section7.title).toMatch(/^9\./);
      // section5 本文の相互参照 (お問い合わせ窓口) が renumber 後の「第8項」に追従
      // (旧番号のまま残ると参照ずれ・Codex 指摘)
      expect(ja.Privacy.section5.body).toContain('第 8 項');
      expect(ja.Privacy.section5.body).not.toContain('第 7 項');
    });

    it('en: section5 本文の相互参照が Section 8 に追従 (Section 7 は残らない)', async () => {
      const en = (await import('@/messages/en.json')).default;
      expect(en.Privacy.section5.body).toMatch(/Section 8/);
      expect(en.Privacy.section5.body).not.toMatch(/Section 7/);
    });

    it('Web Push 通知 (任意) の節 (sectionPush) が ja/en に存在し 90日/5台/endpoint/opt-in を開示', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Privacy.sectionPush.title).toContain('Web Push');
      expect(ja.Privacy.sectionPush.body).toContain('90 日');
      expect(ja.Privacy.sectionPush.body).toContain('5 台');
      expect(ja.Privacy.sectionPush.body).toContain('endpoint');
      expect(en.Privacy.sectionPush.title).toMatch(/Web Push/i);
      expect(en.Privacy.sectionPush.body).toMatch(/90 days/i);
      expect(en.Privacy.sectionPush.body).toMatch(/5 devices/i);
      expect(en.Privacy.sectionPush.body).toMatch(/endpoint/i);
    });

    it('安全管理措置の節が実際に描画される (ja, 見出し「6.」)', () => {
      renderWithIntl(<PrivacyPage />, { locale: 'ja' });
      expect(
        screen.getByRole('heading', { level: 2, name: /個人情報の安全管理措置/ }),
      ).toBeInTheDocument();
    });
  });

  describe('Disclaimer (免責事項)', () => {
    it('ja: h1 と 8 section の title が render される', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      expect(
        screen.getByRole('heading', { level: 1, name: '免責事項' }),
      ).toBeInTheDocument();
      for (let n = 1; n <= 8; n++) {
        expect(
          screen.getByRole('heading', {
            level: 2,
            name: new RegExp(`^${n}\\.`),
          }),
        ).toBeInTheDocument();
      }
    });

    it('en: h1 が Disclaimer', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'en' });
      expect(
        screen.getByRole('heading', { level: 1, name: 'Disclaimer' }),
      ).toBeInTheDocument();
    });

    it('ブロックチェーン取消不能の警告 (section 2) が含まれる', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      const section2 = screen.getByRole('heading', {
        level: 2,
        name: /^2\./,
      });
      expect(section2.textContent).toMatch(/不可逆性|取消/);
    });

    it('section 7 (OpenPay 利用料および gas 肩代わり) に per-tx 利用料 (約2 JPYC / 7月から1%・最低2 JPYC / 決済時に申し受け / 負担者は店主選択) の明示と、旧「全額負担・徴収しません」絶対主張の不在', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      const section7Heading = screen.getByRole('heading', {
        level: 2,
        name: /^7\./,
      });
      const body = section7Heading.nextElementSibling;
      expect(body?.textContent).toMatch(/OpenPay 利用料/);
      expect(body?.textContent).toMatch(/gas を肩代わり/);
      // per-tx 利用料: 決済 1 件ごと・当面 約 2 JPYC・2026年7月から決済額の1%・最低 2 JPYC・決済時に申し受け
      expect(body?.textContent).toMatch(/決済 1 件ごと/);
      expect(body?.textContent).toMatch(/約 2 JPYC/);
      expect(body?.textContent).toMatch(/2026 年 7 月/);
      expect(body?.textContent).toMatch(/1%/);
      expect(body?.textContent).toMatch(/最低 2 JPYC/);
      expect(body?.textContent).toMatch(/各決済の実行時/);
      // 確定モデル (2026-06-13): 決済は店舗 (店主) が利用料を負担し、お客様は表示額のみ。
      // 旧「店主が gasMode で負担者を選択」式は撤去 (固定化)。
      expect(body?.textContent).toMatch(/店舗 \(店主\) が負担|店舗が負担/);
      expect(body?.textContent).toMatch(/表示された決済額のみ|表示額のみ/);
      expect(body?.textContent).not.toMatch(/店主が選択/);
      // チップはガス相当額をお客様 (チッパー) 負担・1% 非適用。
      expect(body?.textContent).toMatch(/チップ/);
      expect(body?.textContent).toMatch(/1% は適用しません|1% は適用しない/);
      // gas の回収目的ではなく gas 額と非連動 (回収/立替フレーミングへの逆戻り検知)
      expect(body?.textContent).toMatch(/gas の回収を目的とするものではなく/);
      // 旧「無料化ピボット」の絶対主張 (JPYC gas を全額負担・徴収しません・月次後払い) は撤回済
      expect(body?.textContent).not.toMatch(/全額負担/);
      expect(body?.textContent).not.toMatch(/相当額を利用者から徴収しません/);
      expect(body?.textContent).not.toMatch(/後払い/);
      // 未払い相当時はガスレス中継のみ停止 (受け取り自体・通常決済は継続)
      expect(body?.textContent).toMatch(/申し受けられない/);
      expect(body?.textContent).toMatch(/取消.*返金.*修正/);
    });

    it('section 8 (ベータ版) の本文に少額テスト送信の指示', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      const section8Heading = screen.getByRole('heading', {
        level: 2,
        name: /^8\./,
      });
      const body = section8Heading.nextElementSibling;
      expect(body?.textContent).toMatch(/ベータ版/);
      expect(body?.textContent).toMatch(/少額.*テスト送信/);
    });

    it('intro に「お客様の支払い・店舗売上を預からない」ノンカストディ宣言が含まれる', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      const main = screen.getByRole('main');
      // 「お客様の支払い」「店舗売上」「預かりません」の 3 語が同一文 (句点で区切られた
      // 範囲) に揃っていることを要求。前 regex は `|預かりません` の alternation で
      // 「預かりません」単独 (別 section の trailing 用) でも pass してしまっていた。
      expect(main.textContent).toMatch(
        /お客様の支払い[^。]*店舗売上[^。]*預かりません/,
      );
      // JPYC ガス無料化で「全額が」直接送金される旨を挿入したため、間に文字を許容。
      expect(main.textContent).toMatch(/店舗ウォレットへ[^。]*直接送金/);
    });

    it('en: section 7 / 8 が英訳で render される', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'en' });
      const section7 = screen.getByRole('heading', {
        level: 2,
        name: /^7\./,
      });
      const section8 = screen.getByRole('heading', {
        level: 2,
        name: /^8\./,
      });
      expect(section7.textContent).toMatch(/OpenPay Usage Fee|Gas Sponsorship/);
      expect(section8.textContent).toMatch(/Beta/);
    });
  });

  describe('Tokutei (特商法表記)', () => {
    it('ja: h1 と必須 row (事業者 / 所在地 / 役務の対価 / 返品) が render される', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      expect(
        screen.getByRole('heading', { level: 1, name: '特定商取引法に基づく表記' }),
      ).toBeInTheDocument();
      // 主要 row label が出ている (役務提供のため「販売事業者」→「事業者（役務提供事業者）」)
      expect(screen.getByText('事業者（役務提供事業者）')).toBeInTheDocument();
      expect(screen.getByText('所在地')).toBeInTheDocument();
      expect(screen.getByText('電話番号')).toBeInTheDocument();
      expect(screen.getByText('役務の対価 (OpenPay 利用料)')).toBeInTheDocument();
      expect(screen.getByText('返品・キャンセル')).toBeInTheDocument();
    });

    it('事業者情報 (法人番号 / 所在地 / 代表者 / メール) が LEGAL_ENTITY から注入される', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      const main = screen.getByRole('main');
      expect(main.textContent).toContain(LEGAL_ENTITY.companyName);
      expect(main.textContent).toContain(LEGAL_ENTITY.corporateNumber);
      expect(main.textContent).toContain(LEGAL_ENTITY.headOffice);
      expect(main.textContent).toContain(LEGAL_ENTITY.representative);
      expect(main.textContent).toContain(LEGAL_ENTITY.contactEmail);
      expect(main.textContent).toContain(LEGAL_ENTITY.siteUrl);
    });

    // 電話番号の表示を省略できる根拠は特商法第 11 条ただし書 (条件は施行規則第 25 条)。施行規則第 23 条は表示事項の
    // 一覧で項に分かれず、省略の根拠ではない (2026-12-14 に e-Gov の現行の条文で確認して直した)。
    it('電話番号は特商法第 11 条ただし書の文言で記載 (請求があれば遅滞なく電子メールで開示)', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      const main = screen.getByRole('main');
      expect(main.textContent).toMatch(/特定商取引法第 11 条ただし書/);
      expect(main.textContent).toMatch(/ご請求いただいた場合は、[^。]*遅滞なく電子メールにより開示/);
      expect(main.textContent).not.toMatch(/施行規則第 ?23 ?条|第 ?1 ?項第 ?2 ?号/);
    });

    it('en: h1 が Business Disclosure、phone exception 文言は英訳', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'en' });
      expect(
        screen.getByRole('heading', {
          level: 1,
          name: /Business Disclosure/,
        }),
      ).toBeInTheDocument();
      const main = screen.getByRole('main');
      expect(main.textContent).toMatch(/proviso to Article 11 of the Specified Commercial Transaction Act/);
      expect(main.textContent).toMatch(/If you request it, [^.]*by email without delay/);
      expect(main.textContent).not.toMatch(/Article 23|Paragraph 1, Item 2/);
    });

    it('最終更新日が LEGAL_ENTITY.tokuteiEffectiveDate と一致', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      expect(
        screen.getByText(
          new RegExp(`最終更新日:\\s*${LEGAL_ENTITY.tokuteiEffectiveDate}`),
        ),
      ).toBeInTheDocument();
    });

    // 料金ページ (/pricing) への 1 行は「役務の対価」の dd の下に足すだけ (plans/pricing-page.md §2.6)。
    // 法定表示の本文 (rows.price.value) は変えず、本文の外のキー (Tokutei.priceSeeAlso) に置く → 施行日も上げない。
    it.each([
      ['ja', '料金', '役務の対価 (OpenPay 利用料)', '最終更新日'],
      ['en', 'Pricing', 'Consideration for the Service (OpenPay Usage Fee)', 'Last updated'],
    ] as const)('%s: 役務の対価の下に料金ページへのリンク「%s」・本文と施行日は変えない', async (locale, name, label, updated) => {
      const m = locale === 'ja' ? (await import('@/messages/ja.json')).default : (await import('@/messages/en.json')).default;
      const t = createTranslator({ locale, messages: m, namespace: 'Tokutei', onError: (error) => { throw error; } });
      renderWithIntl(<TokuteiPage />, { locale });

      const link = screen.getByRole('link', { name });
      expect(link).toHaveAttribute('href', `/${locale}/pricing`);
      expect(link).not.toHaveAttribute('aria-label');
      // 役務の対価の行の dd の中にあり、料金ページへのリンクはこの 1 本だけ。
      const dd = screen.getByText(label).nextElementSibling!;
      expect(dd.tagName).toBe('DD');
      expect(dd).toContainElement(link);
      expect(screen.getAllByRole('link').filter((a) => a.getAttribute('href')?.endsWith('/pricing'))).toEqual([link]);
      // 本文はそのまま dd の先頭に入り、リンクの 1 行は本文の後ろの別の段。
      expect(dd.firstChild?.textContent).toBe(t('rows.price.value'));
      expect(m.Tokutei.rows.price.value).not.toMatch(/<link>|\/pricing|料金のページ|Pricing page/);
      expect(link.closest('span')!.textContent).toBe(m.Tokutei.priceSeeAlso.replace(/<\/?link>/g, ''));
      // リンクの追加は改定ではないので、最終更新日は前回の改定日のまま (今は 2026-12-14 の、電話番号を省略する根拠の
      // 条文の直し)。
      expect(LEGAL_ENTITY.tokuteiEffectiveDate).toBe('2026-12-14');
      expect(screen.getByText(new RegExp(`${updated}:\\s*${LEGAL_ENTITY.tokuteiEffectiveDate}`))).toBeInTheDocument();
    });

    it('役務の対価: per-tx OpenPay 利用料 (決済額の 1%・最低 2 JPYC / JPYC ガスレス限定 / 負担者は店主選択)、旧 % 都度手数料 (1.0%/0.5%) と旧 最低 5 JPYC 文の不在 (regression guard)', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      const main = screen.getByRole('main');
      // per-tx: OpenPay 利用料 (決済 1 件ごと・決済額の 1%・最低 2 JPYC) を正面で assert。2026 年 7 月で
      // 1% 発効済みのため recover の経過措置 (当面 約 2 JPYC / 6 月まで 0%) は撤去し present-tense 化。
      // /約 2 JPYC/ はチップのガス相当額、/2026 年 7 月/ はレジ利用料の発効時期 (いずれも別条項) で残る。
      expect(main.textContent).toMatch(/OpenPay 利用料/);
      expect(main.textContent).toMatch(/決済 1 件ごと/);
      expect(main.textContent).toMatch(/約 2 JPYC/);
      expect(main.textContent).toMatch(/1%/);
      expect(main.textContent).toMatch(/最低 2 JPYC/);
      expect(main.textContent).toMatch(/2026 年 7 月/);
      // 各決済の実行時 (オンチェーン精算時) に同一取引内で申し受ける (per-tx・決済時)。月次後払い文言は撤回。
      expect(main.textContent).toMatch(/各決済の実行時/);
      expect(main.textContent).not.toMatch(/後払い/);
      // 確定モデル (2026-06-13): 決済は店舗が負担しお客様は表示額のみ (負担者トグルは撤去)。
      expect(main.textContent).toMatch(/店舗 \(店主\) が負担|店舗が負担/);
      expect(main.textContent).toMatch(/表示された決済額のみ|表示額のみ/);
      expect(main.textContent).not.toMatch(/店主が選択/);
      // 課金トリガー = JPYC ガスレスのみ。「対応トークン」(USDC を巻き込む) への逆戻りを検知。
      expect(main.textContent).toMatch(/JPYC のガスレス決済/);
      expect(main.textContent).not.toMatch(/ガスレス決済モードで受領した対応トークンの額/);
      // 旧 % 都度手数料 (1.0% / 0.5%) 表記は撤去済
      expect(main.textContent).not.toMatch(/1\.0%/);
      expect(main.textContent).not.toMatch(/0\.5%/);
      // 旧 MIN_FEE 文言 (最低 5 JPYC) の不在 (新文言は 最低 2 JPYC)
      expect(main.textContent).not.toMatch(/最低 5 JPYC/);
      expect(main.textContent).not.toMatch(/最低 0\.05 USDC/);
    });

    it('支払時期: 「直接送金」表現で merchant 売上を預からない設計を明示', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      const main = screen.getByRole('main');
      // ノンカストディ設計の明文化 — 決済は顧客→店主へ直接送金 (預かり前提でない)。
      // JPYC ガス無料化で当社指定ウォレットへの送金は生じず、商品代金等は全額が
      // 店主の指定ウォレットへ直接届く。
      expect(main.textContent).toMatch(/店主の指定ウォレットへ直接送金/);
      // 「受領・保管・管理」と否定形「ものではありません」が同一文に並ぶことを要求。
      // 単語の存在だけ見ると「受領、保管、管理します」のような affirmation 改変で
      // CI が素通りするため、否定形までを regex に含めて意味反転を検出する。
      expect(main.textContent).toMatch(/受領.*保管.*管理.*ものではありません/);
      expect(main.textContent).not.toMatch(/取引金額から自動的に控除/);
    });

    it('JPYC per-tx 利用料化: 旧「gas 全額負担・相当額を徴収しません」絶対主張の不在 + gas 非連動の明示 (regression guard)', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      const main = screen.getByRole('main');
      // 無料化ピボットの絶対主張は撤回済: JPYC gas を「全額負担」する旨、利用者から相当額を
      // 「徴収しません」とする旨は本文に現れない (USDC carve-out の「当社は徴収しません」は
      // 別系統で additionalFees 専用テストが担保)。
      expect(main.textContent).not.toMatch(/全額負担/);
      expect(main.textContent).not.toMatch(/相当額を利用者から徴収しません/);
      // per-tx 利用料の本質: gas の回収目的ではなく gas 額と非連動である旨を要求 (回収/立替への逆戻り検知)。
      expect(main.textContent).toMatch(/gas の回収を目的とするものではなく/);
      expect(main.textContent).toMatch(/gas 額とは連動しません/);
      // 旧「相当額を JPYC 等で徴収」(都度の gas 回収) 文言が復活していないこと。
      expect(main.textContent).not.toMatch(/相当額を JPYC 等で徴収/);
    });
  });

  describe('regression: MIN_FEE 撤廃の legal 反映', () => {
    it('Terms 第 5 条 (料金) は 0% を明示し、旧 % 手数料 / 最低手数料文が現れない', () => {
      renderWithIntl(<TermsPage />, { locale: 'ja' });
      const article5Heading = screen.getByRole('heading', {
        level: 2,
        name: /第 5 条/,
      });
      const body = article5Heading.nextElementSibling;
      // Phase 1: 0% 化、旧 % 表記と MIN_FEE 文言は撤去済
      expect(body?.textContent).toMatch(/0%/);
      expect(body?.textContent).not.toMatch(/1\.0%/);
      expect(body?.textContent).not.toMatch(/0\.5%/);
      expect(body?.textContent).not.toMatch(/最低 5 JPYC/);
      expect(body?.textContent).not.toMatch(/最低 0\.05 USDC/);
    });

    it('Terms 施行日が LEGAL_ENTITY と同期 (今期改定の反映)', () => {
      renderWithIntl(<TermsPage />, { locale: 'ja' });
      expect(
        screen.getByText(
          new RegExp(`施行日:\\s*${LEGAL_ENTITY.termsEffectiveDate}`),
        ),
      ).toBeInTheDocument();
    });

    it('en: Terms article 5 でも minimum fee 文の不在', () => {
      renderWithIntl(<TermsPage />, { locale: 'en' });
      const article5 = screen.getByRole('heading', {
        level: 2,
        name: /^Article 5 \(/,
      });
      const body = article5.nextElementSibling;
      expect(body?.textContent).not.toMatch(/minimum of 5 JPYC/);
      expect(body?.textContent).not.toMatch(/0\.05 USDC for USDC/);
    });
  });

  // -------------------------------------------------------------------------
  // 通常決済（ガスあり） / mode=standard 追加に伴う両モード並記 regression
  // -------------------------------------------------------------------------
  describe('regression: 通常決済（ガスあり）モード追加', () => {
    it('ja Terms 第 5 条 (料金) は per-tx OpenPay 利用料 (約2 JPYC / 7月から1%・最低2 JPYC / 決済時 / 負担者は店主選択)、両モード記載 + 旧「全額負担・徴収しません」絶対主張の不在 (USDC carve-out は温存)', () => {
      renderWithIntl(<TermsPage />, { locale: 'ja' });
      const article5 = screen.getByRole('heading', {
        level: 2,
        name: /第 5 条/,
      });
      const body = article5.nextElementSibling;
      expect(body?.textContent).toMatch(/ガスレス決済/);
      expect(body?.textContent).toMatch(/通常決済（ガスあり）/);
      // per-tx OpenPay 利用料: 決済 1 件ごと / 約 2 JPYC / 2026年7月から1%・最低 2 JPYC / 6月まで無料 (0%)
      expect(body?.textContent).toMatch(/OpenPay 利用料/);
      expect(body?.textContent).toMatch(/決済 1 件ごと/);
      expect(body?.textContent).toMatch(/約 2 JPYC/);
      expect(body?.textContent).toMatch(/1%/);
      expect(body?.textContent).toMatch(/最低 2 JPYC/);
      expect(body?.textContent).toMatch(/2026 年 7 月/);
      expect(body?.textContent).toMatch(/0%/);
      // per-tx・決済時に同一取引内で申し受ける。月次後払い文言は撤回。
      expect(body?.textContent).toMatch(/各決済の実行時/);
      expect(body?.textContent).not.toMatch(/後払い/);
      // 確定モデル (2026-06-13): 決済は店舗が利用料を負担しお客様は表示額のみ (負担者トグルは撤去)。
      expect(body?.textContent).toMatch(/店舗 \(店主\) が負担|店舗が負担/);
      expect(body?.textContent).toMatch(/表示された決済額のみ|表示額のみ/);
      expect(body?.textContent).not.toMatch(/店主が選択/);
      // 課金トリガー = JPYC ガスレスのみ (USDC を巻き込む「対応トークン」への逆戻りを検知)
      expect(body?.textContent).toMatch(/JPYC のガスレス決済/);
      // 旧 % 都度手数料は撤去
      expect(body?.textContent).not.toMatch(/1\.0%/);
      expect(body?.textContent).not.toMatch(/0\.5%/);
      // 無料化ピボットの絶対主張は撤回: JPYC gas「全額負担」「相当額を利用者から徴収しません」は消える。
      // ただし利用料は gas 回収目的でなく gas 額と非連動である旨は残す。
      expect(body?.textContent).not.toMatch(/全額負担/);
      expect(body?.textContent).not.toMatch(/相当額を利用者から徴収しません/);
      expect(body?.textContent).toMatch(/gas の回収を目的とするものではなく/);
      // USDC carve-out は温存: 「USDC の ERC20 Paymaster …当社は徴収しません」を同一節で要求。
      expect(body?.textContent).toMatch(/USDC の ERC20 Paymaster[^。]*徴収しません/);
      // 旧モデル (相当額を JPYC 等で回収/徴収します) も復活なし。
      expect(body?.textContent).not.toMatch(/顧客負担または店主負担/);
      expect(body?.textContent).not.toMatch(/相当額を JPYC 等で[^。]*徴収します/);
      expect(body?.textContent).not.toMatch(/回収として/);
    });

    it('ja Terms 第 2 条 (定義) で「ガスレス決済」「通常決済（ガスあり）」が定義語として導入される', () => {
      renderWithIntl(<TermsPage />, { locale: 'ja' });
      const article2 = screen.getByRole('heading', {
        level: 2,
        name: /第 2 条/,
      });
      const body = article2.nextElementSibling;
      expect(body?.textContent).toMatch(/「ガスレス決済」/);
      expect(body?.textContent).toMatch(/「通常決済（ガスあり）」/);
    });

    it('en Terms Article 5 は per-tx OpenPay usage fee (about 2 JPYC / 1% from July・min 2 JPYC / at settlement / payment borne by merchant・customer pays displayed amount only)、両モード記載で旧 % 手数料 + 旧 "bears in full / monthly arrears" 主張は不在 (USDC carve-out は温存)', () => {
      renderWithIntl(<TermsPage />, { locale: 'en' });
      const article5 = screen.getByRole('heading', {
        level: 2,
        name: /^Article 5 \(/,
      });
      const body = article5.nextElementSibling;
      expect(body?.textContent).toMatch(/Gasless Payment/);
      expect(body?.textContent).toMatch(/Standard Payment/);
      // per-tx OpenPay usage fee: about 2 JPYC / 1% from July / min 2 JPYC / June free (0%)
      expect(body?.textContent).toMatch(/OpenPay usage fee/);
      expect(body?.textContent).toMatch(/per-transaction/i);
      expect(body?.textContent).toMatch(/about 2 JPYC/i);
      expect(body?.textContent).toMatch(/1%/);
      expect(body?.textContent).toMatch(/minimum of 2 JPYC/i);
      expect(body?.textContent).toMatch(/July 2026/);
      // taken at settlement, not billed monthly in arrears (旧 monthly-arrears 文言の撤回を検知)
      expect(body?.textContent).toMatch(/at on-chain settlement/i);
      expect(body?.textContent).not.toMatch(/billed monthly rather than deducted/i);
      expect(body?.textContent).not.toMatch(/billed in arrears/i);
      // 確定モデル (2026-06-13): payments are borne by the Merchant; customer pays only the
      // displayed amount (the per-QR payer toggle is removed).
      expect(body?.textContent).toMatch(/borne by the Merchant/i);
      expect(body?.textContent).toMatch(/pays only the displayed/i);
      expect(body?.textContent).not.toMatch(/Merchant chooses who bears/i);
      // 課金トリガー = JPYC ガスレスのみ
      expect(body?.textContent).toMatch(/JPYC gasless/i);
      expect(body?.textContent).not.toMatch(/1\.0%/);
      expect(body?.textContent).not.toMatch(/0\.5%/);
      // 無料化ピボットの絶対主張は撤回: "bears that Network Fee in full" は JPYC について消える。
      // 利用料が gas 回収目的でない旨は残す。
      expect(body?.textContent).not.toMatch(/bears that Network Fee in full/);
      expect(body?.textContent).toMatch(/not for the purpose of recovering gas/i);
      // USDC carve-out は温存: "ERC20 Paymaster for USDC … does not collect" を同一節で要求。
      expect(body?.textContent).toMatch(/ERC20 Paymaster for USDC[^.]*does not collect/);
      expect(body?.textContent).not.toMatch(/collects an amount equivalent/i);
      expect(body?.textContent).not.toMatch(/as recovery of the advanced gas/i);
    });

    it('ja Tokutei 役務の対価 は OpenPay 利用料 1% (present-tense)、両モード記載で旧 % 都度手数料は不在', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      const main = screen.getByRole('main');
      expect(main.textContent).toMatch(/OpenPay 利用料/);
      expect(main.textContent).toMatch(/1%/);
      expect(main.textContent).not.toMatch(/1\.0%/);
      expect(main.textContent).not.toMatch(/0\.5%/);
      expect(main.textContent).toMatch(/ガスレス決済/);
      expect(main.textContent).toMatch(/通常決済（ガスあり）/);
    });

    it('ja Disclaimer 第 4 条 (ネットワーク手数料の変動) で両モードの取扱いが明記', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      const section4 = screen.getByRole('heading', { level: 2, name: /^4\./ });
      const body = section4.nextElementSibling;
      // gasless mode 固有の gas 見積の話と、standard mode で wallet 側に委ねる話が両方
      expect(body?.textContent).toMatch(/ガスレス決済モード/);
      expect(body?.textContent).toMatch(/通常決済（ガスあり）モード/);
    });

    it('ja Disclaimer 第 7 条 で standard mode は OpenPay が gas に関与しない旨を明記', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      const section7 = screen.getByRole('heading', { level: 2, name: /^7\./ });
      const body = section7.nextElementSibling;
      // 通常決済モードについて当社がネットワーク手数料に関与しないことを記載
      expect(body?.textContent).toMatch(/通常決済（ガスあり）モード/);
      expect(body?.textContent).toMatch(/ネットワーク手数料に一切関与せず/);
    });

    it('用語統一: Terms 全条文で「運営手数料」「OpenPay 利用手数料」が消えている (= 「OpenPay 利用料」に統一)', () => {
      renderWithIntl(<TermsPage />, { locale: 'ja' });
      const main = screen.getByRole('main');
      expect(main.textContent).not.toMatch(/運営手数料/);
      // 旧称「OpenPay 利用手数料」は撤去済 (「OpenPay 利用料」へ統一)
      expect(main.textContent).not.toMatch(/OpenPay 利用手数料/);
      // 「OpenPay 利用料」が複数回出ている
      const matches = main.textContent?.match(/OpenPay 利用料/g);
      expect(matches?.length ?? 0).toBeGreaterThanOrEqual(3);
    });

    it('用語統一: Disclaimer / Tokutei / Privacy で「運営手数料」が消えている', () => {
      for (const Page of [DisclaimerPage, TokuteiPage, PrivacyPage]) {
        const { unmount } = renderWithIntl(<Page />, { locale: 'ja' });
        const main = screen.getByRole('main');
        expect(main.textContent).not.toMatch(/運営手数料/);
        unmount();
      }
    });

    it('mode=direct (旧名) は legal 文書本文にも現れない (用語統一)', () => {
      for (const Page of [TermsPage, DisclaimerPage, TokuteiPage]) {
        const { unmount } = renderWithIntl(<Page />, { locale: 'ja' });
        const main = screen.getByRole('main');
        // 旧名 "mode=direct" や "直接送金" の言及がない (UI 文言からも撤去済)
        expect(main.textContent).not.toMatch(/mode=direct/);
        unmount();
      }
    });

    it('effectiveDate: Shops API 改定で Terms/Privacy は 2026-07-14、Disclaimer/特商法は据置', () => {
      // 2026-06-08: 外部レビュー精査に基づく開示拡充を 4 文書に反映。
      // 2026-06-09: OpenPay 利用料 (月額・ガスレス受領額1%・後払いの a1 モデル) の有料化開始を事前開示。
      // 2026-06-12: 無料化ピボットの絶対主張 (gas 全額負担・無徴収・100%着金) と a1 月次後払い
      //   モデルのいずれも JPYC ガスレスについて撤回し、決済 1 件ごとに決済時に申し受ける per-tx の
      //   OpenPay 利用料 (約 2 JPYC、2026年7月から決済額の1%・最低 2 JPYC) へ改定。
      // 2026-06-13: per-tx 利用料の負担者を固定化 — 決済 (/pay・/checkout・レジ) は店舗が手数料を
      //   常に負担しお客様は表示額のみ (per-QR トグル撤去)、チップ (/tip・@handle) はガス相当額
      //   (約 2 JPYC・1% 非適用) をチッパーが負担。料金性質に直接関わる Terms/Disclaimer/特商法 を
      //   改定 (実質的改定のため施行日/最終更新日を更新)。Privacy は料金モデルに直接言及しないため据置。
      // 2026-08-17: デジタル商品ストアの Base USDC 決済を 13 条に追加。
      // 2026-08-24: dual-rail 出品 (第三者出品の USDC/Base 併売・利用料 0%) を 5 条 (10) に追加。
      // 2026-09-10 改定案: 保護配布の第13条 (18) 追記 (公開前承認対象)。
      // 2026-10-07: レジの通常決済の利用料の廃止で Terms/特商法/免責を同日改定。
      // 2026-10-08: 「お店がガス代を肩代わりして送る」の新設で Terms/特商法/免責/プライバシーを同日改定。
      // 2026-10-11: JPYC のチップのガス相当額の行き先・AI エージェントが x402 で払うモバイル注文の利用料を
      //   実装どおりに明記 (料金は変えない) するため Terms/特商法/免責を同日改定。プライバシーは据置。
      // 2026-10-12: 他のチェーンから Arc 以外のチェーン宛てに払うときの Circle の転送手数料 (受取額から差し引き) を
      //   実装どおりに明記 (料金は変えない) するため Terms/特商法を同日改定。免責・プライバシーは据置。
      // 2026-10-20: 第三者出品の USDC 併売に Arc (Circle Gateway) での支払いを追加し、「Arc は通常決済のみ」に x402 の
      //   Circle Gateway 経由の支払いを除く旨を足し、「店主の指定ウォレットへ直接送金」にも Gateway 経由の例外を足すため
      //   Terms/特商法/免責を同日改定 (料金は変えない)。プライバシーも同日に別の改定 (x402 の USDC の送信先の開示)。
      // 2026-10-21: Arc の売上を受け取る画面 (当社は画面だけ・署名と受け取りの取引と手数料は出品者・コントラクトは不可) を
      //   Terms 第 5 条 (10) と特商法「対価以外の費用」に足すため同日改定 (料金は変えない)。免責は据置。
      // 2026-11-07 改定案: 「売上をほかのウォレットへ移す」(送金 1 回 2 JPYC・移す額に上乗せ) を Terms 第 5 条 (12)・特商法・免責に
      //   足す (施行日は仮置き・flag の点灯日で確定する・DEPLOY_CHECKLIST §18.2)。プライバシーも同日 (下)。
      // 2026-11-20 改定: 第 14 条（アップロードした画像）を新設 (Terms とプライバシーだけ・特商法・免責は据置)。
      expect(LEGAL_ENTITY.termsEffectiveDate).toBe('2026-11-20');
      // 2026-12-14: 特商法だけ、電話番号を省略する根拠の条文を直した (施行規則第 23 条 → 法第 11 条ただし書)。
      expect(LEGAL_ENTITY.tokuteiEffectiveDate).toBe('2026-12-14');
      expect(LEGAL_ENTITY.disclaimerEffectiveDate).toBe('2026-11-07');
      // 2026-09-10 改定案: 保護配布のチケット情報の第三者提供を追記。
      // 2026-10-13: 外部送信規律の公表 (3-3 外部送信について)・委託先の追加でプライバシーだけ改定。
      // 2026-10-20: x402 の USDC の検証・精算の送信先 (CDP を委託先に・Circle Gateway を別の段落で) を開示。
      // 2026-11-07 改定案: 「売上をほかのウォレットへ移す」の濫用の集計 (1-(11)・2-(13)・4.) と、2-(9) のエラー監視のただし書き
      //   (ウォレットアドレスを含む警告を送ることがある) を足す (施行日は仮置き・点灯日で確定する)。
      // 2026-11-20 改定: 画像のアップロード (1-(12)・2-(14)・委託先の Vercel Blob・3-3 の画像の配信元・4. の保管) を足す。
      // 2026-11-25 改定案: 1-(4) のお問い合わせで取得する情報に、LINE・Discord・X 等のアカウント名・表示名を足す (Privacy のみ)。
      // 2026-12-01 改定: 3-2 に当社が掲載を外すときに保持するものと消すとき・解除の目安 90 秒ほど・4. に 3-2 を指す 1 文 (Privacy のみ)。
      // 2026-12-02 改定案: 3-3 の Vercel の行に「URL のクエリと「#」以降を除きます」(送る前に落とす beforeSend と同じ PR・Privacy のみ)。
      //   同じ日に、1-(3)・1. の端末の保存・3-3 の Vercel の行に店舗側の計測と /agent の操作 (機能の利用状況) を足す。
      expect(LEGAL_ENTITY.privacyEffectiveDate).toBe('2026-12-02');
    });
  });

  // -------------------------------------------------------------------------
  // i18n 完全性 — 全 mode 関連 key が ja / en 両方に存在
  // -------------------------------------------------------------------------
  describe('regression: i18n key 完全性 (両モード新規 key の存在検証)', () => {
    // 空文字列 / 空白のみ / undefined のいずれも reject (空文字列 i18n が UI に
     // 出ると label が消える silent regression を防ぐ)。
    function expectNonEmptyString(value: unknown, key: string, locale: string) {
      expect(value, `${locale}.${key}`).toBeTypeOf('string');
      expect((value as string).trim().length, `${locale}.${key} は非空である必要`).toBeGreaterThan(0);
    }

    it('PaymentForm namespace に standard mode 用 key が全て存在 (ja/en、非空文字列)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      const requiredKeys = [
        'standardModeTitle',
        'standardModeBody',
        'modeBadgeGasless',
        'modeBadgeStandard',
        'gasRowStandard',
        'gasRowStandardValue',
        'gasRowStandardValueUnsupported',
        'customerStandard',
        'customerStandardUnsupported',
        'standardBatchHint',
        'standardBatchHintUnsupported',
        'standardMerchantTxLabel',
        'standardFeeTxLabel',
        'standardFeeRetryTitle',
        'standardFeeRetryBody',
        'standardFeeRetryButton',
        'btnStandardMerchantSending',
        'btnStandardMerchantMining',
        'btnStandardFeeSending',
        'btnStandardFeeMining',
      ];
      for (const key of requiredKeys) {
        expectNonEmptyString(
          ja.PaymentForm[key as keyof typeof ja.PaymentForm],
          key,
          'ja.PaymentForm',
        );
        expectNonEmptyString(
          en.PaymentForm[key as keyof typeof en.PaymentForm],
          key,
          'en.PaymentForm',
        );
      }
    });

    it('CheckoutForm namespace に standard mode 用 key が全て存在 (ja/en、非空文字列)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      const requiredKeys = [
        'modeBadgeGasless',
        'modeBadgeStandard',
        'gasRowStandard',
        'gasRowStandardValue',
        'gasRowStandardValueUnsupported',
        'totalRowStandard',
        'totalRowStandardUnsupported',
        'standardHint',
        'standardMerchantTxLabel',
        'standardFeeTxLabel',
        'standardFeeRetryTitle',
        'standardFeeRetryBody',
        'standardFeeRetryButton',
        'btnStandardMerchantSending',
        'btnStandardMerchantMining',
        'btnStandardFeeSending',
        'btnStandardFeeMining',
      ];
      for (const key of requiredKeys) {
        expectNonEmptyString(
          ja.CheckoutForm[key as keyof typeof ja.CheckoutForm],
          key,
          'ja.CheckoutForm',
        );
        expectNonEmptyString(
          en.CheckoutForm[key as keyof typeof en.CheckoutForm],
          key,
          'en.CheckoutForm',
        );
      }
    });

    it('QrGenerator に payMode radio 用 key が全て存在 (ja/en、非空文字列)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      // payModeLabel (欄の見出し「決済モード」) は 2026-10 磨き上げ P2 で撤去 (区切りの見出し「支払い方法」が名前になる)。
      const radioKeys = [
        'payModeGaslessTitle',
        'payModeGaslessDesc',
        'payModeStandardTitle',
        'payModeStandardDesc',
      ];
      for (const key of radioKeys) {
        expectNonEmptyString(
          ja.QrGenerator[key as keyof typeof ja.QrGenerator],
          key,
          'ja.QrGenerator',
        );
        expectNonEmptyString(
          en.QrGenerator[key as keyof typeof en.QrGenerator],
          key,
          'en.QrGenerator',
        );
      }
      // QrGenerator 固有
      expectNonEmptyString(ja.QrGenerator.standardHint, 'standardHint', 'ja.QrGenerator');
      expectNonEmptyString(en.QrGenerator.standardHint, 'standardHint', 'en.QrGenerator');
      // Phase 1 (alpha): OpenPay 利用手数料 0% 化に伴い、feeReceiverHint* /
      // eip681FeeBypass* / 料率 (0.5%, 1.0%) 文言の regression fence は撤去。
      // Phase 2 で課金復活時はこれらを再有効化する。
    });

    it('Phase 1: payModeStandardDesc / standardModeBody から 0.5% 文言が消えている', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.QrGenerator.payModeStandardDesc).not.toMatch(/0\.5%/);
      expect(en.QrGenerator.payModeStandardDesc).not.toMatch(/0\.5%/);
      expect(ja.PaymentForm.standardModeBody).not.toMatch(/0\.5%/);
      expect(en.PaymentForm.standardModeBody).not.toMatch(/0\.5%/);
    });

    it('Phase 1: payModeGaslessDesc から 1.0% 文言が消えている', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.QrGenerator.payModeGaslessDesc).not.toMatch(/1\.0%/);
      expect(en.QrGenerator.payModeGaslessDesc).not.toMatch(/1\.0%/);
    });

    it('旧 directHint / directOption / directOptionDesc が ja/en の QrGenerator から削除されている', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      // 削除済 key は存在しない (型 cast でアクセス可能性をチェック)
      expect(
        (ja.QrGenerator as Record<string, unknown>).directHint,
      ).toBeUndefined();
      expect(
        (ja.QrGenerator as Record<string, unknown>).directOption,
      ).toBeUndefined();
      expect(
        (en.QrGenerator as Record<string, unknown>).directHint,
      ).toBeUndefined();
      expect(
        (en.QrGenerator as Record<string, unknown>).directOption,
      ).toBeUndefined();
    });

    it('旧 directWarningTitle / directWarningBody / directBatchHint / customerDirect が PaymentForm から削除されている', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      const removed = [
        'directWarningTitle',
        'directWarningBody',
        'directBatchHint',
        'customerDirect',
      ];
      for (const key of removed) {
        expect(
          (ja.PaymentForm as Record<string, unknown>)[key],
        ).toBeUndefined();
        expect(
          (en.PaymentForm as Record<string, unknown>)[key],
        ).toBeUndefined();
      }
    });
  });

  // -------------------------------------------------------------------------
  // C7: 賠償上限 (Terms 第9条) を lib/legal.ts の SoT に集約し、ja/en prose には
  // {amount} 補間で注入。両言語が同一定数由来となり乖離不能であることを担保。
  // -------------------------------------------------------------------------
  describe('regression: 賠償上限の SoT 化 (lib/legal.ts liabilityCapJpy)', () => {
    const expected = LEGAL_ENTITY.liabilityCapJpy.toLocaleString('en-US');

    it('ja Terms 第9条が liabilityCapJpy の整形値を表示', () => {
      renderWithIntl(<TermsPage />, { locale: 'ja' });
      const body = screen.getByRole('heading', {
        level: 2,
        name: /第 9 条/,
      }).nextElementSibling;
      expect(body?.textContent).toContain(expected);
    });

    it('en Terms Article 9 が同一の整形値を表示 (ja と乖離しない)', () => {
      renderWithIntl(<TermsPage />, { locale: 'en' });
      const body = screen.getByRole('heading', {
        level: 2,
        name: /^Article 9 \(/,
      }).nextElementSibling;
      expect(body?.textContent).toContain(expected);
    });

    it('messages から旧ハードコード数値が消え {amount} 補間化されている (ja/en)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      // 旧固定文字列 "10,000" が prose に直書きされていないこと
      expect(ja.Terms.article9.body).not.toMatch(/10,000/);
      expect(en.Terms.article9.body).not.toMatch(/10,000/);
      // {amount} 補間が両言語に存在
      expect(ja.Terms.article9.body).toContain('{amount}');
      expect(en.Terms.article9.body).toContain('{amount}');
    });
  });

  // -------------------------------------------------------------------------
  // 外部レビュー対応: (A) 行為能力・未成年者条項 (4条) と (B) 違反時の利用制限・
  // 提供停止条項 (7条) を追加。(B) は非カストディ前提を崩さないよう「ウォレット/
  // 資産にはアクセス・凍結できない」を明記する。文言が将来落ちないよう fence。
  // -------------------------------------------------------------------------
  describe('regression: 行為能力/未成年 (4条) + 利用制限/提供停止 (7条)', () => {
    it('ja: 4条に行為能力・未成年者の法定代理人同意がある', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const body = ja.Terms.article4.body;
      expect(body).toContain('行為能力');
      expect(body).toContain('未成年者');
      expect(body).toContain('法定代理人');
    });

    it('en: 4条に capacity / minor / legal representative がある', async () => {
      const en = (await import('@/messages/en.json')).default;
      const body = en.Terms.article4.body;
      expect(body).toMatch(/capacity/i);
      expect(body).toMatch(/minor/i);
      expect(body).toMatch(/legal representative/i);
    });

    it('ja: 7条に利用制限・提供停止 + 非カストディ (凍結不能) がある', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const body = ja.Terms.article7.body;
      expect(body).toContain('提供を停止');
      expect(body).toContain('ノンカストディアル');
      expect(body).toContain('凍結');
    });

    it('en: 7条に suspend + non-custodial (cannot freeze) がある', async () => {
      const en = (await import('@/messages/en.json')).default;
      const body = en.Terms.article7.body;
      expect(body).toMatch(/suspend/i);
      expect(body).toMatch(/non-custodial/i);
      expect(body).toMatch(/freeze/i);
    });
  });

  // -------------------------------------------------------------------------
  // C8: 法務 prose (Terms art2(6)/art3/art5(2)・特商法) は「JPYC=sponsorship
  // (当社がガスを肩代わり・無徴収) / USDC=erc20 (Arc は通常決済で USDC ガスを直接負担)」を
  // ハードコードしている (paymasterMode は徴収有無ではなく paymaster 種別を表す)。
  // lib/tokens.ts の静的 paymasterMode マッピングが変わったら本テストが落ち、prose
  // の見直しを促す。
  //
  // ⚠️ スコープ: 法務文書は **mainnet 本番商用サービス**を記述対象とする (プロダクト
  // 判断)。本ガードは TOKEN_DEPLOYMENTS の静的 paymasterMode (mainnet/testnet で
  // 不変: usdc=erc20 (Arc=unavailable) / jpyc=sponsorship) を固定する。testnet では実行時に
  // resolvePaymasterMode が USDC erc20→sponsorship に倒すため挙動が異なるが、testnet
  // は非商用テスト環境 (AlphaNotice) であり法務文書の記述対象外。testnet の USDC
  // ガス代徴収挙動 (useGasQuote が sponsorship で発火) は本タスクとは別軸の
  // コード論点として別途扱う。
  // -------------------------------------------------------------------------
  describe('regression: token->paymasterMode 前提を tokens.ts に固定 (法務 prose ドリフトガード)', () => {
    it('per-deployment: merchant USDC は Arc のみ unavailable、他は erc20 / JPYC は全て sponsorship / sponsorship は JPYC のみ', () => {
      // merchant vs buyer-only の分類は paymasterMode ではなく **独立ソース**
      // (lib/chains.ts USDC_CHAINS) から行う。paymasterMode で分類すると、merchant
      // USDC が誤って 'unavailable' に変わった場合にフィルタで除外され検知できない
      // (循環依存)。USDC_CHAINS は merchant 受信 chain の SoT。
      //
      // env-invariance note: paymasterMode は mainnet/testnet で同一 (Arc 以外の merchant usdc は
      // 'erc20'、jpyc は常に 'sponsorship'、buyer-only は常に 'unavailable' を
      // lib/tokens.ts がハードコード)。env で変わるのは address/chainId のみ。よって
      // 本テストが testnet env (vitest.config) で走っても mainnet の paymasterMode
      // マッピングを正しく検証する。実行時の resolvePaymasterMode による testnet
      // フォールバックは法務 scope 外 (mainnet 商用)。
      //
      // 受容する残リスク (判断: 文書化して受容): 本テストは testnet env で読み込んだ
      // 静的マッピングから mainnet を「推論」する。万一将来 usdcPaymasterModeFor 等を
      // env 依存 (例: isMainnet で分岐) に書き換えると、mainnet 限定のドリフトを本
      // テストは捕捉できない。mainnet env 再ロード test は lib/env.ts の mainnet ガード
      // (FEE_RECEIVER 等未設定で throw) を全スタブ要で脆いため不採用。paymasterMode を
      // env 依存化する変更を行う場合は、その PR で mainnet env 専用 test を追加すること。
      const merchantUsdcChainIds = new Set(
        USDC_CHAINS.map((slug) => chainForSlug(slug).id),
      );
      const usdc = TOKEN_DEPLOYMENTS.filter((d) => d.symbol === 'usdc');
      const merchantUsdc = usdc.filter((d) =>
        merchantUsdcChainIds.has(d.chainId),
      );
      const buyerOnlyUsdc = usdc.filter(
        (d) => !merchantUsdcChainIds.has(d.chainId) && !ARC_CHAIN_IDS.has(d.chainId),
      );
      const jpyc = TOKEN_DEPLOYMENTS.filter((d) => d.symbol === 'jpyc');

      // Arc は USDC ガスを直接負担。他の merchant USDC は erc20 (当社徴収なし)。
      // Arc 以外が unavailable に漂流した場合も独立分類で検知する。
      expect(merchantUsdc.length).toBe(USDC_CHAINS.length);
      expect(merchantUsdc.every((d) => d.paymasterMode ===
        (ARC_CHAIN_IDS.has(d.chainId) ? 'unavailable' : 'erc20'))).toBe(true);
      // Arc は flag OFF でも deployment を持つ (standard 固定・顧客が USDC でガスを直接負担)。
      // Terms/免責/特商法の Arc 文言は flag 点灯と同一リリースで反映 (plans/arc-usdc-receive.md §6)。
      const arcUsdc = usdc.filter((d) => ARC_CHAIN_IDS.has(d.chainId));
      expect(arcUsdc).toHaveLength(1);
      expect(arcUsdc[0].paymasterMode).toBe('unavailable');
      // buyer-only USDC は gasless 非対応 (unavailable)、法務 prose 対象外。
      expect(buyerOnlyUsdc.every((d) => d.paymasterMode === 'unavailable')).toBe(
        true,
      );
      // JPYC は全て sponsorship (prose: 当社がガスを肩代わり・無徴収)。
      expect(jpyc.length).toBeGreaterThan(0);
      expect(jpyc.every((d) => d.paymasterMode === 'sponsorship')).toBe(true);
      // 逆向き: sponsorship 経路は JPYC のみ (新 sponsorship トークン追加を検知)。
      expect(
        TOKEN_DEPLOYMENTS.filter(
          (d) => d.paymasterMode === 'sponsorship',
        ).every((d) => d.symbol === 'jpyc'),
      ).toBe(true);
    });

    it('USDC 非徴収 carve-out が同一節で USDC×ERC20 Paymaster×非徴収/非送金 を結びつけて art2/art3/art5/特商法 に存在', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;

      // art2(6) 定義: ERC20 Paymaster 経路が USDC と同一節 (句点区切り無し) で結びつく
      expect(ja.Terms.article2.body).toMatch(
        /ERC20 Paymaster[^。]*USDC|USDC[^。]*ERC20 Paymaster/,
      );
      expect(en.Terms.article2.body).toMatch(
        /ERC20 Paymaster \(e\.g\. USDC|ERC20 Paymaster for USDC/,
      );

      // art3 (本サービスの内容): USDC 経路は「当社指定ウォレットへの送金は生じない」
      // を同一節でバインド。
      expect(ja.Terms.article3.body).toMatch(
        /USDC の ERC20 Paymaster[^。]*送金は生じません/,
      );
      expect(en.Terms.article3.body).toMatch(
        /ERC20 Paymaster for USDC[^.]*no transfer is made/,
      );

      // art5(2) と特商法 additionalFees: 「USDC の ERC20 Paymaster …徴収しません」を
      // 同一節で明記 (別パスへの付け替え・carve-out 削除を検知)。en も同一節バインド。
      expect(ja.Terms.article5.body).toMatch(
        /USDC の ERC20 Paymaster[^。]*徴収しません/,
      );
      expect(ja.Tokutei.rows.additionalFees.value).toMatch(
        /USDC の ERC20 Paymaster[^。]*徴収しません/,
      );
      expect(en.Terms.article5.body).toMatch(
        /ERC20 Paymaster for USDC[^.]*does not collect/,
      );
      expect(en.Tokutei.rows.additionalFees.value).toMatch(
        /ERC20 Paymaster for USDC[^.]*does not collect/,
      );
    });
  });

  // 外部レビュー対応: 免責事項に脱ペッグ明記 (section3) と SC 脆弱性免責 (section1)。
  describe('regression: 免責事項 脱ペッグ + SC脆弱性免責 (外部レビュー対応)', () => {
    it('脱ペッグ明記が ja/en の Disclaimer section3 にある', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Disclaimer.section3.body).toContain('脱ペッグ');
      expect(en.Disclaimer.section3.body).toMatch(/de-peg/i);
    });

    it('スマートコントラクト脆弱性免責が ja/en の Disclaimer section1 にある', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Disclaimer.section1.body).toContain('スマートコントラクト');
      expect(ja.Disclaimer.section1.body).toContain('脆弱性');
      expect(en.Disclaimer.section1.body).toMatch(/smart contract/i);
      expect(en.Disclaimer.section1.body).toMatch(/vulnerabilit/i);
    });
  });

  // 外部レビュー対応: 特商法 支払方法 wallet-only 明確化 + 事業者種精緻化 + 保証なし明記。
  describe('regression: 特商法 支払方法/事業者種/保証 (外部レビュー対応)', () => {
    it('事業者種が役務提供事業者に精緻化 (ja/en)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Tokutei.rows.seller.label).toContain('役務提供事業者');
      expect(en.Tokutei.rows.seller.label).toMatch(/Service Provider/i);
    });

    it('支払方法 wallet-only (カード/振込/現金 非対応) が ja/en に明記', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Tokutei.rows.paymentTiming.value).toContain('オンチェーン送金のみ');
      expect(ja.Tokutei.rows.paymentTiming.value).toContain('クレジットカード');
      expect(en.Tokutei.rows.paymentTiming.value).toMatch(/credit cards/i);
      expect(en.Tokutei.rows.paymentTiming.value).toMatch(/not supported/i);
    });

    it('返品欄に「特別な保証なし (現状有姿)」が ja/en に明記', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Tokutei.rows.returnPolicy.value).toContain('特別な保証');
      expect(en.Tokutei.rows.returnPolicy.value).toMatch(/special warranty/i);
    });

    it('商品紛争は店主↔顧客で解決・当社は非当事者 (ja/en)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Tokutei.rows.returnPolicy.value).toContain('店主と顧客の間で直接解決');
      expect(ja.Tokutei.rows.returnPolicy.value).toContain('当事者ではなく');
      expect(en.Tokutei.rows.returnPolicy.value).toMatch(/between the merchant and the customer/i);
      expect(en.Tokutei.rows.returnPolicy.value).toMatch(/not a party/i);
    });
  });

  // 外部レビュー対応: 9条(2) 賠償上限を取引金額連動に + 9条(3) ガスレス一時停止/遅延の免責。
  describe('regression: 利用規約 9条 賠償上限/ガスレス免責 (外部レビュー対応)', () => {
    it('9条(2): 賠償上限が取引金額連動 (最も高い額) に (ja/en)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Terms.article9.body).toContain('取引金額');
      expect(ja.Terms.article9.body).toContain('最も高い額');
      // {amount} の floor は維持
      expect(ja.Terms.article9.body).toContain('{amount}');
      expect(en.Terms.article9.body).toMatch(/transaction amount of the specific payment/i);
      expect(en.Terms.article9.body).toMatch(/greatest of/i);
    });

    it('9条(3): ガスレス決済機能の一時停止/遅延の免責が明示 (ja/en)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Terms.article9.body).toContain('ガスレス決済機能の一時的な停止');
      expect(en.Terms.article9.body).toMatch(/gasless payment functionality/i);
    });
  });

  // 外部レビュー対応 (Privacy/免責 第2巡): localStorage 削除導線・Sentry 漏洩時措置・
  // SC アップグレード/移行免責・免責と規約の相互補完。
  describe('regression: Privacy(localStorage削除/Sentry) + 免責(SC移行/相互補完)', () => {
    it('P4: localStorage 削除コントロールが ja/en の Privacy section1 に', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Privacy.section1.body).toContain('任意に削除');
      expect(en.Privacy.section1.body).toMatch(/delete this client-side data/i);
    });

    it('P3: Sentry 漏洩時の削除/マスクが ja/en の Privacy section2 に', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Privacy.section2.body).toContain('マスク');
      expect(en.Privacy.section2.body).toMatch(/deletion or masking/i);
      // scan 種別 handle/order も Sentry breadcrumb に送るため開示種別へ含める (実装↔開示の linkage)。
      expect(ja.Privacy.section2.body).toContain('handle / order');
      expect(en.Privacy.section2.body).toContain('handle / order');
    });

    it('D3: SC アップグレード/移行免責が ja/en の Disclaimer section1 に', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Disclaimer.section1.body).toContain('移行');
      expect(ja.Disclaimer.section1.body).toContain('切替え');
      expect(en.Disclaimer.section1.body).toMatch(/migrate/i);
      expect(en.Disclaimer.section1.body).toMatch(/switchover/i);
    });

    it('D1: 免責と利用規約は相互補完 (旧「利用規約が優先」を撤去)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      expect(ja.Disclaimer.legalNote).toContain('相互に補完');
      expect(ja.Disclaimer.legalNote).not.toContain('利用規約が優先');
      expect(en.Disclaimer.legalNote).toMatch(/complement each other/i);
    });
  });

  // L4: 法務開示 ↔ env のフェンス。文書本文に書かれた数値 (約 2 JPYC / 1% / 最低 2 JPYC) と
  // lib/legal.ts の DISCLOSED_RECOVER_FEE 定数を結びつけ、片側だけの変更で fail させる。
  // また実装の既定 (relayGasFeeValue() / recoverFeeBps()) を開示済み数値にピン留めする。
  describe('L4: per-tx 利用料の開示数値 ↔ 定数/実装デフォルトのフェンス', () => {
    // 定数から導いた表示文字列。文書本文がこれを含むことを assert する (定数だけ・本文だけの
    // 片側変更が fail する)。floorJpyc=2 → "2 JPYC" / percentFromJulyBps=100 → "1%"。
    const floorJpyc = DISCLOSED_RECOVER_FEE.floorJpyc; // 2
    const percentFromJuly = DISCLOSED_RECOVER_FEE.percentFromJulyBps / 100; // 1 (%)

    it('Tokutei (役務の対価) の描画本文が定数由来の数値 (約 2 JPYC / 最低 2 JPYC / 1%) を含む', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      const text = screen.getByRole('main').textContent ?? '';
      expect(text).toContain(`約 ${floorJpyc} JPYC`);
      expect(text).toContain(`最低 ${floorJpyc} JPYC`);
      expect(text).toContain(`${percentFromJuly}%`);
    });

    it('Disclaimer (§7 OpenPay 利用料) の描画本文が定数由来の数値を含む', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      const section7 = screen.getByRole('heading', { level: 2, name: /^7\./ });
      const body = section7.nextElementSibling?.textContent ?? '';
      expect(body).toContain(`約 ${floorJpyc} JPYC`);
      expect(body).toContain(`最低 ${floorJpyc} JPYC`);
      expect(body).toContain(`${percentFromJuly}%`);
    });

    it('Terms (第5条 料金) のメッセージ本文が定数由来の数値を含む (ja)', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const body = ja.Terms.article5.body;
      expect(body).toContain(`約 ${floorJpyc} JPYC`);
      expect(body).toContain(`最低 ${floorJpyc} JPYC`);
      expect(body).toContain(`${percentFromJuly}%`);
    });

    // code-default consistency: relayGasFeeValue() を env 未設定 (clean) で評価し、
    // 開示済みフロア (floorJpyc × 10^18) と一致することをピン留めする。env をクリーンにするため
    // NEXT_PUBLIC_RELAY_GAS_FEE_JPYC を undefined に stub し resetModules で再 import する。
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    it('relayGasFeeValue(chainId) の既定 (env 未設定) === BigInt(DISCLOSED_RECOVER_FEE.floorJpyc) * 10^18', async () => {
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC', '');
      const { relayGasFeeValue } = await import('@/lib/relay/forwarderConfig');
      // per-chain 未設定の代表 chain (Polygon) は開示済みフロアに一致する。
      expect(relayGasFeeValue(polygon.id)).toBe(
        BigInt(DISCLOSED_RECOVER_FEE.floorJpyc) * 10n ** 18n,
      );
    });

    it('recoverFeeBps() の既定 (env 未設定) === 0 (= 7 月前の無徴収相当・開示済み許可値)', async () => {
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RECOVER_FEE_BPS', '');
      const { recoverFeeBps } = await import('@/lib/relay/recoverFee');
      expect(recoverFeeBps()).toBe(0);
    });

    // feeDisclosureDivergence(): live env が開示済み数値と (日付対応で) 一致なら null、乖離なら
    // 非 null 理由文字列。CDX-4b: 開示は「当面フロアのみ (bps=0)、2026 年 7 月のご利用分から 1%」。
    // 期待 bps は現在日付で一意に決まる: 7 月前は 0、7 月以降は percentFromJulyBps(=100)。
    const JUNE = new Date('2026-06-20T00:00:00Z'); // 7 月前
    const JULY = new Date('2026-07-05T00:00:00Z'); // 7 月以降

    it('CDX-4b: 6 月・bps=0 → 乖離なし (null)', async () => {
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC', '');
      vi.stubEnv('NEXT_PUBLIC_RECOVER_FEE_BPS', '');
      const { feeDisclosureDivergence } = await import('@/lib/legal');
      expect(feeDisclosureDivergence(JUNE)).toBeNull();
    });

    it('CDX-4b: 6 月・bps=100 (早期設定) → 乖離を検出 (非 null・理由に bps)', async () => {
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC', '');
      vi.stubEnv(
        'NEXT_PUBLIC_RECOVER_FEE_BPS',
        String(DISCLOSED_RECOVER_FEE.percentFromJulyBps),
      );
      const { feeDisclosureDivergence } = await import('@/lib/legal');
      const d = feeDisclosureDivergence(JUNE);
      expect(d).not.toBeNull();
      expect(d).toMatch(/recoverFeeBps/);
    });

    it('CDX-4b: 7 月・bps=0 (反映漏れ) → 乖離を検出 (非 null・理由に bps)', async () => {
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC', '');
      vi.stubEnv('NEXT_PUBLIC_RECOVER_FEE_BPS', '');
      const { feeDisclosureDivergence } = await import('@/lib/legal');
      const d = feeDisclosureDivergence(JULY);
      expect(d).not.toBeNull();
      expect(d).toMatch(/recoverFeeBps/);
    });

    it('CDX-4b: 7 月・bps=100 → 乖離なし (null)', async () => {
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC', '');
      vi.stubEnv(
        'NEXT_PUBLIC_RECOVER_FEE_BPS',
        String(DISCLOSED_RECOVER_FEE.percentFromJulyBps),
      );
      const { feeDisclosureDivergence } = await import('@/lib/legal');
      expect(feeDisclosureDivergence(JULY)).toBeNull();
    });

    it('feeDisclosureDivergence: floor を開示と違う額にすると乖離を検出 (非 null・理由に floor)', async () => {
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC', '5'); // 開示は 2
      vi.stubEnv('NEXT_PUBLIC_RECOVER_FEE_BPS', '');
      const { feeDisclosureDivergence } = await import('@/lib/legal');
      const d = feeDisclosureDivergence(JUNE);
      expect(d).not.toBeNull();
      expect(d).toMatch(/relayGasFeeValue/);
    });

    it('feeDisclosureDivergence: Avalanche per-chain floor を開示(2)と違う額にすると乖離を検出 (理由に avalanche chainId)', async () => {
      // Avalanche を DISCLOSED_FLOOR_CHAINS に追加した硬化の実証。per-chain env だけ
      // 乖離させても (グローバルは開示どおり) Avalanche について検出すること。
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC', '');
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC_AVALANCHE', '7'); // 開示は 2
      vi.stubEnv('NEXT_PUBLIC_RECOVER_FEE_BPS', '');
      const { feeDisclosureDivergence } = await import('@/lib/legal');
      const d = feeDisclosureDivergence(JUNE);
      expect(d).not.toBeNull();
      expect(d).toMatch(new RegExp(String(avalanche.id))); // 43114
    });

    it('feeDisclosureDivergence: bps を開示外の率 (例 50) にすると乖離を検出 (非 null・理由に bps)', async () => {
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_RELAY_GAS_FEE_JPYC', '');
      vi.stubEnv('NEXT_PUBLIC_RECOVER_FEE_BPS', '50'); // 6 月の期待は 0
      const { feeDisclosureDivergence } = await import('@/lib/legal');
      const d = feeDisclosureDivergence(JUNE);
      expect(d).not.toBeNull();
      expect(d).toMatch(/recoverFeeBps/);
    });
  });

  // -------------------------------------------------------------------------
  // CSV 24時間パス (都度 100 JPYC) の開示。CSV ダウンロードゲートを Pro (月額) から都度型へ置換
  // (2026-06-13・plans/csv-pass.md)。実課金前の必須開示として Terms 第5条・特商法 (役務の内容/
  // 返品)・免責 §7 に「100 JPYC / 24時間 / 任意 (閲覧無料) / 前払い / 返金不可 / 合算なし / 厳密額のみ /
  // ガス代利用者負担 / 提供開始は本機能の有効化後に告知」を追記。既存の per-tx 利用料文言とは独立。
  // source-scan で本文 (message レベル) に必須語を pin し、片側の変更で fail させる。
  // -------------------------------------------------------------------------
  describe('regression: CSV 24時間パスの開示 (Terms/特商法/免責・ja/en)', () => {
    it.each(['Terms', 'Disclaimer', 'Tokutei'] as const)('ja/en: %s も厳密額のみ付与可能と開示する', async (section) => {
      const ja = (await import('@/messages/ja.json')).default;
      const en = (await import('@/messages/en.json')).default;
      for (const [m, text] of [
        [ja, '100 JPYC ちょうどを送金してください。異なる金額では CSV パスを付与できません。'],
        [en, 'Send exactly 100 JPYC. A CSV pass cannot be granted for any other amount.'],
      ] as const) {
        const body = section === 'Terms' ? m.Terms.article5.body
          : section === 'Disclaimer' ? m.Disclaimer.section7.body : m.Tokutei.rows.returnPolicy.value;
        expect(body).toContain(text);
        expect(body).not.toMatch(/超えてお支払いいただいても|paying more than 100 JPYC/i);
      }
    });

    it('ja: Disclaimer §7 に CSV パス (100 JPYC / 24時間 / 返金不可 / 合算なし / ガスレス原則+ガスあり時は利用者負担 / 提供開始告知) がある', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const body = ja.Disclaimer.section7.body;
      expect(body).toContain('CSV 24時間パス');
      expect(body).toContain('100 JPYC');
      expect(body).toContain('24時間');
      expect(body).toContain('返金');
      expect(body).toContain('合算されません');
      // W2-5: ガスレス購入 (署名のみ・当社がガス負担) を原則とし、ガスあり購入を選んだ場合は利用者負担。
      expect(body).toContain('ガスレス購入');
      expect(body).toMatch(/署名のみ.*ガス代は当社が負担|ガス代は当社が負担/);
      expect(body).toContain('ガスありで送金して購入');
      expect(body).toContain('ガス代は利用者のご負担');
      expect(body).toContain('提供開始時期');
    });

    it('en: Disclaimer §7 に CSV pass (100 JPYC / 24 hours / non-refundable / not stack / gasless default + gas-paid route borne by user) がある', async () => {
      const en = (await import('@/messages/en.json')).default;
      const body = en.Disclaimer.section7.body;
      expect(body).toMatch(/CSV 24-hour pass/);
      expect(body).toMatch(/100 JPYC/);
      expect(body).toMatch(/24 hours/);
      expect(body).toMatch(/non-refundable/i);
      expect(body).toMatch(/does not stack/i);
      // W2-5: gasless purchase (sign only・we bear gas) is the default; gas-paid route is borne by the user.
      expect(body).toMatch(/gasless purchase/i);
      expect(body).toMatch(/we bear the blockchain gas/i);
      expect(body).toMatch(/buying by sending with gas/i);
      expect(body).toMatch(/gas .*borne by the user/i);
      expect(body).toMatch(/becomes available within the Service/i);
    });

    it('ja: Terms 第5条 (料金) に CSV パスの任意利用権 (100 JPYC / 24時間 / 返金不可 / 合算なし / ガスレス原則) がある', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const body = ja.Terms.article5.body;
      expect(body).toContain('CSV 24時間パス');
      expect(body).toContain('100 JPYC');
      expect(body).toContain('24時間');
      expect(body).toContain('合算されません');
      // 閲覧・受け取りは無料の据え置きを明示。
      expect(body).toContain('閲覧および決済の受け取りそのものは引き続き無料');
      // W2-5: ガスレス購入 (署名のみ・当社がガス負担) を原則とし、ガスあり購入を選んだ場合は利用者負担。
      expect(body).toContain('ガスレス購入');
      expect(body).toContain('ガスありで送金して購入');
      expect(body).toMatch(/ネットワーク手数料 \(gas\) は利用者のご負担/);
    });

    it('en: Terms Article 5 (Fees) に CSV pass の任意利用権が明示 (ガスレス原則)', async () => {
      const en = (await import('@/messages/en.json')).default;
      const body = en.Terms.article5.body;
      expect(body).toMatch(/CSV 24-hour pass/);
      expect(body).toMatch(/100 JPYC/);
      expect(body).toMatch(/24 hours/);
      expect(body).toMatch(/does not stack/i);
      expect(body).toMatch(/remain free/i);
      // W2-5: gasless purchase default + gas-paid route borne by user.
      expect(body).toMatch(/gasless purchase/i);
      expect(body).toMatch(/buying by sending with gas/i);
      expect(body).toMatch(/Network Fee \(gas\) for that transfer is borne by the user/i);
    });

    it('ja: 特商法 役務の内容 + 返品 に CSV パス (任意・前払い・返金不可・合算なし) がある', async () => {
      const ja = (await import('@/messages/ja.json')).default;
      const content = ja.Tokutei.rows.serviceContent.value;
      const ret = ja.Tokutei.rows.returnPolicy.value;
      expect(content).toContain('CSV 24時間パス');
      expect(content).toContain('100 JPYC');
      expect(ret).toContain('CSV 24時間パス');
      expect(ret).toContain('返金');
      expect(ret).toContain('合算されません');
    });

    it('en: 特商法 Service Description + Refunds に CSV pass が明示', async () => {
      const en = (await import('@/messages/en.json')).default;
      const content = en.Tokutei.rows.serviceContent.value;
      const ret = en.Tokutei.rows.returnPolicy.value;
      expect(content).toMatch(/CSV 24-hour pass/);
      expect(content).toMatch(/100 JPYC/);
      expect(ret).toMatch(/CSV 24-hour pass/);
      expect(ret).toMatch(/non-refundable/i);
      expect(ret).toMatch(/does not stack/i);
    });

    it('実描画: Disclaimer §7 (ja) の本文に CSV 24時間パスが現れる (message だけでなく page)', () => {
      renderWithIntl(<DisclaimerPage />, { locale: 'ja' });
      const section7 = screen.getByRole('heading', { level: 2, name: /^7\./ });
      const body = section7.nextElementSibling?.textContent ?? '';
      expect(body).toMatch(/CSV 24時間パス/);
      expect(body).toMatch(/100 JPYC/);
      expect(body).toMatch(/24時間/);
    });

    it('実描画: 特商法 (ja) の本文に CSV 24時間パスが現れる', () => {
      renderWithIntl(<TokuteiPage />, { locale: 'ja' });
      const text = screen.getByRole('main').textContent ?? '';
      expect(text).toMatch(/CSV 24時間パス/);
      expect(text).toMatch(/100 JPYC/);
    });
  });
});

// Arc 点灯 (NEXT_PUBLIC_ENABLE_USDC_ARC=1) と同一リリースで入れた開示。Terms 第 5 条 (USDC 決済の
// 利用料 0%) と特商法「追加費用」欄に「Arc は通常決済のみ・顧客が USDC でネットワーク手数料を直接負担・
// 当社徴収なし」を明記する (paymasterMode='unavailable' の法務 prose 対応)。
it('Arc の USDC 決済 (通常決済のみ・顧客が USDC でネットワーク手数料を直接負担) を Terms 第 5 条と特商法に開示', async () => {
  const ja = (await import('@/messages/ja.json')).default;
  const en = (await import('@/messages/en.json')).default;
  expect(ja.Terms.article5.body).toContain('Arc チェーンの USDC 決済は通常決済のみで、顧客が USDC でネットワーク手数料を直接負担し、当社の徴収はありません');
  expect(ja.Tokutei.rows.additionalFees.value).toContain('Arc チェーンの USDC 決済は通常決済のみ');
  expect(en.Terms.article5.body).toContain('USDC payments on the Arc chain are standard payments only: customers pay network fees directly in USDC, and the Company collects nothing');
  expect(en.Tokutei.rows.additionalFees.value).toContain('USDC payments on the Arc chain are standard payments only');
  // 2026-10-20: x402 の Circle Gateway 経由の Arc の支払い (第三者出品・OpenPay 自身の有料 API) は通常決済ではない。
  expect(ja.Terms.article5.body).toContain('x402 により Circle Gateway を通じて行う支払い (本項の支払いを含みます) を除きます');
  expect(ja.Tokutei.rows.additionalFees.value).toContain('AI エージェント等が x402 により Circle Gateway を通じて支払う場合を除きます');
  expect(en.Terms.article5.body).toContain('except payments made via x402 through Circle Gateway');
  expect(en.Tokutei.rows.additionalFees.value).toContain('except payments that AI agents and others make via x402 through Circle Gateway');
  // 「店主の指定ウォレットへ直接送金」の言い切り (第 3 条・第 5 条 (4)・特商法の支払時期・免責事項の冒頭) にも Gateway の例外。
  const gatewayJa = '受取先の指定ウォレットの Circle Gateway 上の残高に計上され';
  const gatewayEn = 'credited to the Circle Gateway balance of the payee\'s designated wallet';
  for (const text of [ja.Terms.article3.body, ja.Terms.article5.body.split('(4)')[1]?.split('(5)')[0] ?? '', ja.Tokutei.rows.paymentTiming.value, ja.Disclaimer.intro]) expect(text).toContain(gatewayJa);
  for (const text of [en.Terms.article3.body, en.Terms.article5.body.split('(4)')[1]?.split('(5)')[0] ?? '', en.Tokutei.rows.paymentTiming.value, en.Disclaimer.intro]) expect(text).toContain(gatewayEn);
});

// 開示リリースのフェンスは ambient feature flags と無関係に常時実行する。
describe('three disclosed tip fee models', () => {
  it.each(['ja', 'en'] as const)('%s: every surface distinguishes JPYC, Base and Arc', async (locale) => {
    const m = locale === 'ja' ? (await import('@/messages/ja.json')).default : (await import('@/messages/en.json')).default;
    // ストアのガイドのチップの欄は数字を ICU で差し込むので、描画と同じ値で整形してから見る。
    const landing = createTranslator({ locale, messages: m, namespace: 'Landing', onError: (error) => { throw error; } });
    const surfaces = [
      ['ストアのガイドのチップの欄', landing('supportFeeTipBody', LANDING_PAYMENT_FEE_VALUES)],
      ['規約 第 5 条 (1)', m.Terms.article5.body.split('(2)')[0]],
      ['特商法 役務の対価', m.Tokutei.rows.price.value],
      ['免責 §7', m.Disclaimer.section7.body],
    ] as const;
    expect(DISCLOSED_TIP_FEE_MODELS.usdcBase).toBe('paymaster-usdc');
    expect(DISCLOSED_TIP_FEE_MODELS.usdcArc).toBe('standard-usdc-network-fee-no-openpay-fee');
    for (const [label, text] of surfaces) {
      expect(text).toContain(`${DISCLOSED_TIP_FEE_MODELS.jpycRelay.floorJpyc} JPYC`);
      expect(text).toMatch(/USDC \(Base\)[^.。]*Paymaster/);
      expect(text).toContain('USDC (Arc)');
      expect(text).toContain(locale === 'ja' ? 'ネットワーク手数料を USDC でウォレットから直接負担' : 'network fees directly in USDC from their wallet');
      expect(text).toContain(locale === 'ja' ? 'いずれも OpenPay の徴収はありません' : 'OpenPay collects nothing for any of these tips');
      expect(text).not.toMatch(/チップは(?:すべて|全て|全種類).*ガス不要|all tips (?:are )?(?:gasless|gas.free)/i);
      // 2026-10-11 (D1): JPYC のガス相当額の行き先を書き、「徴収なし」は USDC の文に限る。
      expectTipFeeScopedByToken(text, locale, label);
    }
    const standardClause = m.Terms.article5.body.split('(3)')[1].split('(4)')[0];
    expect(standardClause).toContain('Arc');
    expect(standardClause).toContain('USDC');
  });
});

// 2026-10-11 (D2): AI エージェント等が x402 ファシリテーターで払うモバイル注文 (/api/agent-order/pay・本番 ON) には
// x402 ファシリテーター利用料 (買い手が上乗せ・店主は注文額を満額) だけがかかり、モバイル注文システム利用料はかからない。
// 規約 (8) の「決済経路に依存せず」と (9) 末尾の「モバイル注文は対象外」を、この経路のただし書きで実装に合わせた。
describe('mobile orders paid through the x402 facilitator', () => {
  it.each(['ja', 'en'] as const)('%s: 規約 (8)(9)・特商法・免責は、x402 で払うモバイル注文に x402 利用料だけを適用すると書く', async (locale) => {
    const m = locale === 'ja' ? (await import('@/messages/ja.json')).default : (await import('@/messages/en.json')).default;
    const ja = locale === 'ja';
    const proviso = (ref: string) => ja
      ? `ただし、AI エージェント等が${ref} x402 ファシリテーターを通じてお支払いになるモバイル注文には、モバイル注文システム利用料を適用せず、${ref} x402 ファシリテーター利用料のみを適用します (当該利用料は買い手が注文額に上乗せしてお支払いになり、店主は注文額をそのまま受領します)。`
      : `However, for mobile orders paid by AI agents or others through the x402 facilitator ${ref}, the mobile-order system fee does not apply; only the x402 facilitator fee ${ref} applies (the buyer pays it on top of the order amount, and the Merchant receives the order amount in full).`;
    // ただし書きは、モバイル注文システム利用料の段落の末尾 (対象外の列挙の直後) に置く。
    const mobileEnd = ja ? 'モバイル注文以外の通常の決済リンクは対象外です。' : 'standard payment links other than mobile order are not in scope. ';
    const x402Excluded = ja
      ? '/pay の決済リンク・クリエイターへのチップ・店頭決済、および x402 ファシリテーターを通じずにお支払いになるモバイル注文は、本 x402 ファシリテーター利用料の対象外です。'
      : '/pay payment links, tips to creators, in-store payments, and mobile ordering paid other than through the x402 facilitator are not subject to this x402 facilitator fee.';
    for (const [label, body, ref, listsX402Exclusions] of [
      ['規約 第 5 条', m.Terms.article5.body, ja ? '本条 (9) の' : 'in paragraph (9)', true],
      ['特商法 役務の対価', m.Tokutei.rows.price.value, ja ? '後述の' : 'described below', true],
      ['免責 §7', m.Disclaimer.section7.body, ja ? '後述の' : 'described below', false],
    ] as const) {
      expect(body, label).toContain(mobileEnd + proviso(ref));
      // 旧文言 (モバイル注文をまるごと x402 利用料の対象外とする) を残さない。
      expect(body, label).not.toContain(ja ? '店頭決済・モバイル注文は本 x402' : 'in-store payments, and mobile ordering are not subject');
      if (listsX402Exclusions) expect(body, label).toContain(x402Excluded);
    }
    // 人が払うモバイル注文の料率が通常決済にもかかる (経路非依存) 旨は残す — ただし書きは例外を足すだけ。
    expect(m.Terms.article5.body).toContain(ja ? '通常決済であっても' : 'regardless of the payment path');
  });
});
