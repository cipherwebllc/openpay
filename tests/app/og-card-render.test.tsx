// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ImageResponse } from 'next/og';
import { ogCardElement, OG_FONTS, OG_HEIGHT, OG_WIDTH } from '@/app/api/og/_card';
import {
  buildHandleOgModel,
  buildProductOgModel,
  buildStorefrontOgModel,
  buildTipOgModel,
  tipModelToCard,
  type OgCardModel,
} from '@/lib/ogTipCard';

// OG カード (X 等に貼ったときの画像) の文字が白パネルの外へ出ないことを、実際に描いて確かめる。
// 文字ありと文字なし (同じカードで文言だけ空) を描き、画素が違う範囲 = 文字とピルの範囲が、
// 白パネルの内側に収まっているかを見る。入力は各モデルの表示上限いっぱいの長さ (名前 20 字・handle 30 字・
// bio 48 字・商品名 30 字) と、cover 付きのプロフ (白パネルが低い) の組み合わせ。

type Image = { width: number; height: number; px: Uint8Array };

// resvg の PNG (RGBA 8bit・interlace なし) だけを読む最小のデコーダ。
function decodePng(buf: Buffer): Image {
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      expect([data[8], data[9], data[12]]).toEqual([8, 6, 0]);
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const px = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const cur = raw[y * (stride + 1) + 1 + x];
      const a = x >= 4 ? px[y * stride + x - 4] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? px[(y - 1) * stride + x - 4] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + x] = (cur + pred) & 0xff;
    }
  }
  return { width, height, px };
}

async function render(model: OgCardModel, cover: string | null): Promise<Image> {
  const res = new ImageResponse(ogCardElement(model, null, cover), {
    width: OG_WIDTH,
    height: OG_HEIGHT,
    fonts: OG_FONTS,
  });
  return decodePng(Buffer.from(await res.arrayBuffer()));
}

function rgb(img: Image, x: number, y: number): [number, number, number] {
  const i = (y * img.width + x) * 4;
  return [img.px[i], img.px[i + 1], img.px[i + 2]];
}

const isPanel = ([r, g, b]: [number, number, number]) => r > 235 && g > 235 && b > 235;

// 白パネルの範囲。文字なしの画像で、右の余白 (列より右・x=1110) の縦と、中ほどの行の横を調べる。
function panelBox(blank: Image) {
  const ys = [...Array(blank.height).keys()].filter((y) => isPanel(rgb(blank, 1110, y)));
  const top = ys[0];
  const bottom = ys[ys.length - 1];
  const mid = Math.round((top + bottom) / 2);
  const xs = [...Array(blank.width).keys()].filter((x) => isPanel(rgb(blank, x, mid)));
  return { top, bottom, left: xs[0], right: xs[xs.length - 1] };
}

// 文字ありと文字なしで画素が違う範囲 (アバターの円・下段のブランドは同じなので出ない)。
function inkBox(full: Image, blank: Image) {
  let count = 0;
  let top = Infinity;
  let bottom = -Infinity;
  let left = Infinity;
  let right = -Infinity;
  for (let y = 0; y < full.height; y++) {
    for (let x = 0; x < full.width; x++) {
      const [r1, g1, b1] = rgb(full, x, y);
      const [r2, g2, b2] = rgb(blank, x, y);
      if (Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2) > 30) {
        count++;
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }
  }
  return { count, top, bottom, left, right };
}

function blanked(m: OgCardModel): OgCardModel {
  // 文言だけ空にする (ピルの行は消える)。見出しは空でも行の高さが残るが、画素は出ない。
  return { ...m, heading: '', handleLine: m.handleLine ? '' : undefined, bio: undefined, chips: [] };
}

const COVER = `data:image/png;base64,${readFileSync(join(process.cwd(), 'public/icon-512.png')).toString('base64')}`;
const NAME20 = '日'.repeat(20);
const BIO48 = '日'.repeat(48);
const HANDLE30 = 'w'.repeat(30);

const cases: Array<[string, OgCardModel, string | null]> = [
  [
    'cover 付きのプロフ (英語・名前 20 字・handle 30 字・bio 48 字・ピル 2 つ)',
    buildHandleOgModel({ handle: HANDLE30, name: NAME20, bio: BIO48, tokenLabels: ['JPYC', 'USDC'], gaslessTokens: ['JPYC', 'USDC'], standardTokens: ['USDC'], locale: 'en' }),
    COVER,
  ],
  [
    'cover 付きのプロフ (日本語・同じ長さ)',
    buildHandleOgModel({ handle: HANDLE30, name: NAME20, bio: BIO48, tokenLabels: ['JPYC', 'USDC'], gaslessTokens: ['JPYC', 'USDC'], standardTokens: ['USDC'], locale: 'ja' }),
    COVER,
  ],
  [
    '商品 (商品名 30 字・出品者名 20 字・handle 30 字)',
    buildProductOgModel({ handle: HANDLE30, name: NAME20, title: '題'.repeat(30), totalJpyc: '1000000', locale: 'ja' }),
    null,
  ],
  [
    '商品 (空白の無い英数字の商品名)',
    buildProductOgModel({ handle: 'seller', name: 'Seller', title: 'W'.repeat(30), totalJpyc: '1010', locale: 'en' }),
    null,
  ],
  [
    '店舗 (店名 20 字・ひとこと 48 字・handle 30 字)',
    buildStorefrontOgModel({ handle: HANDLE30, shopName: NAME20, tagline: BIO48, locale: 'ja' }),
    null,
  ],
  // 68px で 1 行と見る欧文の名前 (目安の幅の境目)。外れても 68px は 1 行までなので下へはみ出さない。
  ...['Handmade Goods Co', 'Wonderful Moments', 'Illustration Club', 'Mmmmmmmmmm', '1234567890123', '古道具&雑貨@京都本店'].map(
    (name): [string, OgCardModel, string | null] => [
      `cover 付きのプロフ (英語・名前「${name}」・handle 30 字・bio 48 字・ピル 2 つ)`,
      buildHandleOgModel({ handle: HANDLE30, name, bio: BIO48, tokenLabels: ['JPYC', 'USDC'], gaslessTokens: ['JPYC', 'USDC'], standardTokens: ['USDC'], locale: 'en' }),
      COVER,
    ],
  ),
  [
    'チップ (名前の上限いっぱい)',
    tipModelToCard(buildTipOgModel(new URLSearchParams({ to: '0x52d4901142e2B5680027da5EB47C86CB02a3cA81', token: 'jpyc', name: NAME20 }))),
    null,
  ],
];

describe('OG カードの文字は白パネルの中に収まる (実描画)', () => {
  it.each(cases)('%s', async (_label, model, cover) => {
    const [full, blank] = await Promise.all([render(model, cover), render(blanked(model), cover)]);
    const panel = panelBox(blank);
    const ink = inkBox(full, blank);
    // 文字とピルが描かれていること (空の差分は境界の比較を素通りする)。
    expect(ink.count).toBeGreaterThan(1000);
    // パネルの角の丸み・アンチエイリアスの分の余白を見て、内側に少し余裕があることを求める。
    expect(ink.left).toBeGreaterThanOrEqual(panel.left + 4);
    expect(ink.top).toBeGreaterThanOrEqual(panel.top + 4);
    expect(ink.bottom).toBeLessThanOrEqual(panel.bottom - 4);
    expect(ink.right).toBeLessThanOrEqual(panel.right - 4);
  }, 60_000);
});
