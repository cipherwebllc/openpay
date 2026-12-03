// @handle 恒久リンクの解決ページ (catch-all)。`open-pay.jp/@alice` → /{locale}/@alice。
// segment が `@` 始まりのみ handle として解決し、保存設定から link-in-bio プロフィール
// (HandleProfileView) + 受取方法メニュー (ReceiveMethodPicker → TipForm) を描画 + 動的 OGP。
// それ以外の未知 segment と flag OFF と未存在は notFound。
//
// 注: catch-all なので未知の単一 segment を全て受けるが、static route (pay/tip/create…) が
// 優先され、`@` 以外は即 notFound するため KV は `/@...` のときだけ読む。

import { cache } from 'react';
import type { Metadata } from 'next';
import { sellerRoleFor } from '@/lib/license/sellerRole';
import { licenseSummariesFor } from '@/lib/license/display';
import Link from 'next/link';
import NextImage from 'next/image';
import { setRequestLocale, getTranslations } from 'next-intl/server';
import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { LOCALES } from '@/i18n';
import { env } from '@/lib/env';
import { parseDeliveryUrl } from '@/lib/store/deliveryUrl';
import { LocaleSwitcher } from '@/components/LocaleSwitcher';
import { HandleProfileView } from '@/components/HandleProfile';
import { ReceiveMethodPicker } from '@/components/ReceiveMethodPicker';
import { HandleShareButton } from '@/components/HandleShareButton';
import { MobileOrderView } from '@/components/MobileOrderView';
import {
  CreatorStorefrontSection,
  type CreatorStorefrontProduct,
} from '@/components/CreatorStorefrontSection';
import { isKvConfigured } from '@/lib/kv';
import { logger } from '@/lib/logger';
import { normalizeHandle, decodeHandleSegment, handleStorefrontConfig } from '@/lib/handle';
import { resolveHandleTheme, handlePageTheme } from '@/lib/handleTheme';
import { resolveHandle } from '@/lib/handleStore';
import {
  DEV_FIXTURE_HANDLE_RECORD,
  DEV_FIXTURE_HOSTED_PRODUCTS,
} from '@/lib/devProfileFixtures';
import { readShopLive } from '@/lib/shopLiveStore';
import {
  listAvailableHostedForOwner,
  selectProfileProducts,
} from '@/lib/x402/hostedStore';
import { decodeAgentCart } from '@/lib/agentOrder';
import { searchParamsFromNext, type RouteSearch } from '@/lib/url';
import { JsonLd, SITE_URL } from '@/components/StructuredData';
import { CreatorStoreProductFocus } from '@/components/CreatorStoreProductFocus';
import { CreatorStoreOtherProducts } from '@/components/CreatorStoreOtherProducts';
import { storeProductPath } from '@/lib/storeProductLink';
import { storeProductJsonLd } from '@/lib/store/productJsonLd';
import { hostedPurchaseTotalJpyc } from '@/lib/store/purchaseTotal';
import { isHostedProductCategory } from '@/lib/x402/storeMeta';
import { licenseNftEnabled } from '@/lib/license/config';
import { OPENPAY_CANONICAL_ORIGIN } from '@/lib/x402/firstParty';
import {
  buildTipMeta,
  buildStorefrontMeta,
  buildHandleOgImageUrl,
  buildProductOgImageUrl,
  tokenLabelFor,
  handleTipCapabilities,
  truncateGraphemes,
  type TipCardFacts,
  type TipOgLocale,
} from '@/lib/ogTipCard';
import { stripControlChars } from '@/lib/sanitize';
import { isHttpsUrl } from '@/lib/typeGuards';

// generateMetadata と本体が同一リクエストで同じ handle / 商品一覧を解決するため、React の
// cache() でリクエスト単位にメモ化し KV への重複 REST I/O を1回に潰す
// (結果の不整合も防ぐ)。引数は primitive に限定し、両呼出しで同じ owner 文字列を渡す。
const resolveHandleCached = cache(resolveHandle);
// 商品ページの「このクリエイターの他の商品」の最大件数 (PC の 4 列で 2 行)。
const OTHER_PRODUCTS_LIMIT = 8;
const listAvailableHostedForOwnerCached = cache(listAvailableHostedForOwner);

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; handle: string }>;
  searchParams?: Promise<RouteSearch>;
}): Promise<Metadata> {
  const [{ locale, handle: rawSegment }, rawSearch] = await Promise.all([
    params,
    searchParams ?? Promise.resolve({}),
  ]);
  const segment = decodeHandleSegment(rawSegment);
  const ogLocale: TipOgLocale = locale === 'en' ? 'en' : 'ja';
  if (!env.enableHandles || !segment.startsWith('@')) {
    return { title: 'OpenPay' };
  }
  const resolved = await resolveHandleCached(normalizeHandle(segment));
  if (!resolved.ok || !resolved.record) {
    // 未存在 or KV エラー → 汎用ブランドカードの meta (ページ本体が notFound/5xx を出す)。
    const generic = buildTipMeta(null, ogLocale);
    return { title: generic.title, description: generic.description };
  }
  const record = resolved.record;
  const c = record.config;
  const normalized = normalizeHandle(segment);
  // OGP 画像 (/api/og/handle) は同じ KV レコードから storefront を検出し、店舗カード or
  // プロフカードを描き分ける (URL は共通なのでここでは渡し分け不要)。
  const ogImage = buildHandleOgImageUrl(normalized, ogLocale);
  // 正式な URL (canonical) と言語別 URL。from=store / from=agent / cart 等の一時パラメータは含めず、
  // 商品ページだけ ?product= を残す (同じ商品の URL が重複扱いにならないように)。
  const toMeta = (
    title: string,
    description: string,
    image: string = ogImage,
    path: string = `/@${encodeURIComponent(normalized)}`,
  ): Metadata => ({
    title,
    description,
    alternates: {
      canonical: `/${ogLocale}${path}`,
      languages: { ja: `/ja${path}`, en: `/en${path}` },
    },
    openGraph: {
      title,
      description,
      type: 'website',
      images: [{ url: image, width: 1200, height: 630, alt: title }],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  });

  // storefront 公開時はモバイルオーダー訴求の meta にする (プロフ link-in-bio ではなく)。
  const storefront = env.enableMobileOrder
    ? handleStorefrontConfig(record, normalized)
    : null;

  // creator-store の商品 URL だけ商品 meta にする。product は untrusted なので、両 flag ON・
  // link-in-bio 経路かつ KV 権威の販売可能 snapshot に同じ id がある場合だけ採用する。
  // storefront 公開時や不一致 / storage 障害は既存 meta へ完全にフォールバックする。
  const productId = searchParamsFromNext(rawSearch).get('product');
  if (
    !storefront &&
    env.enableCreatorStoreUi &&
    env.enableCreatorStore &&
    productId
  ) {
    const products = await listAvailableHostedForOwnerCached(record.owner);
    // 本体と同じ条件 (掲載先 handle の指定があればそのプロフだけ) で商品ページかを決める。
    const product = products?.find((candidate) => candidate.id === productId &&
      (env.enableLicenseNftUi || candidate.productKind !== 'license') &&
      (!candidate.handle || candidate.handle === normalized));
    if (product) {
      const sellerName = c.name?.trim() || `@${normalized}`;
      const title = `${product.title} — ${sellerName}`;
      const productDescription = product.desc?.trim();
      const descriptionBase =
        productDescription ||
        (
          await getTranslations({
            locale: ogLocale,
            namespace: 'CreatorStorefront',
          })
        )('productMetaFallback');
      // 価格は手数料込みの支払総額 (商品カード・購入画面・JSON-LD と同じ値・2026-10-19 user 裁定)。
      const description = `${descriptionBase} ${hostedPurchaseTotalJpyc(product.priceJpyc)} JPYC (Polygon)`;
      const productImage = buildProductOgImageUrl(
        normalized,
        ogLocale,
        product.id,
      );
      return toMeta(
        title,
        description,
        productImage,
        storeProductPath(normalized, product.id),
      );
    }
  }

  if (storefront) {
    const meta = buildStorefrontMeta(
      { handle: normalized, shopName: storefront.shopName, tagline: storefront.tagline },
      ogLocale,
    );
    return toMeta(meta.title, meta.description);
  }

  // プロフ (link-in-bio) の meta。タイトルは「名前 (@handle)」・説明は bio があれば優先。
  const title = c.name
    ? `${c.name} (@${normalized}) — OpenPay`
    : `@${normalized} — OpenPay`;
  // 全 method の資格を集約 (最初の method だけで gasless を決めない)。Arc standard は「ガスも USDC」。
  const caps = handleTipCapabilities(c.methods);
  const facts: TipCardFacts = {
    name: c.name,
    tokenLabel: tokenLabelFor(c.methods[0].token),
    gasless: caps.gaslessTokens.length > 0,
    standardGas: caps.standardTokens.length > 0,
  };
  // bio は店主入力なので、制御文字を落としてからコードポイント単位で切る。
  // UTF-16 slice は絵文字・補助面漢字を割って孤立サロゲートを meta に載せる (OG カードと同型)。
  const bio = stripControlChars(record.profile?.bio ?? '');
  const description =
    bio.length > 0
      ? truncateGraphemes(bio, 90)
      : buildTipMeta(facts, ogLocale).description;
  return toMeta(title, description);
}

export default async function HandlePage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; handle: string }>;
  searchParams: Promise<RouteSearch>;
}) {
  if (!env.enableHandles) notFound();
  const [{ locale, handle: rawSegment }, rawSearch] = await Promise.all([
    params,
    searchParams,
  ]);
  // Next.js は dynamic param を自動デコードしないため `@` が `%40` で届く。先にデコードする。
  const segment = decodeHandleSegment(rawSegment);
  if (!hasLocale(LOCALES, locale)) notFound();
  setRequestLocale(locale);
  if (!segment.startsWith('@')) notFound();

  const normalized = normalizeHandle(segment);
  const routeSearch = searchParamsFromNext(rawSearch);
  // 【開発専用】/@fixture: ショーケース磨きのスクショ用フィクスチャ (三重ガード —
  // VERCEL 上では構造的に無効。plans/store-showcase-polish.md 検証インフラ)。
  const devFixtureProfile =
    !process.env.VERCEL &&
    process.env.STORE_DEV_FIXTURES === '1' &&
    normalized === 'fixture';
  const resolved = devFixtureProfile
    ? {
        ok: true as const,
        // ?theme=night 等でテーマ総点検できるようにする (fixture 時のみ・不正値は
        // resolveHandleTheme が既定へ落とすので検証不要)。
        record: {
          ...DEV_FIXTURE_HANDLE_RECORD,
          profile: {
            ...DEV_FIXTURE_HANDLE_RECORD.profile,
            theme: routeSearch.get('theme') ?? undefined,
          },
        } as typeof DEV_FIXTURE_HANDLE_RECORD,
      }
    : await resolveHandleCached(normalized);
  // KV 未設定/outage は誤って「存在しない (404)」と返さず 5xx に倒す (transient と gone を区別)。
  if (!resolved.ok) throw new Error('handle_store_unavailable');
  if (!resolved.record) {
    // 診断: KV は応答しているのに未存在 = 真の not-found。kvConfigured も記録し「env が
    // 解決時に見えない」系の取りこぼしと区別する。普通の not-found (存在しない名前・予約名・
    // ボットの総当たり) は info に留め Sentry へ送らない: 1 件ずつ送ると総当たりで Sentry の枠を
    // 使い切り、本物のエラーが記録されなくなる波及を断つ (2026-10 に 168 件・すべて kvConfigured=true)。
    // 404 自体は Vercel のリクエストログに残る。env が見えない疑いのときだけ warn で Sentry に上げる。
    const kvConfigured = isKvConfigured();
    (kvConfigured ? logger.info : logger.warn)('handle.resolve.miss', {
      handle: normalized,
      kvConfigured,
    });
    notFound();
  }
  const record = resolved.record;
  const profile = record.profile;
  const hasProfile =
    !!profile &&
    (!!profile.bio ||
      !!profile.avatar ||
      (profile.socials?.length ?? 0) > 0 ||
      (profile.links?.length ?? 0) > 0);
  // 店舗 (storefront) が公開されていれば @handle ページ自体を店舗ページにする (固定店舗 URL)。
  // MobileOrderView がアバター/店名/SNS ヘッダー + メニュー + カート + /checkout 引き継ぎを内包。
  // flag OFF (本番既定) では storefront を無視し従来の link-in-bio + tip のまま (inert)。
  const storefront = env.enableMobileOrder
    ? handleStorefrontConfig(record, normalized)
    : null;
  // ライブ状態と hosted 公開メタは独立なので並列取得。creator store は本文 key を一切読まず、
  // server/client 両 flag ON かつ link-in-bio 経路のときだけ owner の販売可能商品を読む。
  const [live, availableHosted] = await Promise.all([
    storefront && env.enableShopLive
      ? readShopLive(normalized)
      : Promise.resolve(undefined),
    devFixtureProfile
      ? Promise.resolve(DEV_FIXTURE_HOSTED_PRODUCTS)
      : !storefront && env.enableCreatorStoreUi && env.enableCreatorStore
        ? listAvailableHostedForOwnerCached(record.owner)
        : Promise.resolve([]),
  ]);
  // 商品メタの障害をプロフィール/チップ本体へ波及させないため、null は商品節だけ省略する。
  // owner/revision は client 境界へ渡さない。payTo は 402 の merchant を署名前に照合する
  // buyer guard の期待値としてだけ渡す（402 自体にも公開されるアドレス）。
  const scopedHosted = (availableHosted ?? [])
    // 掲載先 handle が設定された商品はそのプロフにだけ出す (未設定 = 旧仕様どおり
    // owner の全プロフに表示・後方互換)。同一ウォレット複数 handle の誤帰属修正
    // (2026-08-04 user 裁定・plans/product-handle-attribution.md)。
    .filter((product) => (env.enableLicenseNftUi || product.productKind !== 'license') && (!product.handle || product.handle === normalized));
  // 厳選ショーケース: featured があればそれだけ表示し、残りは Store への
  // 「すべての商品を見る」リンクが受ける (selectProfileProducts)。
  const profileSelection = selectProfileProducts(scopedHosted);
  const requestedProductId =
    !storefront && env.enableCreatorStoreUi && env.enableCreatorStore
      ? routeSearch.get('product')
      : null;
  // Store 一覧から来た訪問だけ「← Store に戻る」を出す (通常のプロフ訪問は
  // クリエイターの世界観を保つため OpenPay 側の導線を足さない)。表示専用。
  const fromStore =
    requestedProductId !== null && routeSearch.get('from') === 'store';
  // 商品ページ (?product= が販売中の商品に一致): その商品をページ上部に大きく出し (サーバーの HTML の時点で先頭)、
  // 他の商品・プロフィール・応援はその下に回す。購入画面は自動では開かない (ページ自体が商品の詳しい表示で、
  // 訪問者が「購入する」を押してから開く)。厳選 (featured) で隠れた商品も商品ページとして出す
  // (2026-08-05 iPhone 実機・user 報告「Store から開くと商品が出ない」の再発防止)。一致しない id は従来どおりのプロフィール。
  const focusSource = requestedProductId
    ? scopedHosted.find((product) => product.id === requestedProductId)
    : undefined;
  // 商品ページの「このクリエイターの他の商品」: 厳選を先に、残りを続けて最大 8 件 (PC で 2 行)。
  // 厳選だけにすると、厳選がその商品 1 つのとき他の商品が 1 件も出ない。
  const otherSources = focusSource
    ? [
        ...profileSelection.shown,
        ...scopedHosted.filter((product) => !profileSelection.shown.includes(product)),
      ]
        .filter((product) => product.id !== focusSource.id)
        .slice(0, OTHER_PRODUCTS_LIMIT)
    : [];
  const listedProducts = focusSource
    ? [focusSource, ...otherSources]
    : profileSelection.shown;
  const licenseSummaries = await licenseSummariesFor(listedProducts);
  const toCreatorProduct = (
    product: (typeof scopedHosted)[number],
  ): CreatorStorefrontProduct => ({
    id: product.id,
    ...(env.enableLicenseNftUi && product.productKind === 'license' && product.license ? {
      productKind: 'license' as const,
      license: licenseSummaries.get(product.id),
      sellerRole: sellerRoleFor(product.owner),
      sellerName: record.config.name?.trim() || `@${normalized}`,
    } : {}),
    title: product.title,
    ...(product.desc ? { desc: product.desc } : {}),
    ...(product.emoji ? { emoji: product.emoji } : {}),
    ...(product.imageUrl ? { imageUrl: product.imageUrl } : {}),
    ...(product.details ? { details: product.details } : {}),
    ...(product.specs ? { specs: product.specs } : {}),
    ...(product.demoUrl ? { demoUrl: product.demoUrl } : {}),
    ...(product.usage ? { usage: product.usage } : {}),
    ...(product.galleryUrls
      ? { galleryUrls: product.galleryUrls }
      : {}),
    priceJpyc: product.priceJpyc,
    ...(product.usdcEnabled === true ? { usdcEnabled: true as const } : {}),
    payTo: product.payTo,
    contentKind: product.contentKind,
    protectedDelivery: parseDeliveryUrl(product.deliveryUrl).ok,
    label: product.label,
    ...(product.category ? { category: product.category } : {}),
    ...(product.tags ? { tags: product.tags } : {}),
  });
  const creatorProducts = listedProducts.map(toCreatorProduct);
  const focusProduct = focusSource ? creatorProducts[0] : undefined;
  const otherProducts = focusSource ? creatorProducts.slice(1) : [];
  // インバウンド・エージェント注文 (plans/inbound-agent-order.md §2): 旅行者の AI が組んだ注文を
  // `?cart=<base64url>` で受け、MobileOrderView に事前充填する。**self-contained ?s= トークンは使わず
  // @handle 経路に限定** (受取先・価格は KV 権威の handle レコードから再解決 = receiver スプーフィング
  // 不成立・C1)。cart は untrusted ゆえ decodeAgentCart が全項目検証し不正は null (= 事前充填なし)。
  // menu との突合・グレース劣化・改ざん無害化は MobileOrderView (resolvePrefillCart) が担う。
  // 商品ページ (?product= が今ページに載っている商品) だけ schema.org Product/Offer を出す
  // (plans/store-product-jsonld.md)。プロフ本体には出さない (同じ商品を 2 か所で主張しない)。
  // ProfilePage とは別 gate (hasProfile に依らない)。詰め替えは storeProductJsonLd の明示項目だけ。
  const jsonLdProduct = focusProduct;
  let productJsonLd: Record<string, unknown> | null = null;
  if (jsonLdProduct) {
    const tp = await getTranslations({ locale, namespace: 'CreatorStorePurchase' });
    const tCatalog = await getTranslations({ locale, namespace: 'StoreCatalog' });
    productJsonLd = storeProductJsonLd({
      product: jsonLdProduct,
      handle: normalized,
      locale,
      origin: SITE_URL,
      sellerName: record.config.name?.trim() || `@${normalized}`,
      ...(isHostedProductCategory(jsonLdProduct.category) ? { categoryName: tCatalog(`categories.${jsonLdProduct.category}`) } : {}),
      fallbackImagePath: buildProductOgImageUrl(normalized, locale === 'en' ? 'en' : 'ja', jsonLdProduct.id),
      ...(jsonLdProduct.productKind === 'license' && licenseNftEnabled()
        ? { licenseDescriptorUrl: `${OPENPAY_CANONICAL_ORIGIN}/api/license/products/${jsonLdProduct.id}` }
        : {}),
      labels: {
        price: tp('priceLabel'),
        fee: tp('feeLabel'),
        usageHeading: tp('usageHeading'),
        usage: { commercial: tp('usageCommercial'), modify: tp('usageModify'), redistribute: tp('usageRedistribute') },
        usageNote: tp('usageNote'),
        usageDisclaimer: tp('usageDisclaimer'),
      },
    });
  }
  const cartParam = storefront ? routeSearch.get('cart') : null;
  const initialCart = cartParam ? decodeAgentCart(cartParam) : null;
  // SEO/AIEO (S2): 公開プロフィールを ProfilePage.mainEntity=Person で機械可読化。
  // gate はページ描画と同じ計算済み値 (!storefront && hasProfile) — 可視内容と構造化データを
  // 一致させる。sameAs は SNS アイコン行と同じ情報源 (profile.socials) のみで、一般リンクは
  // 含めない (エンティティ同定の誤爆防止)。escape は JsonLd (safeJsonLd) に委譲。
  // 同じ値をチップの欄 (ReceiveMethodPicker → TipForm のヘッダーの丸) にも渡す (上のプロフと同じ画像)。
  // 大文字の HTTPS:// も https として扱う (保存の検証 isHttpsUrl と同じ規則)。解いた形 (URL.href) で渡す:
  // `https:cdn.example/a.png` (// なし) も検証を通るが、そのまま <img src> に渡すとページからの相対の path に解かれる。
  const avatarHttps = profile?.avatar && isHttpsUrl(profile.avatar) ? new URL(profile.avatar).href : undefined;
  const profileJsonLd =
    !storefront && hasProfile
      ? {
          '@context': 'https://schema.org',
          '@type': 'ProfilePage',
          mainEntity: {
            '@type': 'Person',
            ...(record.config.name ? { name: record.config.name } : {}),
            alternateName: `@${normalized}`,
            ...(profile?.bio ? { description: profile.bio } : {}),
            ...(avatarHttps ? { image: avatarHttps } : {}),
            url: `${SITE_URL}/@${normalized}`,
            ...(profile?.socials?.length ? { sameAs: profile.socials } : {}),
          },
        }
      : null;
  const t = await getTranslations({ locale, namespace: 'HandleProfile' });
  const storeReturnLabel = (
    await getTranslations({ locale, namespace: 'StorePage' })
  )('backToStore');
  // クリエイターのアクセント色 (config.color)。link-in-bio の背景ウォッシュに薄く効かせ、
  // 各ページに固有の質感を与える (足し算)。不正値は既定ブルー。
  const accent =
    record.config.color && /^#[0-9a-fA-F]{6}$/.test(record.config.color)
      ? record.config.color
      : '#2563eb';
  // 着せ替えテーマ (profile.theme)。clean(既定) は従来の淡いウォッシュ + 明色フッターのまま。
  // night はページ全体をダーク化するためフッター等の可読色を明色系へ切替える (掟8: コントラスト確保)。
  const theme = resolveHandleTheme(record.profile?.theme);
  const pageTheme = handlePageTheme(accent, theme);
  const darkFooter = !storefront && pageTheme.dark;
  const sellerName = record.config.name?.trim() || `@${normalized}`;
  // 商品が 2 つ以上あるプロフ (?product= なし) は PC で広げ、lg で左にプロフィールと応援・右に商品 (md 以上で 2 列) にする。
  // 商品が 0〜1 つのプロフ (応援だけの link-in-bio など) と店舗ページは従来の細い 1 列のまま
  // (1 つだと 2 列の片側が空く)。スマホはどれも従来どおり。
  const wideProfile = !storefront && !focusProduct && creatorProducts.length >= 2;
  const viewAllHref = `/${locale}/store?q=${encodeURIComponent(`@${normalized}`)}`;

  return (
    <main
      // 商品ページと商品のあるプロフだけ PC で広げる (スマホは従来の幅)。
      // pb-28 = スマホの画面下の固定購入バー (商品ページ) にフッターが隠れない余白。
      className={`mx-auto w-full max-w-md px-4 pt-5 ${
        focusProduct
          ? 'pb-28 md:max-w-3xl lg:max-w-6xl lg:pb-12'
          : wideProfile
            ? 'pb-12 md:max-w-3xl lg:max-w-6xl'
            : 'pb-12'
      }`}
      data-handle-theme={darkFooter ? 'night' : undefined}
    >
      {profileJsonLd && <JsonLd value={profileJsonLd} />}
      {productJsonLd && <JsonLd value={productJsonLd} />}
      {/* link-in-bio のみアクセントの背景ウォッシュ (storefront は独自の意匠なので付けない)。
          clean = 現行どおり上部 h-96 の淡いウォッシュ。他テーマは全画面 (inset-0) を覆う地色。 */}
      {!storefront && (
        <div
          aria-hidden
          className={`pointer-events-none fixed -z-10 ${
            pageTheme.full ? 'inset-0' : 'inset-x-0 top-0 h-96'
          }`}
          style={{ background: pageTheme.background }}
        />
      )}
      {fromStore && (
        <div className="mb-3">
          <Link
            href={`/${locale}/store`}
            prefetch={false}
            className="inline-flex items-center gap-1.5 rounded-full bg-white/90 px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm ring-1 ring-slate-200 hover:bg-white"
          >
            ← {storeReturnLabel}
          </Link>
        </div>
      )}
      <div className="mb-3 flex items-center justify-between gap-2">
        {/* 店舗ページは入口として開かれるので OpenPay への戻り導線を上部に出す
            (link-in-bio はフッターのアイコンが主導線なので左は空) */}
        {storefront ? (
          <Link
            href={`/${locale}`}
            prefetch={false}
            className="text-xs font-medium text-slate-500 hover:text-slate-700"
          >
            ← OpenPay
          </Link>
        ) : (
          <HandleShareButton
            handle={normalized}
            name={record.config.name}
            dark={darkFooter}
            // 商品ページでは商品を共有する (X のカードを商品のカードにする)。
            {...(focusProduct ? { product: { id: focusProduct.id, title: focusProduct.title } } : {})}
          />
        )}
        <LocaleSwitcher />
      </div>
      {storefront ? (
        // 店舗公開時: /@shop = 店そのもの (メニュー + カート + 支払い)。
        // /checkout の「←」がこの店舗ページへ戻れるよう自ページのパス + 店名を渡す。
        <MobileOrderView
          config={storefront}
          backHref={`/${locale}/@${normalized}`}
          backLabel={storefront.shopName}
          handle={normalized}
          live={live}
          initialCart={initialCart}
        />
      ) : focusProduct ? (
        <>
          <CreatorStoreProductFocus
            product={focusProduct}
            sellerName={sellerName}
            profileHref={`/${locale}/@${normalized}`}
            sellerDisclosureHref={`/${locale}/store/seller/${record.owner}`}
          />
          <CreatorStoreOtherProducts
            products={otherProducts}
            handle={normalized}
            fromStore={fromStore}
            dark={darkFooter}
            viewAllHref={viewAllHref}
            totalCount={scopedHosted.length}
          />
          {/* プロフィールと応援は従来の幅 (link-in-bio の 1 列) のまま下に置く。名前の見出しは商品名 (h1) の下なので h2。 */}
          <div className="mx-auto mt-12 max-w-md">
            {hasProfile && (
              <div className="mb-7">
                <HandleProfileView
                  config={record.config}
                  profile={profile}
                  handle={normalized}
                  nameAs="h2"
                />
              </div>
            )}
            <ReceiveMethodPicker config={record.config} theme={theme} avatar={avatarHttps} />
          </div>
        </>
      ) : (
        // wideProfile: スマホと md は従来の順 (プロフィール → 商品 → 応援) の 1 列。lg は grid の位置指定で
        // 左にプロフィールと応援 (link-in-bio の幅)・右に商品 (2 行ぶん)。左列は sticky にしない
        // (応援フォームを開くと画面より縦に長くなり、下が隠れる)。
        // grid-rows-[auto_1fr]: 1 行目はプロフィールの高さちょうど。商品の列が長いとき、伸びた分が auto の 2 行に
        // 分けて足されてプロフィールと応援の間が空くのを防ぐ (余りは 1fr の 2 行目 = 応援の下が受ける)。
        <div
          className={
            wideProfile
              ? 'lg:grid lg:grid-cols-[22rem_minmax(0,1fr)] lg:grid-rows-[auto_1fr] lg:gap-x-12'
              : undefined
          }
        >
          {hasProfile && (
            <div
              className={`mb-7${
                wideProfile
                  ? ' mx-auto max-w-md lg:col-start-1 lg:row-start-1 lg:mx-0'
                  : ''
              }`}
            >
              <HandleProfileView
                config={record.config}
                profile={profile}
                handle={normalized}
              />
            </div>
          )}
          {creatorProducts.length > 0 ? (
            <div
              className={
                wideProfile
                  ? 'lg:col-start-2 lg:row-span-2 lg:row-start-1'
                  : undefined
              }
            >
              <CreatorStorefrontSection
                products={creatorProducts}
                accent={accent}
                theme={theme}
                layout={wideProfile ? 'grid' : 'list'}
                sellerDisclosureHref={`/${locale}/store/seller/${record.owner}`}
                {...(profileSelection.hiddenCount > 0
                  ? {
                      viewAllHref,
                      hiddenCount: profileSelection.hiddenCount,
                    }
                  : {})}
              />
            </div>
          ) : null}
          {/* 受取方法メニュー (複数なら選択ボタン、1つなら TipForm 直描画)。決済本体は TipForm に委譲。
              theme は見出し/説明の可読色のみ調整 (night)・決済動作は不変 (掟12)。 */}
          <div
            className={
              wideProfile
                ? `mx-auto max-w-md lg:col-start-1 lg:mx-0 lg:self-start ${
                    hasProfile ? 'lg:row-start-2' : 'lg:row-start-1'
                  }`
                : undefined
            }
          >
            <ReceiveMethodPicker config={record.config} theme={theme} avatar={avatarHttps} />
          </div>
        </div>
      )}
      {/* link-in-bio フッター: (1) 取消不可の開示を簡潔に再掲 (共通 AlphaNotice はこのページでは
          出さないため・本体は /disclaimer)、(2) "Powered by OpenPay" で OpenPay 本体への導線 +
          発見性 (link-in-bio の成長ループ)。主役はクリエイターなので控えめに。
          storefront では出さない (MobileOrderView が独自に戻り導線を持つ)。 */}
      {!storefront && (
        <footer className="mt-12 flex flex-col items-center gap-3 pb-2 text-center">
          <p
            className={`max-w-xs text-[11px] leading-relaxed ${
              darkFooter ? 'text-slate-300' : 'text-slate-400'
            }`}
          >
            {t('footerSafety')}{' '}
            <Link
              href={`/${locale}/disclaimer`}
              prefetch={false}
              className={`underline underline-offset-2 ${
                darkFooter ? 'hover:text-white' : 'hover:text-slate-600'
              }`}
            >
              {t('footerSafetyMore')}
            </Link>
          </p>
          {/* 成長ループ: 訪問者 (チップを送る側) を作成側へ誘導。lit.link/Linktree の
              下部 "create your own" ピルと同型で、実 URL の形 (open-pay.jp/@you) を
              見せて「何が手に入るか」を一瞬で伝える (user 提案 2026-07-29)。
              主役はクリエイターなので、リンクボタン群より一段控えめなピルに留める。 */}
          <Link
            href={`/${locale}/create?tab=profile`}
            prefetch={false}
            className={`inline-flex items-center rounded-full border px-4 py-2 font-mono text-xs font-semibold shadow-sm transition hover:-translate-y-0.5 ${
              darkFooter
                ? 'border-white/20 bg-white/10 text-slate-100 hover:bg-white/15'
                : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
            }`}
          >
            open-pay.jp/<span className={darkFooter ? 'text-sky-300' : 'text-brand'}>@you</span>
          </Link>
          <Link
            href={`/${locale}/create?tab=profile`}
            prefetch={false}
            className={`-mt-1 text-[11px] underline underline-offset-2 transition ${
              darkFooter
                ? 'text-slate-300 hover:text-white'
                : 'text-slate-400 hover:text-slate-600'
            }`}
          >
            {t('createYourOwn')}
          </Link>
          <Link
            href={`/${locale}`}
            className={`inline-flex items-center gap-1.5 text-xs font-semibold transition ${
              darkFooter
                ? 'text-slate-300 hover:text-white'
                : 'text-slate-400 hover:text-slate-700'
            }`}
          >
            <NextImage
              src="/icon-512.png"
              alt=""
              width={20}
              height={20}
              className="h-5 w-5 rounded-md"
            />
            {t('poweredBy')}
          </Link>
        </footer>
      )}
    </main>
  );
}
