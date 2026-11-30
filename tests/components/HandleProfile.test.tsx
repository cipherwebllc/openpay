import { describe, it, expect, vi } from 'vitest';
import { screen, fireEvent, within } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';
import { HandleProfileView } from '@/components/HandleProfile';
import {
  ReceiveMethodPicker,
  methodLabel,
  needsChainDisambiguation,
} from '@/components/ReceiveMethodPicker';
import type { HandleTipConfig } from '@/lib/handle';

// TipForm は wagmi/relay 依存で重いのでスタブ化 (選択された method の token:chain を出すだけ)。
vi.mock('@/components/TipForm', () => ({
  TipForm: ({
    params,
    avatarUrl,
  }: {
    params: { token: string; chain?: string };
    avatarUrl?: string;
  }) => (
    <div data-testid="tipform" data-avatar={avatarUrl}>
      {params.token}:{params.chain}
    </div>
  ),
}));

const ADDR = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const EXPECTED_CLEAN_LINK_CLASS =
  'flex w-full items-center justify-center rounded-2xl border border-slate-200/80 bg-white px-4 py-3.5 text-[0.95rem] font-semibold text-slate-800 shadow-[0_2px_8px_-2px_rgba(15,23,42,0.07)] transition-all duration-200 hover:-translate-y-0.5 hover:border-slate-300 hover:shadow-[0_10px_24px_-8px_rgba(15,23,42,0.2)] active:translate-y-0 active:shadow-sm';
const EXPECTED_EMBED_SANDBOX =
  'allow-scripts allow-same-origin allow-popups allow-presentation';

const multiConfig: HandleTipConfig = {
  to: ADDR,
  name: 'Alice',
  color: '#2563eb',
  methods: [
    { token: 'jpyc', chain: 'polygon' },
    { token: 'jpyc', chain: 'kaia' },
    { token: 'usdc', chain: 'base', crossChain: true },
  ],
  presets: { jpyc: ['300'], usdc: ['5'] },
};

describe('methodLabel', () => {
  it('formats token + chain, and cross-chain for USDC', () => {
    expect(methodLabel({ token: 'jpyc', chain: 'polygon' }, 'cross-chain')).toBe(
      'JPYC (Polygon)',
    );
    expect(methodLabel({ token: 'jpyc', chain: 'kaia' }, 'cross-chain')).toBe(
      'JPYC (Kaia)',
    );
    expect(
      methodLabel({ token: 'usdc', chain: 'base', crossChain: true }, 'cross-chain'),
    ).toBe('USDC (cross-chain)');
    // 送る側にはチェーン名を見せない (Arc 宛てでも同じ表記)
    expect(
      methodLabel({ token: 'usdc', chain: 'arc', crossChain: true }, 'cross-chain'),
    ).toBe('USDC (cross-chain)');
    expect(methodLabel({ token: 'usdc', chain: 'arc' }, 'cross-chain')).toBe('USDC (Arc)');
    // 同じトークンが複数並ぶときだけ withChain で併記して区別する
    expect(
      methodLabel({ token: 'usdc', chain: 'arc', crossChain: true }, 'cross-chain', { withChain: true }),
    ).toBe('USDC (Arc · cross-chain)');
    // JPYC の複数チェーンは元からチェーン名付きなので対象外・USDC cross-chain が 2 つのときだけ
    expect(needsChainDisambiguation([
      { token: 'jpyc', chain: 'polygon' }, { token: 'jpyc', chain: 'kaia' }, { token: 'usdc', chain: 'base', crossChain: true },
    ])).toBe(false);
    expect(needsChainDisambiguation([
      { token: 'usdc', chain: 'base', crossChain: true }, { token: 'usdc', chain: 'arc', crossChain: true },
    ])).toBe(true);
  });
});

describe('HandleProfileView', () => {
  it.each([undefined, 'list', 'grid'] as const)('renders layout %s with full-width headings and embeds only in grid', (linkLayout) => {
    renderWithIntl(<HandleProfileView config={multiConfig} profile={{ linkLayout, links: [
      { kind: 'heading', label: 'Projects' },
      { label: 'Site', url: 'https://example.com' },
      { label: 'Video', url: 'https://youtu.be/dQw4w9WgXcQ', embed: true },
    ] }} />);
    expect(screen.getByRole('list').className).toBe(linkLayout === 'grid' ? 'mt-7 grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2' : 'mt-7 flex w-full flex-col gap-2.5');
    for (const row of [screen.getByRole('heading', { name: 'Projects' }).closest('li')!, screen.getByTitle('Video').closest('li')!]) {
      if (linkLayout === 'grid') expect(row).toHaveClass('sm:col-span-2');
      else expect(row).not.toHaveAttribute('class');
    }
    expect(screen.getByRole('link', { name: 'Site' }).closest('li')).not.toHaveAttribute('class');
  });
  it.each([undefined, 'sans', 'serif', 'rounded'] as const)('applies only non-default root font %s', (font) => {
    const { container } = renderWithIntl(<HandleProfileView config={multiConfig} profile={{ font }} />);
    const root = container.firstElementChild as HTMLElement;
    expect(root).not.toHaveAttribute('style');
    if (font === 'serif' || font === 'rounded') expect(root).toHaveClass(`handle-font-${font}`);
    else {
      expect(root.className).toBe('flex flex-col items-center text-center');
      expect(root).not.toHaveAttribute('style');
    }
  });

  it.each([
    ['https://example.com/a.png', 'https://example.com/a.png'],
    ['HTTPS://example.com/a.png', 'https://example.com/a.png'],
    ['https:cdn.example/a.png', 'https://cdn.example/a.png'],
  ])('アバター %s は解いた形 %s で描く (// の無い https: をページからの相対にしない)', (avatar, expected) => {
    const { container } = renderWithIntl(<HandleProfileView config={multiConfig} profile={{ avatar }} />);
    expect(container.querySelector('img')).toHaveAttribute('src', expected);
  });

  it('keeps the original root and avatar DOM when cover is absent', () => {
    const { container } = renderWithIntl(<HandleProfileView config={multiConfig} profile={{}} />);
    const root = container.firstElementChild!;
    expect(root.className).toBe('flex flex-col items-center text-center');
    expect(root.children).toHaveLength(2);
    const avatar = root.firstElementChild!;
    expect(avatar.tagName).toBe('DIV');
    expect(avatar.className).toBe('flex h-28 w-28 items-center justify-center overflow-hidden rounded-full text-4xl font-bold text-white');
    expect(avatar.innerHTML).toBe('<span aria-hidden="true">A</span>');
    expect(root.lastElementChild?.tagName).toBe('H1');
    expect(container.querySelector('img')).toBeNull();
  });

  it.each(['clean', 'night'] as const)('renders a decorative cover in %s, hides on error and resets on URL change', (theme) => {
    const { container, rerender } = renderWithIntl(
      <HandleProfileView config={multiConfig} profile={{ theme, cover: 'https://example.com/c.jpg' }} />,
    );
    const cover = container.querySelector('img')!;
    expect(cover).toHaveAttribute('src', 'https://example.com/c.jpg');
    expect(cover).toHaveAttribute('alt', '');
    expect(cover).toHaveAttribute('aria-hidden', 'true');
    expect(cover).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(cover).toHaveClass('aspect-[3/1]', 'max-h-[160px]', 'w-full', 'rounded-2xl', 'object-cover');
    const avatar = cover.nextElementSibling!;
    expect(avatar).toHaveClass('relative', '-mt-14');
    if (theme === 'night') expect(avatar.getAttribute('style')).toContain('#0f172a');
    fireEvent.error(cover);
    expect(container.querySelector('img')).toBeNull();
    expect(avatar).not.toHaveClass('-mt-14');
    rerender(<HandleProfileView config={multiConfig} profile={{ theme, cover: 'https://example.com/new.jpg' }} />);
    expect(container.querySelector('img')).toHaveAttribute('src', 'https://example.com/new.jpg');
  });

  it('renders name + bio + initial fallback (no avatar)', () => {
    renderWithIntl(
      <HandleProfileView config={multiConfig} profile={{ bio: 'Web3 creator' }} />,
    );
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Web3 creator')).toBeInTheDocument();
    expect(screen.getByText('A')).toBeInTheDocument(); // initial of "Alice"
  });

  it('renders avatar img when provided', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{ avatar: 'https://cdn.example.com/a.png' }}
      />,
    );
    const img = screen.getByRole('img');
    expect(img).toHaveAttribute('src', 'https://cdn.example.com/a.png');
    expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
  });

  it('renders links with safe rel/target', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{ links: [{ label: 'My X', url: 'https://x.com/alice' }] }}
      />,
    );
    const link = screen.getByRole('link', { name: 'My X' });
    expect(link).toHaveAttribute('href', 'https://x.com/alice');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  });

  it('clean (default) renders links with the exact current className and no inline style (pixel parity)', () => {
    const links = [{ label: 'My X', url: 'https://x.com/alice' }];
    const { unmount } = renderWithIntl(
      <HandleProfileView config={multiConfig} profile={{ links }} />,
    );
    const noTheme = screen.getByRole('link', { name: 'My X' });
    // class を実装から自己参照せずハードコードし、旧レコードの DOM 階層・属性も固定する。
    expect(noTheme.getAttribute('class')).toBe(EXPECTED_CLEAN_LINK_CLASS);
    expect(noTheme.getAttribute('style')).toBeNull();
    expect(noTheme.closest('ul')?.className).toBe(
      'mt-7 flex w-full flex-col gap-2.5',
    );
    expect(noTheme.closest('ul')?.innerHTML).toBe(
      `<li><a href="https://x.com/alice" target="_blank" rel="noopener noreferrer nofollow" class="${EXPECTED_CLEAN_LINK_CLASS}">My X</a></li>`,
    );
    unmount();
    // 明示 theme:'clean' でも同一 className + inline style 無し。
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{ links, theme: 'clean' }}
      />,
    );
    const cleanExplicit = screen.getByRole('link', { name: 'My X' });
    expect(cleanExplicit.getAttribute('class')).toBe(EXPECTED_CLEAN_LINK_CLASS);
    expect(cleanExplicit.getAttribute('style')).toBeNull();
  });

  it('renders a link emoji as aria-hidden text (accessible name stays the label)', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{ links: [{ label: 'Site', url: 'https://x.com/a', emoji: '🌐' }] }}
      />,
    );
    // a11y 名は label のみ (絵文字は混ざらない)。
    const link = screen.getByRole('link', { name: 'Site' });
    expect(link).toHaveTextContent('🌐');
    expect(link.querySelector('[aria-hidden="true"]')?.textContent).toBe('🌐');
  });

  it('renders a decorative link image and falls back to emoji / nothing on error', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [
            {
              label: 'With emoji',
              url: 'https://example.com/with',
              emoji: '🌐',
              imageUrl: 'https://cdn.example.com/link.png',
            },
            {
              label: 'Without emoji',
              url: 'https://example.com/without',
              imageUrl: 'https://cdn.example.com/plain.png',
            },
          ],
        }}
      />,
    );

    const withEmoji = screen.getByRole('link', { name: 'With emoji' });
    const image = withEmoji.querySelector('img');
    expect(image).not.toBeNull();
    expect(image).toHaveAttribute('src', 'https://cdn.example.com/link.png');
    expect(image).toHaveAttribute('alt', '');
    expect(image).toHaveAttribute('aria-hidden', 'true');
    expect(image).toHaveAttribute('width', '20');
    expect(image).toHaveAttribute('height', '20');
    expect(image).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(image).toHaveAttribute('loading', 'lazy');
    expect(image).toHaveClass('h-5', 'w-5', 'rounded', 'object-cover');
    expect(withEmoji).not.toHaveTextContent('🌐');

    fireEvent.error(image!);
    expect(withEmoji.querySelector('img')).not.toBeInTheDocument();
    expect(withEmoji.querySelector('[aria-hidden="true"]')).toHaveTextContent(
      '🌐',
    );
    expect(screen.getByRole('link', { name: 'With emoji' })).toBe(withEmoji);

    const withoutEmoji = screen.getByRole('link', { name: 'Without emoji' });
    fireEvent.error(withoutEmoji.querySelector('img')!);
    expect(withoutEmoji.querySelector('img')).not.toBeInTheDocument();
    expect(
      withoutEmoji.querySelector('[aria-hidden="true"]'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Without emoji' })).toBe(
      withoutEmoji,
    );
  });

  it('retries a link image when the builder changes its URL after an error', () => {
    const { rerender } = renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [
            {
              label: 'Site',
              url: 'https://example.com',
              emoji: '🌐',
              imageUrl: 'https://cdn.example.com/broken.png',
            },
          ],
        }}
      />,
    );

    const link = screen.getByRole('link', { name: 'Site' });
    fireEvent.error(link.querySelector('img')!);
    expect(link.querySelector('img')).not.toBeInTheDocument();
    expect(link).toHaveTextContent('🌐');

    rerender(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [
            {
              label: 'Site',
              url: 'https://example.com',
              emoji: '🌐',
              imageUrl: 'https://cdn.example.com/fixed.png',
            },
          ],
        }}
      />,
    );
    expect(link.querySelector('img')).toHaveAttribute(
      'src',
      'https://cdn.example.com/fixed.png',
    );
    expect(link).not.toHaveTextContent('🌐');
  });

  it('renders a YouTube embed from the constructed nocookie URL with exact security attributes', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [
            {
              label: 'Video',
              url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
              embed: true,
            },
          ],
        }}
      />,
    );

    const labelLink = screen.getByRole('link', { name: 'Video' });
    expect(labelLink).toHaveAttribute(
      'href',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    );
    expect(labelLink).toHaveAttribute('target', '_blank');
    expect(labelLink).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    const iframe = screen.getByTitle('Video');
    expect(iframe).toHaveAttribute(
      'src',
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    );
    expect(iframe).toHaveAttribute('sandbox', EXPECTED_EMBED_SANDBOX);
    // 埋め込み (最大 3 件) は確定ロード方針のため lazy を付けない。
    expect(iframe).not.toHaveAttribute('loading');
    // YouTube は Referer (origin) 無しだと error 153 で再生拒否 (2026-08-01 実機確認)。
    expect(iframe).toHaveAttribute(
      'referrerpolicy',
      'strict-origin-when-cross-origin',
    );
    expect(iframe).toHaveAttribute('scrolling', 'no');
    expect(iframe).toHaveClass('aspect-video', 'w-full');
    expect(labelLink.parentElement).toContainElement(iframe);
  });

  it.each([
    [
      'Niconico video',
      'https://www.nicovideo.jp/watch/sm9?from=share',
      'https://embed.nicovideo.jp/watch/sm9',
    ],
    [
      'Vimeo video',
      'https://vimeo.com/123456789',
      'https://player.vimeo.com/video/123456789',
    ],
  ] as const)(
    'renders the %s aspect-video embed with a rebuilt URL and no referrer',
    (label, url, src) => {
      renderWithIntl(
        <HandleProfileView
          config={multiConfig}
          profile={{ links: [{ label, url, embed: true }] }}
        />,
      );

      const iframe = screen.getByTitle(label);
      expect(iframe).toHaveAttribute('src', src);
      expect(iframe).not.toHaveAttribute('height');
      expect(iframe).toHaveAttribute('sandbox', EXPECTED_EMBED_SANDBOX);
      // 埋め込み (最大 3 件) は確定ロード方針のため lazy を付けない。
    expect(iframe).not.toHaveAttribute('loading');
      expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(iframe).toHaveAttribute('scrolling', 'no');
      expect(iframe).toHaveClass('aspect-video', 'w-full');
    },
  );

  it.each([
    ['track', 152],
    ['album', 352],
  ] as const)(
    'renders a Spotify %s embed with its exact constructed URL and height',
    (type, height) => {
      const id = '4uLU6hMCjMI75M1A2tKUQC';
      renderWithIntl(
        <HandleProfileView
          config={multiConfig}
          profile={{
            links: [
              {
                label: `Spotify ${type}`,
                url: `https://open.spotify.com/${type}/${id}`,
                embed: true,
              },
            ],
          }}
        />,
      );

      const iframe = screen.getByTitle(`Spotify ${type}`);
      expect(iframe).toHaveAttribute(
        'src',
        `https://open.spotify.com/embed/${type}/${id}`,
      );
      expect(iframe).toHaveAttribute('height', String(height));
      expect(iframe).toHaveAttribute('sandbox', EXPECTED_EMBED_SANDBOX);
      // 埋め込み (最大 3 件) は確定ロード方針のため lazy を付けない。
    expect(iframe).not.toHaveAttribute('loading');
      expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(iframe).toHaveAttribute('scrolling', 'no');
      expect(iframe).toHaveClass('w-full');
    },
  );

  it('renders an Audius compact track from embedResolved with exact height and security attributes', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [
            {
              label: 'Audius track',
              url: 'https://audius.co/openpay/slug-without-id',
              embed: true,
              embedResolved: {
                provider: 'audius',
                kind: 'track',
                id: 'AbC123xYz',
              },
            },
          ],
        }}
      />,
    );

    const iframe = screen.getByTitle('Audius track');
    expect(iframe).toHaveAttribute(
      'src',
      'https://audius.co/embed/track/AbC123xYz?flavor=compact',
    );
    expect(iframe).toHaveAttribute('height', '152');
    expect(iframe).toHaveAttribute('sandbox', EXPECTED_EMBED_SANDBOX);
    // 埋め込み (最大 3 件) は確定ロード方針のため lazy を付けない。
    expect(iframe).not.toHaveAttribute('loading');
    expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(iframe).toHaveAttribute('scrolling', 'no');
    expect(iframe).toHaveClass('w-full');
  });

  it.each([
    [
      'Apple Music album',
      'https://music.apple.com/jp/album/%E6%9D%B1%E4%BA%AC%20hits/123456789',
      'https://embed.music.apple.com/jp/album/%E6%9D%B1%E4%BA%AC%20hits/123456789',
      450,
      false,
    ],
    [
      'Apple Music song',
      'https://music.apple.com/us/album/song-name/123456789?i=987654321',
      'https://embed.music.apple.com/us/album/song-name/123456789?i=987654321',
      175,
      false,
    ],
    [
      'TikTok video',
      'https://tiktok.com/@alice/video/1234567890',
      'https://www.tiktok.com/embed/v2/1234567890',
      580,
      true,
    ],
    [
      'Suno song',
      'https://suno.com/song/123e4567-e89b-42d3-a456-426614174000',
      'https://suno.com/embed/123e4567-e89b-42d3-a456-426614174000',
      152,
      false,
    ],
    [
      'SoundCloud track',
      'https://soundcloud.com/artist_name/track-slug?utm_source=share',
      'https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fartist_name%2Ftrack-slug',
      166,
      false,
    ],
  ] as const)(
    'renders the %s fixed-height embed with exact provider dimensions',
    (label, url, src, height, isTikTok) => {
      renderWithIntl(
        <HandleProfileView
          config={multiConfig}
          profile={{ links: [{ label, url, embed: true }] }}
        />,
      );

      const iframe = screen.getByTitle(label);
      expect(iframe).toHaveAttribute('src', src);
      expect(iframe).toHaveAttribute('height', String(height));
      expect(iframe).toHaveAttribute('sandbox', EXPECTED_EMBED_SANDBOX);
      // 埋め込み (最大 3 件) は確定ロード方針のため lazy を付けない。
    expect(iframe).not.toHaveAttribute('loading');
      expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(iframe).toHaveAttribute('scrolling', 'no');
      expect(iframe).toHaveClass('w-full');
      if (isTikTok) {
        expect(iframe).toHaveClass('mx-auto', 'max-w-[325px]');
      } else {
        expect(iframe).not.toHaveClass('mx-auto', 'max-w-[325px]');
      }
    },
  );

  it.each([
    ['clean', null],
    ['gradient', '0 3px 10px -3px'],
    ['bold', '0 4px 12px -4px'],
    ['outline', '1.5px'],
    ['night', 'rgba(255, 255, 255, 0.08)'],
    ['soft', 'border-radius: 22px'],
  ] as const)(
    'applies the normal %s linkStyle token to an embed card even when featured',
    (theme, styleMarker) => {
      renderWithIntl(
        <HandleProfileView
          config={multiConfig}
          profile={{
            theme,
            links: [
              {
                label: `Featured ${theme}`,
                url: 'https://youtu.be/dQw4w9WgXcQ',
                embed: true,
                featured: true,
              },
            ],
          }}
        />,
      );

      const cardStyle = screen
        .getByTitle(`Featured ${theme}`)
        .parentElement?.getAttribute('style');
      if (styleMarker === null) {
        expect(cardStyle).toBeNull();
      } else {
        expect(cardStyle).toContain(styleMarker);
      }
    },
  );

  it('falls back to the exact regular button path when embed extraction is unsupported', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [
            {
              label: 'Unsupported',
              url: 'https://example.com/video',
              embed: true,
            },
          ],
        }}
      />,
    );

    expect(screen.queryByTitle('Unsupported')).not.toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Unsupported' });
    expect(link.getAttribute('class')).toBe(EXPECTED_CLEAN_LINK_CLASS);
    expect(link.getAttribute('style')).toBeNull();
    expect(link).toHaveAttribute('href', 'https://example.com/video');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  });

  it('renders a heading as a semantic, non-interactive list row', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [
            { kind: 'heading', label: 'Highlights', emoji: '✨' },
            { label: 'Site', url: 'https://example.com' },
          ],
        }}
      />,
    );
    const heading = screen.getByRole('heading', {
      level: 2,
      name: 'Highlights',
    });
    const row = heading.closest('li');
    expect(row).not.toBeNull();
    expect(within(row!).queryByRole('link')).not.toBeInTheDocument();
    expect(heading.querySelector('[aria-hidden="true"]')?.textContent).toBe('✨');
    expect(heading.className).toBe(
      'w-full px-2 pb-1 pt-4 text-left text-xs font-semibold tracking-wide text-slate-500',
    );
    expect(heading.getAttribute('style')).toBeNull();
    expect(screen.getByRole('link', { name: 'Site' })).toBeInTheDocument();
  });

  it('renders a heading-only profile and keeps night headings readable', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [{ kind: 'heading', label: 'About' }],
          theme: 'night',
        }}
      />,
    );
    const heading = screen.getByRole('heading', { level: 2, name: 'About' });
    expect(heading.closest('ul')).toHaveClass(
      'mt-7',
      'flex',
      'w-full',
      'flex-col',
      'gap-2.5',
    );
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(heading.className).toBe(
      'w-full px-2 pb-1 pt-4 text-left text-xs font-semibold tracking-wide',
    );
    expect(heading.getAttribute('style')).toContain('rgb(203, 213, 225)');
  });

  it('featured link gets an inline style even under the clean theme (emphasis)', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          links: [
            { label: 'Plain', url: 'https://x.com/a' },
            { label: 'Star', url: 'https://x.com/b', featured: true },
          ],
        }}
      />,
    );
    const plain = screen.getByRole('link', { name: 'Plain' });
    const star = screen.getByRole('link', { name: 'Star' });
    // 通常リンクは clean の class-only、featured は inline style で強調。
    expect(plain.getAttribute('style')).toBeNull();
    expect(star.getAttribute('style')).toContain('outline');
  });

  it('night theme uses light ink for the name (readability on dark bg)', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{ bio: 'hi', theme: 'night' }}
        handle="alice"
      />,
    );
    const name = screen.getByText('Alice');
    // ダーク背景で可読な明色 (#f8fafc)。text-slate-900 は付かない。
    expect(name.getAttribute('style')).toContain('rgb(248, 250, 252)');
    expect(name.className).not.toContain('text-slate-900');
  });

  it('renders social icon links (brand label for known, hostname for unknown)', () => {
    renderWithIntl(
      <HandleProfileView
        config={multiConfig}
        profile={{
          socials: [
            'https://x.com/alice',
            'https://line.me/R/ti/p/@alice',
            'https://example.com/me',
          ],
        }}
      />,
    );
    const x = screen.getByRole('link', { name: 'X' });
    expect(x).toHaveAttribute('href', 'https://x.com/alice');
    expect(x).toHaveAttribute('target', '_blank');
    expect(x).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    expect(screen.getByRole('link', { name: 'LINE' })).toHaveAttribute(
      'href',
      'https://line.me/R/ti/p/@alice',
    );
    // 未知ドメインは hostname がラベルになり globe アイコンで描画される
    expect(screen.getByRole('link', { name: 'example.com' })).toBeInTheDocument();
  });
});

describe('ReceiveMethodPicker', () => {
  it('旧レコードで USDC を Base と Arc の両方公開 → ボタンにチェーン名を併記して区別する', () => {
    renderWithIntl(
      <ReceiveMethodPicker
        config={{
          ...multiConfig,
          methods: [
            { token: 'usdc', chain: 'base', crossChain: true },
            { token: 'usdc', chain: 'arc', crossChain: true },
          ],
        }}
      />,
    );
    expect(screen.getByRole('button', { name: 'USDC · Base · cross-chain' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'USDC · Arc · cross-chain' })).toBeInTheDocument();
  });

  // --- 初期状態: 全て折りたたみ ---

  it('renders all method buttons but no TipForm initially (multiple methods)', () => {
    renderWithIntl(<ReceiveMethodPicker config={multiConfig} />);
    // 3 つの方法ボタンが表示される
    expect(
      screen.getByRole('button', { name: 'JPYC · Polygon' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'JPYC · Kaia' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'USDC · cross-chain' }),
    ).toBeInTheDocument();
    expect(screen.getByText('通貨・チェーンを選ぶ')).toBeInTheDocument();
    // 初期状態では TipForm は描画しない
    expect(screen.queryByTestId('tipform')).not.toBeInTheDocument();
    // 全ボタンが aria-expanded=false
    const buttons = screen.getAllByRole('button');
    buttons.forEach((btn) => expect(btn).toHaveAttribute('aria-expanded', 'false'));
  });

  it('renders a button even for a single-method handle, with no TipForm initially', () => {
    // 旧実装: 単一方法は TipForm 直描画でボタン無し。
    // 新実装: 単一方法も初期スッキリ方針を統一 — ボタン 1 つ + クリックで展開。
    const single: HandleTipConfig = {
      to: ADDR,
      methods: [{ token: 'usdc', chain: 'base', crossChain: true }],
    };
    renderWithIntl(<ReceiveMethodPicker config={single} />);
    expect(
      screen.getByRole('button', { name: '♡ 応援する USDC · cross-chain' }),
    ).toBeInTheDocument();
    expect(screen.getByText('♡ 応援する')).toBeInTheDocument();
    expect(screen.getByText('USDC · cross-chain')).toBeInTheDocument();
    expect(screen.queryByText('通貨・チェーンを選ぶ')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tipform')).not.toBeInTheDocument();
  });

  // --- クリックで展開 ---

  it('expands TipForm below the clicked button (accordion open)', () => {
    renderWithIntl(<ReceiveMethodPicker config={multiConfig} />);
    const polyBtn = screen.getByRole('button', { name: 'JPYC · Polygon' });
    fireEvent.click(polyBtn);
    // TipForm が JPYC Polygon の params で mount される
    expect(screen.getByTestId('tipform')).toHaveTextContent('jpyc:polygon');
    // クリックしたボタンが aria-expanded=true
    expect(polyBtn).toHaveAttribute('aria-expanded', 'true');
    // 他のボタンは aria-expanded=false のまま
    expect(
      screen.getByRole('button', { name: 'JPYC · Kaia' }),
    ).toHaveAttribute('aria-expanded', 'false');
  });

  it('プロフのアバターを開いた TipForm に渡す・無ければ渡さない', () => {
    const avatar = 'https://example.com/a.png';
    const { unmount } = renderWithIntl(<ReceiveMethodPicker config={multiConfig} avatar={avatar} />);
    fireEvent.click(screen.getByRole('button', { name: 'JPYC · Kaia' }));
    expect(screen.getByTestId('tipform')).toHaveAttribute('data-avatar', avatar);
    unmount();

    renderWithIntl(<ReceiveMethodPicker config={multiConfig} />);
    fireEvent.click(screen.getByRole('button', { name: 'JPYC · Kaia' }));
    expect(screen.getByTestId('tipform')).not.toHaveAttribute('data-avatar');
  });

  it('expands TipForm for a single-method handle on button click', () => {
    const single: HandleTipConfig = {
      to: ADDR,
      methods: [{ token: 'usdc', chain: 'base', crossChain: true }],
    };
    renderWithIntl(<ReceiveMethodPicker config={single} />);
    fireEvent.click(screen.getByRole('button', { name: '♡ 応援する USDC · cross-chain' }));
    expect(screen.getByTestId('tipform')).toHaveTextContent('usdc:base');
  });

  // --- 同じボタン再クリックで折りたたみ ---

  it('collapses the TipForm when the same button is clicked again (toggle)', () => {
    renderWithIntl(<ReceiveMethodPicker config={multiConfig} />);
    const polyBtn = screen.getByRole('button', { name: 'JPYC · Polygon' });
    // 1 回目: 展開
    fireEvent.click(polyBtn);
    expect(screen.getByTestId('tipform')).toBeInTheDocument();
    expect(polyBtn).toHaveAttribute('aria-expanded', 'true');
    // 2 回目: 折りたたみ
    fireEvent.click(polyBtn);
    expect(screen.queryByTestId('tipform')).not.toBeInTheDocument();
    expect(polyBtn).toHaveAttribute('aria-expanded', 'false');
  });

  // --- 別ボタンで展開先が切り替わる ---

  it('switches the expanded TipForm when a different button is clicked', () => {
    renderWithIntl(<ReceiveMethodPicker config={multiConfig} />);
    // JPYC Polygon を展開
    fireEvent.click(screen.getByRole('button', { name: 'JPYC · Polygon' }));
    expect(screen.getByTestId('tipform')).toHaveTextContent('jpyc:polygon');
    // JPYC Kaia に切り替え
    fireEvent.click(screen.getByRole('button', { name: 'JPYC · Kaia' }));
    expect(screen.getByTestId('tipform')).toHaveTextContent('jpyc:kaia');
    // Polygon ボタンは折りたたまれる
    expect(
      screen.getByRole('button', { name: 'JPYC · Polygon' }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(
      screen.getByRole('button', { name: 'JPYC · Kaia' }),
    ).toHaveAttribute('aria-expanded', 'true');
    // TipForm は 1 つだけ mount (同時 mount なし)
    expect(screen.getAllByTestId('tipform')).toHaveLength(1);
  });
});
