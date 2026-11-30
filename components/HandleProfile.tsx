'use client';

// @handle 公開ページの link-in-bio ヘッダー。アバター(https URL・無ければ頭文字イニシャル)
// + 名前 + @handle + bio + SNS アイコン行 (Linktree 風・ドメイン自動判定) + 外部リンク。
// リンクは https のみ (保存時に検証済) + rel="noopener noreferrer nofollow" target="_blank"。
// テーマ色は config.color = アクセント。アバターのリング/グロー・@handle・リンクの hover に効かせ、
// 各クリエイターのページに固有の質感を与える (足し算)。決済本体には触れない純表示。
//
// 着せ替えテーマ (profile.theme): clean(既定)/gradient/bold/outline/night/soft。トークンは
// lib/handleTheme に集約 (server の page.tsx と共有)。**clean は現行の className を一切変えず
// (inline style を付けず) 描画する = 現行レコードのピクセル一致を担保**。他テーマだけ inline
// style で上書きする。リンクの絵文字 (先頭・aria-hidden) と「注目」(featured・最大 1 本・少し
// 大きく強調) も Phase 1 で追加。
//
// client component: avatar の読込失敗 (onError) でイニシャルに fallback するため。公開ページ
// (server) からもビルダー (client) のプレビューからも同一描画できる。

import { useEffect, useState } from 'react';
import { ExternalImage } from '@/components/ExternalImage';
import { isHttpsUrl } from '@/lib/typeGuards';
import { SocialIconLinks } from '@/components/SocialIconLinks';
import {
  extractHandleEmbed,
  type HandleProfile,
  type HandleTipConfig,
} from '@/lib/handle';
import { handleFontClass } from '@/components/handleFonts';
import { handleViewTheme, resolveHandleTheme } from '@/lib/handleTheme';

const DEFAULT_ACCENT = '#2563eb';

// clean (現行) の通常リンク className。**この文字列は現行レコードのピクセル一致の基準**
// なので変更しないこと (clean かつ非 featured のときだけ inline style 無しでこれを使う)。
const CLEAN_LINK_CLASS =
  'flex w-full items-center justify-center rounded-2xl border border-slate-200/80 bg-white px-4 py-3.5 text-[0.95rem] font-semibold text-slate-800 shadow-[0_2px_8px_-2px_rgba(15,23,42,0.07)] transition-all duration-200 hover:-translate-y-0.5 hover:border-slate-300 hover:shadow-[0_10px_24px_-8px_rgba(15,23,42,0.2)] active:translate-y-0 active:shadow-sm';

// 非 clean テーマ / featured リンクのレイアウト用 base (配色は inline style で上書き)。
const THEMED_LINK_BASE =
  'flex w-full items-center justify-center rounded-2xl px-4 py-3.5 text-[0.95rem] font-semibold transition-all duration-200 hover:-translate-y-0.5';
// featured は少し大きく (py 増し + text 大) して主役リンクを際立たせる。
const FEATURED_LINK_BASE =
  'flex w-full items-center justify-center rounded-2xl px-4 py-4 text-base font-bold transition-all duration-200 hover:-translate-y-1';
const HEADING_BASE =
  'w-full px-2 pb-1 pt-4 text-left text-xs font-semibold tracking-wide';
const CLEAN_HEADING_CLASS = `${HEADING_BASE} text-slate-500`;
const EMBED_CARD_BASE = 'w-full overflow-hidden rounded-2xl';
const CLEAN_EMBED_CARD_CLASS = `${EMBED_CARD_BASE} border border-slate-200/80 bg-white text-slate-800 shadow-[0_2px_8px_-2px_rgba(15,23,42,0.07)]`;
const EMBED_LABEL_CLASS =
  'flex w-full items-center justify-center px-4 py-3.5 text-[0.95rem] font-semibold transition-opacity hover:opacity-80';

// リンク画像は任意の第三者 https URL。失敗した URL だけを記録することで、ビルダーで URL を
// 修正したときは新しい画像を直ちに再試行する。画像障害がリンク本文へ波及しないよう、絵文字
// (無ければ何も無し) へ戻す。
function HandleLinkImage({
  imageUrl,
  emoji,
}: {
  imageUrl: string;
  emoji?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (failedUrl !== imageUrl) {
    return (
      <ExternalImage
        src={imageUrl}
        alt=""
        aria-hidden
        width={20}
        height={20}
        referrerPolicy="no-referrer"
        loading="lazy"
        decoding="async"
        className="mr-1.5 h-5 w-5 shrink-0 rounded object-cover"
        onError={() => setFailedUrl(imageUrl)}
      />
    );
  }

  return emoji ? (
    <span className="mr-1.5" aria-hidden>
      {emoji}
    </span>
  ) : null;
}

function initialOf(name?: string): string {
  const n = (name ?? '').trim();
  // コードポイント単位で先頭1文字 (絵文字/補助漢字 𠮷 を割って tofu にしない)。
  return n ? ([...n][0] ?? '').toUpperCase() : '@';
}

export function HandleProfileView({
  config,
  profile,
  handle,
  nameAs = 'h1',
}: {
  config: HandleTipConfig;
  profile: HandleProfile;
  handle?: string;
  /** 名前の見出しの階層。商品ページ (?product=) では商品名が h1 なので h2 にする。 */
  nameAs?: 'h1' | 'h2';
}) {
  const [coverFailed, setCoverFailed] = useState(false);
  // 画像の読込失敗をプロフィール全体へ波及させず、URL 修正時は再試行する。
  useEffect(() => {
    setCoverFailed(false);
  }, [profile.cover]);
  const showCover = !!profile.cover && !coverFailed;
  const [avatarFailed, setAvatarFailed] = useState(false);
  // avatar URL を変えたら失敗状態をリセット (ビルダーで誤 URL を直したのに fallback が残らない)。
  useEffect(() => {
    setAvatarFailed(false);
  }, [profile.avatar]);
  const accent =
    config.color && /^#[0-9a-fA-F]{6}$/.test(config.color)
      ? config.color
      : DEFAULT_ACCENT;
  const themeName = resolveHandleTheme(profile.theme);
  const tk = handleViewTheme(accent, themeName);
  const isClean = themeName === 'clean';
  const showAvatarImg = !!profile.avatar && !avatarFailed;
  // https の URL は解いた形 (URL.href) で渡す: `https:cdn.example/a.png` (// なし) も保存の検証 (isHttpsUrl) を通るが、
  // そのまま <img src> に渡すとページからの相対の path に解かれる (チップの欄の丸・構造化データと同じ規則)。
  // ビルダーの見本の打ちかけ (https でない値) はそのまま渡す (今と同じ)。
  const avatarSrc = profile.avatar && isHttpsUrl(profile.avatar) ? new URL(profile.avatar).href : profile.avatar;
  const socials = profile.socials ?? [];
  const links = profile.links ?? [];
  const NameHeading = nameAs;

  return (
    <div className={['flex flex-col items-center text-center', handleFontClass(profile.font)].filter(Boolean).join(' ')}>
      {showCover && (
        <ExternalImage
          src={profile.cover}
          alt=""
          aria-hidden
          referrerPolicy="no-referrer"
          loading={undefined}
          decoding="async"
          className="aspect-[3/1] max-h-[160px] w-full rounded-2xl object-cover"
          onError={() => setCoverFailed(true)}
        />
      )}
      {/* アバター: 白リング + アクセントの細リング + 柔らかいアクセントグロー (浮遊感)。
          リングはテーマごとに切替 (night は外リングを #0f172a 基調に)。 */}
      <div
        className={`flex h-28 w-28 items-center justify-center overflow-hidden rounded-full text-4xl font-bold text-white${showCover ? ' relative -mt-14' : ''}`}
        style={{
          backgroundColor: accent,
          boxShadow: tk.avatarRing,
        }}
      >
        {showAvatarImg ? (
          // 任意の第三者 https 画像。referrerPolicy で hotlink トラッキングを抑制。
          // ページ最上部 (初回表示の画面内) なので lazy にしない (カバーと同じく SSR で preload)。
          <ExternalImage
            src={avatarSrc}
            alt={config.name ? config.name : ''}
            referrerPolicy="no-referrer"
            loading={undefined}
            decoding="async"
            className="h-full w-full object-cover"
            onError={() => setAvatarFailed(true)}
          />
        ) : (
          <span aria-hidden>{initialOf(config.name)}</span>
        )}
      </div>

      {config.name && (
        <NameHeading
          className={`mt-5 text-[1.7rem] font-extrabold leading-tight tracking-tight${
            tk.inkColor ? '' : ' text-slate-900'
          }`}
          style={tk.inkColor ? { color: tk.inkColor } : undefined}
        >
          {config.name}
        </NameHeading>
      )}
      {handle && (
        <p
          className="mt-1 text-sm font-semibold"
          style={{ color: tk.handleColor }}
        >
          @{handle}
        </p>
      )}
      {profile.bio && (
        <p
          className={`mt-3 max-w-sm whitespace-pre-wrap text-[0.95rem] leading-relaxed${
            tk.bioColor ? '' : ' text-slate-600'
          }`}
          style={tk.bioColor ? { color: tk.bioColor } : undefined}
        >
          {profile.bio}
        </p>
      )}

      {socials.length > 0 && (
        <div className="mt-5">
          <SocialIconLinks urls={socials} variant={tk.socialVariant} />
        </div>
      )}

      {links.length > 0 && (
        <ul className={profile.linkLayout === 'grid' ? 'mt-7 grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2' : 'mt-7 flex w-full flex-col gap-2.5'}>
          {links.map((l, i) => {
            if (l.kind === 'heading') {
              return (
                <li key={`heading-${l.label}-${i}`} className={profile.linkLayout === 'grid' ? 'sm:col-span-2' : undefined}>
                  <h2
                    className={isClean ? CLEAN_HEADING_CLASS : HEADING_BASE}
                    style={
                      isClean
                        ? undefined
                        : { color: tk.dark ? '#cbd5e1' : '#64748b' }
                    }
                  >
                    {l.emoji && (
                      <span className="mr-1.5" aria-hidden>
                        {l.emoji}
                      </span>
                    )}
                    {l.label}
                  </h2>
                </li>
              );
            }
            const embed =
              l.embed === true
                ? extractHandleEmbed(l.url, l.embedResolved)
                : null;
            if (embed) {
              return (
                <li key={`${l.url}-${i}`} className={profile.linkLayout === 'grid' ? 'sm:col-span-2' : undefined}>
                  <div
                    className={
                      isClean ? CLEAN_EMBED_CARD_CLASS : EMBED_CARD_BASE
                    }
                    style={tk.linkStyle}
                  >
                    <a
                      href={l.url}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className={EMBED_LABEL_CLASS}
                    >
                      {l.imageUrl ? (
                        <HandleLinkImage
                          imageUrl={l.imageUrl}
                          emoji={l.emoji}
                        />
                      ) : (
                        l.emoji && (
                          <span className="mr-1.5" aria-hidden>
                            {l.emoji}
                          </span>
                        )
                      )}
                      {l.label}
                    </a>
                    {'height' in embed ? (
                      <iframe
                        src={embed.src}
                        height={embed.height}
                        sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"
                        // 埋め込みは opt-in 最大 3 件の主役コンテンツ。lazy はブラウザ閾値
                        // 依存で見え方が揺れる利益の薄い最適化のため、確定ロードにする。
                        referrerPolicy="no-referrer"
                        title={l.label}
                        // 固定高 player の数 px 誤差がクラシックスクロールバー環境で
                        // 縦横バーとして出る (2026-08-01 本番実害・Audius)。provider 公式の
                        // 埋め込みコードに合わせ scrolling を明示的に切る。
                        scrolling="no"
                        className={`block w-full border-0${
                          embed.provider === 'tiktok'
                            ? ' mx-auto max-w-[325px]'
                            : ''
                        }`}
                      />
                    ) : (
                      <iframe
                        src={embed.src}
                        sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"
                        // 埋め込みは opt-in 最大 3 件の主役コンテンツ。lazy はブラウザ閾値
                        // 依存で見え方が揺れる利益の薄い最適化のため、確定ロードにする。
                        // YouTube embed は Referer (origin) が無いと「エラー 153」で再生拒否する
                        // (2026-08-01 実機で確認)。origin のみ送る既定相当に留める。
                        referrerPolicy={
                          embed.provider === 'youtube'
                            ? 'strict-origin-when-cross-origin'
                            : 'no-referrer'
                        }
                        title={l.label}
                        scrolling="no"
                        className="block aspect-video w-full border-0"
                      />
                    )}
                  </div>
                </li>
              );
            }
            const featured = l.featured === true;
            // clean かつ非 featured のときだけ現行 className をそのまま使い inline style を付けない
            // (= 現行レコードのピクセル一致)。それ以外はテーマ/featured の inline style を適用。
            const useCleanClass = isClean && !featured;
            const className = useCleanClass
              ? CLEAN_LINK_CLASS
              : featured
                ? FEATURED_LINK_BASE
                : THEMED_LINK_BASE;
            const style = useCleanClass
              ? undefined
              : featured
                ? tk.featuredStyle
                : tk.linkStyle;
            return (
              <li key={`${l.url}-${i}`}>
                <a
                  href={l.url}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className={className}
                  style={style}
                >
                  {l.imageUrl ? (
                    <HandleLinkImage imageUrl={l.imageUrl} emoji={l.emoji} />
                  ) : (
                    l.emoji && (
                      // 絵文字はテキストノードとして描画 (HTML 解釈なし)。a11y 名は label から
                      // 導出させるため aria-hidden (絵文字がリンク名に混ざるのを防ぐ)。
                      <span className="mr-1.5" aria-hidden>
                        {l.emoji}
                      </span>
                    )
                  )}
                  {l.label}
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
