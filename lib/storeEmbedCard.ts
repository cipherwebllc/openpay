// Store の販売中の商品を、出品者のサイトに貼る「カード」の HTML (純関数)。
// 注文リンクの「サイトに置くボタン」(lib/orderLinkSiteButton.ts) と同じ考え方で、貼るのは単一の <a> だけ
// (JavaScript・iframe・class・外部 CSS なし・OpenPay への通信なし)。中は画像 (か絵文字の面)・題・合計・USDC の行・
// 「OpenPay で購入」の帯で、見た目に効く値をすべて inline の style に書く。
// - 使う要素は a・img・span だけ (文中に置ける要素)。div を使わない: サイトの本文は <p> で包まれることが多く、
//   <p> の中の <div> はブラウザが <p> を閉じてカードを割る。段にしたい所は span に display:block。
// - 段の間に半角の空白を 1 つ入れる (読み上げの名前と textContent で語がつながらない)。段はどれも display:block
//   なので、間の空白は描かれない。改行は入れない (1 行のまま = 貼った先の CMS が <br> を挟まない)。
// - 色は a に頼らず、文字を持つ span それぞれに書く (サイトの a:hover の色を引き継がない)。
// - リンク先は「シェア用リンクをコピー」と同じ商品ページの URL。target="_blank" rel="noopener" は前例と同じ
//   (noreferrer を付けない = 商品ページの参照元に貼った先のサイトが出る)。
// - お金の計算はしない (合計の文字は呼ぶ側が hostedPurchaseTotalJpyc で作って渡す)。
// 作る画面の見本は、この関数の戻り値をそのまま描く (見本と貼ったカードの見た目をそろえる)。

import { escapeHtmlAttr } from './htmlEscape';

/** OpenPay の主ボタンの色 (tailwind.config.ts の brand.DEFAULT)。白い文字とのコントラストは AA を満たす。 */
const BRAND = '#1e40af';
const INK = '#0f172a';
const MUTED = '#475569';
const SURFACE = '#f1f5f9';
/** 書体は注文リンクのサイトのボタン (ORDER_LINK_SITE_BUTTON_STYLE) と同じ並び。値に " を使わない。 */
const FONT_FAMILY = "font-family:system-ui,-apple-system,'Segoe UI','Hiragino Sans','Noto Sans JP',sans-serif";

/**
 * カード全体 (a)。幅 320px・狭い所では max-width で縮む。外側の margin を持たない (間隔は貼る側に任せる)。
 * - border・box-shadow・text-decoration: リンクに下線を枠や影で描くテーマの指定を上書きする。
 * - letter-spacing・font-feature-settings・word-break: 和文のサイトの本文の字間・詰め組 (palt)・break-all を
 *   引き継がない (「JPYC (Polygon)」が途中で折れない・見本と貼ったカードで文字の幅が変わらない)。
 */
export const STORE_EMBED_CARD_STYLE = [
  'display:inline-block',
  'box-sizing:border-box',
  'width:320px',
  'max-width:100%',
  'overflow:hidden',
  'vertical-align:top',
  'margin:0',
  'padding:0',
  'border:1px solid #e2e8f0',
  'border-radius:16px',
  'background:#ffffff',
  `color:${INK}`,
  FONT_FAMILY,
  'font-size:16px',
  'font-weight:400',
  'font-style:normal',
  'line-height:1.5',
  'letter-spacing:normal',
  'font-feature-settings:normal',
  'text-align:left',
  'text-decoration:none',
  'text-transform:none',
  'text-indent:0',
  'white-space:normal',
  'word-break:normal',
  'overflow-wrap:anywhere',
  'box-shadow:none',
].join(';');

/** 商品の画像 (img)。4:3 で切り抜く。サイトの img の指定 (max-width・枠・角・影) を打ち消す。 */
export const STORE_EMBED_CARD_IMAGE_STYLE = [
  'display:block',
  'width:100%',
  'max-width:none',
  'height:auto',
  'aspect-ratio:4/3',
  'object-fit:cover',
  'margin:0',
  'padding:0',
  'border:0',
  'border-radius:0',
  'box-shadow:none',
  `background:${SURFACE}`,
].join(';');

/** 画像が無いときの絵文字の面 (span)。width:100% = 貼った先の flex の直下でも縮まない。 */
export const STORE_EMBED_CARD_EMOJI_STYLE = [
  'display:flex',
  'width:100%',
  'margin:0',
  'padding:0',
  'align-items:center',
  'justify-content:center',
  'aspect-ratio:4/3',
  `background:${SURFACE}`,
  'font-size:64px',
  'line-height:1',
].join(';');

/** 本文の箱 (span)。 */
export const STORE_EMBED_CARD_BODY_STYLE = ['display:block', 'padding:12px 16px 16px'].join(';');

/** 題 (span)。 */
export const STORE_EMBED_CARD_TITLE_STYLE = [
  'display:block',
  `color:${INK}`,
  'font-size:16px',
  'font-weight:700',
  'line-height:24px',
].join(';');

/** 合計 (span)。 */
export const STORE_EMBED_CARD_PRICE_STYLE = [
  'display:block',
  'margin-top:4px',
  `color:${INK}`,
  'font-size:18px',
  'font-weight:700',
  'line-height:28px',
].join(';');

/** USDC の行 (span)。margin-top は価格を出さないときも題と詰まらないため。 */
export const STORE_EMBED_CARD_USDC_STYLE = [
  'display:block',
  'margin-top:4px',
  `color:${MUTED}`,
  'font-size:12px',
  'line-height:18px',
].join(';');

/** 購入の帯 (span)。カード全体が 1 つのリンクなので、帯は見た目だけ (リンクの中にリンクやボタンを入れない)。 */
export const STORE_EMBED_CARD_CTA_STYLE = [
  'display:block',
  'box-sizing:border-box',
  'min-height:44px',
  'margin-top:12px',
  'padding:12px 16px',
  'border-radius:12px',
  `background:${BRAND}`,
  'color:#ffffff',
  'font-size:16px',
  'font-weight:700',
  'line-height:20px',
  'text-align:center',
].join(';');

export type StoreEmbedCardInput = {
  /** 商品ページの URL (「シェア用リンクをコピー」と同じ値)。 */
  url: string;
  title: string;
  imageUrl?: string;
  emoji?: string;
  /** 合計の文字 (例「1,010 JPYC (Polygon)」)。無ければ合計の段を出さない。 */
  totalLabel?: string;
  /** USDC の行の文字。無ければ USDC の段を出さない。 */
  usdcLabel?: string;
  ctaLabel: string;
};

// 空白か制御文字を含む URL は通さない (属性の中で URL が割れる・ブラウザが黙って直した別の URL になるのを断つ)。
const URL_UNSAFE_RE = /[\s\p{Cc}]/u;
// 文字の中の制御文字と改行 (U+2028・U+2029 も)。絵文字をつなぐ ZWJ (Cf) は落とさない (絵文字が割れる)。
const TEXT_BREAK_RE = /[\p{Cc}\u2028\u2029]/gu;

// 「https:example.com」のように // の無い形は、new URL は https の URL として読むが、貼った先の https のページでは
// そのページの中の相対の URL として読まれる (検査した URL と開く URL がずれる)。// まで書いた形だけを通す。
const ABSOLUTE_HTTP_RE = /^https?:\/\//;

/**
 * カードのリンク先に使える URL か。https のほか、開発中の手元 (http://localhost・http://127.0.0.1) だけ。
 * 出力は他人のサイトの HTML と、OpenPay と同じ origin で描く見本になるので、javascript: などの URL が
 * そこへ出ていくのを入口で断つ (escapeHtmlAttr は & " < > しか変えない)。出品の画面はこれが偽ならカードの導線を出さない。
 */
export function isStoreEmbedCardUrl(value: string): boolean {
  if (URL_UNSAFE_RE.test(value) || !ABSOLUTE_HTTP_RE.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

/**
 * 画像に使える URL か (https だけ)。保存のときにも https を確かめている (parseOptionalDisplayUrl) が、
 * その検査が将来ゆるんでも、https でない URL が他人のサイトの HTML へ出ていくのを断つ。
 */
function isCardImageUrl(value: string): boolean {
  if (URL_UNSAFE_RE.test(value) || !value.startsWith('https://')) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** 要素の中に入れる文字。改行が混じると「1 行」が壊れて貼った先の CMS が <br> を挟むので、空白にしてから実体参照化する。 */
function cardText(value: string): string {
  return escapeHtmlAttr(value.replace(TEXT_BREAK_RE, ' '));
}

/** サイトに貼るカードの HTML (1 行)。リンク先に使えない URL なら null (呼ぶ側はカードの導線を出さない)。 */
export function storeEmbedCardHtml(input: StoreEmbedCardInput): string | null {
  if (!isStoreEmbedCardUrl(input.url)) return null;
  const media =
    input.imageUrl && isCardImageUrl(input.imageUrl)
      ? `<img src="${escapeHtmlAttr(input.imageUrl)}" alt="" width="320" height="240" loading="lazy" decoding="async" referrerpolicy="no-referrer" style="${STORE_EMBED_CARD_IMAGE_STYLE}">`
      : `<span aria-hidden="true" style="${STORE_EMBED_CARD_EMOJI_STYLE}">${cardText(input.emoji || '📦')}</span>`;
  const rows = [
    `<span style="${STORE_EMBED_CARD_TITLE_STYLE}">${cardText(input.title)}</span>`,
    input.totalLabel ? `<span style="${STORE_EMBED_CARD_PRICE_STYLE}">${cardText(input.totalLabel)}</span>` : null,
    input.usdcLabel ? `<span style="${STORE_EMBED_CARD_USDC_STYLE}">${cardText(input.usdcLabel)}</span>` : null,
    `<span style="${STORE_EMBED_CARD_CTA_STYLE}">${cardText(input.ctaLabel)}</span>`,
  ].filter((row): row is string => row !== null);
  return `<a href="${escapeHtmlAttr(input.url)}" target="_blank" rel="noopener" style="${STORE_EMBED_CARD_STYLE}">${media} <span style="${STORE_EMBED_CARD_BODY_STYLE}">${rows.join(' ')}</span></a>`;
}
