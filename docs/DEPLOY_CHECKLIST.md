# Deploy Checklist

OpenPay 本番 deploy 時のチェックリスト。コード外で人手検証が必要な項目のみ。

## 1. Pre-deploy

```bash
cd /Users/masia/Documents/GitHub/openpay
git status                                  # working tree clean を確認
git log --oneline origin/main..HEAD         # push 予定 commits を確認
npm run typecheck && npm run lint && npm run test:run   # local 全 pass
./scripts/predeploy-backup.sh               # .env.local を backup (Vercel CLI 上書き対策)
```

### Production flag E2E (F13)

公開 production ON フラグの CI スナップショットは [`e2e/prodFlags.env`](../e2e/prodFlags.env)。
README・docs/ENV.md・docs/FEATURES.md・docs/API.md の live 表記と user が承認した project memory の点灯記録を含み、名前は
`.env.local.example`・`lib/env.ts` 等の実装に合わせる (Vercel の実設定は未照合)。
production の公開フラグを変更するときはこのファイルも確認する。README・docs が本番 OFF と書くフラグ
(production sets `0`・off in production・off on mainnet) は入れない (`tests/scripts/e2e-prodflags.test.ts` が ON・OFF の両向きに検査)。
ネットワークは testnet、鍵/forwarder はダミー、
server-only フラグ/秘密は含めない。`.github/workflows/e2e.yml` の `e2e-prodflags` が同じファイルを
**build 前**に読み、Chromium のみで `/pay`・`/checkout` (mobile order・お店がガス代を肩代わりして送る `submit=store`)・`/tip` の
smoke/料金行を検証する。`.github/workflows/ci.yml` の bundle 予算チェック (`scripts/check-bundle-budget.mjs`) も
同じファイルを build 前に読む — 予算は本番で点灯している flag の build で測る (flag OFF の build では到達コードが入らず
本番より小さく見える・第 7 回レビュー E7)。予算の数字は `BUDGETS_KB` の注記どおり「この build の実測 + 小さな余裕」。
既存の flags-OFF suite は別 job のまま維持する。ブラウザの API は `page.route` で固定し、未定義の
API/外部通信はテスト失敗にする。例外は Coinbase SDK の同一 origin・非 API の HEAD probe
(ローカルサーバへ通す) と `cca-lite.coinbase.com` の telemetry (記録せず中断し、外部へ送らない)。
実決済・Web Push 配送・Service Worker 自体の検証は含まない。

smoke を含め失敗は job failure にし、`continue-on-error` は使わない。retry は 0、実行時間は
timed step と `playwright-prodflags-report/results.json` の `stats.duration` (ms) で確認する。
独立レビューの scratch build では fixture 修正後に 8 tests が 3 回連続 pass (spec 約 3.4 秒)、
拡張 vector でも 8 tests pass。CI 予算は install/build 込み約 6.5〜7 分 (推定)、job 上限 15 分。
ローカル再現時は `.env.local` のない隔離コピーで同じ vector を build 前に読み込む (掟 2)。
CI が権威であり、ローカルの描画は仕様の根拠にしない。

### 1.1 Lua-backed テスト (CAS スクリプト)

`lib/x402/**` の CAS は Upstash の `EVAL` に渡す Lua 文字列なので、以前は kv モックが Lua の
セマンティクスを TypeScript で再実装しており、構文誤り・KEYS/ARGV の添字ズレ・`redis.call` の
綴り間違いは実機に当てるまで出なかった。現在は `tests/_helpers/redisLua.ts` (devDependency
`wasmoon` = C Lua 5.4 の WASM ビルド) が **本物の Lua を vitest 内で実行**する:
`npx vitest run tests/_helpers/redisLua.test.ts tests/lib/x402/reverify-cas.test.ts
tests/lib/x402/registry-lua.test.ts` (通常の `npm run test:run` にも含まれる・追加の env や
起動手順は不要)。これらのファイルは先頭に `// @vitest-environment node` が必要 —
wasmoon の emscripten glue は jsdom 下だと `document.baseURI` から scriptDirectory を組み立てて
`createRequire` に渡すため WASM 初期化に失敗する。**既知の差異** (詳細は `redisLua.ts` 冒頭の
KNOWN DIVERGENCES): ①本番 Redis は Lua 5.1 (全数値 double)・wasmoon は Lua 5.4 (整数 subtype あり)
②`cjson` は `JSON.stringify/parse` の shim なので数値書式が本物の `%.14g` と異なり (1/3 が
`0.3333333333333333` vs `0.33333333333333`)、JSON の `null` は `cjson.null` ではなくキーごと落ちる
③`redis.call` のエラー文言は実 Redis と一致しない。**エミュレータであって Upstash 実機ではない**ので、
money-path の CAS (registry / reverify / purchaseIntent / storeUsdcIntent) は掟 15 の実機 smoke を
引き続き省略しない。
④ **Lua (EVAL 用 CAS) の連結にテンプレートリテラルを使わない・ビルド成果物の Lua を検査する**
(2026-09-03〜06 実害: 再検証 cron が 3 日間毎時 503・post-deploy verify が連鎖して赤)。
**真因** = Next.js の minifier が `+` 連結中のテンプレートリテラル (`` `...${REVERIFY_HIDE_THRESHOLD} then
hidden=true end; ` `` + '...') の `${}` 以降の末尾と後続の文字列片を落とし、本番バンドルの Lua だけが
`failures>=3if ARGV[5]==...` に化けて Upstash が `ERR Error running script: ... syntax error` (400) を返した。
vitest (wasmoon)・dev DB・本番 DB への直接 EVAL は全部「ソースの文字列」を使うので通り、**ビルド成果物
(`.next/server/chunks/*.js`) を読むまで再現しなかった** (#432 → #445 → #446 の 3 回の書き換えはすべて
同じ形で壊れ、Upstash エンジン / 旧 Vercel KV プロキシ / env 切替を疑って 3 サイクル空振りした)。
  - 対策: `lib/x402/reverify.ts` は閾値を `String()` で普通の連結に (テンプレート禁止)。
    `scripts/check-lua-bundle.mjs` が `next build` 直後にバンドル内の Lua 断片を検査 (CI の build ステップ・
    `>=3if` 型の連結崩れも検出)。`tests/lib/x402/reverify-cas.test.ts` がソースにテンプレートリテラルが
    無いことをフェンス。
  - 教訓: 「本番だけ壊れる・ソースは正しい」ときは **バンドルの実物** を最初に見る (`npm run build` →
    `.next/server` を grep)。storage 失敗の内訳は cron 応答 `storageFailures[].detail`、接続先は
    `kv.host` / `kv.source` に出る。
  - 副産物: 本番 KV の接続先は `UPSTASH_REDIS_REST_URL/TOKEN` (Upstash 直結・優先) に統一した。
    `KV_REST_API_*` は Vercel Storage 連携が管理する名前で手編集が戻されることがある。⚠️ 切替先は必ず
    `x402:resources:index` 等の本番キーが在る DB (2026-09-06 に誤って空 DB へ切り替えて商品/出品が消えた →
    元に戻して復旧)。
  - open-pay.jp は Cloudflare 配下 (`server: cloudflare`) のため、接続元 (`x-vercel-forwarded-for`) は
    Cloudflare のエッジ IP になりリクエストごとに変わる → IP 固定窓レート制限のキーがばらけて 429 に達しない
    (2026-09-06 発見・修正済み)。`clientIp()` は **接続元が Cloudflare の公開レンジのときだけ**
    `cf-connecting-ip` を採用する (`lib/net/cloudflareIps.ts`・Vercel 直叩きでの偽装は通さない)。レンジは
    https://www.cloudflare.com/ips-v4 / ips-v6 から貼り直す (変わっても従来挙動に退化するだけ・fail-safe)。
    修正後の確認 = 同一 IP から 60 秒に 61 回以上 `/api/handle/<存在しない handle>` を叩いて 429 が出ること。
  - Cloudflare origin 保護 (Cloudflare を通らずに Vercel へ直接つなぐ接続を断る) は 2 段:
    1. `vercel.json` の WAF route (host が `open-pay.jp` AND `cf-connecting-ip` ヘッダーが無い → deny)。
       ヘッダーの有無しか見ないので、`cf-connecting-ip` を自分で付ければ通る (2026-11-29 の外部の監査 M-03)。
    2. **合い言葉のヘッダー `x-openpay-origin-key` (2026-11-30 から)**: Cloudflare の変換ルール `origin-key`
       (ルール → リクエスト ヘッダー変換ルール・ホスト名 = `open-pay.jp`・静的に設定) が値を付け、Vercel の Firewall の
       規則 `M-03 require origin key` (Host = `open-pay.jp` AND Request Header `x-openpay-origin-key` が値と
       Does not equal → **Deny**) が値の一致を求める。「Does not equal」はヘッダーが無いときも当たる (実測)。
       - **値はこの repo・env・チャット・GitHub に書かない。** 置き場所は Cloudflare と Vercel の規則の中だけ。
         **どちらか一方の API の token でも、規則の中身として値を読める** (Cloudflare の Rulesets API・Vercel の Firewall
         の設定の読み取り)。token が漏れた疑いがあるときは、先にその token を失効させてから値を入れ替える (逆だと新しい
         値も読まれる)。Vercel の規則の「Log request headers」でこのヘッダーを選ばない (値が Vercel の記録に残る)。
         規則の編集画面には値が出るので、画面の共有やスクリーンショットに注意する。app はこのヘッダーを読まない。
       - **Sentry へ送らない仕組み**: 送信そのものを止めるのは app の側 (`lib/telemetryRedaction.ts` の
         `SECRET_HEADER_NAMES` と、送る header を残す一覧だけにする絞り込み)。Sentry の project の Additional Sensitive
         Fields の `origin-key` は、受け取った後に伏せる三段目。**このヘッダーを落とすのは 7b092b10 (2026-11-29) 以降の
         版だけ**。§4b でそれより前の版を本番に戻している間は、普通のアクセスでも値が Sentry へ送られうる (Skew Protection
         Threshold は古い画面から古いデプロイへの振り分けを止めるだけで、本番に戻した版には効かない)。**値の入れ替えは、
         本番が 7b092b10 以降の版に戻ってから行う** (それより前に入れ替えると、新しい値も送られる)。値を付け始める・
         入れ替える前に、Skew Protection Threshold を 7b092b10 以降の本番のデプロイに設定しておく。
       - **値の入れ替え**。**入れ替えの間も Vercel の規則は Deny のまま** (Log にすると、その間は合い言葉が無い・違う
         接続も通り、守りが開く)。下の「確認の 3 本」は、A = Cloudflare 経由 `https://open-pay.jp/api/discovery` → 200・
         B = origin 直接に `-H 'cf-connecting-ip: 203.0.113.9'` だけを付ける → 403 (第 1 段は通るので、403 なら第 2 段が
         当たっている)・C = B に `-H 'x-openpay-origin-key: wrong'` も付ける → 403。
         **手順 (ふだんも、漏れた疑いのときも同じ・違うのは④の待ち時間だけ)**:
         ① 新しい値を手元で作る (`openssl rand -hex 32`・このチャットとは別のターミナルで・`!` を付けない)。
            漏れた疑いのときは、先に漏れた経路を止める (token の失効など)。
         ② Vercel で 2 つを同時に Publish: Deny の規則の条件を **Is not any of・新旧の 2 つ** にする + **記録だけの規則**を
            足す (Host = `open-pay.jp` AND Request Header `x-openpay-origin-key` **Equals 新しい値** → **Log**・「Log request
            headers」は選ばない)。進む条件 = 確認の A・B・C が期待どおり + B の接続が Deny の規則の Traffic に記録される。
            違えば、Deny の規則を②の前の条件に戻し、記録の規則を消して **Publish** する (③に進まない)。
         ③ Cloudflare の変換ルールの値を新しい値にしてデプロイ。
            **確認の A が 403 になったら、すぐ Cloudflare の値を古い値に戻して A の 200 を取り戻す** (②の Vercel 側の新しい
            値か③の Cloudflare 側の値のどちらかの打ち間違い)。両方の値を見比べ、Vercel 側が違っていれば②の条件を直して
            Publish してから、③をやり直す。
         ④ 進む条件 = 確認の A が 200 で、**記録の規則 (Equals 新しい値) に普通のアクセスが数えられ始めた** (= Cloudflare が
            新しい値を送り、Vercel 側の新しい値とも合っている)。ふだんは、数えられ始めてから **15 分** 待つ (Cloudflare の
            反映の遅れた経路が古い値で通る間を残す)。漏れた疑いのときは**待たずに**進む。進むとき: Deny の規則の条件を
            **Does not equal・新しい値だけ** にし、記録の規則を消して Publish。
         ⑤ 確認の A・B・C。Rules の一覧で Deny の規則の条件の演算子が **Does not equal** (値が 1 つ) に戻っていることを、
            運営者が画面で見る (値を声に出したり貼ったりしない)。その後 30 分ほど Deny の規則の Traffic を User-Agent で
            見て、普通のアクセス (ブラウザ・監視の bot) が当たっていないかを見る。当たっていれば古い値を送る経路が残って
            いた。ふだんの入れ替えなら Deny の規則に古い値を一時的に戻し (Is not any of)、経路を直す。**漏れた疑いのときは
            古い値を戻さない** (漏れた値がまた有効になる)。新しい値だけを許したまま、その経路を直す。
         逆の順 (Cloudflare を先に変える・古い値を先に外す) は普通のアクセスが全部 403 になる。
    Vercel cron は `*.vercel.app` 宛てなので、どちらの段にも当たらない (Host の条件の外)。
    確認 = Cloudflare 経由の `https://open-pay.jp/api/discovery` → 200。origin 直接の
    `curl --resolve open-pay.jp:443:<vercel ip> https://open-pay.jp/api/discovery` → 403 (ヘッダーなし)・
    `-H 'cf-connecting-ip: 203.0.113.9'` を付けても 403・`-H 'x-openpay-origin-key: wrong'` も付けても 403。
    **初めて入れるとき (規則が無い状態から) だけ**、Vercel の規則を先に **Log** で入れ、Firewall の Traffic を規則で絞って
    (`/firewall/traffic/rule/<rule ID>?by=clientUserAgent`) 普通のアクセスが当たらないことを 30 分ほど見てから
    Deny にする (2026-11-30 は約 820 件/時で 0 件)。
    ロールバック = 1 は当該 route を revert して redeploy。2 は Vercel の規則を Rules の一覧で Deny → Log にして
    Publish (即時・redeploy 不要)。**2 を Log に戻すのは、守りを一時的に外す緊急の操作** (普通のアクセスが 403 に
    なったときなど)。戻したら原因を直して、なるべく早く Deny に戻す。

## 2. Deploy (user-manual)

Vercel CLI deploy は `feedback_vercel_cli_env_local.md` の方針で常に user-manual。
Claude Code の auto-mode は production deploy を block するため terminal で直接実行:

```bash
git push origin main
vercel --prod --yes
./scripts/predeploy-backup.sh --verify-after   # backup と現 .env.local が同一か検証
```

## 3. Post-deploy 検証

### 3.1 自動 smoke (production URL)

```bash
# Tip widget の HTTP smoke (10 件)
node scripts/smoke-tip-production.mjs

# 本番 env が active か (Sentry DSN bundle / Pimlico cron 実 active / API alive)
node scripts/verify-production-config.mjs

# 200 OK + 期待 path
curl -sI https://open-pay.jp/ja/pay?to=0x52d4901142e2B5680027da5EB47C86CB02a3cA81&token=usdc&amount=10 | head -1
curl -sI https://open-pay.jp/en/checkout | head -1
curl -sI https://open-pay.jp/ja/tip/0x52d4901142e2B5680027da5EB47C86CB02a3cA81?token=jpyc | head -1

# x402 paid route は 402 を返すこと
curl -s -o /dev/null -w '%{http_code}\n' https://open-pay.jp/api/paid/hello
```

**`verify-production-config.mjs` が 2 件未満 ✗ の場合** — operator が下記を Vercel/GH
secrets に設定済か再確認 (§11 参照):

- ✗ Sentry DSN → Vercel project env `NEXT_PUBLIC_SENTRY_DSN` + `SENTRY_DSN` (server)
- ✗ Pimlico balance cron skip → GitHub Actions secrets `PIMLICO_PAYMASTER_POLYGON`
  / `PIMLICO_PAYMASTER_BASE` / `PIMLICO_PAYMASTER_KAIA` (optional) / `ALERT_WEBHOOK_URL`

### 3.2 Sentry dashboard 目視 (3 項目)

| 項目 | 確認場所 | 期待 |
|---|---|---|
| `NEXT_PUBLIC_SENTRY_DSN` が production に設定済 | Vercel Project Settings → Environment Variables | DSN 値 set |
| Alert rule 存在 (error spike notification) | Sentry → Alerts | "Error frequency > threshold" rule active |
| Deploy 後 5 分の新規 error 数 | Sentry → Issues | 0 件 (新規 error 出現なし) |

#### Sentry Alert rule 仕様 (logger 経由のイベント名で発火条件を pin)

logger.warn / logger.error は Sentry の `event:` tag に msg を載せる
(`lib/logger.ts` の reportToSentry 経由)。以下を Sentry → Alerts → Create Alert
Rule で個別に設定する:

| Alert 名 | 条件 (filter) | 閾値 (発火) | 重大度 / 対処 |
|---|---|---|---|
| `scan.decode_error spike` | `event:"scan.decode_error"` | 10 events / 5 min | camera worker / video track が壊れた可能性 → /scan を一時的に hide 検討 |
| `scan.external_qr` | `event:"scan.external_qr"` | 20 events / 1 hour | フィッシング QR の流通可能性 → 警告 UI 文言の強化 + Slack 通知 |
| `scan.eip681_rejected` | `event:"scan.eip681_rejected"` | 5 events / 1 day | ethereum: URI の実需要 signal → Phase 2 検討入り |
| `scan.unrecognized_qr` | `event:"scan.unrecognized_qr"` | 30 events / 1 hour | 未知 QR が連発 → 別決済 system QR の誤読 / URL 仕様変更の可能性 |
| `market.rates.upstream_error` | `event:"market.rates.upstream_error"` | 5 events / 15 min | 取得元 (Coinbase `/v2/exchange-rates?currency=USDC`・lib/usdcJpyRate.ts) の outage または shape 変更 → LP / /create の MarketRates strip・動的 QR の円建て USDC 換算・履歴の円換算が unavailable。**Store の USDC 見積もり (lib/x402/storeUsdcRateProvider.ts) も同じ取得元で、取れないと 503 `fx_rate_unavailable` = USDC 購入が止まる** (2026-09-29 まで CoinGecko。鍵なしの simple/price が 403 になり切替) |
| 全体 error level spike | `level:error` | 任意 (既存) | 既存 generic alert を継続 |

注: `scan.before_hydrate` も logger には残してあるが、`useOrigin` の useEffect が
mount 直後 synchronously に origin を set するのに対し、handleScanned は camera
permission + decode を経て数百 ms 後にしか発火しない (race window 実質ゼロ)。
そのため alert rule の閾値を設定しても永久に発火せず、運用 noise になる。
発火した場合のみ「異常事象」として Issues 一覧で確認する運用とし、
alert rule は設置しない。

filter 構文の前提: `lib/logger.ts` の `reportToSentry` は `captureException` /
`captureMessage` 双方に `tags: { event: msg }` を set する (logger.test.ts で
保証)。よって Sentry の Alert Rule で `tags[event]:"scan.*"` または UI 上では
`event:"…"` で filter 可能。

上の表 (scan.* / market.rates) は Dashboard で手で作る rule。money-path (relay / x402 /
Store / license / モバイル注文 / billing) と支払いフォームの rule は
`scripts/setup-sentry-alerts.mjs` の `RULES` が正本 (§10.6・§11.3)。閾値は Sentry の
「N 回より多い」の N で、money-path は 0 (= 1 件目で通知)。environment は `mainnet` だけ
(手元の event は `local-<network>`・`lib/sentryEnvironment.ts`)。

**対象外 (server から見えない)**: お店がガス代を肩代わりして送るときのガス用ウォレットは鍵も
残高もお店の端末のブラウザ (localStorage) にあり、OpenPay のサーバは鍵もガスも持たない
(§17.4)。server 側の Sentry rule では監視できないので、残り回数の目安は画面で出す。

### 3.3 iOS Safari 実機 QA (emulation 不能パート)

playwright mobile-safari emulation で再現しない iOS 固有 quirk があるため、
**実 iPhone Safari で以下を目視**:

1. `https://open-pay.jp/ja` を Safari で開く
2. 「Tip widget (クリエイター)」タブをタップ
3. 受取アドレス欄に `vitalik.eth` を入力
4. **確認**: 「✓ vitalik.eth → 0xd8dA...6045」が表示され、**画面右端を突き抜けない**
5. ページ全体を左右にスワイプ → 横スクロールが発生しないこと

iOS Safari は `font-family` 切替時に親の `word-break` 継承が不安定で、emulation
(playwright WebKit) では再現しないことが LARP audit で確認済 (commit `74647fe` 参照)。

### 3.4 /scan (Pre-connect PWA, alpha) の実機 QA

playwright で emulation 不能な carbon 部分:

1. `https://open-pay.jp/ja/scan` を iPhone Safari で開く
2. WalletConnect で wallet を接続 → 緑 dot + shortAddress 表示
3. Safari 共有メニュー → 「ホーム画面に追加」 → home から PWA を再起動
4. PWA 内で `/ja/scan` が `display-mode: standalone` で開く (install hint が消える)
5. `Start camera` をタップ → camera permission 許可 → live preview が出る
6. 別端末で店舗 QR を表示 → スキャン → `/ja/pay?...` へ即遷移 + wallet 接続継続
7. (Android Chrome の場合) `beforeinstallprompt` → 「ホーム画面にインストール」が出る
8. 外部 origin の QR (例: 任意のサイトの URL) を読んで「OpenPay 以外」banner が出ること

計測:
- `scan.deeplink` (kind=pay/tip/checkout) breadcrumb 件数 / 週 ≥ 10
- `scan.camera_denied` 率 < 30%
- `scan.external_qr` / `scan.eip681_rejected` / `scan.unrecognized_qr` の異常値監視

### 3.5 LocaleSwitcher の手動回帰

各ページで「日本語 / English」ボタンを切替えて URL + 表示変化を目視:

| Page | URL | 期待 |
|---|---|---|
| `/ja/pay?to=0x...&amount=10` | English ボタン | `/en/pay?to=...&amount=10` query 維持、`Connect a wallet` 表示 |
| `/en/checkout?items=Coffee:2:5.00` | 日本語 ボタン | `/ja/checkout?items=...` 維持、`合計 10 USDC` 表示 |
| `/ja/tip/0x...?name=...` | English ボタン | `/en/tip/...?name=...` 維持、name 表示維持 |
| `/ja/scan` | English ボタン | `/en/scan` 維持、`Scan to pay` 表示 |

## 4. Rollback

問題発生時の復旧 path (検証済、`fatal: revert failed` の `.git/sequencer` 残留に注意):

### 4a. Git revert (推奨、commit history 残る)

```bash
git revert --abort 2>/dev/null     # 中断状態あれば clean
rm -rf .git/sequencer 2>/dev/null
git revert --no-edit <bad-commit>..HEAD
# rollback 検証 (production deploy 前に必ず local で):
rm -rf .next                       # stale type cache を消す (revert 後の typecheck が誤判定する)
npm run typecheck && npm run build # rollback 後の state が green か確認
git push origin main
# Vercel が auto deploy → 復旧
```

### 4b. Vercel dashboard (最速)

Vercel Dashboard → Deployments → 直前の安定 deployment → "Promote to Production"

### 4c. Skew Protection Threshold の設定のしかた (各節の「Threshold を設定する」)

Threshold より前に作ったデプロイには、古い画面からの要求が振り分けられなくなる。設定の変更なので user の承認を得てから行う。

- **dashboard** (Vercel の文書「Custom Skew Protection Threshold」の手順): Deployments → 境界にするデプロイ → Visit の近くのメニュー →
  Skew Protection Threshold → Set。
- **メニューに項目が無いとき** (2026-12-23 は無かった) は API: project の更新 (`PATCH /v9/projects/<project>`) に
  `skewProtectionBoundaryAt` = 境界にするデプロイの作成時刻 (ミリ秒・deployment の `createdAt`) を渡す。
- **確かめ方**: 送る前に、commit・`createdAt`・渡す値の 3 つを見比べる。応答に `skewProtectionBoundaryAt` があれば、その値も照合する。
  Vercel の MCP の `get_project` には値が出ず (2026-12-30)、`updatedAt` が進んだだけでは、値が正しいことまでは分からない。

## 5. 既知の前提 (deploy 前に確認)

- `NEXT_PUBLIC_NETWORK_ENV` = `mainnet` (Vercel production)
- `NEXT_PUBLIC_PIMLICO_API_KEY` 設定済 + balance 残あり
- `NEXT_PUBLIC_FEE_RECEIVER_ADDRESS` 設定済 (mainnet 必須)。案A で JPYC sponsorship のガス代 reimbursement 送り先として使用。未設定だと 0x...dEaD に永久消失し運営赤字 (build で throw)
- JPYC v3 contract `0xE7C3...3c29` が 4 chain (Polygon/Sepolia/Avalanche Fuji/Amoy) で alive
- Sentry breadcrumb は wallet address を含み得るため `sendDefaultPii: false` を維持

## 6. 監視ダッシュボード

| 用途 | URL / location |
|---|---|
| Vercel deployment logs | https://vercel.com/cipherwebllc/openpay |
| Sentry errors | (Sentry org dashboard) |
| Vercel Analytics (pageviews) | Vercel Project → Analytics tab |
| Pimlico balance | (Pimlico dashboard、低残のとき alert を別途設定) |

## 7. Known Vulnerabilities (accepted risk)

`npm audit --omit=dev` で検出される脆弱性のうち、**upstream fix が無く** OpenPay
側で直接対処不能 / 影響が限定的なものを accepted risk として明示。deploy 前に
本項を確認し、新規追加・状況変化があれば update。

対象はルートと、独自の package-lock を持つ配布用のパッケージ (`packages/x402-mcp`・利用者の手元でウォレットの鍵を扱う) の本番依存
(`scripts/audit-gate.mjs` の `PUBLISHED_PACKAGE_DIRS`・2026-11-25 から)。受容の一覧は共用し、どこの依存かは `packages/x402-mcp:<名前>` と出る。

### 7.1 ✅ RESOLVED: `js-cookie` (GHSA-qjx8-664m-686j)

**2026-05-24 確認**: `npm audit` で no longer detected。`package.json` overrides で
`js-cookie>=3.0.7` を強制 (詳細は `docs/SUPPLY_CHAIN_RISKS.md`)、上流 upstream の
`@segment/analytics-next` が `js-cookie>=3.0.6` を採用したことで自然解消。
`scripts/audit-gate.mjs` の allowlist からも削除済。以下は歴史的記録。



**Evidence-verified facts** (2026-05-22 時点、`npm audit --omit=dev --json` で確認済):

- **Root advisory**: [GHSA-qjx8-664m-686j](https://github.com/advisories/GHSA-qjx8-664m-686j)
  — "JavaScript Cookie: Per-instance prototype hijack in `assign()` enables cookie-attribute injection"
- **Root package**: `js-cookie@3.0.1`、affected range `<= 3.0.5`
- **Propagation chain** (`npm ls js-cookie` で確認):
  ```
  @account-kit/smart-contracts@4.88.2  ← lib/smartAccount/mav2.ts で import
    └─ @account-kit/infra@4.88.2
      └─ @account-kit/logging@4.88.2
        └─ @segment/analytics-next@1.74.0
          └─ js-cookie@3.0.1                  ← 脆弱性の root
  ```
- npm audit は chain 上の 5 package すべてに HIGH severity を伝搬させて報告するが、
  **underlying vulnerability は 1 件** (js-cookie)
- `fixAvailable: false` (@segment/analytics-next が js-cookie@3.0.1 を peg しているため)

**Exploit mechanism** (advisory 記載):
- `js-cookie` の `assign()` は per-instance prototype を共有する設計のため、
  cookie attribute (Path, Domain, etc.) に攻撃者制御の値を注入できると、
  以降の同一 instance の cookie write にその attribute が漏れる
- 攻撃成立条件: **攻撃者が Segment Analytics の cookie write path に任意 value を流し込めること**

**Reachability assessment for OpenPay** (= 推測ではなく code 上の constraints):
- `@account-kit/smart-contracts` の `createModularAccountV2` は wallet 構築時に
  EOA address + chainId + factory 設定を受け取るのみ (lib/smartAccount/mav2.ts)
- Alchemy SDK が internal で Segment Analytics を init する場合、event payload は
  Alchemy 側で wallet creation context (固定 schema) を組み立てる
- OpenPay から **任意 string を Segment.track / identify に流し込む API は無い**
  → 攻撃者が cookie attribute に injection するのに必要な input chain が存在しない
- **ただし完全な非到達性は保証できず** — Alchemy SDK 内部実装が将来 user-controlled
  field (例: wallet label) を analytics に渡し始めた場合、reachable に転じうる

結論: **現時点の使用範囲で practical exploitability は低**いが、上記前提が
将来変わる可能性は残存。Sentry に @account-kit / Alchemy 関連の異常 error が
連続発生 (= SDK 内部挙動変化の signal) したら即 reassess。

### 7.2 MODERATE: `postcss` (GHSA-qx2v-qp2m-jg93)

**Root advisory**: [GHSA-qx2v-qp2m-jg93](https://github.com/advisories/GHSA-qx2v-qp2m-jg93)
— "PostCSS has XSS via Unescaped `</style>` in its CSS Stringify Output"

**Propagation chain** (`npm ls postcss --omit=dev` で確認):
```
next@15.5.18 → postcss@8.4.31  ← affected (脆弱性 fix は postcss>=8.5.10)
```

**Exploit mechanism**: postcss の CSS stringify が `</style>` を escape せず、
attacker-controlled CSS が runtime に出力されると HTML context へ抜けて XSS。

**Reachability for OpenPay**:
- postcss は Next.js の Tailwind / CSS build pipeline 内で**ビルド時にのみ**動作
- CSS の入力は OpenPay 自身のソース (`app/*`, `components/*`, Tailwind config) のみ
- ユーザ入力が postcss に流れる経路は無く、stringify 出力は静的 `_next/static/css`
  に書き出され、ランタイムでブラウザは生成済 CSS を読み込むだけ
- XSS の attacker-controlled input chain は構造的に存在しない

**Reassess triggers**:
- Next.js が postcss>=8.5.10 に bump → 即 `npm install`
- runtime CSS-in-JS / ユーザ入力 CSS を受ける機能を OpenPay 側に追加
- GHSA-qx2v-qp2m-jg93 に build-time exploit PoC 公開

### 7.3 MODERATE: `uuid` (GHSA-w5hq-g745-h8pq)

**Root advisory**: [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq)
— "uuid: Missing buffer bounds check in v3/v5/v6 when buf is provided"

**Propagation chain**:
```
@metamask/utils → uuid@9.0.1     ← affected (脆弱性 fix は uuid>=11.1.1)
jayson → uuid@8.3.2              ← affected
(他 transitive 経路あり、root は同一)
```

**Exploit mechanism**: `uuid.v3(name, namespace, buf)` / v5 / v6 を `buf` 引数付き
で呼んだ時に bounds check 漏れ、out-of-bounds 書き込み。

**Reachability for OpenPay**:
- OpenPay 直接の uuid 呼び出しは無し (`grep -r uuid app/ components/ lib/ hooks/` で空)
- transitive (@metamask/utils 等) は内部で `uuid.v4()` (random、buf 引数なし) を使う
- buf 引数を取る v3/v5/v6 経路は依存ツリー上で reachable でない

**Reassess triggers**:
- @metamask/utils が uuid>=11.1.1 に bump
- OpenPay が uuid を direct dependency 化
- GHSA-w5hq-g745-h8pq に v4 API を含む拡張 advisory 出現

### 7.4 ✅ RESOLVED: `ws` (GHSA-58qx-3vcg-4xpx)

**2026-05-24 確認**: `npm audit` で no longer detected。`package.json` overrides で
`ws>=8.21.0` を強制 (詳細は `docs/SUPPLY_CHAIN_RISKS.md`)、viem 側も後続版で
ws を bump。`scripts/audit-gate.mjs` の allowlist からも削除済。以下は歴史的記録。



**Root advisory**: [GHSA-58qx-3vcg-4xpx](https://github.com/advisories/GHSA-58qx-3vcg-4xpx)
— "ws: Uninitialized memory disclosure"

**Propagation chain**:
```
viem@2.50.3 → ws@8.18.0  ← affected (脆弱性 fix は ws>=8.20.1)
```

**Exploit mechanism**: ws を **server** として permessage-deflate 拡張で動作させた
時の特定 frame 処理で uninitialized memory が response に紛れて leak。

**Reachability for OpenPay**:
- OpenPay の ws は viem の RPC websocket **client** (Pimlico / Alchemy RPC 接続)
  として動作
- server mode は本 codebase で一切利用しない
- client 側にはこの脆弱性は影響しない (CVE 範囲外)

**Reassess triggers**:
- viem が ws>=8.20.1 に bump
- OpenPay が ws を server mode で利用する機能を追加 (= webhook server 等)
- GHSA-58qx-3vcg-4xpx に client-side exploit PoC 公開

### 7.5 ✅ RESOLVED: `ws` (GHSA-96hv-2xvq-fx4p)

**2026-10-06 解消**: advisory が 2026-07-13 に更新され、8.21.0 以上が patched になった。現在入っている ws は 7.5.13・8.21.0・8.21.1 だけで、
すべて patched の範囲 (7.5.11+ / 8.21.0+) = `npm audit` で no longer detected。`scripts/audit-gate.mjs` の allowlist からも削除済。以下は歴史的記録。

**Root advisory**: [GHSA-96hv-2xvq-fx4p](https://github.com/advisories/GHSA-96hv-2xvq-fx4p)
— "ws: Memory exhaustion DoS from tiny fragments and data chunks"
（§7.4 の旧 ws advisory GHSA-58qx・RESOLVED とは**別物**。2026-06 時点で **upstream に
修正版が無く**、最新 8.21.0 も影響範囲のため override での upgrade では解消できない。）

**Propagation chain**:
```
@reown/appkit / @walletconnect/* / viem → ws (websocket client)
```

**Exploit mechanism**: ws を **server** として動作させた時、攻撃者が極小 fragment /
data chunk を大量送信してメモリを枯渇させる DoS。

**Reachability for OpenPay**:
- OpenPay の ws は WalletConnect リレー / RPC subscription の websocket **client**
- server mode は本 codebase で一切起動しない → DoS の攻撃面が存在しない
- 修正版が無いため accepted risk (client 用途・低到達性) として gate を通す

**Reassess triggers**:
- ws が本 advisory の patched 版をリリース (8.21.0 超で fix 済) → override で bump し allowlist 削除
- OpenPay が ws を server mode で利用する機能を追加 (webhook server 等)
- GHSA-96hv-2xvq-fx4p に client-side exploit PoC 公開

### 7.6 ✅ RESOLVED: `@opentelemetry/core` (GHSA-8988-4f7v-96qf)

**2026-07-22 解消**: `npm update @sentry/nextjs` (→10.53.2+) が patched
`@opentelemetry/core >=2.8.0` を採用し `npm audit` で no longer detected。
Reassess triggers の 1 項目目どおりの自然解消。`scripts/audit-gate.mjs` の
allowlist からも削除済。以下は歴史的記録。

**Root advisory**: [GHSA-8988-4f7v-96qf](https://github.com/advisories/GHSA-8988-4f7v-96qf)
— "OpenTelemetry Core: Unbounded memory allocation in W3C Baggage propagation"

**Propagation chain**:
```
@sentry/nextjs → @sentry/node → @opentelemetry/instrumentation-http → @opentelemetry/core (<2.8.0)
```

**Exploit mechanism**: 信頼できない W3C Baggage ヘッダを大量処理した際の非有界
メモリ確保 (DoS)。

**Reachability for OpenPay**:
- @opentelemetry/core は @sentry/nextjs (サーバ側エラー/トレース計測) の transitive dep
- OpenPay は外部からの Baggage 伝播を計測対象にしておらず (Sentry 既定計装のみ)、
  攻撃者制御の Baggage が core に流れる実運用経路はない
- clean な単独修正は @sentry/opentelemetry チェーンの広範な再解決 (≈90 package churn) を
  要し、MODERATE・低到達性に対しリスク不相応 → accepted risk

**Reassess triggers**:
- @sentry/nextjs が patched @opentelemetry/core (>=2.8.0) を含む版へ更新 → npm update で解消し allowlist 削除
- OpenPay が外部 W3C Baggage ヘッダを計測/伝播する機能を追加
- GHSA-8988-4f7v-96qf に高到達性の exploit PoC 公開

### 7.8 ✅ RESOLVED: `sharp` (GHSA-f88m-g3jw-g9cj)

**2026-10-06 解消**: next 15.5.25 が optional の sharp を `^0.34.3 || ^0.35.4` に広げ、sharp 0.35.4 (patched 0.35.0+) にそろった
(devDependencies の sharp も `^0.35.4`) = `npm audit` で no longer detected。Reassess triggers の 1 項目目どおりの自然解消。
`scripts/audit-gate.mjs` の allowlist からも削除済。以下は歴史的記録。

**Root advisory**: [GHSA-f88m-g3jw-g9cj](https://github.com/advisories/GHSA-f88m-g3jw-g9cj)
— "sharp inherited vulnerabilities in libvips" (CVE-2026-33327 / 33328 / 35590 / 35591、
sharp <0.35.0)

**Propagation chain**:
```
next (optionalDependencies sharp ^0.34.3) → sharp → libvips
```

**Exploit mechanism**: libvips による**不正な画像ファイルの解析**時に trigger する
メモリ安全性の脆弱性群。攻撃者が細工画像を sharp に処理させる経路が必要。

**Reachability for OpenPay**:
- sharp は next/image の画像最適化ランタイムとしてのみ動作
- `next.config.mjs` に `images.remotePatterns` / `domains` が**無い**ため、next/image は
  外部 URL 画像を最適化できない = sharp が処理するのは**リポ内静的アセット**
  (トークン/チェーンロゴ・LP 画像) のみで、攻撃者制御の画像が libvips に到達する経路が無い
- ユーザ提供のアバター等は素の `<img>` 直リンクで描画し sharp を通らない
- 修正版 sharp 0.35 は next の `^0.34` range 外。native module の override は
  到達性ゼロの脆弱性に対しリスク不相応 → next 側の bump 待ち accepted risk

**Reassess triggers**:
- next が sharp>=0.35 を含む版へ更新 → npm update で解消し allowlist 削除
- `next.config.mjs` に `images.remotePatterns` / `domains` 等の remote 画像最適化を導入
  (**到達性が変わるため導入 PR で即再評価**)
- GHSA-f88m-g3jw-g9cj に next/image 経由の exploit PoC 公開

### 7.9 HIGH: `postcss` (GHSA-6g55-p6wh-862q)

**Root advisory**: [GHSA-6g55-p6wh-862q](https://github.com/advisories/GHSA-6g55-p6wh-862q)
— "PostCSS: Arbitrary file read and information disclosure via attacker-controlled
sourceMappingURL in CSS comments" (postcss <=8.5.11)

**Propagation chain**:
```
next (exact pin postcss 8.4.31) → postcss
※ root の postcss は 8.5.15 で修正済み。next 内包 copy のみ該当。
```

**Exploit mechanism**: 攻撃者が書いた CSS コメント内の `sourceMappingURL` を postcss が
処理した際、**ビルドマシン上で**任意ファイル読取・情報漏えいが起きる。

**Reachability for OpenPay**: §7.2 (GHSA-qx2v) と同一 —
- postcss は build pipeline 内でビルド時にのみ動作し、入力は OpenPay 自身のソースのみ
- 第三者由来の CSS が postcss に流れる経路が存在しない (テーマ入稿等の機能なし)
- next 内包 copy は exact pin のため単独更新不可。override はビルド基盤への介入で
  到達性ゼロの脆弱性にはリスク不相応 → next 側の bump 待ち accepted risk (user 裁定 2026-07-24)

**Reassess triggers**:
- next が postcss>=8.5.12 を内包する版へ更新 → npm update で解消し allowlist 削除
- 第三者由来の CSS を build/postcss で処理する機能を追加 (**導入 PR で即再評価**)
- build-time 以外の exploit 経路の報告

**同族の追加 (2026-08-04)**: [GHSA-fxqj-rqcc-2cmp](https://github.com/advisories/GHSA-fxqj-rqcc-2cmp) (GHSA-6g55 の不完全修正・`from`
未指定時に sourceMappingURL で任意の .map を読む・MODERATE) も同一の到達性判断で accepted (`scripts/audit-gate.mjs` に記録済み・
本表への記載漏れを 2026-10-06 に補完)。

### 7.10 HIGH: `postcss` (GHSA-r28c-9q8g-f849)

**Root advisory**: [GHSA-r28c-9q8g-f849](https://github.com/advisories/GHSA-r28c-9q8g-f849)
— "PostCSS: Path Traversal in Previous Source Map Auto-Loading (sourceMappingURL)
leads to Arbitrary .map File Disclosure" (postcss <=8.5.17)

**Propagation chain**:
```
next (exact pin postcss 8.4.31) → postcss
※ root の postcss は 8.5.23 へ更新済み (本 wave で 8.5.15→8.5.23)。next 内包 copy のみ該当。
```

**Exploit mechanism**: §7.9 (GHSA-6g55) と同族の sourceMappingURL 系。攻撃者が
制御する CSS の `sourceMappingURL` にパストラバーサルを仕込むと、postcss の
previous source map 自動読込が**ビルドマシン上の**任意 .map ファイルを開示する。

**Reachability for OpenPay**: §7.2 / §7.9 と同一 —
- postcss は build pipeline 内でビルド時にのみ動作し、入力は OpenPay 自身のソースのみ
- 第三者由来の CSS が postcss に流れる経路が存在しない (テーマ入稿等の機能なし)
- next 内包 copy は exact pin のため単独更新不可。override はビルド基盤への介入で
  到達性ゼロの脆弱性にはリスク不相応 → next 側の bump 待ち accepted risk (user 裁定 2026-07-25)

**Reassess triggers**:
- next が postcss>=8.5.18 を内包する版へ更新 → npm update で解消し allowlist 削除
- 第三者由来の CSS を build/postcss で処理する機能を追加 (**導入 PR で即再評価**)
- build-time 以外の exploit 経路の報告

### 7.11 Dependabot dev-scope 方針 (2026-08-01)

audit-gate は `npm audit --omit=dev` = **本番依存のみ**を gate する。Dependabot は
devDependencies も報告するため、本番 gate 外の dev advisory はここに裁定を記録し、
GitHub 上の alert は本節を根拠に dismiss してよい。

- ✅ **RESOLVED (2026-10-11): vitest / vite / esbuild / tinypool 系** — vitest 2.1.9 → 5.0.3・
  @vitest/coverage-v8 → 5.0.3・@vitejs/plugin-react → 5.2.0・vite 5.4.21 → 7.3.6 (vitest 5 では vite が peer。
  `.npmrc` の `legacy-peer-deps=true` では自動で入らないため devDependencies に明示)・esbuild 0.21.5 → 0.28.2
  (推移的) に更新し、以下はすべて lockfile から消えた。root の `npm audit` は 61 → 55 件 (critical 2 → 0・
  high 9 → 8・moderate 37 → 34)、`--omit=dev` (audit-gate の対象) は 46 件のまま。本番依存にも入る推移的な
  パッケージで版が動いたのは、既存の range 内の 2 つだけ (es-module-lexer 2.3.1 → 2.3.2・
  @jridgewell/sourcemap-codec 1.5.5 → 1.6.0)。
  - tinypool CRITICAL ×2 (GHSA-5gmw-xhrv-c9v3 / GHSA-85c8-ppgw-ccpr): vitest 2 の依存。vitest 5 は使わない
  - vitest CRITICAL (GHSA-5xrq-8626-4rwp・UI server): 旧裁定は「@vitest/ui 未導入で攻撃面なし → accepted」
  - vitest / @vitest/mocker MODERATE (GHSA-82fw-gwwq-j7x9): `<4.1.11` が対象
  - vite HIGH/MODERATE (GHSA-fx2h-pf6j-xcff / GHSA-4w7w-66w2-5vf9 / GHSA-v6wh-96g9-6wx3・dev server 経路):
    旧裁定は「dev server は localhost 非公開・Windows 固有条件なし → accepted」。7.3.6 は修正済み (7.3.5+)
  - esbuild MODERATE (GHSA-67mh-4wv8-2f99・dev server cross-origin read): `<=0.24.2` が対象

  移行は 2 PR (先に vitest 2 / 5 の両方で通る形へ test と CI の判定を直し、次に版を上げた)。
  ロールバックは版を上げた PR の revert (lockfile ごと戻る・`npm ci` で復元)。
  vitest 5 で変わった既定のうち `clearMocks` は vitest.config.ts に理由つきで明示してある。
- **parse5 HIGH (GHSA-wp8c-jm64-5g84・`>=7.0.0 <8.1.1`)**: accepted (2026-12-30)。不正な文字の組み合わせを含む HTML の解析で例外が出て
  プロセスが落ちる DoS。入っているのは jsdom 25.0.1 → parse5 7.3.0 だけで、jsdom は vitest の環境としてしか使わない。解析するのは
  test が書いた HTML か、test の中でアプリが作った HTML で、外部入力は届かず、本番の依存 (`npm audit --omit=dev`) にも出ない。最悪でも手元か CI の test が
  落ちるだけ。修正版は parse5 8.1.1 = jsdom の major の更新が要るので、jsdom を上げるときに一緒に解消する。
- **js-yaml / fast-uri / @babel/core / postcss(root 直依存分)**: 2026-08-01 に
  semver 内で修正版へ更新済み (js-yaml 4.3.1 / fast-uri 3.1.5 / @babel/core 7.29.7 /
  postcss 8.5.25。next 内包 postcss は §7.2/7.9/7.10 の受容が継続)。
- **x402-mcp (公開パッケージ)**: @modelcontextprotocol/sdk 1.32.0 (GHSA-6qxp-vccf-f47h は
  1.31.0 で修正・宣言 range も `^1.32.0`) と SDK 経由の推移依存 (hono 4.13.12 / fast-uri 3.1.8 /
  ip-address 10.7.3 / qs 6.16.0 / proxy-addr 2.0.8) へ更新済み (2026-10-11・root の devDependency
  の SDK も同じ版)。stdio transport 運用で HTTP 系 (express / hono) は実行経路に乗らないため
  旧版でも実害経路は薄いが、公開物のため更新を優先した。**openpay-x402-mcp 0.20.0 として 2026-10-19 に publish 済み** (公開 tarball と main の pack が一致)。

### 7.12 MODERATE / HIGH: `decode-uri-component` (GHSA-vcc3-ghjq-m6fr・GHSA-qr28-fpjm-wq7f)

**Root advisory**: [GHSA-vcc3-ghjq-m6fr](https://github.com/advisories/GHSA-vcc3-ghjq-m6fr)
— "decode-uri-component: Denial of service via exponential decoding of malformed
percent-encoded input" (decode-uri-component <=0.4.2・修正版 0.5.0)

**Propagation chain**:
```
wagmi → @wagmi/connectors → @walletconnect/ethereum-provider@2.21.1 (exact pin)
  → @walletconnect/utils@2.21.1 → query-string@7.1.3 → decode-uri-component@0.2.2
```

**Exploit mechanism**: 不正な percent-encoding を含む入力のデコードが指数時間になり、
呼び出したプロセスの CPU を枯渇させる DoS。

**Reachability for OpenPay**: クライアントのみ —
- server 側 (app/api・lib) に @walletconnect / query-string / decode-uri-component の
  import はゼロ (grep 確認 2026-09-01)。WalletConnect の URI 解析として**ブラウザ内で
  のみ**動作する
- 最悪ケースは「細工された wc: URI を処理したユーザ自身のタブが固まる」= 資金・
  サーバへの影響なし (§7.5 ws client-only DoS と同型の判断)
- 修正版 0.5.0 は ESM 専用で、CJS の query-string@7 が `require` で読むため override は
  ウォレット接続導線を壊すリスク。@walletconnect/ethereum-provider@2.24.0 (query-string
  撤去済) への override は接続スタック 3 minor 一括差し替えで moderate/client-only には
  リスク不相応 → wagmi/connectors 側の bump 待ち accepted risk (user 裁定 2026-09-01)

**Reassess triggers**:
- @wagmi/connectors が @walletconnect/ethereum-provider>=2.24.0 を pin する版へ更新
  → npm update で解消し allowlist 削除
- server 側コードに WalletConnect URI / query-string 解析を追加 (**導入 PR で即再評価**)
- 本 advisory にタブのフリーズを超える exploit 経路 (RCE 等) の報告

**追加 (2026-10-30): HIGH [GHSA-qr28-fpjm-wq7f](https://github.com/advisories/GHSA-qr28-fpjm-wq7f)**
— "decode-uri-component vulnerable to denial of service via quadratic replacement of
percent-encoded runs" (decode-uri-component <=0.5.0・修正版 0.5.1・2026-10-29 公開)。
- 同じパッケージ・同じ伝播経路 (上の chain の decode-uri-component@0.2.2) で、攻撃の型も同じ
  (細工された percent-encoding で CPU を枯渇させる DoS)。到達性も上と同じでクライアントのみ
- 修正版 0.5.1 (2026-10-23) も ESM 専用で、CJS の query-string@7 を壊すため override 不可
- wagmi 2 系の最新 @wagmi/connectors@6.2.0 も @walletconnect/ethereum-provider@2.21.1 固定
  (2026-10-30 確認・connectors の最新 8.x は wagmi 3 系)。解消は wagmi/connectors の bump か
  wagmi 3 系への移行 → accepted risk (user 裁定 2026-10-30)。Reassess triggers は上と同じ
  (wagmi 3 系への移行も解消の契機に含める)

### 7.13 MODERATE: `stream-json` (GHSA-528h-pc64-c93x)

**Root advisory**: [GHSA-528h-pc64-c93x](https://github.com/advisories/GHSA-528h-pc64-c93x)
— "stream-json: path filters recompute the full path on every token (quadratic in
nesting depth)" (stream-json <=3.4.0・修正版 3.5.0 = major・CVE-2026-71429)

**Propagation chain** (すべて optional 依存):
```
wagmi → @wagmi/connectors@6.2.0 → @walletconnect/ethereum-provider@2.21.1
  → @reown/appkit@1.7.8 (optional) → @reown/appkit-utils@1.7.8
  → @solana/web3.js@1.98.4 (optional) → jayson@4.3.0 → stream-json@1.9.1 (optional)
```

**Exploit mechanism**: path filter (`pick` / `ignore` / `filter` / `replace`) が token ごとに
ネスト stack から path 文字列を再構築するため深いネストの JSON で O(D²) となり、
数百 KB の入力で event loop が数秒〜数分止まる DoS。

**Reachability for OpenPay**: ゼロ —
- OpenPay は EVM のみで Solana adapter を構成しない。app/api・lib・hooks・components・
  packages・scripts に @solana / jayson / stream-json の import はゼロ (grep 確認 2026-09-04)
- 仮に @solana/web3.js が読まれても、jayson が stream-json を使うのは TCP/TLS
  トランスポート (`lib/server/tcp.js`・`tls.js`・`client/tcp.js`・`tls.js`) の
  `StreamValues` パーサだけで、脆弱経路の path filter は呼ばれない。OpenPay は jayson の
  TCP/TLS server も起動しない
- 修正版 3.5.0 は major で、jayson@latest (4.3.0) も `^1.9.1` を pin するため in-range の
  fix が無い。override は到達しないコードのために依存 API を跨ぐリスクとなり不相応
  → jayson / @solana 側の bump 待ち accepted risk (user 裁定 2026-09-04)

**Reassess triggers**:
- jayson が stream-json>=3.5.0 を pin する版へ更新 → npm update で解消し allowlist 削除
- OpenPay に Solana adapter / jayson の TCP・TLS トランスポートを導入 (**導入 PR で即再評価**)
- stream-json の Parser / StreamValues 本体 (path filter 以外) に同種の DoS 報告

**2026-10-06 追加 (同じ stream-json@1.9.1・同じく accepted risk)**:
- [GHSA-hqr4-qq8f-hg3x](https://github.com/advisories/GHSA-hqr4-qq8f-hg3x) (JSONC の parser / verifier がコメントを chunk ごとに再走査・<=3.5.0) と
  [GHSA-mjw6-4jj6-33hc](https://github.com/advisories/GHSA-mjw6-4jj6-33hc) (Assembler の prototype pollution・<3.6.0)。修正版はどちらも 3.6.0 (major)
- 依存の経路は現在 `@account-kit/smart-contracts@4.88.3 → @account-kit/infra → alchemy-sdk@3.6.5 → @solana/web3.js@1.99.0 → jayson@4.3.0 → stream-json@1.9.1`
- 再評価 (上の 3 つ目の trigger に該当したため): 自前コードに @solana / jayson / stream-json の import はゼロ、next build の出力 (.next/static・.next/server) にも
  jayson / stream-json は入っていない。jayson が使うのは `lib/utils.js` の parseStream (StreamValues + Verifier) だけで、JSON-RPC の TCP/TLS 受信専用。
  OpenPay は jayson の TCP/TLS を使わない → 外部入力が Assembler に届く経路が無い。JSONC の部品は 1.9.1 に存在しない
- 同時に [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q) (source-map-js・HIGH) は in-range の 1.2.2 へ lockfile 更新で解消 (allowlist 追加なし)

### 7.15 HIGH: `zod` (GHSA-mrhx-c7xc-m3w5)・同時に undici を更新 (2026-10-24)

**Root advisory**: [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
— 配列のスキーマの検証で、失敗した要素ごとの issue を上限なく溜めてメモリを使い切る (zod <4.6.6・修正は 4.6.6 以降だけ)

**Propagation chain**:
```
@aa-sdk/core@4.88.3・@account-kit/infra@4.88.3・viem → abitype・wagmi → … → zod@3.25.76
@reown/appkit-wallet@1.7.8 → zod@3.22.4 (exact pin)
devDependencies: @modelcontextprotocol/sdk@1.32.0・@x402/core@2.17.0 → zod@3.25.76
porto@0.2.35 → zod 4 (範囲 ^4.1.5) は 4.3.6 → 4.6.7 へ lockfile 更新で解消
```

**Reachability for OpenPay**: サーバーで外部入力に届かない —
- app/api・lib・hooks・components に zod の import はゼロ
- next build の出力で zod 本体を含む server chunk は 1 つだけで、読むのは `[handle]`・`pay`・`checkout`・`tip` のページの SSR
  (ウォレット接続・スマートアカウントの依存が内部で使う検証)。app/api の route は 1 つも読まない
  → 攻撃者が大きな配列を zod に渡すサーバーの経路が無い
- ブラウザでも検証するのは依存の内部の値で、最悪でも利用者自身のタブが重くなるだけ (§7.12 と同型)
- 3.x に修正版が無く、zod 3 を使う依存を zod 4 へ override すると API が変わって壊れる
  → 依存側が zod>=4.6.6 へ移るのを待つ accepted risk (2026-10-24・PR の merge で user が承認)

**Reassess triggers**:
- zod 3 を使う依存が zod>=4.6.6 へ移った版を出す → 更新して allowlist を見直す
- app/api やサーバーの処理で外部入力の検証に zod を使う変更 (**その PR で即再評価**)
- zod 3.x の通常の parse で同種のメモリ枯渇が起きる具体的な報告

**同時に解消 (allowlist 追加なし)**: undici を 6.28.1 → 6.29.1 に更新。
[GHSA-xjj6-f33q-929c](https://github.com/advisories/GHSA-xjj6-f33q-929c) (HIGH: content-encoding が 5 つを超える応答の後で接続を閉じられると Node のプロセスが落ちる) と
[GHSA-4qv8-2p9j-2685](https://github.com/advisories/GHSA-4qv8-2p9j-2685) (EventSource のメモリ)。出品者の URL を取りに行く `fetchSsrfSafe` (lib/x402/moderation.ts) は npm の undici を使うので、この更新で直る。
Node 本体の fetch (同梱の undici) は Node の更新を待つ (§ 本番の Node の確認は post-deploy-verify)。

### 7.16 MODERATE: `glob` (GHSA-3g3m-2fjr-6pw4)・`minimatch` (GHSA-g3hv-75wg-m249)・同時に follow-redirects を更新 (2026-10-31・glob は 2026-12-01 に解消)

**2026-12-01 glob (GHSA-3g3m) は解消**: advisory が 2026-11-30 に更新され、13 系では 13.0.7 が patched になった (影響範囲は >=9.0.0 <13.0.7 と 14.0.0〜14.0.1)。
lockfile の glob を 13.0.6 → 13.0.7 に上げた (@sentry/bundler-plugins の範囲 ^13.0.6 の内・依存と install script は 13.0.6 と同じ・コードの差分は
AbortSignal で止めたあとも走査が続く問題の修正だけ (走査の 4 か所を `return cb()` に・`onResume()` の早期 `return` を外す)・lockfile の integrity と tarball の sha512 が一致) = `npm audit` で no longer detected。
`scripts/audit-gate.mjs` の allowlist から GHSA-3g3m を削除済。minimatch (GHSA-g3hv) の受け入れは続く。以下の glob の記述は歴史的記録。
minimatch の影響範囲は >=7.0.0 <11.0.1 で、eslint 配下の minimatch@3.1.5 は範囲の外 (2026-12-01 に advisory と `npm audit` で確認)。
残るのは Sentry → glob 配下の 10.2.6 (本番依存・gate の対象) と、@typescript-eslint/typescript-estree 配下の 10.2.5 (dev)。

**Root advisory**:
- [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4): AbortSignal で止めたあとも glob がファイルをたどり続ける (glob >=9.0.0 <=14.0.1・修正は 14.0.2)
- [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249): 細工したパターンで minimatch の処理が膨らむ DoS (minimatch >=7.0.0 <11.0.1・修正は 11.0.1)

**Propagation chain**:
```
@sentry/nextjs → @sentry/bundler-plugins → glob@13.0.6 → minimatch@10.2.6
eslint・eslint-plugin-*・@eslint/* → minimatch@3.1.5 (2026-12-01 訂正: GHSA-g3hv の範囲の外)
@typescript-eslint/typescript-estree → minimatch@10.2.5
```

**Reachability for OpenPay**: 開発とビルド時のみ —
- app/api・lib・hooks・components・packages・scripts に glob / minimatch の import はゼロ (2026-10-31 grep)
- 動くのは eslint と、next build の Sentry bundler plugin の中だけで、パターンとファイルは OpenPay 自身のもの。外部入力は届かない
- 修正版はどちらも各依存の範囲の外で、override すると eslint と bundler plugin を壊すおそれがある
  → 依存側の更新を待つ accepted risk (2026-10-31・PR の merge で user が承認)

**Reassess triggers**:
- 依存側が glob>=14.0.2・minimatch>=11.0.1 へ移った版を出す → 更新して allowlist を見直す
- サーバーの処理で glob / minimatch を使う変更 (**その PR で即再評価**)

**同時に解消 (allowlist 追加なし)**: follow-redirects を 1.16.1 → 1.16.2 に更新。
[GHSA-mrwp-f3q8-3g9p](https://github.com/advisories/GHSA-mrwp-f3q8-3g9p) (HIGH: 別 realm の sensitiveHeaders 配列が捨てられ、独自の認証ヘッダがリダイレクト先へ送られる)。
経路は x402-next → @coinbase/cdp-sdk → axios → follow-redirects。lockfile の 1 件だけの更新。

### 7.17 Lighthouse CI の道具の lockfile (`tools/lighthouse`) の advisory: `basic-ftp` ほか (2026-11-13・全体を 2026-11-18 に受け入れ)

**Root advisory**:
- [GHSA-5pm8-86m8-9m6r](https://github.com/advisories/GHSA-5pm8-86m8-9m6r): FTP サーバーが返す一覧 (MLSD) の 1 行に `__proto__` という名前を入れると、basic-ftp の client が捕まえられない TypeError で落ちる (basic-ftp <=6.2.3・修正は 6.2.4)

**Propagation chain** (`tools/lighthouse/package-lock.json` だけ。本体と packages/ の lockfile には basic-ftp は無い):
```
@lhci/cli@0.14.0 → proxy-agent → pac-proxy-agent → get-uri@6.0.5 → basic-ftp@5.3.1
```

**Reachability for OpenPay**: CI の Lighthouse の job の中だけ —
- 動くのは `.github/workflows/lighthouse.yml` の `lhci collect / assert / upload` だけで、本番にも利用者の端末にも入らない
- basic-ftp が呼ばれるのは、proxy の設定が `pac+ftp://` の PAC file を指すときだけ (get-uri が ftp: の URL を取りに行く)。workflow は proxy の環境変数を設定していないので、FTP の接続は起きない
- 起きても、落ちるのは CI の job 1 つ (DoS)。秘密の値や成果物には届かない
- 修正版 6.2.4 は get-uri@6.0.5 の範囲 (`^5.0.2`) の外で、Dependabot は更新できなかった (2026-11-13 の update job が「latest resolvable 5.3.1」で失敗)。override で 6 系に上げると get-uri の ftp の取得を壊すおそれがある
  → 依存側の更新を待つ accepted risk (2026-11-13・user 承認・Dependabot alert #112 を理由つきで dismiss)

**Gate との関係**: `scripts/audit-gate.mjs` は本体の lockfile の本番依存を見るので、この advisory は allowlist の対象ではない (下の表に足さない)。`tools/lighthouse` の lockfile は `scripts/lockfile-gate.mjs` (取得元) だけが検査する。

**Reassess triggers**:
- @lhci/cli か get-uri が basic-ftp>=6.2.4 を取れる版を出す → `tools/lighthouse` の lockfile を更新する
- Lighthouse の workflow に proxy の設定を足す変更 (**その PR で即再評価**)

**2026-11-18 追記: `tools/lighthouse` の lockfile 全体の受け入れ** (外部レビューの指摘で、上の basic-ftp 1 件しか記録が無かった)。`npm audit --package-lock-only` (tools/lighthouse) = **20 件 (high 13・moderate 2・low 5・critical 0)**:
- high: `@lhci/cli`・`@puppeteer/browsers`・`basic-ftp` (GHSA-c475-qrg2-pj4r・GHSA-5pm8-86m8-9m6r・GHSA-r4jh-29pc-gfqr)・`body-parser` (GHSA-27r3-jxmh-p828)・`chromium-bidi`・`extract-zip` (GHSA-jmr9-qjv8-65gv・GHSA-7pqw-9j4j-h8q3)・`get-uri`・`lighthouse`・`pac-proxy-agent`・`proxy-agent`・`puppeteer-core`・`tmp` (GHSA-52f5-9888-hmc6・GHSA-ph9p-34f9-6g65)・`zod` (GHSA-mrhx-c7xc-m3w5)
- moderate: `ip-address` (GHSA-rxp7-6hxx-x8q5)・`uuid` (GHSA-w5hq-g745-h8pq)
- low: `@lhci/utils`・`@sentry/node`・`cookie` (GHSA-pxg6-pf52-xh8x)・`external-editor`・`inquirer`

**Reachability (全体)**: どれも CI の Lighthouse の job の中だけで、本番・npm の package・利用者の端末には入らない。
- `.github/workflows/lighthouse.yml` は `npm --prefix tools/lighthouse ci --ignore-scripts` で入れ、`scripts/installed-scripts-gate.mjs` で install script を確かめる = 依存の install script は動かない
- `lhci collect` が開くのは、同じ job で build して起動した OpenPay 自身 (`.lighthouserc.json` の localhost の URL) だけ。外のサイトの HTML・zip・FTP・proxy の設定を読まない (proxy の環境変数は設定していない)
- `LHCI_GITHUB_APP_TOKEN` を持つのは upload の step だけ (collect には渡さない)
- 本番・npm の package・利用者の端末には配らない。**残る risk**: upload の step は同じ `lhci` (同じ依存) を `LHCI_GITHUB_APP_TOKEN` 付きで動かし、前の step のレポートを公開する。依存が侵害されていれば、その token (Lighthouse CI の GitHub App の status の書き込み) とレポートの公開に届きうる (install script は動かさない・collect の step は token を持たない、までが今の隔離)
→ **accepted risk (2026-11-18・user 承認)**。`scripts/audit-gate.mjs` の allowlist には足さない (本体の lockfile だけを見る gate のため・上の「Gate との関係」と同じ)。

**Reassess triggers (追加)**:
- npm は `@lhci/cli@0.16.1` (0.x の major) で大半が消えるとしている → Lighthouse の job が通ることを確かめる別の PR で `tools/lighthouse` を上げる (上げたら、この一覧を採り直す)
- `.lighthouserc.json` に外のサイトの URL を足す・Lighthouse の job に秘密の値を足す変更 (**その PR で即再評価**)

### 7.18 ✅ RESOLVED: `picomatch` (GHSA-fc5q-39xc-vjpf)・advisory の取り下げ

**2026-12-01 解消**: GitHub が advisory を 2026-11-18 (15:38 UTC) に取り下げた (withdrawn)。picomatch の版は変えていないが、
`npm audit` で no longer detected (audit-gate が stale と表示していた)。`scripts/audit-gate.mjs` の allowlist からも削除済。以下は歴史的記録。

**Root advisory**:
- [GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf) (CVE-2026-112366): `+(*)` や `+(*a)` のような「枝が 1 つだけの繰り返しの extglob」を
  `lib/parse.js` の `analyzeRepeatedExtglob` が見逃し、正規表現が指数的に後戻りして、短い細工した文字列との照合で Node の event loop が止まる DoS
  (picomatch <=4.0.7・**修正版なし**。advisory の公開は 2026-10-19・GitHub の review は 2026-11-17)。
  advisory の書き方は「攻撃者がこの形の glob を渡す」で、パターンが攻撃者のものであることが条件。関連する[上流の PR](https://github.com/micromatch/picomatch/pull/194) は open のまま

**修正版の有無** (2026-11-18 確認): npm の最新は 4.0.7 (2026-08-24) で影響範囲の内。2.x も 2.3.2 が最後。
`npm audit` の fixAvailable はどれも semver major で使えない: 本番依存は @sentry/nextjs 8.38.0 (10 系からの戻し)・wagmi 3.7.11 (3 系への移行・§7.12 と同じ待ち)、
dev は vitest 3.1.4・vite 6.2.7・tailwindcss 4.3.5・lint-staged 16.3.4。@parcel/watcher の `fixAvailable: true` は最新の 2.6.0 も picomatch ^4.0.4 のままで解消しない。
修正版が無いので override も効かない

**Propagation chain** (本番依存 = `npm audit --omit=dev` が数えるもの):
```
@sentry/nextjs@10.76.2 → @rollup/plugin-commonjs@28.0.1 → picomatch@4.0.4
@sentry/nextjs@10.76.2 → @rollup/plugin-commonjs → @rollup/pluginutils@5.3.0 → picomatch@4.0.4
next-intl@4.11.0 → @parcel/watcher@2.5.6 → picomatch@4.0.4
wagmi@2.19.5 → @wagmi/connectors@6.2.0 → @walletconnect/ethereum-provider@2.21.1 → … → @walletconnect/core@2.21.0
  → @walletconnect/keyvaluestorage@1.1.1 → unstorage@1.17.5 → anymatch@3.1.3 → picomatch@2.3.2
```
dev 依存 (gate の対象外・同じ advisory): tailwindcss@3.4.19 → chokidar@3.6.0 → anymatch / fast-glob・micromatch@4.0.8 → picomatch@2.3.2、
lint-staged@16.4.0 → picomatch@4.0.4、vite@7.3.7・vitest@5.0.3 → picomatch@4.0.7、vite・vitest・sucrase・@typescript-eslint/typescript-estree → tinyglobby@0.2.17 → picomatch@4.0.4

**Reachability for OpenPay**: 開発とビルドの道具だけで、処理するパターンは OpenPay と依存の固定値 —
- app/api・lib・hooks・components・packages・scripts に picomatch / micromatch / anymatch / tinyglobby / chokidar / @parcel/watcher / unstorage の
  import はゼロ (2026-11-18 grep。名前が出るのは `scripts/lib/installScriptAllowlist.mjs` の説明の文だけ)
- 本番の flag (`scripts/check-bundle-budget.mjs --build` と同じ env) で `npm run build` した出力 (`.next/server`・`.next/static`・source map を含む) に
  picomatch・anymatch・tinyglobby と extglob の処理 (`analyzeRepeatedExtglob`・`extglob`) は入っていない (2026-11-18 grep で 0 file)。
  unstorage は本体 (`dist/index.mjs`) と WalletConnect の keyvaluestorage (`index.es.js`) だけが入り、`drivers/fs` は入らない。
  micromatch の名前が出るのは next/image の loader (`image-loader.ts`) の source map のコメントだけ
- @rollup/plugin-commonjs は Sentry の webpack loader (`wrappingLoader`) が build 時に page と route を包むときだけ動く。パターンは Sentry の固定値
- @parcel/watcher を使うのは next-intl の extract (`experimental.extract`・開発時にソースを監視して messages を作る) だけ。OpenPay は
  `createNextIntlPlugin('./i18n/request.ts')` で extract を使っておらず、監視は始まらない。使っても ignore のパターンは next-intl の固定の `**/<dir>/**`
- unstorage が anymatch を読むのは `unstorage/drivers/fs` (ignore の設定) だけ。WalletConnect の keyvaluestorage が使うのは unstorage の本体と、
  ブラウザでは idb-keyval の driver、Node では `drivers/fs-lite` で、どちらも anymatch を読まない
- dev 依存が処理するパターンは OpenPay 自身の設定 (tailwind の `content`・vitest の `include` / `exclude`・lint-staged の `*.{ts,tsx,js,jsx}`) で、
  extglob (`+(`・`*(`・`@(`・`?(`・`!(`) を含まない。照合する文字列もリポのファイルのパス
- 参考 (npm audit の対象外): Next.js 本体は picomatch の古い版を `next/dist/compiled/picomatch` に同梱し、本番のサーバーでは `/_next/image` の
  `images.remotePatterns` / `localPatterns` の照合に使う。OpenPay の next.config は images の設定を持たず (build の設定で remotePatterns は空・
  localPatterns なし)、照合するパターンが無いので picomatch は呼ばれない

**最悪の場合**: 手元か CI の build・lint・テストが止まる (job の timeout で落ちる)。本番のサーバーと利用者の端末には届かず、資金と秘密の値にも届かない
→ picomatch の修正版を待つ accepted risk (2026-11-18・PR の merge で user が承認)

**Reassess triggers**:
- picomatch の修正版 (4.0.8 以降・2.x の修正版) が出る → 依存の範囲の内なら lockfile を更新し、検出されなくなったら allowlist を消す
- 上流 (@sentry/nextjs・next-intl・unstorage・tailwindcss・vite・vitest) が修正版を取る版を出す、または wagmi 3 系へ移る → 更新して allowlist を見直す
- サーバーやブラウザの処理で外部入力の glob パターンを picomatch / micromatch / anymatch に渡す変更、next-intl の extract の導入、
  next.config に `images.remotePatterns` / `localPatterns` を足す変更 (extglob を書かない・**その PR で即再評価**)

### 7.19 MODERATE: `glob` (GHSA-qxr8-q827-836c)・修正版は依存の範囲の外 (2026-12-01)

**Root advisory**:
- [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c): glob の `ignore` のパターンに、`pattern` には掛かる
  braceExpandMax (波かっこの展開の上限) が掛からず、細工した `ignore` のパターンで展開が膨らむ DoS (glob >=13.0.5 <=14.0.5)。
  攻撃者が `ignore` のパターンを渡せることが条件

**修正版の有無** (2026-12-01 確認): 修正は 14.0.6 以降 (npm の `v14-legacy` は 14.0.7・`latest` は 15.0.0)。13 系の最新 13.0.7 も影響範囲の内
(13.0.7 で直るのは §7.16 の GHSA-3g3m だけ)。@sentry/bundler-plugins は 10 系の最新 10.78.0 と 11.10.0 まで glob ^13.0.6 で、^14.0.3 に
移ったのは 11.11.0 から (@sentry/nextjs 11 は major の更新)。

**override を見送る理由**: Sentry の配下だけ glob@14.0.6 に固定すればこの advisory は消えるが、Sentry 10 の宣言範囲 (^13.0.6) を越え、
glob の依存も minimatch 10 → 11・path-scurry 2 → 3 に変わる。外部入力が届かない今、ソースマップの処理に検証していない組み合わせを入れない

**Propagation chain** (§7.16 の GHSA-3g3m と同じ。2026-12-01 に glob を 13.0.7 へ上げたあとも、この advisory は残る):
```
@sentry/nextjs@10.76.2 → @sentry/bundler-plugins@10.76.2 → glob@13.0.7
```

**Reachability for OpenPay**: ビルド時のみ —
- app/api・lib・hooks・components・packages・scripts に glob の import はゼロ (2026-12-01 grep)
- glob に `ignore` を渡すのは、next build で Sentry の bundler plugin がアップロードするソースマップを集めるときだけ
  (消すファイルを数えるときは `ignore` を渡さない)。`ignore` のパターンはビルドの出力先と Sentry の固定のパターンから作られ、
  OpenPay の next.config.mjs は `sourcemaps.ignore` を持たない。照合するのは OpenPay 自身のビルド成果物のパス
- 最悪の場合は手元か CI の build が遅くなる・止まる (job の timeout で落ちる)。本番のサーバーと利用者の端末には届かず、資金と秘密の値にも届かない
  → @sentry/nextjs の更新を待つ accepted risk (2026-12-01・PR の merge で user が承認)

**Reassess triggers**:
- 10 系で glob>=14.0.6 を取れる版が出る、または @sentry/nextjs 11.11.0 以降 (bundler-plugins が glob ^14.0.3) へ移る → lockfile を更新し、
  `npm audit` で qxr8 が消えたら allowlist から外す
- サーバーの処理で glob を使う変更、next.config に `sourcemaps.ignore` を足す変更 (**その PR で即再評価**)

**✅ 解消 (2026-12-30): GHSA-c6wh-w8c3-cv3g** — advisory の範囲が 2026-12-21 に `>=14.0.0 <14.0.6` へ訂正され、入っている 13.0.7 は
対象から外れた (版は変えていない)。`npm audit` で検出されないので、`scripts/audit-gate.mjs` の allowlist からも削除済。
14.0.6 より前の 14 系に上げると再び当たる (CI の gate が止める)。以下は歴史的記録。

**追記 (2026-12-05): [GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) (CVE-2026-144291・MODERATE・glob <=14.0.5・修正版 14.0.6)**

- 中身: glob の `root` / `cwd` のパスに波かっこ (`{` `}`) が入っていると、絶対パスの `ignore` のパターンがそのパスに一致しなくなり、
  除外したはずのファイルが結果に入る。きっかけは `ignore` のパターンではなく **パス** の側 (利用者が決める名前をパスに使う処理で届く)
- OpenPay では成立しない (2026-12-05 確認): glob を呼ぶのは上と同じ Sentry の bundler plugin だけで、`ignore` を渡す呼出は
  `root` も `cwd` も渡さない (`build-plugin-manager.js` の `globFiles(globAssets, { ignore })`。`root` を渡す rollup 用の呼出は
  `ignore` を渡さず、next build では通らない)。`cwd` は build の作業ディレクトリ (Vercel・CI の runner・
  手元のリポジトリの場所) で、外から決められず、波かっこも入らない
- 成立したとしても、外れるのは Sentry が「アップロードしない」と決めた Next.js の枠組みの chunk とマニフェストの除外だけで、
  行き先は OpenPay 自身の Sentry project。本番のサーバー・利用者の端末・資金・秘密の値には届かない
- 修正版は qxr8 と同じ 14.0.6 で、同じ理由 (Sentry 10 の宣言範囲 ^13.0.6 の外) で今は取れない → qxr8 と一緒に外れる
  accepted risk (2026-12-05・PR の merge で user が承認)
- 追加の reassess trigger: 利用者が決めるパスを glob の `root` / `cwd` に渡す変更 (**その PR で即再評価**)

### 7.20 ✅ RESOLVED: `ws` (GHSA-37g9-w4hg-h9qr)・override で修正版へ (2026-12-02)

**Root advisory**: [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)
— "ws: Memory exhaustion DoS via unbounded automatic pong responses" (ws >=7.0.0 <7.5.14・>=8.0.0 <8.23.0)。
相手が ping を送り続けると、ws が自動で返す pong が溜まってメモリを使い切る

**入っていた版**: 7.5.13 (@walletconnect/jsonrpc-ws-connection・jayson)・8.21.0 (viem が exact pin・packages/x402-mcp も同じ)・
8.21.1 (@reown/appkit・@walletconnect/utils・engine.io-client・rpc-websockets・@ethersproject/providers・@solana ほか)。
viem の最新 2.58.8 も ws 8.21.0 の exact pin のままで、上流の更新では消えない

**対応**: `package.json` の overrides を `ws@>=7.0.0 <7.5.14` → `7.5.14`・`ws@>=8.0.0 <8.23.0` → `8.23.0` にした
(§7.4 の `ws@>=8.0.0 <8.20.1` → `^8.21.0` を置き換え)。packages/x402-mcp にも同じ 8 系の override を足した (npm に公開する
パッケージの overrides は使う側には効かない = この lockfile と audit のため)。Lighthouse CI の道具の lockfile (`tools/lighthouse`・
§7.17。本体の override は届かない) にも同じ 2 つの override を足した (lighthouse の `ws ^7.0.0` → 7.5.14・puppeteer-core の
`ws ^8.18.0` → 8.23.0)。修正版は exact で指定する: 8.23.1 は公開から 5 日 (2026-11-27) で、公開から日が浅い版を入れない
(8.23.0 と 7.5.14 は 2026-11-12 公開)。7.5.14 は各依存の宣言範囲の内。8.23.0 は viem の exact pin (8.21.0) と engine.io-client の
`~8.21.0` を越える (だから override が要る) が、8 系の minor の更新で、使っている API に壊れる変更は見当たらない
(8.23.0 は `maxPendingAutoPongs` のオプションを足した)

**Reachability for OpenPay** (更新前): 本番のアプリでサーバーが ws を使う経路は無い (app/api・lib・packages の src・scripts に ws の
import と viem の webSocket transport はゼロ・2026-12-02 grep)。ブラウザでは isows が組み込みの WebSocket を使い、ws は読まれない。
到達性は低いが、修正版を取れるので受け入れずに上げた

**npm の override では置き換わらない同梱の ws** (この advisory の範囲の内だが、本番の経路の外): Next.js 15.5.29 が同梱する ws 8.2.3
(`next dev` のホットリロードのサーバーだけで使う・`next start` と Vercel の本番では動かない)、Playwright 1.59.1 が同梱する ws 8.17.1
(e2e の中だけ)。どちらも手元か CI の開発用で、npm の依存の木に出ないので `npm audit` にも出ない。Next / Playwright の更新で入れ替わる

**Reassess triggers**:
- viem などが ws>=8.23.0 を指定する版を出す → overrides を外せるか確かめる (外しても `npm audit` に出ないこと・`tools/lighthouse` も)
- ws の次の advisory → 同じく範囲の内の修正版があれば override を上げる (2027-01-01 に §7.24 で 7.5.16 / 8.23.4 へ上げた)

### 7.21 MODERATE: `minimatch` (GHSA-c859-jr93-m5j4)・修正版は依存の範囲の外 (2026-12-02)

**Root advisory**: [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4)
— "minimatch: minimatch.escape() output matches more or less than the literal input" (>=7.4.0 <=11.0.7)。
`escape()` で「文字どおりに一致させる」つもりで作ったパターンが、ほかのパスにも一致する (または一致しない)。
`escape()` に外部の文字列を渡し、その結果で許可や除外を決めていることが条件

**修正版の有無** (2026-12-02 確認): 修正は 11.0.8 以降 (npm の `latest` は 11.0.10)。10 系に修正版は無い。
glob 13 系 (Sentry 10 の bundler plugin が使う) と @typescript-eslint/typescript-estree は minimatch ^10.2.2 で、11 系は範囲の外。
glob が minimatch ^11 に移ったのは 14 系から (§7.19 と同じく Sentry 10 の宣言範囲 ^13.0.6 の外)

**Propagation chain** (§7.16 の GHSA-g3hv と同じ):
```
@sentry/nextjs@10.76.2 → @sentry/bundler-plugins → glob@13.0.7 → minimatch@10.2.6
(devDependencies: @typescript-eslint/typescript-estree → minimatch@10.2.5・eslint 配下の minimatch@3.1.5 は範囲の外)
```

**Reachability for OpenPay**: 開発とビルド時のみ —
- app/api・lib・hooks・components・packages の src・scripts に minimatch と glob の import はゼロ (2026-12-02 grep)
- @sentry/bundler-plugins は glob と minimatch の `escape()` を呼ばない (2026-12-02 grep)。動くのは next build のソースマップの収集と eslint の中で、
  パターンは OpenPay 自身の設定と各道具の固定値。外部の文字列が `escape()` に届く経路が無い
- 最悪の場合でも、ビルドのソースマップの収集や lint の対象のファイルの選び方がずれるだけで、本番のサーバーと利用者の端末、資金と秘密の値には届かない
  → @sentry/nextjs と @typescript-eslint の更新を待つ accepted risk (2026-12-02・PR の merge で user が承認)

**Reassess triggers**:
- 本番の gate (`npm audit --omit=dev`) に出るのは Sentry の経路だけ。@sentry/bundler-plugins が glob 14 以降 (minimatch ^11) を取れる →
  更新して、`npm audit --omit=dev` から消えたら allowlist から外す (§7.16 の GHSA-g3hv・§7.19 の glob と同じ時期に外れる見込み)
- dev 側 (@typescript-eslint/typescript-estree) は gate の外 (§7.11)。8.73.0 以降は minimatch ^11.0.1 なので、@typescript-eslint を
  同じ major の中で上げれば修正版 (11.0.8 以降) を取れる (lint の道具の更新として別に行う)
- サーバーの処理で minimatch / glob を使う変更、外部の文字列を `escape()` に渡す変更 (**その PR で即再評価**)

### 7.22 ✅ RESOLVED: `undici` (GHSA-h5rf-4xrf-76mc)・6.29.2 へ更新 (2026-12-05)

**Root advisory**: [GHSA-h5rf-4xrf-76mc](https://github.com/nodejs/undici/security/advisories/GHSA-h5rf-4xrf-76mc) (CVE-2026-141997・HIGH 7.5)
— "undici vulnerable to Denial of Service via reachable assertion in the HTTP/1.1 response parser"
(>=6.26.0 <6.29.2・>=7.26.0 <7.30.4・>=8.3.0 <8.4.1)。応答の本文が読まれずに溜まって parser が止まっている間に相手が接続を閉じると、
socket の `end` の中で `assert(!this.paused)` に落ちる。promise にも `error` にも乗らない例外なので捕まえられず、Node のプロセスごと終わる。
回避策は無い (上げるしかない)

**入っていた版**: 6.29.1 (package.json の直接の依存・lockfile に 1 か所)。packages/x402-mcp と tools/lighthouse の lockfile に undici は無い

**再現** (2026-12-05・手元・繋ぐ先は 127.0.0.1 だけ): 入っていた 6.29.1 の `fetch` で、`Connection: close` と 64KiB の本文を送って閉じる応答を、
本文を読まずに置くと、5 回中 5 回プロセスが exit 1 で終わった (`Parser.finish` の `assert(!this.paused)`)。
本文を読む・cancel する呼び方ではこの条件で落ちなかったが、順序しだいなので当てにしない

**Reachability for OpenPay** (更新前): ほかの人が URL を選べる取得は全部 `fetchSsrfSafe` (lib/x402/moderation.ts) で、これが npm の undici を使う —
- AI ストアの登録 (POST・サインインとレート制限の後) と編集 (PATCH): `isFreelyAccessible` は status だけを見て本文を読まない = 条件がそのまま当たる
- 毎時の再検証 (`/api/cron/reverify`): 掲載 1 件の応答で関数が落ちる。cursor の保存は batch の後なので、落ちた回は cursor が進まず、
  同じ batch で毎時落ち続ける (storage エラーの quarantine も働かない = 数える前に落ちる)。その batch から先の掲載の再検証が止まる
- OG 画像 (`/api/og/handle`・公開の GET): アバターの URL は handle の持ち主が選ぶ。Content-Type が画像でなければ本文を読まずに返る
- Vercel の関数は 1 つのプロセスが複数のリクエストを同時に受けるので、落ちるとそのとき処理中のほかのリクエストも切れる
  (資金は動かない。送信の途中で切れた決済は、今ある照合の道で確かめ直す)

**本番の痕跡** (2026-12-05): Vercel の runtime log の 7 日分に `ERR_ASSERTION` と `client-h1` は 0 件

**対応**: `undici` を 6.29.1 → 6.29.2 (package.json は `^6.29.2`・lockfile の変更は undici の 1 項目だけ)。
6.29.2 は 2026-12-04 公開で、公開から 1 日たっていない。§7.20 の「公開から日が浅い版を入れない」の例外にする: 6 系の修正版はこれだけで、
古い修正版を選べない。入れる前に確かめたこと — 公式レジストリの tarball (lockfile の integrity と registry の値が一致)・install script なし・
依存なし・npm の provenance あり (GitHub Actions が公開・gitHead `a3b3dd77` = 上流の tag `v6.29.2`)・上流の `v6.29.1...v6.29.2` は
修正 9 本と版の commit だけ。実物の回帰テスト `tests/lib/undiciPausedParserEnd.test.ts` (子プロセスで上の応答を受けて、落ちないことを見る)

**同時に解消** (6 系に当たるが、OpenPay は使っていない。undici の import は `Agent` と `fetch` だけ・2026-12-05 grep):
[GHSA-fgj4-8x8v-fqhm](https://github.com/nodejs/undici/security/advisories/GHSA-fgj4-8x8v-fqhm) (redirect の interceptor が TLS の servername を持ち越す・`fetch` は対象外)、
[GHSA-5p8q-mfqp-v63m](https://github.com/nodejs/undici/security/advisories/GHSA-5p8q-mfqp-v63m) (`EnvHttpProxyAgent`)、
[GHSA-qfv9-2fjm-5p4m](https://github.com/nodejs/undici/security/advisories/GHSA-qfv9-2fjm-5p4m) (`ProxyAgent`)

**残るもの (Node 本体の fetch)**: 本番は Node 24 系。24.22.1 (2026-12-05 時点の `NODE_RUNTIME_MINIMUM`) が同梱する undici は 7.30.1、最新の 24.23.0 は 7.30.2 で、
どちらも範囲の内 (7 系の修正は 7.30.4。2026-12-05 の時点で、それを同梱した Node 24 はまだ無い)。Node 本体の `fetch` で取りに行く先は
固定のホストだけ (Upstash・RPC・facilitator・Gelato・Etherscan・Audius・Coinbase・Gemini。2026-12-05 grep)。ENS の解決はサーバーの route から呼ばない。
固定の相手が落とす応答を返す (または乗っ取られる) ときだけ当たる → Node の更新を待つ。
packages の MCP と SDK は undici に依存せず、使う人の Node の `fetch` を使う (22 系の 22.23.4 は 6.29.1・26 系の 26.12.1 は 8.12.2 = 範囲の外)。
悪い出品者の応答で落ちるのは使う人の手元の MCP のプロセスで、起動し直せば戻る

**2026-12-10 追記**: Node の 2026-12 のセキュリティ修正 (24.24.0・22.24.0・26.15.0) が、同梱の undici を 7.30.4・6.29.2・8.14.1 へ上げた
(各版の release notes で確認)。`NODE_RUNTIME_MINIMUM` を 24.24.0・22.24.0・26.15.0 に上げた。本番 (Vercel が管理する 24.x) に届くまで、
post-deploy-verify が「major 24: セキュリティ修正の入った版より古い (Vercel の配布待ち)」の warn を出す (exit 0)。「以上」に変わったら、修正版が本番で動いているのを見たことになる
(確かめられるのは、その確認に答えた関数の 1 つの版だけ。配布が全体で終わったという証明ではない)

**Reassess triggers**:
- ~~Node 24 が undici 7.30.4 以降を同梱した版を出す~~ → 24.24.0 で同梱 (2026-12-10 に `NODE_RUNTIME_MINIMUM` を上げた)。post-deploy-verify が「以上」になったら、応答した関数で修正版を確認したことにする (ほかの関数がまだ古い版の可能性は残る)
- ほかの人が URL を選べる取得を、Node 本体の `fetch` で足す変更 (**その PR で `fetchSsrfSafe` に寄せる**)
- undici の次の advisory → 範囲の内の修正版があれば上げる

### 7.23 ✅ RESOLVED: `axios` (GHSA-6746-99mh-37fc)・`es-toolkit` (GHSA-mc5p-3gj7-h877)・override で修正版へ (2026-12-23)

**Root advisory** (どちらも HIGH・2026-12-22 公開):
- [GHSA-6746-99mh-37fc](https://github.com/advisories/GHSA-6746-99mh-37fc) — axios >=1.7.6 <1.21.0。別の欠陥で `Object.prototype` が
  汚染されていて、fetch adapter に AbortSignal を渡したときに、捕まえられない例外が出る
- [GHSA-mc5p-3gj7-h877](https://github.com/advisories/GHSA-mc5p-3gj7-h877) — es-toolkit >=1.26.0 <1.53.1。`es-toolkit/compat` の `template` の
  options に外部の値を渡すと、コードとして実行される

**対応**: `package.json` の overrides を `axios` `^1.20.0` → `^1.21.0` にし、`es-toolkit` `^1.53.1` を足した。lockfile は axios 1.20.0 → 1.21.0
(2026-10-27 公開) と es-toolkit 1.33.0 → 1.53.1 (2026-10-30 公開) の 2 項目だけが変わる。公開から日が浅い版 (axios 1.23.0 は 2026-12-22 公開) を
入れないように、固定の版で lockfile を作ってから `^` に戻した。どちらも install script なし・npm の provenance あり

**es-toolkit の override で変わるのは node_modules と `npm audit` の結果だけ**: es-toolkit を直接の依存に持つのは @walletconnect の core と
universal-provider (sign-client は core 経由) だが、配布物 (dist) は es-toolkit を取り込んで bundle 済みで、`es-toolkit` を import する実行コードは node_modules に無い
(2026-12-23 grep)。**override は取り込み済みの写しを入れ替えない**。写しが新しくなるのは @walletconnect が作り直した版を出し、それに上げたとき。
そのため `npm audit` は、取り込み済みの写し (1.33.0) に当たる advisory を出さなくなる → 下の確認で補う

**Reachability for OpenPay**:
- es-toolkit: 取り込み済みの写しに `template` は入っていない (dist の sourcemap の sources で確認)。OpenPay の本番のコードも es-toolkit を使わない
- axios: 使うのは @coinbase/cdp-sdk (x402-next・@base-org/account)、axios-retry、alchemy-sdk (@account-kit)。どれも adapter を指定せず、axios の既定の順は
  xhr → http → fetch なので、ブラウザと Node では fetch adapter を選ばない。OpenPay の本番のコードは axios を直接は使わない (test だけが import する)

**Reassess triggers**:
- @walletconnect (wagmi / @reown/appkit 経由) を上げた → es-toolkit の依存と取り込みの有無を確かめ直し、要らなければ override を外す
- 依存の advisory に対応するときと §7.7a の再評価のとき → 取り込み済みの版を直接引く: `gh api "/advisories?ecosystem=npm&affects=es-toolkit@1.33.0"`
  (2026-12-23 の時点で有効なのは GHSA-mc5p だけ)。増えていたら、当たる関数が写しにあるかを sourcemap で見る
- axios を fetch adapter で使う依存・コードを足す変更

### 7.24 ✅ RESOLVED: `ws` (4 件・override で修正版へ) / MODERATE: `glob` (GHSA-ph72-6qx5-m2gq・修正版は依存の範囲の外) (2027-01-01)

**`ws`** (どれも HIGH・2026-12-30〜31 公開。細工したフレームや圧縮データを送る相手が、受け取る側のメモリや CPU を使い切る・プロセスを落とす DoS):
- [GHSA-rx28-c24h-x234](https://github.com/advisories/GHSA-rx28-c24h-x234)・[GHSA-w7p6-25gg-jppr](https://github.com/advisories/GHSA-w7p6-25gg-jppr)
  — 7 系 <7.5.15・8 系 <8.23.2
- [GHSA-8862-65x6-997w](https://github.com/advisories/GHSA-8862-65x6-997w)・[GHSA-25qv-j4h4-x525](https://github.com/advisories/GHSA-25qv-j4h4-x525)
  — 7 系 <7.5.16・8 系 <8.23.4

**対応**: §7.20 の overrides を `ws@>=7.0.0 <7.5.16` → `7.5.16`・`ws@>=8.0.0 <8.23.4` → `8.23.4` に上げた (本体・`packages/x402-mcp`・
`tools/lighthouse` の 3 つの lockfile)。変わるのは ws の版だけ。7.5.16 と 8.23.4 は 2026-12-18 公開。到達性は §7.20 と同じ
(app・lib・hooks・components・packages の src・scripts に ws / isows の import と viem の webSocket transport はゼロ・2027-01-01 grep)。
§7.20 の「npm の override では置き換わらない同梱の ws」は今回も残る。Next.js と Playwright のほか、開発用の道具 (vite・vitest) と、
Node 用の WebSocket の部品 (crossws の `adapters/node`) も ws を取り込んでいる。本番のサーバーで読む経路は無い (2027-01-01 確認:
crossws の `adapters/node` を import するコードは node_modules にも OpenPay にも無い)

**`glob`**: [GHSA-ph72-6qx5-m2gq](https://github.com/advisories/GHSA-ph72-6qx5-m2gq) (MODERATE・2026-12-30 公開・glob >=10.4.0 <=15.0.4)。
`includeChildMatches: false` を渡したとき、一致したフォルダの名前をエスケープせずに除外のパターンへ入れるので、名前に `[` や `{` などがあると
結果のファイルがずれる (あるはずのものが消える・除いたはずのものが入る)

- **修正版の有無** (2027-01-01 確認): 修正は 15.0.5 以降だけ。@sentry/bundler-plugins は 10 系の最新 10.78.3 が glob ^13.0.6、`latest` の 11.30.0 も
  ^14.0.6 で、どちらも範囲の外。override を見送る理由は §7.19 と同じ (Sentry の宣言範囲を越える組み合わせを、ソースマップの処理に入れない)
- **Reachability for OpenPay**: 成立しない。glob を呼ぶのは next build のときの Sentry の bundler plugin だけで (§7.19)、渡すのは `absolute`・`nodir` と、
  ソースマップを集めるときの `ignore` だけ (`root` を渡すのは rollup 用の呼出で、next build では通らない)。`includeChildMatches` を使うコードは、入れた node_modules の中で glob 自身のほかに無い (2027-01-01 grep)。
  OpenPay のコードは glob を import しない → 上流の更新を待つ accepted risk (2027-01-01・PR の merge で user が承認)

**Reassess triggers**:
- @sentry/nextjs の bundler-plugins が glob ^15.0.5 以降を取る版を出す → 更新して、`npm audit` で ph72 が消えたら allowlist から外す
- サーバーの処理で glob を使う変更、`includeChildMatches` を使う変更 (**その PR で即再評価**)
- サーバーで WebSocket を受ける・crossws の `adapters/node` を使う変更 (**その PR で即再評価**・取り込み済みの ws は audit に出ない)
- viem などを、ws>=8.23.4 を指定する版 (viem は 2.58.19 が ws 8.23.4) へ上げる → overrides を外せるか確かめる (§7.20 と同じ)

### 7.7 CI gate: allowlist 方式 (`scripts/audit-gate.mjs`)

`.github/workflows/ci.yml` の audit step は `node scripts/audit-gate.mjs` を呼ぶ。
本 script は `npm audit --omit=dev --json` を parse し、**MODERATE / HIGH /
CRITICAL** advisory を GHSA URL で同定、`ALLOWED_ADVISORIES` 辞書と照合して:

- accepted (allowlist 一致): log 表示のみ、CI pass
- unaccepted (新規 advisory): 詳細 log + **exit 1** で CI fail
- uncollectable (MODERATE+ なのに advisory URL が無い / via が空で allowlist と照合できない): **exit 1** で CI fail
  (黙って捨てると accepted にも unaccepted にも数えられず通ってしまうため・第 7 回レビュー E21)
- stale (allowlist にあるが現在検出されない): upstream fix の signal、log のみ
- dev-scope (2 回目の `npm audit --json` で dev 依存だけに出る MODERATE+): **gate ではない**参考一覧 (§7.11 の裁定対象)。
  2 回目の audit が失敗しても本番 gate の verdict は変えない (warn のみ)

allowlist 追加 / 削除は本 §7 の update と必ず同期させること (= 監査 trail を
両ファイルの diff で残す)。現在 allowlist:
| GHSA ID | Pkg | Sev | docRef |
|---|---|---|---|
| GHSA-qx2v-qp2m-jg93 | postcss | MODERATE | §7.2 |
| GHSA-w5hq-g745-h8pq | uuid | MODERATE | §7.3 |
| GHSA-6g55-p6wh-862q | postcss | HIGH | §7.9 |
| GHSA-fxqj-rqcc-2cmp | postcss | MODERATE | §7.9 |
| GHSA-r28c-9q8g-f849 | postcss | HIGH | §7.10 |
| GHSA-vcc3-ghjq-m6fr | decode-uri-component | MODERATE | §7.12 |
| GHSA-qr28-fpjm-wq7f | decode-uri-component | HIGH | §7.12 |
| GHSA-528h-pc64-c93x | stream-json | MODERATE | §7.13 |
| GHSA-hqr4-qq8f-hg3x | stream-json | MODERATE | §7.13 |
| GHSA-mjw6-4jj6-33hc | stream-json | MODERATE | §7.13 |
| GHSA-mrhx-c7xc-m3w5 | zod | HIGH | §7.15 |
| GHSA-qxr8-q827-836c | glob | MODERATE | §7.19 |
| GHSA-g3hv-75wg-m249 | minimatch | MODERATE | §7.16 |
| GHSA-c859-jr93-m5j4 | minimatch | MODERATE | §7.21 |
| GHSA-ph72-6qx5-m2gq | glob | MODERATE | §7.24 |

(§7.1 js-cookie / §7.4 ws〔GHSA-58qx〕/ §7.5 ws〔GHSA-96hv〕/ §7.6 otel core〔GHSA-8988〕/
§7.8 sharp〔GHSA-f88m〕/ §7.16 glob〔GHSA-3g3m・2026-12-01〕は upstream fix 済、§7.18 picomatch〔GHSA-fc5q・2026-12-01〕は
advisory の取り下げ、§7.19 glob〔GHSA-c6wh・2026-12-30〕は advisory の範囲の訂正で、allowlist から削除済 = 上表は現行の実体。§7.20 ws〔GHSA-37g9・2026-12-02〕と
§7.23 axios〔GHSA-6746〕・es-toolkit〔GHSA-mc5p〕(2026-12-23)・§7.24 ws〔GHSA-rx28・GHSA-w7p6・GHSA-8862・GHSA-25qv〕(2027-01-01) は allowlist に入れずに override で修正版へ上げた。§7.15 zod〔GHSA-mrhx〕は allowlist にあったが上表から漏れていたので 2026-12-01 に足した。)

(2026-05-22 から moderate も gate 対象に昇格、warning-only count threshold は廃止)

実行例 (2027-01-01。件数は上表の行数と同じになる):
```bash
$ node scripts/audit-gate.mjs
audit-gate: MODERATE+ advisories detected: 15 (accepted: 15, unaccepted: 0, stale-allowlist: 0, uncollectable: 0)
...
audit-gate: OK
```

### 7.7a 再評価手順

```bash
# ルートの MODERATE+ advisory を全部列挙 (期待値: §7.7 の表と同じ集合)
npm audit --omit=dev --json | python3 -c "
import json, sys
data = json.load(sys.stdin)
seen = set()
for name, info in data.get('vulnerabilities', {}).items():
    if info.get('severity') in ('moderate', 'high', 'critical'):
        for via in info.get('via', []):
            if isinstance(via, dict) and via.get('severity') in ('moderate', 'high', 'critical'):
                u = via.get('url', '')
                if u not in seen:
                    seen.add(u)
                    print(f\"{via.get('severity'):>8}  {via.get('name'):20}  {u}\")"
```

§7.7 の表の GHSA が順不同で出る (同じ GHSA が 2 行出ることはない)。配布用のパッケージ (`packages/x402-mcp`) の分は `scripts/audit-gate.mjs` が別に見る。

**他の advisory が追加で出現したら deploy 前に本 §7 を update + allowlist 同期**。

### 7.14 CI gate: 依存の取得元と install script (`scripts/lockfile-gate.mjs` / `scripts/installed-scripts-gate.mjs`)

CLAUDE.md 掟 16 (依存は公式 npm レジストリのみ・install script 付きの新規パッケージは個別確認) を CI で機械化する
2 段構え (2026-10-10・第 7 回レビュー E4 / user 裁定 R4・PR #778)。

**脅威モデル (何から守り、何をレビューに任せるか)**: `installed-scripts-gate` / `lockfile-gate` が守る相手は
**悪意ある (または乗っ取られた) 第三者パッケージ** — その install script と tarball の同梱物 (bundled 依存・binding.gyp) —
である。lockfile は npm が生成したもの (Renovate の更新を含む) を前提にし、手で改ざんされた lockfile (フラグの削除・
resolved の書き換え) は PR レビューと lockfile-gate の形の検査で止める範囲とする。ただし lockfile の記述と実体が
食い違うときは実体を信じる側に倒す (同梱かどうかは子の `inBundle` だけでなく、祖先の package.json の
`bundleDependencies` / `bundledDependencies` からも判定し、同梱の内側の実体には allowlist を適用しない)。
workflow の検査 (`tests/scripts/workflow-guards.test.ts` + `scripts/lib/workflowRun.mjs`) が守る相手は
**保守者 (AI エージェントを含む) がうっかり** workflow に `npm install` や `npx …` を足すことで、意図的に検査を欺く
書き方はレビューの範囲とする。ただしシェルを分解して意味を推測することはせず、npm / npx / 2 つの gate の名前を含む
run の行は許可リストとの完全一致だけを通し (fail-closed)、YAML は `yaml` パッケージ (devDependency) で読んで、
パースエラー・複数ドキュメント・アンカー / エイリアス / タグ・重複キー・想定外の型は throw して、うっかりの別書式を
黙って通さない。workflow で `npx` は全面禁止 (`npx --no` でも global の bin や npx の cache を実行しうるため)。bin は
`npm run <script>` か `./node_modules/.bin/<bin>` で呼ぶ。

1. **`node scripts/lockfile-gate.mjs`** (npm ci の**前**・全 workflow): Git 管理下の全 `package-lock.json` /
   `npm-shrinkwrap.json` (隠しディレクトリ含む・lockfileVersion ≥ 2 必須) の `resolved` が
   `https://registry.npmjs.org/<name>/-/<name>-<version>.tgz` の形 (dot segment・query・userinfo なし) であること、
   `.npmrc` が `legacy-peer-deps` 以外を持たないこと、`hasInstallScript: true` の名前が
   `scripts/lib/installScriptAllowlist.mjs` の `INSTALL_SCRIPT_ALLOWLIST` にあり取得元 tarball の名前と lockfile の
   name も一致すること (npm alias による借用の拒否)、allowlist の名前が同梱 (`inBundle`・祖先のエントリの
   `bundleDependencies`) の内側に現れないことを検査する。
2. **`npm ci --ignore-scripts`** → **`node scripts/installed-scripts-gate.mjs --rebuild <node_modules>`** (全 workflow の
   全 install の直後): `--ignore-scripts` で preinstall / install / postinstall も binding.gyp の暗黙 `node-gyp rebuild`
   も走らせずに入れ (npm 10.9 の `@npmcli/arborist` rebuild.js は `ignoreScripts` でこれらの queue を実行しない)、
   gate が node_modules の実体 (package.json の scripts・binding.gyp・link の prepare) を走査して allowlist 外があれば
   fail。通ったときだけ、その root に入っている allowlist の名前を `npm rebuild <names>` して必要な install script を
   実行する (= 従来の `npm ci` と同じ結果)。**allowlist 外の install script 付き依存は一度も実行されずに CI で止まる。**
   link (workspace) の script は名前でなく realpath を `LINKED_PACKAGE_SCRIPT_ALLOWLIST` と照合する (現状は空)。
   allowlist の名前の実体は、lockfile の canonical path (実体の realpath を lockfile の dir からの相対にしたもの。
   workspace の下の nested 依存は `packages/<ws>/node_modules/<name>`) のエントリが公式 tarball であり、かつ祖先が
   依存の同梱を宣言していないときだけ rebuild の対象にする。
   注意: npm 10.9 は `--ignore-scripts` でも link の `prepare` だけは実行する (rebuild.js の links 経路は gate されて
   いない)。リポ内の link は `packages/x402-sdk` のみで prepare を持たない。link に prepare を足すときはこの一覧と
   同時に見直す。

workflow での書き方 (`scripts/lib/workflowRun.mjs` の `installGuardViolations` を `tests/scripts/workflow-guards.test.ts`
が全 workflow に当てる): run の中で npm / npx / `lockfile-gate` / `installed-scripts-gate` の名前を含む行 (大文字小文字を
問わない部分一致・コメントや echo・引用・here-doc の中も区別しない) は、前後の空白を除いた行全体が許可リスト
(`ALLOWED_RUN_LINES`。今の workflow で使っている 12 行だけ) に完全一致しなければ fail。install の行と 2 つの gate の行は、
その step の run がその 1 行だけで、install の step の直後の step が同じ root の実体 gate、install より前の step に
lockfile-gate を置く。**npm / npx / gate の名前を run の中の説明文やコメントに書かない** (書くなら run の外の YAML コメントにする)。
新しい npm の呼び出しが要るときは許可リストに 1 行足し、PR レビューで決める。許可した行の実行のされ方を変える設定も止める:

- workflow / job / step の `env` に `npm_config_*` (大文字小文字を問わない・取得元や ignore-scripts を差し替える) を置かない。
  env が mapping でなければ fail (式など。flow 形式・引用符付きの key は YAML として読んで key を見る)。
- install・lockfile-gate・実体 gate の step の `if:` は、無いか、install の step と同じ 1 行の文字列だけ (job の `if:` は対象外)。
- パイプを含む `npm run build 2>&1 | tee build.log` は、step の run 全体が ci.yml の build の step の固定テンプレート
  (`PIPEFAIL_BUILD_RUN`・コメント行も含めた行の並び) と完全一致するときだけ許す。
- workflow / job の `defaults:` (run.shell / run.working-directory) を使わない。npm / npx / gate の名前を含む行がある step に
  `shell:` を付けない (install と実体 gate の step は working-directory も不可)。

allowlist の追加は「用途・何のための native build か」を 1 行書いて PR レビューで決める。lockfile-gate が
`stale` と出した名前 (もう install script を持たない) は一覧から外す。ローカルで CI と同じ手順を再現する:

```bash
node scripts/lockfile-gate.mjs
npm ci --ignore-scripts
node scripts/installed-scripts-gate.mjs --rebuild node_modules
```

## 8. Sentry observability の前提条件

DEPLOY_CHECKLIST §3.2 の Alert Rules はすべて Sentry が event を受信していることが
前提。以下を **deploy 前に Vercel Project Settings で確認**:

| 環境変数 | 役割 | 未設定時の挙動 |
|---|---|---|
| `NEXT_PUBLIC_SENTRY_DSN` | client + server 双方の Sentry init key | `instrumentation.ts` / `instrumentation-client.ts` が `Sentry.init` を呼ばず、`Sentry.*` が no-op に degrade。**console fallback のみで Sentry には 1 件も送られない** |
| `SENTRY_AUTH_TOKEN` | source map upload | 未設定でも runtime は動く、ただし stack trace が minified |

**確認手順**:
```bash
# Vercel CLI で production env を一覧 (要 vercel login)
vercel env ls production | grep SENTRY
```

DSN 設定状況を未確認のまま deploy すると **alert rule が永遠に発火しない silent
failure** に陥る。`lib/logger.ts` 冒頭のコメント (DSN 未設定時) と一致する degrade 設計
だが、deploy 前に必ず 1 度確認する。

## 9. Kaia chain (JPYC × chainId 8217) 投入 SOP

2026-05-23 demand 顕在化を受けて Kaia 対応を main に投入。本節は **新規 Kaia
deploy 前** または **Kaia 関連変更 deploy 前** に確認する SOP。Polygon 経路と
独立しているため、Kaia でトラブルが出ても Polygon 経路には影響しない。

### 9.1 contract bytecode + EIP-2612 permit 検証 (deploy 前 自動 script)

`scripts/verify-kaia-jpyc.mjs` で 14 項目を一括検証 (bytecode 存在 / ERC-20
標準 7 関数 / name+symbol+decimals が JPYC v3 spec / EIP-2612 permit 3 関数 /
JPYC v3 cross-chain consistency)。

```bash
# Kaia mainnet 上の JPYC contract 検証 (hard-code default address 0xE7C3…3c29)
node scripts/verify-kaia-jpyc.mjs

# Kairos testnet
node scripts/verify-kaia-jpyc.mjs --testnet

# 明示的に address / RPC を指定 (kaiascan.io から取得した address での先行確認)
node scripts/verify-kaia-jpyc.mjs --address 0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29 \
  --rpc https://public-en.node.kaia.io
```

- [ ] `verify-kaia-jpyc.mjs` (mainnet) → 全 14 項目 pass で exit 0
- [ ] `verify-kaia-jpyc.mjs --testnet` (Kairos) → 全 14 項目 pass で exit 0
- [ ] DOMAIN_SEPARATOR() の値が JPYC 公式 docs (もしあれば) の値と一致
- [ ] 既知の Polygon address との一致 (script 内で自動報告、確認は人手)

**2026-05-22 実測**: Kaia mainnet `0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29`、
ERC-20 + permit selector 全 OK。`DOMAIN_SEPARATOR()` のみ revert を観測したが、
OpenPay は **permit を使わず transferFrom 直接呼び** (既存 Polygon JPYC v3 と同
経路) のため影響なし。permit 経路を使う上流統合を将来追加する場合は再評価。

### 9.2 Pimlico Kaia bundler capability 検証 (自動 script)

`scripts/verify-kaia-pimlico.mjs` で 5 項目を Kaia mainnet + Kairos testnet 両
方で検証 (endpoint 到達性 / supportedEntryPoints v0.7 / chainId 一致 / 3 tier
gas price / pimlico_getUserOperationStatus)。

```bash
NEXT_PUBLIC_PIMLICO_API_KEY=<key> node scripts/verify-kaia-pimlico.mjs
```

- [ ] 全 5 × 2 = 10 項目 pass で exit 0
- [ ] gas price standard tier ≪ `NEXT_PUBLIC_GAS_CEILING_KAIA_GWEI` 設定値

**2026-05-22 実測**: Kaia mainnet + Kairos testnet 共に EntryPoint v0.6/v0.7/
v0.8 対応、standard 31.5 gwei (default ceiling 50 gwei 内、margin 60%)。

### 9.3 Pimlico sponsorship policy (Kaia 用)

`NEXT_PUBLIC_PIMLICO_SPONSORSHIP_POLICY_ID` の 1 つの env が全 chain で共用
される設計 (`lib/pimlico.ts`)。Pimlico の sponsorship 機構は cross-chain で
動作するため、chain ごとに別 policy / 別 env を持つ必要はない。

**2026-05-23 確認済 (Pimlico dashboard)**:
- Sponsorship Policy: 「**All Chains**」トグル ON → Polygon (137) + Kaia
  (8217) + Kairos (1001) + Base / Arbitrum / Optimism mainnet & testnet 全部
  含めて 1 policy で受理
- Billing: **Credit Balance (USD unified)** — sponsor された UserOp の native
  gas cost を Pimlico が実時換算で USD 引き落とし、chain 別 deposit 不要
- Pimlico Kaia capability (`scripts/verify-kaia-pimlico.mjs`): standard
  31.5 gwei (実測)、1 tx ≈ $0.01、Polygon の 1/5 で sponsorship 経済性は良好

確認 checklist (新規 Kaia 関連改修時に再走らせる):

- [x] Pimlico dashboard で sponsorship policy が chainId 8217 (Kaia mainnet)
      と 1001 (Kairos testnet) を許可している (All Chains ON で達成)
- [x] Credit Balance > $0 (Polygon 動作実績で確認済)
- [ ] (新規 chain 追加時のみ) Pimlico dashboard で当該 chain が Active に
      なっていること、policy で chain が受理されること、balance が
      sponsorship 想定量に対し十分であること

**2026-10-12 から Disabled (現状)**:
- 平常運用では JPYC は EIP-3009 relay を通るため、この policy を使わない。分配 (split) と JPYC の組み合わせは #824 で塞いだ。
- `NEXT_PUBLIC_ENABLE_JPYC_EIP3009` を OFF にするなど、JPYC が sponsorship の fallback に戻る変更をするときは、**先に** Pimlico dashboard で policy を Enabled に戻す (Disabled のままだと fallback の UserOp が全て拒否される)。
- 上限は $10 total・per user と per op は $0.1、対象チェーンは Polygon と Kaia。


### 9.4 Kairos testnet 実 UserOp smoke (手動、要 funded EOA)

script で自動化できない部分: 実 Smart Account の EIP-7702 delegate + UserOp
submit。**JPYC Faucet が Kairos 対応 (2026-05-18 公式)** で大幅に軽量化:

- https://prtimes.jp/main/html/rd/p/000000316.000054018.html

```bash
# Step 1: Kairos 用 JPYC を JPYC Faucet から取得 (公式 URL は JPYC docs 参照)
# Step 2: 同 EOA の Kairos KAIA gas を Kairos public faucet から取得
# Step 3: OpenPay を Kairos 向けに起動 (hard-code default で動作、env override 不要)
NEXT_PUBLIC_NETWORK_ENV=testnet \
NEXT_PUBLIC_KAIROS_RPC_URL=https://public-en-kairos.node.kaia.io \
npm run dev
# → /pay?to=...&token=jpyc&chain=kaia&amount=1 で sponsored gasless 経路を実機 submit
```

- [ ] JPYC Faucet (Kairos) から testnet JPYC 取得
- [ ] UserOp submit → receipt 取得まで通る
- [ ] sponsorship paymaster の policy id が Kairos でも適用される
- [ ] Sentry に `gas_congested` 等の予期せぬ event 無し

### 9.5 gas ceiling tune (実測値、運用中の継続作業)

```bash
# Pimlico fast tier の Kaia mainnet quote を 1 週間サンプリングし、
# 安全側 50 gwei 既定値 (lib/gasCeiling.ts) が妥当か確認。
# spike 時の最大値 + α を ceiling に設定。
NEXT_PUBLIC_GAS_CEILING_KAIA_GWEI=<observed_max>
```

> **重要 (案A / collect-at-ceiling): gas ceiling は 2 役を兼ねる。**
> sponsorship (JPYC) では `useGasQuoteJpyc` が **ceiling 価格を徴収基準**に使う
> (live price ではない)。**保証は PRICE 次元のみ**: `assertGasCeiling` (fast tier)
> が ceiling 超を reject、submit は standard tier 支払いなので `standard ≤ ceiling`
> → 徴収の ceiling 価格 ≥ 実支払い価格 + rate buffer のクッション。**GAS UNITS
> 次元は無条件保証ではない**: 徴収は固定 overhead (200k) 見積で、実 UserOp の units
> が超え (multi-recipient split で transfer 本数増) かつ congestion で standard が
> ceiling 近くまで上がる稀ケースでは徴収 < 実費になり得る。平常時は ceiling/standard
> 比 (Polygon ~3.3x) + rate buffer (POL +37%) で十分カバー。**副作用として ceiling は
> 「混雑 block 閾値」と「徴収価格」を同時に決める** coupling — 下げると徴収額 (顧客/
> 店主負担) 減 but spike reject 増、上げると逆。徴収額は決済額に連動しない
> (gas units × ceiling 価格 × rate) インフラ実費。

- [ ] 1 週間 sampling で 平常 P99 gas price 記録
- [ ] sponsorship 経済性確認 (price 次元は構造的に保護、平常時の over-collect 幅
      = ceiling / 実 standard price 比を許容範囲か確認)
- [ ] **units 次元の残存リスク監視**: 実 sponsored gas (Pimlico 請求) vs 徴収
      gasAmount の差分を log/Sentry で観測。split 利用時に under-collect が頻発
      するなら overhead を call 本数でスケール or rate buffer を厚くする運用判断。
- [ ] env 投入後 Sentry の `gas_congested` × chainId:8217 発生率 < 0.1%
- [ ] 規約 / 特商法に「ネットワーク手数料は混雑時上限価格で固定徴収・余剰返金なし」
      の開示を反映済か確認 (UI 文言は gaslessHintJpyc / gasInfoJpyc に実装済)

### 9.5b native → JPYC rate 検証 (POL / KAIA、本投入前 必須、月次継続)

`hooks/useGasQuoteJpyc.ts` の `DEFAULT_POL_JPYC_RATE` / `DEFAULT_KAIA_JPYC_RATE`
は両方とも実勢に追従させる必要がある。2026-05-23 user 確認値:

| native | 実勢 USD | 換算 (¥159/USD) | over-collect 政策 | default |
|---|---|---|---|---|
| POL | $0.092 | **¥14.6** | +37% (volatility buffer 厚め) | **20n** |
| KAIA | $0.07 (1.34 KAIA = $0.07) | **¥8.21** | +22% | **10n** |

env override で月次調整、未設定時は default フォールバック。

```bash
# 市場価格を取引所 / CoinGecko 等で確認 (例: 2026-05-23 時点 上記表)
# env 上書きが必要な場合 (実勢 ±30% 以上 drift 時):
vercel env add NEXT_PUBLIC_POL_JPYC_RATE production
vercel env add NEXT_PUBLIC_KAIA_JPYC_RATE production
# 例: 実勢 ¥30/POL に上昇 → NEXT_PUBLIC_POL_JPYC_RATE=36 (+20% over)
# Redeploy で baking
```

- [x] **2026-05-23**: POL=¥14.6 / KAIA=¥8.21 確認、default をそれぞれ `20n` /
      `10n` に設定済 (commit: LARP audit 反映)
- [ ] env で更に locked-in したい場合 `NEXT_PUBLIC_*_JPYC_RATE` に明示値を設定
- [ ] 両 chain 経路で実 wallet 1 件 smoke、「ネットワーク手数料見積」が想定
      範囲で表示されるか目視:
  - Polygon: 200_000 × 250 gwei × 20 = 1e18 wei JPYC ≈ **1.0 JPYC**
  - Kaia: 200_000 × 31.5 gwei × 10 = 6.3e16 wei JPYC ≈ **0.063 JPYC**
- [ ] 月次で両 native 価格を再確認、±30% 以上 drift したら env 更新 + 必要なら
      `DEFAULT_*_JPYC_RATE` も commit で追従

env 未設定時の default は両 chain とも over-collect 側に倒している (under-collect
= OpenPay 損失より安全寄り)。運営手数料 1.0% が gas 換算誤差の 100x 大きいため
ズレは UX 上の数値表示問題に留まる。

**rate 変更時の 6 箇所同期 update** (stale 化防止、2026-05-23 audit で「4 箇所」
claim が漏れ ありと判明、6 箇所に拡張):
1. `hooks/useGasQuoteJpyc.ts` の `DEFAULT_*_JPYC_RATE` + 根拠 comment
2. `tests/hooks/useGasQuoteJpyc.test.tsx` の期待値 (×N、test 名内の数値も)
3. `.env.local.example` の env 説明コメント
4. 本 §9.5b の表 + smoke 期待値
5. `lib/env.ts` の `polJpycRate` / `kaiaJpycRate` docstring
6. `lib/gasCeiling.ts` の Polygon ceiling 説明 ("1 tx あたり最大 〜N JPY" 計算式)

`grep -rE "POL.*[0-9]+.*JPY|KAIA.*[0-9]+.*JPY|6[0-9]n|2[0-9]n.*JPY" lib hooks .env.local.example docs/DEPLOY_CHECKLIST.md tests`
で漏れ検出可能 (rate 数値が hardcode された箇所を網羅 grep)。

### 9.6 MAv2 + Kaia defensive UI (実装済)

MAv2 経路は Pimlico Kaia 非対応で早期 throw される (`IncompatibleSmartAccountError`・
i18nKey `errorMav2KaiaPolygon`・commit `7ee8bc4`)。画面は Payment/Tip/Checkout の 3 form とも
`SmartAccountFallback` の banner を出す (/pay・/checkout は「通常決済に切替」・/tip は
「このウォレットではチップを送れません」)。`errorMav2KaiaPolygon` の名前の文 (「Polygon / Base /
Arbitrum / Optimism 等の他チェーン版をご利用ください」) は 3 form の namespace にあったが、画面に
描かれていなかったので消した (2026-11 第 10 回レビュー PR-28a)。i18nKey は error の種類の名前として
コードに残る。

**注意**: HashPort wallet は Kaia 非対応 (Ethereum/Polygon/Base/BNB/Avalanche/
Arbitrum/Aptos のみ) のため、本ガードは現時点で実発火しない defensive 実装。
将来 MAv2 系 wallet (Alchemy Account Kit 採用の他 wallet 等) が Kaia 対応した
場合に sponsorship 不能を fail-safe で案内する役割。

- [x] `lib/smartAccount/mav2.ts` chainId 8217/1001 で `errorMav2KaiaPolygon`
      i18nKey throw
- [x] i18n message を `messages/{ja,en}.json` の Payment/Tip/Checkout 3
      namespace に追加 → 描かれていなかったので PR-28a で削除 (画面の文は
      `SmartAccountFallback` namespace)
- [x] `tests/lib/i18nKeys.test.ts` で 6 件全て存在を fence → PR-28a で
      「smart account の error の 7 つの名前の文が messages に無い」の fence に替えた
- [ ] **将来 MAv2+Kaia wallet 出現時**: Sentry
      `smart_account.mav2_kaia_rejected` の実発火を観測したら、当該 wallet で
      実機 QA + 文言再確認

### 9.7 監視 / alert 追加

logger.warn による Sentry observability は既に code 側で実装済:

- `smart_account.mav2_disabled` (MAv2 wallet × flag off、HashPort 等の運用シグナル)
- `smart_account.unknown_delegation` (未知 delegate)
- `smart_account.mav2_kaia_rejected` (MAv2 × Kaia chain、新 wallet が Kaia 対応した signal)
- 既存 `gas_congested` event (chain 共通)

Sentry dashboard 側で alert rule を追加 (code change なし、dashboard 操作のみ):

- [ ] `event:"smart_account.mav2_kaia_rejected"` の発火頻度を週次 alert
- [ ] `gas_congested` × `chainId:8217` filter (既存 polygon rule の複製)
- [x] Pimlico Kaia EntryPoint 0.7 deposit を監視 — `PIMLICO_PAYMASTER_KAIA`
      設定時に 6h cron で確認する。0.8 deposit も追加参照し、
      `ALERT_THRESHOLD_KAIA_V08` 設定時だけ通知対象にする (§11.2)。
- [x] /api/log/payment に kaia chain 集計を追加 — 2026-05-23 完了:
      `GET /api/log/payment/stats` を新設 (Bearer auth)、chain × token 別の
      GMV / success / reverted / error 集計と chainId / since filter を提供。
      raw export は既存 `/api/log/payment/export` のまま

### 9.8 Rollback path

hard-code default を採用しているため env 削除だけでは止まらない。代わりに:

```bash
# 緊急時の rollback path (any one of):

# (a) 該当 commit を revert (一番 clean)
git revert <feat-kaia-jpyc commit hash>
git push origin main

# (b) Vercel dashboard で前 deployment へ promote (最速、UI 1 click)
# Vercel → Deployments → 前の successful build → "Promote to Production"

# (c) hard-code を local で空 string に書換 → `lib/tokens.ts` で kaia
#     deployment skip → UI から chain chooser button が消える
#     (= partial rollback、git revert より局所的)
```

- [ ] revert / promote 経路の動作を staging で 1 度確認 (git revert は dry-run
      推奨)
- [ ] Vercel deployment 一覧で過去 successful build が delete されていないこと


## §10 Cross-chain USDC Receive (Phase 1-3 投入後の E2E 検証)

[[cross-chain-usdc-receive]] phase 1-3 を本線投入 (2026-05-24)。spec / EIP-712
typehash regression guard / unit + integration test は全 green だが、
**Circle 実 attestation API + GatewayMinter / CCTP V2 contract への mint は
production code path として一度も実走していない** (LARP audit B1 で明示)。
operator は以下の order で testnet → mainnet 段階検証を実施する。

### §10.1 Hard gate 1: HashPort wallet (Alchemy MAv2 + EIP-7702) compatibility

OpenPay 主要ターゲット (memory: [[project_hashport_target]]) で動かなければ
phase 2 本線 UX は事実上意味を成さない。

2026-11-12: この手順の画面だった実験ページ (`experimental` 配下の cross-chain の demo) と、その mount を決める env は
削除した (第 10 回レビュー F-11)。OpenPay に Gateway へ預け入れる画面は無いので、下の deposit は OpenPay の外で行い、
署名から先は §10.4 と同じく本線の `/pay` の CrossChainHint で確かめる (本線の Gateway 経路は
`NEXT_PUBLIC_ENABLE_GATEWAY_CROSS_CHAIN` が ON の build でだけ出る。削除後、この節はまだ通していない)。

- [ ] HashPort wallet を testnet (Polygon Amoy) で connect
- [ ] GatewayWallet.deposit (Polygon Amoy USDC を 1 USDC pre-deposit)
- [ ] 13-19 分待って Gateway balance 反映確認
- [ ] BurnIntent EIP-712 sign が wallet 上で完了する (HashPort UI で承認可能か)
- [ ] sign を attestation API に POST → attestation 取得成功
- [ ] dest (Base Sepolia) chain に switch + GatewayMinter.gatewayMint
- [ ] dest で USDC が merchant address に着金確認 (block explorer 1 入金 tx)
- [ ] **NG なら**: 別 wallet (MetaMask EOA) で同じ flow を試して挙動差分を log、
      HashPort 個別の不具合か共通の不具合か切り分け

### §10.2 Hard gate 2: 日本 IP から Circle attestation API access

- [ ] 日本 IP (自宅 / data center)、JP region VPN 不使用で
      `curl https://gateway-api-testnet.circle.com/v1/balances` を POST
- [ ] 200 OK (or 4xx の business error) が返ること、403 や 500 等の geo block
      indicator がないこと
- [ ] mainnet `https://gateway-api.circle.com/v1/balances` も同様検証
- [ ] iris `https://iris-api-sandbox.circle.com/v2/messages/6?...` も 200
- [ ] **NG なら**: Vercel server-side proxy 経由 (server fetch) で回避するか
      検討 (Vercel リージョンは us-east、Circle API 動作実績 region)

### §10.3 Soft gate: Gateway burn intent の source 有効期間 (X13)

署名直前に source GatewayWallet の `withdrawalDelay()` を読み、
`maxBlockHeight = source head + withdrawalDelay + 10% (切上げ)` とする。
これは burn intent の期限であり、destination attestation の期限とは別。

Gateway API 応答後に、残高がある source の readiness probe を並列で実行する。
RPC が応答しない場合、balance query に最大約 3 秒の待ち時間が加わる。
購入者向け chooser は readiness 検証済みの Gateway option だけを表示する。

- [ ] Polygon Amoy source で live delay + margin が署名内容へ反映され、Circle が受理する
- [ ] **Arbitrum Sepolia source** では source RPC の `l1BlockNumber` を使い、L2 height を使わない
- [ ] delay / Arbitrum L1 height の読取失敗時は該当 Gateway 経路を提示せず、署名もしない
- [ ] `NEXT_PUBLIC_CROSS_CHAIN_BLOCK_OFFSET_DEFAULT` の小さい値は delay + margin に
      切り上げられ、大きい値だけが有効期間を延長する (2^255 以上は無視)
- [ ] 保存済み merchant attestation があれば、readiness probe が失敗して option が
      消えても、reload 後に committed lock が復元される

### §10.4 mainnet smoke (testnet 全 OK 後)

- [ ] 自身の wallet で 1 USDC (mainnet) を Circle Gateway に deposit
- [ ] OpenPay 本線 `/pay?to=<self>&token=usdc&chain=base&amount=1` で
      Gateway path が CrossChainHint に表示される
- [ ] Pay button click → 全 step (sign / attest / switch / mint) 完走
- [ ] dest chain で 1 USDC 着金 + paymentLog で bridge='gateway' 記録確認
      (admin endpoint /api/log/payment/stats?since=YYYY-MM-DD で確認)

### §10.5 CCTP V2 Fast Transfer 実機検証

- [ ] testnet (Arbitrum Sepolia 残高あり、target Base Sepolia) で CCTP V2 path
      が CrossChainHint に表示される
- [ ] Pay button click → approve + burn + iris poll + receiveMessage 完走
- [ ] dest chain で USDC 着金 + bridge='cctp-v2' 記録

### §10.6 Sentry alert 設定

**前提確認**:
- [ ] Vercel production env で `SENTRY_DSN` (or `NEXT_PUBLIC_SENTRY_DSN`) が
      設定済か確認。**未設定の場合 `lib/logger.ts` の Sentry.captureMessage は
      silent no-op となり alert は飛ばない**。

**alert 登録** (正本 = `scripts/setup-sentry-alerts.mjs` の `RULES`。Sentry のアラートは Workflow Engine の
workflow で、script は `/api/0/organizations/{org}/workflows/`・`/detectors/` を使う。旧 Issue Alert Rules API
(`/projects/{org}/{project}/rules/`) は 2026-09-24 に Sentry 本体から削除され 404 を返す):
- [ ] `SENTRY_AUTH_TOKEN` (scope は Alerts: Read & Write = `alerts:read` + `alerts:write`)・`SENTRY_ORG_SLUG`・
      `SENTRY_PROJECT_SLUG` (slug か数値の project ID) を入れ (token は `read -s SENTRY_AUTH_TOKEN && export
      SENTRY_AUTH_TOKEN` で画面と履歴に出さない)、`node scripts/setup-sentry-alerts.mjs --dry-run` で計画
      (create / update / keep / skip / retire / 管理外) を確認 (GET だけ・何も変えない)
- [ ] 計画の前に出る `Issue Stream detector: id=…` が project の Issue Stream (Sentry → Monitors) であることを確認
      (workflow はこの detector を通して project に結び付く)
- [ ] `node scripts/setup-sentry-alerts.mjs` で適用 (無い workflow は POST、同名または旧名 `legacyNames` の
      workflow は条件・environment・frequency・detector が違えば PUT で更新 = 再実行で収束)。PUT は送った条件と
      通知先で置き換えるので、既存の通知先 (メールの宛先・Slack 等の actions) と owner は script が引き継ぐ
      (計画の `[actions 保持: …]`)。通知先を変えるのは Dashboard で
- [ ] もう一度 `--dry-run` で `create 0 / update 0` を確認
- [ ] `retire` に出た workflow (発火元が無くなったもの・`RETIRED_RULE_NAMES`) は script が削除しないので Sentry
      Dashboard → Alerts で手動削除。`管理外` (RULES に無い名前: Sentry 既定の通知・Dashboard で手で作ったもの) には
      触らない
- [ ] Dashboard で無効化中の workflow は既定では更新しない。計画の `! skip` を見て、再有効化してよいものだけ
      `--include-disabled` で更新 (`enabled: true` で送る)
- [ ] 同じ name の workflow が複数あると script は止まる (Sentry の name に一意制約は無い)。Dashboard で重複を
      消すか名前を変えてから再実行
- [ ] Sentry Dashboard → Alerts で `RULES` と同数の alert・environment=mainnet を目視確認

**threshold の考え方** (2026-10-10 第 7 回レビュー E6 で較正):
- 旧閾値「alpha 想定 1000 tx/h の 5%」は実トラフィック (外部の実購入が月数件) では決済が
  全滅しても届かなかった。money-path は閾値 0 (1 件目で通知・同じ issue への再通知は 1h に 1 回)、
  一過性や客側の失敗が混ざるものは 2〜3、客のブラウザ由来は 10。
- 再較正は Sentry → Issues の実頻度を見て `RULES` を直し、`--dry-run` で差分を見てから適用
  (旧 workflow の削除は不要)。
- workflow の trigger は `every_event` (event ごとに評価)。Dashboard で新規作成したときの既定の trigger
  (新しい issue・resolved・escalates・regresses) は issue の状態が変わったときしか評価しないので、続いている
  issue の 2 件目以降では鳴らない。閾値つきの通知を Dashboard で作るときも trigger を
  「An event or issue activity is captured」にする。

**動作確認**:
- [ ] テスト event を 1 度発火させて alert 通知が来ることを目視確認

### §10.6b Cross-chain kill switch — 真の "instant" 経路

**重要 (audit で誤記訂正)**: `NEXT_PUBLIC_CROSS_CHAIN_DISABLED=true` は
Next.js 仕様で build-time env (client bundle へ inline)。Vercel env の変更だけでは
配信済み bundle は変わらない。変更後に再ビルド・再デプロイが必要で、**instant ではない**。

**緊急時の優先順位**:
1. **Vercel Instant Rollback** (Dashboard → Deployments → 対象 deployment のメニュー →
   "Instant Rollback"、rebuild 不要、**全機能巻き戻し**)。cross-chain 無効化済みの
   正常 deployment が存在する場合に使う。外部障害時にその build がなければ 2 を使う。
2. **`NEXT_PUBLIC_CROSS_CHAIN_DISABLED=true`** を設定し再ビルド・再デプロイ。
   必要なら完成した deployment を "Promote to Production" で本番へ反映する。
   cross-chain だけを無効化し、他機能は最新版を維持する。

**検証**:
- [ ] staging で env=true 設定 → rebuild 完了後に `/pay?token=usdc&amount=10`
      で CrossChainHint が表示されないことを確認
- [ ] Vercel Instant Rollback 経路を 1 度試して所要時間 (~10s 目安) を計測、
      運用 SOP として記録

### §10.6c Supply chain / npm audit

詳細は [`docs/SUPPLY_CHAIN_RISKS.md`](./SUPPLY_CHAIN_RISKS.md) 参照。

**2026-05-24 deploy 時点 baseline**:
- 47 vulnerabilities → 29 (12 low / 30 mod / 5 high → 13 low / 16 mod / **0 high**)
- HIGH 5 件全て解消 (js-cookie / ws / postcss-devDep override 経由)
- 残 29 件は 2 root (postcss-in-Next、uuid-in-MetaMask/WalletConnect) からの transitive で、本 OpenPay の使用形態では実 exploit パスなし (詳細は SUPPLY_CHAIN_RISKS.md)

**operator 四半期 task**:
- [ ] `npm audit --omit=dev` 実行、新規 HIGH/CRITICAL が無いことを確認
- [ ] `docs/SUPPLY_CHAIN_RISKS.md` の "Re-evaluate trigger" 各 upstream release を確認
- [ ] Next.js (postcss 内部 bump) / Alchemy / MetaMask / WalletConnect / Solana が patch 版を release していれば `npm install` で自動解消されるか確認

### §10.7 Production opt-out 経路の確認

- [ ] QrGenerator の crossChain toggle OFF で URL に `crossChain=false` が付き、
      該当 QR scan 時に CrossChainHint が表示されないこと
- [ ] 本線 UX の direct path (USDC 同一 chain 送金) が cross-chain 機能投入後
      も regression なく動くことを 1 度確認

### §10.8 Phase 4a: Ethereum L1 USDC 受信 chain 追加 (2026-05-24 投入)

phase 4a-1 で USDC 受信 chain を 4 → 5 chain に拡張 (Ethereum L1 追加)。SBI VC
トレード等の merchant 出庫先が L1 限定のユースケース対応。

**重要な制約**:
- Ethereum L1 USDC も Pimlico v2 ERC20 paymaster 対応 (2026-05 解禁)。gasless / standard
  両 mode 利用可。
- Ethereum L1 mainnet gas は他 chain より 1-3 桁高い ($1-5/tx 想定)。smoke は
  **0.5-1 USDC** の小額で済ませ、本 smoke のために 不要な large value tx を
  送らない (gas は L2 chain と比べてマージン消す方向に効く)。

**operator 設定**:
- [ ] Vercel env で `NEXT_PUBLIC_ETHEREUM_RPC_URL` を Alchemy / Infura 等の
      production-grade RPC に設定 (public RPC は rate limit に弱い、cross-chain
      の balance fetch で 12 chain 並列 query 時に 429 リスク)
- [ ] testnet env では `NEXT_PUBLIC_SEPOLIA_RPC_URL` を同様に設定
- [ ] `NEXT_PUBLIC_USDC_ETHEREUM_MAINNET_ADDRESS` は hard-code default
      (`0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`) のままで OK、emergency
      address 変更時のみ env override 設定 (Circle 公式アドレス変更は事前告知あり)

**testnet 検証**:
- [ ] `/pay?to=<self>&token=usdc&chain=ethereum&mode=standard&amount=0.1` で
      QR 生成 → MetaMask (Sepolia) で 0.1 USDC 支払い → Sepolia 着金確認
- [ ] gasless flag を URL で強制 (`mode=gasless` を直接付与) して reject
      されることを確認 (parser が "gasless mode 非対応" error を返す)
- [ ] QrGenerator UI で chain=Ethereum 選択時に payMode セレクターの gasless
      button が grey-out + 自動 standard に切替わることを確認
- [ ] cross-chain: Polygon Amoy USDC 残高あり buyer で
      `/pay?...&chain=ethereum&mode=standard&amount=0.1` 開く →
      CrossChainHint が "Gateway 経由で domain 7 → domain 0" を提案
      (現状は domain 番号表示、chain 名表示への置き換えは後続 task)

**mainnet smoke** (testnet 全 OK 後):
- [ ] 自身の wallet で 0.5 USDC (Ethereum L1) を保有
- [ ] `/pay?to=<self>&token=usdc&chain=ethereum&mode=standard&amount=0.5`
- [ ] MetaMask / Rabby / Frame 等の EOA で支払い → Ethereum L1 着金 (gas は
      ~$1-3 想定、blocknative 等で事前 confirm)
- [ ] paymentLog に bridge=undefined (direct path) + chainId=1 で記録される

**HashPort 互換性**:
- HashPort wallet は Ethereum/Polygon/Base/BNB/Avalanche/Arbitrum/Aptos 対応
  (memory: [[project_hashport_target]])。Ethereum L1 も対応 chain に含まれる
  ため、phase 4a の direct path (standard mode の EOA transfer) は HashPort
  でも動作するはずだが、L1 上の AA / gasless は未検証。
- [ ] HashPort wallet (Ethereum L1) で `/pay?...&chain=ethereum&mode=standard`
      の direct path が完了することを確認
- [ ] HashPort は MAv2 (7702 delegate) なので standard EOA send が AA に乗らず
      生 EOA send で動くか実機確認 (eth_sendTransaction 経路で動くはず)

### §10.9 Phase 4b-1: Avalanche + Unichain buyer-only chain 追加 (2026-05-24 投入)

phase 4b-1 で **buyer 側 USDC source chain** を 5 → 7 chain に拡張 (Avalanche
C-Chain + Unichain)。当時の merchant 受信 chain は 5 chain。現在は Avalanche を含む 6 chain、
Arc flag ON 時は 7 chain (Arc は通常決済のみ・cross-chain 対象外)。Unichain は受取 chooser に出ない。

**設計**:
- `CrossChainTarget.role`: `'merchant-and-buyer'` (5 chain) / `'buyer-only'` (2 chain) で区別
- `CROSS_CHAIN_TARGETS` (lib/crossChain/config.ts) は 7 entry、`MERCHANT_RECEIVE_TARGETS` は merchant 用 filter 結果 (5 entry)
- buyer wallet が Avalanche / Unichain に繋がっている → CrossChainHint balance fetch で 7 chain 並列 query、Gateway source として最適 chain を選択
- merchant URL `chain=avalanche` 等は URL parser が reject (isValidChainSlug が false)
- Avalanche/Unichain USDC は `paymasterMode='unavailable'` (Pimlico 未対応 + buyer-only chain で gasless 不要)

**operator 設定**:
- [ ] Vercel env で `NEXT_PUBLIC_AVALANCHE_RPC_URL` / `NEXT_PUBLIC_UNICHAIN_RPC_URL`
      を production-grade RPC (Alchemy / Ankr 等) に設定 (12 chain 並列 balance
      fetch で public RPC 429 リスク)
- [ ] testnet env では `NEXT_PUBLIC_AVALANCHE_FUJI_RPC_URL` / `NEXT_PUBLIC_UNICHAIN_SEPOLIA_RPC_URL` を同様に設定
- [ ] `NEXT_PUBLIC_USDC_AVALANCHE_MAINNET_ADDRESS` / `NEXT_PUBLIC_USDC_UNICHAIN_MAINNET_ADDRESS`
      は hard-code default のままで OK (Circle 公式アドレス変更時のみ env override)

**testnet 検証**:
- [ ] Avalanche Fuji faucet で USDC ゲット
- [ ] `/pay?to=<self>&token=usdc&chain=base&amount=0.5` を Avalanche Fuji 接続済 wallet で開く
- [ ] CrossChainHint が "Gateway 経由で domain 1 → domain 6" を提案
      (現状 domain 番号表示、chain 名表示への置き換えは別 task)
- [ ] Pay button click → 全 step (sign / attest / switch / mint) 完走、Base Sepolia 着金確認
- [ ] Unichain Sepolia 経由でも同 flow を 1 度確認
- [ ] **merchant chooser に Avalanche/Unichain が出ない** ことを QrGenerator UI で再確認
      (USDC button 押下後の chain chooser が 5 ボタンのみ)
- [ ] URL `/pay?token=usdc&chain=avalanche` を直接叩いて 400 (invalid chain) を確認

**mainnet smoke** (testnet 全 OK 後):
- [ ] Avalanche / Unichain mainnet で USDC を 1-2 USDC 保有 (CEX から少額引出)
- [ ] 同 flow で Base mainnet に Gateway path で着金 1 周完了
- [ ] paymentLog に bridge='gateway' + sourceChainId=43114 (or 130) で記録される

**HashPort 互換性 (要確認)**:
- HashPort wallet は Avalanche C-Chain 対応 (公式: Ethereum/Polygon/Base/BNB/
  Avalanche/Arbitrum/Aptos)。Unichain は HashPort 非対応の可能性あり (要確認)。
- [ ] HashPort wallet (Avalanche) で BurnIntent EIP-712 sign が完了するか確認
- [ ] HashPort wallet (Unichain) は対応外の可能性 → 確認後に「対応外」記録 or 別 wallet 推奨を UX に反映

### §10.10 Tip widget parity: JPYC × Kaia + USDC cross-chain (2026-05-24 投入)

Payment page と同等の 2 機能を Tip widget (creator embed) に展開:

- **G1**: JPYC × Kaia chain 選択 — TipEmbedGenerator の chain chooser が JPYC 時にも
  表示され Polygon / Kaia から選べる。URL parser は cleanup commit `b5ce61e` で既に
  Kaia accept 済 (resolveChainSlugParam 集約による副次効果)。
- **G2**: USDC cross-chain 受信 — TipForm が CrossChainHint を mount し、fan が
  他 chain (7 chain) の USDC を Circle Gateway / CCTP V2 経由で creator 指定 chain に
  送れる。creator は TipEmbedGenerator の cross-chain toggle で opt-out 可 (default ON)。

共通 hook / component (`useCrossChainPayment`, `CrossChainHint`, `CrossChainSourceChooser`)
を Payment と完全再利用、Tip 専用の新規ファイル無し、後方互換完全保証。

**設計**:
- `TipParams.crossChain?: boolean` 追加、URL は false 時のみ `crossChain=false` を出力
- `TipSettings.crossChain: boolean` 追加 (default true)、旧 schema 救済 sanitize あり
- TipEmbedGenerator: `JPYC_CHAINS` を grid map (`isGaslessSupported` filter 経由)、
  USDC 時のみ crossChain checkbox 表示
- TipForm: `token === 'usdc' && address` で CrossChainHint mount、PaymentForm と同型 props

**operator 検証** (deploy 後 staging で 8 ケース):

JPYC Kaia 系 (4 ケース):
- [ ] `/ja` home の Tip tab で token=JPYC 選択 → chain chooser に Polygon + Kaia 2 ボタン表示
- [ ] Kaia click → 生成 URL に `&chain=kaia` 含まれる
- [ ] 生成 URL を新タブで開く → TipForm header に "Kaia" 表示 (testnet では "Kairos Testnet")
- [ ] (HashPort 非対応のため Pimlico 経由) Kaia 対応 wallet (例: Metamask Kaia 手動 add)
      で接続 → switchChain → preset click → Pimlico sponsorship 経由で gasless 送信成功

USDC cross-chain 系 (4 ケース):
- [ ] Tip tab で token=USDC + chain=Base 選択 → cross-chain checkbox 表示 (default ON)
- [ ] checkbox OFF にすると URL に `&crossChain=false` が乗る
- [ ] cross-chain ON URL を新タブで開いて fan wallet を Avalanche 接続 →
      CrossChainSourceChooser が Avalanche option を提示
- [ ] 「選択したチェーンで支払う」click → Gateway burn → Base 着金 → SuccessPanel 表示

**Sentry observability**:
- 新規 event は無し (既存の `cross-chain.execute.*` / `cross-chain.balance-query.failed`
  が Tip 経路からも発火するだけ)。surface 区別が必要になったら logger context に
  `surface: 'tip' | 'pay'` を追加する余地あり (本 phase 範囲外)。

**Rollback**:
- 共通 component を再利用しているため Tip 単体での feature flag は無い。problem 時は
  該当 commit (3 件: ee428ca / 9090b58 / b98097e) を git revert。CrossChainHint 自体は
  PaymentForm でも live のため、それを破壊しない単一 commit revert は不可。Tip 側の
  問題だけなら TipForm の `params.token === 'usdc' && address` ガードを一時的に
  `false` に短絡する hotfix commit を当てる方が低リスク。

## §10.11 既知の Build noise (修正不要)

- `(node:NNNN) [DEP0040] DeprecationWarning: The 'punycode' module is deprecated`
  — Node.js built-in `punycode` の deprecation 警告。3rd-party transitive deps
  (`node-fetch/whatwg-url`, `node-fetch/tr46`, `uri-js`) が bare `require('punycode')`
  を使うことで Node の built-in (deprecated 版) を解決してしまうため発火する。
  - **影響**: build stderr に warning が出るだけ、build/runtime 機能には無影響
  - **本リポジトリからの修正可否**: ❌ 不可。`package.json overrides` で userland
    `punycode@2.x` を install 済 (`npm ls punycode` で `punycode@2.3.1`) だが、
    Node は bare `require('punycode')` を built-in にしか解決しない仕様のため、
    upstream package 側が `require('punycode/')` 又は ESM `import` に書き換える
    まで消えない
  - **解消経路**: 待つ (Node 24 以降で built-in 削除される予定、それまでに upstream
    bump)、または当該 package を 1 つでも捨てる (eslint→ajv→uri-js の chain は除去
    困難)
  - **CI/operator action**: 不要 (受容済 noise)

## §11 Operator env precondition (本番 active 条件)

DEPLOY 前に operator が **Vercel project env** + **GitHub Actions secrets** に
設定済かを確認すべき env。設定漏れは silent 失敗 (script は no-op、cron は
graceful skip) で気付けないため、`verify-production-config.mjs` で必ず明示確認。

GitHub Actions の運用 secret は environment `main-only` (Settings → Environments・Deployment branches は `main` だけ) に置く。
運用 workflow 7 本 (kv-backup / kv-backup-watch / upstash-usage-watch / pimlico-balance / jpyc-activity-cron /
reverify-cron / post-deploy-verify) はこの environment で動く (`deployment: false` でデプロイの記録は作らない)。
repo 単位の secrets はどのブランチの workflow からも読めるため (2026-10 Gheist: 盗んだトークンで `ci-sync-*` ブランチに
workflow を置き、secrets をログに出して抜く)。同じ名前なら environment の値が repo 単位の値より優先される。

### §11.1 Vercel project env (production scope)

| Env var | 必須? | 未設定時の影響 |
|---|---|---|
| `NEXT_PUBLIC_SENTRY_DSN` | **必須** | browser 側 logger.warn/error が console のみ。本番 error 検知ゼロ (`smart_account.*`, `cross-chain.*`, `payment.*` 全 event 喪失)。**server / edge も同じ変数を読む** (`instrumentation.ts` の `register()` / `onRequestError`) ため、未設定なら Route Handler 側の error 検知もゼロ (/api/log/payment 等の障害が観測不能) |
| `NEXT_PUBLIC_PIMLICO_API_KEY` | **必須** | gasless 決済全 fail (bundler 認証不能) |
| `NEXT_PUBLIC_FEE_RECEIVER_ADDRESS` | **必須** | 案A: JPYC sponsorship のガス代 reimbursement 送り先。未設定で build fail (lib/env.ts:guard)。0x...dEaD fallback に送ると運営が立替えた gas を回収できず赤字 |
| `NEXT_PUBLIC_NETWORK_ENV` | **必須** | `mainnet` 想定 (testnet は preview/dev のみ) |
| `NEXT_PUBLIC_PIMLICO_SPONSORSHIP_POLICY_ID` | **必須** (mainnet) | mainnet では未設定/空で `lib/env.ts` の guard が throw (sponsorship 残高悪用防止)。testnet のみ未設定可 = policy なし運用 (chain ごとの上限なし) |
| `PAYMENT_LOG_ADMIN_TOKEN` | 任意 | `/api/log/payment/export` + `/stats` の Bearer 認証トークン (`app/api/log/payment/_auth.ts`)。未設定なら両 admin endpoint が 503 `admin_token_not_configured` を返し log を取り出せない (`/api/log/payment` への POST 自体は認証不要) |

確認: Vercel dashboard → Project Settings → Environment Variables → Production scope
を目視 + `node scripts/verify-production-config.mjs` で実行時 active を検証。

### §11.2 GitHub Actions repository secrets (Pimlico balance cron 用)

既存の EntryPoint 0.7 監視・しきい値・必須 secret の扱いは維持する。
`PIMLICO_BALANCE_MODE` は不要で、未設定でも従来どおり実行する。
追加の 0.8 deposit は同じ address を参照し、`PIMLICO_PAYMASTER_*_V08` で上書きできる。
0.8 の通知は chain ごとの `ALERT_THRESHOLD_*_V08` を設定した場合だけ有効にする。
未設定なら `::warning::` を出すが、残高ゼロや参照専用の読取失敗でも webhook/exit 1 にしない。
この cron が読む値は EntryPoint の `balanceOf(paymaster)` のみ。

| Secret | 必須? | 未設定時の影響 |
|---|---|---|
| `PIMLICO_PAYMASTER_POLYGON` | **必須** | cron が `Secrets 未設定` で graceful skip、balance 監視ゼロ |
| `PIMLICO_PAYMASTER_BASE` | **必須** | 同上 |
| `ALERT_WEBHOOK_URL` | **必須** | Slack/Discord 通知先 URL、未設定で skip |
| `PIMLICO_PAYMASTER_KAIA` | 任意 (Kaia 投入後は推奨) | 未設定で Kaia chain は monitor 対象外 |
| `PIMLICO_PAYMASTER_POLYGON_V08` / `PIMLICO_PAYMASTER_BASE_V08` / `PIMLICO_PAYMASTER_KAIA_V08` | 任意 | 0.8 読取先の上書き。未設定は既存 address。監視 chain は既存 secret で選択 |
| `ALERT_THRESHOLD_POL_V08` / `ALERT_THRESHOLD_ETH_V08` / `ALERT_THRESHOLD_KAIA_V08` (Actions variables) | 任意 | chain-native 単位。未設定は参照のみ・warning。設定時のみ 0.8 の残高割れ/読取失敗を通知 |

確認:
```bash
gh secret list --repo cipherwebllc/openpay | grep -E 'PIMLICO|ALERT_WEBHOOK'
# 最新 cron run の log で actual balance check 実行を確認:
gh run list --workflow=pimlico-balance.yml --repo=cipherwebllc/openpay --limit 1 --json databaseId \
  | jq -r '.[0].databaseId' \
  | xargs -I{} gh run view {} --repo=cipherwebllc/openpay --log \
  | grep -E 'balance|skip'
```

### §11.3 Sentry alert (一度限り setup・`RULES` を変えたら再実行)

旧 Issue Alert Rules API は 2026-09-24 に Sentry 本体から削除された (https://github.com/getsentry/sentry/pull/121879)。
script は新しいアラート API (Workflow Engine の workflows / detectors) を使う。

```bash
read -s SENTRY_AUTH_TOKEN && export SENTRY_AUTH_TOKEN   # Alerts: Read & Write の token (画面にも履歴にも出さない)
export SENTRY_ORG_SLUG=<org slug> SENTRY_PROJECT_SLUG=openpay   # project は数値の ID でも可
node scripts/setup-sentry-alerts.mjs --dry-run   # 計画だけ (GET のみ)
node scripts/setup-sentry-alerts.mjs             # 適用 (POST / PUT)
node scripts/setup-sentry-alerts.mjs --dry-run   # create 0 / update 0 を確認
```

idempotent — 無い workflow は POST、同名 (旧名 `legacyNames` も) の workflow は差分があれば PUT、
差分が無ければ keep。発火元の無い workflow は `retire` として出すだけ (Dashboard で手動削除)、`RULES` に無い
名前の workflow は `管理外` として触らない。実行後は Sentry Dashboard → Alerts で目視確認。
API が異常応答を返したときは status・メソッド・path と本文のキー名だけを出す。本文の全文 (送った宛先が入りうる) は
`SENTRY_ALERTS_DEBUG=1` を付けて再実行したときだけ表示する。

### §11.4 「verify-production-config.mjs」が 0 件 ✗ で deploy 認可

DEPLOY § 3.1 の smoke 全 pass + `verify-production-config.mjs` が `✅ N/N active` を
返すことが本番 deploy の go signal。1 件でも ✗ なら upstream env を設定するまで
deploy 完了とみなさない。

### §11.6 負荷測定 (本格運用前 必須、scripts/load-test.mjs)

ゼロ依存の負荷スクリプトで LP / market-rates API / payment page を重み付き mix で
叩き、レイテンシ p50/p90/p99・RPS・エラー率を実測する。エラー率 > 上限 or
p99 > 上限で exit 1 (gate 化可能)。

```bash
# preview URL に対して (deploy 済を対象に):
npm run load-test -- --url https://openpay-<preview>.vercel.app -c 20 -d 30 --max-error-rate 0.01 --max-p99-ms 1500
# ローカル build で baseline を取る:
npm run start &  # 別途 build 済前提
npm run load-test -- --url http://localhost:3000 -c 20 -d 15
# 本番 (open-pay.jp) は --allow-prod を付けたときだけ実行でき、並列は 5 まで (第 7 回レビュー E20)。
# Cloudflare の /api 50 req/10s ルールと Upstash のコマンド予算に当たるので、本番は短時間・低並列で:
npm run load-test -- --url https://open-pay.jp --allow-prod -c 5 -d 15
```

ローカル build baseline (2026-05-29 実測、Apple Silicon、concurrency=20 / 12s):
| scenario | rps | p50 | p90 | p99 | err |
|---|---|---|---|---|---|
| LP (/ja) | 308 | 42ms | 53ms | 66ms | 0% |
| market-rates | 184 | 11ms | 17ms | 35ms | 0% |
| payment-page | 121 | 34ms | 43ms | 54ms | 0% |
| **overall** | **613** | — | — | **66ms** | **0%** |

- [ ] **本番/preview URL に対して負荷測定を実行**し、p99 と error_rate が許容範囲か確認
      (本番は Vercel cold start / network 込みで local より遅くなる前提)。market-rates は
      取得元 (Coinbase) の 5 分キャッシュ層の挙動 (cache hit/miss 比) を併せて観察。
- [ ] 想定ピーク同時接続数で error_rate < 1% を確認

### §11.5 Accepted production risks (現状未対処)

| Risk | 現状の緩和 | 将来の選択肢 |
|---|---|---|
| `/api/log/payment` の rate limit は KV 障害時 fail-open (KV 停止中は DDoS で Vercel function 実行費用 spike 可能) | IP hash / 匿名化 prefix ごとに 60 req / 60s (`checkReadRateLimit`)、5 KiB の streamed body cap、78 桁の decimal cap、legacy list 20k 件 cap + 35 日の inactivity TTL、UTC 日次 5,000 件の write budget。超過時は保存だけ省略して 200、`payment-log.daily-budget-exhausted` を日次 SET NX で 1 回警告 | C3/C6: IPv6 /64 bucket・per-IP 日次 sub-budget・KV 非依存の WAF 制限を検討。単一 IP でも約 84 分で日次枠を使い切れ、拒否後も KV コマンドは消費する |
| `setup-sentry-alerts.mjs` 自動実行 CI なし (idempotent script を operator 手動実行に依存) | script は idempotent (同名 rule は差分があれば PUT・無ければ keep)、`RULES` を変えたら `--dry-run` → 適用 | GH Actions workflow に sentry-setup を追加 (SENTRY_AUTH_TOKEN secret 必要) |
| punycode deprecation build warning | §10.11 受容済 noise (修正不能、機能無影響) | upstream packages (whatwg-url / uri-js) が `require('punycode/')` 採用するまで wait |
| **A3 デバイス共通ラッチ (2026-09-03 レビュー裁定・受容)**: 同一端末で wallet を切り替えた同一人物が、状態不明のガスレス送金の直後にもう一方の wallet で再送すると二重支払いになり得る | ラッチは wallet 単位 (端末単位にしていない)。端末単位にすると共用 POS タブレット (店頭の 1 台を客が順に使う) で**他人の支払いを誤って阻止/誤帰属**するため、被害の大きい側を避けている。pending 応答は client の standard fallback を禁止済 (relayRoute) | 再評価トリガ = メトリクスで**同一端末の複数 wallet 利用**が観測されたとき (その時点で端末ラッチ or 端末+wallet の複合キーを再検討) |
| **A6 feeKind 束縛 (2026-09-03 レビュー裁定・受容)**: 改造クライアントは `feeKind` を送らないことで 1%/3% ではなく 2 JPYC フロアだけを払える | @handle 経由の注文は notify の `feeUncollected` で検出できる (受注側に不足が記録される)。@handle を使わない直接利用は現状ほぼ皆無で、実損は最大でも 1 注文あたり数十円規模 | 再評価トリガ = モバイル注文の流量が増えたとき、または `feeUncollected` の alert が実際に出たとき (その時点で feeKind を注文レコード側の権威値から server 決定に変える) |
| **gasMode による 1% 回避 (2026-06-12 確定モデルで受容)**: `gasMode` は署名対象ではない料金表の選択で、`gasMode=customer` と「`merchantValue` = 請求額・`feeValue` = フロア」を矛盾なく組めば、どの支払いでもチップの料金表 (ガス相当のフロアだけ) が通り、決済の料金表の 1% を払わずに済む。チップのリンクやチップ画面で売上を受け取れば店主は 1% を避けられ、お客単独でも成立する | 食い違う組 (gasMode と署名済みの分割が合わない) は `fee_value_mismatch` で拒否。customer でもフロアは必ず徴収し、全 settle は on-chain で監査できる。回避の件 (customer・`feeKind` なし・決済額 × 1% > フロア) は `relay:fee-avoid:{UTC 月}:{chainId}:{受取アドレス}` に件数と免れた額 (0.01 JPYC 単位) を数え、月 30 件か 1,000 JPYC に届いた時点で `relay.recover.fee_avoidance` を warn する。件数と額で共有する月の marker を SET NX するので、両方の閾値を越えても受取アドレス × chain × UTC 月で 1 回だけ (`lib/relay/recoverFeeAvoidance.ts`) | **gasMode を署名に入れても、forwarder を再デプロイしても塞がらない** (チップは正当に customer の料金表で、売上と区別できない)。塞ぐなら料金の仕様側 (チップにも 1% を掛ける・チップの上限額など) の判断になる。再評価トリガ = `relay.recover.fee_avoidance` が特定の受取アドレスで続けて出たとき |
| **売上の移動 (`/api/relay/jpyc/move`・`NEXT_PUBLIC_ENABLE_SALES_MOVE` 既定 OFF・2026-11-07 user 裁定で受容)**: 署名に route の区別が入らないので、同じ署名を既存の `/api/relay/jpyc` に出しても通り、記録だけが決済・チップ側になる (逆も同じ)。最低額 (1 JPYC) と送り元と同じ送り先の拒否は画面の守りで、既存 route からは迂回できる。送り先がお店自身のウォレットかは server では確かめられず、決済の代わりに使えば 1% を払わずに 2 JPYC で受け取れる (チップと同じ穴で、この route は穴を広げない) | オンチェーンの結果は同じで資金は安全。同じ署名を両方へ並行に出しても冪等の claim (`relay:idem:` + `relay:recover:idem:`) で broadcast は 1 本 (`tests/app/api/relay-move-e2e.test.ts`)。送り先 × chain × UTC 月で異なる送り元を数え (`relay:move:{UTC 月}:{chainId}:{送り先}:senders`)、5 に届いたら `relay.move.many_senders` を月 1 回 warn する (`lib/relay/salesMoveAbuse.ts`)。利用条件「ご自分のウォレットの間の移動に限る」は規約に書く (P2) | 塞ぐには forwarder の作り直し (署名に用途を入れる) が要り見合わない。再評価トリガ = `relay.move.many_senders` が特定の送り先で続けて出たとき |

**判断根拠**: いずれも `validate demand before building speculative features`
方針 + 「現状障害なし + 緩和層あり」のため、demand signal 出現前の preemptive
engineering を避ける。将来 incident で demand 確認後に対処する。A3/A6 は加えて
「塞ぐ側の副作用 (他人の決済を止める・money-path の制御フロー変更) の方が現状の実害より
大きい」ため、上記トリガまで現状維持とする。gasMode の 1% 回避は、コードやコントラクトでは塞げず
料金の仕様 (チップの扱い) を変えるしかないため、集計の warn をトリガに user が判断する。

#### C1 payment log: deploy 時の既存データ整理

C1 の変更 (2026-09-23) 自体は既存キーを移行・削除しない。`openpay:payments:log` は次の許可された保存が
成功した時点で最新 20,000 件に trim され、古い記録は失われる。残る oversized entry の
内容は書き換えない。35 日 TTL は **最終書込からの key 単位**で、entry の年齢制限ではない。
entry 単位の 90 日の期限は、日次の cron `/api/cron/payment-log-retention` (18:40 UTC・`lib/paymentLogRetention.ts`) が古い側から落として守る。
旧日次キー `openpay:payments:log:YYYYMMDD` (2026-09-03〜09-23 UTC) はもう無い (2026-12-28 と 12-29 の cron が 21 個すべてに `DEL` を送り、どちらも消した数は 0。cron から外した)。
既に満杯だと次の LPUSH 自体が失敗し、trim にも進めない。

cron が落とした記録は元に戻せない (バックアップの対象外)。export した生の記録も同じ 90 日の約束の対象なので、
期限を過ぎて手元に残さない (長く要るのは stats の集計)。KV の失敗か時間切れで見終えられなければ 503 と
`payment-log.retention-incomplete` (warn) で出て、次の日の実行が続きを行う。成功は `payment-log.retention` に件数だけを残す。
KV のコマンド (§14.9c の数え方) は 1 日に 500 行ごとに 2 (上限の 20,000 行で約 82) + 消した行数。

cron を待たずに、20,000 件を超えた list を縮める場合の operator 手順 (記録が失われるので **user 承認後**。20,000 件以下では何も
消えないので、90 日を過ぎた行を急いで消す用途には使えない): 認証済み KV 管理画面で
`TYPE` / `LLEN` / `TTL` / `MEMORY USAGE` を記録し、`LTRIM openpay:payments:log 0 19999` と
`EXPIRE openpay:payments:log 3024000` を実施する。容量・LLEN・TTL を再確認し、次の正規ログの保存と
認証付き stats / export の読み出しを確認する。SIWE / relay / settle 台帳には触れない。deploy だけで容量が回復したとは判定しない。

#### チップのメッセージの 180 日の期限

受信箱 `tipmsg:<to>` の TTL は **最後の受信からの key 単位**なので、メッセージ単位の 180 日の期限は日次の cron
`/api/cron/tip-message-retention` (18:50 UTC・`lib/tipMessageRetention.ts`) が守る。SCAN で受信箱を巡り、期限を過ぎた
メッセージだけを消す (元に戻せない・バックアップの対象外)。消えるまでの最大 1 日ほども、受信箱の API は返さない。
`NEXT_PUBLIC_ENABLE_TIP_MESSAGE` が OFF でも動く (受け付けを止めても、保存済みのメッセージの期限は変わらない)。
見終えられなければ 503 と `tip-message.retention-incomplete` (warn)、成功は `tip-message.retention` に件数だけを残す。
毎回最初から巡るので、503 が続くときは自然には追いつかない。KV の障害か、時間内に見終えられない数かを確かめ、後者なら同時に見る数
(`TIP_MESSAGE_PRUNE_CONCURRENCY`) を上げる。メッセージの受け付けは 2026-07-29 より後なので、2027-01-25 より前に `dropped` が 0 でなければ異常として調べる。
KV のコマンド (§14.9c の数え方) は 1 日に SCAN の回数 (目安は DB の全鍵 1,000 個ごとに 1) + 受信箱ごとに 2 + 消した数。

#### x402 の決済記録の 400 日の期限

`x402:settlement:<id>` は書くときに 400 日の TTL を付ける。TTL を付ける前に書いた記録には、日次の cron
`/api/cron/settlement-retention` (19:00 UTC・`lib/x402/settlementRetention.ts`) が、id の一覧 `x402:settlements:index` を
古い側から見て「`createdAt` から 400 日」の期限を付け、済んだ id を一覧から外す。一覧は今は書かないので、片づけば空振りになる。
見終えられなければ 503 と `x402.settlement-retention-incomplete` (warn)、成功は `x402.settlement-retention` に件数だけを残す。

KV のコマンド (§14.9c の数え方) は記録 1 件に 4 + 100 件ごとに 1。片づいた後は 1 日 1。

**一覧に載っていない古い記録の確認 (1 回・一覧が空になったら、遅くとも 2027-07-31 まで)**: 昔の書き込みで一覧への追加だけが
失敗した記録は、cron からは見えない。管理画面で `SCAN 0 MATCH x402:settlement:* COUNT 1000` を、返った cursor が 0 になるまで続け、
見つかった鍵の `TTL` に -1 (期限なし) が無いことを確かめる。あれば `RPUSH x402:settlements:index <id>` (`<id>` = 鍵の末尾) で一覧に
戻すと、次の日の cron が作成日から 400 日の期限を付ける。

cron を外すのは、上の確認に加えて次を確かめてから:

1. 期限を付ける前の版が書き込まない (切り戻していない・古いデプロイの処理が残っていない)。切り戻したら、入れ直した後に最初からやり直す。
2. cron の **200** (`x402.settlement-retention`) が続き、`LLEN x402:settlements:index` が 0 (503 でも `dated` は 0 になりうるので、`dated` だけで決めない)。

### §11.7 SIWE セッション cookie の `__Host-` 化 (2026-09-03 投入・一度だけ全員サインアウト)

- 本番の SIWE セッション cookie 名を `op_sess` → **`__Host-op_sess`** に変更した
  (`lib/siwe.ts` の `sessionCookieName()` が唯一の情報源。dev/test は `op_sess` のまま —
  http://localhost では `__Host-` prefix がブラウザに拒否されるため)。
- **この変更を deploy すると、既存の `op_sess` cookie を持つ全員が一度だけサインアウトされる**
  (新しい名前しか読まないため。KV 側のセッションレコードは 7 日 TTL で自然消滅する)。
  再サインインは通常の SIWE 署名 1 回。deploy 直後に「/history が未ログインになった」問い合わせが
  来た場合はこれが原因なので、障害ではないと案内する。
- 発行属性は `Secure` + `Path=/` + `Domain` 属性なし の 3 点が必須 (`__Host-` の受理条件)。
  1 つでも欠けるとブラウザが cookie を黙って捨て、**ログインできない**状態になる。
  検証は `tests/app/api/auth-siwe.test.ts` (本番名 + 3 属性) と `tests/lib/siwe.test.ts`。

### §11.8 SIWE セッションの緊急失効 (鍵・cookie が漏れたとき)

- セッションは KV の `siwe:sess:<token>` (`<token>` は 64 桁 hex・値は `{address, signer}`・期限 7 日)。`signer` は署名の種類で、鍵の署名 (EOA) なら `eoa`・スマートウォレットの署名 (1271 / 6492 / 8010) なら `contract` (2026-11-25 から・それより前のセッションには無い)。address から token を引く索引は無いので、特定の address だけを消すことはできない。
- 認可は毎リクエスト、cookie → KV を引いて address (と signer) を得る (`lib/siweSession.ts`・app/ の route は再エクスポートの `app/api/auth/siwe/_session.ts` から呼ぶ)。admin はさらに **`signer` が `eoa`** で、`ADMIN_WALLETS` (env から毎回読む) に入っているかを判定する (`lib/adminAuth.ts` の `isAdminSession`・空なら全拒否)。運営者がスマートウォレットでサインインしたセッションや、2026-11-25 より前のセッションは 403 になるので、鍵のウォレットでサインインし直す。
- 止め方 (軽い順):
  1. **admin の漏えい**: 該当 address を `ADMIN_WALLETS` から外して redeploy する。セッション自体は残るが admin API は 403 になる。一般の店主セッションには効かない。
  2. **全セッションの失効**: Upstash で `siwe:sess:*` を SCAN し、見つかった key を DEL する (全員がログアウトになり、再サインインは署名 1 回)。KV のコマンド予算 (§14.9c) があるので、SCAN は COUNT を大きめにして一度で済ませる。
  3. **最終手段**: `lib/siwe.ts` の `SESSION_COOKIE_BASE` を別の名前に変えて deploy する。reader と writer が同じ関数を使うので、旧 cookie は読まれなくなる (§11.7 と同じく全員サインアウト)。KV 側のレコードは 7 日で自然消滅するが、名前を元に戻すと復活するので、戻さない。
- どの手順の後も、`/api/auth/siwe/me` が未ログインを返すことを確認する。


## §12 Phase B billing (2段階 後払い利用権) go-live SOP

決済コアは無料のまま、`/history` 整形閲覧・会計CSV (basic ¥300/月) と freee 連携
(pro ¥3,000/月) を後払い月額でゲートする。JPYC を `FEE_RECEIVER` へ送金 → 自己申告
txHash をサーバが on-chain 照合 → 30 日 tier 自動付与。詳細実装は memory:project_jpyc_free_pivot。

### §12.1 既定 (現状 = inert)
- `NEXT_PUBLIC_ENABLE_BILLING` 既定 **OFF** → paywall / `/history` ぼかし / `/api/fee/verify`
  (404) が一切出ない。`ALPHA_ENTITLEMENT_BYPASS` 既定 **ON** → `getEntitlement` が KV を読まず
  pro 固定を返す = ゲート全開放。**この既定の組み合わせが安全状態であり、ロールバック先でもある**。

### §12.2 go-live 手順 (順序厳守)
1. **先に testnet で実機 E2E (必須・下記 §12.4)**。これを通すまで mainnet 点灯しない。
2. `NEXT_PUBLIC_FEE_RECEIVER_ADDRESS` に実受領アドレスが設定済か確認 (mainnet は未設定だと
   env が build を throw 停止。testnet は未設定だと burn になるため route が 503 で弾く)。
3. `NEXT_PUBLIC_ENABLE_BILLING=1` をセット (build-time inline → 再デプロイ必須)。
4. `ALPHA_ENTITLEMENT_BYPASS=0` をセット (利用権必須運用へ。server runtime)。
5. Sentry alert を登録: `node scripts/setup-sentry-alerts.mjs --dry-run` で計画を見てから
   `node scripts/setup-sentry-alerts.mjs` (SENTRY_AUTH_TOKEN 等必要・§11.3)。
   billing.settle.* / billing.meter.* / billing.revenue.* の 7 rule が idempotent に作成・更新される。

### §12.3 ロールバック (安全状態へ即復帰)
- **最速 (UI 全停止)**: `NEXT_PUBLIC_ENABLE_BILLING=0` に戻して再デプロイ → paywall/ゲートが消え
  挙動完全 inert。
- **ゲートのみ開放 (UI は残す)**: `ALPHA_ENTITLEMENT_BYPASS=1` → 全 wallet が pro 相当で全機能開放。
- **コード巻き戻し**: 該当 commit を `git revert`。
- ※ NEXT_PUBLIC_* は build-time inline のため env 変更には再デプロイが要る (Vercel)。

### §12.4 testnet 実機 E2E (リリース前必須・未自動化の唯一の経路)
on-chain 検証経路 (実 `getTransactionReceipt` → 実 JPYC `Transfer` log 解析) は単体テストでは
合成ログ/fake client でしか検証していない。**実チェーンでの実証はこの手順のみ**:
1. SIWE ログイン → `/history` がぼかし + paywall になる。
2. ¥300 相当 JPYC を `FEE_RECEIVER` へ送金 → txHash を `/api/fee/verify` へ提出。
3. basic 付与 → `/history` 解除・CSV 可・freee は pro 要求。
4. ¥3,000 で pro → freee 同期可。
5. **同 txHash 再提出が 409 `already_processed` で拒否される**ことを確認 (二重付与防止)。

### §12.5 監視 (§12.2-5 で登録される alert)
| event (tag) | 閾値 | 意味 / 対処 |
|---|---|---|
| `billing.fee.grant-failed` | >3/h | 支払い済だが KV 永続化失敗 (顧客未付与)。KV/Upstash 不調を疑う |
| `billing.fee.unexpected` | >3/h | money-path の想定外 throw。RPC エンドポイント障害を疑う |
| `billing.fee.misconfigured` | >1/h | billing ON なのに FEE_RECEIVER 未設定。即 env 修正 or flag OFF |
| `billing.fee.release-failed` | >1/h | idempotency claim 解放失敗 = txHash 焼失。log の usedKey を手動 KV 削除 |

### §12.6 既知の前提 / 制約 (accepted)
- **maxDuration=20s** (`app/api/fee/verify/route.ts`) は Vercel plan が 20s 以上を許す前提
  (freee sync は 60s で稼働実績あり)。`lib/kv.ts` は per-call 5s timeout (AbortSignal.timeout) を
  持つので、KV ハング時は 5s で reason=timeout に倒れ slot に張り付かない (maxDuration は二重の backstop)。
- 検証成功後の KV 書込応答ロス時、read-back で landed 確認できなければ claim を release し再提出を
  許す。再提出は max マージで満了が数秒〜分延長され得る (self-only・非 farmable・許容)。
- soft-gate (`/history` ぼかし) は回避可能 (生データは本人の localStorage・思想と整合)。サーバ強制は
  freee (`isEntitled(_,'pro')`) と CSV 由来データのみ。
- 料金性質 (前払式該当性・決済額非連動の定額) の**弁護士確認は実績後に後ろ倒し** (合意済)。

### §12.7 flag OFF の課金・会計機能 (a1・CSV パス・freee) を点灯する前に見直すこと (第 8 回レビュー E-6・E-7・2026-10-30)

どれも flag OFF の間は route の入口で 404 / 503 を返すので、今は露出していない (受容)。点灯の PR を作るときに、点灯する機能の行を確かめる。

- **E-6 入口に IP 単位の rate limit が無い** (2026-10-30 時点)。点灯する機能の route に足すか、受容するかを決める。足すときは既存の `app/api/csv-pass/relay/route.ts` と同じ `checkIpRateLimit` + `hashIpBucket` (全アドレスの `hashIp` を key にすると `tests/lib/ipLimiterHashFence.test.ts` が止める)。

  | 機能 (flag) | IP の rate limit が無い route |
  |---|---|
  | a1 利用料 (`NEXT_PUBLIC_ENABLE_USAGE_FEE`) | `/api/billing/invoice`・`/api/billing/settle` |
  | CSV 24 時間パス (`NEXT_PUBLIC_ENABLE_CSV_PASS`) | `/api/csv-pass/status`・`/api/csv-pass/subscribe` (`/api/csv-pass/relay` はあり) |
  | freee 連携 (`NEXT_PUBLIC_ENABLE_FREEE_SYNC`) | `/api/freee/authorize`・`/api/freee/callback`・`/api/freee/mapping`・`/api/freee/status`・`/api/freee/sync` |

- **H-R a1 利用料の hook (`hooks/useUsageFeePayment.ts`) は、復旧の枠を保存できたかを確かめずに POST する** (第 10 回レビュー・2026-11-11)。`persistUsageFeeIntent` は書き込みの失敗を握るので、枠を書けない端末 (アプリ内ブラウザ・サイトのデータの保存をブロックした設定) では、応答を失って開き直した画面が未解決の利用料を知らず、別の nonce で払い直せる (利用料の二重の送金)。a1 を点灯する前に、決済の hook (`hooks/useJpycEip3009Payment.ts` の `intent_storage_unavailable`・`lib/paymentIntentStorage.ts` の `canStoreRelayIntent` / `saveRelayIntentVerified`) と同じ「署名の前に書けるかを確かめる + 署名の後に枠を読み戻す」を入れるか、受容するかを決める。決済の側の今の扱い (2026-11-11 user 裁定 Q7): 止めたときは通常決済へ案内しない (/pay・/checkout も切り替えの banner を出さず、ブラウザの設定か別のブラウザだけを案内する)。束縛した注文の slot を保存できずに止めたとき (`order_binding_storage_unavailable`) も同じで、/checkout は切り替えの banner と汎用の文を出さず、専用の黄色の枠だけを出す (2026-11-11 user 裁定 Q8 = A・`isOrderBindingStorageUnavailableError`)。文脈が変わって止めた `order_binding_mismatch` は今までどおり切り替えを出す。通常決済の hook (`hooks/useStandardPayment.ts`) も復旧の印を同じ共有の `save()` で書くので同じ穴があるが、受容した。埋め込み (iframe) の中のチップは確かめをしない (`skipIntentStorageCheck`・今までどおり送る・受容)。束縛した注文 (/checkout) は、初回の POST の前に自分の slot を書いて読み戻す (`lib/orderDelivery.ts` の `saveOrderDeliveryVerified`・読めなければ `order_binding_storage_unavailable`)。IP 制限 (429) の後の再送は、保持した payload と一緒に持つ束縛 (その注文の記録と署名したときの checkout の文脈) で毎回確かめ、文脈が今と同じで、その記録を書いて読み戻せたときだけ送る (文脈が違えば `order_binding_mismatch`・どちらで止めても、送っていない payload の保持は外す)。hook が比べる文脈はお店・chain・token・webhook・注文番号・合計で、品目は見ない。別の注文へ移ったときに前の注文の支払いの状態 (保持した署名・署名の途中の試み・完了の画面) を持ち越さないのは /checkout の page の key で、URL から parse した注文の中身全体が変われば CheckoutForm を作り直す (`lib/checkoutFormKey.ts`)。この作り直しが断つのは memory の持ち越しだけで、作り直した画面は読み直しと同じく storage の復旧の記録を読む: タブに 1 つの記録 (束縛しない relay の枠・通常決済の印) や品目だけが違う注文の記録を復元して確定すると、前の支払いの完了が今の注文の完了の欄に出る (main にもある既存の挙動・第 10 回レビュー H-S・未修正)。確かめに落ちた回の記録は、書く前の枠・slot が空か同じ authorization だったときだけ片づける (別の記録があった・書く前に読めなかったときは残り、期限が証明されるまで塞ぐ)。利用料の relay は revert の後の固定読み取りをしない (第 8 回 #938 で対象外) ので、それも一緒に見直す。

- **E-7 freee の認可開始 (`app/api/freee/authorize/route.ts`) の CSRF 検査が same-site を通す**。`Sec-Fetch-Site: cross-site` だけを拒否するので、サブドメイン (same-site) からの遷移では state の予約と freee への 302 が動く。freee を再開するときは、保護配布の発行 GET (§16.9) と同じ `isSameOriginGet` (`lib/net/crossOriginWrite.ts`・same-origin と none だけを通す) に揃える。`/api/freee/callback` は freee から戻ってくる cross-site の GET なので対象外 (state の照合で守る)。

- **外部レビュー (2026-11-18・main 97b2a59b 対象) の freee の 4 件** — どれも経路は実在するが、本番は flag OFF (`/api/freee/status` が `freee_disabled`) で到達しない。freee を再開する PR で、4 件をまとめて直す:
  - **P1-2 共有ブラウザで、店舗 A の売上・商品名・メモを店舗 B の freee 事業所に登録できる**。履歴 (localStorage `openpay:history:v1`) はウォレットで絞られず、`components/FreeeSyncPanel.tsx` は受取店舗で絞らずに送り、`lib/freeeSync.ts` の `runFreeeSync` は各明細の `merchant` をサインイン中のウォレットと照合しない。直し方: 画面とサーバーの両方で、明細の受取店舗 (`merchant`) が同期を許可したウォレットと同じ行だけを送る / 受け付ける (`merchant` が受取アドレスかを確かめてから)。
  - **P2-1 再同期で同じ売上を二重に記帳する**。`lib/freee.ts` の取引の作成が freee 側で作成された後にタイムアウトすると、`lib/freeeSync.ts` の catch が重複防止の記録を解放し、再同期で作り直す。作成の後のローカルの保存だけが失敗した場合も、保留の記録 (`app/api/freee/_store.ts` の `CLAIM_TTL_SEC` = 5 分) が切れた後の再同期で作り直す。直し方: 通信の失敗・タイムアウトは「結果不明」として記録を解放せず、作り直す前に freee 側の取引と照合する。
  - **P2-8 一時的なレート制限 (429) で連携の資格情報を消す**。`lib/freee.ts` のトークンの更新の失敗 (`freee_token_http_${status}`) を、`app/api/freee/_store.ts` の `/^freee_token_http_4\d\d$/` が 429・408 も含めて失効として扱い、トークンを消す。直し方: 消すのは OAuth が失効を明示したときだけにする。今の `lib/freee.ts` は応答の本文を捨てているので、refresh の応答の `error` (例 `invalid_grant`) を読み、失効と分かったときだけ消す。429・408・5xx はトークンを残して 502 を返す。
  - **P3-1 同期のバッチが一部だけ記帳された状態で 500 になる**。`app/api/freee/sync/route.ts` は `entries` が配列であることだけを見て、各要素の形を見ない。途中の `null` で、前の要素を freee に作った後に例外になる。`null` より後の要素は記帳されず、同じバッチを送り直しても同じ位置で止まる (前の要素は冪等で skip される)。直し方: freee へ書き込む前に全要素の形を確かめる。

- **外部レビュー (2026-11-18) P2-6 後から確定した JPYC の決済が、a1 のメーター (`lib/billingMeter.ts`) に記録されない**。`recordRelayedVolume` は `app/api/relay/jpyc/route.ts` の同期の応答が `success` のときだけ呼ばれ、`pending` の後にオンチェーンで確定した決済を足す経路が無い (月次の請求の基礎額が少なくなる)。今の本番の利用料は recover の per-tx (決済のたびに差し引く) で、メーターは使わない (a1 は「当面やらない」) ので影響はほぼ 0。a1 を点灯する前に、未確定の決済をサーバーの側で照合して、確定したものを txHash で冪等に記録する仕組みを入れる (利用者が画面を閉じた決済も数える。画面の status の照会のときだけ足すのでは取りこぼす)。

- **第 11 回レビュー (2026-12-23) の、点灯する前に入れる直し**:
  - CSV 24 時間パス・初回の中継の応答が JSON でない 5xx のとき、結果不明として署名を残す (`hooks/useJpycEntitlementPay.ts`)。
    同じファイルの「既知の制約 (B-R5c)」の解決とまとめて直す。
  - CSV 24 時間パス・`/api/csv-pass/subscribe` に、画面のウォレットとサインイン中の本人の照合を入れる (`lib/net/screenWallet.ts` の
    `requireScreenSession`)。ヘッダの無い要求は照合しないので、画面 (`hooks/useJpycEntitlementPay.ts`) からも
    `screenWalletHeaders` を送る。
  - a1 利用料・KV の読み取りに失敗したら、請求 0 円や清算の成功と答えず 503 にする (`lib/billingMeter.ts` の `getMeteredEvents` を読む
    `/api/billing/invoice`・`/api/billing/settle`)。
  - a1 利用料・清算の途中の状態を、本人とチェーンごとに持つ (`components/OpenPayFeePanel.tsx`)。

### §12.8 relay の provider を Gelato に切り替える前に直すこと (外部レビュー P1-1・2026-11-18)

本番の relay は self-host (`RELAYER_PRIVATE_KEY`・`.env.local.example` の注記)。self-host は送信の前に tx に署名して hash を確定し、送信後の曖昧な失敗を pending に倒す (`lib/relay/selfHostRelayer.ts`) ので、次の穴は無い。**`RELAYER_PRIVATE_KEY` を外して Gelato (`GELATO_SPONSOR_API_KEY`・rollback 用) に切り替える前に直す** (a1 が OFF で forwarder を設定したチェーンでは、鍵を外すと relay は 503 で止まる。この指摘が当たるのは、free relay に進む場合):

- **Gelato が決済を受け付けた後に応答が失われると、利用者が二重に払える**。`lib/relay/relayProvider.ts` の `gelatoSubmit` は、fetch の throw・2xx でない応答・`taskId` の欠けをすべて throw にし、`lib/relay/relayBroadcast.ts` の catch は送信前の失敗と区別せずに重複防止の記録を解放して `relay_error` (502) を返す。画面 (`hooks/useJpycEip3009Payment.ts`) は元の支払いの追跡を消すので、利用者は新しい署名か通常決済で払い直せる。Gelato が応答の前に受け付けて実行していれば、最初の送金と払い直しの両方が成立しうる (同じ署名の再送は nonce の使用済みで止まる)。直し方: `gelatoSubmit` の失敗を「送信前に確実に失敗」と「結果不明」に分け、結果不明は記録を解放せず pending (txHash なし) にする。その後は既存の status の判定に合わせる: receipt の照合で成立を確かめたら完了・確定した block で署名の期限切れかつ nonce が未使用と確かめたら払い直してよい・それ以外は pending のまま (新しい支払いを止める)。money-path の変更なので、掟 12・15 (運営者の明示レビュー)。

## §13 モバイル注文 / レジ システム利用料 go-live SOP

> **2026-10-07: レジの通常決済 (standard) の利用料は廃止しました (#713)。** その後 flag
> `NEXT_PUBLIC_ENABLE_REGISTER_FEE` と claim route (`/api/register/claim`) もコードから削除した (第 7 回レビュー
> C12)。Vercel に残る同名の env はもう読まれない。以下のレジ部分は履歴 (再導入は新しいコードと開示 3 点セットの
> 更新が先)。モバイル注文の手順は現役。

決済コアは無料のまま、モバイル注文 (店頭 1% / 事前 3%) と レジ standard (7 月から 1%) の
システム利用料を**経路非依存**で課金する。料金は決済と同一 tx 内で `FEE_RECEIVER` へ分割
(ノンカストディ不変)。詳細実装は memory:project_mobile_order_fee。料率の真実点は
`lib/mobileOrderFee.ts` (legal `DISCLOSED_MOBILE_ORDER_FEE` フェンス) と `RECOVER_FEE_BPS`
(legal `DISCLOSED_RECOVER_FEE` フェンス)。

### §13.1 既定 (現状 = inert・ロールバック先)
- `NEXT_PUBLIC_ENABLE_MOBILE_ORDER_FEE` 既定 **OFF** (レジの `NEXT_PUBLIC_ENABLE_REGISTER_FEE` はコードから削除済み)。
  OFF では CheckoutForm が feeKind を分割せず、relay route が feeKind を無視 (従来 recover に倒す)、
  MobileOrderView が feeKind を URL に付けない = **完全 inert (本番挙動不変)**。
- **この OFF の組み合わせが安全状態であり、ロールバック先でもある**。

### §13.2 go-live 手順 (順序厳守)
1. **先に testnet 実機 E2E (必須・§13.4)**。通すまで mainnet 点灯しない。
   ⚠️ 本機能の on-chain settle は単体/統合テストでは forwarderRecover を **mock** しており**未実証**。
   settle 機構は LIVE の recover (Polygon/Kaia/Avalanche 本番稼働) と同一だが、feeKind を nonce に
   コミットした実 settle はこの手順が初回。
2. **開示の同梱** (法務本文は条件付きでマージ済・施行日 2026-06-17):
   - モバイル注文 fee 点灯時は `lib/news.ts` にお知らせ (モバイル注文システム利用料・店頭 1% / 事前 3%)
     を**同一リリースで追加** (flag OFF 中は未提供機能の告知になるため未追加が正・点灯と同梱が正)。
   - レジ fee は `RECOVER_FEE_BPS` の既存スケジュール + 「standard=無料」への carve-in (マージ済) に追従。
3. `NEXT_PUBLIC_FEE_RECEIVER_ADDRESS` に実受領アドレスが設定済か確認 (mainnet 未設定は build throw)。
4. **モバイル注文の対象 chain に forwarder が設定済か確認** (`NEXT_PUBLIC_JPYC_FORWARDER_<CHAIN>`)。
   未設定 chain で mobile fee を点灯すると free 経路となり hook が `mobile_fee_requires_recover` を
   throw → standard fallback (mobile fee は recover 経路必須・素通りはしない)。
5. フラグ点灯 (NEXT_PUBLIC_* は build-time inline → **再デプロイ必須**):
   - モバイル注文公開: `NEXT_PUBLIC_ENABLE_MOBILE_ORDER=1` + `NEXT_PUBLIC_ENABLE_ORDER_RELAY=1`
     (受注が店主へ届く・KV 必須 §11) + `NEXT_PUBLIC_ENABLE_MOBILE_ORDER_FEE=1`。
   - レジ利用料 (**2026-10-07 廃止・flag はコードから削除済み**・履歴): 旧手順は `NEXT_PUBLIC_ENABLE_REGISTER_FEE=1` + (7 月から) `RECOVER_FEE_BPS=100`。
     ⚠️ `RECOVER_FEE_BPS` は決済QR / relay の既存 recover 利用料と**共有**。7 月前は 0 = フラグ ON でも
     レジ standard は無料。変更は開示済数値の変更 → legal フェンス (`DISCLOSED_RECOVER_FEE`) 確認必須。

### §13.3 ロールバック (安全状態へ即復帰)
- **最速 (課金全停止)**: 該当 flag を `0` に戻して再デプロイ → feeKind が付かず/無視され完全 inert。
- **コード巻き戻し**: 該当 commit を `git revert` (本機能は 9027b9c / 507e96c + 硬化 37dff56〜88c9036)。
- ※ NEXT_PUBLIC_* は build-time inline のため env 変更には再デプロイが要る (Vercel)。

### §13.4 testnet 実機 E2E (リリース前必須・未自動化の唯一の経路)
flag ON + forwarder 設定済の testnet (Amoy / Fuji / Kairos) で実 settle を確認する。route テストは
forwarderRecover を mock しているため、**実 on-chain 分割の実証はこの手順のみ**:
1. **モバイル 店頭 (storefront・店舗負担)**: 注文 → 顧客は原価のみ支払い → settle で merchant = 原価−1%・
   `FEE_RECEIVER` = 1% が同一 tx で着金することを explorer で確認。店主の端末 (サインインして受注の画面を開いた後) の履歴/CSV が feeAmount (システム利用料) 記帳
   (払った側の履歴に「受取」の行が出るのは、払う人 = 受取先のときだけ・2026-11-17 から)。
2. **モバイル 事前 (preorder・顧客上乗せ)**: 客の表示総額 = 原価+3% → merchant = 原価満額・`FEE_RECEIVER` = 3%。
3. **モバイル 事前 (preorder・店舗負担)**: 客 = 原価のみ → merchant = 原価−3%・`FEE_RECEIVER` = 3%。
4. **改竄耐性**: 改ざんした feeValue で relay POST → `fee_value_mismatch` で拒否 (server 権威・率は再計算)。
5. **forwarder 未設定 chain**: mobile fee 付き注文 → hook が `mobile_fee_requires_recover` で standard
   fallback (free 経路で素通りしない) を確認。
6. **(2026-10-07 廃止・実施しない・履歴) レジ standard (`RECOVER_FEE_BPS=100` 相当)**: レジ JPYC standard 決済 → merchant = 売上−1%・
   `FEE_RECEIVER` = 1% の 2-tx 分割。relay 経路は既存 recover のまま不変。USDC レジ standard = 0 (対象外)。

### §13.5 監視
- 既存の relay route ログ (`checkout.relay.failed` 等・§3.2) + `components/CheckoutForm.tsx` の
  relay error effect で fee / relay 失敗が Sentry へ届く。fee 固有の専用 metric は現状なし
  (relay tx に相乗り)。点灯直後は `FEE_RECEIVER` の着金 + `checkout.relay.*` を目視。
- 起動時 `relay.jpyc.fee_disclosure_divergence` (recover の env↔開示乖離) は §12 同様 Sentry へ。
  モバイル料率は静的定数で CI フェンス (`tests/lib/mobileOrderFeeDisclosure.test.ts`) が担保するため
  runtime 診断は持たない (env を読む recover 版とは非対称・意図的)。

### §13.6 既知の前提 / 制約 (accepted)
- **standard 経路は client 主導**ゆえサーバ強制が原理的に不可 (feeKind 削除 / 手動 checkout リンクで
  回避余地)。relay は on-chain 強制済。店舗負担ゆえ顧客に剥がす動機なし・店舗の回避はレジ不使用と同等。
- **feeKind 申告で安い kind を主張可** (例: preorder を storefront と詐称)。server は率を**定数表から
  再計算**するため率自体は下げられず、残余は過少徴収のみ (資金毀損なし)。
- 決済QR (`/pay`)・チップ (`/tip`)・USDC・手動 checkout リンクは**対象外** (本機能で不変)。
- 料金性質の弁護士確認は不要 (memory:project_fsa_clearance: % 連動でも資金決済法上の登録不要)・
  税務は別 (税理士)。特商法 / 景表法の開示は条件付き本文 (施行日 2026-06-17) でマージ済。

### §13.7 受注通知の束縛の強制 (`ENABLE_ORDER_BIND_ENFORCE`) を点灯する前の確認 (第 9 回レビュー PR-17・2026-11-06)

`ENABLE_ORDER_BIND_ENFORCE` は server だけの flag (既定 OFF)。`true` か `1` で ON、それ以外は OFF
(`lib/order/orderBindingVerify.ts` の `orderBindEnforced`)。ON にすると、モバイル注文の受注通知 (`POST /api/order/notify`) で、relay の
支払いに注文の束縛 (`bind`) を必須にする。設計は A2c (#607・`plans/archive/a2c-human-checkout-binding.md` §2.4)。
今は OFF のまま観測している。**点灯は user が決めて user が行う** (掟 15)。この節は、点灯の前に確かめることと、点灯後に
見るものをまとめる (第 9 回レビュー PR-11 = #1004 の「点灯前の項目」をここへ移した・計画の Q3)。コードの場所は、行番号でなく
関数・理由・warn の名前で書く (行番号はコードの変更でずれる)。

**1. 点灯で変わること**

支払いの種類は receipt で決める (`lib/order/orderBindingVerify.ts` の `receiptHasRelayEvidence`)。JPYC の
`AuthorizationUsed`・forwarder の `Settled`・forwarder を通る Transfer のどれかがあれば relay、どれも無ければ標準として扱う。
body の `mode` は見ない。

relay の支払いの行の「受け付ける」は、receipt の中で支払いが 1 つに対応づくことが前提。次のときは、OFF でも ON でも
422 `order_binding_mismatch` になる (`lib/order/orderBindingVerify.ts` の `verifyOrderBinding`)。
- receipt のログが読めない。
- forwarder を通る送金なのに、合う `Settled` が 1 つでない (`Settled` が無い・合うものが複数)。
- forwarder を通らない支払いで、`AuthorizationUsed` か Transfer が 1 つでない。
- 対応づいた額が 1 JPYC 未満。

| 受注通知 | OFF (今) | ON |
|---|---|---|
| relay の支払い・正しい `bind` つき | 受け付ける (`bindingDigest` を保存) | 同じ |
| relay の支払い・`bind` が壊れている / 合わない | 422 `order_binding_mismatch` | 同じ |
| relay の支払い・`bind` なし | 受け付けて `bindingMissing` を付ける (受注ボードに赤い注意) | **422 `order_binding_mismatch`** |
| relay の証拠が無い支払い (標準の ERC-20 送金・relay を使わない ERC-4337/7702)・`bind` なし | 受け付けて `unboundPayment` を付ける (受注ボードに黄色の注記) | 同じ (束縛されないまま・A2c で受容した残り) |
| relay の証拠が無い支払い・`bind` つき | 422 `order_binding_mismatch` | 同じ |
| `bind` なし・同じ tx の注文が登録済み / 処理中 | 200 `duplicate` / 409 `processing` (束縛を見る前に返す) | 同じ |

- 根拠: `lib/order/orderBindingVerify.ts` の `verifyOrderBinding` と、`app/api/order/notify/route.ts` の `POST` (登録済み / 処理中の
  印を見るところ・`binding` で断るところ・`bindingMissing` / `unboundPayment` を付けるところ)。
- ON で 422 にするときは、注文を作らず、txHash の処理中の印も戻す (`releaseClaim`)。route は断った理由を warn
  `order.notify.binding_rejected` に書く (下の「ログで数える 3 つの warn」)。
- 今の画面 (`components/CheckoutForm.tsx`・通知は `hooks/useCheckoutOrderNotify.ts`) は、自サイトの notify に送る relay の会計では
  必ず `bind` を付ける。
  なので、今の画面で払うお客様には、ON で変わることが無い。
- ON で新しく 422 になるのは、束縛なしの relay 通知を出す次の 3 つだけ。
  - 旧 agent-order/pay の経路 (下の 2-4・N8)。
  - #607 (2026-09-25) より前の画面を開いたままのタブ。
  - 画面を通さない直接の POST (横取りを狙う第三者を含む)。
- 束縛つきの通知が 422 になったとき (OFF でも同じ)、お客様の画面は「支払いは確認できましたが、注文を自動登録できません
  でした。…」(`CheckoutForm.orderNotifyTooOld`) を出して終わる (`hooks/useCheckoutOrderNotify.ts`)。429・5xx・
  422 `tx_not_found`・通信エラーのときは、同じ文と「注文登録を再試行」のボタンを出す。自動で送り直すのは 409 `processing`
  だけ (同じ file の `postOrderNotify`・間隔は `ORDER_NOTIFY_PROCESSING_RETRY_MS`。応答があったときにボタンを出すかは
  `isRetryableOrderNotify` が決め、通信エラーのときはいつも出す)。

**ログで数える 3 つの warn (2026-11-07 に追加)**

点灯の判断に使う数を、本番 KV を読まずにログで数えるための warn。どれも `app/api/order/notify/route.ts` が書く。応答
(status・body)・制御の流れ・KV の操作の順番は変えていない (掟 12・追加のみ)。warn は Vercel → Logs の 1 行 (JSON・
`msg` がイベント名) と、Sentry の event (tag `event` がイベント名) の両方に出る (`lib/logger.ts` の `reportToSentry`・`write`)。

| warn | 出るとき | 項目 |
|---|---|---|
| `order.notify.binding_rejected` | 422 `order_binding_mismatch` を返すたびに 1 回 | `reason`・`enforce` (その要求で強制が効いていたか)・`bindPresent` (body に `bind` があったか)・`chainId`・`merchant`・`txHash` |
| `order.notify.rate_limited` | 429 `rate_limited` を返すとき。プロセスごと・枠ごとに 1 分に 1 回だけ (`warnRateLimited`) | `limiter` (`tx` か `subnet`)・`ipPrefix` (IPv4 /24・IPv6 /64 に丸めた値)・`suppressed` |
| `order.notify.binding_missing_stored` | 束縛なしの relay 注文 (`bindingMissing`) を KV に保存できたとき。保存 1 回につき 1 回 | `chainId`・`merchant`・`txHash`・`orderIdAgentPrefix` (`orderId` が `agent-` で始まるか) |

- `reason` は、`verifyOrderBinding` が断った位置ごとの名前 (`lib/order/orderBindingVerify.ts` の `OrderBindingRejectReason`)。応答には出さない。
  判定の順番と条件は変えていないので、1 つの条件にまとまっている理由は分けられない。
  - `bind_required`: ON で、relay の証拠がある支払いの通知に `bind` が無い。OFF では出ない。この数は「`bind` が
    無いことの関所で断った要求の数」。新しく壊れた支払いの数でも、OFF なら受け付けていた要求の数でもない。
    - この関所は、受取の照合と 1 JPYC 未満の確認より前にある。なので、OFF でも後ろの理由で断られる
      要求も、ON では `bind_required` に入る。例: `bind` が無く forwarder の `Settled` も無い recover の receipt は、OFF では
      `free_ambiguous`、ON では `bind_required` (`tests/lib/orderBindingVerify.test.ts` の、OFF は
      `recover missing Settled cannot downgrade …`・ON は `labels each remaining rejecting return …` の test)。
      後ろの理由は隠れて、`bind_required` に混ざる。
    - 要求ごとに数える。断った要求は処理中の印を戻す (`releaseClaim`) ので、同じ支払いの送り直しも、この関所まで到達して
      再び断られれば、そのたびに 1 件になる。関所より前で返る送り直しは数に入らない (rate limit の 429 と、
      すでにある印への 409 / 200)。
    - OFF なら受け付けていた数の目安は、点灯前の `binding_missing_stored` の件数 (保存 1 回につき 1 回) で取る (3 の 2)。
  - `bind_malformed`: `bind` の形が壊れている。
  - `order_malformed`: `bind` はあるが、注文の項目を正規化できない。
  - `bind_on_standard`: relay の証拠が無い支払い (標準の送金) に `bind` が付いている。
  - `settlement_unmatched`: forwarder を通る支払いで、合う `Settled` が 1 つでない。`bind` が合わないときもここに入る
    (同じ条件なので分けない。`bind` の有無だけは `bindPresent` で分かる)。
  - `settlement_transfer_unmatched`: 選んだ `Settled` と同じ額の、forwarder から店への Transfer が無い。
  - `free_ambiguous`: `Settled` を使わない支払いで、`AuthorizationUsed` か Transfer が 1 つでない、または forwarder の
    `Settled` が混じる。
  - `free_unmatched`: `Settled` を使わない支払いで、Transfer の送り手・受け手が合わない、forwarder を通る、または `bind` が
    合わない。
  - `below_dust`: 対応づいた額が 1 JPYC 未満。
  - `receipt_logs_missing`: receipt のログが読めない。
- `bind` の中身 (secret)・署名・IP は、どの warn にも載せない。`orderId` は、お客様の入力なので丸ごとは載せない。`merchant`
  (受取の店のアドレス) は、route のほかの warn (`order.notify.verify_failed` など) と同じく載せる。公開の店の設定と
  オンチェーンの受け手にある値で、どの店の受注ボードの話かが分かる。`txHash` もオンチェーンで公開の値。
- `rate_limited` を間引くのは、warn が 1 回ごとに Sentry の event になるため (`lib/logger.ts` の `emit`)。拒否のたびに書くと、
  無認証のこの endpoint では、攻撃者が Sentry の event の量を決められる (`lib/agent/activityRateLimit.ts` と同じ型)。
  - 枠ごとに数えるので、片方の枠の拒否が、もう片方の枠の拒否を隠さない。
  - `suppressed` は、同じプロセスで前の warn を書いてから、同じ枠で書かなかった 429 の累積 (`warnRateLimited`)。見ている期間の
    数ではない。期間の最初の warn には、期間より前に書かなかった分が入りうる。最後の warn の後に書かなかった分は、次の
    warn まで出ない (次の warn の前にプロセスが終われば、どこにも出ない)。
- 数え方:
  - `binding_rejected` と `binding_missing_stored` は、warn の件数がそのまま数になる (`bind_required` の数の意味は上の注意)。
  - request log の `/api/order/notify` の 429 は、公開の HTTP の notify の 429 の数 (warn は間引くので、総数には使わない)。
  - agent-order/pay の中の notify の呼び出し (2-4) は、request log に `/api/order/notify` として出ない。中で 429 になっても、
    外側は `/api/agent-order/pay` の HTTP 200・`orderRegistered:false` (`app/api/agent-order/pay/route.ts` の
    `settledOrderResponse`)。この 429 も warn `order.notify.rate_limited` と同じ処理を通る。ただし間引きの状態 (`rateLimitedWarn`・
    `app/api/order/notify/route.ts`) は、実行中の module instance ごと。公開の route と内部の呼び出しで共有される保証はない
    (2 つの route は `maxDuration` も違い、別の function として動くことがある)。
  - 枠ごとの 429 は、その `limiter` の warn の件数と `suppressed` の合計を目安にする (どちらの枠に当たっているか・おおよその
    比)。`suppressed` が期間の境目をまたぎ、最後の分が出ないので、期間の数の下限とも上限とも言えない。
- 残る限界:
  - `NEXT_PUBLIC_LOG_LEVEL=error` だと、3 つとも出ない (`lib/logger.ts` の `readLevel`・`emit`)。既定の `warn` か、それより低い
    設定が前提。
  - ログと Sentry の保存期間はコードでは決まらない (Vercel・Sentry の設定による)。観測の期間が保存期間より長いときは、
    期間の途中で数える。
  - この warn が本番に出る前の要求は、ログに無い。その期間の `bindingMissing` は、これまでどおり KV で数える (2-3)。
  - `orderIdAgentPrefix` は手がかりで、証明ではない。`orderId` はお客様の入力で、直接の POST でも `agent-` で始められる。

**2. 点灯の前提 (4 つ)**

**2-1. #1004 (第 9 回レビュー E-1) が本番に出ていること。**
- txHash ごとの枠 (5 回/分・`checkRateLimit`) は検証の前に数え、拒否した試行も数える (`lib/relay/relayGuards.ts`)。
- txHash はオンチェーンで公開される。鍵が txHash だけだと、第三者が同じ txHash を先に 5 回送るだけで、お客様の正規の通知が
  429 になる。
- OFF の間は、第三者は束縛なしの通知で先に登録できる (`bindingMissing` になる)。ON にするとその道が閉じ、残るのがこの枠の
  使い切り。
- #1004 は `checkRateLimit` に渡す鍵を `order:tx:<小文字の txHash>:<hashIpBucket(clientIp(req)) ?? 'none'>` にした
  (`app/api/order/notify/route.ts` の `POST` の `txIpBucket`)。KV の実際の鍵は、前に `relay:rl:` が付く (`lib/relay/relayGuards.ts`)。
  別の IP からの試行は、お客様の枠を使わない。
- 確かめ方: 今 open-pay.jp に出ている deploy の commit が、merge commit `3c190b87` を含むこと。
  1. Vercel → Deployments で、Production の Current の deployment を開く。状態が Ready で、その commit の sha を控える。
     Vercel の API で open-pay.jp の deployment を引く場合は、READY であることと `githubCommitSha` を見る。
  2. 手元で、その sha が `3c190b87` を含むか確かめる。

     ```bash
     git fetch origin main && git merge-base --is-ancestor 3c190b87 <控えた sha> && echo ok
     ```

  GitHub の deployments の記録 (最新の 1 件) は使わない。最新の 1 件は、失敗や進行中の deploy のこともある。
- 2026-11-06 時点: Vercel で、open-pay.jp の production の deployment は READY・`githubCommitSha` が `e033ad4d` で、
  `3c190b87` を含む。

**2-2. 本番に `IP_HASH_SECRET` (32 byte 以上) があること。**
- 秘密値が無いか 32 byte 未満だと、`hashIpBucket` は null を返す (`lib/net/ipHash.ts` の `hashIp`)。
- そのとき txHash の枠は、すべての要求で `'none'` の 1 つを共有する。鍵は #1004 の前と同じ広さになり、2-1 の手当てが
  効かない。
- IP が取れない要求は、秘密値を見る前に null になり、warn も出さずに `'none'` に入る (`lib/net/ipHash.ts` の `hashIp`・`hashIpBucket`、
  `app/api/order/notify/route.ts` の `POST` の `txIpBucket`)。これは秘密値があっても同じ。
- 確かめ方 (値は読まない): レジの「お店の端末で送る」で QR が出ること。
  - 受け渡しの id とトークンは同じ秘密値の HMAC で作り、32 byte 未満では作らない (`lib/storeHandoffDeps.ts` の `handoffMac`)。
    基準は `hashIp` と同じ 32 byte。QR が出れば、秘密値は 32 byte 以上ある。
  - 作れないと 503 `handoff_unavailable` になる (`lib/storeHandoff.ts` の `createHandoffSession`)。ただしこの 503 は KV の障害でも出るので、
    QR が出ないことだけでは、秘密値が無いとは言えない。
- 補助: Vercel → Logs (production) に warn `ratelimit.ip_hash_disabled` (`reason: secret_missing` / `secret_too_short`)
  が出ていないか見る (`lib/net/ipHash.ts` の `hashIp`)。出ていれば秘密値が無いか短い。ただし、出ていないことだけでは確かめたことに
  ならない。
  - warn はプロセスごとに 1 回だけで、見ている期間より前に出ていれば、その後は出ない。
  - IP が取れない要求では出ない。
  - `NEXT_PUBLIC_LOG_LEVEL=error` では warn 自体が出ない (`lib/logger.ts` の `readLevel`・`emit`)。

**2-3. 束縛なしの relay 注文 (`bindingMissing`) を観測すること。**
- 数える場所は 2 つ。
  1. ログ: warn `order.notify.binding_missing_stored` の件数 (上の「ログで数える 3 つの warn」)。束縛なしの relay 注文を
     保存できたときに 1 回出る。KV を読まずに、全店の数を期間を通して数えられる。
  2. 本番 KV の受注一覧 `order:list:<受取アドレスの小文字>` (`lib/orderRelay.ts` の `orderListKey`)。warn が本番に出る前の期間や、
     ログの保存期間を過ぎた期間は、こちらで数える。各要素は注文の JSON で、束縛なしの relay 注文は `"bindingMissing":true`
     を持つ。以下の 4 つ (KV を読むこと・一覧の上限と期限・読む間隔・重複の除き方) は、KV で数えるときの注意。
- KV を読むのは user の操作 (読むだけ)。SCAN と LRANGE の回数だけ Upstash のコマンドを使う (§14.9c)。KV バックアップ
  (§16.6.1) の対象に `order:` は入っていない。
- 一覧は店ごとに新しい 200 件まで (`ORDER_LIST_MAX`)。注文を保存するたびに、古いものから押し出す
  (`app/api/order/notify/route.ts` の `POST` が呼ぶ `kvLtrim`)。一覧は最後の注文から 72 時間で消える (`ORDER_LIST_TTL_SEC`・保存のたびに張り直す・
  同じところの `kvExpire`)。72 時間より先に、200 件の上限で押し出されることがある。
- 期間を通して数えるなら、店ごとの注文の流量を見て、200 件に押し出される前に読む。72 時間より短い間隔でも読む。
- 読んだ結果は、`chainId` と `txHash` の組で重複を除く (同じ注文が前回と今回の両方に入る)。
- 読む間隔が空いて、取りこぼしが無いと言えない期間の観測は「0 件」と扱わない (数えられなかった期間として残す)。
- 受注ボード (`/create` の「受注」タブ・`/orders/kitchen`・`/orders/hall`) では、その注文のカードに赤い注意
  「支払いと注文の結びつき未確認 — 受け渡し前に手動確認が必要」が出る (`components/OrderBindingNotice.tsx`)。
  ボードは店ごとなので、全店の数は warn か KV で数える。
- ログで数えるのは warn `order.notify.binding_missing_stored` (`app/api/order/notify/route.ts`)。保存の info
  `order.notify.stored` は `bindingMissing` を持たず、既定の `NEXT_PUBLIC_LOG_LEVEL=warn` では出ない
  (`lib/logger.ts` の `readLevel`・`emit`) ので使わない。
- 出どころの手がかり: warn の `orderIdAgentPrefix` が `true` (KV では `orderId` が `agent-` で始まる) で、同じ txHash の warn
  `order.agent.legacy_unreserved` があるものは、旧 agent 経路 (2-4)。それ以外は、古い画面か直接の POST。注文だけでは、
  お客様の正規の注文か横取りかは区別できない。
- 何件なら点灯してよいかは user が決める。A2c の計画では「deploy 後 1〜2 週で bindingMissing の発生を見てから ON
  (user 判断)」としていた。

**2-4. 旧 agent-order/pay の `allowLegacy` 経路を使う相手がいないこと (N8)。**
- agent-order/pay は、支払いを回復するときに予約が見つからない (`missing`) と `allowLegacy` を立てる
  (`app/api/agent-order/pay/route.ts` の `recoverMatchedPayment`)。
- この経路は、束縛なしの通知を内部で `/api/order/notify` に送る (同じ file の `settledOrderResponse`)。agent 注文は
  forwarder のあるチェーンだけで受け、x402 の settle は forwarder を通るので relay の証拠がある。ON ではこの通知が
  422 `order_binding_mismatch` になる。
- この通知は関数の中の呼び出し (agent-order/pay は notify の `POST` を import して直接呼ぶ・`notifyOrder`)。なので、request
  log には `/api/order/notify` の要求として出ない (外側は `/api/agent-order/pay` の 200)。
- ただし、notify の route が書く warn は、この呼び出しでも出る。同じ txHash の `order.agent.legacy_unreserved` の後に出る
  (`tests/lib/order/agentOrderRecovery-lua.test.ts` で確かめている)。
  - ON: `order.notify.binding_rejected` (`reason: bind_required`・`bindPresent: false`)。
  - OFF: `order.notify.binding_missing_stored` (`orderIdAgentPrefix: true`・`orderId` は `agent-` と txHash の先頭 18 文字)。
- ON で断られたときの応答は、支払いは済んだまま `200`・`ok:true`・`orderRegistered:false`。`paymentSettled` と `repair`
  (`do_not_pay_again`) は付かない (`settledOrderResponse` は、予約があるか `allowLegacy` が false のときだけ付ける)。注文は受注ボードに
  出ない。
- 同じ tx の注文がもう登録済みなら、ON でも notify は束縛を見る前に 200 `duplicate` を返し、`orderRegistered:true` になる。
- 今のコードでは、新しい支払いは settle の前に必ず予約する。予約できなければ settle しない
  (`app/api/agent-order/pay/route.ts` の `GET` の `reserveAgentOrder`)。
- この経路に入るのは、再配信の記録 (30 分・`PAYMENT_REDELIVERY_TTL_SEC`) が残っているのに、予約 (24 時間・
  `AGENT_RESERVATION_TTL_SEC`) が無いときだけ。予約の導入 (#586・2026-09-24) より前の記録は、30 分で消えている。
- 確かめ方: Vercel → Logs (production) で、warn `order.agent.legacy_unreserved` が観測の期間に 0 件であること。この経路に
  入るたびに 1 回出る。
- この 0 件は、warn が集まる設定 (既定の `NEXT_PUBLIC_LOG_LEVEL=warn` か、それより低い) が前提。`error` にしていると warn は
  出ないので、0 件でも使う相手がいないとは言えない (`lib/logger.ts` の `readLevel`・`emit`)。

**3. 点灯の手順 (user)**
1. 2-1〜2-4 を確かめる。
2. 基準を取る。点灯前の数日 (「ログで数える 3 つの warn」が本番に出た後) について、Vercel → Logs (production) で次を数えておく。
   - warn `order.notify.binding_missing_stored` の件数。OFF で受け付けていた束縛なしの relay 注文の数で、ON にすると、この
     通知は `reason: bind_required` の 422 に変わる (旧 agent 経路の分は `orderIdAgentPrefix: true`)。
   - warn `order.notify.binding_rejected` の件数を `reason` ごとに。OFF の間、`bind_required` は出ない。
   - 公開の HTTP の `/api/order/notify` の 429 の数 (request log) と、warn `order.notify.rate_limited` の `limiter` ごとの
     件数と `suppressed` の合計 (目安・「ログで数える 3 つの warn」の数え方)。
3. Vercel → Settings → Environment Variables の Production に `ENABLE_ORDER_BIND_ENFORCE=true` を足す。
4. 再 deploy する。この flag は要求ごとに `process.env` を読むが、Vercel は env の変更を新しい deploy にしか入れない
   (Vercel の仕様で、コードでは確かめられない。ほかの server だけの flag も再 deploy で点灯・停止している: §14.8b の
   `ENABLE_X402_DUAL_RAIL_ARC`・§16.4 の `ENABLE_LICENSE_NFT_PUBLIC`)。
5. 点灯後に見るもの:
   - `/api/order/notify` の 422 `order_binding_mismatch`。warn `order.notify.binding_rejected` が、返すたびに 1 回出る。
     ほかの 422 (送金の検証の失敗・`tx_too_old`) は、warn `order.notify.verify_failed` が出る。どちらも warn が集まる
     設定が前提 (既定の `NEXT_PUBLIC_LOG_LEVEL=warn`・`error` だと出ない・`lib/logger.ts` の `readLevel`・`emit`)。
   - `bind` が無いことの関所で断った要求の数は、`reason: bind_required` の件数 (ON でだけ出る)。前は受け付けていた要求の数
     ではない。OFF でも後ろの理由で断られた要求と、同じ支払いの送り直しも入る (「ログで数える 3 つの warn」の注意)。前は
     受け付けていた数は、基準の `binding_missing_stored` の件数と比べて見る。
   - ほかの `reason` (壊れた `bind`・合わない `bind`・標準の送金に付けた `bind`・receipt の中で支払いが 1 つに対応づかない) は
     OFF の間も出るので、基準と比べる。ON で `bind` の無い relay の通知について `bind_required` に隠れるのは、関所より後ろの
     理由 (`settlement_unmatched`・`settlement_transfer_unmatched`・`free_ambiguous`・`free_unmatched`・`below_dust`) だけ。
     `bind_malformed`・`bind_on_standard` は関所より前で断るので隠れない。
   - `bind_required` が出たら、`bind` の無い relay 通知を送る相手 (1 の 3 つ) がいる (その支払いが OFF で受け付けられたかは
     別)。warn の `txHash` で、どの支払いか分かる。お客様から「払ったのに注文が出ない」と申し出があれば、お店がその支払いの
     Tx を見て手で受ける。
   - warn `order.agent.legacy_unreserved` が出たら、その agent 注文は登録されていないかもしれない (2-4)。txHash で受注一覧を
     確かめる。
   - 429。warn `order.notify.rate_limited` の `limiter` で、どちらの枠かを分ける。warn はプロセスごと・枠ごとに
     1 分に 1 回だけで、`suppressed` は前の warn からの累積なので、枠ごとの数は目安。公開の HTTP の 429 の数は request log で
     数える。agent-order/pay の中の呼び出しの 429 は request log に出ず、warn にだけ入る (「ログで数える 3 つの warn」)。
     - txHash の枠 (`limiter: tx`): 同じ txHash と IP bucket (IPv4 /32・IPv6 /64) の組で、直近 60 秒の 6 回目以降
       (`lib/relay/relayGuards.ts` の `checkRateLimit`)。同じ IP bucket の第三者は、E-1 の手当ての後も使い切れる (#1004 で
       受け入れた残り)。
     - subnet の枠 (`limiter: subnet`): txHash をまたいで、IPv4 /24・IPv6 /64 ごとに、60 秒の固定窓で 120 回まで
       (`app/api/order/notify/route.ts` が `lib/relay/relayGuards.ts` の `checkReadRateLimit` を呼ぶところ・`lib/net/ipPrefix.ts` の `anonymizedIpPrefix`)。
     - `limiter: tx` が基準より増えたら、txHash の枠の使い切りを疑う。`limiter: subnet` だけが増えたなら、同じ /24 (IPv6 は
       /64) からの多くの通知 (flood か、大きな NAT)。`ipPrefix` で送り元の範囲が分かる (warn を書いた 1 件目の分だけ)。
   - お客様のブラウザの warn `checkout.webhook.non_ok` (Sentry) も目安になる。`status` と `statusText` を持つ。束縛なしの
     経路 (`hooks/useCheckoutOrderNotify.ts` の完了の通知と通常決済の部分の通知) は通知先の origin・hash も持ち、束縛つきの
     経路 (同じ file の束縛した注文の通知) は持たない。応答 body の理由 (`error`) は、完了の通知が 422 (か、本文が
     `{ ok: true }` でない 2xx) を受けたときだけ `serverError` の欄に入る (`lib/order/notifyRetry.ts` に並べた、route が
     返す語のときだけ)。
   - 完了の通知は、最初の失敗を上の event で 1 件出した後、自動で 2 回まで送り直す。それでも届かなかったとき (と、
     送り直さない失敗のとき) に warn `checkout.webhook.undelivered` を 1 件出す。欄は `status` (通信の失敗なら `error`)・
     `attempts` (送った回数)・`serverError`・`noticeShown` (お客様に「自動登録できませんでした」を出したか)・通知先の
     origin・hash。`noticeShown` が false になるのは、同じ支払いの部分の通知が届いていたとき (注文はお店にある) と、
     お客様が画面を離れた後に止まったとき (届いたかは、この欄からは分からない)。送り直し・案内・この event は、同じ
     支払いの部分の通知が全部終わってから (応答が返り、2xx なら本文も読み終えてから) で、終わらない間は出ない。
     例外は、完了の通知が 422 `tx_too_old` を受けたとき: 部分の通知を待たず、届いていたかも見ずに、応答を受けた時点で
     案内とこの event を出す (案内を出す時点を、今までの画面と同じにするため。`noticeShown` は画面があれば true)。

**4. 戻し方**
- `ENABLE_ORDER_BIND_ENFORCE` を消すか `false` にして、再 deploy する。束縛なしの relay 通知は、また `bindingMissing` を
  付けて受け付ける。
- 戻して効くのは、ON の間に `bind` が無いことだけを理由に断られた新しい通知だけ。その通知は注文を作らず、自分が置いた
  処理中の印も消している (`releaseClaim` は自分が置いた印だけを消し、ほかの要求の印は消さない・
  `app/api/order/notify/route.ts`)。
- その通知は、OFF に戻した後に同じ通知が届けば、ほかの条件を満たし、支払いの block から 30 分以内なら受け付ける。30 分を
  過ぎると 422 `tx_too_old`。
- 壊れた `bind`・合わない `bind` の通知は、OFF に戻しても 422 のまま (OFF でも断る)。
- 落ちた通知を自動で送り直す仕組みは無い。旧 agent 経路は、同じ署名ヘッダが再送されたとき (再配信の記録が残る 30 分の間)
  だけ通知を出し直す。30 分を過ぎた注文は、お店がお客様の Tx を見て手で受ける。

**5. 公開文言・法務文書・llms.txt**
- 触れる必要は無い。料率・対応チェーン・課金条件は変わらないので、掟 14 の開示 3 点セットの対象外。
- 束縛に触れている画面の文言は、受注ボードの 2 つ (`OrderBinding.unverified`・`OrderBinding.unboundPayment`) だけ。ON でも
  そのまま使う。点灯の前に保存した `bindingMissing` の注文は、一覧から消えるまで赤い注意を出し続ける。
- お客様の画面の文言 (`CheckoutForm.orderNotifyTooOld`・`CheckoutForm.retryOrderNotify`) も変わらない。
- `public/llms.txt`・`lib/legal.ts`・`docs/CHECKOUT.md` に束縛の記述は無い (2026-11-06 に grep で確認)。`docs/ENV.md` の
  行は今のコードと合っていて、直す必要は無い。

**ON でも残るもの (受容済み)**
- 標準の ERC-20 送金と、relay を使わない ERC-4337/7702 の支払いは束縛されない (受注ボードの黄色の注記 `unboundPayment`・
  A2c §4)。
- お客様と同じ IP (同じ NAT・店内 Wi-Fi・CGNAT) の第三者は、txHash の枠を使い切れる (#1004 で受け入れた残り)。

## §14 x402 facilitator (JPYC 都度課金) go-live SOP

AI エージェント向け x402 (HTTP 402) ファシリテーター + 公開カタログ (discovery)。買い手上乗せ手数料
max(1 JPYC, 1%) を**非カストディ**に forwarder 分割 (seller = 表示額・feeReceiver = 手数料)。settle は LIVE の
recover (`lib/relay/forwarderSettleService`) と同一コアを再利用。詳細は memory:project_x402_facilitator。
料率の真実点は `lib/x402/facilitatorConfig.ts` (legal `DISCLOSED_X402_FEE` フェンス)。対象 chain は
Polygon (mainnet) / Amoy (testnet)。

### §14.1 既定 (現状 = inert・ロールバック先)
- `NEXT_PUBLIC_ENABLE_X402_FACILITATOR` 既定 **OFF**。OFF では全 route (`/api/facilitator/{supported,
  verify,settle,verify-receipt,resources,resources/[id]}` + `/api/discovery` + `/api/paid/{demo,stores}`) が **404 = 完全 inert**。
  X402DiscoveryView もマウントされない。
- **この OFF が安全状態であり、ロールバック先**。

### §14.2 go-live 手順 (server / SDK / MCP の wire rollout 順序は不問)
1. **先に testnet 実機 E2E (必須・§14.4)**。通すまで mainnet 点灯しない。
2. **開示の同梱**: `lib/news.ts` の x402 ファシリテーター手数料お知らせ (施行日 2026-06-28・
   `DISCLOSED_X402_FEE` bps=100 / floor=1 JPYC) がリリースに含まれること。env 料率を変えるなら起動時
   `x402.facilitator.fee_disclosure_divergence` warn が出ないよう本文も改定する。
3. `NEXT_PUBLIC_FEE_RECEIVER_ADDRESS` 設定済 (mainnet 未設定は build throw)。手数料の受領先。
4. `X402_PAY_TO_ADDRESS` 設定済。first-party resource (`/api/paid/demo`, `/api/paid/stores`) の seller 受領先。
5. `NEXT_PUBLIC_JPYC_FORWARDER_POLYGON` 設定済 (未設定は readiness 503 `forwarder_unconfigured`)。
6. **専用 receipt 署名鍵**: `X402_RECEIPT_SIGNING_KEY` (server-only・relayer 鍵とは**別の専用鍵**) を投入。
   未設定でも settle は成立するが receipt は null (オフライン検証を提供しない)。公開 signer は
   `/api/facilitator/supported` の `receiptSigner` で配布。署名付きの有料商品 (JPYC 支払い証明・
   Directory ライセンス版) は未設定/不正だと支払いを受けずに 503 `signer_unavailable` を返す
   (`node scripts/verify-production-config.mjs` の「x402 receipt signer」で確認)。
7. **optional reservation / mainnet hardening の前提**:
   - `/verify` の reservation は best-effort。KV が利用可能で記録に成功した場合だけ
     `reservationToken` を追加する。KV 未設定・障害・同じ resource の予約競合でも、従来の verify 成功条件と
     応答を変えず `reservation_unavailable` 等を返さない。
   - 例外は 1 つだけ: 自分で予約を作れなかった verify は、同じ authorization (chainId / from / nonce) に前から
     ある予約を読み、**別の resource の予約**だと読めたときだけ HTTP 200 の
     `{ isValid:false, invalidReason:'reservation_invalid', payer }` を返す (この組は `/settle` が必ず 409
     `reservation_invalid` で断るので、売り手が verify の後に upstream を走らせないようにする)。resource は
     `paymentRequirements.resource` の文字列の完全一致で比べる (query の順や encode が違えば別)。予約なし・
     壊れた record・同じ resource・読み取りの失敗 (KV 障害) は従来どおり `isValid:true`。
   - `/settle` は予約不在・予約 KV 障害なら従来の冪等・nonce 使用済み検証へ進む。KV 上に既存予約が
     あり、その resource または明示 token が食い違う場合だけ追加防御として拒否する。
   - `/settle` は、verify の token で予約を使い (consume が `consumed`)、しかも冪等の鍵を取って自分で取引を
     送ったときだけ、「token ↔ 送った取引の hash」を支払い (chainId / from / nonce) ごとに 30 分残す
     (`x402fac:binding:v1:`・送った直後 (poll の前) に 1 回だけ書き、poll の後の置き換えの hash では書き直さない =
     置き換えの取引で確定したら unmatched)。replay・予約なし・予約 KV 障害・token なしでは書かない。書けなくても
     settle の応答と HTTP の状態は変えない
     (warn `x402.facilitator.settle_binding_unrecorded` / `relay.forwarder.submitted_hash_hook_failed`)。
     そのため、予約を使った後に断られた settle (残高不足など) を同じ支払いと token でやり直すと、2 回目は replay になり、
     成立しても `/status` は `unmatched` のまま。settle の応答で成功と分かれば影響は無く、結果が分からずに `/status` で確かめる
     ときだけ、売り手は渡さない側に倒れる。避けるには、未送信が確定した拒否のときに限って、買い手が新しい authorization (新しい nonce) を
     作り、verify からやり直す (同じ authorization に署名し直しても、同じ予約に当たる)。予約を使う前に返る 429
     (`ip_rate_limited`) は、同じ支払いと token でそのままやり直せる。
   - `/verify` は、使用済みの authorization にも `isValid:true` を返す (#272 の意図した動作)。使用済みかどうかは `/settle` が
     確かめるので、売り手は verify だけで渡さず、settle の成功を待つ。
   - `/status` は本文に `reservationToken` があるときだけ `reservation: 'matched' | 'unmatched'` を足す。
     matched は、署名済みの本文から求めた支払いの記録がこの token のもので、記録した取引のレシート (hash が一致) が成功し、
     その中にこの nonce の Settled があるときだけ (`state:'settled'`・`txHash` は記録した取引)。それ以外
     (記録なし・token 違い・別の取引で確定・revert・未確定・30 分の期限切れ・KV/RPC の失敗) は token なしと
     同じ答えに `unmatched`。読む順は、本文の署名・fee の確かめ → この token の記録の照合 → (matched でなければ)
     token なしと同じオンチェーンの解決 (matched のときは冪等の記録・authorizationState・取引の探索を読まない)。
     token が無い本文の応答は従来どおり。売り手 (x402-jpyc-gateway 等) は、settle が
     202・応答なしだった要求の回答を `matched` のときだけ渡してよい (`settled` だけでは自分の settle が送った
     決済か分からない)。
   - facilitator server/routes、SDK、MCP の **wire rollout 順序に制約はない**:
     - 新 server + 旧 SDK/MCP: token 無し settle を従来経路で継続する。
     - 旧 server + 新 SDK/MCP: token が返らなくても SDK は従来経路で継続する。
     - 全 component 更新後: token が返った場合だけ facilitator の補助照合も有効になる。
   - npm artifact 作成上は、SDK publish 後に公式 npm registry から
     `packages/x402-mcp/package-lock.json` を再生成し、SDK 0.5.0 entry の `integrity` が入ったことを
     確認して MCP smoke / test を再実行する。これは wire 互換性のための deploy 順序ではない。この
     実装作業では publish しない。
   - 以下は settle を self-host relayer で broadcast する mainnet 固有の従来前提:
     - `RELAYER_PRIVATE_KEY` 設定済 (未設定は `PROVIDER!=self-host` → settle 503
       `relay_not_configured`)。
     - `RELAY_MAX_GAS_COST_WEI` (Polygon native gas 上限・wei) 設定済。未設定 (=0) は settle 503
       `gas_ceiling_required` で**意図的に止まる** (赤字 broadcast 防止)。値は §9.5 同様の実測ベースで調整。
     - KV (`KV_REST_API_URL` / `KV_REST_API_TOKEN`) 設定済。mainnet settle の既存冪等 claim が
       fail-open になると二重 submit しうるため、未設定は従来どおり 503 `kv_required`。
8. フラグ点灯 (NEXT_PUBLIC_* は build-time inline → **再デプロイ必須**):
   `NEXT_PUBLIC_ENABLE_X402_FACILITATOR=1`。必要なら運営自身の resource を SIWE で seed 登録 (空カタログ回避)。

### §14.2a Registry URL claim の移行 (B12b)

1. **deploy 前に read-only 棚卸し**: 運用用の `KV_REST_API_URL` / `KV_REST_API_TOKEN` を設定し、
   `node scripts/x402-registry-url-claims.mjs` を実行する。hidden・inactive・index 外を含む全件が対象。
   `invalid` と重複一覧 (merchant / recipient / active / hidden / createdAt) を人間が確認する。
2. **すべての registry writer を新 CAS に更新してから** `--apply` を実行する。旧 PATCH が残る間に
   claim を作ると、URL だけが移動し古い claim が残る。ローリング deploy 中・旧版への rollback 中は
   backfill を実行しない。claim は URL の一意性の補助であり、origin 所有証明ではない。
3. **競合は自動解消しない**: 最古・最新・最初の PATCH/probe を正当な所有者の根拠にしない。
   運用者が提供者と受取先を別途確認し、各所有者の認証済 PATCH (別 URL へ移動) / DELETE
   (soft-delete) で不要な active 掲載を解消する。旧 URL の `invalid` は削除する前に所有者が修正する。
   inactive の `invalid` は通常の PATCH 対象外なので、監査データを保った個別修復を人間レビューに回す
   (`--apply` は inactive を含む `invalid` が残る間は全書込を止める)。
   非協力・所有者不明の場合は競合を残して個別の人間レビューに回す。admin claim 解放ツールは無い。
4. 棚卸しを再実行し、`invalid` が無いことを確認して
   `node scripts/x402-registry-url-claims.mjs --apply` を実行する。active がちょうど1件の URL だけを
   書き込み、競合には勝者を選ばない。`changed` は並走変更なので再棚卸しする。レコードは削除しない。
5. 再検証の `urlTaken` と `x402.reverify.url_taken` warn を確認する。競合中の hidden 解除は保留されるが、
   成功 probe のカウンタリセットは継続する。移行完了までは未 claim の旧データに一意性を仮定しない。
   `url_taken` は signed-in 登録者へ hidden を含む掲載済み URL の存在を示す (受容済みの挙動)。

### §14.3 ロールバック (安全状態へ即復帰)
- **最速 (全停止)**: `NEXT_PUBLIC_ENABLE_X402_FACILITATOR=0` + 再デプロイ → 全 route 404 = 完全 inert。
- **settle だけ止める (登録/閲覧は残す)**: `RELAYER_PRIVATE_KEY` を外す → settle 503 `relay_not_configured`
  (verify / discovery / resources は生存)。
- **コード巻き戻し**: x402 facilitator の commit を `git revert` (PR 列は memory:project_x402_facilitator)。
- ※ NEXT_PUBLIC_* は build-time inline のため env 変更には再デプロイが要る (Vercel)。

### §14.4 testnet 実機 E2E (リリース前必須・未自動化の唯一の経路)
flag ON + forwarder/JPYC 設定済の Amoy (80002) で 1 周する。route テストは settleViaForwarder を実コアで
回すが (poll/submit を mock)、**実 on-chain broadcast はこの手順のみ**:
1. **登録**: SIWE サインイン → `/discovery` で resource 登録 (POST /api/facilitator/resources) → 201 +
   paywallSnippet。公開カタログ (`/api/discovery`) に accepts (fee 込み) 付きで現れる。
   first-party resource (`/api/paid/demo`, `/api/paid/stores`) が `/api/discovery` の先頭に並ぶことも確認。
2. **verify**: 正しい署名 → 従来どおり `isValid:true`。KV 正常時、**初回**の verify には
   `reservationToken` が追加される。**同じ resource への送り直し**は `isValid:true` で token なし (正常)。
   KV 未設定・障害時も reservation 系エラーにならないこと。例外は、同じ
   authorization に別の resource の予約が前からある場合だけで、`isValid:false`・`reservation_invalid`
   (同じ authorization を resource だけ変えて 2 回 verify すると、2 回目がこうなる)。改竄 feeValue →
   `fee_value_mismatch` (broadcast せず)。SDK の同一 gate instance では同じ authorization の並列
   verify が一件だけ settlement capability を得ること。
3. **settle**: token あり・なしの両方が従来の settle core へ進み、既存予約との resource/token
   不一致だけが 409 `reservation_invalid` になること。実 settle → 成功 tx を explorer で確認。
   続けて同じ本文に verify の `reservationToken` を足して `/api/facilitator/status` を呼び、
   `reservation:'matched'` と settle の tx が返ること・別の token では `'unmatched'` になることを確認。
   merchant = 表示額・`FEE_RECEIVER` = 手数料 (max(2,1%)) が同一 tx で着金。
   `recordSettlement` が会計記録 (`x402:settlement:<id>`・400 日で消える)。
4. **receipt**: settle 応答の receipt を `/api/facilitator/verify-receipt` で検証 → `valid:true`・
   signer = `/supported` の receiptSigner。
5. **first-party demo**: `scripts/x402-buyer-example.mjs` を `BUYER_PRIVATE_KEY=... RESOURCE_URL=https://open-pay.jp/api/paid/demo node ...`
   で実行し、1 JPYC + 手数料 1 JPYC の unlock と `X-PAYMENT-RESPONSE` を確認。
6. **モデレーション**: 無料公開 URL を登録 → 400 `resource_not_gated`。正当性表明なし → `attestation_required`。
7. **owner-auth**: 他人の resource を PATCH/DELETE → 403。
   ※ Amoy 1 周は本リリース準備中に実施済 (register→discover→settle→receipt verify)。点灯前に再確認。

### §14.5 監視
- settle / 登録系の障害は `x402.facilitator.*` (16 イベント: `gas_ceiling_required` / `kv_required` /
  `reverted` / `pending` / `relay_error` / `settlement_record_failed` / `resource_{list,count,create,
  update,deactivate}_failed` / `resource_not_gated` 等) として logger 経由で Sentry へ。discovery は
  `x402.discovery.requirements_failed`。Sentry alert rule を §11.3 に追加すること。
- 起動時 `x402.facilitator.fee_disclosure_divergence` (env 料率 ↔ 開示乖離) を Sentry で監視。
- 点灯直後は `FEE_RECEIVER` の着金 + settle tx + 上記イベントを目視。
- 負荷: `/api/discovery` は §11.6 load-test mix に含む (`x402-discovery` シナリオ)。discovery は edge キャッシュ
  (`Cache-Control: s-maxage=10, stale-while-revalidate=30`) + `resolveIds` 有界並列 (同時 25) のため、
  カタログ増でも 1 リクエスト当たりの KV ファンアウトは有界。
- **公開待ちの LIST (`x402:resources:pending`・2026-12 の監査 R2-H-01 の b)**。公開の一覧が読む `x402:resources:index` には
  **公開中の掲載だけ**を置き、hidden の掲載 (公開待ち・モデレーションの hidden・台帳の継承) の id は `x402:resources:pending`
  に置く。判定不能の URL を大量に登録して index の先頭 500 件を埋め、公開中の掲載を一覧から押し出す経路を断つ。設計と
  状態遷移表は `plans/x402-index-public-only.md` (ローカル)。2 回に分けて配った: 第 1 段 = 読む・移す・消す側 (#1253)、
  第 2 段 = 書く側と巡回の締め切り (この版)。
  - **どちらの LIST か**: 公開で作る登録は index の先頭・公開待ちで作る登録と台帳を継いだ登録は公開待ちの LIST の先頭。編集
    で公開中の掲載が hidden になった回 (確かめていない URL への変更・台帳済 URL への変更) は、同じ CAS の中で公開待ちの
    LIST の先頭へ移す。毎時の再検証は、状態が変わった回か、読んだ LIST があるべき LIST と違う回だけ、「あるべき LIST に
    無ければ入れる → 違う LIST から消す」(入れてから消すので、途中で止まっても id はどちらかの LIST に残る)。index へ入れる
    位置は、一度も公開されたことのない公開待ちは先頭・一度公開された掲載 (record の `everPublic: true`) は末尾 (隠す → 戻すで
    先頭へ割り込まない)。削除は両方の LIST から消す。公開の一覧は今までどおり record の hidden でも絞る (LIST の場所だけで
    公開は決まらない)。
  - **巡回**: 毎時の再検証は公開待ちの LIST の末尾から 5 件を先頭へ回して (RPOPLPUSH・`REVERIFY_ROTATE_PENDING`) 確かめる。
    500 件の窓は無く、M 件なら `ceil(M / 5)` 回で全件に届く (100 件で 20 時間・500 件で 100 時間)。回している間に登録や
    公開で LIST が変わっても、飛ばされる id は無い。公開待ちを確かめた分だけ公開中の枠 25 を減らす (公開待ちが 0 件なら
    今までと同じ)。index の窓にもいる id (古い版の跡) は 1 回だけ確かめ、どちらかの LIST に直す (warn
    `x402.reverify.list_overlap`)。公開待ちの LIST にいる削除済み・record なしの id は、その回に両方の LIST から消す。
  - **締め切り (run の開始から)**: probe 1 件は DNS 込みで 11 秒で切る (返らなければ fetch の失敗と同じ transient = 照合も
    閾値も動かさない)。確かめる順は公開待ち → 公開中で、公開待ちの 5 件は必ず始める。公開中の probe を始めるのは 38 秒まで
    (directory の日は 23 秒まで)。切った公開中は cursor で次の run の最初に回す (cursor は始めた公開中の直後へ進む)。
    directory の検査は 1 件 3 秒・全体 15 秒で、始めるのは「経過 + 15 秒 ≤ 50 秒」のときだけ。15 秒で終わらなかった回は
    snapshot を保存せず次の時間にやり直す (`summary.directory` は全部 0・`ran: false`・503 にしない・warn
    `x402.reverify.directory_incomplete`)。公開中を切った回・directory を飛ばした回は warn `x402.reverify.deadline_cut`。
    応答に `pending: { length, selected }` (LIST の長さと、この回に公開待ちの枠で確かめた数) と `deadline: { cutPublic,
    directorySkipped, directoryIncomplete }` が出る (503 の応答にも)。
  - **storage エラー**: 公開待ちの 1 件の失敗・LIST を回せなかった回 (`storageFailures` の `pending-list`)・削除済みの掃除の
    失敗 (`stage: 'cleanup'`) は、応答の 503 と warn `x402.reverify.storage_error` に出るが、公開中の巡回 (`reverify:cursor`
    の `offset`・`storageErrorStreak`) は止めない。`lastOkAt` は進まないので、続けば鮮度の検査と予備の workflow が赤になる。
    公開待ちの対象には quarantine が無い (5 件以下なら毎回同じ対象を確かめるので、ずっと失敗する 1 件があると毎時 503 が
    続く)。届かない・照合が合わない公開待ちがあると `x402.reverify.pending_gate_mismatch` と警報 (`ALERT_WEBHOOK_URL`) も
    毎時出る (5 件以下のとき)。
  - **配るとき (Skew Protection・`x-deployment-id` / `?dpl=`)**: merge の前に Threshold が #1253 (87c700f2) 以降であることを
    確かめる (それより前の版の削除は公開待ちの LIST から消さない)。デプロイしたら Threshold をこの版にする (それまで #1253 の
    版の登録・編集を呼べると、hidden を index の先頭へ入れられる)。cron は `CRON_SECRET` が要るので、古い版の再検証は外から
    呼べない。
  - **データの移行は無い**: 古い版が index に入れた hidden は、再検証がその掲載を見た回に公開待ちの LIST へ移す (ok なら
    index の位置のまま公開)。`everPublic` は再検証が公開中の掲載を見た回に付く。スクリプトで LIST を書き換えない。
  - **切り戻し**: Instant Rollback は**直前の本番 (#1253 以降) へ**。#1253 より前へは戻さない (公開待ちの LIST を読まない版
    では、そこにしか無い掲載が確かめられず、削除済みの id も残る)。Threshold を戻した先にする。LIST・record・cursor は手で
    触らない (戻した間に index へ入った hidden は、進め直した後の再検証が移す)。#1253 の版の再検証は公開待ちの LIST の先頭
    500 件までしか読まないので、切り戻しが長引くなら LIST の長さを見て判断する (切り戻す前の最後の応答の `pending.length`。
    #1253 の版の応答には無いので、戻した後は Upstash の Data Browser で `x402:resources:pending` の長さを見る)。
  - **hidden URL の台帳を書く掲載 (2026-12-23)**: 台帳 (`x402:hidden-url:<sha256>`・30 日) を書く・延ばすのは、hidden で、
    公開待ちの印が無く、今の URL が確かめ済み (record の `confirmedUrl` が `url` と同じ = 照合の合う 402 で公開されたか、
    再検証が ok を見た) の掲載だけ。公開待ちのまま隠れた掲載・台帳を継いだ掲載・URL を替えて未確認の掲載は、再検証でも
    削除でも書かない。`confirmedUrl` の無い record は再検証が付ける (公開中か、同じ URL の `lastOkAt` があるとき・データの
    移行は無い)。
    - 例外: 古い版で公開され、再検証の ok が一度も無いまま違反で隠れた掲載は、確かめ済みとみなさない (立っている台帳は
      30 日で切れる。登録し直して公開に戻すには、照合の合う 402 が要る)。
    - 配るとき: デプロイしたら Skew Protection の Threshold をこの版にする (古い版の削除は前の規則で台帳を書く)。Instant
      Rollback の間は、再検証も前の規則で書く (その台帳は最後の更新から 30 日で切れる)。
    - 台帳を継いで hidden になった掲載を戻す: 台帳の期限を待ち (最後に書かれてから 30 日。同じ origin + path に確かめ済みで
      hidden の掲載がある間は、再検証のたびに延びる)、出品者が削除 → 再登録し、SDK・スニペットの掲載 ID を新しい ID に
      替えて配り直す (前の ID の照会は 404 のまま)。登録の上限 (100 件) は削除済みも数え、出品者の画面には出ないので、削除の前に
      運営が `x402:merchant:<小文字の address>:resources` の長さを確かめる。台帳の鍵を手で消さない: 書いた掲載が URL を替えていると record から元の URL を
      たどれず、違反で隠れた掲載の台帳でないことを確かめきれない。
  - **残る限界**: 本物の 402 を返す公開中の掲載を大量に作る埋め立ては閉じない。公開待ちの LIST の長さに上限は無い (応答の
    `pending.length` で見る)。どちらの LIST にも無い公開中の掲載 (古い版の CAS が途中で止まった跡) は自動では戻らない (持ち主の
    削除 → 再登録)。そのほか:
    - 公開待ちの LIST が約 3,600 件 (毎時 1 run のとき・5 件 × 720 時間) を超えると、モデレーションの hidden の次の確認が台帳の
      期限 (30 日・確かめるたびに延びる) より遅れ、台帳が切れうる。
    - cron が index を読んでから公開待ちの LIST を回すまでの間に、編集で公開待ちへ移った掲載は、公開中の位置で確かめる。そこを
      締め切りで切られた回は、次の run で確かめる (1 回分の遅れ)。
    - key の型が壊れて script が途中で止まった跡 (両方の LIST にいる・index にいる hidden) は、index の先頭 500 件の窓の中なら次の
      run で直る。窓の外は窓に入るまで直らない (一覧には出ず、公開中を押し出さない)。登録と編集は、失敗しうる LIST の命令を
      record と claim を書く前に置くので、公開待ちの LIST の型が壊れた回は何も書かずに storage を返す。
    - probe を 11 秒で切っても、元の probe (DNS の後の GET) は止めない (結果は捨てる)。KV の書込が timeout に近いほど遅い回と
      警報 (`ALERT_WEBHOOK_URL`) が重なると、関数の 60 秒を超えうる (cursor と `lastOkAt` は保存済み)。
- **再検証で掲載の見え方が変わった回 (warn `x402.reverify.visibility_changed`・2026-11-09)**。毎時の再検証
  (`/api/cron/reverify`) で、掲載が公開から hidden になった回・hidden から公開に戻った回・公開待ちが最初の確認を通って公開に
  進んだ回に、対象ごとに warn を 1 件出す (外部の掲載と first-party の両方)。本番の logger は warn 以上しか出さず、集計
  (`x402.reverify.completed` の `hidden` / `restored`) は info なので本番のログには残らない (2026-11-08: 外部の掲載の URL が
  410 になり `violation_gone` で hidden になったが、どの掲載がいつ hidden になったかを読めなかった)。見え方が変わらない回
  (公開のまま・hidden のまま・公開待ちのまま) と、CAS が結果を捨てた回 (`pay_to_changed` / `url_changed` / `duplicate` /
  `storage` 等) と、`url_taken` 等で hidden の解除が保留された回は出さない。
  - 項目: `runId` / `target` (`external:<id>` / `first-party:<path>`) / `host` (確認した URL のホスト) / `verdict` (この回の
    判定: `violation_gone` / `violation_200_ungated` / `violation_foreign_402` / `violation_gate_mismatch` / `ok_402_openpay` /
    `transient`) / `change` / `pendingAtRead` / `failures` (この回の後の確定違反の連続の回数) / `authFailures` (この回の後の
    締め出しの連続の回数)。
  - `change` は CAS の結果 (hidden の前後) で確かに言える 2 つだけ: `hidden` (公開 → hidden。確定違反 3 回連続か、締め出し
    (401 / 403・別ホストへの redirect) 6 回連続) / `restored` (hidden → 公開。OpenPay の 402 で戻った・外部の掲載は照合が
    合う 402)。公開待ちが最初の確認を通って公開に進んだ回も `restored` (集計の `restored` も従来どおり両方を数える)。
  - `pendingAtRead`: probe の前に掲載を読んだとき公開待ち (`pendingFirstVerification`) だったか (first-party は常に `false`)。
    読取時の事実で、CAS の時点の状態ではない。`restored` + `pendingAtRead: true` は普通は「公開待ちが最初の確認を通って公開に
    進んだ」回。ただし probe の間に出品者が URL を台帳済みの URL へ変えて元に戻した稀な場合は、その PATCH で印が外れて
    (モデレーションの hidden に移り) 戻しても付かないが、CAS は今の URL が probe の URL と同じかしか見ないので往復を検出できず、
    CAS が通って `restored` + `pendingAtRead: true` になる (ログの分類のためだけに CAS は変えない)。
  - 読み方: Vercel → Logs (production) で `visibility_changed` を全文検索する。Sentry → Issues で
    `event:x402.reverify.visibility_changed` を検索する。`verdict` が `violation_gone` なら掲載の URL が 404 / 410 を返している
    (出品者がサーバーを止めた・URL を変えた)、`transient` で `authFailures` が 6 なら締め出しが続いている。照合の不一致で hidden
    になった回は、下の `x402.reverify.gate_mismatch` (`outcome: hidden`) とこれの両方が出る (gate_mismatch は不一致の記録、
    こちらは理由を問わず見え方の変化だけを拾う)。
  - 量: 遷移した回だけ (1 件の掲載につき、hidden になった回と戻った回に 1 件ずつ)。
  - 警報 (`ALERT_WEBHOOK_URL`) は Vercel の env に設定したときだけ鳴る (任意)。文面は件数だけで、どの掲載かは載らない。
    設定の有無に関わらず、見え方の変化はこの warn で見る。
- **再検証の照合 (強制・E-3 の残り・2026-10-30 user 裁定 (b) の「強制」の段・#958 の観測の後)**。外部の掲載の再検証は、
  どの状態でも、OpenPay の 402 (`ok`) を登録と同じ照合 (`lib/x402/registrationGateMatch.ts`・受取先
  `extra.openpay.merchant` / チェーン / JPYC / forwarder・掲載の `payTo` が期待値) に通し、合ったときだけ `ok` にする
  (追加の HTTP なし・USDC / Arc の accept は照合しない)。照合に使った `payTo` を CAS に渡し、probe の間に `payTo` が
  編集されていたら結果を捨てる (`pay_to_changed`)。first-party は照合しない。

  | 掲載の状態 | 合わない 402 の verdict | どうなるか | warn |
  |---|---|---|---|
  | 公開中 | `violation_gate_mismatch` (確定違反) | 違反のカウンタ `failures` を数える (集計の `violations` にも入る・警報を設定していればその文面にも)。3 回連続で hidden (URL 台帳も立つ) | `x402.reverify.gate_mismatch` |
  | モデレーションの hidden (印なし) | `violation_gate_mismatch` (確定違反) | 戻らない (hidden のまま・確かめ済みなら台帳を延ばす)。照合が合う 402 を受け取ったときだけ戻る | `x402.reverify.gate_mismatch` |
  | 公開待ち (`pendingFirstVerification`) | `pending_gate_mismatch` (transient・#957 のまま) | 印つきの hidden のまま・`failures` は動かさない (違反に数えると閾値で印が外れ、ID の照会が 404 になって、ゲートの設定がまだ合わないだけの新しい掲載をモデレーションの hidden にしてしまう) | `x402.reverify.pending_gate_mismatch` |

  - #957 の「残る穴」1〜3 (閾値で印が外れる・台帳のある URL への PATCH・台帳を継承した新規登録) はこれで閉じる。どれも
    hidden のまま印のない hidden に移るだけで (公開される時間は無い)、その復帰が照合を求めるため。
  - warn `x402.reverify.gate_mismatch` の項目: `runId` / `target` (`external:<id>`) / `host` (掲載の URL のホスト) /
    `mismatch` (`payTo` / `network` / `asset` / `forwarder`) / `visibility` (再検証の前の状態 `visible` / `hidden`) /
    `outcome` と次のどちらか:
    - `counted` (違反に数えた・公開のまま) / `hidden` (この回に閾値で hidden になった) / `kept_hidden` (hidden のまま) と、
      `failures` (この回の後の連続の回数)。
    - `not_applied` (CAS が結果を捨てた) と `reason` (`pay_to_changed` / `url_changed` / `duplicate` / `storage` 等)。
  - 読み方: Sentry → Issues で `event:x402.reverify.gate_mismatch` (公開待ちは `event:x402.reverify.pending_gate_mismatch`)
    を検索する。Vercel → Logs (production) で `gate_mismatch` を全文検索すると両方が出る (Sentry の取りこぼしの確認用)。
  - 出たときの対応: 多いのは出品者のゲートの設定ミス (別の掲載 ID を引いている・古い受取先の固定値・testnet を向いている)
    か、他人の 402 の転用。`counted` が 3 回続けば hidden になる。出品者に連絡してゲートを直してもらえば、次の確認で
    自動で戻る (手で戻す経路は無い・正規の復帰は照合が合う 402 だけ)。**ただし自動で戻れるのは、掲載の照会に頼らずに
    402 を作るゲートだけ**。OpenPay の SDK のゲート (`createJpycGate`) は 402 を作るのに `/api/discovery/{id}` を読み、
    hidden の間はそれが 404 なので 402 を作れず、直しても自動では戻らない (照合の強制の前からある、hidden 全般の制約。
    SDK のゲートは受取先を掲載から読むので、照合が合わないこと自体は普通は起きない)。受取先を変える PATCH の直後は、ゲートのキャッシュ
    (掲載の照会の edge 5 分 + ゲートの 5 分) の間だけ古い受取先の 402 が返りうるが、毎時の確認で 3 回連続にはならない。
  - 公開中の不一致 (登録の後でゲートの設定が変わった等) は、同じ URL のまま確定違反が 3 回数えられるまで公開のまま残る
    (404 等のほかの確定違反と同じ)。かかる時間は確認の順番による: 1 回の run は `REVERIFY_BATCH_LIMIT` (25 件) ずつなので、
    外部の掲載が増えると 3 時間より長くなる。その間、SDK / MCP の買い手は `catalog_accept_mismatch` で支払わない。
  - **URL を替える PATCH は新規登録と同じ扱い (第 10 回レビュー B3-3・2026-11-12 user 裁定)**。替えた先の URL を、PATCH の
    probe (今までと同じ 1 回の GET) で確かめる:
    - OpenPay の 402 で、JPYC accept が登録と同じ照合 (保存した後の掲載の `payTo` が期待値) に合う → 公開のまま保存
      (確認のカウンタ `verification` は従来どおり URL の変更で外れる)。
    - OpenPay の 402 だが合わない → 422 `gate_accept_mismatch` (`mismatch` に項目名) で保存しない (warn
      `x402.facilitator.gate_accept_mismatch`・新規登録と同じイベント名に `id` が付く)。URL と `payTo` を同時に替えると、
      替えた先のゲートがまだ古い `payTo` を返すあいだはこの 422 になる (URL だけ → `payTo` だけの 2 回に分ければ通る)。
    - 確かめられない (404・3xx・timeout・5xx 等) → 保存は受けるが、公開中の掲載は `hidden` + `pendingFirstVerification`
      (公開待ち) になる = 一覧から消え、毎時の再検証が照合の合う 402 を確かめた回に戻る (上の表の「公開待ち」の行と同じ扱い・
      ID の照会 `/api/discovery/{id}` は返るので出品者のゲートは動く・dual-rail の USDC の中継は hidden の間 404)。
      すでに hidden の掲載 (モデレーション・台帳の継承) には印を付けない (URL を替えるだけで復帰の条件が緩まない)。
      公開待ちにした PATCH は、同じ CAS の中で掲載を `x402:resources:index` から公開待ちの LIST (`x402:resources:pending`) の
      先頭へ移す (上の「公開待ちの LIST」)。公開待ちの LIST は位置によらず巡回が届くので、index のどこにいた掲載でも次の
      巡回で確かめる。戻った後は一度公開された掲載なので index の末尾に入る。
    - 他 facilitator の 402 → 従来どおり 422 `gate_not_openpay`。
    これで、閾値の前に別の URL へ PATCH し続けて確認をやり直させ、照合を通っていない URL を公開のまま指し続ける経路は
    閉じる。URL を変えない PATCH (説明・価格・`payTo` だけ) は従来どおり照合しない: 出品者のゲートは掲載の `payTo` を読んで
    402 を作るので、`payTo` を替えた時点ではまだ古い `payTo` の 402 しか返せない (次の再検証が新しい `payTo` で照合する)。
  - 量: 合わない掲載 1 件につき最大 24 件/日 (毎時の再検証)。警報 (`ALERT_WEBHOOK_URL`) は Vercel の env に設定したときだけ
    `violations > 0` で鳴る (任意・文面に不一致の内訳は無い)。設定の有無に関わらず、不一致はこの warn で、hidden になった・
    戻ったは `x402.reverify.visibility_changed` で見る。止める flag は無い (やめるなら revert = #958 の観測に戻る)。
  - #958 の観測の結果 (強制に進んだ根拠): deploy (2026-10-30 09:06 UTC) から 7 日 (2026-11-06 09:06 UTC) まで、本番の
    Vercel ログで `gate_mismatch` を含むもの (`x402.reverify.observe_gate_mismatch` を含む) は 0 件・`reverify` を含む
    warn / error も 0 件 (同じ期間に、ほかの経路の warn 47 件・error 12 件は読めている = ログ自体は残っている)。毎時の
    再検証は動いていた: 期間中の post-deploy verify 76 回 (push 69・schedule 7) がすべて成功 (`/api/cron/reverify-status` の
    `lastOkAt` が 3 時間以内でなければ失敗する検査を含む)・2026-11-06 09:41 UTC 時点で公開の 11 件 (うち外部 4 件) の
    `verifiedAt` が直近の毎時の run (09:00 UTC)。Sentry は API の権限が無く読めていない (Vercel のログで代えた)。
    観測の集計 (`observeChecked` / `observeMismatch`) は cron の応答と info から外した。

### §14.6 既知の前提 / 制約 (accepted)
- 掲載の再検証: Vercel Cron (`vercel.json`) が毎時 0 分に `/api/cron/reverify` を呼ぶ (既存 `CRON_SECRET`)。2026-10-30 に日次から毎時へ
  (GitHub の schedule は毎時の指定でも実測 0.4〜7.4 時間おき・平均 4.4 時間で、死んだ掲載を隠すのが半日近く遅れえた)。
  `.github/workflows/reverify-cron.yml` (毎時 5 分の指定) は予備として残す。route は runId (UTC 時) + KV lock + 対象ごとの
  `lastRunId` で、同じ UTC 時の 2 回目は probe せず重複として飛ばす。Vercel Cron が止まっても予備で再検証は途切れないが、
  毎時は保てない (実測 2〜7 時間おきで追いつく)。鮮度は post-deploy verify が
  `/api/cron/reverify-status` (CRON_SECRET・cursor の `lastOkAt` = storage エラーの無かった最後の batch の開始時刻を GET 1 回で
  読むだけ) を 3 時間で、予備の run 履歴を 48 時間で見る (GitHub の schedule は 2026-11-25〜12-02 に最大 21.3 時間おき)。deploy 直後で `lastOkAt` がまだ無い間は warn (次の毎時 0 分の run で入る)。
  確認口が 404 (新しい版の配信待ち) なら最大 2 分読み直し、それでも 404 なら error。
- JPYC Activity: Vercel Cron (`vercel.json`) が毎時 20 分に `/api/cron/jpyc-activity` を呼ぶ (既存 `CRON_SECRET`)。
  2026-10-05 に GitHub Actions の schedule から移した (GitHub は実測で平均 5.4 時間おきにしか動かず、有料の窓が期間の 4 割前後 503 だった)。
  `.github/workflows/jpyc-activity-cron.yml` は手動復旧用 (`workflow_dispatch` のみ)。
- bootstrap は T−24h に届くまで (1.5s/block なら約 33 バケット)・1 run 12 件で 3〜4 run。欠けが残る間は有料 503 (settle なし)。
- cron 停止時は最新バケットの `toTimestamp` から 4h を超えると 503 `data_stale` (settle なし)。
- cron の結果 / `jpyc.activity.run_incomplete` の warn に `overflowBuckets` が出たら、1 バケット (1,800 block) の有効 Transfer が
  5,000 件を超えた (件数だけ保存)。そのバケットが 24h の窓から外れるまで pointer は進まず、有料は 4h 後から 503 `data_stale`
  (settle なし・不完全な集計は売らない)。繰り返すならバケットの分割走査を検討する (第 7 回レビュー E18)。
- 復旧は `workflow_dispatch` を繰り返す (lock 中は 55 秒待つ)。`missing:[]` と preview の `available:true` を確認。
- 定期実行の緑だけで判断せず、preview (`/api/jpyc/activity/preview`) の `observedAt` / `expiresAt` も監視する。
- **resource server は加盟店が自前で 402 ゲートする前提**。facilitator はリソースを proxy / ゲートしない
  (verify / settle / discovery のみ)。登録時に正当性表明 (権利 + ゲート実装) を必須化し、無料公開 URL を
  probe で弾く (moderation・SSRF 多層防御済) が、ゲート実装の最終責任は登録者。
- **手数料は買い手上乗せ**ゆえ seller は表示額を満額受領。料率 (bps/floor) の変更は開示済数値の変更 →
  legal フェンス (`DISCLOSED_X402_FEE`) 確認 + 本文改定が必須。
- discovery は edge キャッシュで最大 ~10 秒の鮮度ラグ (新規登録 / 無効化の反映遅延)。soft-delete 済 resource が
  最大 TTL 間カタログに残りうるが、settle は `resource.active` に依存しない (支払い自体は有効) ため資金毀損なし。
- `listResourcesForMerchant` (owner 一覧) は有界並列 (同時 25) で取得。1 件でも KV 取得失敗なら null →
  GET 503 (outage 中に「登録ゼロ」と誤表示して重複登録させない)。
- 料金性質の登録不要は memory:project_fsa_clearance (金融庁回答)・税務は別 (税理士)。
- **KV 未設定 = vanilla USDC の二重解錠防御 (resource 束縛 claim) が OFF になる (fail-open・warn 1 回)**。
  未設定時は `x402.vanilla.claim_unconfigured` をプロセス 1 回だけ warn し、同一 authorization の
  別 resource 同時再利用 (同額の組) を弾けない。課金は settle の原子性で 1 回のままだが、
  コンテンツは複数解錠されうる。`KV_REST_API_URL` / `KV_REST_API_TOKEN` を必ず設定する。

### §14.7 エージェント注文 (agent-order) の運用注記
- **範囲**: `@handle` 店舗のモバイルオーダーを openpay-x402-mcp から x402 で支払う。新レールは作らず、
  支払いは §14 の facilitator (forwarder-split・買い手上乗せ 1%) を使う (`/api/agent-order/{menu,pay}`)。
  settle 前に authorization と不変の注文 snapshot を 24 時間予約し、内部 finalizer が forwarder の
  `Settled` イベントの全フィールド一致を検証して注文と authorization ごとの完了記録を原子的に保存する。
  `/api/order/notify` を使う旧経路に入るのは、支払いの再送で予約が見つからない (`missing`) ときだけ
  (`app/api/agent-order/pay/route.ts` の `allowLegacy`・§13.7 の 2-4)。新しい支払いは settle の前に必ず予約するので例外の経路で、
  再配信の記録は 30 分の TTL (作った時と promotion の時に張り直す) なので、予約の導入 (#586・2026-09-24 の merge) より前の記録は
  もう残っていない。この経路で登録に失敗すると、応答は `200`・
  `orderRegistered:false` で、`paymentSettled` と `repair` は付かない (応答を作る `settledOrderResponse` は、予約があるか `allowLegacy` が
  false のときだけ付ける)。計画: `plans/a2b-agent-order-reservation.md`。
- **フラグ (server-only・AND ゲート)**: `ENABLE_AGENT_ORDER` (NEXT_PUBLIC を付けない) + `NEXT_PUBLIC_ENABLE_X402_FACILITATOR`
  + `NEXT_PUBLIC_ENABLE_ORDER_RELAY` の 3 つが全 ON でなければ全 route 404。**既定 OFF = 完全 inert がロールバック先**。
  点灯順序は先に facilitator (§14) + 受注リレー (§15.x) を go-live 済みにしてから最後に `ENABLE_AGENT_ORDER=1`。
- **権威**: 金額は **サーバーが menu から再計算** (顧客申告額は使わない)・受取先は `record.config.to` (@handle 権威)・
  対象 chain は storefront.chain の deployment (forwarder 未設定チェーンは 422 `unsupported_chain`)。options 付き商品は v1 非対応 (`item_has_options`)。
- **予約と再利用拒否**: 予約の storage 障害は `503 storage_unavailable` (settle なし)。自分の既存 agent 記録がない
  使用済み authorization・人間 recover の冪等 claim は `402 payment_invalid`。public notify は receipt 内の全
  `AuthorizationUsed` を確認し、予約があれば `409 reserved_order`、予約読み取り障害なら `503 storage_unavailable`。
  KV 未設定時の人間 notify は従来どおり (agent は予約不能なので settle しない)。
- **隔離と修復 (掟13)**: 新経路の受注登録失敗は決済成功を巻き込まない → `200` + `paymentSettled:true` +
  `orderRegistered:false` + `txHash` + `repair:{action:"do_not_pay_again",retryWithSameHeader,txHash}`。
  **`x402_pay` を再実行しない** (新しい署名で別の支払いになる)。`retryWithSameHeader:true` の場合だけ、保存した
  同じ署名ヘッダの再送で登録を修復できる。`false` は同じヘッダでは解消できない競合等なので txHash で調査する。
  予約が見つからない再配信で promotion が競合したときは、旧 notify を呼ばず、決済済みとしてこの修復案内を返す
  (`retryWithSameHeader:false`・`route.ts` の `allowLegacy && promotion.kind !== 'conflict'`)。
- **回復の限界**: 回復は同じ支払いの再送で動作し、バックグラウンド worker はない。snapshot の 24 時間保持は
  hash 不明時の status 探索範囲 (直近 10,000 block) を延ばさない。確実に未使用かつ署名期限切れなら、保存済み
  requirements の `402 expired` を返して再署名を促す。不明な決済状態は `202 pending` のまま維持する。
- **go-live 前 E2E**: 自店舗 (@handle・storefront 設定済み) に対し testnet で `order_menu` → `order_quote` → `x402_pay` を実行し、
  店主の受注画面に注文が届くことを確認する。MCP の `MAX_PER_CALL_JPYC` は既定 10 JPYC で注文合計を超えやすいので引き上げる。

### §14.9 x402 購入ファネル (vanilla USDC・Base / Arc) の日次カウンタ

外部レビュー裁定 (2026-09-17) P1。「Arc を増やすべきか・商品が悪いのか・支払いのどの段階で落ちるのか」を判断する最小計測。
- 実装 = `lib/x402/funnel.ts`。`vanillaGate` の各出口で **応答返却後・no-throw** に `x402:funnel:<UTC 日>` (ハッシュ・TTL 180 日) の
  `<stage>|<rail>|<pathname>` を +1。stage = challenge / invalid_payload / verify_failed / conflict / content_error /
  settle_failed / facilitator_unavailable / settled。rail = none (支払い前) / base / arc-gateway。判定・順序・応答には関与しない。
  settle の結果が分からないときは facilitator_unavailable に入る (settle_failed は、settle を断られたものと、
  同じ署名の再送を content の前に断ったもの)。
- リクエストごとの行は残さない (402 は巡回で大量に出る)。誰が・いくらで買ったかは settle 台帳 (`x402:settle:ledger:<月>`)。
- 読み出し = `node scripts/x402-funnel-report.mjs [日数]` (本番 KV の URL/TOKEN を export・読み取りのみ)。
  ⚠️ challenge は検索クローラを含む = 買い手の数ではない。成立率は「支払いを試みた件数」を分母にする。
  2026-09-26 から challenge は抽出して記録 (Upstash の KV 予算。期待値は同じ): 9/26〜 **10 件に 1 件で 10 を足す**・2026-09-29 の変更の反映後は 50 件に 1 件で 50 を足す・2026-11-16 の変更の反映後は **200 件に 1 件で 200 を足す** (表示は 200 単位の概数・変更をまたぐ日は 50 と 200 が混ざる)。
  支払いを試みた後の段階 (invalid_payload 以降) は全件記録のまま。
- 対象外 (今回): JPYC の first-party 経路・Store の閲覧〜購入。必要になったら同じ形で足す。

### §14.9d 自社の USDC 有料 API で、決済の結果が分からないとき (`x402.vanilla.settle_unavailable`)

Sentry に 1 件目で通知が来る。facilitator が時間内に答えない・5xx・判定の形でない応答・`settlement_pending` のどれか。
**払われたかもしれない**。買い手には 503 と `settlement` (支払い者・nonce・宛先・額・期限・分かれば取引) を返し、中身は渡していない。
Base の CDP が「送ったが未確定」(HTTP 500 の `settlement_pending` + 取引) と答えたときだけ、同じ要求を 1 回だけ再送する。成功すれば
中身を渡し、このログは出ない (再送した回数は、通知の対象でない `x402.vanilla.settle_resent` で数えられる)。

- **ログにあるもの**: `error` (理由)・`resource`・`rail`・`transaction` (分かるときだけ)。支払い者は記録していない。
- **確かめ方**: Base は `transaction` か、買い手が知らせた payer と nonce で USDC の `authorizationState`。Arc は
  `GET https://gateway-api.circle.com/v1/x402/transfers?from=<payer>&nonce=<nonce>` (認証なし)。
  `authorizationState` の `true` は「使われた」か「取り消された」なので、払われたとは限らない。
- **買い手から連絡が来たら** (info@cipher-web.com・応答の文に書いてある): 返金するか中身を渡す前に、次の 2 つを確かめる。
  1. 支払いが確定している。Base は確定した (finalized) 取引に、その payer と nonce の `AuthorizationUsed` と、payer から自社の
     受取先への USDC の `Transfer` があり、額が合う。Arc は Circle の応答の支払い者・宛先・額が合い、`status` が `completed`。
  2. 中身も返金もまだ渡していない。settle 台帳 (`x402:settle:ledger:<月>`) に同じ取引の行があれば、中身は渡している (買い手が
     同じ署名をもう一度送り、そちらが成功したとき)。台帳は記録の失敗や件数の上限で欠けることがあるので、行が無いだけでは
     決めず、過去の返金の記録も見る。
  どちらかを確かめられないうちは、返金も受け渡しもしない。
- 同じ署名のヘッダを再送されても 2 回は課金されない (nonce は 1 回しか使えない)。ただし応答は 402 になることがある (1 回目が失敗した意味ではない)。

**第三者の出品の中継 (`/api/x402/relay/settle`) の場合は `x402.dualrail.settle_unavailable`**。これも 1 件目で通知が来る。

- 代金は買い手から出品者へ直接動くので、OpenPay からの返金はない。中身を渡すかどうかは出品者が決める。
- ログにあるもの: `error`・`resourceId` (どの出品か)・Arc なら `rail`・未確定で取引 (`0x` + 64 桁) が分かるときは `transaction`。送る前の失敗
  (鍵の設定など) もここに入る。
- やること: CDP / Circle の障害か鍵の問題 (`HTTP 401`) かを見分ける。出品者か買い手から連絡が来たら、上の「確かめ方」で支払いを確かめて
  伝える (宛先は、その出品の USDC の受取先)。
- Base で CDP が要求そのものを断った 4xx は `x402.dualrail.facilitator_rejected` で、通知しない (形の合わない要求でも出るため)。
- verify の失敗 (お金は動かない) は `x402.dualrail.facilitator_unavailable` のままで、1 時間に 2 件を超えたら通知する。

### §14.9c Upstash の月間コマンド予算 (無料枠 50 万/月)

2026-09-26 に 90% 通知。開発用 DB での実測で、**Lua スクリプトは「EVAL 自体 1 + 中の redis.call の数」で数えられる**
(GET 5 回を含む EVAL 10 回 = 60)。パイプラインも 1 件ずつ数える。Lua を多用する処理は見た目の何倍も消費する。
- **使用量の監視 (2026-09-29)**: `.github/workflows/upstash-usage-watch.yml` が毎日 JST 9:30 に Upstash Developer API の stats だけを読み、今月の見込み (今月の実績 + 直近 7 日の平均 × 残り日数) が `UPSTASH_CAP_COMMANDS` (GitHub の変数・既定 25 万 = 月 $0.5) を超えそうなら失敗 (GitHub Actions の失敗通知・通知設定に依存)、80% 以上で警告・`total_monthly_billing` が上限の金額を超えたら警告 (単位が未確認のため失敗にしない)。日ごとの系列が無く、月初でデータが 1 日未満なら見込まない。Secrets = `UPSTASH_MGMT_EMAIL` / `UPSTASH_MGMT_API_KEY` (Read Only) / `UPSTASH_DB_ID`。**未確認 (初回の実行で確かめる)**: `total_monthly_requests` が請求の単位 (コマンド数) と一致するか・`dailyrequests` の形・月の区切り (UTC か)・`total_monthly_billing` の単位・stats の呼び出しがコマンドに数えられるか (`probe` = 対照区間と比べて実測・判定できなければ inconclusive・stats の反映の遅れが 4 分以内という前提も未確認)。
- **実測 (stats の日ごとの値・UTC 日)**: 9/25 38,659 → 9/26 22,798 (#664/#665) → **9/27 9,019・9/28 10,404** → 9/29 #685。月 $0.5 = 1 日 約 8,065 が上限なので、402 の計測を 50 件に 1 件へ (見込み 約 1,250 減/日・推定)。
- 主な消費と対策 (2026-09-26 → 09-29): license-mint の cron を 5 分 → 15 分、index 修復 (Lua 3 本で 1 回約 27) は各 UTC 時の最初の run (0〜14 分) だけ (修復は 50 件ずつ巡るので毎時より減らさない)。KV バックアップを 1 日 2 回 → 1 回
  (`lib/license/minter.ts`・通常の購入/登録は due へ直接入るので発行は遅れない)。`/api/discovery` の CDN キャッシュを 10 秒 → 60 秒。
  402 challenge の計測を 1/10 抽出。reverify は UA 交代 (1 時間単位) と連動するため毎時のまま (2026-10-30 から主は Vercel Cron の毎時)。
- 1 回あたりの目安: レート制限の判定 3〜4 (多くの API は分・日の 2 窓で 6〜8)・funnel 3〜4・`/api/discovery` の miss は
  index 1 + 掲載数ぶんの GET + 2・license-mint (修復なし) 約 4・同 (修復あり) 約 28・reverify は 1 run 約 7 + 4×対象数
  (対象 11 で約 51・同じ UTC 時の 2 回目は約 7 + 対象数) に、公開待ちの LIST を回す EVAL 1 + LLEN 1 + 回した件数 (最大 5) が
  足される (2026-12 の監査 R2-H-01 の b・前の公開待ちの LRANGE 1 の代わり = 前より 0 件で +1・5 件以上で +6)。公開待ちが
  5 件以上滞っても 1 run は約 95 を超えない (公開中 14 件・claim の確認も LIST の移動も無い回の設計の見込み。公開待ちの ok が
  ほかの掲載の claim で保留になる回などは、その分増える)。対象の総数は 25 のままで、hidden の掲載は
  公開中の枠を使わなくなる (公開待ちの 5 件の枠で回る)。LIST を動かす命令は状態が変わった回だけ (ふだんの回は 0)。
  index に hidden が入らないので、`/api/discovery` の miss の GET は hidden の掲載の数だけ減る。
  2026-12-05 の開発用 Upstash の実測 (REST の往復・中の命令は数えない): 公開中 14 + 公式 2 の run が 38・公開待ち 5 件を
  足して 48 (1 件 = GET 1 + EVAL 1)。2026-10-12 から license-mint は
  押さえの掃除と滞留の監視 (`lib/license/holdSweep.ts`) に 1 run 3 (押さえ・決済待ちが空のとき・EVAL 1 + ZCARD 2) を足す
  (96 run/日で約 290/日)。押さえが 1 件でもある run は ZRANGEBYSCORE と ZCOUNT の 2 (照合の窓を過ぎた古い押さえが
  あれば見本の 1) と、範囲に入った押さえ (最大 20) の GET が増える。期限切れの押さえを照合した run だけ、照合
  (license の CAS) と数え直しの分がさらに増える。
- **公開の読み取り 2 本は KV の IP 制限を数えない**: `GET /api/discovery/{id}` (関数まで届くのは edge の MISS だけ) と
  `GET /api/x402/relay/requirements` は、1 回 = 1 コマンド (掲載の GET・requirements は掲載と Bazaar のメタの MGET)。IP の
  制限の判定は INCR + EXPIRE NX の 2 コマンドで、制限に当たった後の request でも 2 コマンドを使う = 判定 2 コマンドが、守って
  いる読み取り 1 コマンドより高いので、この 2 本には
  `checkIpRateLimit` を置いていない (`tests/app/api/x402-public-reads-kv.test.ts`)。2 本は自分では 429 を返さない。
  - 回数の制限は、open-pay.jp の入口の Cloudflare の rule だけ。**今の値 (2026-11-29 に変えた後・運営者が dashboard で
    保存)**: rule 名 `api-per-ip`・式 `(starts_with(http.request.uri.path, "/api/")) or (starts_with(http.request.uri.path, "/og/"))`・
    同じ特性 = IP・10 秒に 50 を超えたら block・block の期間 10 秒・順序 first・アクティブ (§11.6 の注記の「/api 50 req/10s」は
    この rule)。これは確認した日の値で、恒久の保証ではない。**この rule を外す・緩める・式を変えるときは、この 2 本と `/og/` に
    回数の制限が無くなることを先に見て、ここも書き直す**。復旧で作り直すときも `/og/` を落とさない。
    - 履歴: 2026-11-16 の確認時の式は `(starts_with(http.request.uri.path, "/api/"))` だけ。2026-11-29 に外部の監査 M-04 で
      `/og/` を足した (OG 画像の公開 URL `/og/*` は middleware が `/api/og/*` へ書き換えるので、Cloudflare から見た path は
      `/og/` のままで `/api/` の式に当たらなかった)。`GET /api/shop/live` は前から `/api/` の式の内。`PATCH /api/shop/live`
      は app の中にも IP ごとに 30 回 / 60 秒の制限がある (`app/api/shop/live/route.ts`)。Free は rate limiting の rule が
      1 個なので、`/og/` も同じ枠 (IP ごとに 10 秒 50 回)。確認 = `/og/tip?locale=ja` に 8 秒で 80 回 → 56 回目あたりから
      Cloudflare の 429 (`retry-after`)。効くのは Cloudflare を通る open-pay.jp だけ (下の「Cloudflare を通らない経路」は
      対象外。open-pay.jp への直接の接続は §1 の origin 保護が断る)。
  - Vercel の Firewall の **回数制限 (Rate Limit) は、この構成では Cloudflare 越しの接続元ごとには効かなかった** (2026-11-29
    実測: IP ごとに 60 秒 60 回・後続の動作を 429 にして、1 つの接続元から 40 秒に 141 回送ると、Cloudflare 経由は全部 200・
    Vercel へ直接は 61 回目から 429)。Cloudflare の edge の IP ごとに数えていると見られるが、Vercel の中の数え方 (key・
    region ごとのカウンタ) までは確かめていない。Traffic の表示と IP の条件 (IP Address) は本当の接続元の IP を出す。
    **接続元ごとの回数制限は Cloudflare の rule で置く。** app の中では、信頼できる接続元 (Cloudflare の公開レンジ) の
    ときだけ `cf-connecting-ip` を採って数えている (`lib/net/ipHash.ts` の `clientIp`)。
    この 2 本で app の中の制限をやめた理由は、上の「判定 2 コマンドが、守っている読み取り 1 コマンドより高い」。
  - Cloudflare を通らない経路 (`*.vercel.app` など・`vercel.json` の deny は host が open-pay.jp のときだけ) では、この 2 本に
    回数の制限が無い。そこでも KV は 1 回 1 コマンド (制限があったときは、通った request で 3・制限に当たった request で 2)
    で、失敗の警告 (`x402.discovery.read_failed`・`GET /api/discovery/{id}` から呼ばれた
    `x402.discovery.requirements_failed`・requirements から呼ばれた `x402.dualrail.accepts_failed`) は instance ごとに
    60 秒に 1 回まで (`lib/warnThrottle.ts`・最初の 1 回は必ず出る)。カタログ (`GET /api/discovery`) の
    `x402.discovery.requirements_failed` は抑えない。
  - relay の verify / settle は `x402-dual-rail` の枠 (IP ごとに 60 回 / 60 秒) のままで、requirements を呼ばれても
    この枠は減らない。verify / settle から呼ばれた `x402.dualrail.accepts_failed` は抑えない (失敗のたびに出る)。
  - 別のゾーンの Cloudflare Worker から来た verify / settle (2026-12-18〜) は、IP でなく `CF-Worker` のゾーンごとに
    `x402-dual-rail-zone` の枠 (ゾーンごとに 60 回 / 60 秒) で数える。そうした要求は `CF-Connecting-IP` が全部
    `2a06:98c0:3600::103` になり、IP で数えると全部の Worker が 1 つの枠を分け合うため。`CF-Worker` は Cloudflare が付け、
    Worker が書いた値は置き換える (12/18 に本番で確認)。`lib/net/workerZone.ts`。呼び出しは本番のログ
    `net.cross_zone_worker` (logger.record) で、どのゾーンかが見える。
  - Cloudflare (open-pay.jp・Free プラン) のレート制限ルールは `api-per-ip` の 1 つだけ (`/api/`・`/og/`・IP ごと・
    10 秒に 50 回・ブロック 10 秒・データセンターごとに数える)。別のゾーンの Worker は全部同じ IP なので、この枠も分け合う。
    出品者の Worker だけを外すため、カスタムルール `skip-ratelimit-seller-workers` (2026-12-18 作成・順序 1・Skip →
    すべてのレート制限ルール・一致をログに記録) を置いてある:
    `(cf.worker.upstream_zone in {"getbits.net" "appfav.net"} and starts_with(http.request.uri.path, "/api/x402/relay/"))`
    (`appfav.net` は 2026-12-22 に、本番ログの `cfWorker` で名前を確かめてから足した)。
    WAF のルールでは `CF-Worker` ヘッダは使えない (ルールの後に付く) ので `cf.worker.upstream_zone` で見る。
    作成直後に getbits の本番の requirements 2 件が Skip で記録されたことを確かめた (セキュリティ → Analytics → イベント)。
    - 外した後も、verify / settle にはアプリのゾーンごとの枠 (上の `x402-dual-rail-zone`) が残る。requirements には
      アプリの制限が無いので、そのゾーンの Worker が止まらずに呼び続けると KV の読み取りが増える (Upstash の日次の数で気づく)。
    - ゾーンを足すときは、先に本番ログ `net.cross_zone_worker` で、その出品者の `cfWorker` の本当の値を確かめてから
      `{...}` に空白区切りで足す。運営者のサービス以外のゾーンは足さない。
    - 外すときはルールを削除するか無効にする (アプリの変更は要らない)。
- **チップのリンクの `handle=` (2026-12-01)**: `/tip/<address>?…&handle=<handle>` は、その @handle の記録から小さい写し
  (受取先・アバター・名前) を作って Vercel Data Cache (`unstable_cache`・タグ `tip-handle-card:<handle>`) に 1 時間ためる
  (`lib/tipHandleCard.ts`)。KV は **1 つの handle につき 1 時間に 1 回ほど** (表示の数に比例しない・目安の下限で、Data Cache
  の追い出しや保存の直後の同時の表示で増えることはある)。`handle=` の無いリンクは 0。プロフが無い handle もためる。
  持ち主の保存 (`POST /api/handle` の created・updated) と解放 (`DELETE` の released) でその handle の写しを捨てる
  (`revalidateTag`)。`/tip` は `/api/` でないので Cloudflare の `api-per-ip` は効かない (`/@handle` のページと同じ立場・
  形式の違う handle は KV を読まない)。
  - 作る画面の確かめ `GET /api/handle/{handle}/tip-card?to=` も同じ写しを通る (同じ handle は KV 0)。KV の IP 制限は置かない
    (判定 2 コマンドが守る読み 0〜1 コマンドより高い)。回数の制限は Cloudflare の `api-per-ip` (`/api/` は対象)。
  - 1 時間を過ぎた写しは、次の表示で**一度そのまま返して**裏で読み直す (`unstable_cache` の動き)。その読み直しで KV が
    失敗すると、Next が `revalidating cache with key` の error を表示のたびに出す (`warnThrottled` を通らない・表示は前の写し
    のままで落ちない)。Sentry でこれが続いたら KV の障害を疑う。
  - **merge の後に本番で確かめること (2026-12-01 の PR)**: (1) アバターのあるプロフの handle で `…&handle=<handle>` → 丸に
    アバター・受取先の違う address → 頭文字 (2) プロフのアバターを替えて保存 → 開き直すと替わる (`revalidateTag` が Vercel で
    効くか) (3) 2 回目以降の表示で Upstash のコマンドが増えない (4) `handle=` の無い既存のリンクが今と同じ (5) Vercel の
    Usage の Data Cache (ISR の Reads / Writes) を一度見る (月 $15 で本番が止まる設定のため)。期限切れの後に前の写しを
    1 回返すかは、急がないときに確かめる。
  - **急に増えたとき**: (1) Upstash の stats で増えた日を見る → (2) Cloudflare で `/tip` のうち query に `handle=` を含むものを
    IP ごとに制限する rule を入れる (運営者が dashboard で) か、`lib/tipHandleCard.ts` の `tipHandleAvatarFor` を止めて再デプロイ
    (丸は頭文字に戻るだけで、チップは送れる)。`NEXT_PUBLIC_ENABLE_HANDLES` を消すのは @handle 全体が止まるので最後の手段。
- 総数は `INFO stats` の `total_commands_processed` で見られるが、複数ノードで値が分かれる (書き込みは主ノード側の値)。

### §14.9b OpenPay Agent の North Star (月間の外部 JPYC Agent 購入者数)

外部提案の裁定 (2026-09-26)。技術 KPI (MCP 導入数など) ではなく、実際に JPYC を動かした外部 Agent の数を追う。
- 読み出し = `node scripts/agent-north-star-report.mjs [YYYY-MM ...] [--json]` (本番 KV の URL/TOKEN を export・読み取りのみ)。
  settle 台帳 (`x402:settle:ledger:<月>`) の JPYC facilitator 行だけを使い、本番コードには何も足していない。
- 数え方: Agent 購入 = resource が `/api/paid/hosted/` 以外 (hosted は Store で人が買う商品なので「参考」に分ける)。
  外部 = 自社ウォレットの公開一覧 (`lib/firstPartyWallets.json`) にも**非公開一覧**にも無い payer。
  初回 = 台帳開始 (2026-09) 以降の最初の Agent 購入。再購入 = 初回から 7 日以内の 2 回目 (7 日未満は「判定中」)。
- **非公開一覧** = `plans/first-party-private-wallets.json` (gitignore 済み・`FIRST_PARTY_PRIVATE_WALLETS_FILE` で差し替え可)。
  運営者個人のウォレット (ローカル Agent keystore・Steward・HashPort・Kova / MetaMask のテスト用) を公開リポジトリに
  載せないための分離。新しいテスト用ウォレットを作ったらここに足す。無い環境では警告を出し、運営者が外部として数えられうる。
- 2026-09-26 時点の基準値: Polygon の x402 forwarder への JPYC 支払い元はすべて自社・運営者のウォレットで、外部の JPYC 購入は 0 件
  (Etherscan V2 で全件確認)。次のマイルストーンは「初の外部 JPYC 購入 (1 JPYC でも可)」。
- まだ測れない段階: MCP 接続・Discovery 検索・JPYC の 402 (見積もり)。必要になったら §14.9 と同じ形 (応答返却後・no-throw) で足す。

### §14.8 Arc x402 rail (Circle Gateway facilitator) — 設計・go-live・運用

**裁定 (2026-09-17 user)**: Base = 実績ある x402 rail (CDP・Bazaar/agentic.market 掲載)、Arc = Circle 直系の
次世代 USDC/x402 rail の 2 本立て。Arc は **Circle Gateway の x402 facilitator** を使う (CDP / payai / x402.org は
Arc 非対応・自前の汎用 EIP-3009 facilitator は作らない)。設計 = `plans/arc-x402-gateway.md`。

**仕組み (第 1 段 = first-party の vanilla USDC 有料エンドポイントのみ)**
- `ENABLE_X402_ARC_GATEWAY=1` で 402 の **v2 面 (PAYMENT-REQUIRED) だけ** accepts が `[Base, Arc]` になる。
  v1 JSON body は Base 1 件のまま (Gateway は x402 v2 のみ)。Base 経路 (CDP wire・順序・応答) は不変。
- Arc accept: `network=eip155:5042`・`asset=0x3600…0000` (USDC 6 桁)・`extra={name:'GatewayWalletBatched',
  version:'1', verifyingContract:<Gateway Wallet>}`・`maxTimeoutSeconds=604900` (Gateway は 3 日未満を拒否)。
  署名 domain は **USDC ではなく Gateway Wallet** (mainnet `0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE` /
  testnet `0x0077777d7EBA4688BDeF3E311b846F25870A19B9`)。
- verify/settle: `https://gateway-api.circle.com/v1/x402/{verify,settle}` (testnet は `gateway-api-testnet`)・
  認証なし・v2 wire・Bazaar 拡張なし。順序は従来どおり verify → content → settle。
- 買い手 = Gateway Wallet に deposit 済み USDC から払う (ガス不要・EOA 署名のみ)。売り手 = **Gateway 残高**
  (`X402_PAY_TO_ADDRESS`) に credit・on-chain はバッチ決済。`PAYMENT-RESPONSE.transaction` は Gateway の
  **transaction UUID** (tx hash ではない)。settle 台帳 (`usdc-vanilla`) は `network=eip155:5042` で Base と区別。
- kill switch: flag を外して redeploy。first-party と第三者の出品 (relay・§14.8b) の両方で Arc が止まる。relay は進行中の
  settle も止まるので、先に §14.8b の 6 を読む。Base は変わらない。

**go-live (点灯は user)**
1. testnet E2E (§4 of plan): smoke wallet で Arc testnet USDC を Gateway Wallet に deposit →
   ローカル `next start` (`X402_NETWORK=base-sepolia`・`ENABLE_X402_ARC_GATEWAY=1`) の `/api/paid/hello` を
   Arc accept で購入 → 200 + PAYMENT-RESPONSE success → 売り手の Gateway 残高 (domain 26) 増加を確認。
2. Vercel Production に `ENABLE_X402_ARC_GATEWAY=1` → 開示 3 点セット同期 PR (掟 14・LP FAQ / Terms / llms.txt /
   README / お知らせ・**`/openapi.json` (`lib/openapi/payment.ts` の `network`/`x-payment-chains`)**) を同一リリースで
   merge → deploy。
3. 本番 smoke: `node scripts/arc-gateway-buyer-smoke.mjs` → `http://localhost:4599` をウォレットのあるブラウザで開き、
   接続 → (初回のみ) USDC を Gateway Wallet に deposit → `/api/paid/hello` を購入 (秘密鍵を扱わない・署名はウォレット内・
   サーバ側で network/asset/verifyingContract/金額上限 $0.05 を検査)。買い手は `X402_PAY_TO_ADDRESS` と別のウォレット
   (`self_transfer` 拒否)。testnet は `--testnet` (ローカル `next start -p 3141` 宛て・9/17 に注入ウォレットで完走)。
   mainnet で hello ($0.001) を 1 件実購入 → Circle Discovery API
   (`api.circle.com/v2/x402/discovery/resources?network=eip155:5042`) に載るかを観測 (掲載トリガー未確定)。
4. **既存掲載の回帰確認**: 402 の v2 accepts に `eip155:5042` が並ぶことで CDP Bazaar の validate API
   (severity=required) / x402scan / agentic.market の掲載が落ちていないかを点灯直後に確認する。落ちる場合は Arc accept を
   掲載していない resource (hello 等) に限定する逃げ道 (resource 単位の opt-in) を用意する。

**testnet E2E 記録 (2026-09-17・Arc testnet 5042002)**
- 買い手 = smoke wallet `0x3E32…AeEa`。deposit: approve `0xe0775f4c…` → `GatewayWallet.deposit(USDC, 2 USDC)` `0x888deb48…`
  (block 62493861)。Gateway 残高は **deposit 直後に 2.000000 (pendingBatch 0)** = Arc の ~1 ブロック finality。
- 売り手 = 使い捨て EOA `0x008081BE…fee5A` (`X402_PAY_TO_ADDRESS`)。ローカル `next start -p 3141`
  (`X402_NETWORK=base-sepolia`・`ENABLE_X402_ARC_GATEWAY=1`・`X402_PRICE='\$0.001'`)。
- `GET /api/paid/hello` → 402: v1 body = `base-sepolia` 1 件、v2 accepts = `[eip155:84532 USDC, eip155:5042002
  GatewayWalletBatched (timeout 604900)]`。Arc accept で署名 → **200 (1.3s)** + PAYMENT-RESPONSE
  `{success:true, transaction:'0feb78a9-9fdf-4e8b-901c-8ceba5d4614c', network:'eip155:5042002'}`。
  2 件目 `3b203fd0-fed2-…`。買い手残高 2.000 → 1.998・売り手 `pendingBatch 0.002000`。
- 同じ nonce で署名し直して再送 → **409 authorization_conflict** (resource 束縛 claim・Gateway 未到達)。
- **Gateway の replay 挙動 (使用済み authorization を直接再投入・transaction `9de37c58-…` の後)**: `/v1/x402/verify` は
  **`isValid:true` を返す** (verify は署名/期限/宛先/金額のみ・nonce と残高は settle でしか見ない = API ref どおり)、
  `/v1/x402/settle` は `success:false, errorReason:'nonce_already_used'`。同一ヘッダをゲートへ再送 → 402
  (content は settle 失敗時に返さない = 解錠されない)。このため **Arc の claim TTL は署名の有効期間 (604900s)** に
  合わせ、別 resource への再利用を verify 前に 409 で止める (30 分では verify 通過 → content 生成 → settle 失敗の無駄打ちが残る)。
  (9/17 時点の記録。claim を取るのは当時も今も Gateway の verify のあと・content の前。#929 からは 15 分で取り、settle の直前に
  604900 秒へ延ばす。同じ支払いの再送は content の前に 402。)
- バッチ決済: settle の数分後に売り手 `balance 0.002000 / pendingBatch 0` に遷移 (Arc testnet)。
- ⚠️ ローカル `.env.local` の `X402_PRICE=$0.001` は Next の env 展開で `$0` が消え `.001` になる (503
  `unsupported USD price format`)。ローカル検証では `\$0.001` とエスケープする (Vercel の UI 設定は展開されない)。

**点灯 (2026-09-17・user 裁定「点灯する」)**: 開示同期 = `public/llms.txt` (Arc 対応の 1 行)・README・お知らせ
(`x402-arc-gateway-2026-09-17`)・`/openapi.json` (flag 連動で `x-payment-chains: ['Base','Arc']` + 2 つ目の protocol)。
Terms/特商法は対象外 (first-party API に OpenPay 手数料は無く、Store の USDC 購入は Base のまま)。/discovery の
カード表記 (`Base · 標準 x402`) は据え置き (Base は引き続き真・client は server-only flag を読めない)。

**本番 smoke 記録 (2026-09-17・Arc mainnet 5042)**: `scripts/arc-gateway-buyer-smoke.mjs` で user のウォレット
`0x9a76…7fe0` (自社・外部購入の集計対象外) から `/api/paid/hello` を Arc accept で購入 → **200 (481ms)**・
PAYMENT-RESPONSE `{success:true, transaction:'904f72e8-f03d-4bd6-9df4-865e7b24d5ec', network:'eip155:5042'}`。
売り手 `0x52d4…cA81` の Gateway 残高に `pendingBatch 0.001000` を確認 (08:02 UTC)。Circle Discovery は settle 直後 0 件
(掲載トリガーは引き続き観測)。点灯直後の既存掲載: CDP Bazaar 10 resource・agentic.market `open-pay-jp` 10 endpoints とも健在。

**運用**
- 売上は Gateway 残高。確認 = `POST {gateway}/v1/balances {token:'USDC', sources:[{domain:26, depositor:<payTo>}]}`。
- **引き出し (withdraw)**: `node scripts/arc-gateway-buyer-smoke.mjs` の「4. 引き出し」を **売り手ウォレット (`X402_PAY_TO_ADDRESS`) で接続**して実行。
  BurnIntent (EIP-712・domain `GatewayWallet` v1・同一チェーン 26→26・受取人 = 署名者に固定・maxFee 0.02) に署名 → `POST {gateway}/v1/transfer`
  で attestation 取得 → Arc の GatewayMinter (mainnet `0x2222222d7164433c4C09B0b0D809a9b52C04C205` / testnet `0x0022222A…475B`) で
  `gatewayMint(bytes,bytes)`。**実測 (testnet 9/17・transferId `2be03aa5-…`・mint `0xf7e87469…`)**: 0.5 USDC の引き出しで Gateway 残高
  −0.5035 (burn 手数料 **0.0035 USDC**・同一チェーンは transfer fee なし)・ウォレット +0.4966 (mint のガス約 0.0034 USDC はウォレット払い)。
  → 残高が **引き出し額 + 0.02 (maxFee 上限)** 未満だとツールが拒否する。少額のうちは貯めてからまとめて引き出す。
- **本番 1 往復の完走 (2026-09-17・Arc mainnet)**: 402 → Arc accept → 実 USDC 署名 → 200 + 商品 → Gateway 残高 → バッチ決済 → Arc USDC として引き出し。
  購入 = 買い手 `0x9a76…7fe0` が hello (`904f72e8-…`・0.001) と `/api/paid/usdc/stores` (0.04) を購入 → 売り手 `0x52d4…cA81` の Gateway 残高 0.041。
  **バッチ決済は mainnet で数分〜1 時間弱** (stores 分は購入から約 10 分で `pendingBatch` → `balance`)。
  引き出し = transferId `fcdccbcd-1e15-4ac5-9f8f-43af1b9f2ef7`・fees 0.0035・mint tx `0x2f06fe34bad2b5f22f1b95c00b0846a02bc9275af756075743762644eb3c00e1`
  (block 21326525・GatewayMinter `0x2222…C205`・USDC Transfer `0x0 → 0x52d4…cA81` 0.02 をレシートで確認)。残高 0.041 → 0.0175。
- **ウォレットが別端末のとき**: この Mac で `HOST=0.0.0.0 node scripts/arc-gateway-buyer-smoke.mjs` → 別端末のブラウザで `http://<この Mac の IP>:4599`。
  http の LAN IP は secure context でなく `crypto.randomUUID` が無いためウォレットの署名要求が落ちる → ページ側で補完済み (9/17 実機で踏んだ)。
  引き出しは Gateway の withdraw (同一チェーン無料・クロスチェーン 0.005% + gas)。
- **残高の確認** (`lib/x402/arcFunds.ts`・#1374): Gateway の verify が通ったあと、content / 出品者の上流を動かす前に、支払い者の
  Gateway 残高 (`/v1/balances`) と処理中の金額を比べる。first-party と relay (§14.8b) で共通。ログに支払い者のアドレスは出ない。

  | ログ | 意味 |
  |---|---|
  | `x402.vanilla.arc_funds_refused` (first-party) / `x402.dualrail.arc_funds_refused` (relay) | 断った 1 件。`reason` = `insufficient` (残高不足)・`in_use` (同じ支払いが処理中)・`unavailable` (残高を読めず 503) |
  | `x402.dualrail.arc_settle_refused` | Gateway が settle を断った 1 件。`reason` は Gateway の理由 (一覧に無い理由は `other`) |
  | `x402.arc.balance_unavailable` | 残高 API を読めない。その間、**Arc の新しい支払いは first-party も relay も 503** (settle の前なので課金なし)。応答は Gateway の障害と同じなので、このログで見分ける。確認を終えた支払いの settle と Base は止まらない |
  | `x402.arc.funds_unavailable` | 処理中の金額を KV に書けない (`op: reserve`)・消せない (`op: release`)。残高の確認は続け、これだけでは支払いを止めない |

  - `x402.arc.*` の 2 つは warn で、instance ごと・ログ名ごとに 60 秒に 1 回まで (`op` は最初の 1 回のもの)。
  - relay で、確認のあとに出品者の上流が失敗して settle が来ないと、処理中の金額は確認の時点から 330 秒 (`ARC_FUNDS_TTL_SEC`) 残る。
    その間、残高がぎりぎりの買い手が署名し直すと `insufficient_balance` になる (同じ署名は、処理中の印が切れるまで
    `authorization_in_use`)。first-party は content が失敗したときに消す。
  - この確認だけを切る flag は無い。Arc を止めるときは `ENABLE_X402_DUAL_RAIL_ARC` (relay だけ) か `ENABLE_X402_ARC_GATEWAY`
    (first-party と relay の両方) を外して再デプロイする。残高 API の短い障害なら外さない (外すと進行中の settle も落ちる・§14.8b の 6)。
- 決済の真実 = Gateway の settle 応答 (`success:true` + transaction UUID) + Gateway 残高。on-chain の
  Transfer では突合できない (バッチ・ネット決済)。
- Gateway 障害: 5xx・判定 body を持たない 4xx・JSON 不正・timeout はすべて 503。**verify の 503 は課金なし。settle の 503 は
  決済されたかもしれない**ので、買い直しを案内する前に、受取先の Gateway 残高 (`pendingBatch` を含む) が 1 件分増えたかを確かめる。4xx を判定として
  通すのは **否定判定 (`isValid:false` / `success:false`) だけ** (4xx の `{success:true}` は信じない)。Base 経路は独立に生きる。
- KV 未設定/障害時の claim は fail-open (§14.6 と同じ)。Arc は Base と違い **on-chain nonce のバックストップが無い**
  (verify が使用済み nonce を通す) が、settle 失敗時は content を返さないため解錠はされない (無駄な content 生成のみ)。

### §14.8a USDC 併売の中継 (Base・`/api/x402/relay/*`) — 止める・鍵を替える

出品者は、USDC (Base) の支払いを OpenPay の中継で CDP に送っている (`usdc` 面のある掲載)。中継を止める、または
CDP の鍵や facilitator を替える前に、**先に出品者に知らせて、402 から USDC を外してもらう**。運営者が別に営むサービスの
掲載も、中継で精算する点は同じなので対象に含める。

**対象の操作** (どれも env を変えて再デプロイしたときに効く):

| 操作 | 中継の応答 |
|---|---|
| `ENABLE_X402_DUAL_RAIL` を外す | 全部 404 `not_found` |
| `NEXT_PUBLIC_ENABLE_X402_FACILITATOR` を外す | 全部 404 (JPYC の facilitator も止まる・§14.3) |
| `X402_VANILLA_FACILITATOR` を外す | 503 `relay_unconfigured` (自社の USDC 有料 API の facilitator も `X402_FACILITATOR_URL` に戻る) |
| `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` を替える | 古い鍵が先に無効になると 503 `facilitator_unavailable` (CDP の 401) |
| `X402_NETWORK` を変える | 出品者が持つ支払い条件と合わず 409 `requirements_mismatch` |

- `X402_VANILLA_FACILITATOR=cdp` のまま鍵の env を消さない。起動時に throw し、x402 の設定を読む route が全部動かなくなる
  (`lib/x402/config.ts` の `parseVanillaFacilitator`)。CDP をやめるときは、先に `X402_VANILLA_FACILITATOR` を外す。

**先に止めてもらう理由**: 買い手の署名 (EIP-3009) は有効期限 (validBefore・`maxTimeoutSeconds` 300 秒) まで使える。
止めた後の settle は 404・503 `relay_unconfigured` (CDP に送っていない) か、503 `facilitator_unavailable` (送ったかもしれない)
になる。出品者はオンチェーン (USDC の `authorizationState`) で確かめるまで、その支払いを払われたとも払われていないとも言えない
(保留になる)。

**手順 (急がないとき)**:

1. USDC 面のある出品者を一覧にする: 公開の一覧 `/api/discovery` で `usdc` を持つ項目 (運営者の別のサービスの掲載を含む)。
   OpenPay 本体が自分の route で売る USDC 有料 API は中継を通らないので対象外。公開の一覧に出ていない掲載 (停止中・hidden)
   にも、中継は 404 を返すので対象外。
2. 止める日時と理由を、出品者に先に知らせる。出品者の名前と連絡先はこのリポに書かず、`plans/` (git 管理外) に置く。
3. 出品者から「402 から USDC を外した」と返事が来てから、**5 分以上**待つ (署名の有効期限)。
4. env を変えて再デプロイし、中継の応答が上の表のとおりかを `curl` で確かめる。
5. 再開したら、出品者に知らせる。

**CDP の鍵を替えるとき (止めずに入れ替える)**:

1. CDP の画面で新しい鍵を作る。古い鍵はまだ消さない。
2. Vercel の `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` を新しい値に替えて、再デプロイする。
3. 新しい鍵で精算が 1 件通るのを確かめる (自社の USDC 有料 API を `scripts/x402-dual-buyer-example.mjs` で 1 回買う。
   Vercel のログ `x402.dualrail.settled` か、台帳 `x402:settle:ledger:<YYYY-MM>` でも確かめられる)。
4. 古い鍵を消すのは、新しいデプロイに Skew Protection Threshold を設定してから、または Maximum Age (4 時間) が過ぎてから。
   それまでは `x-deployment-id` か `?dpl=` で古いデプロイ (古い鍵の env のまま) が呼ばれうる。

**鍵が漏れたとき**: 待たずに入れ替えて、古い鍵をすぐに消す (新しいデプロイに Threshold を設定する)。その間の settle は
503 になりうるので、あとで出品者に、その時間帯の支払いをオンチェーンで確かめてもらう。

### §14.8b 第三者向け Arc (dual-rail relay) — go-live

第三者の出品 (`usdc.arc === true`) に Arc (Circle Gateway・v2 のみ) 面を出す go-live 手順。点灯は user。

> 点灯の前提にしていた使い回し防止の修正は、すべて merge 済み (#929・#937・#995)。

1. `ENABLE_X402_ARC_GATEWAY` が ON であること (§14.8・first-party の Arc flag。relay の Arc 面もこれに従う)。
2. `ENABLE_X402_DUAL_RAIL_ARC` (server-only) と `NEXT_PUBLIC_ENABLE_X402_DUAL_RAIL_ARC` (出品フォームの Arc 欄) を **同時に** ON。
3. **開示 3 点セット (LP の FAQ・利用規約・llms.txt) に第三者 Arc の記述を同期** (掟 14)。同一リリースで merge → deploy。点灯用の開示 PR (`feat/relay-arc-golive`) に入れたもの:
   - 利用規約 第 5 条 (10): 出品者が Arc も有効にした出品は Arc の USDC でも払える・買い手は Circle Gateway に入金した残高から払う・当社は Circle Gateway への検証/精算の中継のみ・売上は出品者の指定ウォレットの Gateway 残高に入り出品者が自ら引き出す (当社は預からず代行もしない)・Gateway で精算された支払いも取り消せない。「Arc は通常決済のみ」の文に x402 の Circle Gateway 経由の支払いを除く旨を足した (OpenPay 自身の USDC 版有料 API の Arc も同じ経路で、9/17 の点灯時から残っていた食い違いもここで解消)。
   - 特商法「対価以外の費用」: 同じ限定と、Gateway への入金・引き出しの費用は Circle の条件 (当社は徴収しない)。
   - 「店主の指定ウォレットへ直接送金」の言い切り (規約 第 3 条・第 5 条 (4)・特商法「支払時期」・免責事項の冒頭・透明性ページ・llms.txt のノンカストディ行・README / FEATURES の Non-custodial 節) に、x402 の Circle Gateway 経由は受取先の Gateway 残高に計上され受取先が引き出す旨を足した。
   - 施行日 (`termsEffectiveDate`・`tokuteiEffectiveDate`・`disclaimerEffectiveDate`) は点灯日の 2026-10-20 (`tests/app/legal.test.tsx` の固定値と、お知らせ `x402-dual-rail-arc-2026-10-20` の日付も同じ)。
   - プライバシーの第 3 項は点灯の後の別 PR (`fix/privacy-x402-facilitators`) で直した: CDP は「Coinbase, Inc. およびその関連会社」として委託先に追加 (CDP の規約第 10 条でデータ処理者)、Circle Gateway は委託先ではなく別の段落で開示 (契約相手は Circle Technology Services, LLC・同規約 §1(n) は互いに processor でない)、出品フォームの Arc の注意に Circle への送信を追記。既存の Circle Paymaster の項 (Circle Internet Financial, Inc.) と、下の Etherscan 等の送信先は未着手。点灯時点の判断の記録: 当社のサーバーは x402 の USDC の検証・精算で CDP (Base) と Circle Gateway (Arc) に買い手・受取先のウォレットアドレス・金額・署名を送っているのに、どちらも載っていない (既存の Base 併売・first-party Arc の時点から)。ただし、そのまま委託先に足すと次の点が事実と合わない恐れがあるので、確かめてから直す: Circle の Developer Terms の契約相手は Circle Technology Services, LLC (既存の Paymaster の項は Circle Internet Financial, Inc.)・同規約は互いに相手のデータ処理者 (processor) でないと定めている (委託・監督・契約締結の記述と合うか)。同じ種類の情報を送るサーバー側の送信先 (Etherscan・Gelato・PayAI 等の代替ファシリテーター・Alchemy 以外の RPC 事業者・freee) も、設定次第で一覧に無い。
   - `public/llms.txt` (AI ストアの項・USDC 版有料 API の Arc の項)・料金ページ (`lib/pricing.ts`・定数は `DISCLOSED_DUAL_RAIL_USDC.arc*`)・お知らせ (新規 1 件と 9/17 のお知らせへの置き換え注記)・`/guide/sell`・出品フォームの注意・README・docs/API.md。
   - 対象外: LP (「売上はウォレットへ直接届く」「Arc は通常決済のみ」は店舗の QR・レジ・チップの説明で、faqA2 は「チェーンは QR 作成時に選び」の文脈。第三者の x402 出品に触れる項目も無い)・README / FEATURES 冒頭の箇条書き (店舗の決済の要約。Non-custodial 節で例外を書いた)・`/openapi.json` (第三者出品の支払い方法は operation に載らず、「Base のみ」と書いた箇所も無い)・/discovery のカード (第三者の Arc は出品者ごとで、カタログ JSON に出ない)。
4. Circle Gateway の引き出し署名の制約 (ERC-1271 = コントラクトウォレットで引き出せるか) を一次資料で確認する。**確認結果 (2026-10-20・Circle の Gateway 文書と GatewayWallet のコード)**: Nanopayments の EOA 限定は買い手の支払い署名 (EIP-3009) だけにかかる。売り手のコントラクト payTo に入った残高は、`POST /v1/transfer` の `contractSigner: true` (ERC-1271)・`addDelegate` で EOA に委任・7 日の trustless withdrawal のいずれかで引き出せる見込みだが、実際に引き出した例は見つかっていない。標準の `GatewayClient.withdraw` は privateKey (EOA) が前提。→ 出品フォームと `/guide/sell` の注意は「EOA を推奨・コントラクトウォレットは Circle の別の手順が必要・実例は未確認」とした。公式の受取先 `0x52d4…cA81` は Base・Arc とも EOA (`eth_getCode` = `0x`)。
5. 公式出品でオプトイン (`usdc.arc`) して、次を確かめる。
   - Arc testnet / mainnet で実購入 (402 の v2 accepts に Arc が並ぶ・200・Gateway 残高)。Base 側 (CDP Bazaar) 掲載の回帰も見る。
   - Gateway の残高が足りない買い手の verify が `isValid:false` (`insufficient_balance`) になる。残高は Gateway の verify ではなく relay が確かめる (§14.8 の「残高の確認」)。
     **2026-12-30 に本番で確認したのはこの項目だけ**: 残高 0 の新しいアドレスの署名を relay の verify に 1 回送り、200 `{"isValid":false,"invalidReason":"insufficient_balance"}`。ログは `x402.dualrail.arc_funds_refused` (reason `insufficient`) の 1 行で、`x402.arc.*_unavailable` は出ていない。
6. kill switch: `ENABLE_X402_DUAL_RAIL_ARC` を外して再デプロイ。402 から第三者の Arc accept が消え、**進行中の Arc 支払いの settle も止まる** (pin 付きは 409・pin なしは 400 で、買い手は課金されない。その支払いで出品者サーバーが動かした上流は無駄になる)。Base 経路は不変。止める前に急ぐ必要がなければ、先に `NEXT_PUBLIC_ENABLE_X402_DUAL_RAIL_ARC` を外して新しいオプトインを止め、出品者のキャッシュ (支払いなし最長 30 分) が切れてから server flag を外すと、進行中の支払いを落とす数を減らせる。
7. **KV 障害中は使い回し防止 (R4) が効かない (fail-open)**。障害時は Arc 面の売上リスクを許容するか、kill switch で止めるかを運用判断する。
   - 掲載も KV にあるので、KV をまったく読めない間は、relay は Base も Arc も 404 `resource_not_found` になる (掲載が消えたのではない)。
   - verify の時点で印を書けず (ログ `x402.dualrail.arc_mark_unavailable`)、settle の時点で KV が戻っていた支払いは `authorization_not_verified` で断られる (買い手は課金されない。出品者の上流 1 回分は無駄になる)。settle だけを送り直しても通らないので、買い手の支払いを verify からやり直す。
   - 印が無く、処理中の金額だけが KV に残ったときは、最長 330 秒、同じ署名のやり直しは `authorization_in_use` (ログは `arc_funds_refused` の `in_use`)、署名し直した支払いは残高がぎりぎりの買い手だけ `insufficient_balance` になる。待てば戻るので、KV は手で消さない。
8. relay の Arc には期限が 2 つある。出品者サーバーの maxDuration や `x402-jpyc-gateway` の上限を伸ばすときは、両方を見直す。
   - **処理中の印 = 15 分** (`ARC_PENDING_TTL_SEC`): 出品者の上流処理がこれを超えると、settle が `authorization_not_verified` になる。
   - **処理中の金額 = 330 秒** (`ARC_FUNDS_TTL_SEC`): 残高との比較に入れる期限。`x402-jpyc-gateway` の 1 要求の上限 290 秒と settle の待ち 20 秒に余裕を足した値。settle が通るかどうかには関わらない。

### §14.8c Arc の売上を受け取るページ (`NEXT_PUBLIC_ENABLE_ARC_PAYOUT`) — go-live

Arc の売上 (受取アドレスの Gateway 残高・domain 26) を、受取アドレスのウォレットが `/discovery/arc-payout` で全額 Arc へ引き出す。計画は `plans/arc-gateway-payout.md` (user 裁定 2026-10-20: 引き出し先は Arc のみ・受け取りの取引のガスは出品者・手数料ちょうどで署名して残高 0 を狙う・コントラクトの受取先は登録で断る・専用ページ 1 枚)。点灯は user。

- 仕組み: すべてブラウザ内。残高 `POST /v1/balances`、手数料は `POST /v1/estimate?enableForwarder=true` の `fees.perIntent[].baseFee` (+ `transferFee`) を読むだけ (forwarder は使わない。forwarder なしの応答は余裕込みの推奨 maxFee 0.00385 しか返さない)。額 = 残高 − 手数料・maxFee = 手数料で BurnIntent に署名 → `POST /v1/transfer` → attestation を自分の spec と照合 → 受取アドレスのウォレットが Arc で `gatewayMint` を送る (ガスは Arc の USDC・EOA から直接なら実測 127k〜158k gas ≈ 0.003 USDC、EIP-7702 のスマートアカウントが委任の仕組みを経由すると 229k gas ≈ 0.0049 USDC。開示の目安は「1 回 0.003〜0.005 USDC 程度・ウォレットの送り方で変わる」)。OpenPay のサーバーは関与せず、鍵もガスも持たない。
- 失敗時: Circle の拒否 (4xx) は残高そのまま。時間切れ・5xx・照合の不一致は「受け付けられた可能性」→ 画面はそのアドレスで 10 分 (attestation の有効期間) 引き出し直させない (表示中のアカウントを切り替えても消えない)。受け取りの成否は GatewayMinter の記録 `isTransferSpecHashUsed(transferSpecHash)` で決め、失効の判定と同じブロックの時点で読む (receipt だけでは、ウォレットでの取り消しが成功の receipt を返すことがある。記録が無いままそのブロックが maxBlockHeight を過ぎていれば、以後の受け取りは起きないので「取り消し・残高に戻る」で終える)。送った取引の hash (置き換え後の hash も) は送った直後に残し、結果が分からなければ送り直さずに確かめ直す。受け取りにならなかったと確かめたら、attestation の maxBlockHeight (Arc のブロック高) までは同じ attestation で送り直せる (引き出し元のアカウントだけ)。未使用の attestation は失効すると残高に戻る (Circle technical guide)。
- 登録の fence (flag なし・#879 の Arc 同意に即効): `usdc.arc === true` の登録・変更で受取先の code を Base と Arc で見て (RPC は 1 回 4 秒・再試行なし・route に入ってから 11 秒まで・既存の 2 つの probe と並行)、コントラクト (7702 の委任を除く) は 400 `usdc_arc_contract_pay_to`、RPC 障害は 503 `usdc_arc_check_unavailable` (fail-closed・Arc の同意を外せば保存できる)。同意済みで受取先も同じ編集は見ない。2026-10-20 時点で公開一覧から辿れる Arc 出品 3 件の受取先はすべて `0x52d4…cA81` (Base・Arc とも EOA)。

1. 機能の PR を merge (flag OFF のまま本番へ。ページは 404・リンクは出ない)。
2. 開示の PR (出品フォームの注意・`/guide/sell`・利用規約 第 5 条 (10)・特商法・お知らせ・`public/llms.txt`) の文言と施行日を user が承認。
3. Vercel (Production) に `NEXT_PUBLIC_ENABLE_ARC_PAYOUT=1` (build 時に埋め込まれるので、次のデプロイから効く)。
4. 開示の PR を merge (このデプロイで flag と開示が同時に出る)。
5. 確認 (毎回この 1 つの方法): `https://open-pay.jp/ja/discovery/arc-payout` で受取アドレス (`0x52d4…cA81`) のウォレットをつなぐ → 残高・手数料・受け取る額を見る → 「全額を引き出す」→ ウォレットで Arc への切り替え・署名・受け取りの取引を承認 → 完了の表示と取引のリンク。`POST /v1/balances` が `balance: "0.000000"` になり、Arc の取引で受取アドレスに受け取る額が届いたことを確かめる。
   - **確認済み (2026-10-21 03:25 JST・0x52d4…cA81)**: Gateway 残高 0.030500 → 「全額を引き出す」→ 0.027 USDC を受け取り、残高 `0.000000` (即時に反映)。Circle は maxFee = baseFee ちょうど (3500) を受け付け、実際に引かれた手数料も 0.0035 (残り 0)。受け取りの取引 `0x9c1dfa4d…74cf4` (block 26985384・GatewayMinter の AttestationUsed あり)。このときウォレット (MetaMask と見られる) は 0x52d4 を EIP-7702 のスマートアカウントにして委任の仕組み (`0xdb9b1e94…`) 経由で送ったので、`to` は GatewayMinter でなく、ガスは 229,288 gas = 0.00493 USDC。→ 受け取りの取引かどうかの判定は `to` でなく AttestationUsed (spec hash) で見る。0x52d4 は Arc で 7702 の委任つき (`0xef0100…`) になったので、次の引き出しで署名が Circle に通るかを確かめる。
6. 戻すとき: `NEXT_PUBLIC_ENABLE_ARC_PAYOUT` を外して再デプロイ (ページは 404)。進行中の引き出しは、未使用なら 10 分で残高に戻る。

## §15 Web Push 着金通知 go-live SOP

決済/受注の成功を店主端末に Web Push で届ける (`/history` の PushNotifyPanel + 素の `public/sw.js`)。
VAPID 秘密鍵/subject は `lib/push/server.ts` (server-only) に閉じ、client には公開鍵と flag のみ。金額は
opt-in (既定 OFF)。詳細は plans/a2hs-retention-roadmap.md Phase 2・memory:project は A2HS ロードマップ。

### §15.1 既定 (現状 = inert・ロールバック先)
- `NEXT_PUBLIC_ENABLE_PUSH_NOTIFY` 既定 **OFF**。OFF では `/api/push/subscribe` が **404**・PushNotifyPanel は
  **null (完全 inert)**・relay/order の `after()` push トリガも張られない。
- **この OFF が安全状態であり、ロールバック先**。

### §15.2 go-live 手順 (順序厳守)
1. **VAPID 鍵ペア生成**: `npx web-push generate-vapid-keys`。公開鍵 (base64url) / 秘密鍵 (base64url) を得る。
2. env 4 つを設定 (NEXT_PUBLIC_* は build-time inline → **再デプロイ必須**):
   - `NEXT_PUBLIC_PUSH_VAPID_PUBLIC_KEY` = 公開鍵 (client bundle に出る・購読 applicationServerKey)。
   - `PUSH_VAPID_PRIVATE_KEY` = 秘密鍵 (**server-only**・絶対に NEXT_PUBLIC を付けない)。
   - `PUSH_VAPID_SUBJECT` = `mailto:ops@…` 等の連絡先 (VAPID 仕様の subject)。
   - `NEXT_PUBLIC_ENABLE_PUSH_NOTIFY=1` (最後に点灯)。
   - ⚠️ **公開鍵/秘密鍵は同一ペア**であること。ずれると全 endpoint が送信失敗 → prune される。
3. KV (`KV_REST_API_URL` / `KV_REST_API_TOKEN`) 設定済 (購読は `push:subs:{wallet}` に保存)。
4. **iOS は A2HS 済 PWA のみ push 可**。iOS Safari 通常タブでは PushNotifyPanel は購読 UI を出さず A2HS
   hint に誘導する (仕様どおり・要ホーム画面追加)。
5. `.env.local.example` 同期を確認 (ドリフト厳禁)。

### §15.3 ロールバック (安全状態へ即復帰)
- **最速 (全停止)**: `NEXT_PUBLIC_ENABLE_PUSH_NOTIFY=0` + 再デプロイ → `/api/push/*` 404・panel 非表示・
  トリガ不発。既存購読レコードは KV TTL (90 日) で自然失効 (手動 flush 不要)。
- ※ NEXT_PUBLIC_* は build-time inline のため env 変更には再デプロイが要る (Vercel)。

### §15.4 VAPID 鍵ローテ手順
1. 新 VAPID ペアを生成し `NEXT_PUBLIC_PUSH_VAPID_PUBLIC_KEY` / `PUSH_VAPID_PRIVATE_KEY` を差替え → 再デプロイ。
2. 旧鍵で暗号化された既存購読 (`vapidKeyId` が旧公開鍵ハッシュ) への送信は **失敗 → 404/410 で自動 prune**
   される (`lib/push/server.ts` の pruned 経路)。運営側の手動削除は不要。
3. 利用者は `/history` で **再購読が必要** (旧 subscription は無効化されるため)。panel の「通知を有効にする」を
   再度押すと新鍵で購読し直す。移行期間中の二重運用 (旧鍵での送信継続) はしない設計。

### §15.5 監視
- 送信/購読/設定の障害は logger 経由で Sentry へ:
  - `push.send_failed` (endpoint 個別の送信失敗・endpoint は hash のみ)・`push.notify_failed`
    (トリガ処理の例外)・`push.vapid_misconfigured` (鍵/subject 未設定で送信 skip)。
  - `push.send_blocked_endpoint` (許可外の保存済 endpoint を送信せず skip)。旧イベント名
    `push.send_blocked_private_endpoint` を条件にする外部ダッシュボード/アラートは、新名へ更新する。
    Sentry への大量送信を避けるためプロセスごとに 1 回だけ記録し、endpoint/hash は含めない。
    このイベントの件数から、拒否した購読数や個別レコードは特定できない。
  - 補助: `push.subscriptions_read_failed` / `push.notify_*` (pending/coalesce の KV 障害)。
- 点灯直後は実 payment を 1 件流し、店主端末で通知が届くこと + 上記イベントが無出力なことを目視。
- **push 失敗は決済/受注を rollback しない** (契約)。通知が届かなくても着金・受注は成立する。

### §15.6 既知の前提 / 制約 (accepted)
- payload 既定は「着金がありました」(金額なし)。金額表示は購読ごとの opt-in (`includeAmount`) で、ON の
  購読にだけロック画面に売上額を出す。payer / wallet / txHash / 注文 items は payload に入れない。
- wallet × kind (payment / order / store) 単位 coalescing (1 分 1 通 + 「前回通知以降の着金/注文/販売: n 件」集約)。
  保留件数の TTL はイベントごとに更新される 24 時間。次の通知機会に集約し、24 時間イベントがなければ失効する。
  末尾イベントの配信予約・配信保証はなく、決済応答や `after()` 内で通知窓の終了を待たない。
  金額ラベルは coalesce の NX 勝者 (単一 count===1) イベントのみ表示 — n>=2 は件数のみで金額は合算しない。
  `includeAmount` が ON でも、保留件数と合算された次のイベントは金額ではなく件数のみを表示する。
- 購読は 1 wallet 最大 5 台 (oldest prune)・TTL 90 日 (送信成功で更新)・404/410 で即削除。
- **ブラウザ内の FCM 購読→受信は自動 E2E 不可** (2026-07-03 testnet E2E で確定): Playwright 同梱
  Chromium は FCM API キー非搭載、自動化起動の実 Chrome (`channel:'chrome'`) も push service 登録を
  `AbortError: Registration failed - permission denied` で拒否する (permissions granted でも)。
  自動検証済みの範囲 = SIWE 認証チェーン・実 Amoy recover 決済 (成功ブランチ=after() トリガ通過・
  tx 0x507fe0…84ad)・fee 権威 mismatch 拒否・購読パネル全ゲート実描画・購読 API/store/送信/prune/
  coalesce (unit+API 38 件)。**残る最終リンク (購読→通知受信) は点灯後に実機 smoke で確認する**:
  スマホ Chrome (or A2HS 済み PWA) で /history → SIWE サインイン → 通知を有効にする → 別端末から
  少額テスト着金 → 通知受信 (~5 分)。iOS は A2HS 済み PWA のみ受信可の点も同時に確認。

圏外の屋台/イベント/地下で、店主が「前回の受け取り QR」を提示できる (お支払いは顧客側の回線で行う・
店側は提示のみ)。SW の fetch 拡張は **enable マーカー方式**で gating し、push だけ使う利用者・flag OFF には
一切介入しない (計画 plans/a2hs-retention-roadmap.md Phase 4)。

- **既定 (現状 = inert・ロールバック先)**: `NEXT_PUBLIC_ENABLE_OFFLINE_QR` 既定 **OFF**。OFF では
  Cache Storage に enable マーカーが無く SW の fetch handler は **全リクエストを素通し** (respondWith しない)・
  `OfflineLastQr` は描画されず・`offline.html` も使われない。**この OFF が安全状態でありロールバック先**。
- **fetch 介入は 3 パターンのみ** (それ以外は絶対に respondWith しない): ①同一オリジン `GET /_next/static/*`
  = cache-first (immutable・上限 60 entries)・②`mode==='navigate'` かつ `/{ja|en}/create` = network-first→cache→
  `offline.html`・③②のフォールバック `public/offline.html` (install 時 precache・ja/en 併記)。**API/POST/
  クロスオリジン・`/pay`・`/scan`・`/checkout` 等の決済経路には一切触れない** (narrow 規則の SoT は
  `lib/offlineSwRoutes.ts`・`tests/lib/offlineSwRoutes.test.ts` が担保)。
- **go-live 手順**: (1) 本番 flag ON でデプロイ。(2) `next build && start` (flag ON) で /create を prime →
  `context.setOffline(true)` → reload で cached /create または offline.html が出て、OfflineLastQr に前回 QR が
  端末内描画されることを実機確認 (この検証は呼び出し元 Fable が prod build で行う。CI e2e は flag OFF 環境ゆえ
  対象外)。(3) `/pay`・`/scan`・`/checkout` を圏外で開いても **決済系には介入しない** (ブラウザ既定エラー) ことを確認。
- **ロールバック**: flag を **OFF** に戻す → 次の /create 訪問で `openpay:offline-disable` メッセージが marker を
  削除し fetch 介入が即停止する。SW を更新デプロイすれば fetch handler は marker 不在で恒久的に no-op 化する。
  push 購読 (§15.1–§15.6) はこの flag と独立で影響を受けない (同一 `sw.js` だが push/notificationclick は不変)。

## §16 クリエイター・デジタルストア go-live SOP

前提: #295-#301 + settle gate PR が main に merge 済み。単一情報源 = `plans/creator-store-v3.md`
(v4 実装契約 A-J)。**flag は 2 系統・既定 OFF** で全 surface が 404/非表示。

### 16.1 flag 構成

| env | 種別 | 効果 |
| --- | --- | --- |
| `ENABLE_CREATOR_STORE` | **server-only** | 出品 CRUD (`/api/store/products`・`/api/store/seller`)・hosted paid route (`/api/paid/hosted/[id]`)・購入 status (`/api/store/purchase/status`)・library/content API・購入済みの確認 (`/api/store/purchased/[resourceId]`)・reconcile cron の全 server surface |
| `NEXT_PUBLIC_ENABLE_CREATOR_STORE` | client | /create 管理セクション・@handle「販売中」節・/store/library ページ・WalletBadge の SIWE 導線 |

点灯は **両方 '1'** (server だけ ON = UI 不在で不到達・client だけ ON = API 404 で全操作失敗)。

### 16.2 点灯前チェック (順に)

1. **settle gate PR が merge 済みであること** (点灯前 blocker ①)。`lib/x402/purchaseSettleGate.ts` が
   存在し、`/api/facilitator/settle`・`/api/relay/jpyc` の両方に配線されていること。
2. `vercel.json` の cron `/api/cron/store-reconcile` (0 21 * * * = 日次バックストップ。Hobby プランは
   日次粒度のみ。**買い手のリアルタイム収束は status route の自動 polling が担う** — cron は放置
   セッションの掃除役)。`CRON_SECRET` が Vercel に設定済みであること (reverify と共用)。
3. **開示 3 点セット (掟 14)**: 点灯リリースと同一 deploy で ①LP (デジタル商品販売の言及) ②法務は
   #298 で反映済み (Terms 13 条・特商法・Privacy — 施行日 2026-07-30) ③`public/llms.txt` に
   hosted store (商品は OpenPay が本文保管・買い手手数料 x402 max(1 JPYC,1%)・売り手手数料なし) を
   追記。③はテストフェンスが無いので目視必須。
4. 残 blocker の裁定記録: ②forwarder rotation 後の旧 tuple settle (rotation 実施時まで inert・
   deploymentVersion 保存済み) ④content purge×pending intent 協調 (現状 = 署名前 content 実在
   確認 + settle 前 content_unavailable 409 + 所有者への「提供終了」表示 + Terms 13(7) 救済分離)。
5. **testnet (Amoy) E2E**: 出品 (販売者情報→商品作成→販売開始) → @handle 販売中節に表示 →
   購入 (402→最終確認→署名→settle→ライブラリ) → content 表示 → 二重購入で冪等 →
   販売停止で新規購入 404・既購入者は取得可、を一巡。
6. 掟 15: 上記すべての後、**user の明示 go 判断**で Vercel env を設定し redeploy。

### 16.3 ロールバック

両 flag を OFF → 全 surface 404/非表示。**進行中 intent は KV に残り無害** (settled は恒久・
pending は cron/status が止まるだけで、再点灯後に reconciler が同じ entitlement へ収束させる)。
署名済み authorization は validBefore (quote 期限 ≤10 分) で自然失効し、settle gate が
汎用入口からの持ち込みを拒否する。

### 16.4 利用ライセンス NFT bootstrap と一般開放（flag 既定 OFF）

- 既存 NFT の URI 修復: 対象チェーンの `NEXT_PUBLIC_LICENSE_NFT_POLYGON` / `_AMOY` と任意の RPC env を端末に設定し、`node scripts/license-set-uri.mjs --product h_… [--chain polygon|amoy]` で現在 URI・metadata URI・calldata を dry-run 確認する（鍵不要）。
- metadata エンドポイントの公開後、owner 鍵を端末の `LICENSE_OWNER_PRIVATE_KEY` env のみに設定し、同じコマンドに `--send` を付ける。鍵を履歴・ファイル・ログに残さず、server へ配置しない。
- 表示された tx hash / receipt status と再 dry-run の URI を確認する。既存登録の retry は URI を更新しないため `setURI` が必要。ウォレット側の metadata キャッシュ更新は別途確認する。


PR A/B/C/D の採用、公開文言と第13条の施行日、Amoy E2E、以下の復旧手順を人間が確認するまで点灯しない。
一般出品の公開前に、標準条件ページ `https://open-pay.jp/ja/license-terms/standard-v1` と英語の参考訳 `/en/license-terms/standard-v1` が到達可能であることを確認する。
`ENABLE_LICENSE_NFT` は `ENABLE_CREATOR_STORE`、`NEXT_PUBLIC_ENABLE_LICENSE_NFT` は
`NEXT_PUBLIC_ENABLE_CREATOR_STORE` を親とする。一般出品は server-only の `ENABLE_LICENSE_NFT_PUBLIC` で切り替える（既定 OFF・`1` のみ ON）。

1. **二つの役割・鍵**: owner はデプロイ・修復用のコールド鍵、minter は専用 hot EOA。
   owner と minter を分離し、既存 `RELAYER_PRIVATE_KEY` の EOA とも分ける。
   owner 鍵を Vercel に置かず、`LICENSE_MINTER_PRIVATE_KEY` だけを server secret に設定する。
   `NEXT_PUBLIC_LICENSE_NFT_AMOY` / `NEXT_PUBLIC_LICENSE_NFT_POLYGON` は検証したデプロイ先。
   保存済み商品の contract/deploymentId は変更しない。rotation は新商品だけに適用する。
2. **POL 入金**: 各チェーンの minter に native POL を入金し、登録と mint を別々に見積もる。
   worker は tx あたり gas 600,000 以下・最大署名費用 0.1 POL 以下、送信後にも 0.1 POL の残額を要求する。
   超過を切り詰めて送信せず再試行し、10 回失敗時に修復へ回す。relay の資金は共用しない。
3. **一般開放（2026-09-09 判断）**: `ENABLE_LICENSE_NFT_PUBLIC=1` を設定して redeploy すると、
   allowlist を無視して全クリエイターの出品を受け付ける。両 server 親 flag、プロフィール所有・SIWE・
   販売者情報・登録確認の既存要件は維持する。USDC 併売は不可。
   開放前に本変更の検証結果を確認し、開放後に allowlist 外のアドレスで作成 → 登録 → 公開 →
   一覧/quote/descriptor の smoke を行う。運営表示は allowlist でなく商品 owner の sellerRole で決まる。
   **戻し方**: `ENABLE_LICENSE_NFT_PUBLIC` を削除または `0` にして redeploy。
   `LICENSE_NFT_SELLER_ALLOWLIST` の checksum アドレス CSV が再び有効になり、空・不正なら誰も新規販売できない。
   allowlist 外は新規作成/販売開始/quote と公開一覧から除外する。既存商品の管理・販売停止、descriptor、
   購入記録・発行義務・Verify/content/library は維持する（親 flag は ON のまま）。
   CDN の descriptor は最大 60 秒＋stale 300 秒の表示キャッシュであり、販売可否の権威には使わない。
4. **登録と公開を分離**: 作成時は paused + pending。worker が `registerLicense` を送信し、
   finalized receipt・LicenseRegistered・licenseOf を照合して registered にする。
   自動公開はしない。販売者が登録確認後に明示的に販売開始する。
5. **cron**: Vercel Pro の `/api/cron/license-mint` を `*/15 * * * *` で有効化し (2026-09-29 に KV のコマンド予算のため 5 分から変更。購入時は after() で即時に発行を試みるが、支払いの確定待ち・lock の競合・他の送信中は次の cron = 最大 15 分に回る)、
   `CRON_SECRET` と既存 `ALERT_WEBHOOK_URL` の到達を確認。store-reconcile 日次は維持する。
   after の即時試行も同じ 55 秒 lock と恒久送信枠を使う。cron は 40 秒で dispatch を止める。
   未採掘 receipt を待ち続けず次 run で読む。バックログと実測容量を確認するまで発行時間を保証しない。
   **在庫の押さえの掃除と滞留の監視 (2026-10-12)**: 同じ cron が発行 worker の後 (開始から 50 秒まで) に
   `lib/license/holdSweep.ts` を回す。押さえ (`store:license:holds`) のうち validBefore を過ぎ 6 時間以内のものを
   最大 20 件照合する (戻すかは照合だけが決める = finalized の期限切れ未使用・または finalized・canonical な
   AuthorizationCanceled)。決済待ち (`store:intent:pending`) が 50 件超・最古の待ちが 26 時間超・押さえが 10 件超・
   validBefore から 1 時間を過ぎても戻らない押さえ、のどれかで `creator_store.purchase_backlog` を warn
   (Sentry rule・1 件目で通知)。照合の窓 (6 時間) を過ぎた押さえも照合はしないが滞留に数える (score が 7 時間より
   古い押さえは件数だけ・warn の staleSample に古い順の intentSalt を最大 3 件載せる)。warn の exceeded を見て、押さえの intent (`store:intent:<salt>`) と予約
   (`x402:hosted:<id>:license:reservation:<salt>`) を確かめる。掃除の失敗は `license.hold_sweep_failed`。
   取り消し (cancelAuthorization) で戻した押さえは予約の evidence に取り消しの tx/block が残り、
   `creator_store.purchase_authorization_canceled` を warn する (通知 rule なし・記録用)。
   Base の USDC の購入 (`store:usdc:intent:<salt>`) も同じ証拠 (finalized・canonical な AuthorizationCanceled・同じ tx に
   AuthorizationUsed なし・保存済みの支払い tx が成功していない) で終端 (`failed_prebroadcast` / `authorization_canceled`) にし、
   `creator_store.usdc_purchase_authorization_canceled` を warn する (2026-12-05・監査 R2-H-02・通知 rule なし・記録用)。
   取り消しを探すのは、照合の走査で AuthorizationUsed の無かったページのうち、最後のブロックの時刻が validBefore 以上のページ
   (支払いは時刻が validBefore より前のブロックにしか載らない = 支払いの log がもう後ろに無いページ)。そのページで探す
   時間予算が足りない・取り消しの log がまだ finalized でないときは cursor を留めて次の回に探す。時刻が validBefore より前・
   時刻を読めない・時刻を読む時間予算が無いページと、読み取りの障害は探さずに進む (それまでは今までどおり「確認中」)。最後のブロックの時刻が validBefore より前の
   ページの中で取り消された購入 (見積もりのノードが数分遅れていたときだけ) は、同じページを読み直しても探さないので回収できない。
   同じ nonce が、お店への見積もりどおりの送金でない取引で使い切られた購入 (例: 購入者が同じ nonce で別の署名を作って自分で送った) も
   終端 (`failed_prebroadcast` / `authorization_used_elsewhere`) にし、`creator_store.usdc_purchase_authorization_used_elsewhere` を
   warn する (2026-12-05・監査 R2-H-02・通知 rule なし・記録用)。証拠は、頼んだ hash の成功した receipt に USDC の
   AuthorizationUsed(payer, nonce) と payer からの Transfer があり Transfer(payer → お店, 見積もりの額) が無い・finalized 以下・
   正規のブロックと hash が一致・保存済みの支払い tx が成功していない、の全部。証明は、その回に支払いを採用できなかったときだけ、
   今までどおりの進捗 (cursor・保留候補) を保存した後に行う。finalized 前・
   読み取りの障害の間は、その hash を証明待ち (`reconcileUsedElsewhere`・1 件) として持ち、次回以降に確かめ直す (支払いの保留候補の列・cursor は変えない)。
   「この購入の支払い」は、nonce の使用と同じ tx にある、お店への見積もりどおりの送金だけ。お店宛てでも額の違う送金・別の tx での
   送金は支払いではないので、同じく終端になる (お店に届いた USDC は OpenPay の記録に載らない)。残る形: ほかの購入が採用済みの tx
   (見積もりどおりの送金がある tx) の中で nonce を使い切った購入は `transaction_consumed` で飛ばすだけで、終端にしない。
   hosted の settle は印付きで呼び、買い手の IP の `relay-admission` の枠ではなく `hosted-settle` の枠で数える
   (`lib/x402/hostedSettleRequest.ts`・外から `/api/facilitator/settle` を叩く経路は従来どおり)。
6. **残余リスク**: hot minter が侵害されると、各定義の cap 内で偽の登録・mint が可能。
   paymentKey の決済証拠確認はサーバーの責務で、コントラクトは実決済を検証しない。
   owner が `setMinter(0)` で停止し、鍵交換・影響調査・関係者通知を行う。
   mint の停止だけでは偽造済み証明は回収されない。flag OFF は売買・mint を止めても NFT 移転は止めない。

### 16.4a ライセンス NFT の鍵の分離と minter 交代 (2026-10-12 に owner 移管・minter 交代済み)

- owner は Vercel に置かない専用の鍵、minter は専用の hot 鍵 (`LICENSE_MINTER_PRIVATE_KEY`)、`RELAYER_PRIVATE_KEY` の relayer とは別の鍵。アドレスは公開リポに書かない。
- owner の操作 (`setURI`・`setMinter`) は、端末の env にだけ鍵を置いて行う (§16.4 と同じ)。
- minter の交代手順:
  1. 新しい鍵を作る。
  2. 新しい minter に 0.1 POL 以上を入れる (mint は 0.1 POL の reserve が要る)。
  3. Vercel の `LICENSE_MINTER_PRIVATE_KEY` を新しい鍵に書き換える。
  4. owner から `setMinter` を新しい minter のアドレスで呼ぶ。
  5. Redeploy する。
- 交代の間に mint が失敗しても、job は再試行される (§16.4 の worker は超過・失敗を切り詰めず次の run で再試行し、10 回失敗で修復へ回す)。

### 16.5 Amoy E2E と配信の確認

- PUBLIC=1 の allowlist 外/空/不正 CSV、PUBLIC OFF の allowlist 内外/空、親 flag OFF を試し、登録前は 402 を出さず、登録後も明示 publish が必要と確認。
- 非譲渡/譲渡可の各商品を作成し、JPYC 購入 → finalized 決済 tuple → 発行義務保存 →
  simulate → pre-signed nonce/hash 保存 → broadcast → 次回 cron の LicenseMinted/paymentKeyOf 照合を確認。
  購入直後は権利があり、NFT の発行待ちが購入の取り消しにならないことを確認。
- `GET /api/license/verify?address=<wallet>&product=<id>` の version/chain/contract/tokenId、
  60 秒以内の正負キャッシュ、RPC 失敗時の `entitled:null`、trusted IP 制限と集計枠を確認。
  この API を本人認証・可搬な署名証明として使用しない。
- `GET /api/license/products/<id>` の v1 schema、HTTPS 商品リンク、残数（読込不明は null）、
  キャッシュヘッダー、OFF/digital/unknown の 404、trusted IP 制限を確認。
- SIWE で購入者ライブラリ/status の nft.status・mintTxHash を確認。譲渡先で
  `/api/store/library?source=holders` を `nextCursor` で最後まで巡り、購入履歴を作らず content revision 1 を取得。
  譲渡元の権利喪失、非譲渡 burn 後の購入権利維持、譲渡可 burn 後の保有者権利喪失、配信停止も確認。
- receiver 拒否、POL 不足、gas 超過、RPC timeout、finality 変化、送信応答喪失、receipt 保存前 crash、
  同 nonce replacement、due index 消失を試す。cron の重複呼出は片方 locked、KV 障害は 503。
  unknown submission は attempt 10 でも submitted + alert とし、保存済み hash を追い、新 nonce で再 mint しない。
- Redis/Upstash 実機で lock/CAS・同時最終在庫・恒久 index 復旧を確認する。
  WASM Lua harness の green は Redis 5.1/Upstash の実機同等性を保証しない。

### 16.6 KV バックアップと認証済み修復（運用期限案）

**状態 (2026-09-16)**: ライセンス NFT・保護配布は本節の「点灯前に実装」を満たさないまま点灯した (9/10)。
独立バックアップ v1 は §16.6.1 として実装 (plans/kv-backup.md v1.2・Codex レビュー 2 巡) し、**9/16 に本番で活性化済み**
(Upstash `OpenPay-mainnet` → R2 `openpay-kv-backup`・初回 run 85 keys complete・watch green・`--verify` OK)。
**復元の実機検証 (drill) も 9/16 に完了**: 本番 archive を空にした dev DB へ `kv-restore.mjs --apply` → applied 85 / mismatch 0 /
`--check` 3 点とも違反 0 / 隔離候補 0 / Store index 22 = 本番一致。レポートは R2 `audits/` に保存。
運用上の制約 (2026-09-16 確認): **Upstash 無料プランは DB 1 つまで**なので drill 専用 DB は作れない → drill は dev DB
(`.env.local` の KV_REST_API_URL) を一時的に空にして行い、事前に取った全キーのコピーを終了後に戻す。**Upstash Daily Backup も無料プランでは不可**
(二線目なし・有料化は user 裁定)。
v1 が満たすのは「24h 周期 (2026-09-29 に KV のコマンド予算のため 12h から変更) の fuzzy snapshot を独立保存先に置き、空の隔離 DB へ復元・検証できる」ことまで。
**運用の決定 (2026-10-13 user 裁定「このままでよい」)**: RPO は **24h (GitHub の schedule の遅れを含め最大 36h) を正式に採用**する。
5 分ごとの取得は約 $260/月かつ KV のコマンド予算を超えるため採らない。二線目の Upstash Daily Backup も入れない (有料プランが必要)。
費用は ≈0 (公開 repo の Actions・R2 無料枠・KV は 1 日数百コマンド)。決済の事実はオンチェーンに残るので、KV が巻き戻っても支払いそのものはチェーンから確かめられる (KV だけにある注文・購入権などの記録は巻き戻りうる)。
**見直すきっかけ**: 保護配布・ライセンス NFT の実売が始まったとき、または外部の購入が月に数十件を超えたとき →
12h 周期への戻し / Upstash の有料バックアップを費用とあわせて再検討する。
**未充足** (v1 で解決しない・別設計または user 裁定): terms 本文 (売り手 URL の本文と購入時点の証明)・
GitHub 外の監視 (Actions 共通停止は検知不能)・独立監査の恒久化 (v1 は復元レポートを R2 `audits/` へ手動 PUT)・本番 in-place 修復 (旧値 CAS)。

点灯前に、KV と独立した保存先への暗号化バックアップを実装・試験すること。
本 PR はバックアップサービスを作成しない。取得主体は運営の認証済み管理アカウントとし、
復号・復元権限を限定し監査ログを残す。当初の運用目標案は増分 5 分以内・日次全量、RPO 5 分・RTO 24 時間だったが、
**2026-10-13 に RPO 24h を採用した (上の「運用の決定」)**
(**v1 到達値: 独立コピー 24h 周期・検知閾値 36h/監視 6h。二線目の Upstash Daily Backup は無料プランでは使えず未設定**)。

#### 16.6.1 独立バックアップ v1 (`scripts/kv-backup.mjs` / `kv-restore.mjs`)

**範囲** = Store (デジタル商品・ライセンス NFT・保護配布の権利判定) とそれが依存する決済 claim、Agent の購入索引・所有者紐づけ。allowlist prefix:
`x402:hosted:`・`store:`・`payment:claimed:`・`billing:settled:`・`x402:settle:ledger:`・`x402:settle:payer:`・`agent:bound:`・`agent:owner:`。
ledger/payer は best-effort ヒント・決済の真実ではない。payer 索引は最終書込から 400 日の TTL、bound/owner は TTL なし。
復元は取得時の絶対期限から残り TTL を計算し、期限切れを飛ばす（400 日を復元時に延長しない）。紐づけは恒久キーとして復元する。
既存 v2 archive（旧 5 prefix）も検証・復元可。ただし未収録の Agent キーは復元されない。
**復元後は Agent の紐づけを再確認する**。RPO（約 24h）内の unbind/rebind が巻き戻り、解除済みの紐づけが復活しうる。
R2 archive は 180 日 lifecycle のため、payer/ledger の行は稼働 KV の 400 日 TTL を過ぎてもバックアップ内に残りうる（復元時の期限切れスキップは archive 内の削除ではない）。
denylist (完全一致または `<key>:` 家族): `store:quote:rl`・`store:license:verify:rpc`・`store:delivery:rpc`・`store:license:worker:lock`。
**denylist は広げない**: archive の記録の検査は今の allowlist / denylist で見るので、足した鍵を含む古い archive は `out_of_scope_key`
で検証に落ち、復元が止まる (`scripts/lib/kv-backup-core.mjs` の `validateRecord`)。広げるなら、先に新しい backup の走査と古い archive の
読み飛ばしを分ける。後から増えた RPC の同時実行枠 `store:license:rights:rpc`・`store:license:rights:resend:rpc` (lease・それぞれ
#788・#1002 で追加) は、このため backup に含めたままにしている (2026-11-07)。期限の切れた鍵は復元で飛ばす。期限内の lease は、
元の lease の期限 (60 秒) まで枠を一時的に使う (今までと同じ挙動)。
**全 app の DR ではない** (handle・受注・チップ・push・SIWE・external registry は対象外。受注/チップ/push は保存期間を開示済みのため複製しない)。
`x402fac:reservation:v1:` (入場 lease) は対象外で、復元時は捨てる。

**merge 前に user が必須実施する ACL 更新**: 本番 `kvbackup` ACL user は現在、旧 5 prefix に限定されている。
本変更を **merge する前に**、user が `~x402:settle:payer:* ~agent:bound:* ~agent:owner:*` を既存 ACL に追加し、完了を確認する。
merge 後は `main` の定期 backup job が新 prefix を走査するため、未更新のままでは NOPERM により archive が partial となり、Store を含む complete backup が更新されない。
コード更新だけでは本番 ACL は変更されない。

**取得**: GitHub Actions `kv-backup.yml` (1 日 1 回・`17 3 * * *` UTC・dispatch 可・2026-09-29 に 12h から変更) が Upstash REST を **backup 専用 ACL user の token** で
`SCAN` → key ごとに `/multi-exec [TYPE, PTTL, 値]` で原子取得 (base64 応答・bytes 保持・小コレクションは全量・大コレクションは chunk で `uncertain`) →
JSONL → gzip → AES-256-GCM (鍵 1 本・header を AAD) → Cloudflare R2 private bucket へ S3 API (自前 SigV4) で PUT + HEAD 照合 → 平文 `meta.json` (機密なし) を隣に PUT。
これは **fuzzy snapshot** (走査中の遷移は前後どちらかの状態で入る)。

**成功状態**: Stored (保存と照合完了) → Capture complete (errors=0) → Needs reconciliation (復元後・gate 前は常にここ) → Released (16.6.3 の gate 通過を人が宣言)。
run green = archive と meta が Stored かつ status complete。partial は保存するが run は赤。

**監視**: `kv-backup-watch.yml` (6h ごと) が最新 complete meta の `capture.finishedAt` を見て 36h 超で赤 (取得 1 日 1 回 + GitHub の schedule の遅れを見込む・24h の RPO を保証するものではない) (通知 = workflow 失敗メール)。
**backup job 単独の停止検知**であり、Actions 全体停止・リポの Actions 無効化・公開リポの 60 日無活動停止は検知できない (未充足)。

**運用 secret** (app env ではない・`lib/env.ts` に入れない・`.env.local.example` 運用節と docs/ENV.md に名前のみ):

| 置き場 | 変数 | 内容 |
|---|---|---|
| GitHub secrets (`main-only`) | `KV_BACKUP_REST_URL` / `KV_BACKUP_REST_TOKEN` | Upstash REST URL と **ACL user の token** (`ACL GENTOKEN` → `ACL SETUSER kvbackup on ><token> +scan +type +pttl +get +llen +lrange +scard +smembers +sscan +zcard +zrange +hlen +hgetall +hscan +multi +exec +ping +dbsize ~x402:hosted:* ~store:* ~payment:claimed:* ~billing:settled:* ~x402:settle:ledger:* ~x402:settle:payer:* ~agent:bound:* ~agent:owner:*` → `ACL RESTTOKEN kvbackup <token>`)。prefix 限定で SCAN が通らなければ `~*` に変更し「CI token は DB 全体の読取権を持つ」を受容 (書込は不可のまま)。full token への fallback は無い |
| GitHub secrets (`main-only`) | `KV_BACKUP_KEY` | `openssl rand -hex 32`。1Password にも保管。ローテは新鍵で次回 full・旧鍵は keyId 付きで archive が残る間保持 |
| GitHub secrets (`main-only`) | `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET` | R2 API token (bucket 限定 Object Read & Write・削除防止は不可)。bucket lifecycle 180 日 (短縮は user 裁定) |
| 運営端末 | `KV_RESTORE_TARGET_TOKEN` / `KV_BACKUP_KEY` | 復元先 DB の token (backup 用と別名・CLI 引数/URL/ログに出さない) と復号鍵 |

受入 (使い捨て DB/bucket): ACL token で必要読取が全て成功し `SET`/`DEL`/`EVAL` の直接実行と `/multi-exec` 内混入が拒否される・`ACL GETUSER` で effective 権限確認・
PUT/HEAD/List/GET→digest 一致・模擬欠落で watch が赤くなりメールが届く。

トレードオフ (明示的に受容): CI は現行 KV の平文 (ACL token) と archive の復号鍵の両方を持つ。CI 侵害で過去 archive も復号され得る (公開鍵化 age は v2)。
R2 token は既存 archive を消せる → 月次棚卸しで最新 complete archive + meta を運営 Mac ローカル (iCloud 外) へ `--verify` 後に二次コピー (R2 全損時の復旧点は最新二次コピー・最大 1 か月後退)。

#### 16.6.2 復元 (v1 = 空の隔離 DB のみ)

`node scripts/kv-restore.mjs --file <enc> --target-url <REST URL> --target-name <drill|replacement-YYYYMMDD> [--prefix …] [--apply]`
(token は env `KV_RESTORE_TARGET_TOKEN`・`--apply` 無しは dry-run・`--check` は省略しても必ず実行)。

- 前提: 復元先は **DBSIZE=0** (namespace 空ではなく DB 全体が空)・archive の source と同一 host は**拒否**・`KV_BACKUP_REST_URL` と同 host も拒否・
  app/worker が接続していない (復元中〜比較完了まで他の接続を作らない)。`--force`/resume は無い。
- 順序: 復号 → GCM tag 検証 (private staging・検証前の平文は使わない) → gunzip → 構造検証 → `--check` (archive) → 復元集合 (prefix・期限切れ除外) → `--check` (復元集合) →
  **preflight 全件** (型・`{b:…}` binary 0 件・EVAL 符号化後 ≤ 3MB・member ≤ 10,000・期限) → key ごと Lua「不在なら install + PEXPIRE」→ readback 全比較 (bytes/順序/集合/score・TTL ±5s) →
  `--check` (target) → `restore-report-<target-name>-<UTC ts>.json` (`os.tmpdir()` 内の専用 0700 ディレクトリ・ファイル 0600・途中失敗でも書く・同名は上書きしない) → R2 `audits/` へ手動 PUT。
  出力先は `--report /private/path/report.json` で指定可（親ディレクトリは事前作成・git checkout 内は拒否）。stdout に保存パスを表示する。
- 結果分類: applied / exists / lua_error / timeout_verified_match (内容一致を確認・自分の書込とは断定しない) / timeout_unverified / expired_skipped / expired_during_verify / mismatch。
- 途中失敗 (プロセス終了・lua_error・timeout_unverified) は **resume せず、その DB を破棄して新しい空 DB でやり直す**。
- `--check` は存在ではなく identity と値を見る (product↔全 grant の content revision・stock↔reservation 集計 (完全集合のみ・不完全は unverifiable)・job⇄恒久 index 双方向・
  active↔job identity + submission・settled USDC intent → `payment:claimed` 値 `r:store:<salt>`・purchase record・grant・lib score・lib⇄own)。
  違反は `quarantine_candidates` (自動修正なし)。**graph 違反ゼロでもオンチェーン突合済みではない**。

訓練: 無料プランでは drill 専用 DB を作れないため、dev DB (`.env.local`) を使う。手順 = 全キーのコピー取得 → `FLUSHDB` (運営者が実行) → `--apply` → mismatch 0・`--check` 違反 0 を確認 → `FLUSHDB` → コピーを戻す。初回 9/16 完了。
月次棚卸しで最新 archive を 1Password の鍵で `--verify`。

#### 16.6.3 release gate (replacement DB を本番へ向ける前)

writer/worker を flag OFF のまま 55 秒以上待つ → レポートの `uncertain`・`quarantine_candidates`・**最終 capture〜障害/再開の欠落区間**の未解決支払/送信を
canonical 決済・LicenseMinted・paymentKeyOf・receipt・replacement nonce で突合 → 二人目 (user) が確認 → Released。reservation の held は年齢や lease 切れで解放しない。
本番 DB の一部 key を旧値 CAS で差し替える in-place 修復は v1 の範囲外 (下記の既存手順が引き続き適用・ツールは v2)。

**archive に入らない記録** ([docs/KV_KEYS.md](./KV_KEYS.md) の backup が `×` の行) は、復元した DB には無い。下の順で扱い、
Released は 3 の確認が終わったときに宣言する。

1. **古い版を止める**: 旧 DB を向く版 (固有の URL で開ける以前のデプロイを含む) と、Vercel の cron・GitHub Actions の定期処理を止める。
   実行中の処理が終わり、旧 DB に新しい書き込みが入らないことを確かめてから、2 へ進む。止める前に写したものは使わず、写し直す。
2. **隔離したまま戻す**: 3 の確認が終わるまで、本番のアプリと定期処理を replacement DB につながない (flag を外しても、書き込みの
   全部は止まらない)。元の記録と突き合わせてから書き、推測で埋めない。旧 DB が読める種類は、関連する鍵をまとめてそのまま写す。
   読めないときは、種類ごとに次のとおり。

   | 記録 | 鍵 | 旧 DB が読めないとき |
   |---|---|---|
   | @handle とお店 | `handle:*`・`wallet:handles:*`・`shop:live:*`・`shops:*` | 運営が持つ控えと、持ち主のウォレットの署名で確かめた申告から、1 件ずつ戻す。確かめられない handle は名前を控える |
   | API の掲載 | `x402:resource:*`・`x402:merchant:*`・`x402:resources:*`・`x402:hidden-url:*`・`x402:bazaar:*`・`x402:fpverify:*` | 掲載 ID・掲載者・受取先・URL・公開か非公開か・索引を 1 組で確かめて戻す。確かめられない掲載は DB に入れず控えに残し、確かめてから入れる (非公開で入れても、再検証の cron が公開に戻すことがある) |
   | 購入した利用期限 | `csvpass:exp:*` | `payment:claimed:*` の値が確定 (`r:csvpass`) の tx について、オンチェーンの送金元・受取先・トークン・額を確かめる。期限はブロックの時刻から 24 時間で、複数あれば遅いほう。処理中 (`p:`) の値と、証拠がそろわないものは 1 件ずつ調べる |
   | 利用料の支払い済み | `fee:current:*`・`billing:paid:*`・`billing:revenue` | `billing:settled:*` (400 日) の期間・`payment:claimed:*`・オンチェーンの送金元と額を突き合わせる。`billing:settled:*` が無い・確定していない支払いもありうるので、それだけで未払いとしない。足りない分は支払いの控えで確かめる |
   | 利用量 | `meter:*`・`billing:merchants:*`・`billing:midx:*` | archive からは戻せない。中継の記録がほかに無い期間は「不明」とし、確かめるまで清算を再開しない (記録が無い期間は、画面では利用量 0 と出る) |
   | 受注 | `order:list:*`・`order:used:*`・`order:sv:*`・`order:agent*` | 戻せない。支払いはオンチェーンに残るので、お店に知らせる。厨房端末のトークン (`order:optoken:*`) は、お店に発行し直してもらう |
   | freee | `freee:*` | 連携は利用者にやり直してもらう。計上済みの印 (`freee:synced:*`) が戻せないときは、freee の側と突き合わせ、計上済みの取引の印を作り直すまで同期を再開しない |
   | 投げ銭のメッセージ・通知の購読 | `tipmsg:*`・`push:subs:*` | 戻せない。通知は登録し直してもらう |
   | 運営の集計と記録 | `csvpass:revenue`・`x402:settlement:*`・`metrics:*`・`x402:funnel:*`・`openpay:payments:log` | 戻さなくても受付は再開できる。集計は切り替えた日から数え直しになるので、その日を控える |

   rate limit・lock・ログインは戻さない。`order:used:*` のような完了の記録は lock ではないので、本体と一緒に扱う。
3. **確かめる**: 戻した件数・持ち主・受取先と、確かめられなかったものの一覧を、二人目 (user) が確かめる。
4. **止めたままにする種類を決めて build する**: 確かめられなかった種類は、受付の flag を外した版だけを公開する (`NEXT_PUBLIC_*` は build の時に
   埋め込まれるので、公開した後に外しても間に合わない)。
   - @handle・お店: `NEXT_PUBLIC_ENABLE_HANDLES` と `ENABLE_AGENT_ORDER`
   - 受注: `NEXT_PUBLIC_ENABLE_MOBILE_ORDER`・`NEXT_PUBLIC_ENABLE_ORDER_RELAY`・`ENABLE_AGENT_ORDER` を一緒に外す (`ORDER_RELAY` だけを外すと、
     支払いはできてもお店に注文が届かない)
   - API の掲載: `NEXT_PUBLIC_ENABLE_X402_FACILITATOR`。ストアの購入 (JPYC・USDC)・AI からの注文・JPYC の有料 API も止まる。
     確かめられない掲載が残るうちに受付を戻すと、同じ URL の新しい登録と重なりうるので、戻す時期は user が決める
   - CSV パス: `NEXT_PUBLIC_ENABLE_CSV_PASS`。期限を確かめてから戻す
   - 利用料: `NEXT_PUBLIC_ENABLE_USAGE_FEE` / freee: `NEXT_PUBLIC_ENABLE_FREEE_SYNC`
5. **切り替える**: 4 の版を replacement DB につないで本番にし、定期処理を戻す (`kv-backup.yml` だけは 6 で戻す)。切り替えた後の rollback も、旧 DB を向くデプロイへは戻さない。
6. **backup を新しい DB へ向ける**: 新しい DB に backup 専用の ACL user を作り、`KV_BACKUP_REST_URL`・`KV_BACKUP_REST_TOKEN` を替えてから
   `kv-backup.yml` を戻し、手で 1 回動かして、complete になることを確かめる (替え忘れても、旧 DB の backup が成功している間は監視が赤くならない)。
7. **残りを確かめ、種類ごとに受付を戻す**。flag は、公開の前に点けていたものだけを戻す。
   @handle の受付は、控えた名前を運営が押さえてから戻す (`lib/handle/normalize.ts` の `RESERVED_HANDLES` に足して deploy し、
   持ち主の記録を戻して確かめた後に外す。足した名前は公開リポの履歴に残る)。
   控えにも無い名前がありうるので、戻す時期は user が決める。

#### 16.6.4 既存の修復手順 (in-place・v2 まで手動)

商品/固定 content/terms snapshot、purchase intent/ownership/grants、stock/reservation、
obligation/registration job、各恒久 index、worker active、署名済み tx と修復監査を一緒に保存する。
同じ KV 内の別 index はバックアップではない。署名済み tx は再送可能なため公開ログへ出さない。

- `needs_repair` または 10 回の不明送信通知を受けた運営は **24 時間以内に確認**し、
  **72 時間以内に修復方針と見込みを売り手へ通知**する運用案。発行失敗・終了時の購入者への通知期限と
  売り手負担の返金等は販売前に売り手の利用条件で定める。silent abandonment をしない。
- **needs_repair の見方 (2026-11-11)**: job が `needs_repair` になった回に `license.job_needs_repair` を warn する
  (Sentry rule・1 件目で通知)。`member` は発行なら paymentKey (job は `store:license:ob:<paymentKey>`)、登録なら
  `registration:<商品 ID>` (job は `store:license:registration:<商品 ID>`)。`lane: release` は、その job 自身が送った tx の
  nonce の結果が finalized で確定した (自分の送信の receipt から出た `transaction_reverted`・`mint_receipt_mismatch`・
  `registration_receipt_mismatch`、または `nonce_replaced_without_license`) と、読み取りの間に finalized の head が変わって
  いないことを確かめたうえで言えた回で、送信枠 (`store:license:worker:active`) は返してあり、止まるのはその job だけ。
  `lane: keep` で job に `submission` があるときは枠を持ったままで、後続の発行と新しい商品の登録が止まる。枠の値がその
  `member` かを確かめ、下の手順で直す。`ALERT_WEBHOOK_URL` への通知は設定したときだけ届く (任意)。
  届かなかった通知は `alertPending` が残り、後の cron で送り直す。送り直すたびに、次に試す時刻を 1 時間後へ回す。
  送信済み (status は `submitted` のまま) で 10 回目の失敗に届いた job は `license.job_submission_stalled` を 1 回だけ warn する
  (Sentry rule・1 件目で通知・`lastError` と `attempts` つき)。結果が未確定の送信なら枠は持ったまま (nonce の安全のため)。
  登録の tx が自分の送信で finalized に成功し、商品の確認 (`registration_pending`) だけが通らない job は、枠を返したうえで
  確認をやり直している。
- 修復は MFA/RBAC を備えた KV 管理画面または同等の認証済み管理端末から実施する。
  公開 repair endpoint はない。flag を停止し、55 秒以上待ち、旧レコード・操作者・理由・時刻・
  決済/発行の block/hash を独立監査ログへ退避してから、旧 raw 値一致の CAS で変更する。
  変更前後をバックアップし、二人目の確認を経て再開する。
- **due だけ消失**: 恒久 obligation/registration index と原本を維持し cron の paged rebuild を使う。
  **原本消失**: バックアップから同じ tuple を復元し、canonical 決済・LicenseMinted・paymentKeyOf と突合。
  termsHash だけでは失った条件本文を復元できない。バックアップの隙間は不明として隔離し、在庫を戻さない。
- 不明送信は status=submitted、元の serializedTransaction/hash/nonce/signer と active を維持して再開。
  結果未確定の active を消したり、別 recipient/contract/paymentKey へ付替えたりしない。
  finalized nonce が進んだ replacement は消費済み key とイベントを検索する。一致しない場合は手動調査。
- finalized revert または置換済みで未消費と確定した tx を再試行する場合のみ、旧 submission を監査へ保存し、
  同じ paymentKey/payer/定義の job を retryable に戻す。nonce が未解決なら署名を捨てない。
  paymentKey が消費済みなら再 mint しない。バックアップ復元後も receipt から minted/registered を再確認する。
- 修復した job (`retryable`・`submitted` のどちらに戻す場合も) をすぐ再開させるときは、job の `nextAttemptAt` を現在時刻 (ミリ秒) にし、
  `store:license:due` にも同じ時刻の score で member を入れる (通知が届いた `needs_repair` の job は due から外れている。
  残っている場合は通知を送り直す時刻が入っていて、index の作り直しは既にある score を書き換えない)。

### 16.7 permissionless forwarder の例外

`Eip3009Forwarder.settle` は permissionless で、サーバーの stock admission を知らない。
買い手は sold_out で拒否された署名済み authorization も直接送信できる。off-chain stock CAS が
すべてのオンチェーン支払いを防ぐとは説明しない。期限前の hold はローカル失敗だけでは解放しない。

在庫予約のない直接支払いを発見したら、canonical の支払 tuple・nonce・block/hash、売り手受領を確認し、
通常の在庫や義務へ強制挿入せず例外として監査する。cap 超過の mint・別定義での代替発行は行わない。
運営は上記期限で売り手へ連絡し、売り手の条件に従う別送金の返金その他の救済と通知を調整する。
OpenPay が第三者の売上を預かったり、原決済を取り消したりする処理ではない。

worker が検出した破損ジョブは `store:license:repair:quarantine` の `mint:<paymentKey>` /
`registration:<productId>` に残し、due の先頭を占有させない。原本の修復・監査後にこの marker を除去し、
恒久 index から due を再構築する。active が指すジョブの破損は nonce 不明なので、送信枠を勝手に解放しない。


### 16.8 外部サービスの利用ライセンス gate（SDK 0.10.0）

ライセンス gate に必要な環境変数は `LICENSE_PRODUCT_ID` と `LICENSE_SESSION_SECRET` の二つ。
都度課金 gate には `MY_RESOURCE_ID` と `EXPECTED_RECIPIENT` も必要。
`LICENSE_SESSION_SECRET` はサーバー限定のランダムな 32 bytes 以上の鍵素材（例: 32 bytes を hex 化）とし、全 worker で共通にする。
`session.origin` と従量 API の URL は組み込むサービスの URL に置き換える。Polygon/Amoy の RPC は省略可。
0.10.0 はこの変更では publish しない。導入時は公開状況を確認する。
都度課金の MY_RESOURCE_ID と EXPECTED_RECIPIENT は自分の管理画面・設定から取得し、discovery 応答から設定しない。

```js
import { createLicenseGate, createJpycGate } from 'openpay-x402-sdk';

const entry = createLicenseGate({
  product: process.env.LICENSE_PRODUCT_ID,
  session: {
    secret: process.env.LICENSE_SESSION_SECRET,
    origin: 'https://service.example',
  },
});
await entry.ready();
const usage = createJpycGate({
  resourceUrl: 'https://service.example/api/paid',
  resourceId: process.env.MY_RESOURCE_ID,
  expectedRecipient: process.env.EXPECTED_RECIPIENT,
});
```

商品 descriptor の取得元 `origin` は既定 `https://open-pay.jp`（変更時も HTTPS のみ・redirect 不可）。
最初の challenge/verify または ready で取得し、gate の生存期間中は chainId/contract/tokenId を固定する。
`check()` は同期のままなので、別 worker が発行した token を受ける worker も起動時に ready を待つ。
初期化前の check は `not_ready`、取得失敗はエラーで、アクセス許可には変えない。
NFT 保有は署名検証後に RPC で確認する。Verify は本人認証ではなく、発行待ちでも購入権利は存在し得る。
短命セッションの有効期間中に譲渡/burn されても check 単独では再照会しない。
全 worker で利用する nonceStore は atomic consume と TTL を実装し、詳細は SDK README の説明に従う。


### 16.9 保護配布 signed delivery ticket（PR B 草案・既定 OFF）

§16.8 の `LICENSE_SESSION_SECRET` を共有する gate とは**別プロトコル**。
OpenPay だけが Ed25519 seed を持ち、売り手は JWKS の公開鍵で 60 秒の bearer ticket を検証する。
本文 text/URL は既存の OpenPay ストアに残り、外部ファイルのバイト列は売り手のホストで配布する。
署名鍵・認可・公開文言は merge 前に user がレビューし、SDK/テンプレート/UI の後続 PR と
private R2 の E2E が完了するまで点灯しない。本節は env/deploy 実施の承認を意味しない。

1. 鍵を手元で生成する。32 bytes の seed (64 bytes の展開秘密鍵ではない) を用い、チャットへ貼らない。

   ```sh
   node -e "console.log('0x'+require('crypto').randomBytes(32).toString('hex'))"
   ```

2. env は `ENABLE_STORE_DELIVERY_TICKET`、`NEXT_PUBLIC_ENABLE_STORE_DELIVERY_TICKET`、
   `STORE_DELIVERY_SIGNING_KEYS` の 3 つ。server/UI は各 Creator Store 親 flag との AND・既定 OFF。
   seed CSV は trim 後の各要素が小文字 `0x` + 64 hex・最大 8 鍵。空要素、末尾カンマ、重複、
   不正な要素があれば全体無効。server flag OFF/未設定時は JWKS と発行 route が 404。
   flag ON・署名鍵不正は JWKS 404、認可済みで配布可能な商品の発行だけ 503。通常 content は維持。

3. `https://open-pay.jp/.well-known/openpay-delivery-keys.json` の到達性を確認する。
   公開 `{kty,crv,x,kid,use,alg}` のみで `d`/seed が無いこと、
   `Cache-Control: public, max-age=60, s-maxage=300` (stale-while-revalidate なし) と
   `Content-Type: application/json` を確認する。`kid` は RFC 7638 の完全 thumbprint。

4. 通常 rotation は **`old,new` → 15 分以上待つ → `new,old` → 15 分以上 + ticket TTL 60 秒待つ → `new`**。
   先頭で署名し、全鍵を公開する。先に新鍵を公開してから署名を切り替える。
   JWKS CDN 300 秒 + 後続 SDK cache 300 秒と伝播時間を見込み、温まった CDN/検証側 cache でも
   新旧 ticket を検証する。後続 SDK は upstream Age を反映し、stale を無期限に使わない。

5. 緊急失効は **CDN purge と検証側 refresh/拒否設定**が必要。
   漏洩 seed は公開鍵が cache で信頼される間、新しい ticket を繰り返し署名できるため、
   60 秒 TTL だけで侵害期間は制限できない。OpenPay の発行 OFF は攻撃者の署名を止めない。
   verifier に `keys` を直接渡す設定は自動更新されない。各売り手が差し替え/失効処置を実施する。
   既発行 ticket と取得済みファイルを即時回収できるとは説明しない。

配布先は安定した HTTPS gate を設定する。query の再シリアライズで署名が壊れる presigned URL は
設定しない。audience は URL.origin、ファイルは信頼済み `(product, rev)` マップから選ぶ。
`protectedDelivery` は売り手が設定したという真偽であり、防御の監査・可用性保証を意味しない。
`sub` は発行時セッションの wallet の主張で、提示者がその wallet 本人である証明ではない。
購入歴のない holder の wallet も配布先へ渡る。ticket は暗号化されず、内容は読める。

発行 GET は SIWE が必要。`Sec-Fetch-Site` は `same-origin` と `none` (ブックマーク・URL の直打ち) だけを許可し、
`same-site` (サブドメイン)・`cross-site` は 403 (`lib/net/crossOriginWrite.ts` の `isSameOriginGet`)。ヘッダ欠落時は
`Origin` があれば完全一致を要求し、どちらも無い agent は許可する。
発行結果を描画時に取得/prefetch/cache しない。302/JSON は private, no-store / no-referrer / Vary: Cookie。
Location、JSON の url/ticket、例外、breadcrumb、売り手/CDN のアクセスログを秘匿対象として確認する。
no-referrer は既存ログやブラウザ履歴を消さない。相対発行 href のみを content cache に保持する。
license flag ON の hosted id は、明示 revision>1 (license grant/holder は revision 1 固定) を除き
delivery 専用 RPC lease (上限 8) に保守的に admission する。補助 20/address/分 counter の障害のみ fail-open、
lease の取得不能は RPC 開始前に 503。content route の既存 admission は変更しない。

共有 vector は `tests/fixtures/delivery-ticket.v1.json` (TEST-ONLY seed・本番利用禁止)。
header/payload の encoded segment 上限は 1,024/4,096 文字、署名は 64 bytes (86 文字)。
実測 ticket は 570 bytes。512 文字の配布先への追加後サイズは、path の例で 1,090 bytes、
query の percent encoding を含む例は fixture の measurements を参照する (配布先 512 文字制限は
最終 Location の上限ではない)。
後続 SDK の refresh/cache・独立 runtime/Worker の実機検証は PR C の受入条件とする。


### 16.10 Hosted 商品の運営 takedown

`POST /api/admin/store/products/[id]/takedown` は、SIWE ログイン済みかつ既存の
`ADMIN_WALLETS` に含まれる運営 wallet 専用。空の許可リストは全拒否する。
ストアの公開 flag が OFF でも実行できる。対象の商品 ID・権利者申告を運営側で確認し、
同じ OpenPay origin にログインしたブラウザの DevTools で実行する（cookie・秘密鍵はコピーしない）。

**画面から止める (2026-11-25 から)**: `/ja/admin/store` で運営の wallet でサインインし、店のページの URL か `@名前` を
入れて「商品を表示」→ 商品を選ぶ →「選んだ N 件の販売を止める」→ 確かめて「止める」。同じ API を 1 件ずつ呼び、結果を出す。
公開の一覧 (`/api/store/listings`・Store の新しい 200 件) に出ている商品だけが出るので、出ない商品 (古い商品・Store の
flag が OFF のとき等) は下の DevTools の手順で止める。止めた商品が公開の一覧から消えるまで数分かかる (一覧のキャッシュ)。

```js
const productId = 'h_対象商品の32桁hex'; // 対象 ID に置換
const response = await fetch(`/api/admin/store/products/${encodeURIComponent(productId)}/takedown`, {
  method: 'POST',
  credentials: 'same-origin',
  headers: { 'Content-Type': 'application/json' },
});
console.log(response.status, await response.json());
```

- `200 { ok: true, id, alreadyPurged, contentRevision }`: 販売停止・配信停止と全 revision の本文削除が完了。
  再実行も成功し、完了済みなら `alreadyPurged: true`。商品・owner index・購入権・レシート・intent は保持する。
- `409 conflict`: 並行編集を検出し削除していない。同じリクエストを再実行する。
  `503 storage_unavailable`: 完了未確認。KV の状態を確認して再実行する。
  `401` は再ログイン、`403` は運営 wallet と origin、`415` は JSON ヘッダ、`400/404` は対象 ID を確認。
  `429` は `Retry-After: 60` に従う。
- 実行後は運営ログの `admin.store.takedown`（wallet・productId・contentRevision・alreadyPurged・at）と
  Store 非掲載を確認する。監査用 KV レコードの既存パターンはなく、この操作は `warn` の構造化ログと
  既存 Sentry 連携の `event:admin.store.takedown` タグ付きイベントに記録する。
- 既購入者の購入権は維持し、ライブラリからの本文取得は提供終了となる。再支払いを案内しない。
  seller は販売再開できない。復元 API はないため、本文削除を取り消す操作として販売 flag を上げない。
  この操作は送信済み on-chain 決済の取消・返金、NFT の burn、外部配布先や既取得コピーの削除は行わない。
  進行中決済と救済は §16.2 の 4 ④（content purge × pending intent）の既存手順に従う。
- タイトル・説明・画像などの商品メタデータは KV に残る。購入時のメタデータは購入者のライブラリに、
  現在の商品情報は出品者管理画面に残る。登録済み license NFT のタイトル・説明・画像は
  metadata API / marketplace で公開され得る。出品者単位の ban ではなく、別 ID での再出品も防がない。
  画像などの公開情報の削除や再出品への対処が必要な場合は、別途対応する。

### 16.11 AI 向けのお店の検索の掲載を運営が外す (外部の監査 M-05・2026-11-30)

AI 向けのお店の検索 (`/api/shops`・`/api/shops/find`・`/api/paid/jpyc-shops/search`) の掲載の枠 `shops:agent-index` は
上限 500 件。無料の SIWE で handle を作れるので、枠を埋められると新しいお店が掲載できなくなる (`listing: 'index_full'`)。
運営は枠を見て、選んだお店の掲載を外せる。**外しても、お店のページ (`/@handle`)・注文・チップは止まらない** (止まるのは
検索への表示だけ)。設計は `plans/m05-shop-delist.md` (ローカル)。

- **外すと**: 枠と検索用の summary から消し、印 (`shops:agent-delisted`: handle → 外したときの持ち主) と記録
  (`shops:agent-delisted:meta`: いつ・誰が・理由・メモ) を付ける。summary は写し (`shops:agent-delisted:summary:{handle}`) を
  取っておく (取り消しで、そのまま戻すため)。写しは、外されている間に店主が掲載をやめて保存したとき・handle を手放した
  ときにも消える (プライバシーポリシー 3-2 の「解除時には summary を保持しない」を守る)。印は残る。同じお店を 2 回外すと
  (2 回目は `marked`)、1 回目の写しが残る (戻すと 1 回目に外す前の状態に戻る)。印の持ち主が今の持ち主と同じ間は、
  店主が保存し直しても枠に戻らない (保存そのものは成功し、応答に `listing: 'delisted'` が付く)。同じ持ち主が handle を消して同じ名前を取り直しても
  戻らない。**別の名前・別のウォレットで作り直されたものは止まらない** (無料の SIWE なので、どの単位の印でも同じ)。
  埋め直しが続くときは、入口の制限を別に決める。
- **戻すと**: 印と記録を消す。**外したときから record が変わっていない** (店主が保存し直していない) お店は、外したときに
  取っておいた検索用の summary の写しで、その場で枠の先頭に戻す (外す前と同じ状態・`relisted`)。満杯なら戻さず、印もそのまま
  (`index_full`)。外した後に店主が保存し直した・掲載をやめた・handle が別の人に渡った・record が無い・写しが無い (枠に
  居ないお店を初めて外した `marked` のとき・満杯で未掲載だったとき) ときは、印だけを消す (`unmarked`)。そのお店は、店主が
  次に保存したときに、枠に空きがあれば今の形で検索に戻る (summary を作り直さない: 作り直すと店主の保存と違う形になりうるため)。handle が別の人に渡っていたら、今の持ち主のお店には触れない。
- **画面から (2026-11-30 から)**: `/ja/admin/shops` で運営の wallet でサインインし、「一覧を読む」。枠の使用数 (満杯は赤) と
  掲載中・外した掲載が出る。外す = 絞り込み (`@名前` か店名) →「表示中の n 件を選ぶ」か行を選ぶ → 理由・メモ →
  「選んだ n 件の掲載を外す」→ 確かめ (件数と先頭 10 件の handle) →「外す」。戻す = 外した掲載の欄で選ぶ →「選んだ n 件を
  戻す」→ 確かめ →「戻す」。どちらも 25 件ずつ順に送り、401・403・429・応答が分からない (503・読めない応答・通信の切断)・
  断られた (400・413・415) で残りを送らずに止める (送り直さない)。断られた回と残りは「処理していません」、それ以外の
  分からない回は「確かめられず」。終わったら一覧を読み直し、選択は一覧に残っている行だけになる。401・403 で止めたときは
  読み直さず、送る前の一覧と選択を捨てる (サインインし直してから「一覧を読む」)。
  結果の欄に種類ごとの件数と、戻らなかった (か分からない) お店の handle が出る。持ち主のアドレスとメモは画面にだけ出し、
  console には出さない。「今も掲載中の欄にあります」の行は、別の持ち主の古い印か、古い版 (Threshold の前) を経由して
  戻った掲載。外すなら掲載中の欄から外し直す。
- **本番で最初に使う順**: ① dev の Upstash に向けた環境で、書く EVAL (外す・戻す) と 25 件 × 約 250 KiB の record の時間を
  確かめる ② deploy → Skew Protection Threshold をその deploy に ③ 本番で「一覧を読む」だけ ④ 自社のお店 1 件を外す →
  最大 90 秒ほどを目安に、公開の検索から消えたことを確かめる → 戻す (`relisted`) ⑤ 第三者のお店を外すのは、プライバシーポリシー 3-2 の改定
  (外した掲載の印・記録・summary の写しを持つこと・2026-12-01 施行) が本番に出てから。
- 運営の API (どれも SIWE の EOA の署名 + `ADMIN_WALLETS`・公開の flag は見ない・応答は `private, no-store`):
  - `GET /api/admin/shops` → `{ ok, max, count, listed: [{ handle, name, itemCount, minPrice, maxPrice, updatedAt }],
    delisted: [{ handle, owner, at, by, reason, note, currentlyListed }] }`。`count` は枠の list の長さそのまま。`name: null` は
    summary が無い (検索には出ないが枠は使っている)。`currentlyListed: true` の印は、別の持ち主が取った handle の古い印か、古い版 (Threshold の前) を経由して掲載に戻ったもの (外すなら掲載中の欄から外し直す。戻したときの結果は、持ち主と保存の有無で `unmarked` にも `relisted` にもなる)。
    掲載中の行に持ち主は出ない (handle の record を読まない: 大きい record で埋められても一覧が読めるように)。
  - `POST /api/admin/shops/delist` `{ handles: [...] (1〜25 件), reason: 'flood' | 'content' | 'other', note?: 120 字まで }`
    → `results: [{ handle, result: 'delisted' | 'marked' | 'slot_freed' | 'not_found' }]`。`marked` = 枠に居なかった・印だけ。
    `slot_freed` = record が無い・壊れている (印は付けられない)・枠だけ空けた。
  - `POST /api/admin/shops/relist` `{ handles: [...] (1〜25 件) }` → `results: [{ handle, result: 'relisted' | 'index_full' |
    'unmarked' | 'not_marked' }]`。
  - 1 回 25 件まで (外す・戻す処理は record を 1 件ずつ読むので、大きい record で埋められても 1 回の処理を重くしない)。500 件は
    25 件ずつ 20 回 (回数制限 30 回 / 60 秒の内)。
  - エラー: `401` は再サインイン・`403` は運営の wallet・EOA の署名・origin・`400` は本文 (`invalid_handles`・
    `invalid_reason`・`invalid_note`)・`413`・`415`・`429` は `Retry-After: 60`・`503 storage_unavailable` は外れたか
    分からない。**同じ内容をそのまま送り直さず、一覧を読み直して選び直す**: 外す (delist) なら、まだ掲載中に残っているものを
    選び直す (その間に handle が別の人に渡っていると、別の人のお店を外しうるため)。戻す (relist) なら、外した掲載の欄に
    残っている印を選び直す。
- 画面が使えないときは、`/admin/store` と同じく、同じ origin にサインインしたブラウザの DevTools で実行する
  (cookie・秘密鍵はコピーしない):

```js
// 一覧 (枠の使用数と掲載中・外した掲載)。console には持ち主のアドレスとメモを出さない (ブラウザの Sentry が console を
// 拾いうるため)。持ち主やメモを見るときは list.delisted を console に出さず、変数のまま DevTools で開く。
const list = await (await fetch('/api/admin/shops', { credentials: 'same-origin' })).json();
console.log(list.count, '/', list.max, list.listed.slice(0, 20).map((s) => [s.handle, s.name]),
  list.delisted.slice(0, 20).map((d) => [d.handle, d.reason, d.currentlyListed]));
// 外す (25 件ずつ)
const handles = ['spam1', 'spam2']; // 対象の handle に置換
const res = await fetch('/api/admin/shops/delist', {
  method: 'POST',
  credentials: 'same-origin',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ handles, reason: 'flood', note: '11/30 の一斉の作成' }),
});
console.log(res.status, await res.json());
```

戻すときは、外す例と別に実行する (同じ欄に貼ると、外した直後に戻してしまう):

```js
// 戻す (25 件ずつ・外した掲載の欄の handle)
const back = await fetch('/api/admin/shops/relist', {
  method: 'POST',
  credentials: 'same-origin',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ handles: ['spam1'] }),
});
console.log(back.status, await back.json());
```

- **deploy の後に Skew Protection Threshold をこの deploy に設定する。** 古いデプロイ (印を読まない syncagent) を呼べる間は、
  外したお店の保存が枠に戻しうる (戻ったものは外し直せば消える)。

- 記録: 運営のログの `admin.shops.delist`・`admin.shops.relist` (wallet・理由・メモの有無・件数・handle の並び・at。**持ち主の
  アドレスとメモの本文は入れない** = メモに店主のアドレスなどを貼っても、ログと Sentry に残らない) と、KV の
  `shops:agent-delisted:meta` (メモの本文はここにだけ残る)。検索の結果から消えるまで最大 90 秒ほど (共有の cache: `s-maxage=30` + `stale-while-revalidate=60`)。
- 印は自動では消えない (TTL なし)。1 件 約 250 byte。数千件を超えたら、record の無い古い印をまとめて消す手段を考える。
- 外されたお店の店主には、公開を更新した直後に「公開しました」の下に出る 1 文 (応答の `listing: 'delisted'`・枠が満杯の `index_full` も同じ欄)
  のほかに通知の手段が無い (連絡先はウォレットだけ・開き直した画面と画面下の帯には出ない)。
  理由は LINE で聞かれたら答える。

### Arc testnet smoke (公開文言・flag 点灯は user 承認後)

- [ ] テスト環境を `NEXT_PUBLIC_NETWORK_ENV=testnet` + `NEXT_PUBLIC_ENABLE_USDC_ARC=1` で用意する (本番 flag は既定 OFF のまま)。
- [ ] https://faucet.circle.com で Arc testnet USDC を取得し、chain ID 5042002 に接続。
- [ ] `/create` で USDC / Arc を選ぶ。通常決済固定、cross-chain 選択なし、ガスは USDC・別トークン不要の案内を確認。
- [ ] `/pay` とレジ `/checkout` で少額の標準決済を実行。gasless URL は拒否されることを確認。
- [ ] 払い手控え・レシートに宛先と USDC 金額が正しく記録され、receipt 検出が完了することを確認 (履歴の「受取」の行は、払う人 = 受取先のときだけ・2026-11-17 から)。
- [ ] Explorer リンクが `https://explorer.testnet.arc.io/tx/<hash>` で、送金先・金額・成功状態が一致することを確認。
- [ ] Arc の ERC-20 表示は 6 decimals、native gas は 18 decimals。別チェーンへの bridge / tip / @handle / Store は本 smoke 対象外。
**実施記録 (2026-09-17・Fable)**: 上記を Arc testnet で完走。実 wagmi injected 経路 (Playwright に EIP-1193 provider を注入し、テスト鍵で `eth_sendTransaction` を署名) で `/ja/pay?…chain=arc&mode=standard` から 0.5 USDC を標準決済 → 成功画面 (Tx/ブロック/Explorer リンク) → `/ja/history` に支払い+受取の 2 行 (chainSlug=arc) → `/ja/scan` の払い手控えに「USDC / Arc Testnet」と Explorer リンク。on-chain: [tx 0x0756edde…65aa2e](https://explorer.testnet.arc.io/tx/0x0756eddee9fb890364e23e32eca9f38bd8f7f8c1dace27d171f8015c0565aa2e) status=success・block 62422950・gasUsed 48,734・20 gwei (≈0.000975 USDC)。
  ⚠️ 実測の含意: **Arc では ERC-20 USDC (`0x3600…`・6dp) の残高と native gas 残高は同一の資金** (20 → 19.499025 = 0.5 送金 + 0.000975 ガス)。顧客の USDC 残高からガスも引かれるため、金額ちょうどしか持たない顧客は失敗する (通常決済の「別途 gas」注意はガス *トークン* ではなく *残高の余裕* として案内する)。
- [ ] **点灯 (`NEXT_PUBLIC_ENABLE_USDC_ARC=1`) は開示更新と同一リリース**: LP / FAQ / 取引所ガイド / Terms・免責・特商法 / llms.txt / お知らせの Arc 文言 (draft = `plans/arc-usdc-receive.md` §6) を user 承認のうえ同じ PR に含める。


## Arc USDC チップ

- 公開文言と money-path の差分は merge 前に user がレビューする。
- 点灯は **env → merge → deploy**。本番 Vercel で既存 `NEXT_PUBLIC_ENABLE_USDC_ARC=1` を確認し、**merge 前に** `NEXT_PUBLIC_ENABLE_USDC_ARC_TIP=1` を設定する。コードと開示を同一リリースで公開する。
- 両 flag ON の testnet で #504 の EIP-1193 注入 script を使い、`/ja/tip/<address>?token=usdc&chain=arc&preset=0.5` を開く。Arc testnet (5042002)、ERC-20 USDC (6 桁)、ガスも USDC を確認する。
- 0.5 USDC を標準送信し、サンクス、払い手控え (`paymentMode:standard`、`networkFeeEquivalent` なし)、Explorer、server log 1 件 (`tip:true`、`chainSlug:arc`、`mode:standard`) を確認する。
- `/pay` の同額送金 intent を session に残して `/tip` を開き、以前の送信パネルのみでサンクス・控え・overlay が発火しないことを確認する。
- `/ja/create` のチップ preview はウォレット送信・intent 復元・ログが発火しない。Arc 選択時は cross-chain toggle がない。
- @handle を Arc のみ／Base のみ／両方で公開して開き直し、方法が一致することを確認する。flag OFF では公開済み Arc を保持し「無効中」を表示、再公開は説明付きで停止する。
- tip metadata が生成する `/og/tip?...&chain=arc` と handle OG を確認する。Arc のみでは「ガス不要」を表示しない。

**実施記録 (2026-09-17・Fable)**: 両 flag ON の `next start -p 3140` で、#504 と同じ EIP-1193 注入 script により `/ja/tip/0x…dEaD?token=usdc&chain=arc&preset=0.5|コーヒー,1` を標準モードで送信。ガス行「ウォレットで支払い」・「ガスは USDC でウォレットが別途請求」・「ガス不要」非表示を確認 → 送信 → 成功 (Explorer リンク) → `/ja/scan` の払い手控えに USDC / Arc Testnet → `/api/og/tip?…&chain=arc` 200。on-chain: [tx 0x461afb0b…22a83](https://explorer.testnet.arc.io/tx/0x461afb0bd1cd9c60276916eba110d8d191c71fa617b1ef46e623fa13d7622a83) success・block 62439996・gasUsed 48,734・Transfer 0.5 USDC → 0x…dEaD。

### 10.12 Arc forwarding

Arc (5042 / 5042002, Circle domain 26) is a destination only. CCTP V2
`depositForBurnWithHook` uses the fixed `cctp-forward` hook, permissionless
`destinationCaller=0`, and Circle submits the destination mint. No Gateway,
no automatic routing, no OpenPay fee leg. The chooser presents a five-minute,
immutable quote with the buyer-paid Circle forwarding fee (measured 2026-09-17: Circle
collects the full `maxFee`, so it is shown as the fee, not a cap) and the gross payment amount.
Both `NEXT_PUBLIC_ENABLE_USDC_ARC` and `NEXT_PUBLIC_ENABLE_USDC_ARC_CROSSCHAIN`
are required for new routes; the latter defaults OFF. Domain lookup and recovery
remain available with flags OFF. Arc tips follow the same flag (同日追記: #507 で常時 OFF にしていた
Arc チップの cross-chain も、この flag ON で他チェーン → Arc の forwarding を受ける).

Completion requires source `DepositForBurn` evidence and destination
`MessageReceived` (source domain + nonce + decoded body) bound to its own
`MintAndWithdraw`, with trusted emitters. Iris hashes are candidates only.
A confirmed burn never enters the reburn decision table. Unreadable storage
blocks new payments. `verified` records are replayed for accounting before cleanup.

**Before enabling / merging (not completed by offline fixture tests):**

- Human money-path review, including relayer key operations and disclosure draft.
- Base Sepolia → Arc testnet E2E, using
  `/pay?to=<merchant>&token=usdc&chain=arc&amount=1&mode=standard&crossChain=true`.
  Explicitly select Base Sepolia CCTP, review the total and the forwarding fee, approve + burn.
  Confirm there is no destination wallet switch, and verify Arc receipt, success
  UI, history and `bridgeFeeMax` equal to the actual submitted cap.
- Reload immediately after burn; recovery must appear without balances/options.
  Disable the flags and confirm recovery remains visible and direct payment stays
  locked. Recheck must not submit transactions after source confirmation.
- Simulate Iris outage after nonce persistence: discovery must complete. Before
  nonce persistence: show Circle response pending, never retry burn.
- Check standard-mode QR, chooser quote refresh/reconsent, timeout panel,
  pre-confirmation probe + explicit reconsent, and verified-before-cleanup reload.
- Run the build separately with flags OFF and ON. No build or funded E2E was run
  during this offline implementation.

**実施記録 (2026-09-17・Fable・Base Sepolia → Arc testnet)**: 3 flag ON の `next start -p 3140` で、
#504 と同じ EIP-1193 注入 (ウォレットは Base Sepolia 0x14a34・テスト鍵で署名) により
`/ja/pay?to=0x…dEaD&token=usdc&chain=arc&amount=1&mode=standard&crossChain=true` を開き、chooser で
Base Sepolia (CCTP V2・支払総額 1.027023 USDC = 1 + 転送手数料 0.027023) を明示選択 → approve
(0x9fa541f6…) + `depositForBurnWithHook` (0xb0fbe381…) → 宛先切替なし → `forward_pending` → Circle が
Arc で mint ([0x76cff2a1…d1c2](https://explorer.testnet.arc.io/tx/0x76cff2a1ef9fd11be83f14932f69bf3ce553b5255148267cc8f63dfbf1f5d1c2)・
block 62452924・`MintAndWithdraw` 店舗 1 USDC・feeCollected 0.027023) → `verifyForwardMint` OK → 成功画面
「CCTP V2 Fast 経由で着金しました」→ resume 記録 clear。iris は `forwardState=COMPLETE`。
実測の含意: (1) **Circle は feeExecuted = maxFee を全額徴収** → UI は「転送手数料」表示・headroom 10%。
(2) **負荷分散 RPC の view 遅延**で approve 直後の burn が allowance revert / marker nonce が row 8 に
倒れる事象 → forward 分岐は approve 後に allowance 反映を待ち、allowance revert は有界 retry (本ファイル
§10.12 の設計どおり既存 6 チェーン経路は不変)。(3) iris `/v2/messages` は未 index の tx に対して CORS
ヘッダ無しの 404 を返しブラウザ console にエラーが出るが、poll は catch して継続 (無害)。
**reload 回復 (同日)**: 別の支払いで burn (0x4b3a253c…) broadcast の 1.5 秒後に reload → 回復パネル
「Circle の応答待ちです。nonce 未取得のため宛先探索はまだできません」+ 送信元 tx リンク・直接支払いボタンは
非表示 (ロック) → 「再確認」1 回で iris から nonce 取得 → Arc の mint
([0x5274f28d…63ad](https://explorer.testnet.arc.io/tx/0x5274f28d00a92bc46b9e1ec8966b7a0af1464ddba7bdffb38166b8c2373963ad)・
block 62454204・店舗 1 USDC・feeCollected 0.023512) を検証 → 成功 → resume 記録 clear。

**チップへの forwarding (同日・#507 の常時 OFF 解除後)**: `/ja/tip/0x…dEaD?token=usdc&chain=arc&preset=1` を
Base Sepolia のウォレットで開き、chooser で Base Sepolia (支払総額 1.026375 USDC) → approve + burn (0xaa1a0bc8…)
→ Circle が Arc で mint ([0x6dee63cb…5eb6](https://explorer.testnet.arc.io/tx/0x6dee63cba105992553103e63e78e7e9fcca6aea7203d1bd4454aefc2610f5eb6)・
block 62466966・クリエイター 1 USDC・feeCollected 0.026375) → 検証 → 成功・resume clear。

**Rescue runbook:**

1. Preserve the saved quote, gross marker, source receipt, nonce and scan cursor.
   Investigate `amount_above_max`, `insufficient_fee` and
   `insufficient_allowance_available`; these are delays, not payment completion.
2. If nonce is missing, poll Iris with the source burn hash. Without a nonce,
   destination discovery is unavailable; never infer non-payment or reburn.
3. For pending/expired attestation, try Circle's
   `POST /v2/reattest/{nonce}`, then poll `/v2/messages/{sourceDomain}?nonce=...`
   again. If still unavailable, contact Circle with burn hash, source domain,
   nonce and delay reason. Do not declare re-attestation impossible.
4. Use `node scripts/arc-forward-rescue.mjs --help` (Node >=22.18). Supply the
   original source token, merchant, invoice amount, gross, maxFee and Arc
   `--from-block` cursor. The default is read-only and scans by nonce **first**.
   A verified mint needs no transaction. A mismatched delivered nonce requires
   investigation, not another submission.
5. Only after operator review, rerun with `--send`. The existing
   `MAINNET_RELAYER_PRIVATE_KEY` is loaded only then. **運用方針 (2026-09-17 user 裁定)**: 手動の
   保険であり自動化しない。Arc に USDC を事前に置かず、事故時に relayer アドレスへ 1 USDC 程度を
   入金してから送る (負担は Arc のガス ≈0.001 USDC のみ。mint される USDC は買い手の burn 資金で、
   OpenPay の肩代わりはない)。never put this key in NEXT_PUBLIC env or logs. The script
   sends `receiveMessage` and uses the same on-chain verifier as the app.
   A Circle/rescue race may revert the rescue; re-run read-only discovery.
6. Buyer selects Recheck to discover/adopt the verified mint and finish accounting.

**点灯記録**: 2026-09-17 user が本番 Vercel に `NEXT_PUBLIC_ENABLE_USDC_ARC_CROSSCHAIN=1` を設定して redeploy。開示同期は同日の点灯 PR (LP faqA2 / QR・pay の Arc 文言 / Terms 第 5 条 (3)・特商法 / llms.txt / お知らせ)。

**Kill switch:** turn `NEXT_PUBLIC_ENABLE_USDC_ARC_CROSSCHAIN` OFF and redeploy
(the public env is compiled into the client). This disables new quotes/routes,
not recovery. Do not delete resume records or instruct buyers to start another
payment while a burn is unresolved. Keep the Arc RPC accessible during recovery.

Disclosure draft for activation: Arc accepts explicitly selected USDC payments
from supported source chains via Circle forwarding; the buyer adds a variable
forwarding fee (collected in full by Circle), OpenPay collects none, and Arc is never a source. Synchronize
LP/FAQ, Terms/disclaimer, `public/llms.txt` and news with human approval before
activation. Do not publish a fixed “approximately 0.03 USDC” fee: captured mainnet
quotes on 2026-09-17 were approximately 0.098 USDC for a 1-USDC invoice.

### 10.13 Gateway recovery (X12)

Keep `NEXT_PUBLIC_ENABLE_GATEWAY_CROSS_CHAIN` OFF until every destination RPC
passes this read-only smoke: fetch `finalized`, call
`isTransferSpecHashUsed(bytes32)` with EIP-1898
`{blockHash, requireCanonical: true}`, and re-read that numbered block to confirm
its hash. Test a noncanonical hash is rejected. On Arbitrum, require
`l1BlockNumber` on finalized, latest and historical blocks; contract expiry uses
that L1 height, while receipts/logs use L2 numbers. Missing support must stay
locked; never substitute latest, safe or a confirmation count. Record results
for each production endpoint before enabling. Offline fixtures are insufficient.

For response loss (`requestSentAt` without an attestation), AttestationSet or
unsupported bytes, recovery intentionally stays locked. Preserve all raw
attestations, attempt specs/salts, request markers, observations and transaction
hashes locally. Do not clear storage, change the amount to evade the lock, or
request another signature. Escalate to support/Circle with chain/domain,
transferSpecHash, transferId if present and request time; never send wallet keys
or keystores. Obtain the original single attestation or a reviewed recovery fix;
balance alone is not evidence of non-payment.

An own successful receipt reports success immediately, but the same
payer/recipient/amount stays locked until finality. If it becomes finalized
expired-unused, investigate the reorg and reconcile accounting before another
payment. Hashless receipts remain valid; automatic backfill uses known validity
bounds and backs off on RPC failures. Legacy records without a lower bound need
manual transaction lookup. Settled receipts must never re-enter the invoice scan.

## §17 お店がガス代を肩代わりして送る go-live SOP

内部名「お店の端末で送る」(計画 plans/store-gas-wallet.md・開示の SOT は lib/disclosedStoreGasWallet.ts)。お客様は既存の
Eip3009Forwarder 宛てに「請求額 + 1 wei」へ署名し、店主の端末のガス用ウォレット (POL・KAIA・AVAX) が `forwarder.settle` を送る。
OpenPay は署名を最長 10 分受け渡すだけで、ガスを払わず送信もしない。決済QRタブの決済モードの 3 つ目で選び、レジは同じ設定を
引き継ぐ。使えるのは画面に表示する金額指定の QR だけ (印刷・保存・URL のコピー・金額なしは対象外)。

### 17.1 flag と前提
- `NEXT_PUBLIC_ENABLE_STORE_GAS_WALLET` (コードの既定 OFF)。build 時に埋め込まれるので、変えたら再デプロイ。
- `IP_HASH_SECRET` (32 byte 以上) が本番にあること。無い・短いと受け渡しは 503 で止まる (fail-closed)。
- `NEXT_PUBLIC_JPYC_FORWARDER_POLYGON`・`_KAIA`・`_AVALANCHE`・`NEXT_PUBLIC_FEE_RECEIVER_ADDRESS` が今の中継と同じ値であること (変えない)。
  Avalanche は `NEXT_PUBLIC_ENABLE_JPYC_AVALANCHE` も ON であること (OFF だと Avalanche だけ黙って対象外になる)。
- 手数料受取口 (会社 @handle) を受取先にした店では使えない (forwarder が merchant == feeReceiver で revert するため画面で止める)。
- チェーンは開示の SOT (`DISCLOSED_STORE_GAS_WALLET.chainIds`) のうち設定がそろったもの = Polygon・Kaia・Avalanche
  (2026-10-08 に Polygon で点灯し、同日 Kaia・Avalanche を追加 = 開示の merge が点灯)。チェーンを足す・外すときは SOT と
  開示の本文を同じ PR で変える (`tests/lib/storeGasWalletDisclosure.test.ts`)。点灯前の読むだけの確認 = `plans/store-pays-preflight.mjs`。
- 利用料メーター a1 (`NEXT_PUBLIC_ENABLE_USAGE_FEE`) が OFF であること (ON だと forwarder が無効になり受け渡しは unsupported_chain で止まる・本番は未提供のまま)。

### 17.2 点灯 (merge と同じ日・user 承認)
1. 開示 (Terms 第 2 条 (6)(c)・第 3 条・第 5 条 (1)(11)・特商法・免責・プライバシー・LP・llms.txt・ガイド・お知らせ) の PR を merge する。
   施行日 (LEGAL_ENTITY の 4 文書・DISCLOSED_STORE_GAS_WALLET.effectiveDate) が点灯日と同じであること。ずれたら日付を直してから merge。
2. Vercel の Production に `NEXT_PUBLIC_ENABLE_STORE_GAS_WALLET=1` を入れて再デプロイ。
3. 本番の確認 (少額・自社のウォレット):
   - 決済QRタブ → 高度な設定 → 決済モードに 3 枚目「お店がガス代を肩代わり」が出る。選ぶとガス用ウォレットのパネルが出る。
   - ガス用ウォレットを作り、使うチェーンのガス代のトークンを少額入れる (目安 POL 1〜2・KAIA 1〜2・AVAX 0.05〜0.1)。JPYC は入れない。
   - 金額 (1 JPYC 以上) を入れて「QRコードを表示する」→ 全画面に印刷・保存・コピー・URL が無い / 「この QR は画面に表示している
     間だけ使えます」が出る → 別の端末で読み取り、署名 → 「入金を確認しました」→ 確定。受取額が請求額ちょうど、お客様の支払いが
     請求額 + 1 wei であることをエクスプローラ (Polygonscan・Kaiascan・Snowtrace) で確かめる。チェーンを足したら、そのチェーンでも 1 件。
   - 金額なし (据え置き) では押せず理由が出る。レジに移ると上の 1 行が「お店がガス代を肩代わり（利用料 0 円）」になる。
4. お知らせ・LP・規約の表示を本番で確認する。

### 17.3 ロールバック
- `NEXT_PUBLIC_ENABLE_STORE_GAS_WALLET` を外して再デプロイ。決済モードの 3 枚目は出なくなり、お客様の `/checkout?…&submit=store` は
  「使えません」で止まる (通常の経路に黙って倒れない)。開示はそのまま残してよい (提供停止を告知する場合は規約の手続きで)。
- 外すと受け渡しの API (作成・署名の受け取り・状態の読み取り・tx の記録・締め切り) は 404 になる。**結論の照会
  (`POST /api/register/handoff/resolve`) だけは答え続ける** (チェーンを読むだけで資金を動かさない・flag で止めない)。
- 外した時点で進行中だった会計: 店の端末はまだ受け取っていない署名を読めなくなる (送られない)。送られなかった署名は期限
  (署名から最長 3 分) 後に無効になり、開いたままのお客様の画面は結論の照会で「お支払いは行われていません」(確定ブロックで
  期限切れ・未使用を確かめたとき) まで進む。端末が受け取り済みの署名を送った会計は「入金を確認しました」まで進む (tx の記録は
  404 で付かないが、結論の照会はチェーンから tx を探す)。受け渡しは最長 10 分で KV から消える。
- 外した後にお客様が画面を読み込み直すと「使えません」になり結論は出ない。問い合わせにはお客様のウォレットの履歴
  (または店のガス用ウォレットの送信履歴) で確かめてもらう。

### 17.4 監視
- Sentry: 受け渡し API (`/api/register/handoff*`) の 5xx・お客様画面の `storeDeviceUnavailable`。
- Upstash のコマンド数 (受け渡し 1 件あたり作成・読み取り・締め切りで数十件)。
- 店主のガス用ウォレットのガス代のトークン (POL・KAIA・AVAX) は店主の負担 (OpenPay は監視しない・画面にチェーンごとの残り回数の目安を出す)。

## §18 売上をほかのウォレットへ移す go-live SOP

内部名「売上の移動」(計画 plans/store-sales-move.md・開示の SOT は lib/disclosedSalesMove.ts)。お店が自分のウォレットで
`receiveWithAuthorization` (to = forwarder・nonce = 分割のコミットメント) に 1 回署名し、OpenPay の relayer が `forwarder.settle` を
送る (ガスは OpenPay)。送り先へ移す額・OpenPay へ利用料 2 JPYC (`relayGasFeeValue(137)` = Polygon の gas floor・移す額に上乗せ)。
route は `POST /api/relay/jpyc/move` (Polygon だけ。Amoy は `NEXT_PUBLIC_NETWORK_ENV=testnet` の配備でだけ受け付け、mainnet では 400 `unsupported_chain`)。画面は /create の「受け取った通貨を換金」の中。

### 18.1 flag と前提
- `NEXT_PUBLIC_ENABLE_SALES_MOVE` (コードの既定 OFF)。build 時に埋め込まれるので、変えたら再デプロイ。OFF の間は route が 404・
  /create のフォームと /guide/wallet の案内 (#store-wallet) は描かれない (案内は 2026-11-07 に外し、2026-12-04 に戻した・下の 18.6)。
- 既存の recover の経路がそろっていること (`NEXT_PUBLIC_ENABLE_JPYC_EIP3009`・`RELAYER_PRIVATE_KEY`・`NEXT_PUBLIC_JPYC_FORWARDER_POLYGON`・
  `NEXT_PUBLIC_FEE_RECEIVER_ADDRESS`・KV・`RELAY_MAX_GAS_COST_WEI`)。mainnet でガスの上限か KV が無いと 503 (`gas_ceiling_required`・`kv_required`)。
- 利用料は route が `relayGasFeeValue(137)` をそのまま求める (開示の定数は読まない)。解決の順は `lib/relay/forwarderConfig.ts` の
  `NEXT_PUBLIC_RELAY_GAS_FEE_JPYC_POLYGON` → Polygon の per-chain 既定 (今は無い) → `NEXT_PUBLIC_RELAY_GAS_FEE_JPYC` → 2 JPYC
  (`tests/lib/salesMoveDisclosure.test.ts` が順と、上書きで開示とずれることを固定する)。問題になるのは、この順で解決した
  実効値 (`relayGasFeeValue(137)`) が開示の `DISCLOSED_SALES_MOVE.feeJpyc` と違うとき (開示より多い・少ない利用料を求める)。
  上書きが 1 つ違うだけではずれないこともある (例: Polygon の上書きが 2 なら、global の上書きが 3 でも実効値は 2)。それでも
  18.2 の 0. では、どちらの上書きも未設定か開示と同じであることを求める (後で Polygon の上書きを外したときに global が効き出すのを
  先に防ぐ・実効値だけを見るより厳しい運用の決まり)。
  ⚠️ `feeDisclosureDivergence` はこの route では動かない (既存の `/api/relay/jpyc` の module の読み込みのときに warn するだけで、
  徴収も止めない)。だから点灯の前に下の 18.2 の 0. で確かめる。利用料を変えるなら開示の本文と施行日を同じ PR で。
- 利用料メーター a1 (`NEXT_PUBLIC_ENABLE_USAGE_FEE`) が OFF であること (ON だと forwarder が実効 null になり 503 `relay_not_configured`)。
- P3 の確認が済んでいること: Amoy (`NEXT_PUBLIC_JPYC_FORWARDER_AMOY` 設定済み) で 1 件通す・「署名の後に再読み込み → status の照会で
  成立に復旧」を確かめる (2026-11-07 に user が 2 件で確認済み)。本番の少額 (UPBOND Wallet の署名) は、flag が OFF の間は route が
  404 で試せないので、**点灯の直後**に 18.2 の 5. で行う (2026-11-07 user 承認。UPBOND は 2026-11-06 に同じ種類の署名
  (forwarder 宛ての receiveWithAuthorization) で本番の JPYC 支払いが通っている。だめなら 18.3 で flag を外す)。

### 18.2 点灯 (merge と同じ日・user 承認)
0. 利用料の上書きの確認 (点灯の前): Vercel の Production で `NEXT_PUBLIC_RELAY_GAS_FEE_JPYC_POLYGON` と `NEXT_PUBLIC_RELAY_GAS_FEE_JPYC` が
   未設定か、開示の `DISCLOSED_SALES_MOVE.feeJpyc` (human JPYC) と同じであることを確かめる (値はこの文書・PR・チャットに書かない。
   Polygon の方が先に効く・0 や数字でない値は次の段へ倒れる)。違えば点灯しない (env を戻すか、開示を改定してから)。
1. 施行日を点灯日に確定する: `DISCLOSED_SALES_MOVE.effectiveDate`・`LEGAL_ENTITY` の `termsEffectiveDate` / `tokuteiEffectiveDate` /
   `disclaimerEffectiveDate` / `privacyEffectiveDate`・規約 第 5 条 (12) の「2026 年 11 月 7 日に新設」(ja/en)・`tests/app/legal.test.tsx` の日付の固定値。
   ずれたら直してから merge (`tests/lib/salesMoveDisclosure.test.ts` が本文の日付と SOT の一致を見る)。
2. user が Vercel の Production に `NEXT_PUBLIC_ENABLE_SALES_MOVE=1` を入れる (**再デプロイはしない**。NEXT_PUBLIC は build 時に
   埋め込まれるので、入れただけでは今の本番は変わらない)。
3. 開示 (規約 第 5 条 (12)・特商法・免責・プライバシー・LP と料金ページの 5 つの場合のカード・料金ページの行・/transparency・
   public/llms.txt・README・/guide/wallet の案内) の PR を merge する。merge で始まるデプロイが flag ON で build されるので、
   開示と機能が 1 回のデプロイで同時に出る。`e2e/prodFlags.env` にも flag の行を足す (別 PR でよい)。
4. 本番の確認 (少額・自社のウォレット):
   - /create →「受け取った通貨を換金」を開くと「売上をほかのウォレットへ移す」が出る。確認の段の「届く額」「利用料 2 JPYC」「ウォレット
     から出る合計」が合っている。
   - 署名 → 成立 → Polygonscan で、送り先に移す額ちょうど・受取口に 2 JPYC・送り元のウォレットから合計が出たこと、送り先への
     Transfer の from が forwarder であることを確かめる。支払い控えに「届く額」と「利用料」が別の行で残り、お店の履歴には入らない。
   - /guide/wallet#store-wallet に案内とリンクが出る。料金ページ・LP (5 枚のカード)・規約・特商法・免責・プライバシー・/transparency の表示を確かめる。
5. 点灯の直後に user が UPBOND Wallet から少額を自分の別のウォレットへ移す (署名が通ること・4. と同じ 3 点を Polygonscan で確かめる)。
   通らなければ 18.3 で flag を外す (/create のフォームと /guide/wallet の案内が消える・開示は残してよい)。
6. お知らせ (lib/news.ts + lib/newsIndex.ts・3 文以内) は点灯の後に別 PR (文言は user 承認)。

### 18.3 ロールバック
- `NEXT_PUBLIC_ENABLE_SALES_MOVE` を外して再デプロイ。route は 404、/create のフォームと /guide/wallet の案内は出なくなる。
  開示はそのまま残してよい (提供停止を告知する場合は規約の手続きで)。
- 外す前に送信済みの移動はオンチェーンで進む。`/api/relay/jpyc/status` は flag で止めないので照会できる (画面は出ないので、
  問い合わせには送り元のウォレットの履歴で確かめてもらう)。

### 18.4 監視
- Sentry: `relay.move.many_senders` (送り先 × chain × UTC 月で異なる送り元が 5 に届いた・決済の代わりに使われている疑い・月 1 回)・
  `relay.move.sender_record_failed`・`relay.jpyc.move.*` (gas_ceiling_required / kv_required / relay_not_configured)・
  応答の失敗は既存の `relay.jpyc.*` と同じイベント名 (route が `makeRespond('relay.jpyc')` を使う)。画面の `sales_move.sign_failed`。
- 月次メトリクスの `sales_move` (`scripts/metrics-report.mjs`)。日次予算 (500 件/チェーン) は既存の relay と共有。
- `relay.move.many_senders` が同じ送り先で続けて出たら、§7 の受容の再評価トリガ (利用条件「ご自分のウォレットの間の移動に限る」への違反の疑い)。

### 18.5 TTL の付いていない集計の key の片づけ (user・本番の KV)
プライバシーポリシーは、濫用の集計の記録を「保存期限を 100 日に設定して保存」と書いている。数の key (`…:senders`・
`relay:fee-avoid:…:count` / `…:avoided_cjpyc`) は INCR と `EXPIRE … NX` が別の命令で、EXPIRE だけが失敗すると TTL の無い key が
残りうる (そのとき `kv.incr_expire_failed` が Sentry に出る・`lib/kv.ts`)。組の key (`relay:move:…:{送り元}`) と `…:warned` は
`SET … EX … NX` で、期限は同じ命令で付く。本番の KV の操作は user が行う (値・アドレスはこの文書・PR・チャットに書かない)。
1. きっかけ: Sentry に `kv.incr_expire_failed` が出たとき、または月に 1 回。
2. Upstash のコンソール (CLI) で、TTL の無い key を探す:
   - `SCAN 0 MATCH relay:move:* COUNT 1000` と `SCAN 0 MATCH relay:fee-avoid:* COUNT 1000` を、pattern ごとに別々に回す。2 回目からは
     前の応答で返った cursor を `SCAN <cursor> MATCH … COUNT 1000` に渡し、返る cursor が 0 になるまで続ける。
   - 見つけた key ごとに `TTL <key>`。**`-1` (TTL の無い key) だけを次の片づけの対象にする** (`-2` は消えている・正の数は期限が付いて
     いるので触らない)。
3. 片づけ (`-1` の key だけ): key の中の月 (`relay:move:{YYYY-MM}:…`・`relay:fee-avoid:{YYYY-MM}:…`・UTC の月) の**翌月の 1 日
   (UTC 0 時) が「今 − 100 日」以前**なら、その月の記録はすべて 100 日より古いので `DEL <key>`。それ以外 (月の途中の記録が 100 日に
   満たないかもしれない) は `EXPIRE <key> 8640000 NX` (100 日・秒。`NX` で、その間に付いた期限を延ばさない) で期限を付ける。
   例: 2026-11-07 (UTC) なら「今 − 100 日」は 2026-07-30 なので、`2026-06` (翌月 1 日 = 07-01) は DEL、`2026-07` (翌月 1 日 = 08-01) は
   EXPIRE。


### 18.6 2026-11-07 の点灯の結果と /guide/wallet の案内
- 本番 (Polygon) で MetaMask から移せた (送り先にちょうどの額・受取口に 2 JPYC・送り先への Transfer の from が forwarder)。
- **UPBOND Wallet (WalletConnect) では署名がウォレットの中で失敗した** (2 回・ウォレットが JSON-RPC の `Internal error` を返し、画面は「移せませんでした」・サーバーには届かず送金なし)。11/06 の UPBOND の JPYC 支払い (同じ forwarder 宛ての receiveWithAuthorization) は通っていた。**マイナウォレットでも失敗した** (パスキー + Account Abstraction のウォレット)。
- そのため /guide/wallet#store-wallet (UPBOND の欄) の「ガス代が無いときは…でも移せます」の 1 文とリンクを外した (user 承認・UPBOND からも移せるように読めるため・試した範囲だけを書く)。UPBOND で通ったら戻す。
- **2026-12-04 UPBOND Wallet から移せた** (user 実機・本番 Polygon・WalletConnect): 104 JPYC → 送り先 (Saify) にちょうど 102・受取口に 2・送り先への Transfer の from が forwarder・ガスは relayer (チェーン上の記録で確認)。→ 外した 1 文とリンクを #1044 の文のまま戻した (user 承認)。UPBOND のカードの支払いの一文と使い方の補足も、同じ日に UPBOND でガス代不要の支払い (3 JPYC → お店 1・利用料 2) が通ったので戻した。
## §19 AI 出品アシスタント (運営者だけの試し) の点灯

出品文の案を Google Gemini (`gemini-4-hydrogen`・無料枠) で作る `POST /api/store/seller/listing-assistant`。使えるのは
`ADMIN_WALLETS` の運営者だけで、お金の動きには触れず、案も保存しない。env の説明は docs/ENV.md。

### 19.1 前提
- key は**課金なしの project を新しく作り**、そこで作る。課金つきの project の key だと有料枠になり、画面の注意文
  (無料枠・送った内容と作られた文は Google のサービス改善に使われる) と食い違う。
- key は Generative Language API だけに使えるよう絞る。key の値をチャット・ログ・PR に貼らない。
- `ADMIN_WALLETS` に運営者本人の wallet だけが入っている (人を足さない)。`ENABLE_CREATOR_STORE` が ON。

### 19.2 点灯
1. Vercel の Production に `GEMINI_API_KEY` (Sensitive) と `ENABLE_STORE_LISTING_ASSISTANT=1` を入れて再 deploy する
   (server の env は deploy し直すまで効かない)。
2. 試す順: メモだけ → 画像だけ → メモと画像の両方。案の文章の質はここで判断する。
3. 全体の上限は 1 日 20 回 (UTC 日・KV で数える)。KV の加算に失敗したときは通す (fail-open) ので、上限は保証ではない。

### 19.3 失敗したとき
- Vercel のログ (Sentry にも出る) の `store.listing_assistant.failed` の `code` と `upstreamStatus` を見る。本文は出ない。
  - `upstreamStatus: 400` = Google が request の field を拒んだ (構造化出力の `responseJsonSchema`・`thinkingConfig` など)。直す PR を出す。
  - `upstreamStatus: 403` = key か project の問題 (API の絞り込み・無効な key)。
  - `code: quota_exceeded` = 無料枠を使い切った (Google の日次の枠は太平洋時間の 0 時に戻る)。
  - `code: not_configured` = `GEMINI_API_KEY` が無い。

### 19.4 戻し方
- `ENABLE_STORE_LISTING_ASSISTANT` を空にして再 deploy する (route は 404・出品者の GET の `listingAssistant` は false)。
  案は保存していないので片づけは無い。key は外さなくても使われない。

## §20 画像のアップロード (運営者だけの試し)

`POST /api/images/upload` が画像 (JPEG / PNG・1 MiB まで) を受けて Vercel Blob の **public** store に置き、その URL を返す。
使うのは出品フォームの表紙・追加画像と、AI 出品アシスタントの「この画像を表紙に使う」(PR 1)、プロフのアバター・カバー・リンクの
画像 (PR 2)、レジの商品の画像と、モバイル注文の店のアイコン・カバー (PR 3B)。マイページの「アップロードした画像」
(`/{locale}/me/images`・PR 3A) で、本人が一覧を見て、使っていない画像を消せる (`GET /api/images`・`POST /api/images/delete`)。保存の形は今と同じ URL の文字列で、お金の動き (relay・settle・fee・order) と
購入の snapshot には触れない。env の説明は docs/ENV.md。

### 20.1 前提
- Vercel の Storage で Blob の store を **public** で作る (OpenPay 専用)。Preview でも試すなら store を分ける。
- store を project に **OIDC** でつなぐ (つなぐ Environment を選ぶ)。`BLOB_STORE_ID` が入る。`BLOB_READ_WRITE_TOKEN` は入れない
  (入っていたら消す: OIDC が取れないときに SDK がその長く生きる token を使う。つないだときに自動で入るかは Vercel の docs で
  確かめきれていないので、env の一覧で見る。入っていても、OIDC と `BLOB_STORE_ID` がそろっていれば SDK は OIDC を先に使う
  (@vercel/blob 2.8.2 の実体で確認))。
- `IMAGE_OWNER_KEY_SECRET` (Sensitive・32 byte 以上) を作って入れ、控えを安全な所に残す。作り方は手元で
  `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` (.env.local.example と同じ)。Sensitive は
  後から Vercel の画面で読めないので、**入れる前に**控えを取る。**回さない** (回すと同じウォレットの画像が
  別の path になり、枚数の数え方と PR 3 の一覧・削除が前の画像に届かなくなる)。値をチャット・ログ・PR に貼らない。
- `ADMIN_WALLETS` に運営者本人の wallet だけが入っている。KV (Upstash) が動いている (全体の 1 日の枠を数える。数えられないと
  アップロードは止まる = fail-closed。URL の欄は使えるので保存と決済には波及しない)。
- `IP_HASH_SECRET` (32 byte 以上) が入っている。無い・短いと IP の枠を数えられないので、アップロードは 503 `not_configured` で
  止まる (この route だけ。ほかの route は従来どおり IP の枠を飛ばして通す)。
- 本番に `DEBUG` / `NEXT_PUBLIC_DEBUG` の `blob` を入れない。入れると SDK が送り直しのときに path (`v1/<ownerKey>/…`) を
  console.debug に出す (受け入れる限界: path は公開の URL の一部で秘密ではないが、ログには残さない方針)。
- Vercel の Spend Management で通知の金額を決めて設定する (点灯の条件)。project 全体を止める設定はしない (決済まで止まる)。

### 20.2 点灯 (admin)
1. Production に `IMAGE_UPLOAD_MODE=admin` を入れて再 deploy する (server の env は deploy し直すまで効かない)。
2. 運営者の wallet で出品フォームとプロフ (作成画面の「プロフ」) に「画像を選ぶ」が出て、ほかの wallet では今の URL の欄のまま
   なことを見る (出品者の GET と @handle の持ち主の GET `/api/handle` の `imageUpload`。秘密・Blob・`IP_HASH_SECRET` のどれかが
   無いときも URL の欄のまま)。
3. 試す順: 表紙 → 追加画像 (4 枚まで・外す・「URL で指定する ›」) → AI 出品アシスタントの「この画像を表紙に使う」(押す前は
   アップロードしない)。それぞれ保存し、Store の一覧・商品ページ・OG に出ることを見る。プロフはアバター → カバー → リンクの
   画像 (行を並べ替えても選んだ行に入る) の順に入れて公開し、公開ページ (`/@handle`) に出ることを見る (アップロード中は公開の
   ボタンが止まる)。
4. 写真は JPEG、透過の PNG (ロゴ) は透けたままの PNG になることを見る。
4a. レジ (PR 3B・作成画面の「レジ」→「商品を編集」): 運営者の wallet でサインインすると、各商品と「プリセットを追加」の画像の
   URL の欄が「画像を選ぶ」になる (出すかは `/api/auth/siwe/me` の `imageUpload`・ほかの wallet とサインインの前は今の URL の
   欄のまま。「サインインすると画像をアップロードできます」の 1 行は `all` の段階だけ (`/me` の `imageUploadOpen`)・admin では出ない)。試す順: 既存の商品に画像を入れる →
   「プリセットを追加」で画像つきの商品を足す (送っている間は「追加」が止まる) → 並べ替え・外す・「URL で指定する ›」。
   レジのタイルに出て、会計 (金額・QR・レシート) が今までと同じことを見る。商品の設定はこの端末の localStorage だけ (別の
   端末には出ない)。
4b. モバイル注文の店 (PR 3B・作成画面の「モバイル注文」→「画像（任意）」): 店舗アイコン (長辺 512) → カバー (長辺 1280) の順に
   入れ (送っている間は公開のボタンが帯の 2 つとも止まり、「編集（公開中の内容を読み込む）」も押せない)、「公開を更新」で
   `/@handle` のお店のページに出ることを見る。4a で画像を入れた商品はメニューの画像としても出る。卓上の QR は `/@handle`
   のままで、画像では変わらない。
5. 一覧と削除 (PR 3A): 運営者の wallet でサインインすると、マイページに「アップロードした画像」のカードが出る (ほかの wallet と
   サインインの前は出ない)。開くと、3 までに置いた画像が並ぶ (24 枚ずつ・「もっと見る」)。商品・プロフ・店舗で使っている画像は
   「使っている所」が出て、消そうとすると 409 で消えない (強制削除はない・販売停止やライセンスの商品も数える)。使っていない画像を
   消すと一覧から外れ、Vercel の Storage の Blob の画面からも消える。画像の欄の上限 (200 枚) の文の「アップロードした画像を開く」は
   新しいタブで一覧を開く (編集中のフォームは残る)。

### 20.3 見張る
- Vercel の Usage の Blob: 保存の量・Advanced Operations (成功したアップロード 1 回で put 1 回・list は読んだページの数。
  ふつうは 1 ページ。list は置けなかった要求 = 上限 200 枚・全体の枠・締切でも数える)・Data Transfer。
- Upstash: 1 回のアップロードで 9 コマンド前後 (セッションの読み取り・IP の分・ウォレットと IP の日・全体の日の INCR と EXPIRE NX)。
- 一覧と削除: 1 回で 7〜9 コマンド (入口 5 = IP の分の INCR と EXPIRE NX・セッションの読み取り・ウォレットの分の INCR と EXPIRE NX、
  使っている所 2〜4 = handle と商品の index の LRANGE 2・記録の MGET 0〜2)。画像の無いページと、もう無い画像の削除は入口の 5 だけ。
  Blob は一覧 1 ページで list 1 回 (Advanced Operations)・削除 1 回で head 1 回 (Simple Operations) と del 1 回 (無料)。
  枠は 1 分に一覧 IP 60 / ウォレット 30・削除 IP 20 / ウォレット 10 (KV 障害は通す)。
- ログ (Sentry にも出る) の `images.upload.failed` の `code`: `list_failed`・`list_deadline` (Blob の list・cursor を追う全体で
  5 秒の締切)・`global_count_unavailable` (KV)・`put_failed`・`put_deadline` (Blob の put・10 秒の締切)・`route_deadline`
  (要求を受けてから 15 秒の絶対の期限。関数の上限 20 秒より前に、どの段で待っていても 503 `storage_unavailable` を返す。
  list か put の最中なら `list_deadline` / `put_deadline` も続けて出る。`route_deadline` だけなら KV か本文で待っていた)。
  エラーの応答とログにアドレス・ownerKey・path・URL は出ない。成功の応答の `url` だけは公開の Blob の URL そのもの (path を含む・設計どおりの例外)。
  request の `x-vercel-oidc-token` は Sentry の event と transaction から落とす (lib/telemetryRedaction)。
- 上限: 1 ウォレット 200 枚 (Blob の list で数える)・1 日 (UTC) にウォレット 30 回・IP 60 回・全体 200 回。
- 一覧のログ `images.list.failed` の `code`: `list_failed`・`list_deadline` (list 5 秒)・`list_invalid` (Blob の応答の形が違う:
  url と path が合わない・読めない日時)・`list_cursor_invalid` (続きがあるのに cursor が無い・前と同じ・形が違う)・
  `usage_unavailable` (使っている所の KV)・`usage_unreadable` (本人の handle か商品の記録があるのに読めない)・`route_deadline`
  (15 秒・timer か単調時計の経過時間のどちらかで)。削除のログ `images.delete.failed` の `code`: `head_failed`・`head_deadline`・
  `head_invalid` (head の url がその path の URL でない)・`usage_unavailable`・`usage_unreadable`・`delete_failed`・
  `delete_deadline`・`route_deadline`。どれも 503 `storage_unavailable` で、使っている所を確かめられないときは消さない。
  `usage_unreadable` は記録を直すまで、その wallet の一覧と削除が 503 のまま (壊れた記録の画像を「使っていない」と言わない)。
- `list_failed` が毎回出るとき (アップロードが 1 回も通らない): route は SDK の例外の文を捨てるので、ログからは原因が分からない。
  次を順に見る: Production の env に `BLOB_STORE_ID` があるか・store が Production の Environment につながっているか・project の
  OIDC (Secure backend access) が有効か・store が public で作られているか。`not_configured` なら `IMAGE_OWNER_KEY_SECRET`・
  `BLOB_STORE_ID`・`IP_HASH_SECRET` のどれかが無いか短い。

### 20.4 戻し方
- `IMAGE_UPLOAD_MODE` を空 (または `off`) にして再 deploy する (route は 404・出品者の GET と @handle の持ち主の GET の
  `imageUpload` は false で、フォームとプロフは今の URL の欄に戻る。一覧と削除の API も 404 で、`/api/auth/siwe/me` は画像の 2 つの
  値を返さないので、マイページのカードも出ず、レジの商品とモバイル注文の店も今の URL の欄に戻る)。置いた画像と、それを使っている商品・プロフの欄はそのまま
  残る (消さない)。

### 20.5 通報のとき
- 画像の URL の path (`v1/<ownerKey>/…`) を Vercel の Storage の Blob の画面で探して消す。表示する側は読めない画像を隠すが、
  商品の欄には URL が残るので、その商品の表紙・追加画像の欄も外す (既存の takedown の手順と合わせる)。プロフの画像 (path の
  用途が `avatar`・`cover`・`link`) なら、その @handle のアバター・カバー・リンクの画像の欄に URL が残る (公開ページは読めない
  画像を隠す)。
- ライセンス NFT の metadata (`/api/license/metadata/[id]`) は商品の `imageUrl` を返し続けるので、欄を外すまで消した画像の URL を返す。
- ブラウザなどのキャッシュには残りうる (置くときの cacheControlMaxAge は 1 年)。
- **チップのリンクの `handle=` のアバター** (`lib/tipHandleCard.ts`・§14.9c): 写しは handle ごとに 1 時間ためている。
  アップロードした画像なら Blob を消せば、表示側は読めない画像を隠して頭文字に戻る。外の URL の画像で、@handle の記録を
  Upstash で直接直した・消したときは、運営者が**必ず** `vercel cache dangerously-delete --tag tip-handle-card:<handle> --yes`
  を実行する (`invalidate` は古い値を 1 回返してから読み直す)。しないと、1 時間を過ぎた後の最初の 1 回の表示まで (見られて
  いない handle なら何日後でも) 前のアバターが出る。持ち主が自分で保存・解放したときは自動で捨てる。
  - 他人の受取先を自分のプロフのチップの受取先にすると、その人の `/tip/<address>?handle=<自分>` に自分の選んだアバターを
    出せる (サインインして保存した記録なので、記録を直す・消す + 上のコマンドで止める。`/@<自分>` のページでも同じことは
    今もできる)。

### 20.6 `all` にする前
- アップロードした画像の一覧と削除 (PR 3A・`/me/images`) を admin で 20.2 の 5 のとおり確かめてから (上限 200 枚に届いた人が
  自分で消せる手段)。
- 規約・プライバシーポリシー・画像 URL のガイド・llms.txt の「画像を預からない」の直し (公開文言・運営者の承認) の後。
- 外した・替えた画像は、本人が消すまで公開の URL で残る (自動では消さない・運営者の裁定 2026-11-19)。

## サブドメイン運用ルール (2026-10-12)

- open-pay.jp のサブドメインには、第三者が中身を書けるホスティング (docs・blog・status・フォーラムなど) を置かない。
- サブドメインのプロジェクトを消すときは、DNS のレコードも消す (dangling DNS による乗っ取り対策)。
- 今あるサブドメイン (どちらも別の Vercel project・Cloudflare は DNS だけ (proxy しない)・保護は Standard Protection のまま):
  - `gateway.open-pay.jp` (x402-jpyc-gateway・`application/json` を固定で返す)。
  - `testnet.open-pay.jp` (openpay-testnet・2026-12-11 に追加を決定)。テストネット (Polygon Amoy) のステージング。OpenPay 本体と同じコードで、env・KV・鍵は本番と別 (本番の値を入れない・KV は新しい空の DB で、本番の KV の backup を戻さない = 古い書き方の掲載が本番の URL を指していると、再検証が本番を見に行く)。Next が返すページ・API・静的ファイルに `X-Robots-Tag: noindex, nofollow` (next.config.mjs の host の規則。Next がヘッダの前に返す path の正規化の 308 と Vercel の firewall の応答には付かないが、どちらも検索に載る本文を持たない)・再検証は自社商品とディレクトリを見に行かない (`lib/x402/reverifyScope.ts`)。robots.txt は本番と同じなので、クロールしない path (`/api/`・`/pay`・`/checkout`・`/order`・`/admin/`) では noindex も読まれない (外で URL が貼られると、本文なしで URL だけが検索に出ることはある・本番と同じ性質)。project の本番の短い `.vercel.app` の別名は、最初の deploy の後に外から開けるかを確かめ、開けるなら Vercel の Domains の設定で `testnet.open-pay.jp` へ redirect する。出品者の掲載は第三者が登録できるが、表示は本番と同じ部品 (エスケープ) で、任意の HTML・script は置けない。
    - テストネットで CDP の facilitator を使う (`X402_VANILLA_FACILITATOR=cdp`・中継の `ENABLE_X402_DUAL_RAIL` を点ける) ときは、
      同じ env の変更で `X402_BAZAAR_DISCOVERY=off` も入れる。CDP は testnet の精算も索引に載せ、掲載を消す手段が無い (精算の無い 30 日まで
      残る)。`off` なら自社の USDC 有料 API と中継の verify / settle から Bazaar の宣言を外す (`lib/x402/config.ts`)。
- 理由: セッション cookie は `SameSite=Lax` で、サブドメインは同じサイト扱いになるため、サブドメインで任意の HTML・script が動くと cookie 付きのリクエストを送られる。SIWE の CSRF 検査 (#829) と合わせた多層防御。(`__Host-` prefix によりサブドメインからの cookie 上書きは別途塞いである。§11.7)
