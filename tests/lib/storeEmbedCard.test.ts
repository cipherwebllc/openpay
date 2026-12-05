// Store の商品の「サイトに貼るカード」の HTML (lib/storeEmbedCard.ts) の検査:
// - 根は <a> 1 つ・中は img と span だけ・決めた属性だけ (script・iframe・div・class・on…= なし)・1 行
// - URL と文字は実体参照化され、& " < > ' を含む値でも HTML が壊れず、取り出した値が元と一致する
// - リンク先は https (と開発中の手元) だけ・画像は https だけ・改行と制御文字は空白になる
// - 見た目に効く値をすべて inline の style に書く・<p> の中に貼ってもカードが割れない

import { describe, expect, it } from 'vitest';
import {
  STORE_EMBED_CARD_BODY_STYLE,
  STORE_EMBED_CARD_CTA_STYLE,
  STORE_EMBED_CARD_EMOJI_STYLE,
  STORE_EMBED_CARD_IMAGE_STYLE,
  STORE_EMBED_CARD_PRICE_STYLE,
  STORE_EMBED_CARD_STYLE,
  STORE_EMBED_CARD_TITLE_STYLE,
  STORE_EMBED_CARD_USDC_STYLE,
  isStoreEmbedCardUrl,
  storeEmbedCardHtml,
  type StoreEmbedCardInput,
} from '@/lib/storeEmbedCard';

const URL_ = 'https://open-pay.jp/ja/@alice?product=h_0123456789abcdef0123456789abcdef';
const IMAGE = 'https://abc.public.blob.vercel-storage.com/store/item.png';

function input(patch: Partial<StoreEmbedCardInput> = {}): StoreEmbedCardInput {
  return {
    url: URL_,
    title: 'ホバーボード 3D モデル',
    imageUrl: IMAGE,
    emoji: '🛹',
    totalLabel: '1,010 JPYC (Polygon)',
    usdcLabel: 'USDC (Base) でも購入可',
    ctaLabel: 'OpenPay で購入',
    ...patch,
  };
}

function html(patch: Partial<StoreEmbedCardInput> = {}): string {
  const out = storeEmbedCardHtml(input(patch));
  expect(out).not.toBeNull();
  return out as string;
}

/** 貼られた HTML を、サイトのページと同じくブラウザの parser で読む。 */
function parse(markup: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = markup;
  return template.content;
}

function onlyAnchor(markup: string): HTMLAnchorElement {
  const content = parse(markup);
  expect(content.childNodes).toHaveLength(1);
  const anchor = content.firstElementChild;
  expect(anchor?.tagName).toBe('A');
  return anchor as HTMLAnchorElement;
}

/** 要素ごとに許す属性。これ以外の属性は出さない。 */
const ALLOWED_ATTRS: Record<string, readonly string[]> = {
  A: ['href', 'target', 'rel', 'style'],
  IMG: ['src', 'alt', 'width', 'height', 'loading', 'decoding', 'referrerpolicy', 'style'],
  SPAN: ['style', 'aria-hidden'],
};

const ALL_STYLES = [
  STORE_EMBED_CARD_STYLE,
  STORE_EMBED_CARD_IMAGE_STYLE,
  STORE_EMBED_CARD_EMOJI_STYLE,
  STORE_EMBED_CARD_BODY_STYLE,
  STORE_EMBED_CARD_TITLE_STYLE,
  STORE_EMBED_CARD_PRICE_STYLE,
  STORE_EMBED_CARD_USDC_STYLE,
  STORE_EMBED_CARD_CTA_STYLE,
];

describe('storeEmbedCardHtml の形', () => {
  it.each([
    ['画像あり・全部の段', {}],
    ['画像なし (絵文字の面)', { imageUrl: undefined }],
    ['価格なし・USDC なし', { totalLabel: undefined, usdcLabel: undefined }],
  ])('根は <a> 1 つ・中は img と span だけ・決めた属性だけ (%s)', (_name, patch) => {
    const anchor = onlyAnchor(html(patch));
    for (const element of [anchor, ...anchor.querySelectorAll('*')]) {
      expect(['A', 'IMG', 'SPAN']).toContain(element.tagName);
      if (element !== anchor) expect(element.tagName).not.toBe('A');
      for (const { name } of [...element.attributes]) {
        expect(ALLOWED_ATTRS[element.tagName]).toContain(name);
      }
    }
    expect(anchor.getAttribute('href')).toBe(URL_);
    expect(anchor.getAttribute('target')).toBe('_blank');
    expect(anchor.getAttribute('rel')).toBe('noopener');
  });

  it('script・iframe・div・class・javascript:・on…= が無く、1 行で、生の & が無い', () => {
    const markup = html({ url: `${URL_}&x=1`, title: 'A & B' });
    for (const banned of ['<script', '<iframe', '<style', '<link', '<div', '<p', 'class=', 'javascript:']) {
      expect(markup.toLowerCase()).not.toContain(banned);
    }
    expect(markup).not.toMatch(/\son[a-z]+=/i);
    expect(markup).not.toMatch(/[\r\n]/);
    expect(markup).not.toMatch(/&(?!amp;|quot;|lt;|gt;)/);
    for (const style of ALL_STYLES) expect(style).not.toContain('"');
  });

  it('& " < > \' を生のまま含む題・URL・画像の URL でも壊れず、取り出した値が元と一致する', () => {
    const title = `<b>"Tom's" & <i>Jerry</i></b>`;
    const url = `${URL_}&q="x'<y>"&r=1`;
    const imageUrl = `${IMAGE}?v=1&w="2"><b>'`;
    const anchor = onlyAnchor(html({ title, url, imageUrl }));
    expect([...anchor.attributes].map((a) => a.name)).toEqual(['href', 'target', 'rel', 'style']);
    expect(anchor.getAttribute('href')).toBe(url);
    const img = anchor.querySelector('img');
    expect([...(img?.attributes ?? [])].map((a) => a.name)).toEqual(ALLOWED_ATTRS.IMG);
    expect(img?.getAttribute('src')).toBe(imageUrl);
    const spans = anchor.querySelectorAll(':scope > span > span');
    expect(spans[0].textContent).toBe(title);
    expect(anchor.querySelectorAll('b, i')).toHaveLength(0);
  });

  it('画像は https だけ <img> にし、それ以外は絵文字の面にする', () => {
    const img = onlyAnchor(html()).querySelector('img');
    expect(img?.getAttribute('alt')).toBe('');
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(img?.getAttribute('loading')).toBe('lazy');
    for (const imageUrl of ['http://example.com/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', '', 'not a url', 'https://example.com/a b.png', 'https:images.example/a.png', 'HTTPS://images.example/a.png', '//images.example/a.png']) {
      const anchor = onlyAnchor(html({ imageUrl }));
      expect(anchor.querySelector('img')).toBeNull();
      const face = anchor.firstElementChild as HTMLElement;
      expect(face.tagName).toBe('SPAN');
      expect(face.getAttribute('aria-hidden')).toBe('true');
      expect(face.textContent).toBe('🛹');
    }
    expect(onlyAnchor(html({ imageUrl: undefined, emoji: undefined })).firstElementChild?.textContent).toBe('📦');
  });

  it('合計と USDC の段は、文字を渡したときだけ出る', () => {
    const full = onlyAnchor(html()).querySelectorAll(':scope > span > span');
    expect([...full].map((s) => s.textContent)).toEqual([
      'ホバーボード 3D モデル',
      '1,010 JPYC (Polygon)',
      'USDC (Base) でも購入可',
      'OpenPay で購入',
    ]);
    const noPrice = onlyAnchor(html({ totalLabel: undefined })).querySelectorAll(':scope > span > span');
    expect([...noPrice].map((s) => s.textContent)).toEqual(['ホバーボード 3D モデル', 'USDC (Base) でも購入可', 'OpenPay で購入']);
    const minimal = onlyAnchor(html({ totalLabel: undefined, usdcLabel: undefined })).querySelectorAll(':scope > span > span');
    expect([...minimal].map((s) => s.textContent)).toEqual(['ホバーボード 3D モデル', 'OpenPay で購入']);
  });

  it('見た目に効く値が inline にあり、文字を持つ span は自分の color を持つ', () => {
    const anchor = onlyAnchor(html());
    const a = anchor.getAttribute('style') ?? '';
    for (const decl of ['width:320px', 'max-width:100%', 'border-radius:16px', 'background:#ffffff', 'color:#0f172a', 'letter-spacing:normal', 'font-feature-settings:normal', 'word-break:normal', 'text-decoration:none', 'font-family:']) {
      expect(a).toContain(decl);
    }
    expect(a).not.toMatch(/(^|;)margin:(?!0)/);
    const rows = anchor.querySelectorAll(':scope > span > span');
    for (const row of rows) expect(row.getAttribute('style')).toMatch(/(^|;)color:#/);
    expect(rows[rows.length - 1].getAttribute('style')).toContain('min-height:44px');
    expect(anchor.querySelector('img')?.getAttribute('style')).toContain('aspect-ratio:4/3');
  });

  it('<p> の中に貼っても、カードが <p> の外へ割れない', () => {
    const content = parse(`<p>おすすめ: ${html()} ほかにも</p>`);
    expect(content.children).toHaveLength(1);
    const p = content.firstElementChild as HTMLParagraphElement;
    expect(p.tagName).toBe('P');
    expect(p.querySelectorAll('a')).toHaveLength(1);
    expect(p.querySelector('a')?.querySelectorAll('span')).toHaveLength(5);
  });
});

describe('storeEmbedCardHtml の入口の検査', () => {
  it.each([
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'http://example.com/ja/@alice?product=h_1',
    'ftp://open-pay.jp/',
    '',
    '/ja/@alice?product=h_1',
    'https://open-pay.jp/ja/@alice?product=h_1 x',
    'https://open-pay.jp/ja/@alice\n?product=h_1',
    'https://open-pay.jp/ja/@alice\t?product=h_1',
    ' https://open-pay.jp/ja/@alice?product=h_1',
    'https:open-pay.jp/ja/@alice?product=h_1',
    'https:/open-pay.jp/ja/@alice?product=h_1',
    '//open-pay.jp/ja/@alice?product=h_1',
    'http://localhost.example.com/ja/@alice?product=h_1',
  ])('リンク先に使えない URL は null (%j)', (url) => {
    expect(isStoreEmbedCardUrl(url)).toBe(false);
    expect(storeEmbedCardHtml(input({ url }))).toBeNull();
  });

  it('貼った先 (別の origin のページ) で開く URL と画像の URL が、渡した URL と同じ', () => {
    const page = document.implementation.createHTMLDocument('site');
    const base = page.createElement('base');
    base.href = 'https://dwebxr.xyz/blog/post.html';
    page.head.append(base);
    const url = `${URL_}&q="x'<y>"`;
    const imageUrl = `${IMAGE}?v=1`;
    page.body.innerHTML = `<p>${html({ url, imageUrl })}</p>`;
    const anchor = page.querySelector('a') as HTMLAnchorElement;
    expect(anchor.href).toBe(new URL(url).href);
    expect(new URL(anchor.href).origin).toBe('https://open-pay.jp');
    expect((page.querySelector('img') as HTMLImageElement).src).toBe(new URL(imageUrl).href);
  });

  it.each([
    'https://open-pay.jp/en/@alice?product=h_1',
    'http://localhost:3000/ja/@alice?product=h_1',
    'http://127.0.0.1:3100/ja/@alice?product=h_1',
  ])('https と開発中の手元は通る (%s)', (url) => {
    expect(isStoreEmbedCardUrl(url)).toBe(true);
    expect(onlyAnchor(html({ url })).getAttribute('href')).toBe(url);
  });

  it('題・絵文字・文字に < " 改行 タブ U+2028 を入れても、要素が増えず 1 行のまま', () => {
    const markup = html({
      imageUrl: undefined,
      title: '一行目\r\n二行目\t<i>"x"</i>\u2028終わり',
      emoji: '<b>\n',
      totalLabel: '10\n JPYC',
      usdcLabel: 'USDC\u2029',
      ctaLabel: '<script>買う</script>',
    });
    expect(markup).not.toMatch(/[\r\n\t\u2028\u2029]/);
    const anchor = onlyAnchor(markup);
    expect(anchor.querySelectorAll('*')).toHaveLength(6);
    expect(anchor.querySelector('script, b, i')).toBeNull();
    const rows = [...anchor.querySelectorAll(':scope > span > span')].map((s) => s.textContent);
    expect(rows[0]).toBe('一行目  二行目 <i>"x"</i> 終わり');
    expect(rows[3]).toBe('<script>買う</script>');
  });

  it('ZWJ でつないだ絵文字は残し、60 字を超える題も切らない', () => {
    const family = '👨\u200d👩\u200d👧';
    const title = 'あ'.repeat(80);
    const anchor = onlyAnchor(html({ imageUrl: undefined, emoji: family, title }));
    expect(anchor.firstElementChild?.textContent).toBe(family);
    expect(anchor.querySelector(':scope > span > span')?.textContent).toBe(title);
  });

  it('段の間に空白がちょうど 1 つあり、語がつながらない', () => {
    const anchor = onlyAnchor(html());
    expect(anchor.textContent).toBe(' ホバーボード 3D モデル 1,010 JPYC (Polygon) USDC (Base) でも購入可 OpenPay で購入');
    const face = onlyAnchor(html({ imageUrl: undefined }));
    expect(face.textContent).toBe('🛹 ホバーボード 3D モデル 1,010 JPYC (Polygon) USDC (Base) でも購入可 OpenPay で購入');
    expect(html()).not.toMatch(/> {2,}</);
  });
});
