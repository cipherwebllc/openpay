#!/usr/bin/env node
// CI 用 npm audit gate。`npm audit --audit-level=moderate` の代替。
//
// 動機: 一部の MODERATE / HIGH severity advisory は upstream に fix が無く、
// code path 上到達性が低いため accepted risk として扱う必要がある
// (docs/DEPLOY_CHECKLIST.md §7 参照)。素の `npm audit --audit-level=moderate`
// は受容済とそれ以外を区別できず、CI を恒常的に red にしてしまい新規脆弱性
// との区別が不能になる。
//
// 本スクリプトは:
//   1. `npm audit --omit=dev --json` で production 依存の脆弱性を取得 (ルートと、独自の package-lock を持つ配布用の
//      パッケージ = PUBLISHED_PACKAGE_DIRS の両方)
//   2. MODERATE / HIGH / CRITICAL を GHSA URL (= advisory ID) で同定
//   3. 下記 ALLOWED_ADVISORIES の key と一致するものは accepted として log のみ
//   4. unaccepted な MODERATE+ が 1 件でもあれば exit 1
//
// LOW は CI gate 対象外 (検出はするが pass)。LOW 単体での実害が想定しづらく、
// allowlist 維持コストが gating の便益を上回るため。
//
// 受容済 advisory の追加/削除は **必ず** docs/DEPLOY_CHECKLIST.md §7 の更新と
// 同期させること。本ファイルは監査 trail として diff レビュー対象。

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 独自の package-lock.json を持ち npm で配るパッケージ。ルートの `npm audit` はこれらの依存の一覧を見ないので、別に audit する
// (2026-11-25 外部レビュー: packages/x402-mcp は利用者の手元でウォレットの鍵を扱うのに、CI の audit の対象外だった)。
// 受容済みの一覧 (ALLOWED_ADVISORIES) はルートと共用する (同じ GHSA は同じ判断)。
const PUBLISHED_PACKAGE_DIRS = ['packages/x402-mcp'];
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ────────────────────────────────────────────────────────────────────
// 受容済 advisory リスト (GHSA ID → 受容理由 + docs ref)
// ────────────────────────────────────────────────────────────────────
const ALLOWED_ADVISORIES = {
  // 解決済 advisory (upstream fix で no longer detected):
  // - GHSA-qjx8-664m-686j (js-cookie) — @segment/analytics-next が js-cookie>=3.0.6 採用 (2026-05 頃)
  // - GHSA-58qx-3vcg-4xpx (ws) — viem が ws>=8.20.1 に bump
// - GHSA-8988-4f7v-96qf (@opentelemetry/core) — @sentry/nextjs 10.53.2+ が otel core>=2.8.0 を採用 (2026-07-22 npm update で解消)
  // 過去の受容理由は git log scripts/audit-gate.mjs で参照可。
  'GHSA-qx2v-qp2m-jg93': {
    pkg: 'postcss',
    summary: 'PostCSS XSS via Unescaped </style> in CSS Stringify Output (postcss<8.5.10)',
    chain: 'next@15.5.18 → postcss@8.4.31',
    reason:
      'postcss は Next.js の Tailwind / CSS build pipeline 内でビルド時にのみ動作。CSS の入力は OpenPay 自身のソース (app/*, components/*, Tailwind config) のみで、ユーザ入力が postcss に流れる経路は無い。stringify 出力は静的 _next/static/css に書き出され、ランタイムでブラウザは生成済 CSS を読み込むだけ。XSS の attacker-controlled input chain が存在しない。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.2',
    reviewTriggers: [
      'Next.js が postcss>=8.5.10 に bump',
      'ユーザ入力を CSS-in-JS / runtime CSS で受ける機能を追加',
      'GHSA-qx2v-qp2m-jg93 に build-time exploit PoC 公開',
    ],
  },
  'GHSA-6g55-p6wh-862q': {
    pkg: 'postcss',
    summary:
      'PostCSS: Arbitrary file read and information disclosure via attacker-controlled sourceMappingURL in CSS comments (postcss<=8.5.11)',
    chain: 'next (exact pin postcss 8.4.31) → postcss ※root の postcss 8.5.15 は修正済み・next 内包 copy のみ該当',
    reason:
      '§7.2 (GHSA-qx2v) と同一の到達性判断。postcss は Next.js build pipeline 内でビルド時にのみ動作し、処理する CSS は OpenPay 自身のソースのみ。本 advisory の任意ファイル読取は「攻撃者の書いた CSS コメント (sourceMappingURL)」を postcss が処理した時にビルドマシン上で起きるもので、第三者 CSS が postcss に流れる経路が存在しない。next 内包 copy は exact pin のため単独更新不可で、override はビルド基盤への介入となり到達性ゼロの脆弱性にはリスク不相応 → next 側の bump 待ち accepted risk とする (user 裁定 2026-07-24)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.9',
    reviewTriggers: [
      'next が postcss>=8.5.12 を内包する版へ更新 → 通常の npm update で解消し allowlist 削除',
      'OpenPay が第三者由来の CSS (テーマ入稿等) を build/postcss で処理する機能を追加 (即再評価)',
      'GHSA-6g55-p6wh-862q に build-time 以外の exploit 経路の報告',
    ],
  },
  'GHSA-fxqj-rqcc-2cmp': {
    pkg: 'postcss',
    summary:
      'PostCSS: incomplete fix of GHSA-6g55-p6wh-862q — attacker-controlled sourceMappingURL reads arbitrary .map files when `from` is unset',
    chain: 'next (exact pin postcss 8.4.31) → postcss ※GHSA-6g55 の不完全修正フォロー advisory・同一箇所',
    reason:
      'GHSA-6g55-p6wh-862q (受容済み・user 裁定 2026-07-24) の不完全修正を報告する同族 advisory で、到達性判断は完全に同一: postcss は Next build pipeline のビルド時にのみ動作し、処理する CSS は OpenPay 自身のソースのみ。第三者 CSS が postcss に流れる経路が無い。next 内包 exact pin のため単独更新不可 → next 側 bump 待ち accepted risk (2026-08-04 追加・同族拡張)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.9',
    reviewTriggers: [
      'next が修正版 postcss を内包する版へ更新 → npm update で解消し allowlist 削除',
      'OpenPay が第三者由来の CSS を build/postcss で処理する機能を追加 (即再評価)',
      'build-time 以外の exploit 経路の報告',
    ],
  },
  'GHSA-r28c-9q8g-f849': {
    pkg: 'postcss',
    summary:
      'PostCSS: Path Traversal in Previous Source Map Auto-Loading (sourceMappingURL) leads to Arbitrary .map File Disclosure (postcss<=8.5.17)',
    chain: 'next (exact pin postcss 8.4.31) → postcss ※root の postcss は 8.5.23 で修正済み・next 内包 copy のみ該当',
    reason:
      '§7.9 (GHSA-6g55) と同族 (sourceMappingURL 系)・同一の到達性判断。postcss は Next.js build pipeline 内でビルド時にのみ動作し、処理する CSS は OpenPay 自身のソースのみ。本 advisory の任意 .map 開示は「攻撃者制御の CSS の sourceMappingURL パストラバーサル」を postcss が処理した時にビルドマシン上で起きるもので、第三者 CSS が postcss に流れる経路が存在しない。next 内包 copy は exact pin のため単独更新不可で、override はビルド基盤への介入となり到達性ゼロの脆弱性にはリスク不相応 → next 側の bump 待ち accepted risk とする (user 裁定 2026-07-25)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.10',
    reviewTriggers: [
      'next が postcss>=8.5.18 を内包する版へ更新 → 通常の npm update で解消し allowlist 削除',
      'OpenPay が第三者由来の CSS (テーマ入稿等) を build/postcss で処理する機能を追加 (即再評価)',
      'GHSA-r28c-9q8g-f849 に build-time 以外の exploit 経路の報告',
    ],
  },
  'GHSA-w5hq-g745-h8pq': {
    pkg: 'uuid',
    summary: 'uuid: Missing buffer bounds check in v3/v5/v6 when buf is provided (uuid<11.1.1)',
    chain:
      '@metamask/utils → uuid@9.0.1 / jayson → uuid@8.3.2 (+ 他 transitive)',
    reason:
      '脆弱な API は v3 / v5 / v6 (namespace ベース UUID) を buf 引数付きで呼び出した時のみ trigger。OpenPay 直接の uuid 呼び出しは無く、transitive deps (@metamask/utils 等) は内部で v4 (random) を引数なしで呼ぶのみ。buf 引数を取る v3/v5/v6 経路は依存ツリー上で reachable でない。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.3',
    reviewTriggers: [
      '@metamask/utils が uuid>=11.1.1 に bump',
      'OpenPay 自身が uuid を direct dependency 化',
      'GHSA-w5hq-g745-h8pq に v4 API も含む拡張 advisory 出現',
    ],
  },
  'GHSA-vcc3-ghjq-m6fr': {
    pkg: 'decode-uri-component',
    summary:
      'decode-uri-component: Denial of service via exponential decoding of malformed percent-encoded input (<=0.4.2)',
    chain:
      'wagmi → @wagmi/connectors → @walletconnect/ethereum-provider@2.21.1 (exact pin) → @walletconnect/utils → query-string@7.1.3 → decode-uri-component@0.2.2',
    reason:
      '到達性はクライアントのみ: server 側 (app/api・lib) に @walletconnect / query-string / decode-uri-component の import はゼロで、WalletConnect の URI 解析としてブラウザ内でのみ動作する。最悪ケースは「細工された wc: URI を処理したユーザ自身のタブが固まる」= 資金・サーバへの影響なし (§7.5 ws client-only DoS と同型)。修正版 0.5.0 は ESM 専用で CJS の query-string@7 を壊すため override 不可、@walletconnect/ethereum-provider@2.24.0 (query-string 撤去済) への override は接続スタック 3 minor 一括差し替えで moderate/client-only にはリスク不相応 → wagmi/connectors 側の bump 待ち accepted risk とする (user 裁定 2026-09-01)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.12',
    reviewTriggers: [
      '@wagmi/connectors が @walletconnect/ethereum-provider>=2.24.0 を pin する版へ更新 → npm update で解消し allowlist 削除',
      'server 側コードに WalletConnect URI / query-string 解析を追加 (即再評価)',
      'GHSA-vcc3-ghjq-m6fr にタブのフリーズを超える exploit 経路 (RCE 等) の報告',
    ],
  },
  'GHSA-qr28-fpjm-wq7f': {
    pkg: 'decode-uri-component',
    summary:
      'decode-uri-component: denial of service via quadratic replacement of percent-encoded runs (<=0.5.0)',
    chain:
      'wagmi → @wagmi/connectors → @walletconnect/ethereum-provider@2.21.1 (exact pin) → @walletconnect/utils → query-string@7.1.3 → decode-uri-component@0.2.2',
    reason:
      'GHSA-vcc3-ghjq-m6fr (§7.12) と同じ到達性: server 側に @walletconnect / query-string / decode-uri-component の import はゼロで、WalletConnect の URI 解析としてブラウザ内でのみ動作する。最悪ケースは「細工された wc: URI を処理したユーザ自身のタブが固まる」= 資金・サーバへの影響なし。修正版 0.5.1 (2026-10-23) も ESM 専用で CJS の query-string@7 を壊すため override 不可、wagmi 2 系の最新 @wagmi/connectors@6.2.0 も @walletconnect/ethereum-provider@2.21.1 固定 (2026-10-30 確認) → wagmi/connectors 側の bump (または wagmi 3 系への移行) 待ち accepted risk とする (user 裁定 2026-10-30)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.12',
    reviewTriggers: [
      '@wagmi/connectors が @walletconnect/ethereum-provider>=2.24.0 を pin する版へ更新、または wagmi 3 系へ移行 → npm update で解消し allowlist 削除',
      'server 側コードに WalletConnect URI / query-string 解析を追加 (即再評価)',
      'GHSA-qr28-fpjm-wq7f にタブのフリーズを超える exploit 経路 (RCE 等) の報告',
    ],
  },
  'GHSA-3g3m-2fjr-6pw4': {
    pkg: 'glob',
    summary: 'glob: AbortSignal cancellation bypass allows post-timeout filesystem traversal (>=9.0.0 <=14.0.1)',
    chain: '@sentry/nextjs → @sentry/bundler-plugins → glob@13.0.6',
    reason:
      '到達性はビルド時のみ: app/api・lib・hooks・components・packages・scripts に glob の import はゼロで、動くのは Sentry の bundler plugin が next build でソースマップを集めるときだけ。入力は OpenPay 自身のビルド成果物で、外部入力は届かない。修正版 14.0.2 は @sentry/bundler-plugins の依存範囲の外で、@sentry/nextjs の更新を待つ。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.16',
    reviewTriggers: [
      '@sentry/bundler-plugins が glob>=14.0.2 へ移った版を出す → 更新して allowlist 削除',
      'サーバーの処理で glob を使う変更 (その PR で即再評価)',
    ],
  },
  'GHSA-qxr8-q827-836c': {
    pkg: 'glob',
    summary: 'glob: ignore patterns lack the braceExpandMax limit applied to pattern (>=13.0.5 <=14.0.5)',
    chain: '@sentry/nextjs → @sentry/bundler-plugins → glob@13.0.6',
    reason:
      '到達性はビルド時のみ (§7.16 の GHSA-3g3m と同じ経路): app/api・lib・hooks・components・packages・scripts に glob の import はゼロで、glob に ignore を渡すのは Sentry の bundler plugin が next build でアップロードするソースマップを集めるときだけ。ignore のパターンは Sentry の既定値と OpenPay の設定 (next.config.mjs は sourcemaps.ignore を持たない) で、外部入力は届かない。修正版 14.0.6 以降は @sentry/bundler-plugins の依存範囲 (10 系の最新 10.78.0 と 11.10.0 まで ^13.0.6) の外。override は minimatch 10→11・path-scurry 2→3 も変え、Sentry 10 の宣言範囲を越えるので見送り、@sentry/nextjs の更新を待つ。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.19',
    reviewTriggers: [
      '10 系で glob>=14.0.6 を取れる版が出る、または @sentry/nextjs 11.11.0 以降 (bundler-plugins が glob ^14.0.3) へ移る → lockfile を更新し、audit で qxr8 が消えたら allowlist 削除',
      'サーバーの処理で glob を使う変更・next.config に sourcemaps.ignore を足す変更 (その PR で即再評価)',
    ],
  },
  'GHSA-g3hv-75wg-m249': {
    pkg: 'minimatch',
    summary: 'minimatch: potential denial of service via globparts amplification (<11.0.1)',
    chain:
      'eslint・eslint-plugin-*・@eslint/* → minimatch@3.1.5 / @typescript-eslint/typescript-estree → minimatch@10.2.5 / @sentry/bundler-plugins → glob → minimatch@10.2.6',
    reason:
      '到達性は開発とビルド時のみ: app/api・lib・hooks・components・packages・scripts に minimatch の import はゼロ。動くのは eslint と Sentry の bundler plugin の中で、パターンは OpenPay 自身の設定だけ。攻撃者のパターンが届く経路が無い。修正版 11.0.1 は各依存の範囲の外で、override すると eslint 周りの API が変わる。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.16',
    reviewTriggers: [
      'eslint・@typescript-eslint・@sentry/bundler-plugins が minimatch>=11.0.1 へ移った版を出す → 更新して allowlist 削除',
      'サーバーの処理で外部入力のパターンを minimatch に渡す変更 (その PR で即再評価)',
    ],
  },
  'GHSA-528h-pc64-c93x': {
    pkg: 'stream-json',
    summary:
      'stream-json: quadratic path recomputation in path filters (pick/ignore/filter/replace) lets deeply nested JSON block the event loop (<=3.4.0)',
    chain:
      'wagmi → @wagmi/connectors@6.2.0 → @walletconnect/ethereum-provider@2.21.1 → @reown/appkit@1.7.8 (optional) → @reown/appkit-utils → @solana/web3.js@1.98.4 (optional) → jayson@4.3.0 → stream-json@1.9.1 (optional)',
    reason:
      '到達性ゼロ: OpenPay は EVM のみで Solana adapter を構成せず、app/api・lib・hooks・components・packages・scripts に @solana / jayson / stream-json の import はゼロ (grep 確認 2026-09-04)。仮に @solana/web3.js が読まれても jayson が stream-json を使うのは TCP/TLS トランスポート (server/tcp・tls) の StreamValues パーサだけで、本 advisory の脆弱経路である path filter (pick/ignore/filter/replace) は呼ばれず、OpenPay は jayson の TCP/TLS server も起動しない。修正版 3.5.0 は major (jayson@latest 4.3.0 も ^1.9.1 を pin) で in-range の fix が無く、override は到達しないコードのために依存 API を跨ぐリスクとなり不相応 → jayson / @solana 側の bump 待ち accepted risk とする (user 裁定 2026-09-04)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.13',
    reviewTriggers: [
      'jayson が stream-json>=3.5.0 を pin する版へ更新 → npm update で解消し allowlist 削除',
      'OpenPay に Solana adapter / jayson の TCP・TLS トランスポートを導入 (即再評価)',
      'stream-json の Parser / StreamValues 本体 (path filter 以外) に同種の DoS 報告',
    ],
  },
  'GHSA-hqr4-qq8f-hg3x': {
    pkg: 'stream-json',
    summary:
      'stream-json: JSONC parser and verifier re-scan the whole accumulated comment on every input chunk (<=3.5.0)',
    chain:
      '@account-kit/smart-contracts@4.88.3 → @account-kit/infra@4.88.3 → alchemy-sdk@3.6.5 → @solana/web3.js@1.99.0 → jayson@4.3.0 → stream-json@1.9.1',
    reason:
      '到達性ゼロ (2026-10-06 再評価): app/api・lib・hooks・components・packages・scripts に @solana / jayson / stream-json の import はゼロ、next build の出力 (.next/static・.next/server) にも jayson / stream-json は入っていない。jayson が stream-json を使うのは lib/utils.js の parseStream (StreamValues + Verifier) で、JSON-RPC の TCP/TLS トランスポートの受信だけ。OpenPay は jayson の TCP/TLS を使わない。修正版 3.6.0 は major で jayson@4.3.0 は ^1.9.1 を pin → in-range の fix が無く、GHSA-528h と同じく jayson / @solana 側の bump 待ち。さらに脆弱経路は JSONC (コメント付き JSON) の処理で、導入済みの 1.9.1 には JSONC の部品自体が無い (コメントを受け付けない)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.13',
    reviewTriggers: [
      'jayson が stream-json>=3.6.0 を pin する版へ更新 → npm update で解消し allowlist 削除',
      'OpenPay に Solana adapter / jayson の TCP・TLS トランスポートを導入 (即再評価)',
    ],
  },
  'GHSA-mjw6-4jj6-33hc': {
    pkg: 'stream-json',
    summary:
      'stream-json: prototype pollution — Assembler writes this.current[this.key] on plain objects (<3.6.0)',
    chain:
      '@account-kit/smart-contracts@4.88.3 → @account-kit/infra@4.88.3 → alchemy-sdk@3.6.5 → @solana/web3.js@1.99.0 → jayson@4.3.0 → stream-json@1.9.1',
    reason:
      '到達性ゼロ (2026-10-06 再評価): app/api・lib・hooks・components・packages・scripts に @solana / jayson / stream-json の import はゼロ、next build の出力 (.next/static・.next/server) にも jayson / stream-json は入っていない。jayson が stream-json を使うのは lib/utils.js の parseStream (StreamValues + Verifier) で、JSON-RPC の TCP/TLS トランスポートの受信だけ。OpenPay は jayson の TCP/TLS を使わない。修正版 3.6.0 は major で jayson@4.3.0 は ^1.9.1 を pin → in-range の fix が無く、GHSA-528h と同じく jayson / @solana 側の bump 待ち。Assembler に攻撃者の JSON を流し込めるのは jayson の TCP/TLS で受信したときだけで、その経路を OpenPay は持たない。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.13',
    reviewTriggers: [
      'jayson が stream-json>=3.6.0 を pin する版へ更新 → npm update で解消し allowlist 削除',
      'OpenPay に Solana adapter / jayson の TCP・TLS トランスポートを導入 (即再評価)',
      'stream-json を自前コードから直接使う (Assembler / StreamValues に外部入力を流す) 変更',
    ],
  },
  'GHSA-mrhx-c7xc-m3w5': {
    pkg: 'zod',
    summary:
      'Zod can exhaust memory while validating oversized constrained collections (配列の検証で失敗した要素ごとの issue を上限なく溜める・<4.6.6)',
    chain:
      '@aa-sdk/core@4.88.3・@account-kit/infra@4.88.3・viem → abitype・wagmi → @wagmi/connectors → @walletconnect/ethereum-provider@2.21.1 → … → zod@3.25.76 / @reown/appkit-wallet@1.7.8 → zod@3.22.4 (exact pin) / devDependencies の @modelcontextprotocol/sdk@1.32.0・@x402/core@2.17.0 → zod@3.25.76 (porto の zod 4 は範囲内の 4.6.7 へ更新済み)',
    reason:
      'サーバーで外部入力に届かない (2026-10-24 確認): app/api・lib・hooks・components に zod の import はゼロ。next build の出力で zod 本体を含む server chunk は 1 つだけで、読むのは [handle]・pay・checkout・tip のページの SSR (ウォレット接続・スマートアカウントの依存が内部で使う検証) で、app/api の route は 1 つも読まない → 攻撃者が大きな配列を zod に渡すサーバーの経路が無い。ブラウザでも検証するのは依存の内部の値で、最悪でも利用者自身のタブが重くなるだけ (資金・サーバーへの影響なし・§7.12 と同型)。修正は zod 4.6.6 以降だけで 3.x に修正版が無く、zod 3 を使う依存 (@aa-sdk・@account-kit・abitype・@reown/appkit-wallet の exact pin・@modelcontextprotocol/sdk・@x402/core) を zod 4 へ override すると API が変わって壊れる → 依存側が zod>=4.6.6 へ移るのを待つ accepted risk (2026-10-24・この追加は PR の merge で user が承認)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.15',
    reviewTriggers: [
      'zod 3 を使う依存が zod>=4.6.6 へ移った版を出す → 更新して allowlist を見直す',
      'app/api やサーバーの処理で外部入力の検証に zod を使う変更 (即再評価)',
      'zod 3.x の通常の parse で同種のメモリ枯渇が起きる具体的な報告',
    ],
  },
  'GHSA-fc5q-39xc-vjpf': {
    pkg: 'picomatch',
    summary:
      'picomatch: ReDoS through single-branch repeated extglobs such as +(*) / +(*a) (<=4.0.7・修正版なし・CVE-2026-112366)',
    chain:
      '@sentry/nextjs → @rollup/plugin-commonjs@28.0.1・@rollup/pluginutils@5.3.0 → picomatch@4.0.4 / next-intl@4.11.0 → @parcel/watcher@2.5.6 → picomatch@4.0.4 / wagmi → @wagmi/connectors → … → @walletconnect/keyvaluestorage@1.1.1 → unstorage@1.17.5 → anymatch@3.1.3 → picomatch@2.3.2 (devDependencies: tailwindcss → chokidar・micromatch・tinyglobby / lint-staged / vite・vitest → picomatch)',
    reason:
      '到達性は開発とビルドの道具だけで、パターンは OpenPay と依存の固定値 (2026-11-18 確認): 起きるのは +(*) のような 1 つだけの枝を繰り返す extglob をパターンとして picomatch が処理し、細工した文字列と照合したときだけ。app/api・lib・hooks・components・packages・scripts に picomatch / micromatch / anymatch / tinyglobby / chokidar / @parcel/watcher / unstorage の import はゼロで、本番の flag の next build の出力 (.next/server・.next/static・source map) にも picomatch・anymatch と extglob の処理は入っていない。Next 本体が同梱する picomatch (audit の対象外) を使う /_next/image の照合も、OpenPay の next.config は images のパターンを持たないので呼ばれない。@rollup/plugin-commonjs は Sentry の webpack loader が build 時に使うだけ、@parcel/watcher は next-intl の extract (experimental・開発時の監視) だけで OpenPay は使っていない、unstorage が anymatch を読むのは drivers/fs だけで WalletConnect の keyvaluestorage は idb-keyval (ブラウザ)・fs-lite (Node) の driver を使う。dev 依存のパターン (tailwind の content・vitest の include・lint-staged) は OpenPay 自身の設定で extglob を含まない。最悪でも手元か CI の build・テストが止まるだけで、本番と利用者には届かない。修正版が無く (npm の最新 4.0.7 が影響範囲の内)、npm audit の fixAvailable は @sentry/nextjs 8.38.0 (10 系からの戻し) / wagmi 3.7.11 (3 系への移行) の semver major で使えない → picomatch の修正版を待つ accepted risk (この追加は PR の merge で user が承認)。',
    docRef: 'docs/DEPLOY_CHECKLIST.md §7.18',
    reviewTriggers: [
      'picomatch の修正版 (4.0.8 以降・2.x の修正版) が出る → 依存の範囲の内なら lockfile を更新し、検出されなくなったら allowlist 削除',
      '上流 (@sentry/nextjs・next-intl・unstorage・tailwindcss・vite・vitest) が修正版を取る版を出す、または wagmi 3 系へ移る → 更新して allowlist を見直す',
      'サーバーやブラウザの処理で外部入力の glob パターンを picomatch / micromatch / anymatch に渡す変更、next-intl の extract の導入、next.config に images.remotePatterns / localPatterns を足す変更 (その PR で即再評価)',
    ],
  },
};

// CI gate 対象 severity。LOW は監視対象外 (Section 1 のコメント参照)。
const GATED_SEVERITIES = new Set(['moderate', 'high', 'critical']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// ────────────────────────────────────────────────────────────────────
// 1. npm audit の JSON 取得
//   返り値: { data } (検証済み report) または { failure } (理由の文字列)。
//   本番 gate では failure を exit 2 (監査未完了) にし、dev 参考集計では warn に留める。
// ────────────────────────────────────────────────────────────────────
function runNpmAudit(args, cwd) {
  const audit = spawnSync('npm', ['audit', ...args, '--json'], {
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
    ...(cwd === undefined ? {} : { cwd }),
  });
  // endpoint / npm 起動失敗が「脆弱性ゼロ」の成功判定へ波及するのを防ぐ。
  // exit 1 は脆弱性検出と endpoint 障害の両方に使われるため、JSON の形も検査する。
  if (audit.error || audit.signal || ![0, 1].includes(audit.status)) {
    return { failure: `npm audit failed (status: ${audit.status}, signal: ${audit.signal ?? 'none'})` };
  }
  if (!audit.stdout) {
    return { failure: `\`npm audit\` produced no stdout\n${audit.stderr ?? ''}` };
  }
  let data;
  try {
    data = JSON.parse(audit.stdout);
  } catch {
    // 壊れた endpoint 応答を成功扱いせず、監査未完了として扱う。
    return { failure: 'npm audit returned invalid JSON; audit did not complete' };
  }
  if (isRecord(data) && Object.hasOwn(data, 'error')) {
    return { failure: 'npm audit returned an endpoint/command error; audit did not complete' };
  }
  if (!isRecord(data) || !isRecord(data.vulnerabilities) || !isRecord(data.metadata?.vulnerabilities)) {
    return { failure: 'npm audit returned an invalid report; expected vulnerabilities and metadata.vulnerabilities objects' };
  }
  return { data };
}

// ────────────────────────────────────────────────────────────────────
// 2. GATED_SEVERITIES (moderate / high / critical) を GHSA URL で集約
//   info.via には string (= 他の脆弱 pkg 名) と object (= 実 advisory) が混在。
//   object のみを抽出し、advisory URL を unique key として dedup する。
//   1 advisory が複数 pkg に propagate する設計のため、影響 pkg を Set で集約。
//
//   集計できないもの (第 7 回レビュー E21) は uncollectable に積み、gate では fail にする:
//   - gated severity の advisory object に url が無い (allowlist の key が作れない)
//   - gated severity の package に via が無い / 配列でない / 空 (advisory にも他 pkg にも辿れない)
//   黙って捨てると accepted にも unaccepted にも数えられず CI が通ってしまう。
// ────────────────────────────────────────────────────────────────────
// label = 影響のある package 名の前に付ける場所 (配布用のパッケージの advisory をルートのものと見分ける)。
function collectAdvisories(data, label = '') {
  /** @type {Map<string, { ghsaId: string, name: string, title: string, severity: string, url: string, packages: Set<string> }>} */
  const advisories = new Map();
  /** @type {string[]} */
  const uncollectable = [];
  for (const [pkgName, info] of Object.entries(data.vulnerabilities)) {
    if (!isRecord(info) || !GATED_SEVERITIES.has(info.severity)) continue;
    if (!Array.isArray(info.via) || info.via.length === 0) {
      uncollectable.push(`[${String(info.severity).toUpperCase()}] ${pkgName}: advisories could not be collected (via is missing or empty)`);
      continue;
    }
    for (const via of info.via) {
      if (typeof via !== 'object' || via === null) continue;
      if (!GATED_SEVERITIES.has(via.severity)) continue;
      if (typeof via.url !== 'string' || via.url === '') {
        uncollectable.push(
          `[${String(via.severity).toUpperCase()}] ${pkgName}: advisory without an advisory URL cannot be matched to the allowlist (${via.name ?? '?'}: ${via.title ?? '?'})`,
        );
        continue;
      }
      const ghsaId = via.url.split('/').pop();
      if (!advisories.has(via.url)) {
        advisories.set(via.url, {
          ghsaId,
          name: via.name,
          title: via.title,
          severity: via.severity,
          url: via.url,
          packages: new Set(),
        });
      }
      advisories.get(via.url).packages.add(label + pkgName);
    }
  }
  return { advisories, uncollectable };
}

const production = runNpmAudit(['--omit=dev']);
if (production.failure) {
  console.error(`audit-gate: ${production.failure}`);
  process.exit(2);
}
const { advisories, uncollectable } = collectAdvisories(production.data);

// 配布用のパッケージの本番依存も同じ gate に入れる。audit が完了しなければ、ルートと同じく監査未完了 (exit 2)。
for (const dir of PUBLISHED_PACKAGE_DIRS) {
  const result = runNpmAudit(['--omit=dev'], join(REPO_ROOT, dir));
  if (result.failure) {
    console.error(`audit-gate: ${dir}: ${result.failure}`);
    process.exit(2);
  }
  const collected = collectAdvisories(result.data, `${dir}:`);
  for (const [url, entry] of collected.advisories) {
    const existing = advisories.get(url);
    if (existing) for (const name of entry.packages) existing.packages.add(name);
    else advisories.set(url, entry);
  }
  uncollectable.push(...collected.uncollectable);
}

// ────────────────────────────────────────────────────────────────────
// 3. 受容済 / 未受容に分類
// ────────────────────────────────────────────────────────────────────
const accepted = [];
const unaccepted = [];
for (const entry of advisories.values()) {
  if (ALLOWED_ADVISORIES[entry.ghsaId]) {
    accepted.push({ ...entry, allow: ALLOWED_ADVISORIES[entry.ghsaId] });
  } else {
    unaccepted.push(entry);
  }
}

// stale = allowlist にあるが現在 npm audit に出ない = upstream で fix された signal
const detectedIds = new Set([...advisories.values()].map((a) => a.ghsaId));
const stale = Object.keys(ALLOWED_ADVISORIES).filter((id) => !detectedIds.has(id));

// ────────────────────────────────────────────────────────────────────
// 4. report 出力
// ────────────────────────────────────────────────────────────────────
console.log(
  `audit-gate: MODERATE+ advisories detected: ${advisories.size} (accepted: ${accepted.length}, unaccepted: ${unaccepted.length}, stale-allowlist: ${stale.length}, uncollectable: ${uncollectable.length})`,
);

if (accepted.length > 0) {
  console.log('\n--- Accepted (per allowlist) ---');
  for (const a of accepted) {
    console.log(`  [${a.severity.toUpperCase()}] ${a.ghsaId} ${a.name}`);
    console.log(`    title:    ${a.title}`);
    console.log(`    packages: ${[...a.packages].sort().join(', ')}`);
    console.log(`    reason:   ${a.allow.reason}`);
    console.log(`    docRef:   ${a.allow.docRef}`);
  }
}

if (uncollectable.length > 0) {
  console.log('\n--- UNCOLLECTABLE (CI gate failure: advisories that could not be matched to the allowlist) ---');
  for (const line of uncollectable) console.log(`  ${line}`);
}

if (unaccepted.length > 0) {
  console.log('\n--- UNACCEPTED (CI gate failure) ---');
  for (const u of unaccepted) {
    console.log(`  [${u.severity.toUpperCase()}] ${u.ghsaId} ${u.name}`);
    console.log(`    title:    ${u.title}`);
    console.log(`    packages: ${[...u.packages].sort().join(', ')}`);
    console.log(`    url:      ${u.url}`);
  }
}

if (unaccepted.length > 0 || uncollectable.length > 0) {
  console.log('\nAction:');
  console.log('  1. Assess advisory in docs/DEPLOY_CHECKLIST.md §7');
  console.log(
    '  2. If accepted, add to scripts/audit-gate.mjs ALLOWED_ADVISORIES (with reason + docRef)',
  );
  console.log('  3. Otherwise upgrade dependency or swap');
  if (uncollectable.length > 0) {
    console.log('  4. For UNCOLLECTABLE entries, inspect `npm audit --omit=dev --json` directly (the report shape changed or the advisory has no URL)');
  }
  process.exit(1);
}

if (stale.length > 0) {
  console.log('\n--- Stale allowlist entries (upstream fix candidate) ---');
  for (const id of stale) {
    const e = ALLOWED_ADVISORIES[id];
    console.log(`  ${id} ${e.pkg}: ${e.summary}`);
    console.log(`    (no longer detected; consider removing from allowlist)`);
  }
  console.log(
    '\n  (stale entries do not fail CI, but indicate upstream fix and allowlist cleanup opportunity)',
  );
}

// ────────────────────────────────────────────────────────────────────
// 5. dev 依存を含む参考集計 (第 7 回レビュー E21・gate ではない)
//   gate は本番依存のみ (docs/DEPLOY_CHECKLIST.md §7.11 の方針)。dev 依存だけに出る MODERATE+ は
//   §7.11 で裁定する対象なので、黙って見えないままにせず CI ログに一覧を出す。
//   この集計の失敗 (2 回目の npm audit の endpoint 障害等) が本番 gate の verdict に波及しないよう
//   warn に留める (本番 gate は上で確定済み)。
// ────────────────────────────────────────────────────────────────────
const full = runNpmAudit([]);
if (full.failure) {
  console.error(`audit-gate: dev-scope audit skipped: ${full.failure}`);
} else {
  const dev = collectAdvisories(full.data);
  const devOnly = [...dev.advisories.values()].filter((a) => !advisories.has(a.url));
  console.log(
    `\n--- Dev-scope MODERATE+ advisories (devDependencies only; not gated — see docs/DEPLOY_CHECKLIST.md §7.11): ${devOnly.length}` +
      (dev.uncollectable.length > 0 ? ` (+${dev.uncollectable.length} uncollectable)` : '') +
      ' ---',
  );
  for (const d of devOnly) {
    console.log(`  [${d.severity.toUpperCase()}] ${d.ghsaId} ${d.name}: ${d.title} (packages: ${[...d.packages].sort().join(', ')})`);
  }
  for (const line of dev.uncollectable) console.log(`  ${line}`);
}

console.log('\naudit-gate: OK');
