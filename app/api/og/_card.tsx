// OG カード (1200x630) の共有描画層。/api/og/tip と /api/og/handle が同じ見た目を使う。
//
// デザイン: ダーク背景にアクセント色の発光 (radial-gradient) + 白パネル。パネル左に
// アバター (プロフ) かイニシャル円、右に見出し・@handle・bio・ピル (トークン/ガス不要)。
// 下段に実ブランドアイコン (public/icon-512.png を data URL 同梱) + OpenPay + URL。
// モデルは lib/ogTipCard の OgCardModel (純関数・単体テスト済) に正規化してから渡す。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cloneElement, type CSSProperties, type ReactElement } from 'react';
import { hexToRgba, type OgCardModel } from '@/lib/ogTipCard';

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

// 日本語フォント (Noto Sans JP Bold・OFL-1.1)。任意の名前/bio を描くため同梱。
// 出力ファイルトレースは next.config.mjs の outputFileTracingIncludes で保証する。
const fontBuf = readFileSync(
  join(process.cwd(), 'app/api/og/fonts/NotoSansJP-Bold.ttf'),
);
export const OG_FONTS = [
  {
    name: 'NotoSansJP',
    data: fontBuf.buffer.slice(
      fontBuf.byteOffset,
      fontBuf.byteOffset + fontBuf.byteLength,
    ),
    weight: 700 as const,
    style: 'normal' as const,
  },
];

// ブランドアイコン (青の円環)。外部 fetch せず data URL で同梱する。
const iconBuf = readFileSync(join(process.cwd(), 'public/icon-512.png'));
const ICON_DATA_URL = `data:image/png;base64,${iconBuf.toString('base64')}`;

// 見出し列の幅 = 1200 - 外側の余白 52×2 - 白パネルの余白 64×2 - アバター 220 - 間 56。
export const OG_TEXT_COLUMN_WIDTH = 692;

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * 1 字 (書記素) の幅の目安 (em)。全角 (かな・漢字・全角記号) と絵文字 (サロゲートや結合した絵文字は 1 字で
 * 2 code unit 以上) はちょうど 1em。Noto Sans JP Bold の欧文は字ごとの幅が大きく違うので種類で分け、
 * 少なめに見積もらないよう 1.15 倍の余裕を見る (「Handmade Goods Co」は 68px で 1 行に収まらない)。
 */
function graphemeEm(g: string): number {
  if (g.length > 1 || (g.codePointAt(0) ?? 0) >= 0x2e80) return 1;
  return latinEm(g) * 1.15;
}

function latinEm(g: string): number {
  if (g === 'M' || g === 'W' || '@&%#'.includes(g)) return 0.95;
  if (g === 'm' || g === 'w') return 0.85;
  if ('Iijl|.,:;!\''.includes(g)) return 0.3;
  if (g >= 'A' && g <= 'Z') return 0.68;
  if ((g >= 'a' && g <= 'z') || (g >= '0' && g <= '9')) return 0.57;
  if (g === ' ') return 0.25;
  return 0.5;
}

/**
 * 見出しの字の大きさ。68px で 1 行に収まりそうなら 68 (1 行まで)、収まらなければ 56 (2 行まで・全角 約 24 字)。
 * 長い名前・商品名を 68px のまま 2 行に折り返すと、cover 付きのプロフ (白パネルが低い) で bio・ピルと重なったときに
 * パネルの下へはみ出すため。幅は目安で、外れたとき (68 と見たのに 1 行に収まらない) は 68px の 1 行で … になる
 * (高さは目安に頼らない・白パネルに収まることは og-card-render のテストで確かめる)。
 */
export function ogHeadingFontSize(heading: string): number {
  let em = 0;
  for (const { segment } of graphemes.segment(heading)) em += graphemeEm(segment);
  return em * 68 <= OG_TEXT_COLUMN_WIDTH ? 68 : 56;
}

/**
 * 共有カードの JSX。avatarDataUrl があればアバター円、無ければアクセント円 + initial。
 * route 側は new ImageResponse(ogCardElement(model, avatar), { width: OG_WIDTH, ... }) する。
 */
export function ogCardElement(
  m: OgCardModel,
  avatarDataUrl?: string | null,
  coverDataUrl?: string | null,
): React.ReactElement {
  const glowTop = hexToRgba(m.accent, 0.45);
  const glowBottom = hexToRgba(m.accent, 0.25);
  const chipBg = hexToRgba(m.accent, 0.14);
  const headingSize = ogHeadingFontSize(m.heading);
  const theme = m.themeStyle;
  const element = (
    <div
      style={{
        height: '100%',
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        padding: 52,
        gap: 28,
        fontFamily: 'NotoSansJP',
        backgroundColor: theme?.backgroundColor ?? '#0b1220',
        backgroundImage:
          theme?.backgroundImage ??
          `radial-gradient(circle at 88% -12%, ${glowTop} 0%, rgba(0,0,0,0) 52%), radial-gradient(circle at -8% 112%, ${glowBottom} 0%, rgba(0,0,0,0) 46%)`,
      }}
    >
      {/* 白パネル (主役) */}
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          gap: 56,
          backgroundColor:
            theme?.panelBackgroundColor ?? 'rgba(255,255,255,0.97)',
          borderRadius: 40,
          padding: '48px 64px',
          boxShadow: '0 24px 60px rgba(0,0,0,0.45)',
        }}
      >
        {/* アバター / イニシャル円 */}
        {avatarDataUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={avatarDataUrl}
            alt=""
            width={220}
            height={220}
            style={{
              width: 220,
              height: 220,
              borderRadius: 9999,
              objectFit: 'cover',
              border: `10px solid ${chipBg}`,
              flexShrink: 0,
            }}
          />
        ) : (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 220,
              height: 220,
              borderRadius: 9999,
              backgroundColor: m.accent,
              color: '#ffffff',
              fontSize: m.initial.length > 1 ? 64 : 104,
              fontWeight: 700,
              flexShrink: 0,
            }}
          >
            {m.initial}
          </div>
        )}

        {/* 見出し列。flex: 1 で白パネルの残りの幅に収める (無いと列が文字の幅まで広がり、長い名前・商品名・bio が
            パネルの右端で切れる = 折り返しはパネルより広い幅で起きていた)。 */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            flex: 1,
            minWidth: 0,
          }}
        >
          {/* 行数の上限 (lineClamp・超えた分は …)。幅に収めると長い文字列は縦に伸びるので、
              見出し 68px は 1 行・56px は 2 行、名前と @ の行 2 行 (bio があるカードは 1 行)、bio 1 行で白パネルの高さに収める。Satori の lineClamp は display: block のときだけ効く。
              既知の限界: 打ち切る位置が絵文字の直後だと Satori は … を描かない (白パネルには収まる)。
              wordBreak: 空白の無い長い英数字 (商品名・handle) も列の幅で折る (無いと 1 語が右へはみ出す)。 */}
          <div
            style={{
              display: 'block',
              lineClamp: headingSize === 68 ? 1 : 2,
              wordBreak: 'break-word',
              fontSize: headingSize,
              fontWeight: 700,
              color: theme?.headingColor ?? '#0f172a',
              lineHeight: 1.1,
            }}
          >
            {m.heading}
          </div>
          {m.handleLine && (
            <div
              style={{
                display: 'block',
                // bio のあるカード (bio を書いたプロフ・ひとことを書いた店舗) は「@handle」だけの行なので 1 行で足りる。
                // bio の無いカード (商品の「出品者名 · @handle」など) は 2 行まで。両方 2 行だと cover 付きで高さが足りない。
                lineClamp: m.bio ? 1 : 2,
                wordBreak: 'break-word',
                fontSize: 34,
                fontWeight: 700,
                color: m.accent,
              }}
            >
              {m.handleLine}
            </div>
          )}
          {m.bio && (
            <div
              style={{
                display: 'block',
                lineClamp: 1,
                wordBreak: 'break-word',
                fontSize: 28,
                fontWeight: 700,
                color: theme?.secondaryTextColor ?? '#475569',
              }}
            >
              {m.bio}
            </div>
          )}
          {/* ピルが列の幅に並びきらないときは次の行へ (縮めると文字がピルの外に出る)。 */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 10 }}>
            {m.chips.map((chip) => (
              <div
                key={chip}
                style={{
                  display: 'flex',
                  flexShrink: 0,
                  // 1 つで列の幅を超えるピル (英語のガスの文言など) は、ピルの中で折り返す。
                  maxWidth: '100%',
                  fontSize: 26,
                  fontWeight: 700,
                  color: theme?.chipTextColor ?? m.accent,
                  backgroundColor: theme?.chipBackgroundColor ?? chipBg,
                  borderRadius: 9999,
                  padding: '10px 26px',
                }}
              >
                {chip}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* 下段: ブランド + フッター/URL */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={ICON_DATA_URL}
            alt=""
            width={52}
            height={52}
            style={{ width: 52, height: 52, borderRadius: 14 }}
          />
          <div
            style={{
              display: 'flex',
              fontSize: 34,
              fontWeight: 700,
              color: theme?.brandTextColor ?? '#ffffff',
              letterSpacing: -1,
            }}
          >
            {m.brand}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <div
            style={{
              display: 'flex',
              fontSize: 26,
              fontWeight: 700,
              color: theme?.footerTextColor ?? '#94a3b8',
            }}
          >
            {m.footer}
          </div>
          <div
            style={{
              display: 'flex',
              fontSize: 28,
              fontWeight: 700,
              color: theme?.urlTextColor ?? '#ffffff',
            }}
          >
            {m.url}
          </div>
        </div>
      </div>
    </div>
  );
  // cover 無しは従来の JSX をそのまま返し、店舗/商品/汎用カードにも変更を波及させない。
  if (!coverDataUrl) return element;

  const foreground = element.props.children as ReactElement<{ style: CSSProperties }>[];
  // satori は style の値に undefined があると CSS 変換で throw する (`.trim()`) ため、
  // グロー (backgroundImage) はキーごと外す (undefined を代入しない)。
  const { backgroundImage: _glow, ...baseStyle } = element.props.style as CSSProperties;
  void _glow;
  return cloneElement(
    element,
    {
      style: {
        ...baseStyle,
        position: 'relative',
      },
    },
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={coverDataUrl}
      alt=""
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', objectFit: 'cover' }}
    />,
    <div
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        height: '100%',
        backgroundImage: 'linear-gradient(180deg, rgba(11,18,32,0.55), rgba(11,18,32,0.75))',
      }}
    />,
    // 白パネルとブランド行を背景レイヤより前面に置く。
    ...foreground.map((child) => cloneElement(child, {
      style: { ...child.props.style, position: 'relative' },
    })),
  );
}
