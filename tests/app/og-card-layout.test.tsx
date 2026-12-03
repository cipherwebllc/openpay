import { describe, expect, it } from 'vitest';
import { isValidElement, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { ogCardElement, ogHeadingFontSize, OG_TEXT_COLUMN_WIDTH } from '@/app/api/og/_card';
import type { OgCardModel } from '@/lib/ogTipCard';

// OG カード (チップ・プロフ・商品・店舗の共通) の文字が白パネルの外へ出ないための組み立て。
// Satori の実描画はテストでは重いので、描画の前提 (列の幅・行数の上限・折り返し) を要素の style で固定する。
// 見た目そのものは手元の dev で長い名前・空白の無い英数字・cover 付き・英語のピルを描いて確かめた。

type Styled = ReactElement<{ style?: CSSProperties; children?: ReactNode }>;

function walk(node: ReactNode, out: Styled[] = []): Styled[] {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as Styled;
  out.push(el);
  walk(el.props.children, out);
  return out;
}

function byText(root: ReactElement, text: string): CSSProperties {
  const found = walk(root).find((el) => el.props.children === text);
  if (!found) throw new Error(`no element with text ${text}`);
  return found.props.style ?? {};
}

const model: OgCardModel = {
  accent: '#10b981',
  heading: '配分構造の理想と現実を考える長い名前の会です',
  handleLine: '長い名前の出品者さんのお店です · @abcdefghijklmnopqrst',
  bio: '社会の変化を構造から考える。AI・金融インフラ・本人性・主体性について書いています。',
  chips: ['JPYC / USDC で応援', 'ガス不要 (JPYC / Base) / ガスも USDC (Arc)'],
  initial: '配',
  footer: 'ウォレットで直接受け取り',
  url: 'open-pay.jp',
  brand: 'OpenPay',
};

describe('ogHeadingFontSize', () => {
  it('68px で 1 行 (列の幅) に収まる見出しは 68、収まらなければ 56', () => {
    expect(OG_TEXT_COLUMN_WIDTH).toBe(692);
    expect(ogHeadingFontSize('Ann')).toBe(68);
    expect(ogHeadingFontSize('TERU')).toBe(68);
    // 全角 10 字 = 680px は 1 行・11 字 = 748px は 2 行になるので小さくする。
    expect(ogHeadingFontSize('あ'.repeat(10))).toBe(68);
    expect(ogHeadingFontSize('あ'.repeat(11))).toBe(56);
    expect(ogHeadingFontSize('UltraWideMonitorCalibrationKit')).toBe(56);
    expect(ogHeadingFontSize('BIは理想か配分構造か | Basic Income: Id…')).toBe(56);
    // 欧文は字ごとの幅で見る (細い字の多い名前は 68 のまま・幅の広い字は 56)。結合した絵文字は 1 字。
    expect(ogHeadingFontSize('Illustration Club')).toBe(68);
    expect(ogHeadingFontSize('Handmade Goods Co')).toBe(56);
    // 幅の広い記号 (@ & % #) を含む名前も 56 (68 と見て 1 行で … にならないように)。
    expect(ogHeadingFontSize('古道具&雑貨@京都本店')).toBe(56);
    expect(ogHeadingFontSize('WWW Music Museum')).toBe(56);
    expect(ogHeadingFontSize('👩‍💻👩‍💻👩‍💻👩‍💻')).toBe(68);
  });
});

describe.each([
  ['cover なし', null],
  ['cover 付き', 'data:image/png;base64,AAAA'],
])('ogCardElement (%s)', (_label, cover) => {
  const root = ogCardElement(model, null, cover);

  it('見出し・名前と @ の行・bio は列の幅で折り、行数の上限で打ち切る (display: block のときだけ lineClamp が効く)', () => {
    expect(byText(root, model.heading)).toMatchObject({
      display: 'block',
      lineClamp: 2,
      wordBreak: 'break-word',
      fontSize: 56,
    });
    // bio のあるカードの名前と @ の行は 1 行。bio の無いカード (商品) は「出品者名 · @handle」を 2 行まで。
    expect(byText(root, model.handleLine!)).toMatchObject({
      display: 'block',
      lineClamp: 1,
      wordBreak: 'break-word',
    });
    const noBio = ogCardElement({ ...model, bio: undefined }, null, cover);
    expect(byText(noBio, model.handleLine!)).toMatchObject({ lineClamp: 2 });
    // 68px の見出しは 1 行まで (2 行に折り返すと cover 付きで下へはみ出すため)。
    const short = ogCardElement({ ...model, heading: 'Ann' }, null, cover);
    expect(byText(short, 'Ann')).toMatchObject({ fontSize: 68, lineClamp: 1 });
    expect(byText(root, model.bio!)).toMatchObject({
      display: 'block',
      lineClamp: 1,
      wordBreak: 'break-word',
    });
  });

  it('見出しの列はパネルの残りの幅に収め (flex: 1)、ピルは並びきらなければ次の行へ (縮めない)', () => {
    // 見出しを含む縦並びのうち、いちばん内側 (外側のカード全体も縦並び)。
    const column = walk(root).filter((el) =>
      walk(el.props.children).some((child) => child.props.children === model.heading)
        && el.props.style?.flexDirection === 'column').at(-1);
    expect(column?.props.style).toMatchObject({ flex: 1, minWidth: 0 });

    const chip = walk(root).find((el) => el.props.children === model.chips[1]);
    expect(chip?.props.style).toMatchObject({ flexShrink: 0, maxWidth: '100%' });
    const row = walk(root).find((el) =>
      Array.isArray(el.props.children)
        && (el.props.children as ReactNode[]).some((child) => isValidElement(child) && (child as Styled).props.children === model.chips[0]));
    expect(row?.props.style).toMatchObject({ display: 'flex', flexWrap: 'wrap' });
  });
});
