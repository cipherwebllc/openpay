import { withSentryConfig } from '@sentry/nextjs/config';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./i18n/request.ts');

// Browser transports in lib/chains.ts (including viem/chains defaults), plus
// lib/resolveAddress.ts. Keep mainnet + testnet for wallet/network switching.
const rpcOrigins = [
  'https://mainnet.base.org', 'https://sepolia.base.org',
  'https://arb1.arbitrum.io', 'https://sepolia-rollup.arbitrum.io',
  'https://mainnet.optimism.io', 'https://sepolia.optimism.io',
  'https://polygon.drpc.org', 'https://polygon-amoy.drpc.org',
  'https://public-en.node.kaia.io', 'https://public-en-kairos.node.kaia.io',
  'https://api.avax.network', 'https://api.avax-test.network',
  'https://rpc.mainnet.arc.io', 'https://rpc.testnet.arc.io',
  'https://mainnet.unichain.org', 'https://sepolia.unichain.org',
  'https://worldchain-mainnet.g.alchemy.com', 'https://worldchain-sepolia.g.alchemy.com',
  'https://rpc.soniclabs.com', 'https://rpc.blaze.soniclabs.com',
  'https://evm-rpc.sei-apis.com', 'https://evm-rpc-testnet.sei-apis.com',
  'https://rpc.hyperliquid.xyz', 'https://rpc.hyperliquid-testnet.xyz',
  'https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org',
  'https://ethereum-sepolia-rpc.publicnode.com',
];

const walletVerifyOrigins = [
  'https://verify.walletconnect.org', 'https://verify.walletconnect.com',
];
const connectOrigins = [
  ...rpcOrigins,
  // lib/wagmi.ts → @walletconnect/core + @reown/appkit-common ConstantsUtil.
  'wss://relay.walletconnect.org', 'https://rpc.walletconnect.org',
  'https://pulse.walletconnect.org', 'https://api.web3modal.org',
  'https://echo.walletconnect.com', ...walletVerifyOrigins,
  // lib/wagmi.ts → @coinbase/wallet-sdk core/constants, initCCA and WalletLinkWebSocket.
  'https://www.walletlink.org', 'wss://www.walletlink.org',
  'https://rpc.wallet.coinbase.com', 'https://cca-lite.coinbase.com',
  // lib/pimlico.ts, lib/crossChain/config.ts and lib/crossChain/cctp.ts.
  'https://api.pimlico.io',
  'https://gateway-api.circle.com', 'https://gateway-api-testnet.circle.com',
  'https://iris-api.circle.com', 'https://iris-api-sandbox.circle.com',
  // lib/resolveAddress.ts → ブラウザが ENS の CCIP-Read (ERC-3668) の外部サーバに問い合わせる名前:
  // Basenames (*.base.eth) と MynaWallet (*.myna.eth)。ほかのオフチェーン名は解決できない旨を画面に出す。
  'https://api.coinbase.com', 'https://prd-api.mynawallet.jp',
];

const frameOrigins = [
  // lib/handle.ts extractHandleEmbed rebuilds URLs for these nine providers.
  // youtube-nocookie is also the guide how-to video embed (lib/howtoVideos.ts).
  'https://www.youtube-nocookie.com', 'https://open.spotify.com',
  'https://embed.nicovideo.jp', 'https://player.vimeo.com',
  'https://embed.music.apple.com', 'https://www.tiktok.com',
  'https://suno.com', 'https://w.soundcloud.com', 'https://audius.co',
  // lib/wagmi.ts → WalletConnect Verify and Reown's auth iframe.
  ...walletVerifyOrigins, 'https://secure.walletconnect.org',
];

function configuredConnectOrigins() {
  // lib/env.ts public RPC overrides and instrumentation-client.ts's Sentry DSN.
  // Only the origin belongs in a public header, never DSN keys or RPC URL tokens.
  return Object.entries(process.env).flatMap(([key, value]) => {
    if (!(/^NEXT_PUBLIC_[A-Z_]+_RPC_URL$/.test(key) || key === 'NEXT_PUBLIC_SENTRY_DSN') || !value) return [];
    // Isolate malformed optional RPC/telemetry configuration from page delivery:
    // omit invalid sources from this observational policy, not from the app config.
    // The character check also keeps CSP separators out of the response header.
    try {
      const { origin } = new URL(value);
      return /^https?:\/\/[a-z0-9_.[\]:-]+$/i.test(origin) ? [origin] : [];
    } catch {
      return [];
    }
  });
}

// C17 / D6: Report-Only で 2026-09-24 に本番 37 ページ (desktop/mobile/webkit + WalletConnect/Coinbase modal) を
// 巡回し、違反は Cloudflare Web Analytics の beacon と WalletConnect modal の Google Fonts の 3 種だけだった
// → その 3 出所を許可して本適用 (user 裁定 A・2026-09-26)。frame-ancestors は route ごとに付ける。
function enforcedCsp(frameAncestors) {
  const isDev = process.env.NODE_ENV === 'development';
  // Next 15.5.25 nonces require dynamic rendering (including the static locale
  // layout): https://nextjs.org/docs/15/app/guides/content-security-policy
  // Use a host allowlist without changing rendering/caching. Inline scripts are
  // allowed below via 'unsafe-inline' (see script-src); a nonce/hash design would
  // replace it, never a fixed/reused nonce.
  // No collector/report-uri: violations are visible in browser DevTools only. A public
  // collector needs bounded ingestion/redaction/rate limiting. Do not send CSP reports
  // to Sentry/KV.
  // connect-src is a closed allowlist of explicit origins — never `https:` or `*`.
  // Browser-side POSTs to arbitrary third-party URLs (the former TipForm/CheckoutForm
  // "webhook on success") were retired (2026-10, user ruling R1) instead of being granted:
  // the order notification is the same-origin /api/order/notify. ENS CCIP-Read is limited
  // to the two gateways listed in connectOrigins (#729); other off-chain names are reported
  // as unresolvable in the UI.
  return [
    "default-src 'self'",
    // app/[locale]/layout.tsx: Vercel scripts are same-origin in production.
    // Next.js App Router inlines RSC payload scripts (self.__next_f.push) on every page.
    // Without a per-request nonce (which would force dynamic rendering of every page),
    // script-src must allow inline scripts or every page reports a violation (Lighthouse
    // inspector-issues failed on all 7 URLs, PR #577). External script hosts stay
    // disallowed. A nonce-based policy is evaluated in the enforcement PR.
    // Cloudflare Web Analytics は edge で beacon.min.js を自動挿入する (本番のみ・観測で確認)。
    `script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com${isDev ? " 'unsafe-eval' https://va.vercel-scripts.com" : ''}`,
    "script-src-attr 'none'",
    // React style props and the wallet modal inject inline CSS. WalletConnect (Reown) modal は
    // Google Fonts の stylesheet を読む (観測で確認)。
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    // HandleProfile, storefronts, MobileOrderView and AccountingAffiliates accept
    // third-party HTTPS images. Their explicit referrerPolicy=no-referrer stays.
    "img-src 'self' https: data: blob:",
    // @handle の字体は public/fonts/handle/ の self-host (components/handleFonts.css)。WalletConnect
    // modal の Google Fonts だけ外部 (観測で確認)。
    "font-src 'self' https://fonts.gstatic.com",
    // Cloudflare Web Analytics の beacon 送信先を含める。
    `connect-src 'self' https://cloudflareinsights.com ${[...new Set([...connectOrigins, ...configuredConnectOrigins()])].join(' ')}${isDev ? ' ws://localhost:* ws://127.0.0.1:*' : ''}`,
    `frame-src 'self' ${frameOrigins.join(' ')}`,
    // hooks/useQrScanner.ts → qr-scanner's blob worker; public/sw.js is self.
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Vercel の build では型の検査と ESLint を回さない。2026-11-03 #976 の Production デプロイで、compile の後の
  // 「Linting and checking validity of types」の途中に build コンテナのメモリを使い切って SIGKILL になった
  // (それまでは同じ構成で通っていた・手元の測定でこの段がいちばん重い)。型と lint は CI が merge 前に必ず通す:
  // npm run typecheck (tsconfig.json = 全ファイル)・npm run lint・CI の next build (VERCEL が無いので型の検査を含む)。
  // build の型の検査はアプリが読むコード (tsconfig.build.json) だけにし、tests・e2e・scripts を重ねない。
  typescript: { tsconfigPath: 'tsconfig.build.json', ignoreBuildErrors: process.env.VERCEL === '1' },
  eslint: { ignoreDuringBuilds: true },
  // Next は node_modules の構文を既定のターゲット (Safari 12 / Chrome 64 等) へ下げない。intl-messageformat
  // (next-intl → use-intl 経由) はクラスの static 初期化ブロック (ES2022) をそのまま出荷しており、[locale] の
  // layout が読む chunk に入るため、static ブロックを読めない Safari / iOS 16.4 未満・Chrome 94 未満・Firefox 93 未満
  // ではその chunk が SyntaxError で読めず、全ページの hydration が止まっていた (2026-10 本番 Sentry)。SWC に下げさせる。
  // intl-messageformat の下に入れ子で入る @formatjs/fast-memoize もパスの一致で一緒に下がる (ほかの @formatjs/* は
  // static ブロックを持たない)。build 後の client chunk に static ブロックが残っていないことは
  // scripts/check-client-syntax.mjs が CI の build step で検査する (依存の更新で再発したらそこで落ちる)。
  transpilePackages: ['intl-messageformat'],
  // OG 画像ルート (/api/og/tip, /api/og/handle) は実行時に fs で日本語フォントと
  // ブランドアイコンを読む。serverless 関数バンドルに確実に含めるため出力ファイル
  // トレースに明示追加する (動的 path の fs 読込は nft が自動検出できないため)。
  outputFileTracingIncludes: {
    '/api/og/tip': ['./app/api/og/fonts/**', './public/icon-512.png'],
    '/api/og/handle': ['./app/api/og/fonts/**', './public/icon-512.png'],
    // トップの Markdown 版は実行時に public/llms.txt を読む (app/api/agent/home-markdown/route.ts)。
    '/api/agent/home-markdown': ['./public/llms.txt'],
  },
  // ⚠️ rewrites() をここに定義しないこと: rewrites が 1 つでも存在すると client
  // router に rewrite 解決コードが入り、全ルートの First Load JS が +3kB 太って
  // bundle 予算を割る (2026-08-02 実測)。OG 画像の /og/* → /api/og/* 転送は
  // middleware.ts で server rewrite している (client 影響ゼロ)。
  // frame 方針は default-deny: /tip/[address] だけが iframe 埋め込みを想定するため
  // frame-ancestors * を許可し (アクションは MetaMask 等のウォレットポップアップ内で
  // 行われるため、iframe 内でのクリックジャッキングは成立しない)、それ以外の全ページ
  // (/pay /checkout /create /history /scan 等) は同一 origin に限定する。Next.js は
  // 既定で X-Frame-Options を出さないため、明示しない限り任意 origin から iframe 化
  // できてしまう。default-deny 側の source は negative lookahead で /ja/tip・/en/tip 配下を
  // 除外 (重複 match させると tip 側にも X-Frame-Options が付き、CSP を見ない古い
  // 実装で埋め込みが壊れるため、排他に分ける)。
  async headers() {
    return [
      {
        source: '/:path*',
        // Next 15's Node runtime preserves config headers over same-named route
        // response headers. Route-specific exceptions need a later config rule
        // too (see delivery below); setting a header in the route alone won't win.
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // Element-level no-referrer overrides this default; no attributes change.
          // strict-origin (2026-12-02): same-origin requests also carry only the origin. /pay and /checkout put the
          // recipient, amount, memo and item name in the query, and the default (strict-origin-when-cross-origin) sent
          // that full URL as the Referer of same-origin requests (e.g. Vercel Analytics /_vercel/insights). Cross-origin
          // requests are unchanged (origin only). Set per site, not per page: a client-side navigation keeps the policy
          // of the first document. No server code reads Referer (lib/telemetryRedaction.ts only scrubs it).
          { key: 'Referrer-Policy', value: 'strict-origin' },
          // /scan → hooks/useQrScanner.ts needs camera access from our own origin.
          { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(), display-capture=()' },
          // HSTS is owned by Vercel (default max-age=63072000), possibly overridden
          // by Cloudflare. Avoid a competing value/includeSubDomains/preload here:
          // https://vercel.com/docs/headers/response-headers#strict-transport-security
        ],
      },
      {
        source: '/api/store/delivery/:path*',
        // Next 15 sendResponse preserves an already-set config header. Keep the
        // route's stricter policy here too so the global default cannot leak a
        // sensitive delivery URL via a redirect's Referer (app/api/store/delivery).
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
      {
        source: '/fonts/:path*',
        // public/fonts/handle/ の self-host フォント。版をディレクトリ名に持ち、中身を変えるときは
        // 新しいディレクトリに作り直す (scripts/gen-handle-fonts.mjs) ので 1 年 immutable で配る
        // (public/ の既定は max-age=0 で、プロフィールを開くたびに数十本の再検証が走る)。
        headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
      },
      {
        source: '/:locale(ja|en)/tip/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: enforcedCsp('*') },
        ],
      },
      {
        // テストネットのステージング (testnet.open-pay.jp・別の Vercel project・2026-12-11) を検索に載せない。host で絞るので
        // 本番 (open-pay.jp) の応答は変わらない (Next の has の value は ^…$ の全体一致の正規表現)。NEXT_PUBLIC_NETWORK_ENV で
        // 切らないのは、CI の e2e と Lighthouse も testnet でビルドするため (Lighthouse の SEO の計測が意味を失う)。
        // robots.txt は変えない (クロールを止めると noindex が読まれない)。
        source: '/:path*',
        has: [{ type: 'host', value: 'testnet\\.open-pay\\.jp' }],
        headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }],
      },
      {
        source: '/((?!(?:ja|en)/tip(?:/|$)).*)',
        headers: [
          { key: 'Content-Security-Policy', value: enforcedCsp("'self'") },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        ],
      },
    ];
  },
  webpack: (config) => {
    // wagmi / viem / walletconnect の依存が一部 Node-only モジュールを参照するため、
    // クライアントバンドルでは無効化する
    config.resolve.fallback = {
      ...config.resolve.fallback,
      fs: false,
      net: false,
      tls: false,
    };
    // MetaMask SDK は React Native 用に @react-native-async-storage を optional 参照する。
    // Web ビルドでは存在しないので空モジュールへエイリアスする。
    config.resolve.alias = {
      ...config.resolve.alias,
      '@react-native-async-storage/async-storage': false,
    };
    config.externals.push('pino-pretty', 'lokijs', 'encoding');
    return config;
  },
};

// Sentry: source map upload は SENTRY_AUTH_TOKEN がある時のみ有効。
// 未設定でも他の機能 (instrumentation の自動取込み等) は動作する。
// SENTRY_AUTH_TOKEN は build-time 専用 secret。Vercel Dashboard では必ず
// "Sensitive Environment Variables" として登録すること (NEXT_PUBLIC_* 系
// と異なり client bundle には含まれない / 漏洩すると source map upload
// 権限を取られる)。詳細は README "Vercel デプロイ" セクション参照。
export default withSentryConfig(withNextIntl(nextConfig), {
  silent: !process.env.CI,
  // Sentry SDK の debug logger 文をバンドルから tree shake で除去。
  // 旧 `disableLogger` は v10 で deprecated、v11 で削除予定。
  webpack: {
    treeshake: {
      removeDebugLogging: true,
    },
  },
  // tunneling は本番で広告ブロック回避用に有効化推奨だが、MVP では無効
  tunnelRoute: undefined,
});
