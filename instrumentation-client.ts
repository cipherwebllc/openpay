// Sentry クライアント側初期化。Next.js 15.3+ の instrumentation-client.ts として
// ブラウザバンドルの最初に実行される。DSN が未設定なら何もしない (no-op)。
import * as Sentry from '@sentry/nextjs';
import {
  scrubSentryBreadcrumb,
  scrubSentryServerEvent,
  scrubSentryTransaction,
} from '@/lib/telemetryRedaction';
import { isLocalHostname, sentryEnvironment } from '@/lib/sentryEnvironment';

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

if (!dsn && process.env.NODE_ENV === 'production') {
  // production で DSN 未設定 = browser 側 Sentry が無効 (alert rule 不発火)。
  // 設定漏れを開発者が devtools で気付けるよう production 限定で warn。
  console.warn(
    '[sentry] NEXT_PUBLIC_SENTRY_DSN not set in production — browser events will NOT be sent. Configure in Vercel project env vars (see docs/DEPLOY_CHECKLIST.md §8).',
  );
}

// 0.0〜1.0 の浮動小数。範囲外/不正値はフォールバックを使う。
function parseSampleRate(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) return fallback;
  return n;
}

if (dsn) {
  const replaySessionRate = parseSampleRate(
    process.env.NEXT_PUBLIC_SENTRY_REPLAY_SESSION_SAMPLE_RATE,
    0,
  );
  const replayErrorRate = parseSampleRate(
    process.env.NEXT_PUBLIC_SENTRY_REPLAY_ERROR_SAMPLE_RATE,
    0.2,
  );
  Sentry.init({
    dsn,
    // 手元 (localhost・社内ネットワーク) からの event は local-<network> にして本番の通知に混ぜない。
    environment: sentryEnvironment(
      process.env.NEXT_PUBLIC_NETWORK_ENV,
      isLocalHostname(window.location.hostname),
    ),
    // 注入ウォレット拡張 (MetaMask/Rabby/Coinbase) や WalletConnect/Coinbase SDK は
    // 内部 promise を Error でない値 (undefined / [object Object] 等) で reject することがあり、
    // それが onunhandledrejection でグローバルに漏れて "Non-Error promise rejection captured
    // with value: ..." として上がる。スタックがアプリ内を指さず .catch でも塞げない非アクショ
    // ナブルなノイズ (同族に Outlook SafeLink の "Object Not Found Matching Id" 等) なので、
    // この family をまとめて drop してアラートを汚さない。自前コードは例外を必ず Error で
    // 投げる (throw new Error(...)) ため、実シグナルの取りこぼしリスクは実質ゼロ。
    ignoreErrors: [
      /Non-Error promise rejection captured/,
      // 同族の兄弟パターン: 拒否理由が DOM Event のとき Sentry は上とは別の文言
      // 「Event `Event` (type=error) captured as promise rejection」を生成し、上の
      // フィルタをすり抜ける (2026-08-18 mainnet 実観測: 存在しない /en/faq への
      // 旧 UA Chrome 123 アクセスの 404 上・スタックなし・非アクショナブル)。
      // script/リソース読込失敗の promise 化やウォレット拡張が典型で、自前コードは
      // Error 以外で reject しないため実シグナルは落ちない。
      /captured as promise rejection/,
      // ウォレット拡張/SDK の接続・再接続失敗 (MetaMask 等)。ページ読込時の自動再接続
      // (wagmi reconnectOnMount=true) や、ロック中/権限未付与/接続キャンセルのウォレットで
      // 日常的に発生する。スタックはウォレット拡張内 (chrome-extension://…/inpage.js) を指し
      // 自前コードのバグではない。接続エラーは UI (ConnectButton) が表示・回復させるため、
      // Sentry のアラートとしては非アクショナブルなノイズ。実ユーザ報告 (2026-06-17 mainnet・
      // 東京 Win/Chrome) で "Error restoring session: Failed to connect to MetaMask" が上がるため drop。
      /MetaMask extension not found/i,
      /Failed to connect to MetaMask/i,
      /Error restoring session/i,
      // ブラウザ内蔵のページ翻訳 (Whale / Chrome / Safari) が React 管理下のテキストノードを
      // <font> 等で包み替えた後、React のアンマウントが removeChild で「もう子でないノード」を
      // 触って落ちる既知症状 (React #11538 系)。WebKit の文言が "The object can not be found here"
      // (NotFoundError・code 8)。2026-08-23 mainnet 実観測: iPhone/Whale 3.9.17・ChatGPT 流入・
      // /ja — 同一セッションで翻訳機能が文書に注入したスクリプトの "null is not an object
      // (evaluating 'e.contentDocument.body')" も同時発生 (我々のコードに contentDocument 参照は無い)。
      // 自前コードは removeChild / contentDocument を直接呼ばないので実シグナルは落ちない。
      // 翻訳を禁止する (translate="no") 案は訪日客の利用を損なうため不採用。
      /The object can not be found here/,
      /evaluating 'e\.contentDocument\.body'/,
      // 端末の空き容量不足で IndexedDB を作れない (WebKit の SQLite エラー 13 = SQLITE_FULL)。
      // トップ等で wagmi の自動再接続がウォレット SDK を読み込み、開いただけで WalletConnect
      // (WALLET_CONNECT_V2_INDEXED_DB) と Coinbase Wallet SDK (cbwsdk・keyval-store) が
      // IndexedDB を作る (2026-10-04 本番を WebKit/Chromium で実測)。SDK 内部の promise が
      // 受け止められずに onunhandledrejection へ漏れる。2026-10-04 mainnet 実観測: iPhone /
      // Mobile Safari・トップ・"UnknownError: Error creating Records table (13) - database or disk
      // is full" (OPENPAY-3C)。端末側の状態で自前のバグではなく、自前コードは IndexedDB を使わない
      // (tests/instrumentation-client.test.ts が検査) ので実シグナルは落ちない。文全体 (1 行) に固定するのは、
      // 同じ文を Details: に含む viem の TransactionExecutionError (自前の決済失敗の報告) を落とさないため。
      // WebKit の文言は「UnknownError: <何をしていたか> (<SQLite の番号>) - database or disk is full」の形で、
      // 何をしていたか (Records table の作成など) は場面で変わるので、そこだけ任意にしている。ただしコロンと
      // 行の区切り (\n・\r・U+2028・U+2029) は許さない: 別の文を前に付けて包み直した形や、行をまたぐ形を残すため。
      /^(?:Error: )?UnknownError: [^:\r\n\u2028\u2029]+ \(\d+\) - database or disk is full$/,
      // サイトのデータへのアクセスが拒否された訪問で、IndexedDB を開けない (Chrome の文言)。
      // 上の容量不足と同じく、開いただけでウォレット SDK が IndexedDB を開き、拒否が受け止められずに
      // onunhandledrejection へ漏れる。2026-11-28 mainnet 実観測: /:locale/tip/:address・1 件・
      // "UnknownError: The user denied permission to access the database."。同じ訪問の 0.25 秒前に
      // 自前の localStorage の読み込みも SecurityError (Access is denied for this document) で失敗
      // しており (pimlico.pending.load-failed・自前で受け止めて warn 済み)、この訪問ではサイトのデータへの
      // アクセスが拒否されていた。端末側の状態で自前のバグではなく、自前コードは IndexedDB を使わない
      // (tests/instrumentation-client.test.ts が検査) ので実シグナルは落ちない。文全体に固定するのは、
      // 同じ文を Details: に含む viem の TransactionExecutionError (自前の決済失敗の報告) を落とさないため。
      /^(?:Error: )?UnknownError: The user denied permission to access the database\.$/,
      // IndexedDB の保存先 (backing store) を開けない訪問 (Chrome の文言)。上の 2 つと同じく、開いただけで
      // ウォレット SDK が IndexedDB を開き、失敗が受け止められずに onunhandledrejection へ漏れる。Chrome は
      // プロファイルの保存先が壊れている・書けない・容量が無いときにこの文言を返す。2026-12-14 mainnet 実観測:
      // トップ (/:locale)・1 件・HeadlessChrome 93 / Linux (2021 年の版の自動巡回)・
      // "UnknownError: Internal error opening backing store for indexedDB.open."。端末側の状態で自前のバグ
      // ではなく、自前コードは IndexedDB を使わない (tests/instrumentation-client.test.ts が検査) ので実シグナルは
      // 落ちない。UA (Headless) では落とさない: AI エージェントのヘッドレスブラウザで起きる自前の失敗は残したい。
      // 文全体に固定するのは、同じ文を Details: に含む viem の TransactionExecutionError を落とさないため。
      /^(?:Error: )?UnknownError: Internal error opening backing store for indexedDB\.open\.$/,
      // iPhone のアプリ内ブラウザ (WKWebView) で、アプリ側が差し込んだスクリプトがネイティブへ
      // WebKit の message handler で送ったメッセージの返事を待つ間に、利用者がアプリ内ブラウザを
      // 閉じた (WKWebView が破棄された) ときの拒否。2026-09-23 mainnet 実観測: /:locale/create・
      // 最後の操作から 7 秒後・1 件。自前コードと自前バンドル (ウォレット SDK を含む) は
      // ネイティブへのメッセージ送信を使わない (自前コードは tests/instrumentation-client.test.ts が検査・バンドルは
      // 2026-10-05 に本番 /ja/create の初期 chunk と手元 build の全 chunk で確認) ので実シグナルは落ちない。
      /The WKWebView was deallocated before the message was delivered/,
      // WalletConnect の接続のお願い (proposal) は 5 分で期限切れになる。接続画面を閉じても SDK 内部の待ちが
      // 残り、5 分後に期限切れで拒否されて onunhandledrejection へ漏れる。2026-09-23 mainnet 実観測: トップ・
      // 接続画面を閉じた (Connection request reset) ちょうど 5 分後・計 11 件。文言は WalletConnect の
      // sign-client 内部の定数で、自前コードはこの文言を使わない (tests/instrumentation-client.test.ts が検査)。
      // 接続の失敗そのものは接続画面と ConnectButton が表示するので、Sentry では非アクショナブル。
      /^(?:Error: )?Proposal expired$/,
      // WalletConnect の中継 (relay) へのつなぎ直しの途中で接続が切れたときの拒否。@walletconnect/core
      // (2.21.1) の relayer が、つなぎ直しの待ちの間に切断を受けると
      // new Error("Connection interrupted while trying to subscribe") で拒否し、SDK 内部の promise が
      // 受け止められずに onunhandledrejection へ漏れる。2026-11-26 mainnet 実観測: /:locale/scan・1 件・
      // breadcrumb では 11-23 14:25Z の操作のあと約 3 日開いたままのタブで起きた。文言は WalletConnect の
      // relayer 内部の文字列で、自前コードはこの文言を使わない (tests/instrumentation-client.test.ts が検査)。
      // 接続できないときは接続画面と ConnectButton が表示するので、Sentry では非アクショナブル。
      /^(?:Error: )?Connection interrupted while trying to subscribe$/,
      // ブラウザ拡張 (ウォレット拡張等) が差し込んだスクリプトの拡張機能 API 呼び出しの失敗 (タブが閉じた等)。
      // スタックに拡張の URL が無いと denyUrls をすり抜ける。2026-09〜10 に Sentry で計 21 件 (トップ)。
      // 自前コードと自前バンドルは拡張機能 API を使わない (自前コードは tests/instrumentation-client.test.ts が
      // 検査・バンドルは 2026-10-05 に手元 build の全 chunk で確認) ので実シグナルは落ちない。
      /Invalid call to runtime\.sendMessage\(\)\. Tab not found/,
    ],
    // ブラウザ拡張 (ウォレット/広告ブロッカー/パスワードマネージャ等) が注入したスクリプト由来の
    // エラーは自前アプリのバグではない。スタック該当フレームの URL が拡張スキームのイベントを drop。
    // 自前バンドル (https://…/_next/…) は対象外なので実シグナルは落とさない。
    denyUrls: [/^chrome-extension:\/\//i, /^moz-extension:\/\//i, /^safari-(web-)?extension:\/\//i],
    tracesSampleRate: parseSampleRate(
      process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE,
      1.0,
    ),
    // fetch/xhr/navigation breadcrumb と BrowserTracing span の URL は origin だけを残す。
    // webhook token 等が path/query/userinfo に含まれても Sentry へ送らない。
    beforeBreadcrumb: scrubSentryBreadcrumb,
    beforeSendTransaction: scrubSentryTransaction,
    // error event の request.url は location.href そのもの。/agent の紐づけリンク (#proof=・一回限りの
    // 署名) が遅延 chunk の mount 前にエラーへ乗る窓を、origin だけに切り詰めて塞ぐ。
    beforeSend: scrubSentryServerEvent,
    // PII (IP / ユーザ ID) は送らない。但しウォレットアドレスは breadcrumb
    // に出る可能性があるので、本当に厳格にしたい場合は beforeSend で scrub。
    sendDefaultPii: false,
    // Replay: ユーザ操作の動画 (DOM mutation + console + network) を送信。
    // Sentry 無料枠は月 50 replay。通常 session の録画は既定 0 (課金枠を使わない)・
    // エラー発生 session のみ 20% (バグ再現用の最小限)。枠超過分は Sentry 側で drop され
    // 課金は発生しないが、On-Demand 予算を設定している場合のみ超過課金になる (設定は $0 を維持)。
    // テキスト/メディア共に mask 既定 ON でアドレス・金額入力が露出しない。
    // NEXT_PUBLIC_* はビルド時に埋め込まれるため、env 変更の反映には再デプロイが要る。
    replaysSessionSampleRate: replaySessionRate,
    replaysOnErrorSampleRate: replayErrorRate,
    // Replay 本体と scrubber は初期 bundle に含めず、load 後に追加する。
    integrations: [],
  });

  if (replaySessionRate > 0 || replayErrorRate > 0) {
    const loadReplay = () => {
      // 付帯録画の chunk 読込/初期化失敗を決済 UI の unhandled rejection へ波及させない。
      void import('@/lib/sentryReplayLazy').then(({ installSentryReplay }) => {
        installSentryReplay();
      }).catch(() => undefined);
    };
    const scheduleReplay = () => {
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(loadReplay, { timeout: 2000 });
      } else {
        window.setTimeout(loadReplay, 0);
      }
    };
    if (document.readyState === 'complete') scheduleReplay();
    else window.addEventListener('load', scheduleReplay, { once: true });
  }
}

export const onRouterTransitionStart = dsn
  ? Sentry.captureRouterTransitionStart
  : () => undefined;
