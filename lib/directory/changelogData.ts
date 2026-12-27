// JPYC Service Monitor / Japan Stablecoin Payment Monitor の共通 changelog データ (データのみ・2026-09-24 R9a)。
// 契約とロジック (baseline の導出・並び・delta) は serviceMonitor.ts。ここには手書きの changelog と
// baseline の固定日だけを置き、型は changelogTypes.ts から type-only で読む。

import type { ServiceChangeEvent } from './changelogTypes';

// 週次運用で追記する手書き changelog (新しいものを**末尾**に追加する — 日付昇順を保つ)。
// 掟: 事実のみ・一次ソース URL 必須級・エントリ本体 (data.ts) の変更と同一 PR で追記する。
// removed の場合は data.ts の status を 'archived' にし、ここに removed イベントを足す。
// 新規エントリは必ず 'added' イベントをここに書く (baseline の自動 added から除外される)。
// 記入ルール (2026-09-23): 2026-09-24 以降の行は collectedAt 必須 (テストがフェンス)。collectedAt は「本番に
// merge した日 (JST)」以上。merge が遅れたら merge 直前に更新する — delta の cursor (generatedAt の UTC 日付) が
// 実効日を追い越すと、その買い手には永久に届かなくなる。
export const MANUAL_CHANGELOG: readonly ServiceChangeEvent[] = [
  // ── stablecoin-payments backfill (2026-08-27 収集・一次ソース確認済み。初回購入者が
  //     空フィードを掴まないよう、決済スコープの過去イベントを遡って積む) ──
  {
    date: '2025-11-14',
    scopes: ['stablecoin-payments'],
    provider: 'TIS / JPYC',
    changeType: 'added',
    changeCategory: 'partnership',
    assets: ['JPYC'],
    summary:
      'TIS and JPYC signed a basic agreement toward real-world deployment of JPY-stablecoin payments.',
    summaryJa: 'TIS と JPYC が、日本円ステーブルコイン決済の社会実装に向けた基本合意書を締結。',
    sourceUrl: 'https://www.tis.co.jp/news/2025/tis_news/20251114_1.html',
  },
  {
    // 週次更新 第 6 回 (2026-09-29) で追跡開始 (発表は 2026-01-28・backfill)。
    date: '2026-01-28',
    collectedAt: '2026-09-29',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort Wallet for Biz',
    changeType: 'added',
    changeCategory: 'service_launch',
    summary:
      'HashPort announced HashPort Wallet for Biz, a stablecoin payment service for businesses planned to start on 2026-01-28, with no payment, monthly or registration fees for merchants; payers using HashPort Wallet pay no gas.',
    summaryJa:
      'HashPort が企業向けステーブルコイン決済サービス「HashPort Wallet for Biz」を発表 (2026-01-28 提供開始予定)。加盟店の決済手数料・月額・登録料は無料で、HashPort Wallet で支払う利用者はガス代も不要。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000159.000046288.html',
  },
  {
    date: '2026-02-19',
    scopes: ['stablecoin-payments'],
    provider: 'Digital Garage / JCB / Resona HD',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['USDC', 'JPYC'],
    summary:
      'Digital Garage, JCB and Resona HD announced an in-store stablecoin payment pilot using USDC and JPYC.',
    summaryJa:
      'デジタルガレージ・JCB・りそな HD が、USDC と JPYC を用いた実店舗ステーブルコイン決済の実証実験を発表。',
    sourceUrl: 'https://www.garage.co.jp/pr/release/20260219/',
  },
  // ── JPYC / JPYC EX の Kaia 対応 (PR TIMES 2026-05-15 発表・2026-08-27 に第 1 回週次更新で
  //     収集。2026-09-03 の日付訂正で date を収集日から発表日へ直し collectedAt を分離) ──
  {
    date: '2026-05-15',
    collectedAt: '2026-08-27',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'chains_change',
    summary:
      'JPYC now also circulates on Kaia; issuance and circulation cover 4 chains (Polygon, Ethereum, Avalanche, Kaia).',
    summaryJa:
      'JPYC が Kaia にも対応し、発行・流通は 4 チェーン (Polygon/Ethereum/Avalanche/Kaia) に。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000315.000054018.html',
    diffs: [
      {
        field: 'chains',
        previousValue: ['polygon', 'ethereum', 'avalanche'],
        currentValue: ['polygon', 'ethereum', 'avalanche', 'kaia'],
      },
    ],
  },
  {
    date: '2026-05-15',
    collectedAt: '2026-08-27',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'chains_change',
    summary:
      'JPYC EX added Kaia support (issuance, redemption, wallet-address registration) and changed the issuance cap from 1M JPY per day to 1M JPY per transaction.',
    summaryJa:
      'JPYC EX が Kaia に対応 (発行・償還・アドレス登録)。発行上限を「1日100万円」から「1回100万円」へ変更。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000315.000054018.html',
    diffs: [
      {
        field: 'chains',
        previousValue: ['avalanche', 'ethereum', 'polygon'],
        currentValue: ['avalanche', 'ethereum', 'polygon', 'kaia'],
      },
      {
        field: 'limit',
        previousValue: '1,000,000 JPY per day (issuance)',
        currentValue: '1,000,000 JPY per transaction (issuance)',
      },
    ],
  },
  {
    // 週次更新 第 8 回 (2026-10-13) で記録漏れを補充 (発表は 2026-05-26 の PR TIMES)。changeCategory は
    // αU wallet の Ponta→JPYC 交換 (9/30) と同じ update。交換後の JPYC のチェーンは個別の記載なし → 書かない。
    date: '2026-05-26',
    collectedAt: '2026-10-13',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'Sumitomo Mitsui Trust Club, JPYC Inc. and HashPort launched a service on 2026-06-01 that exchanges Diners Club Card and TRUST CLUB Card reward points for JPYC in HashPort Wallet, a non-custodial wallet (2,500 and 4,000 points respectively per 1,000 JPYC). A campaign from 2026-06-01 to 2026-11-30 returns 500 points per 1,000 JPYC exchanged (planned for mid-January 2027). The release says the service does not settle the exchanged amounts and so is neither crypto-asset exchange business nor electronic payment instruments exchange business. The chain for the exchanged JPYC is not specified.',
    summaryJa:
      '三井住友トラストクラブ・JPYC・HashPort が 2026-06-01 から、ダイナースクラブカード / TRUST CLUB カードのリワードポイントを、ノンカストディアルウォレット「HashPort Wallet」上で JPYC に交換するサービスを開始 (1,000 JPYC あたりダイナースは 2,500 ポイント・TRUST CLUB は 4,000 ポイント)。6/1〜11/30 のキャンペーンで 1,000 JPYC の交換ごとに 500 ポイントを還元 (2027 年 1 月中旬予定)。ポイント交換額の精算を行わない等により、暗号資産交換業・電子決済手段等取引業には該当しないと説明。交換した JPYC のチェーンは個別の記載なし。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000320.000054018.html',
  },
  {
    // 週次更新 第 6 回 (2026-09-29) で追跡開始 (発表は 2026-07-07・backfill)。
    date: '2026-07-07',
    collectedAt: '2026-09-29',
    scopes: ['stablecoin-payments'],
    provider: 'MisePay (Sowaka Japan)',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['JPYC'],
    summary:
      'Sowaka Japan started an in-store trial of MisePay, a QR payment app for accepting JPYC, at two stores in Shibuya and one in Nagoya from 2026-07-08; merchant fee 0% and no setup cost; supported wallets and networks are to be announced at the official launch.',
    summaryJa:
      'Sowaka Japan が JPYC 受付用の QR 決済アプリ「MisePay」の店頭トライアルを 2026-07-08 から渋谷 2 店・名古屋 1 店で開始。加盟店手数料 0%・導入費 0 円。対応ウォレットとネットワークは正式提供時に案内。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000001.000186655.html',
  },
  {
    // 第 2 回週次更新 (2026-09-04) で未追跡だった商用サービスを backfill。発表日 = PR TIMES。
    date: '2026-07-13',
    collectedAt: '2026-09-04',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'added',
    changeCategory: 'service_launch',
    assets: ['USDC', 'USDT', 'JPYC'],
    chains: ['solana', 'polygon'],
    summary:
      'NetStars launched Stablecoin Pay for its StarPay merchants: USDC, USDT and JPYC accepted via one app on Solana and Polygon (Aptos planned for summer 2026), merchant fee 0.98% (tax-exempt).',
    summaryJa:
      'ネットスターズが StarPay 加盟店向けに「Stablecoin Pay」を本格始動。USDC・USDT・JPYC を 1 つのアプリで受け付け (Solana/Polygon・Aptos は 2026 年夏予定)、加盟店手数料 0.98% (非課税)。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000185.000019526.html',
    diffs: [
      { field: 'status', previousValue: null, currentValue: 'commercial' },
      { field: 'fee', previousValue: null, currentValue: '0.98% (tax-exempt)' },
    ],
  },
  {
    // 週次更新 第 7 回 (2026-10-08) で記録漏れを補充 (発表は 2026-07-13 の PR TIMES)。Avalanche / Ethereum は
    // 「8 月下旬対応予定」の記載のみで実施を確認できていない → 予定のまま書き、現況行の chains は変えない。
    date: '2026-07-13',
    collectedAt: '2026-10-09',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort Wallet for Biz',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC', 'USDC'],
    summary:
      'HashPort began rolling out new HashPort Wallet for Biz features: payments from external wallets such as MetaMask and Unifi (a trial through January 2027, via dynamic QR only; gasless payment stays HashPort Wallet only and external-wallet payers pay gas), dynamic per-checkout QR codes, a Business tab for sales and history with one-tap refunds, and planned Avalanche and Ethereum support for both JPYC and USDC in late August 2026. zERC20 became reachable from the HashPort Wallet DApps tab via WalletConnect; full integration into for Biz is only under consideration.',
    summaryJa:
      'HashPort が HashPort Wallet for Biz の新機能を順次提供開始: MetaMask・Unifi など外部ウォレットからの支払い (2027 年 1 月までの試験運用・動的 QR のみ。ガスレスは引き続き HashPort Wallet のみで、外部ウォレットのガス代はお客様負担)、会計ごとの動的 QR、売上・取引履歴とワンタップ返金の「ビジネス」タブ、8 月下旬に JPYC・USDC とも Avalanche・Ethereum 対応予定。zERC20 は HashPort Wallet の DApps タブから WalletConnect 経由で利用でき、for Biz への本格実装は今後検討。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000182.000046288.html',
  },
  {
    // 週次更新 第 8 回 (2026-10-13) で記録漏れを補充 (発表は 2026-07-13 の PR TIMES)。10/06 のマイナウォレット
    // 連携 (jpyc-ex 行) はこの API。HashPort Wallet の連携は副見出し「開始」・本文「予定」と食い違うので両方書く。
    date: '2026-07-13',
    collectedAt: '2026-10-13',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC Inc. began providing the JPYC EX integration API for wallets and services that use JPYC: login and account linking to JPYC EX, a path to the issuance and redemption screens on JPYC EX, help with wallet-address registration, and status sync after issuance or redemption. Review, additional authentication and final acceptance stay with JPYC Inc.; Simplex Inc. supported the implementation as development partner. The subheading says the HashPort Wallet integration has started, while the body says it is planned. Fees and chains are not stated.',
    summaryJa:
      'JPYC 社がウォレット・JPYC 利用サービス向けに「JPYC EX 連携 API」の提供を開始。JPYC EX へのログイン・アカウント連携、発行・償還手続画面への導線、ウォレットアドレス登録の補助、手続後のステータス連携を提供する。審査・追加認証・申込みの最終受付と確定は従来どおり JPYC 社。開発パートナーはシンプレクス。導入事例の HashPort Wallet との連携は、副見出しでは「開始」、本文では「予定」と書かれている。料金・対象チェーンは記載なし。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000324.000054018.html',
  },
  {
    date: '2026-07-15',
    scopes: ['stablecoin-payments'],
    provider: 'JCB / Circle',
    changeType: 'added',
    changeCategory: 'partnership',
    assets: ['USDC'],
    summary:
      'JCB signed an MOU with a Circle affiliate to explore stablecoin-based collaboration, starting with internal USDC transfers and looking at cross-border and merchant payments.',
    summaryJa:
      'JCB が Circle 関連会社とステーブルコイン活用の協業検討に関する基本合意書 (MOU) を締結。社内 USDC 資金移動の実証から、クロスボーダー・加盟店決済も検討対象に。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000001423.000011361.html',
  },
  {
    // 週次更新 第 8 回 (2026-10-13) で記録漏れを補充 (発表は 2026-07-22 の PR TIMES)。締結日・開始日・出資額は記載なし。
    date: '2026-07-22',
    collectedAt: '2026-10-13',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'partnership',
    assets: ['JPYC'],
    summary:
      "JPYC Inc. concluded a memorandum on a capital and business alliance with AZ-COM Maruwa Holdings, a major logistics company. The plan proceeds in stages: (1) a JPYC-based payment platform, later offered to outside companies (payment agency, incentive distribution), (2) AZ-COM's own wallet app for JPYC loyalty programs and campaigns with instant rewards, and (3) smart contracts that pay automatically when delivery completion is confirmed. Start dates, the investment amount and the stake are not disclosed.",
    summaryJa:
      'JPYC 社が物流大手の AZ-COM 丸和ホールディングスと「資本提携及び業務提携に関する覚書」を締結。段階的に (1) JPYC を使った決済プラットフォームの構築と、将来の外部企業向けサービス (決済代行・インセンティブ配布) への展開 (2) AZ-COM 社独自のウォレットアプリで JPYC を使ったロイヤリティプログラム・キャンペーン (即時報酬付与) (3) スマートコントラクトで配送完了の確認と連動した自動支払い、を進める。開始日・出資額・出資比率は記載なし。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000327.000054018.html',
  },
  {
    // 週次更新 第 6 回 (2026-09-29) で追跡開始 (発表は 2026-08-03・backfill)。
    date: '2026-08-03',
    collectedAt: '2026-09-29',
    scopes: ['stablecoin-payments'],
    provider: 'Lawson (POS pilot)',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['JPYC', 'USDC', 'USDT'],
    summary:
      "Lawson announced an insiders-only pilot of stablecoin payments at POS registers in two Tokyo stores: 2026-08-06 (HashPort Wallet, JPYC) and 2026-08-17 (MetaMask, USDC/USDT/JPYC), processed through Canal Payment Service's PAYTREE gateway with HashPort and NetStars cooperating.",
    summaryJa:
      'ローソンが都内 2 店舗の POS レジでステーブルコイン決済を関係者限定で実証すると発表: 8/6 高輪ゲートウェイシティ店 (HashPort Wallet・JPYC)、8/17 ゲートシティ大崎アトリウム店 (MetaMask・USDC/USDT/JPYC)。キャナルペイメントサービスの PAYTREE 経由で、HashPort とネットスターズが協力。',
    sourceUrl: 'https://www.lawson.co.jp/company/news/detail/1530711_2504.html',
  },
  {
    date: '2026-08-10',
    scopes: ['stablecoin-payments'],
    slug: 'dg-sps',
    // 決済スコープは slug があっても provider を明示して固定する (記録時の表示名・ディレクトリの改名に
    // 追随させない。Payment Monitor の行の provider と dedupe の鍵を変えないため)。
    provider: 'DG Stablecoin Payment Service',
    changeType: 'added',
    changeCategory: 'service_launch',
    assets: ['USDC'],
    chains: ['base'],
    summary:
      'Digital Garage started commercial rollout of DG Stablecoin Payment Service (API-based merchant integration; initially USDC on Base, first offered to JCB and DGFT).',
    summaryJa:
      'デジタルガレージが DG Stablecoin Payment Service の商用展開を開始 (API 接続の加盟店向け・当初は Base 上の USDC・JCB/DGFT へ先行提供)。',
    sourceUrl: 'https://www.garage.co.jp/pr/release/20260810/',
    diffs: [{ field: 'status', previousValue: null, currentValue: 'commercial' }],
  },
  {
    // 発表日は同じ一次ソース (garage.co.jp/pr/release/20260810) の上の決済スコープ行と同一。
    // ディレクトリ追加として記録したのは 2026-08-27 (第 1 回週次更新)。
    date: '2026-08-10',
    collectedAt: '2026-08-27',
    scopes: ['jpyc-services'],
    slug: 'dg-sps',
    changeType: 'added',
    summary:
      'DG Stablecoin Payment Service (Digital Garage) added: a merchant stablecoin payment platform, initially USDC on Base, first offered to JCB and DGFT.',
    summaryJa:
      'デジタルガレージの DG Stablecoin Payment Service を追加。加盟店向けステーブルコイン決済基盤 (当初は Base 上の USDC・JCB/DGFT へ先行提供)。',
    sourceUrl: 'https://www.garage.co.jp/pr/release/20260810/',
  },
  {
    // 週次更新 第 15 回 (2026-11-18) で記録漏れを補充 (発表は 2026-08-17 のマイナウォレット公式お知らせ)。公式トップの
    // 一覧にある Arc は追加日が分からないので、ここにもエントリの chains にも入れない。
    date: '2026-08-17',
    collectedAt: '2026-11-18',
    scopes: ['jpyc-services'],
    slug: 'myna-wallet',
    changeType: 'updated',
    changeCategory: 'chains_change',
    summary:
      'Mina Wallet added support for the Kaia chain, so it now covers all of the chains on which JPYC is issued (Ethereum, Polygon, Avalanche and Kaia). Its supported chains became Ethereum, Polygon, Avalanche, Base, Optimism, Arbitrum and Kaia, with more to be added over time.',
    summaryJa:
      'マイナウォレットが Kaia チェーンに対応し、JPYC が発行されている全チェーン (Ethereum / Polygon / Avalanche / Kaia) を扱えるようになった。対応チェーンは Ethereum・Polygon・Avalanche・Base・Optimism・Arbitrum・Kaia の 7 つで、今後も順次広げる予定としている。',
    // お知らせは更新後の 7 チェーンと Kaia (New!) を示すが、変更前の一覧を明示していないので diffs は付けない (runbook)。
    sourceUrl: 'https://www.mynawallet.co.jp/news/',
  },
  // ── 2026-08-26 大阪府「先駆的金融市場等形成支援事業補助金」採択 (公式発表・4 事業のうち
  //     ステーブルコイン決済関連 3 件。一次ソース = 大阪府公式ページ) ──
  {
    date: '2026-08-26',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['JPYC', 'USDC'],
    summary:
      'Osaka Prefecture selected HashPort for its financial-pilot subsidy: a stablecoin payment and settlement pilot accepting JPYC/USDC at retail and restaurants with JPY settlement to merchants, plus an escrow-style EC payment API (planned Jan-Mar 2027).',
    summaryJa:
      '大阪府の先駆的金融市場等形成支援事業補助金に HashPort が採択。JPYC/USDC を受け付け加盟店へ日本円で清算する決済・清算システムと、EC 向けエスクロー型決済 API の実証 (2027 年 1〜3 月予定)。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-08-26',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['JPYC', 'USDC'],
    summary:
      'Osaka Prefecture selected Mina Wallet (with Sumitomo Mitsui Card) for a stablecoin payment pilot using My Number Card identity verification (planned Oct 2026 - Feb 2027).',
    summaryJa:
      '大阪府補助にマイナウォレット (三井住友カードと共同) が採択。マイナンバーカードによる本人確認とステーブルコイン決済の実証 (2026 年 10 月〜2027 年 2 月頃予定)。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-08-26',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['JPYC'],
    summary:
      'Osaka Prefecture selected Mi&T (Osaka Metropolitan University venture) for an in-store JPYC payment pilot at shops and restaurants around the university campus.',
    summaryJa:
      '大阪府補助に大阪公立大学発ベンチャーの Mi&T が採択。大学キャンパス周辺の飲食店・小売店での JPYC 実店舗決済の実証。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  // ── 2026-08-27 (第 1 回週次更新)。自社面の観測 = 発表日 == 収集日 ──
  {
    date: '2026-08-27',
    collectedAt: '2026-08-27',
    scopes: ['jpyc-services'],
    slug: 'aegis-ai',
    changeType: 'updated',
    changeCategory: 'assets_change',
    summary:
      'Aegis now also sells its briefing API in USDC on Base via standard x402, alongside JPYC.',
    summaryJa: 'Aegis が JPYC に加えて USDC (Base・標準 x402) での販売を開始。',
    sourceUrl: 'https://aegis-ai.xyz/',
    diffs: [{ field: 'assets', previousValue: ['JPYC'], currentValue: ['JPYC', 'USDC'] }],
  },
  // ── 第 2 回週次更新 (収集 2026-09-04・収集窓 2026-08-27〜09-04) ──
  {
    // 一次ソース = 金融庁「電子決済手段等取引業者登録一覧」(令和 8 年 8 月 27 日現在)。
    date: '2026-08-27',
    collectedAt: '2026-09-04',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['USDC'],
    summary:
      'Coincheck was registered as an Electronic Payment Instruments Exchange Service Provider (Kanto Local Finance Bureau No. 00002; handled instrument: USDC), the second such registrant in Japan after SBI VC Trade.',
    summaryJa:
      'コインチェックが電子決済手段等取引業者として登録 (関東財務局長第00002号・取扱電子決済手段: USDC)。国内 2 社目 (1 社目は SBI VC トレード)。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
    diffs: [
      {
        field: 'status',
        previousValue: null,
        currentValue: 'registered Electronic Payment Instruments Exchange Service Provider (USDC)',
      },
    ],
  },
  {
    // 大阪府採択 (8/26) の後、Mi&T 自身の PR TIMES で手数料・期間・規模が初めて数値開示された。
    date: '2026-08-31',
    collectedAt: '2026-09-04',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'updated',
    changeCategory: 'fee_change',
    assets: ['JPYC'],
    summary:
      'Mi&T disclosed details of its Osaka-subsidized in-store JPYC pilot: merchant fee 1.0% of the payment amount, about 5 restaurants and shops around Osaka Metropolitan University, planned mid-November 2026 to mid-March 2027.',
    summaryJa:
      'Mi&T が大阪府補助の JPYC 実店舗決済実証の詳細を公表: 店舗側の決済手数料は決済額の 1.0% のみ、大阪公立大学キャンパス周辺の飲食店・小売店 5 店舗程度、2026 年 11 月中旬〜2027 年 3 月中旬 (予定)。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000003.000187870.html',
    diffs: [{ field: 'fee', previousValue: null, currentValue: '1.0%' }],
  },
  {
    // 週次更新 第 7 回 (2026-10-08) で記録漏れを補充 (発表は 2026-09-03・9/11 の Kaia MOU より前)。
    date: '2026-09-03',
    collectedAt: '2026-10-09',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'updated',
    changeCategory: 'partnership',
    summary:
      "NetStars signed a basic agreement (MOU) with imToken Pte. Ltd. to study linking Stablecoin Pay with imToken's wallet infrastructure, aiming at stablecoin payments in physical stores in Japan for residents and inbound visitors. The MOU names no target tokens, chains or fees and states that it does not currently commit to providing or introducing any specific service.",
    summaryJa:
      'ネットスターズが Web3 ウォレット「imToken」と基本合意 (MOU) を締結。Stablecoin Pay と imToken のウォレット基盤の連携を検討し、国内の実店舗で居住者・訪日客がステーブルコインで支払える環境づくりを目指す。MOU は対象トークン・チェーン・手数料を挙げておらず、「現時点において具体的なサービスの提供や導入を約束するものではありません」としている。',
    sourceUrl: 'https://www.netstars.co.jp/news/9616/',
  },
  {
    date: '2026-09-04',
    scopes: ['jpyc-services'],
    slug: 'sbi-vc-trade',
    changeType: 'verified',
    summary:
      'Re-verified against the FSA registry (as of 2026-08-27): SBI VC Trade remains registrant No. 00001 handling USDC, RLUSD and JPYSC.',
    summaryJa:
      '金融庁の登録一覧 (令和 8 年 8 月 27 日現在) で再確認: SBI VC トレードは第00001号として USDC・RLUSD・JPYSC を取扱い。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-09-04',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'verified',
    summary:
      'Re-verified: no new official JPYC announcement found for 2026-08-27 to 2026-09-04; facts unchanged.',
    summaryJa:
      '再確認: 2026-08-27〜09-04 に JPYC の新規公式発表は見つからず、記載事実に変更なし。',
  },
  {
    date: '2026-09-04',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'verified',
    summary:
      'Re-verified: no new official JPYC EX announcement found for 2026-08-27 to 2026-09-04; facts unchanged.',
    summaryJa:
      '再確認: 2026-08-27〜09-04 に JPYC EX の新規公式発表は見つからず、記載事実に変更なし。',
  },
  {
    date: '2026-09-04',
    scopes: ['jpyc-services'],
    slug: 'aegis-ai',
    changeType: 'verified',
    summary:
      'Re-verified: the x402 briefing endpoint still answers 402 (JPYC and USDC sales continue); the landing page was redesigned but the paid API is unchanged.',
    summaryJa:
      '再確認: x402 ブリーフィング API は引き続き 402 応答 (JPYC/USDC 販売継続)。LP は刷新されたが有料 API は変更なし。',
  },
  {
    date: '2026-09-04',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26): 12 applications, 4 grants, JPY 28,890 thousand in total; HashPort pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新 2026-08-26) で再確認: 応募 12 件・交付決定 4 件・総額 28,890 千円。HashPort の実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-09-04',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26): Mina Wallet / Sumitomo Mitsui Card pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新 2026-08-26) で再確認: マイナウォレット / 三井住友カードの実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // 週次更新 第 3 回 (2026-09-11)。Kaia × ネットスターズ MOU = 両商品にまたがる 1 事実 (Kaia 側 / StarPay 側)。
    date: '2026-09-11',
    collectedAt: '2026-09-11',
    scopes: ['jpyc-services'],
    slug: 'kaia',
    changeType: 'updated',
    changeCategory: 'partnership',
    assets: ['JPYC'],
    summary:
      'KAIA DLT Foundation signed an MOU with NetStars (operator of StarPay) to study integrating Kaia-based stablecoins — JPYC, IDRX and native USDT — into StarPay\'s roughly 700,000 payment locations in Japan, using Kaia\'s FX orchestration layer "Ratio" so merchants receive yen. Launch timing and fees are not disclosed.',
    summaryJa:
      'KAIA DLT Foundation がネットスターズ (StarPay 運営) と MOU を締結。Kaia 上の JPYC・IDRX・ネイティブ USDT を StarPay の国内約 70 万決済拠点へ統合する検討を開始し、FX 層「Ratio」で加盟店は円で受け取る構想。稼働時期・手数料は未公表。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000028.000154579.html',
  },
  {
    date: '2026-09-11',
    collectedAt: '2026-09-11',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'updated',
    changeCategory: 'partnership',
    assets: ['JPYC', 'USDT'],
    summary:
      'NetStars signed an MOU with KAIA DLT Foundation to study accepting Kaia-based stablecoins (JPYC, IDRX, native USDT) across StarPay\'s roughly 700,000 payment locations, with yen settlement to merchants via Kaia\'s "Ratio" FX layer. This is a study-phase agreement; no launch date, fee or chain change has been announced for Stablecoin Pay.',
    summaryJa:
      'ネットスターズが KAIA DLT Foundation と MOU を締結。StarPay の国内約 70 万決済拠点で Kaia 系ステーブルコイン (JPYC・IDRX・ネイティブ USDT) の受け入れを検討し、Kaia の FX 層「Ratio」で加盟店へ円で精算する構想。検討段階の合意で、Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未発表。',
    sourceUrl: 'https://www.netstars.co.jp/news/9737/',
  },
  {
    date: '2026-09-11',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): 4 grants, JPY 28,890 thousand in total, implementation through 2027-03-31; HashPort pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: 交付決定 4 件・総額 28,890 千円・実施期間 2027-03-31 まで。HashPort の実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-09-11',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): Mina Wallet / Sumitomo Mitsui Card pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: マイナウォレット / 三井住友カードの実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  // 2026-10-21 訂正 (第 10 回・Codex 指摘): 府のページと交付決定事業一覧に手数料は無い (1.0% の出典は Mi&T の
  // 自社リリース 8/31) ので文から外し、collectedAt を上げて再配信する (同じ鍵の訂正の掟)。
  {
    date: '2026-09-11',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (still last updated 2026-08-26): Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (更新日 2026-08-26 のまま) で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // 週次更新 第 4 回 (2026-09-18)。Circle の原文は "active or onboarding" — JPYC が Arc 上で稼働中とは
    // 書いていないので、稼働を断定せず chains (発行チェーン) も変えない (sourced-facts-only)。
    date: '2026-09-16',
    collectedAt: '2026-09-18',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'partnership',
    assets: ['JPYC'],
    summary:
      'Circle\'s Arc mainnet launch announcement (2026-09-16) names JPYC among the local stablecoins that are "active or onboarding" to Circle StableFX, its 24/7 FX engine on Arc. The announcement does not say which of the two applies to JPYC, and gives no date for JPYC availability on Arc.',
    summaryJa:
      'Circle の Arc メインネット公開発表 (2026-09-16) が、Arc 上の 24 時間 FX エンジン「Circle StableFX」で「稼働中または導入手続き中 (active or onboarding)」の現地通貨ステーブルコインの 1 つとして JPYC を挙げた。JPYC がどちらの段階かと、Arc での提供時期は発表に記載なし。',
    sourceUrl:
      'https://www.circle.com/pressroom/circle-launches-arc-mainnet-an-economic-operating-system-for-the-internet',
  },
  {
    // 週次更新 第 4 回 (2026-09-18)。Upbit の告知は取引所自身の一次ソース。価格・出来高・「初の上場」等の
    // 評価は一次ソースに無いので書かない (sourced-facts-only)。JPYC 側の facts (発行チェーン) は不変。
    // 第 5 回 (2026-09-23) で同日 19:23 KST の別告知 (ID 6585・Kaia/Polygon 入金開始) を本イベントに統合。
    // 同日同 slug の updated は dedupe キーが衝突するため別イベントにできない。「置き換え済み」を summary に明記。
    date: '2026-09-17',
    collectedAt: '2026-09-23',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    chains: ['ethereum', 'kaia', 'polygon'],
    summary:
      'Upbit (South Korea) announced new trading support for JPYC in its KRW, BTC and USDT markets on 2026-09-17, with deposits and withdrawals on Ethereum only at launch (contract 0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29); the trading start was rescheduled twice on the day, to 18:00 KST. Updated 2026-09-23: a second Upbit notice (ID 6585, 2026-09-17 19:23 KST) opened JPYC deposits over Kaia and Polygon (minimum deposit 500 JPYC; 36 / 200 confirmations; withdrawal fee 1 JPYC / 0.2 JPYC), with withdrawals on those networks to follow in a later notice.',
    summaryJa:
      '韓国の取引所 Upbit が 2026-09-17、JPYC の新規取引支援 (KRW・BTC・USDT マーケット) を告知。開始時点の入出金は Ethereum のみ (コントラクト 0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29) で、取引開始時刻は当日 2 回変更され 18:00 KST となった。2026-09-23 更新: 同日 19:23 KST の別告知 (ID 6585) で Kaia・Polygon ネットワーク経由の JPYC 入金を開始 (最小入金 500 JPYC・確認数 36 / 200・出金手数料 1 JPYC / 0.2 JPYC)。両ネットワークの出金は後日の告知で対応予定。',
    sourceUrl: 'https://upbit.com/service_center/notice?id=6585',
  },
  {
    // 週次更新 第 4 回 follow-up (2026-09-18)。発行予約は JPYC EX の機能なので slug は jpyc-ex
    // (同日の jpyc/updated = Upbit 告知と dedupe キーが衝突しない)。時刻は JPYC EX 公式お知らせの
    // 追記時刻を採用 (報道の時刻とは食い違うため使わない)。原因・Upbit 上場との関係は公式に記載が
    // 無いので書かない (sourced-facts-only)。
    date: '2026-09-17',
    collectedAt: '2026-09-18',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    chains: ['ethereum', 'polygon'],
    summary:
      'JPYC EX temporarily suspended JPYC issuance reservations: Ethereum from around 19:15 JST on 2026-09-17 (cause under investigation), Polygon added at 21:30 JST. Ethereum reservations were restored at 23:20 JST the same day and Polygon at 00:15 JST on 2026-09-18, after which the service returned to normal. JPYC has not published a cause. Redemption was not mentioned as affected.',
    summaryJa:
      'JPYC EX が JPYC の発行予約を一時停止: Ethereum は 2026-09-17 19:15 頃から (原因調査中)、Polygon は同日 21:30 追記で対象に追加。Ethereum は同日 23:20、Polygon は 2026-09-18 0:15 に復旧し、通常どおり利用可能に。原因は公表なし。償還への影響は記載なし。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0036',
  },
  {
    date: '2026-09-18',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): 4 grants, JPY 28,890 thousand in total; HashPort pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: 交付決定 4 件・総額 28,890 千円。HashPort の実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-09-18',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): Mina Wallet / Sumitomo Mitsui Card pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: マイナウォレット / 三井住友カードの実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  // 2026-10-21 訂正 (第 10 回・Codex 指摘): 府のページと交付決定事業一覧に手数料は無い (1.0% の出典は Mi&T の
  // 自社リリース 8/31) ので文から外し、collectedAt を上げて再配信する (同じ鍵の訂正の掟)。
  {
    date: '2026-09-18',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (still last updated 2026-08-26): Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (更新日 2026-08-26 のまま) で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-09-18',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no announcement after the 2026-09-11 Kaia MOU; no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降の発表なし。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  {
    // 週次更新 第 5 回 (2026-09-23)。累計発行額は JPYC 社の自社発表 (PR TIMES 一次配信)。
    // 発行チェーン (4) と facts は不変なので diffs は付けない。
    date: '2026-09-18',
    collectedAt: '2026-09-23',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC Inc. announced on 2026-09-18 that cumulative issuance of the JPYC yen stablecoin has passed JPY 10 billion. Issuance chains are unchanged: Avalanche, Ethereum, Polygon and Kaia (4 chains).',
    summaryJa:
      'JPYC 株式会社が 2026-09-18、日本円ステーブルコイン JPYC の累計発行額が 100 億円を突破したと発表。発行チェーンは Avalanche・Ethereum・Polygon・Kaia の 4 チェーンで変更なし。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000331.000054018.html',
  },
  {
    // 週次更新 第 5 回 (2026-09-23)。金融庁の登録一覧 PDF で再確認。
    date: '2026-09-23',
    collectedAt: '2026-09-23',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-09-23',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): HashPort pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: HashPort の実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-09-23',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): Mina Wallet / Sumitomo Mitsui Card pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: マイナウォレット / 三井住友カードの実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  // 2026-10-21 訂正 (第 10 回・Codex 指摘): 府のページと交付決定事業一覧に手数料は無い (1.0% の出典は Mi&T の
  // 自社リリース 8/31) ので文から外し、collectedAt を上げて再配信する (同じ鍵の訂正の掟)。
  {
    date: '2026-09-23',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (still last updated 2026-08-26): Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (更新日 2026-08-26 のまま) で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-09-23',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no announcement after the 2026-09-11 Kaia MOU; no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降の発表なし。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  {
    // 週次更新 第 6 回 (2026-09-29)。Kaia Japan 公式 X (本文を syndication API で確認)。
    date: '2026-09-22',
    collectedAt: '2026-09-29',
    scopes: ['jpyc-services'],
    slug: 'kaia',
    changeType: 'updated',
    changeCategory: 'partnership',
    assets: ['JPYC'],
    summary:
      'Kaia signed an MOU with DOZN, a KOSDAQ-listed Korean fintech company, to build and test cross-border settlement of Asian local stablecoins into Korean won, including settlement from JPYC into Korean won bank accounts (the PoC covers JPYC, IDRP and PHPC).',
    summaryJa:
      'Kaia が韓国の KOSDAQ 上場フィンテック企業 DOZN と MOU を締結。アジアのローカルステーブルコインを韓国ウォンで精算するクロスボーダー基盤に向け、JPYC から韓国ウォン口座への精算を検証する (検証対象は JPYC・IDRP・PHPC)。',
    sourceUrl: 'https://x.com/KaiaChain_JP/status/2102343536872230986',
  },
  {
    // JPYC 公式 X (本文を syndication API で確認)。
    date: '2026-09-25',
    collectedAt: '2026-09-29',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    summary:
      'JPYC EX added UPBOND Wallet as a connectable wallet: users pick it on the connect screen and sign in with Google, LINE or email, with keys managed by passkey (biometrics).',
    summaryJa:
      'JPYC EX が UPBOND Wallet の接続に対応。接続画面で選び、Google・LINE・メールでログインでき、鍵はパスキー (生体認証) で管理する。',
    sourceUrl: 'https://x.com/jpyc_official/status/2103303475224305989',
  },
  {
    // Upbit の入出金状況ページ (JS 描画・Playwright で 2026-09-29 に確認)。開始告知は公式 API の一覧に無し。
    date: '2026-09-29',
    collectedAt: '2026-09-29',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    chains: ['ethereum', 'kaia', 'polygon'],
    summary:
      "Upbit's deposit/withdrawal status page (checked 2026-09-29) lists JPYC on Ethereum, Kaia and Polygon as open for both deposits and withdrawals, status normal; as of 2026-09-17 only deposits had opened on Kaia and Polygon. No announcement of the withdrawal start was found, so the start date is unknown.",
    summaryJa:
      'Upbit の入出金状況ページ (2026-09-29 確認) で、JPYC の Ethereum・Kaia・Polygon がいずれも入出金可・正常。2026-09-17 時点では Kaia・Polygon は入金のみだった。出金開始の告知は見つからず、開始日は不明。',
    sourceUrl: 'https://upbit.com/service_center/wallet_status',
  },
  {
    // 週次更新 第 7 回 (2026-10-08)。KDDI ニュースルーム (HashPort の PR TIMES 000000196.000046288 と同内容)。
    // JPYC のチェーンは一次ソースに無い → 書かない。
    date: '2026-09-30',
    collectedAt: '2026-10-09',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'KDDI, au Coincheck Digital Assets, HashPort and au Financial Service launched the new αU wallet as a mini app inside the au PAY app on 2026-09-30 13:00: users can exchange Ponta points for JPYC (alongside WBTC and ETH, up to 300 points per month) without a crypto exchange account, and charge held JPYC to their au PAY balance.',
    summaryJa:
      'KDDI・au Coincheck Digital Assets・HashPort・au フィナンシャルサービスが、au PAY アプリのミニアプリとして新しい「αU wallet」を 2026-09-30 13:00 に提供開始。暗号資産の取引口座なしで Ponta ポイントを JPYC に交換でき (WBTC・ETH も対象・月 300 ポイントまで)、保有する JPYC を au PAY 残高にチャージできる。',
    sourceUrl: 'https://newsroom.kddi.com/news/detail/kddi_nr-1182_4741.html',
  },
  {
    // 同上 (決済側)。加盟店はステーブルコインではなく au PAY 残高 (前払式支払手段) を受け取る — summary で明示。
    date: '2026-09-30',
    collectedAt: '2026-10-09',
    scopes: ['stablecoin-payments'],
    provider: 'αU wallet (KDDI / au Coincheck Digital Assets / HashPort)',
    changeType: 'added',
    changeCategory: 'service_launch',
    assets: ['JPYC'],
    summary:
      'KDDI, au Coincheck Digital Assets and HashPort launched αU wallet in the au PAY app on 2026-09-30: held JPYC (and WBTC, ETH) can be charged to the au PAY balance, which becomes au PAY Money Lite (a third-party prepaid payment instrument under the Payment Services Act) usable at au PAY merchants nationwide. Merchants receive au PAY, not stablecoins; merchant settlement, fees and chains are not stated.',
    summaryJa:
      'KDDI・au Coincheck Digital Assets・HashPort が au PAY アプリで「αU wallet」を 2026-09-30 に提供開始。保有する JPYC (WBTC・ETH も) を au PAY 残高にチャージでき、残高は au PAY マネーライト (資金決済法上の第三者型前払式支払手段) として全国の au PAY 加盟店で使える。加盟店が受け取るのはステーブルコインではなく au PAY の決済で、加盟店の精算・手数料・チェーンは記載なし。',
    sourceUrl: 'https://newsroom.kddi.com/news/detail/kddi_nr-1182_4741.html',
  },
  {
    // 週次更新 第 7 回 (2026-10-08)。マイナウォレット PR TIMES (JPYC 公式 X 2026-10-07 でも告知)。
    date: '2026-10-06',
    collectedAt: '2026-10-09',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'Mina Wallet (v1.2.2 or later) started a JPYC EX integration built on the JPYC EX integration API: users link their JPYC EX account and complete issuance (reservation to receipt) and redemption (reservation to transfer) inside the app. Review, additional authentication and final acceptance stay with JPYC Inc.; Mina Wallet covers the gas for redemption transfers, though fees may apply depending on the chain (Ethereum) or the number of transfers. JPYC EX account registration, identity verification and a withdrawal bank account are required in advance.',
    summaryJa:
      'マイナウォレット (v1.2.2 以上) が JPYC EX 連携 API を使った連携機能を提供開始。アプリ内で JPYC EX のアカウント連携・発行予約〜受取・償還予約〜送金まで完結する。審査・追加認証・申込みの受付と確定は従来どおり JPYC 社。償還時の送金ガス代はマイナウォレット社が負担するが、対象チェーン (Ethereum) や送信回数等により手数料が発生する場合あり。事前に JPYC EX でのアカウント登録・本人確認・出金口座の登録が必要。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000013.000125732.html',
  },
  {
    // 週次更新 第 7 回 (2026-10-08)。JPYC 公式 X (RatioFX の投稿を引用・本文を fxtwitter API で確認)。
    // Kaia の FX 層「Ratio」(9/11 行) と同一かは一次ソースに無い → 結び付けない。
    date: '2026-10-08',
    collectedAt: '2026-10-09',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'partnership',
    assets: ['JPYC'],
    summary:
      'JPYC Inc. signed an MOU with RatioFX to explore collaboration in stablecoin FX, cross-border payments and digital asset infrastructure. Launch dates, chains and fees are not disclosed.',
    summaryJa:
      'JPYC 社が RatioFX と MOU を締結。ステーブルコイン FX・クロスボーダー決済・デジタル資産インフラでの協力を探る。稼働日・対象チェーン・手数料は未公表。',
    sourceUrl: 'https://x.com/jpyc_official/status/2108085042459398248',
  },
  {
    // 週次更新 第 8 回 (2026-10-13)。JPYC 社 PR TIMES。決済スコープには入れない (新しい決済サービスではなく、
    // 公取委への情報提供と導入店の優遇についての同社の考え方の公表)。
    date: '2026-10-09',
    collectedAt: '2026-10-13',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      "JPYC Inc. announced that on 2026-09-14 it gave the Japan Fair Trade Commission information on competition in the cashless payment market in light of stablecoin payments and on how JPYC works; it notes this was not a consultation or report on a specific case and that the release states its own view, not the JFTC's. It also set out its view that merchants passing the cost savings of JPYC payments on to customers as discounts or free shipping is a free business decision that serves consumers; because card companies' merchant terms differ, merchants with concerns can contact its merchant consultation desk. JPYC is accepted at more than 150 merchants, and JPYC Inc. charges merchants no fee.",
    summaryJa:
      'JPYC 社が、2026-09-14 に公正取引委員会へ、ステーブルコイン決済の登場を踏まえたキャッシュレス決済市場の競争環境と JPYC の仕組み・取組みについて情報提供したと発表 (特定の事案に関する相談・申告ではなく、リリースは同社の考え方で公取委の見解ではないと明記)。あわせて、導入店が JPYC 決済によるコスト削減分を割引や送料無料などでお客様に還元するのは自由な経営判断で、消費者利益にかなうとの考え方を公表。カード会社の加盟店規約は事業者ごとに異なるため、不安があれば同社の導入店向け相談窓口へと案内。導入店は 150 以上で、同社は導入店から加盟店手数料を徴収しない。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000332.000054018.html',
  },
  {
    // 週次更新 第 8 回 (2026-10-13)。金融庁の登録一覧 PDF (本文も読んで確認)。
    date: '2026-10-13',
    collectedAt: '2026-10-13',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-10-13',
    collectedAt: '2026-10-13',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): HashPort pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: HashPort の実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-13',
    collectedAt: '2026-10-13',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): Mina Wallet / Sumitomo Mitsui Card pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: マイナウォレット / 三井住友カードの実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  // 2026-10-21 訂正 (第 10 回・Codex 指摘): 府のページと交付決定事業一覧に手数料は無い (1.0% の出典は Mi&T の
  // 自社リリース 8/31) ので文から外し、collectedAt を上げて再配信する (同じ鍵の訂正の掟)。
  {
    date: '2026-10-13',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (still last updated 2026-08-26): Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (更新日 2026-08-26 のまま) で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-13',
    collectedAt: '2026-10-13',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no stablecoin announcement after the 2026-09-11 Kaia MOU (the 2026-10-06 teppay news is not about stablecoins); no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降、ステーブルコインの発表なし (10/06 の teppay はステーブルコイン以外)。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  {
    // 週次更新 第 9 回 (2026-10-18)。表示の換算基準の変更で、For Biz の手数料・対象資産・導入方式は不変。
    // 変更前の表示方法は投稿に明記が無いので diffs は付けない (sourced-facts-only)。
    date: '2026-10-13',
    collectedAt: '2026-10-18',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort Wallet for Biz',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'HashPort said that from HashPort Wallet v3.23.1 (2026-10-13) JPYC is displayed at 1 JPYC = 1 yen, and that Ponta point exchange and HashPort Wallet for Biz payments are priced on that 1 JPYC = 1 yen basis. Other stablecoins are shown at a floating price.',
    summaryJa:
      'HashPort が、HashPort Wallet v3.23.1 (2026-10-13) から JPYC を 1JPYC＝1円で表示し、Ponta ポイント交換と For Biz 決済も 1JPYC＝1円を基準にした価格になると告知。ほかのステーブルコインは変動価格で表示。',
    sourceUrl: 'https://x.com/hashport_io/status/2109891259322270113',
  },
  {
    // 週次更新 第 9 回 (2026-10-18)。Grok の X 検索 (@KaiaChain_JP) で見つけ、PR TIMES の本文で確認。
    // 報酬の倍率・利回りは発表に無く、1:10 は「貢献額の認定基準で報酬倍率ではない」と原文が明記 (そのとおり書く)。
    // 最初の Period の条件は Kaia Japan 公式 X 2110173996180189279。
    date: '2026-10-14',
    collectedAt: '2026-10-18',
    scopes: ['jpyc-services'],
    slug: 'kaia',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    chains: ['kaia'],
    summary:
      'KAIA DLT Foundation announced that JPYC becomes an eligible asset of its Contribution Reward (CR) program from Epoch 4, starting at block 230,342,400 (planned around 09:40 JST on 2026-10-21; the exact time depends on block production); until then USDT was the only eligible stablecoin. JPYC deposited in the Unifi wallet is recognised as a contribution on the same basis as USDT when the same wallet stakes KAIA (recognising USD 1 of stablecoin requires 10 KAIA staked; the foundation says this 1:10 ratio is a recognition standard, not a reward multiplier). JPYC is converted to a USDT equivalent using the epoch average price from the Orakl oracle. Recognition is not applied retroactively to epochs before the start; to be recognised from the first period, the JPYC deposit and KAIA staking must be in place before that block.',
    summaryJa:
      'KAIA DLT Foundation が、貢献報酬 (CR) プログラムの対象資産に JPYC を追加すると発表。2026-10-21 開始の Epoch 4 (ブロック高 230,342,400・同日 9:40 頃の予定で、ブロック生成状況により前後) から適用し、これまで対象のステーブルコインは USDT のみ。Unifi ウォレットに預け入れた JPYC は、同じウォレットで KAIA をステーキングしていれば USDT と同じ基準で貢献と認定される (ステーブルコイン 1 米ドル相当の認定に 10 KAIA のステーキングが必要・この 1:10 の比率は認定基準で報酬倍率ではないと記載)。JPYC はオラクル Orakl の Epoch 平均価格で USDT 相当額に換算。適用開始前の Epoch には遡って適用されず、最初の Period から認定されるには、そのブロック到達前に Unifi への JPYC 預け入れと同じウォレットでの KAIA ステーキングが必要。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000029.000154579.html',
  },
  {
    // 週次更新 第 9 回。9/17 の発行予約の一時停止 (同 slug) と同じ扱いの運用情報。時刻は公式お知らせの原文どおり。
    date: '2026-10-16',
    collectedAt: '2026-10-18',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    chains: ['polygon'],
    summary:
      'JPYC EX reported a delay in JPYC issuance on Polygon from around 15:00 JST on 2026-10-16. The delay was resolved the same day and the delayed issuances were being processed in order. Issuance on other networks and redemption on all networks were not delayed. No cause was published.',
    summaryJa:
      'JPYC EX で 2026-10-16 の 15 時頃から Polygon の JPYC 発行処理に遅延が発生。同日中に解消し、遅延していた発行を順次処理。他のネットワークの発行と、すべてのネットワークの償還には遅延なし。原因は公表なし。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0041',
  },
  {
    // 週次更新 第 9 回。開始は 10/17 21:40・完了は 10/18 9:00 (公式お知らせ announce-0042)。
    date: '2026-10-17',
    collectedAt: '2026-10-18',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC EX ran unscheduled system maintenance from 21:40 JST on 2026-10-17, during which the various JPYC EX services, including issuance and redemption, were unavailable. The maintenance ended at 09:00 JST on 2026-10-18 and the service returned to normal. No reason was published.',
    summaryJa:
      'JPYC EX が 2026-10-17 21:40 から臨時のシステムメンテナンスを実施し、その間は発行・償還を含む JPYC EX の各種サービスが利用不可。2026-10-18 9:00 に完了し、通常どおり利用可能に。理由は公表なし。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0042',
  },
  {
    date: '2026-10-18',
    collectedAt: '2026-10-18',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-10-18',
    collectedAt: '2026-10-18',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): HashPort pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: HashPort の実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-18',
    collectedAt: '2026-10-18',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): Mina Wallet / Sumitomo Mitsui Card pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: マイナウォレット / 三井住友カードの実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  // 2026-10-21 訂正 (第 10 回・Codex 指摘): 府のページと交付決定事業一覧に手数料は無い (1.0% の出典は Mi&T の
  // 自社リリース 8/31) ので文から外し、collectedAt を上げて再配信する (同じ鍵の訂正の掟)。
  {
    date: '2026-10-18',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (still last updated 2026-08-26): Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (更新日 2026-08-26 のまま) で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-18',
    collectedAt: '2026-10-18',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no stablecoin announcement after the 2026-09-11 Kaia MOU (the 2026-10-06 teppay news is not about stablecoins); no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降、ステーブルコインの発表なし (10/06 の teppay はステーブルコイン以外)。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  {
    date: '2026-10-19',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC EX suspended new account opening for system maintenance from 18:20 JST on 2026-10-19; existing account holders could keep using the service as usual. The maintenance ended at 20:00 JST on 2026-10-20 and all services, including new account opening, returned to normal. No reason was published.',
    summaryJa:
      'JPYC EX がシステムメンテナンスのため 2026-10-19 18:20 から新規アカウントの開設を一時停止 (既存のアカウントは通常どおり利用可)。2026-10-20 20:00 に完了し、新規アカウントの開設を含むすべてのサービスが通常どおり利用可能に。理由は公表なし。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0043',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): HashPort pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: HashPort の実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-08-26): Mina Wallet / Sumitomo Mitsui Card pilot schedule unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-08-26 のまま) で再確認: マイナウォレット / 三井住友カードの実証予定に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    // 府のページと採択一覧 (PDF) にあるのは実施時期と規模だけ。手数料 1.0% の出典は Mi&T の自社リリース (8/31) なので、
    // この再確認の文には書かない (府のページで確かめたことにしない)。
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (still last updated 2026-08-26): Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (更新日 2026-08-26 のまま) で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no stablecoin announcement after the 2026-09-11 Kaia MOU (the 2026-10-06 teppay news is not about stablecoins); no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降、ステーブルコインの発表なし (10/06 の teppay はステーブルコイン以外)。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  // ── 第 11 回拡充 (2026-10-21): 提供中の 17 件を追加。date = 一次ソースの発表日 (特定できないものは収集日) ──
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'hashport-wallet',
    changeType: 'added',
    summary:
      'HashPort Wallet, a non-custodial wallet app handling JPYC and USDC, was added to the directory.',
    summaryJa:
      'JPYC と USDC を扱うノンカストディアルのウォレット「HashPort Wallet」をディレクトリに追加。',
    sourceUrl: 'https://wallet.hashport.com/',
  },
  {
    date: '2026-09-30',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'alpha-u-wallet',
    changeType: 'added',
    summary:
      'αU wallet launched as an au PAY mini app (KDDI, au Coincheck Digital Assets, HashPort); Ponta points can be exchanged for JPYC and JPYC can be charged to the au PAY balance; added to the directory.',
    summaryJa:
      '「αU wallet」が au PAY アプリのミニアプリとして提供開始 (KDDI・au Coincheck Digital Assets・HashPort)。Ponta ポイントを JPYC に交換でき、JPYC を au PAY 残高にチャージできる。',
    sourceUrl: 'https://newsroom.kddi.com/news/detail/kddi_nr-1182_4741.html',
  },
  {
    date: '2026-05-22',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'unifi',
    changeType: 'added',
    summary:
      'LINE NEXT officially adopted JPYC in its Unifi wallet, so JPYC on Kaia can be used from the LINE app (payments and transfers to follow); added to the directory.',
    summaryJa:
      'LINE NEXT のウォレット「Unifi」が JPYC を正式採用し、LINE アプリから Kaia 上の JPYC を使えるように (決済・送金は順次)。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000318.000054018.html',
  },
  {
    date: '2026-10-06',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'myna-wallet',
    changeType: 'added',
    summary:
      'Mina Wallet, a non-custodial wallet verified with the My Number Card, was added to the directory: from v1.2.2 it completes JPYC issuance and redemption inside the app through the JPYC EX integration.',
    summaryJa:
      'マイナンバーカードで本人確認するノンカストディアルの「マイナウォレット」をディレクトリに追加。v1.2.2 以上で JPYC EX 連携により、アプリ内で JPYC の発行・償還まで完結する。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000013.000125732.html',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'startale-app',
    changeType: 'added',
    summary:
      'Startale App, an app for swaps and payments with Startale USD (USDSC) on Soneium and USDC deposits via Earn, was added to the directory.',
    summaryJa:
      'Soneium 上の Startale USD (USDSC) のスワップ・決済と、Earn での USDC 入金に使える「Startale App」をディレクトリに追加。',
    sourceUrl: 'https://startale.com/',
  },
  {
    date: '2026-01-28',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'hashport-wallet-for-biz',
    changeType: 'added',
    summary:
      'HashPort Wallet for Biz, a stablecoin payment service for businesses, was added to the directory (service started 2026-01-28; no payment, monthly or registration fees for merchants).',
    summaryJa:
      '企業向けステーブルコイン決済「HashPort Wallet for Biz」をディレクトリに追加 (2026-01-28 提供開始・加盟店の決済手数料・月額・登録料は無料)。',
    sourceUrl: 'https://wallet.hashport.com/news/forbiz',
  },
  {
    date: '2026-07-13',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'netstars-stablecoin-pay',
    changeType: 'added',
    summary:
      'NetStars Stablecoin Pay, a stablecoin payment service for StarPay merchants (USDC, USDT and JPYC on Solana and Polygon; merchant fee 0.98%), was added to the directory.',
    summaryJa:
      'ネットスターズの StarPay 加盟店向け「Stablecoin Pay」(USDC・USDT・JPYC を Solana/Polygon で受付・加盟店手数料 0.98%) をディレクトリに追加。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000185.000019526.html',
  },
  {
    date: '2025-11-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'hashport-card',
    changeType: 'added',
    summary:
      'HashPort Card, a credit card with Nudge whose balance can be repaid in JPYC, was added to the directory (issuance started 2025-11-21; rewards in JPYC on Avalanche).',
    summaryJa:
      'HashPort とナッジのクレジットカード「HashPort カード」をディレクトリに追加 (2025-11-21 発行開始・JPYC で返済でき、還元は Avalanche の JPYC)。',
    sourceUrl: 'https://wallet.hashport.com/news/crypto_credit_card',
  },
  {
    date: '2026-05-26',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'diners-trust-club-jpyc',
    changeType: 'added',
    summary:
      'Diners Club / TRUST CLUB reward points became exchangeable for JPYC on HashPort Wallet (Sumitomo Mitsui Trust Club, JPYC and HashPort); the service was added to the directory.',
    summaryJa:
      'ダイナースクラブ / TRUST CLUB のリワードポイントを HashPort Wallet 上で JPYC に交換できる仕組みをディレクトリに追加 (三井住友トラストクラブ・JPYC・HashPort の共同・2026-06-01 開始)。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000320.000054018.html',
  },
  {
    date: '2026-07-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'uniple-checkout',
    changeType: 'added',
    summary:
      'uniple checkout, a plugin that adds JPYC payments to e-commerce sites (technical preview for x402 product sync and Hosted MCP), was added to the directory.',
    summaryJa:
      'EC サイトに JPYC 決済を足すプラグイン「uniple checkout」をディレクトリに追加 (2026-07-21 提供開始・x402 の商品同期と Hosted MCP はテクニカルプレビュー)。',
    sourceUrl: 'https://uniple.io/?lang=ja',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'jpysc',
    changeType: 'added',
    summary:
      'JPYSC, a yen-pegged stablecoin issued by SBI Shinsei Trust Bank (currently tradable at SBI VC Trade, held in-account only), was added to the directory.',
    summaryJa:
      'SBI 新生信託銀行が発行する日本円連動ステーブルコイン「JPYSC」をディレクトリに追加 (現在は SBI VC トレードで売買でき、保有は口座内に限る)。',
    sourceUrl: 'https://www.sbivc.co.jp/jpysc',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'startale-usd',
    changeType: 'added',
    summary:
      'Startale USD (USDSC), a USD-pegged stablecoin issued by Startale Group on the M0 platform and offered on Soneium, was added to the directory.',
    summaryJa:
      'Startale Group が M0 の基盤で発行し Soneium 上で提供する米ドル連動ステーブルコイン「Startale USD (USDSC)」をディレクトリに追加。',
    sourceUrl: 'https://usd.startale.com/',
  },
  {
    date: '2026-09-16',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'arc',
    changeType: 'added',
    summary:
      'Circle launched the Arc public mainnet, an L1 where network fees are paid in USDC (SBI Group and Sumitomo Corporation are founding validators); Arc was added to the directory.',
    summaryJa:
      'Circle が L1「Arc」のパブリックメインネットを開始 (ネットワーク手数料は USDC・SBI グループと住友商事が創設バリデーター)。ディレクトリに追加。',
    sourceUrl: 'https://www.circle.com/pressroom/circle-launches-arc-mainnet-an-economic-operating-system-for-the-internet',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'soneium',
    changeType: 'added',
    summary:
      'Soneium, an Ethereum layer 2 (mainnet chain ID 1868) where Startale USD (USDSC) circulates, was added to the directory.',
    summaryJa:
      'Startale USD (USDSC) が流通する Ethereum のレイヤー 2「Soneium」(メインネット chain ID 1868) をディレクトリに追加。',
    sourceUrl: 'https://docs.soneium.org/docs/builders/overview',
  },
  {
    date: '2026-07-05',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'erpc-x402-solana-rpc',
    changeType: 'added',
    summary:
      'ERPC x402 Solana RPC, a Solana RPC billed per use via x402 in USDC (Validators DAO and ELSOUL LABO; settled through the Coinbase CDP facilitator), was added to the directory.',
    summaryJa:
      'Solana の RPC を x402 と USDC で従量課金する「ERPC x402 Solana RPC」をディレクトリに追加 (Validators DAO と ELSOUL LABO・決済は Coinbase CDP の facilitator)。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000483.000105962.html',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'circle-gateway',
    changeType: 'added',
    summary:
      'Circle Gateway, a developer service for one USDC balance across chains with gas-free x402 nanopayments (minimum 0.000001 USD), was added to the directory.',
    summaryJa:
      '複数チェーンの USDC 残高をまとめ、x402 のガス不要の少額支払い (最小 0.000001 ドル) を提供する「Circle Gateway」をディレクトリに追加。',
    sourceUrl: 'https://developers.circle.com/gateway',
  },
  {
    date: '2026-10-21',
    collectedAt: '2026-10-21',
    scopes: ['jpyc-services'],
    slug: 'coinbase-x402-facilitator',
    changeType: 'added',
    summary:
      'Coinbase CDP x402 Facilitator, a hosted facilitator that verifies and settles x402 payments (1,000 free per month, then 0.001 USD each), was added to the directory.',
    summaryJa:
      'x402 の支払いを検証・精算する Coinbase のホスト型 facilitator をディレクトリに追加 (毎月 1,000 件まで無料・超過分は 1 件 0.001 ドル)。',
    sourceUrl: 'https://docs.cdp.coinbase.com/x402/seller/facilitator',
  },
  // ── 週次更新 第 11 回 (2026-10-27) ──
  {
    // JPYC 社 PR TIMES (覚書の締結日は 2026-10-20・発表は 10/21)。決済スコープには入れない (PoC に向けた協業の
    // 発表で、決済サービスの開始ではない)。Unifi のエントリは事実が変わらないので、このイベントだけにする。
    date: '2026-10-21',
    collectedAt: '2026-10-27',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'partnership',
    assets: ['JPYC'],
    summary:
      'JPYC Inc. signed a memorandum of understanding (dated 2026-10-20) on a business partnership with SBJ Bank and LINE NEXT, to work toward a proof of concept (PoC) of a bank-account-linked top-up function using JPYC. SBJ Bank provides bank accounts and banking infrastructure, LINE NEXT digital wallets including Unifi, and JPYC Inc. technical support for issuance and redemption. The PoC start date, chains and fees are not disclosed.',
    summaryJa:
      'JPYC 社が SBJ 銀行・LINE NEXT と業務提携に関する覚書を締結 (2026-10-20 付)。JPYC を使った銀行口座連携型のチャージ機能の概念実証 (PoC) に向けて協業する。SBJ 銀行は銀行口座とバンキングインフラ、LINE NEXT は Unifi を含むデジタルウォレット、JPYC 社は発行・償還の技術支援を担う。PoC の開始時期・対象チェーン・手数料は未公表。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000333.000054018.html',
  },
  {
    // Kaia Japan 公式 X の記事 (本文は fxtwitter API で確認)。10/14 の発表 (上の 10/14 の行・PR TIMES
    // 000000029.000154579 で「Epoch 4 = ブロック高 230,342,400 から」) どおり Epoch 4 が始まったことの記録。
    // 同じ記事にある未払いの CR 報酬 (KAIA) のバーンは KAIA 自体の話なので書かない。
    // 差分は feature にする: 記事は「Epoch 3 までは USDT のみ → JPYC も対象」と前後を明示するが、assets
    // (= Kaia の対応ステーブルコイン) に書くと「Kaia は USDT だけだった」と読めてしまう。
    date: '2026-10-21',
    collectedAt: '2026-10-27',
    scopes: ['jpyc-services'],
    slug: 'kaia',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    chains: ['kaia'],
    diffs: [{ field: 'feature', previousValue: null, currentValue: 'contribution-reward-jpyc' }],
    summary:
      'Epoch 4 of Contribution Reward (CR) Mission 1 started at block 230,342,400, as announced on 2026-10-14: JPYC deposited in Unifi is now recognised as a contribution on the same basis as USDT (through Epoch 3, only USDT deposited in SuperEarn or Unifi counted). Deposits made during Epochs 1 to 3 are not counted retroactively, and a setup completed after that block is recognised from the next period.',
    summaryJa:
      '2026-10-14 の発表どおり、貢献報酬 (CR) Mission 1 の Epoch 4 がブロック高 230,342,400 から開始。Unifi に預け入れた JPYC が USDT と同じ基準で貢献の認定対象になった (Epoch 3 までは SuperEarn か Unifi に預けた USDT のみ)。Epoch 1〜3 の期間の預け入れには遡って適用されず、そのブロック到達後に設定を終えた場合は次の Period から認定される。',
    sourceUrl: 'https://x.com/KaiaChain_JP/status/2112758503282823279',
  },
  {
    // PR TIMES (2026-10-21 10:00)。決済スコープには入れない。決済スコープは現況行 (PAYMENT_PROVIDERS) で追う
    // 決済事業者のイベントで、新しい事業者は加盟店決済の提供か実証が具体的になった時点で足す。今回は実店舗決済との
    // 連携を「検討」する基本合意で、具体策は今後公表 (SBI VC トレードは交換業者として jpyc-services で追う)。
    date: '2026-10-21',
    collectedAt: '2026-10-27',
    scopes: ['jpyc-services'],
    slug: 'sbi-vc-trade',
    changeType: 'updated',
    changeCategory: 'partnership',
    summary:
      'SBI XDC Network APAC and SBI VC Trade signed a memorandum of understanding with Shinhan Card (South Korea) toward a blockchain-based global payment ecosystem. The three companies plan to study cross-border payments using stablecoins and, through pilots, how digital assets including yen-denominated stablecoins can be linked with in-store payment services. Specific initiatives are to be announced later.',
    summaryJa:
      'SBI XDC Network APAC と SBI VC トレードが、韓国の Shinhan Card とブロックチェーン基盤のグローバル決済エコシステム構築に向けた基本合意書 (MOU) を締結。3 社はステーブルコインを使ったクロスボーダー決済や、円建てステーブルコインをはじめとするデジタルアセットと実店舗決済サービスの連携の可能性を、実証実験を通じて検討する予定。具体的な取り組みは今後順次公表。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000225.000059421.html',
  },
  {
    date: '2026-10-27',
    collectedAt: '2026-10-27',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-10-27',
    collectedAt: '2026-10-27',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (both still dated 2026-08-26): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (いずれも 2026-08-26 のまま) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-27',
    collectedAt: '2026-10-27',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (both still dated 2026-08-26): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (いずれも 2026-08-26 のまま) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-27',
    collectedAt: '2026-10-27',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    // 府のページと採択一覧 (PDF) にあるのは実施時期と規模だけ。手数料 1.0% の出典は Mi&T の自社リリース (8/31) なので、
    // この再確認の文には書かない (府のページで確かめたことにしない)。
    summary:
      'Re-verified on the Osaka Prefecture page and its award list (both still dated 2026-08-26): Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページと交付決定事業一覧 (いずれも 2026-08-26 のまま) で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-10-27',
    collectedAt: '2026-10-27',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no stablecoin announcement after the 2026-09-11 Kaia MOU (the later items, Stripe on 2026-09-30 and teppay on 2026-10-06, are about code payments); no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降、ステーブルコインの発表なし (その後の 9/30 の Stripe と 10/06 の teppay はコード決済の話)。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  {
    date: '2026-10-27',
    collectedAt: '2026-11-02',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    summary:
      'On the first anniversary of JPYC issuance and JPYC EX (2026-10-27), JPYC Inc. said cumulative issuance had passed 12 billion yen and accounts opened had passed 28,000, as of October 2026.',
    summaryJa:
      'JPYC の発行開始と JPYC EX の提供開始から 1 年 (2026-10-27) にあわせ、JPYC 株式会社が 2026 年 10 月現在で累計発行額 120 億円・口座開設数 2.8 万件を突破したと公表。',
    sourceUrl: 'https://x.com/jpyc_official/status/2114930458345803886',
  },
  {
    date: '2026-10-27',
    collectedAt: '2026-11-02',
    scopes: ['jpyc-services'],
    slug: 'jpysc',
    changeType: 'updated',
    changeCategory: 'partnership',
    summary:
      'SBI Holdings and Startale signed a basic agreement with BlackRock to study linking tokenized money market funds with JPYSC across technology and infrastructure, business and distribution, and regulation and market development.',
    summaryJa:
      'SBI ホールディングスと Startale が BlackRock と基本合意。トークン化 MMF と JPYSC の連携の可能性を、技術・インフラ、事業・販売、規制・市場整備の 3 領域で検討する。',
    sourceUrl: 'https://www.sbigroup.co.jp/news/2026/1027_16682.html',
  },
  {
    date: '2026-10-28',
    collectedAt: '2026-11-02',
    scopes: ['jpyc-services'],
    slug: 'jpysc',
    changeType: 'updated',
    changeCategory: 'partnership',
    summary:
      'SBI Holdings and CRB Group, the parent of Cross River Bank, signed a basic agreement on a strategic partnership and a planned joint venture in Japan; one area of collaboration is adding JPYSC to the Cross River platform as a settlement means for institutional, cross-border and tokenized-asset transactions, subject to further talks, final agreements and regulatory approvals.',
    summaryJa:
      'SBI ホールディングスが Cross River Bank の親会社 CRB Group と、戦略的業務提携と日本での合弁会社設立に向けて基本合意。協業の 1 つに、JPYSC を機関投資家向け取引・クロスボーダー取引・トークン化資産の取引の決済手段として Cross River のプラットフォームへ導入することがある。今後の協議・最終契約・日米の許認可等が前提。',
    sourceUrl: 'https://www.sbigroup.co.jp/news/2026/1028_16686.html',
  },
  {
    // 還付の受け取りで店舗の決済ではないので決済スコープに入れない。開始は発表の予定どおりと書き、稼働は断定しない。
    date: '2026-10-29',
    collectedAt: '2026-11-02',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    chains: ['avalanche'],
    summary:
      'Japan Tax Free announced that its JapanRefund service will let visitors choose JPYC to receive tax refunds on tax-free purchases made on or after 2026-11-01, when the refund system starts, using UPBOND wallet infrastructure and Avalanche C-Chain; JPYC arrives after the customs check at departure and refund processing.',
    summaryJa:
      '日本免税が、免税還付サービス JapanRefund で訪日客が還付金の受取方法に JPYC を選べるようにすると発表。対象はリファンド方式が始まる 2026-11-01 以降の免税購入で、UPBOND のウォレット基盤と Avalanche の C-Chain を使う。JPYC が届くのは出国時の税関確認と還付処理の完了後。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000006.000151022.html',
  },
  {
    // 終了するのは iOS/Android のアプリ版。ディレクトリの掲載は 9/30 開始の au PAY ミニアプリで、エントリの事実は変えない。
    // changeCategory を closure にしない (分類だけ見る買い手が、ミニアプリまで終わったと読むため)。
    date: '2026-10-30',
    collectedAt: '2026-11-02',
    scopes: ['jpyc-services'],
    slug: 'alpha-u-wallet',
    changeType: 'updated',
    changeCategory: 'update',
    diffs: [{ field: 'feature', previousValue: 'ios-android-app', currentValue: 'ios-android-app-end-announced' }],
    summary:
      'αU wallet announced that its iOS/Android app version would end service at 12:00 on 2026-10-30 and asked holders to migrate assets, as NFTs and crypto assets can no longer be viewed or managed after that; the notice covers the app version, and this directory lists the au PAY mini app (see the 2026-09-30 event).',
    summaryJa:
      'αU wallet が、iOS/Android アプリ版のサービスを 2026-10-30 12:00 で終了すると告知。以後は保有する NFT・暗号資産の閲覧・管理ができなくなるとして、資産の移行を案内している。告知の対象はアプリ版で、このディレクトリの掲載は au PAY ミニアプリ (2026-09-30 のイベントを参照)。',
    sourceUrl: 'https://x.com/alphau_official/status/2115941757271609578',
  },
  {
    date: '2026-10-30',
    collectedAt: '2026-11-02',
    scopes: ['jpyc-services'],
    slug: 'jpysc',
    changeType: 'updated',
    changeCategory: 'partnership',
    summary:
      'SBI Holdings and Sumitomo Mitsui Financial Group signed a capital and business alliance to jointly study stablecoin use, including JPYSC, and agreed that SMBC Group will take a 5% stake in SBI Startale Marketing.',
    summaryJa:
      'SBI ホールディングスと三井住友フィナンシャルグループが、JPYSC をはじめとするステーブルコインの活用を共同で検討する資本業務提携を締結。SMBC グループが SBI Startale Marketing へ 5% 出資することでも合意した。',
    sourceUrl: 'https://www.sbigroup.co.jp/news/2026/1030_16698.html',
  },
  {
    // 銘柄名は発表にない → assets を書かない。TIS の改称後の社名で別の行にする (過去の provider は書き換えない)。
    date: '2026-10-30',
    collectedAt: '2026-11-02',
    scopes: ['stablecoin-payments'],
    provider: 'TISI / CARDNET',
    changeType: 'added',
    changeCategory: 'pilot',
    summary:
      'TISI and CARDNET reported a stablecoin payment pilot at a staffed register in a staff cafeteria in Takadanobaba (2026-09-01 to 2026-09-08): 62 participants completed 137 payments in yen- and US dollar-denominated stablecoins (token names not published), with merchant settlement, reconciliation and accounting also tested; TISI aims to commercialize its stablecoin payment support service within fiscal 2027.',
    summaryJa:
      'TISI と日本カードネットワーク (CARDNET) が、高田馬場の社員食堂の有人レジで行ったステーブルコイン決済の実証の結果を発表 (2026-09-01〜09-08)。62 名が日本円建てと米ドル建ての決済を計 137 件完了 (銘柄名は非公表)。加盟店精算・取引突合・経理まで検証し、TISI は「ステーブルコイン決済支援サービス」の 2027 年度中の事業化を目指す。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000001991.000011650.html',
  },
  {
    date: '2026-11-02',
    collectedAt: '2026-11-02',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-11-02',
    collectedAt: '2026-11-02',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-02',
    collectedAt: '2026-11-02',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-02',
    collectedAt: '2026-11-02',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    // 府のページと採択一覧 (PDF) にあるのは実施時期と規模だけ。手数料 1.0% の出典は Mi&T の自社リリース (8/31) なので、
    // この再確認の文には書かない (府のページで確かめたことにしない)。
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-02',
    collectedAt: '2026-11-02',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no stablecoin announcement after the 2026-09-11 Kaia MOU (the later items, Stripe on 2026-09-30 and teppay on 2026-10-06, are about code payments); no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降、ステーブルコインの発表なし (その後の 9/30 の Stripe と 10/06 の teppay はコード決済の話)。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  {
    // 年率と期間 (3 つのコース) は書かない: 出典のとおり募集状況やマーケット環境等で変わる場合があり、利回りの案内にも読まれるため。
    // 残高の公表値だけを事実として残す。
    date: '2026-11-02',
    collectedAt: '2026-11-05',
    scopes: ['jpyc-services'],
    slug: 'jpysc',
    changeType: 'updated',
    changeCategory: 'update',
    summary:
      'SBI VC Trade said that, as of 2026-11-02, the balance of its JPYSC Lending service (customers lend their JPYSC to SBI VC Trade for a fee) had passed 10 billion yen and its total JPYSC balance (on-chain plus lending) had passed 30 billion yen; JPYSC is handled only in its VCTRADE service, not BITPOINT.',
    summaryJa:
      'SBI VC トレードが、2026-11-02 時点で「JPYSC レンディング (貸コイン)」(保有する JPYSC を同社に貸し出し、賃借料を受け取るサービス) の残高が 100 億円、JPYSC の取扱残高 (オンチェーンの残高とレンディングの残高の合計) が 300 億円を超えたと発表。取扱いは VCTRADE サービスだけで、BITPOINT サービスは対象外。',
    sourceUrl: 'https://www.sbigroup.co.jp/news/2026/1102_16704.html',
  },
  {
    date: '2026-11-05',
    collectedAt: '2026-11-05',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-11-05',
    collectedAt: '2026-11-05',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-05',
    collectedAt: '2026-11-05',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-05',
    collectedAt: '2026-11-05',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    // 府のページと採択一覧 (PDF) にあるのは実施時期と規模だけ。手数料 1.0% の出典は Mi&T の自社リリース (8/31) なので、
    // この再確認の文には書かない (府のページで確かめたことにしない)。
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-05',
    collectedAt: '2026-11-05',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no stablecoin announcement after the 2026-09-11 Kaia MOU (the later items, Stripe on 2026-09-30 and teppay on 2026-10-06, are about code payments, and the 2026-11-02 item is a self-order system for a university cafeteria); no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降、ステーブルコインの発表なし (その後の 9/30 の Stripe と 10/06 の teppay はコード決済、11/02 は大学の学生食堂へのセルフオーダーの導入の話)。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  // ── 第 14 回週次更新 (収集 2026-11-09・収集窓 2026-11-05〜11-09) ──
  {
    // 告知の時点の事実 (予定) だけを書く。実施・完了は書かない (第 12 回の監査: 予告を「終わった」と書かない)。
    // 10/17 の臨時メンテ (announce-0042) と同じ扱いの運用情報。日付は記事の作成日 (2026-11-06 7:31)。
    date: '2026-11-06',
    collectedAt: '2026-11-09',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC EX announced unscheduled system maintenance planned for 14:00 to 17:00 JST on 2026-11-10, during which the various JPYC EX services, including issuance and redemption, will be unavailable; service resumes once the maintenance is complete. No reason was published.',
    summaryJa:
      'JPYC EX が 2026-11-10 (火) 14:00〜17:00 (予定) の臨時メンテナンスを告知。期間中は発行・償還を含む JPYC EX の各種サービスが利用不可で、完了しだい再開するとしている。理由は公表なし。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0047',
  },
  // ── 2026-11-09 (臨時): Aegis のサービス終了。自社面の観測 (2026-11-09 にサイトと有料 API の 410 を確認) ──
  {
    date: '2026-11-08',
    collectedAt: '2026-11-09',
    scopes: ['jpyc-services'],
    slug: 'aegis-ai',
    changeType: 'removed',
    changeCategory: 'closure',
    summary:
      'Aegis ended its service on 2026-11-08. Its site now shows an end-of-service notice, and its x402 briefing API (JPYC and USDC) no longer answers with 402.',
    summaryJa:
      'Aegis が 2026-11-08 にサービスを終了。サイトは終了の告知に変わり、x402 のブリーフィング API (JPYC・USDC) も 402 を返さなくなった。',
    sourceUrl: 'https://aegis-ai.xyz/',
  },
  // ── 第 14 回週次更新の verified (2026-11-09) ──
  {
    date: '2026-11-09',
    collectedAt: '2026-11-09',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-11-09',
    collectedAt: '2026-11-09',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-09',
    collectedAt: '2026-11-09',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-09',
    collectedAt: '2026-11-09',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    // 府のページと採択一覧 (PDF) にあるのは実施時期と規模だけ (手数料は書かない・第 10 回の記入ルール)。
    // 11 月中旬の開始の公式発表は、Mi&T の PR TIMES (最新 2026-08-31) にもまだ無い。
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-08-26, unchanged) and its award list: Mi&T pilot schedule (mid-November 2026 to mid-March 2027, about five shops) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-08-26 のまま) と交付決定事業一覧で再確認: Mi&T の実証の予定 (2026 年 11 月中旬〜2027 年 3 月中旬・5 店舗程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-09',
    collectedAt: '2026-11-09',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the NetStars news list: no stablecoin announcement after the 2026-09-11 Kaia MOU (the two new items, a tax-free refund remittance service on 2026-11-05 and stronger online payment security for StarPay on 2026-11-06, are not about stablecoins; the StarPay item mentions stablecoins only in its standard description of StarPay); no launch date, fee or chain change published for Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降、ステーブルコインの発表なし (新しい 2 件、11/05 の新免税制度に対応する免税送金サービスの開始と 11/06 の StarPay のオンライン決済のセキュリティ強化は、ステーブルコインの話ではない。StarPay の記事がステーブルコインに触れるのは、StarPay の定型の紹介文だけ)。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  // ── 第 15 回週次更新 (収集 2026-11-18・収集窓 2026-11-09〜11-18) ──
  {
    // 11/06 に告知した 14:00〜17:00 のメンテの完了 (announce-0047 の本文が【完了】に書き換わった・公式 X 11/10 17:12) と、
    // 同じ日の夜の臨時メンテ (announce-0048・公式 X 21:05 / 23:19) を 1 行にする (slug+date+changeType の鍵が 11/10 で
    // 衝突しないため)。臨時メンテの理由と時刻は公式お知らせの原文どおり (JST)。
    date: '2026-11-10',
    collectedAt: '2026-11-18',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      "The JPYC EX maintenance announced for 14:00 to 17:00 JST on 2026-11-10 was completed at 17:00, and all of the suspended services became available again. From 20:47 JST the same day, JPYC EX ran unscheduled maintenance due to a temporary suspension of GMO Aozora Net Bank's bank API service: logging in, new issuance and redemption reservations, and issuance and redemption processing on all networks were unavailable, while account opening stayed available. Service resumed at 23:14 JST; deposits and transfers for issuance or redemption made during the maintenance are processed in order. Sources: the completion at 17:00 is from https://faq.jpyc.co.jp/s/article/announce-0047 and the official post https://x.com/jpyc_official/status/2120067143442354560; the unscheduled maintenance is from the source URL of this event.",
    summaryJa:
      '2026-11-10 14:00〜17:00 (予定) と告知していた JPYC EX のメンテナンスは 17:00 に完了し、停止していたサービスはすべて通常どおり利用可能に。同日 20:47 からは、GMO あおぞらネット銀行の銀行 API サービスの一時停止に伴う臨時メンテナンスを実施 (マイページへのログイン・発行と償還の新規予約・全ネットワークの発行と償還の処理が利用不可で、アカウント開設は利用可)。23:14 にサービスを再開し、メンテナンス中の発行・償還に関する入金・入庫は順次処理するとしている。出典: 17:00 の完了は https://faq.jpyc.co.jp/s/article/announce-0047 と公式 X の投稿 https://x.com/jpyc_official/status/2120067143442354560、臨時メンテナンスはこのイベントの sourceUrl。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0048',
  },
  {
    // デジタルガレージのニュースリリース (2026-11-10)。決済スコープだけに載せる (ディレクトリの dg-sps エントリにも chains の arc を足した)。
    // 一次ソースは前の対応チェーン (Base) を書いていないので diffs は付けない (現況行の chains には arc を足す・Base は
    // 8/10 のリリースの記録)。リリースに JPYC を Arc で扱う記述は無いので、JPYC には触れない。
    date: '2026-11-10',
    collectedAt: '2026-11-18',
    scopes: ['stablecoin-payments'],
    slug: 'dg-sps',
    provider: 'DG Stablecoin Payment Service',
    changeType: 'updated',
    changeCategory: 'chains_change',
    assets: ['USDC'],
    chains: ['arc'],
    summary:
      'Digital Garage signed an MOU with a Circle affiliate to explore collaboration on expanding the use of stablecoin payments in Japan. Under the MOU, DG Stablecoin Payment Service newly supports Arc, the L1 blockchain built by Circle, so payment providers that adopt DG SPS can offer USDC payments on Arc without additional system development. Digital Garage said it has started providing DG SPS to JCB, one of its early-provision partners, and plans to introduce it in turn at its payment subsidiary DG Financial Technology (DGFT).',
    summaryJa:
      'デジタルガレージが Circle の関連会社と、日本でのステーブルコイン決済の利用拡大に向けた協業の機会を探る基本合意書 (MOU) を締結。これに基づき DG Stablecoin Payment Service が Circle の L1 ブロックチェーン「Arc」に新たに対応し、DG SPS を採用する決済事業者は追加のシステム開発なしで Arc 上の USDC 決済を提供できるようになった。DG SPS は先行提供先の JCB への提供を開始しており、決済子会社の DG フィナンシャルテクノロジー (DGFT) へも順次導入する予定。',
    sourceUrl: 'https://www.garage.co.jp/pr/release/20261110/',
  },
  {
    // 11/10 の夜と同じ理由で再び実施した臨時メンテ (announce-0049・公式 X 11/11 1:32 / 8:36)。日付は告知の日 (11/11)。
    // お知らせの本文は 11/11 を「(火)」と書いているが公式 X は「(水)」なので、曜日は書かない。
    date: '2026-11-11',
    collectedAt: '2026-11-18',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      "Due to the temporary suspension of GMO Aozora Net Bank's bank API service, JPYC EX again ran unscheduled maintenance from 01:30 JST on 2026-11-11, with the same services unavailable as in the unscheduled maintenance of 2026-11-10 (account opening stayed available). Service resumed at 08:35 JST the same day and all services became available; deposits and transfers for issuance or redemption made during the maintenance are processed in order.",
    summaryJa:
      'GMO あおぞらネット銀行の銀行 API サービスの一時停止に伴い、JPYC EX が 2026-11-11 1:30 から再び臨時メンテナンスを実施 (利用できないサービスは 11/10 の臨時メンテナンスと同じで、アカウント開設は利用可)。同日 8:35 にサービスを再開し、すべてのサービスが利用可能に。メンテナンス中の発行・償還に関する入金・入庫は順次処理するとしている。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0049',
  },
  {
    // Mi&T の PR TIMES (2026-11-11 14:19)。発表の時点の予定として書く (「開始した」とは書かない)。大阪府のページも
    // 同じ 11/11 に、この実証の公表ページ (11/16 から 2027 年 3 月中旬までを予定) を載せた (補助の出典)。
    // 8/31 の手数料 1.0% の行とは別の事実 (開始日・アプリ名・チェーン・1.0% の内訳・先行パイロット)。前後の値を明示する
    // 記述は無いので diffs は付けない (現況行の chains・startedAt・sourceUrl は同じ PR で更新)。
    date: '2026-11-11',
    collectedAt: '2026-11-18',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'updated',
    changeCategory: 'pilot',
    assets: ['JPYC'],
    chains: ['kaia'],
    summary:
      'Mi&T announced that it would start offering Matane, its JPYC payment app for physical stores, at restaurants and shops around Osaka Metropolitan University from 2026-11-16, as its Osaka Prefecture-subsidized pilot, running until mid-March 2027 (planned). Merchants bear 1.0% in total (a 0.5% infrastructure fee plus 0.5% that funds rewards to users), 0.5% is automatically returned to the payer at checkout, and the system side covers network fees. Matane currently supports JPYC on Kaia. A preliminary pilot was run at stalls during the university festival from 2026-10-30 to 2026-11-01. The Osaka Prefecture page, updated on 2026-11-11, also lists the pilot as planned from 2026-11-16 to mid-March 2027.',
    summaryJa:
      'Mi&T が、JPYC で支払う実店舗向けの決済アプリ「Matane」を 2026-11-16 から大阪公立大学周辺の飲食店・小売店で提供すると発表。大阪府補助の実証として、2027 年 3 月中旬まで (予定) 実施する。店舗の負担は合計 1.0% (インフラ利用料 0.5% と利用者還元の原資 0.5%) で、支払った利用者には 0.5% が自動で還元され、ネットワーク手数料はシステム側が負担する。対応は現時点で Kaia 上の JPYC。2026-10-30〜11-01 の大学の学園祭の模擬店で先行パイロットを実施済み。大阪府のページも 2026-11-11 の更新で、この実証を 2026-11-16 から 2027 年 3 月中旬までの予定として載せている。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000005.000187870.html',
  },
  {
    // SBI ホールディングスのニュースリリース (2026-11-13)。決済スコープには入れない (金融機関の間の国際送金の PoC に
    // 向けた基本合意で、加盟店の決済ではない)。具体的なサービス内容・提供時期は「今後の協議により決定」。
    date: '2026-11-13',
    collectedAt: '2026-11-18',
    scopes: ['jpyc-services'],
    slug: 'jpysc',
    changeType: 'updated',
    changeCategory: 'partnership',
    summary:
      'SBI Holdings signed an MOU with the National Bank of Cambodia (NBC) to jointly run a proof of concept (PoC) toward a next-generation Japan-Cambodia cross-border remittance and settlement system that uses JPYSC as the settlement layer between financial institutions. The PoC is a closed-loop, end-to-end test examining regulation, systems and business viability; NBC provides regulatory guidance and witnesses and reviews the PoC, while SBI group companies build and run it, with SBI VC Trade handling JPYSC on the Japan side. JPYSC is meant only for settlement between financial institutions, so remitting customers would see no change. Service details and timing are to be decided in further talks.',
    summaryJa:
      'SBI ホールディングスがカンボジア国立銀行 (NBC) と、JPYSC を金融機関同士の決済レイヤーに使う日本・カンボジア間の次世代の国際送金・資金決済システムの構築に向けて、実証実験 (PoC) を共同で行う基本合意書 (MOU) を締結。PoC はクローズドループのエンドツーエンドで行い、規制・システム・事業性を検証する。NBC は規制面のガイダンスと実証の立会い・レビューを担い、SBI グループ各社がシステムの構築から実証までを担う (日本側の JPYSC の取扱いは SBI VC トレード)。JPYSC は金融機関同士の決済に使う想定で、送金する利用者の体験は変わらない。具体的なサービス内容・提供時期は今後の協議で決める。',
    sourceUrl: 'https://www.sbigroup.co.jp/news/2026/1113_16737.html',
  },
  {
    // HashPort 公式 X (2026-11-17 11:42 JST)。日本国外からの利用の一時停止と再開を、再開の告知 1 本で記録する。
    // 期間と時刻は告知の原文どおり (どちらも「頃」)。
    date: '2026-11-17',
    collectedAt: '2026-11-18',
    scopes: ['jpyc-services'],
    slug: 'hashport-wallet',
    changeType: 'updated',
    changeCategory: 'update',
    summary:
      'HashPort said that HashPort Wallet can be used again from outside Japan from around 11:00 JST on 2026-11-17, with all features available there as usual. Use from outside Japan had been suspended from around 13:00 JST on 2026-10-30 until then.',
    summaryJa:
      'HashPort が、日本国外からの HashPort Wallet の利用を 2026-11-17 11:00 頃に再開したと告知。国外からもすべての機能を通常どおり使える。国外からの利用は 2026-10-30 13:00 頃から一時停止していた。',
    sourceUrl: 'https://x.com/hashport_io/status/2122520608919667095',
  },
  // ── 第 15 回週次更新の verified (2026-11-18) ──
  {
    date: '2026-11-18',
    collectedAt: '2026-11-18',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified against the FSA registry of Electronic Payment Instruments Exchange Service Providers (still as of 2026-08-27): two registrants, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC); no new registration.',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧 (令和 8 年 8 月 27 日現在のまま) で再確認: 登録は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社で、新規登録なし。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    // 府のページは 2026-11-11 に更新され、新着として Mi&T の実証の公表ページが載った (上の Mi&T の行)。
    // 他の採択事業は「実証開始時期等の詳細が決定次第、順次公表」のまま。
    date: '2026-11-18',
    collectedAt: '2026-11-18',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      "Re-verified on the Osaka Prefecture page (updated 2026-11-11 with a new section on Mi&T's pilot start; for the other awarded projects, details such as start timing are to be published once decided) and its award list: HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.",
    summaryJa:
      '大阪府公式ページ (2026-11-11 の更新で Mi&T の実証開始の公表ページを追加。他の採択事業は実証開始時期等の詳細が決まりしだい順次公表) と交付決定事業一覧で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-18',
    collectedAt: '2026-11-18',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      "Re-verified on the Osaka Prefecture page (updated 2026-11-11 with a new section on Mi&T's pilot start; for the other awarded projects, details such as start timing are to be published once decided) and its award list: Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.",
    summaryJa:
      '大阪府公式ページ (2026-11-11 の更新で Mi&T の実証開始の公表ページを追加。他の採択事業は実証開始時期等の詳細が決まりしだい順次公表) と交付決定事業一覧で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-18',
    collectedAt: '2026-11-18',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      "Re-verified on the NetStars news list: no stablecoin announcement after the 2026-09-11 Kaia MOU (the two new items, a service agreement with Dandelion on 2026-11-10 for settlement in JPQR Global's planned outbound payments and StarPay's adoption on 2026-11-12 as the QR code payment gateway for Sumitomo Mitsui Card's stera terminal light, are not about stablecoins); no launch date, fee or chain change published for Stablecoin Pay.",
    summaryJa:
      'ネットスターズ公式ニュース一覧で再確認: 2026-09-11 の Kaia MOU 以降、ステーブルコインの発表なし (新しい 2 件、11/10 の Dandelion とのサービス利用契約 (JPQR Global が今後めざすアウトバウンド決済の精算に活用予定) と 11/12 の三井住友カードの決済端末「stera terminal light」の QR コード決済ゲートウェイへの StarPay の採用は、ステーブルコインの話ではない)。Stablecoin Pay の稼働日・手数料・対応チェーンの変更は未公表のまま。',
    sourceUrl: 'https://www.netstars.co.jp/news/',
  },
  // ── 第 16 回週次更新 (収集 2026-11-23・収集窓 2026-11-18〜11-23・merge は 11/24 にずれ込むので collectedAt は 11-24) ──
  {
    // JPYC 公式 X (2026-11-18 17:58 JST)。10/29 11:30 からの臨時メンテナンス (公式 X 2026-10-29 11:36 JST) は記録して
    // いなかったので、開始と継続をこの 1 行にまとめる。止まっているのは JPYC Apps (前払式支払手段「JPYC Prepaid」を使う
    // ギフトコードの販売) で、資金移動業型の JPYC と JPYC EX は通常どおり (告知の原文どおり)。エントリの事実は不変。
    date: '2026-11-18',
    collectedAt: '2026-11-24',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    // 止まっているのは JPYC Prepaid (前払式支払手段) を使うギフトコードの販売なので、イベントの資産は JPYC Prepaid
    // (エントリの tokens の jpyc ではない)。
    assets: ['JPYC Prepaid'],
    summary:
      'JPYC Inc. said that JPYC Apps remains stopped under unscheduled maintenance: as of 2026-11-18 it still has no timeline for resuming the service and the end of the maintenance is undecided, and it will announce how it will proceed once that is decided. The maintenance began at 11:30 JST on 2026-10-29 and suspended new sales of gift codes that use the prepaid payment instrument JPYC Prepaid (announced in the official post https://x.com/jpyc_official/status/2115633899305132245). JPYC EX, the service for the funds-transfer type JPYC, is operating as usual.',
    summaryJa:
      'JPYC 社が、JPYC Apps の臨時メンテナンスによるサービスの停止が続いていると告知。2026-11-18 の時点でもサービス再開の見通しは立っておらず、メンテナンスの終了時期は未定で、今後の対応は方針が決まりしだい案内するとしている。メンテナンスは 2026-10-29 11:30 に始まり、前払式支払手段「JPYC Prepaid」を利用したギフトコードの新規販売を停止している (公式 X の投稿 https://x.com/jpyc_official/status/2115633899305132245)。資金移動業型の JPYC に関するサービス (JPYC EX) は通常どおり稼働している。',
    sourceUrl: 'https://x.com/jpyc_official/status/2122977638059053408',
  },
  {
    // 日本直販の PR TIMES (2026-11-19 15:00)。決済スコープだけに載せる (自社の通販サイトで JPYC を受け取る試験導入)。
    // 本文は「導入しました」だが開始の日付は書いていないので、現況行の startedAt は null。手数料の記載はない。
    // AYET (子会社の AKBT が発行するトークン・審査と承認を経て流通する予定) の決済の開始を意味するものではない、と本文が明記している。
    date: '2026-11-19',
    collectedAt: '2026-11-24',
    scopes: ['stablecoin-payments'],
    provider: 'Nihon Chokuhan (EC pilot)',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['JPYC'],
    chains: ['polygon'],
    summary:
      'Nihon Chokuhan, a Japanese mail-order company, said it had introduced, on a trial basis, token payments with JPYC on Polygon on its own e-commerce site. After placing an order and choosing token payment, the customer receives an email with a payment link and approves the JPYC payment in MetaMask; with meta-transactions, customers do not pay network fees. The company describes this as a first step toward possible future payments with AYET, a token whose issuer is its subsidiary AKBT and which is not yet in circulation, and says it does not mean AYET payments have started.',
    summaryJa:
      '通販の日本直販が、自社の EC サイトに Polygon の JPYC によるトークン決済を試験導入したと発表。注文の手続きで「トークン決済」を選ぶと決済リンクのメールが届き、MetaMask で JPYC の支払いを承認する。メタトランザクションにより、お客様はネットワーク手数料 (ガス代) を負担しない。子会社の AKBT が発行主体のトークン「AYET」(流通前) の将来の決済を見据えた最初の一歩で、AYET による決済の開始を意味するものではないとしている。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000081.000166086.html',
  },
  {
    // JPYC EX のお知らせ announce-0050 (記事の作成 2026-11-20 1:35・公式 X 11/20 13:52 JST)。手数料・チェーン・上限は変わらない
    // ので、エントリの事実は不変。
    date: '2026-11-20',
    collectedAt: '2026-11-24',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC EX was updated on 2026-11-20. After logging in, users can open My Page without entering a one-time code; in that view, registered details such as phone number, email address and account number are partly masked, and a one-time code is still required to show them in full or to change or add them. The network name in the deposit and withdrawal history now links to the chain\'s block explorer (such as Polygonscan), each transaction in the stablecoin transaction history and the deposit and withdrawal history gained a button to copy its transaction ID, and in the deposit and withdrawal history, hovering over the "?" next to a transaction type (such as redemption deposit or redemption withdrawal) shows an explanation.',
    summaryJa:
      'JPYC EX が 2026-11-20 にアップデート。ログインすれば、ワンタイムコードを入力しなくてもマイページを開けるようになった (この表示では電話番号・メールアドレス・口座番号などの登録情報を一部伏せて表示し、すべて表示するときや変更・追加するときは従来どおりワンタイムコードが必要)。入出金履歴の「ネットワーク/TX」欄のネットワーク名が各チェーンのブロックエクスプローラー (Polygonscan など) へのリンクになり、ステーブルコイン取引履歴と入出金履歴の各取引に取引 ID のコピーボタンが付き、入出金履歴の取引の種類 (償還入庫・償還出金など) の横の「?」にカーソルを合わせると説明が表示されるようになった。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0050',
    // お知らせが前後の値を明示している変更 (「これまでは、マイページを開くたびにワンタイムコードの入力が必要でした」→
    // 「ログインすればワンタイムコードを入力しなくてもマイページを開けるように」) だけを値で書く (記入ルール)。
    diffs: [
      {
        field: 'feature',
        previousValue: 'Opening My Page after login requires a one-time code every time',
        currentValue: 'My Page opens after login without a one-time code (registered details partly masked)',
      },
    ],
  },
  {
    // Mi&T 公式 X (2026-11-23 11:11 JST)。11/16 の提供開始の後の公式の報告 (第 15 回の watchlist)。登録者の数はアプリの
    // 登録で、支払いの件数ではない。店名は投稿の表記どおりで、投稿は「新居や阿呍、丸徳、JOUR J さんで使えます」(や = 例示) なので
    // 「4 店だけ」とは書かない。現況行の事実 (stage・手数料・チェーン) は変わらない。
    date: '2026-11-23',
    collectedAt: '2026-11-24',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'updated',
    changeCategory: 'pilot',
    assets: ['JPYC'],
    summary:
      'Mi&T said on its official X account that more than 50 users had registered for its Matane payment app, listed 新居, 阿呍, 丸徳 and JOUR J as examples of shops in Nakamozu where Matane can be used, and noted the 0.5% instant cashback.',
    summaryJa:
      'Mi&T が公式 X で、決済アプリ「Matane」の登録者が 50 人を超えたと投稿。中百舌鳥で使えるお店の例として新居・阿呍・丸徳・JOUR J を挙げ、0.5% の即時キャッシュバックが付くとしている。',
    sourceUrl: 'https://x.com/miat_inc/status/2124687167368945967',
  },
  // ── 第 16 回週次更新の verified (2026-11-23) ──
  {
    date: '2026-11-23',
    collectedAt: '2026-11-24',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-11-23 was the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-11-23 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版で、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-11-23',
    collectedAt: '2026-11-24',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-11-11; for the awarded projects other than Mi&T, details such as start timing are to be published once decided) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-11-11 のまま。Mi&T 以外の採択事業は実証開始時期等の詳細が決まりしだい順次公表) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-23',
    collectedAt: '2026-11-24',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-11-11; for the awarded projects other than Mi&T, details such as start timing are to be published once decided) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-11-11 のまま。Mi&T 以外の採択事業は実証開始時期等の詳細が決まりしだい順次公表) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // ニュース一覧 (https://www.netstars.co.jp/news/) は 2026-11-23 に 404 になっていたので、トップページのお知らせ
    // (最新 8 件) で確かめた。8 件の本文でステーブルコインに触れるのは、ネットスターズと Stripe の会社紹介・StarPay の紹介の
    // 定型文だけ (文は見出しで確かめられる範囲に絞る)。
    date: '2026-11-23',
    collectedAt: '2026-11-24',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the news section of the NetStars website: none of the eight news headlines dated 2026-09-30 through 2026-11-18 reports a change to the launch date, fees or supported chains of Stablecoin Pay. The 2026-11-18 headline announces the launch of cross-border QR payments in Japan with Liquid Group through RoamQR and JPQR Global.',
    summaryJa:
      'ネットスターズ公式サイトのお知らせで再確認: 2026-09-30〜11-18 の 8 件の見出しに、Stablecoin Pay の稼働日・手数料・対応チェーンの変更を伝えるものはない。11/18 の発表は、Liquid Group との RoamQR と JPQR Global を通じた日本でのクロスボーダー QR 決済の開始を伝えている。',
    sourceUrl: 'https://www.netstars.co.jp/',
  },
  // ── 第 17 回週次更新 (収集 2026-11-29・収集窓 2026-11-24〜11-29) ──
  {
    // JPYC EX のお知らせ announce-0052 (本文は【完了】に書き換わった版・日付 2026/11/27)。予告は公式 X (11/26 11:31 JST)、
    // 完了の時刻 13:30 は公式 X の完了の投稿 (11/27 13:33 JST) による (お知らせの本文は「完了いたしました」だけで時刻なし)。
    // 停止していたすべてのサービスの再開は、お知らせの本文による。今回のお知らせに手数料・対応チェーン・上限の変更の記載は
    // ないので、エントリの事実は不変。
    date: '2026-11-27',
    collectedAt: '2026-11-29',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC EX ran scheduled maintenance from 10:00 to 13:30 JST on 2026-11-27, announced in an official post on 2026-11-26. During the maintenance all JPYC EX services were unavailable, including logging in to My Page, account opening, new issuance and redemption reservations, issuance and redemption processing on all networks, and viewing reservations, transaction history and registered details. The official completion post https://x.com/jpyc_official/status/2126172547674947914 says the maintenance was completed at 13:30 and that deposits and transfers for issuance or redemption made during the maintenance are being processed in order; the notice at the source URL of this event says all of the suspended services are available again as usual. The advance notice is the official post https://x.com/jpyc_official/status/2125779437216276842.',
    summaryJa:
      'JPYC EX が 2026-11-27 10:00〜13:30 に計画メンテナンスを実施 (11/26 に公式 X で告知)。期間中は、マイページへのログイン・アカウント開設・発行と償還の新規予約・全ネットワークの発行と償還の処理・予約内容や取引履歴と登録情報の照会を含む、すべてのサービスが利用不可。公式 X の完了の投稿 https://x.com/jpyc_official/status/2126172547674947914 によると 13:30 に完了し、メンテナンス中の発行・償還に関する入金・入庫は順次処理している。停止していたすべてのサービスが通常どおり利用可能になったことは、このイベントの出典のお知らせによる。告知は公式 X の投稿 https://x.com/jpyc_official/status/2125779437216276842。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0052',
  },
  {
    // Midnight Foundation の PR TIMES (2026-11-27 11:10)。ネットスターズ公式サイトのお知らせには 2026-11-29 の時点で載って
    // いない (トップページの最新は 11/26 のユーシーカードとの JPQR Global の取次の契約)。2026-09-03 の imToken の MOU と同じ型で
    // 決済スコープだけに載せる。合意書の全文は公開されておらず、今回の発表文は協業の対象の銘柄・開始時期・手数料を示していない
    // (USDC・USDT・JPYC は WEA JAPAN の会社概要にある既存の対応の例、2026 年 7 月は Stablecoin Pay の提供開始の時期、
    // Ethereum・Solana は検討テーマの例として出るだけ)。検討テーマのうち「承認された資産に限定した、利回りを生む資産への
    // アクセス」は、利回りの案内に読まれないよう要約に入れない。現況行の事実は変わらない。
    date: '2026-11-27',
    collectedAt: '2026-11-29',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'updated',
    changeCategory: 'partnership',
    summary:
      'Midnight Foundation, WEA JAPAN and NetStars announced that they had signed a basic agreement (MOU) to study a collaboration on stablecoin payments. The main study themes named in the announcement include fast private payment processing, a way to manage and automatically reconcile merchant balances and transaction records while keeping them confidential, security design including key protection, and privacy support for multiple blockchains such as Ethereum and Solana. The announcement does not specify target tokens, a start date or fees for the collaboration.',
    summaryJa:
      'Midnight Foundation・WEA JAPAN・ネットスターズの 3 社が、ステーブルコイン決済に関する協業の検討に向けた基本合意書 (MOU) を締結したと発表。発表は主な検討テーマとして、高速なプライベート決済処理、加盟店の残高や取引記録を秘匿したまま管理し自動で照合できる仕組み、鍵の保護などを含むセキュリティ設計、Ethereum・Solana など複数のブロックチェーンへのプライバシー対応などを挙げている。今回の発表では、協業の対象の銘柄・開始時期・手数料は公表されていない。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000004.000189466.html',
  },
  // ── 第 17 回週次更新の verified (2026-11-29) ──
  {
    date: '2026-11-29',
    collectedAt: '2026-11-29',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-11-29 was the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-11-29 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版で、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-11-29',
    collectedAt: '2026-11-29',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-11-11; for the awarded projects other than Mi&T, details such as start timing are to be published once decided) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-11-11 のまま。Mi&T 以外の採択事業は実証開始時期等の詳細が決まりしだい順次公表) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-11-29',
    collectedAt: '2026-11-29',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (still last updated 2026-11-11; for the awarded projects other than Mi&T, details such as start timing are to be published once decided) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-11-11 のまま。Mi&T 以外の採択事業は実証開始時期等の詳細が決まりしだい順次公表) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  // ── 第 18 回週次更新 (収集 2026-12-01・収集窓 2026-11-28〜12-01) ──
  {
    // x402 株式会社の PR TIMES (2026-11-27 19:01・英文 "today launched the alpha version")。決済スコープだけに載せる
    // (AgentPay402 MCP の最初の発表。11/30 の JPYC の追加を記録するときに、Fable の最終監査で見つかった backfill)。
    // 支払いは USDC だけ・Solana と Base。確認した API の件数は同社の確認の数で、利用の件数ではない。
    date: '2026-11-27',
    collectedAt: '2026-12-01',
    scopes: ['stablecoin-payments'],
    provider: 'AgentPay402 MCP (x402 Inc.)',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['USDC'],
    chains: ['solana', 'base'],
    summary:
      'x402 Inc. launched the alpha version of AgentPay402 MCP on Solana/Base, a remote MCP server for buying data from x402-enabled paid APIs one request at a time from a conversation with Claude. Payments are made in USDC only: the user opens an approval link and signs in their own wallet (Phantom, Rabby or MetaMask), the USDC is sent on chain directly from the user wallet to each API provider, and users do not need SOL or ETH for fees. The default limits are USD 0.10 per payment and USD 1.00 per 24 hours and can only be lowered. Before launch the company confirmed payments to 21 APIs from 17 providers on Solana and Base. The company says it does not hold user funds or private keys and does not sign on behalf of users.',
    summaryJa:
      'x402 株式会社が、Claude の会話から x402 対応の有料 API のデータを 1 回ごとに買えるリモート MCP「AgentPay402 MCP on Solana/Base」の α 版を公開。支払いは USDC だけで、利用者が承認リンクを開いて自分のウォレット (Phantom・Rabby・MetaMask) で署名し、USDC は利用者のウォレットから各 API の提供元へチェーン上で直接送られる。手数料用の SOL や ETH は要らない。上限は既定で 1 回 0.10 ドル・24 時間で 1.00 ドルで、下げることだけができる。公開にあたり Solana と Base で 17 社・21 の API への支払いを確認したとしている。同社は利用者の資金と秘密鍵を預からず、利用者に代わって署名もしないとしている。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000007.000188987.html',
  },
  {
    // x402 株式会社の PR TIMES (2026-11-30 09:01)。決済スコープだけに載せ、新しい社と現況行を足す (AI エージェントとの会話から
    // x402 対応の有料 API を 1 回ごとに買う MCP サーバーの α 版で、JPYC on Polygon の決済を足した)。α 版なので現況行の stage は
    // pilot。対応ネットワークの表 (Base の USDC・Solana の USDC と USDT・Polygon の JPYC と USDC と USDT) は本文による。
    // 「決済を確認した API」の件数は同社の確認の数で、利用の件数ではない。
    // 11/30 に起きたのは 11/27 に公開した α 版への JPYC on Polygon の追加なので、イベントは updated / assets_change で
    // JPYC と polygon だけを載せる (対応の全体 = Base / Solana / Polygon と USDC・USDT は現況行が持つ・Codex レビュー)。
    // 11/30 の発表は前の対応の一覧を変更前の値として書いていないので diffs は付けない (DG SPS の Arc 対応と同じ扱い)。
    date: '2026-11-30',
    collectedAt: '2026-12-01',
    scopes: ['stablecoin-payments'],
    provider: 'AgentPay402 MCP (x402 Inc.)',
    changeType: 'updated',
    changeCategory: 'assets_change',
    assets: ['JPYC'],
    chains: ['polygon'],
    summary:
      'x402 Inc. said it had started offering payments with JPYC on Polygon in the alpha version of AgentPay402 MCP, a remote MCP server for buying data from x402-enabled paid APIs one request at a time from a conversation with an AI agent such as Claude or Meta Muse. For a JPYC payment, the agent posts an approval link, and the user checks the amount in JPYC on Polygon, the API and the recipient address and signs in Rabby or MetaMask. JPYC payments are signed with EIP-3009 (transferWithAuthorization), so users do not need POL for gas. The default JPYC limits are 15 JPYC per payment and 150 JPYC per 24 hours, counted separately from USDC and USDT, and can only be lowered. The release lists Base (USDC), Solana (USDC, USDT) and Polygon (JPYC, USDC, USDT) as supported networks and says the company has so far confirmed payments with 24 APIs from 19 companies, three of them with JPYC on Polygon. The company says it does not hold user funds or private keys.',
    summaryJa:
      'x402 株式会社が、Claude や Meta の Muse などの AI エージェントとの会話から x402 対応の有料 API のデータを 1 回ごとに買えるリモート MCP「AgentPay402 MCP」の α 版で、Polygon の JPYC による決済の提供を始めたと発表。JPYC で払うときは、AI エージェントが会話に承認リンクを示し、利用者が金額 (Polygon の JPYC)・API・決済先のアドレスを確かめて Rabby か MetaMask で署名する。JPYC の決済は EIP-3009 (transferWithAuthorization) の署名で行い、利用者がガス代 (POL) を用意する必要はない。JPYC の上限は USDC・USDT とは別に数え、既定値は 1 回 15 JPYC・24 時間で 150 JPYC で、下げることだけができる。対応ネットワークは Base (USDC)・Solana (USDC・USDT)・Polygon (JPYC・USDC・USDT) で、これまでに 19 社・24 の API で決済を確認し、うち 3 件が Polygon の JPYC としている。同社は利用者の資金や秘密鍵を預からないとしている。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000008.000188987.html',
  },
  {
    // pafin の PR TIMES (2026-12-01 10:02)。決済スコープだけに載せ、新しい社と現況行を足す (暗号資産の損益計算サービス
    // 「クリプタクト」の有料プランの支払いに、自社開発のステーブルコイン決済を導入)。本文は「導入しました」「導入を開始しました」で
    // 試験とは書いていないので stage は commercial、開始の日付は書いていないので startedAt は null (日本直販の行と同じ扱い)。
    // USDC で払うときの 1% は利用者が払う為替手数料で、加盟店手数料ではない (クリプタクト自身が受け取る側)。
    date: '2026-12-01',
    collectedAt: '2026-12-01',
    scopes: ['stablecoin-payments'],
    provider: 'Cryptact (pafin)',
    changeType: 'added',
    changeCategory: 'service_launch',
    assets: ['USDC', 'JPYC'],
    chains: ['polygon'],
    summary:
      'pafin, which runs Cryptact, an automatic crypto profit and loss calculation service, said it had developed in house and introduced stablecoin payments for new purchases and upgrades of Cryptact paid plans, accepting USDC and JPYC on Polygon. Users sign with a browser extension wallet such as MetaMask and do not pay network fees; the company says payments are processed through the x402 facilitator provided by Coinbase and are sent directly from the user wallet to the company. When paying in USDC, 1% of the price is added as a currency conversion fee. The company had used BitPay for crypto payments until BitPay ended its services for Japan in December 2025.',
    summaryJa:
      '暗号資産の損益計算サービス「クリプタクト」を運営する pafin が、クリプタクトの有料プランの新規購入とアップグレードの支払いに、自社で開発したステーブルコイン決済を導入したと発表。対応は Polygon の USDC と JPYC。MetaMask などのブラウザ拡張ウォレットで署名して支払い、利用者はガス代を負担しない。決済処理には Coinbase が提供する x402 のファシリテーターを使い、利用者のウォレットから同社へ直接送金される。USDC で支払う場合は、料金の 1% が為替手数料として上乗せされる。これまで使っていた BitPay が 2025 年 12 月に日本向けサービスを終了したことを受けたもの。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000104.000031324.html',
  },
  // ── 第 18 回週次更新の verified (2026-12-01) ──
  {
    date: '2026-12-01',
    collectedAt: '2026-12-01',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-12-01 was still the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-12-01 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版のままで、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-12-01',
    collectedAt: '2026-12-01',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-11-30; it now carries a notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where awarded companies are to present their pilots; for the awarded projects other than Mi&T, details such as start timing are still to be published once decided) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified 2026-11-11): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-11-30。採択事業者が実証内容を発表する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている。Mi&T 以外の採択事業は実証開始時期等の詳細が決まりしだい順次公表のまま) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新 2026-11-11) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-12-01',
    collectedAt: '2026-12-01',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-11-30; it now carries a notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where awarded companies are to present their pilots; for the awarded projects other than Mi&T, details such as start timing are still to be published once decided) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified 2026-11-11): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日 2026-11-30。採択事業者が実証内容を発表する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている。Mi&T 以外の採択事業は実証開始時期等の詳細が決まりしだい順次公表のまま) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新 2026-11-11) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // Mi&T の PR TIMES の一覧 (company_id 187870) の最新は 2026-11-11 のまま。府のページの「実証開始公表」の欄の Mi&T の期間
    // (11/16〜2027 年 3 月中旬を予定) と一覧の PDF (5 店舗程度) は、現況行の値と同じ。
    date: '2026-12-01',
    collectedAt: '2026-12-01',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated 2026-11-30; it now carries a notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where awarded companies are to present their pilots; for the awarded projects other than Mi&T, details such as start timing are still to be published once decided) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified 2026-11-11): Mi&T pilot schedule (from 2026-11-16 to mid-March 2027 as listed in the section on started pilots, about five shops) unchanged; no new Mi&T release after 2026-11-11 on its PR TIMES list (https://prtimes.jp/main/html/searchrlp/company_id/187870).',
    summaryJa:
      '大阪府公式ページ (更新日 2026-11-30。採択事業者が実証内容を発表する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている。Mi&T 以外の採択事業は実証開始時期等の詳細が決まりしだい順次公表のまま) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新 2026-11-11) で再確認: Mi&T の実証の予定 (実証開始の公表の欄で 2026-11-16〜2027 年 3 月中旬を予定・5 店舗程度) に変更なし。Mi&T の PR TIMES の一覧 (https://prtimes.jp/main/html/searchrlp/company_id/187870) に 2026-11-11 のあとの新しい発表はない。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // ニュース一覧はブラウザで描画して読み、トップページのお知らせ (最新 8 件) と同じ見出しであることを確かめた。直近の 2 件
    // (11/26 ユーシーカードとの JPQR Global の取次業務契約・11/30 発表の子会社 SPE による Lumi Master の LINE ミニアプリ版
    // (11/27 提供開始)) は本文も読み、ステーブルコインに触れない。11/27 の Midnight Foundation・WEA JAPAN との MOU はこの一覧に
    // 載っていない。
    date: '2026-12-01',
    collectedAt: '2026-12-01',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the news section of the NetStars website: none of the eight news headlines dated 2026-11-02 through 2026-11-30 reports a change to the launch date, fees or supported chains of Stablecoin Pay. The texts of the two most recent items, an agency agreement for JPQR Global with UC Card announced on 2026-11-26 and the rollout of Lumi Master as a LINE mini app by the subsidiary SPE announced on 2026-11-30, are not about stablecoins, and the 2026-11-27 MOU with Midnight Foundation and WEA JAPAN does not appear in the list.',
    summaryJa:
      'ネットスターズ公式サイトのお知らせで再確認: 2026-11-02〜11-30 の 8 件の見出しに、Stablecoin Pay の稼働日・手数料・対応チェーンの変更を伝えるものはない。本文も読んだ直近の 2 件 (11/26 発表のユーシーカードとの JPQR Global の取次業務契約・11/30 発表の子会社 SPE による Lumi Master の LINE ミニアプリ向けの展開) はステーブルコインの話ではなく、11/27 の Midnight Foundation・WEA JAPAN との MOU はこの一覧に載っていない。',
    sourceUrl: 'https://www.netstars.co.jp/',
  },
  {
    // 週次更新 第 19 回 (2026-12-05)。Kaia (PR TIMES 000000031.000154579) とマイナウォレット (000000016.000125732) の
    // 同時の発表 (12/02 11:00)。覚書の締結は 11/20。JPYC の名前は Kaia 側の背景 (「Kaia のメインネットでは 2026 年 5 月より
    // JPYC が発行されている」) にだけあり、覚書の対象の銘柄ではない → assets は書かない。決済スコープには入れない (自治体の
    // 給付金・地域通貨の検討で、加盟店決済の提供や実証の具体策ではない。10/21 の SBI VC トレード × Shinhan Card と同じ扱い)。
    date: '2026-12-02',
    collectedAt: '2026-12-05',
    scopes: ['jpyc-services'],
    slug: 'kaia',
    changeType: 'updated',
    changeCategory: 'partnership',
    chains: ['kaia'],
    summary:
      'Kaia DLT Foundation announced an MOU with Mina Wallet, signed on 2026-11-20, to study how municipalities in Japan could use stablecoins for benefit payments and local currencies by combining Mina Wallet, a wallet verified with the My Number Card, with the Kaia blockchain; the two will also look at whether services on Kaia can be built into the Mina Wallet app. Specific plans such as the target municipalities and the linked services are to be announced once decided; the announcement does not specify which stablecoin the proposed initiatives would use or when they would begin.',
    summaryJa:
      'Kaia DLT Foundation がマイナウォレットとの覚書 (2026-11-20 締結) を発表。マイナンバーカードで本人確認するマイナウォレットと Kaia の基盤を組み合わせ、国内の自治体の給付金の支給や地域通貨の発行・利用にステーブルコインを使う方法を検討し、Kaia 上のサービスをマイナウォレットのアプリに組み込めるかも検討する。対象の自治体や連携するサービスなど具体的な内容は決まりしだい公表するとしており、今回の発表に、この取り組みで使う銘柄や始める時期の記載はない。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000031.000154579.html',
  },
  {
    // 週次更新 第 19 回。JPYC の PR TIMES (12/04 12:30) と JPYC EX のお知らせ (announce-0055) は同じ文。発行上限の
    // 「1 回あたり 100 万円」は 2026-05-15 の行で記録済み → 今回の差分は償還だけ。
    date: '2026-12-04',
    collectedAt: '2026-12-05',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    diffs: [
      {
        field: 'limit',
        previousValue: '1,000,000 JPY per day (redemption)',
        currentValue: '1,000,000 JPY per transaction (redemption)',
      },
    ],
    summary:
      'JPYC EX changed the redemption cap from 1M JPY per day to 1M JPY per transaction, so issuance (already capped per transaction by the update announced on 2026-05-15) and redemption are now both capped at 1M JPY per transaction. Redemption requests made in quick succession are not accepted.',
    summaryJa:
      'JPYC EX の償還上限を「1日あたり100万円」から「1回あたり100万円」へ変更し、発行 (2026-05-15 発表の更新ですでに 1 回あたり) と償還がともに 1 回あたり 100 万円になった。短時間に連続した償還申請は認められない。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000336.000054018.html',
  },
  {
    // 週次更新 第 19 回。JPYC EX のお知らせ (announce-0056) と JPYC 公式 X (12/05 01:31 JST)。お知らせの題は【JPYC】で、
    // slug は jpyc に置く (影響は JPYC の発行・償還の処理とウォレットアドレスの登録。user 承認)。date は発表日: お知らせの
    // 「記事の作成日 2026/12/04 16:20」は UTC の表示 (= 12/05 01:20 JST。announce-0055 の作成日 03:43 が PR TIMES の
    // 12:30 JST の直後になるのと同じ)。障害の発生 (12/04 23:59 頃) は本文に書く。12/05 02:15 JST に読み直した時点で「継続中」。
    // 2026-12-07 (第 20 回): 英語の文を「障害が続いていた」から「お知らせが継続中と書いていた」に直した (追記で障害の期間は
    // 12/05 2:10 頃までと分かった・Codex 指摘)。訂正なので collectedAt を上げて再配信する。
    date: '2026-12-05',
    collectedAt: '2026-12-07',
    scopes: ['jpyc-services'],
    slug: 'jpyc',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC reported a failure in an external system it uses, from around 23:59 JST on 2026-12-04: completion of JPYC issuance and redemption is delayed, and registering a new wallet address may fail. Issuance and redemption already applied for have been accepted and will be processed in order after recovery, with no need to apply again; other procedures such as opening a new account are not affected. When the notice was checked at 02:15 JST on 2026-12-05 it still described the failure as ongoing, with the cause being investigated by the provider of the external system.',
    summaryJa:
      '2026-12-04 の 23 時 59 分頃 (日本時間) から、JPYC が利用する外部連携システムの障害で、JPYC の発行・償還の処理の完了が遅れ、ウォレットアドレスの新規登録がエラーになる場合がある。申し込み済みの発行・償還は受付済みで、復旧後に順次処理される (再申請は不要)。新規の口座開設などほかの手続きには影響なし。2026-12-05 の 2 時 15 分 (日本時間) に確かめた時点でお知らせは「継続中」のままで、原因は外部システムの提供元が調査中。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0056',
  },
  {
    date: '2026-12-05',
    collectedAt: '2026-12-05',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-12-05 was still the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-12-05 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版のままで、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-12-05',
    collectedAt: '2026-12-05',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; it carries the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC are listed to present cases) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-12-05',
    collectedAt: '2026-12-05',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; it carries the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC are listed to present cases) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // Mi&T の PR TIMES の一覧 (company_id 187870) の最新は 2026-11-11 のまま。府のページの「実証開始公表」の欄の Mi&T の期間
    // (11/16〜2027 年 3 月中旬を予定) と一覧の PDF (5 店舗程度) は、現況行の値と同じ。12/02 からの公式 X の学生向けの
    // 500 JPYC の配布 (先着 100 名) は販促なので書かない。
    date: '2026-12-05',
    collectedAt: '2026-12-05',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; it carries the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC are listed to present cases) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11): Mi&T pilot schedule (from 2026-11-16 to mid-March 2027 as listed in the section on started pilots, about five shops) unchanged; no new Mi&T release after 2026-11-11 on its PR TIMES list (https://prtimes.jp/main/html/searchrlp/company_id/187870).',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま) で再確認: Mi&T の実証の予定 (実証開始の公表の欄で 2026-11-16〜2027 年 3 月中旬を予定・5 店舗程度) に変更なし。Mi&T の PR TIMES の一覧 (https://prtimes.jp/main/html/searchrlp/company_id/187870) に 2026-11-11 のあとの新しい発表はない。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // トップページのお知らせ (最新 8 件) で確かめた。前回 (12/01) のあとに増えたのは 12/01 のエンジョイジャパンとの戦略的
    // 業務提携 (/news/20025/) だけで、本文も読みステーブルコインに触れない。11/27 の Midnight Foundation・WEA JAPAN との
    // MOU はこの一覧に載っていない。
    date: '2026-12-05',
    collectedAt: '2026-12-05',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the news section of the NetStars website: none of the eight news headlines dated 2026-11-05 through 2026-12-01 reports a change to the launch date, fees or supported chains of Stablecoin Pay. The text of the only item added since the previous check, a strategic business alliance with Enjoy Japan for the inbound market announced on 2026-12-01, is not about stablecoins, and the 2026-11-27 MOU with Midnight Foundation and WEA JAPAN does not appear in the list.',
    summaryJa:
      'ネットスターズ公式サイトのお知らせで再確認: 2026-11-05〜12-01 の 8 件の見出しに、Stablecoin Pay の稼働日・手数料・対応チェーンの変更を伝えるものはない。前回の確認のあとに増えた 1 件 (12/01 発表のエンジョイジャパンとのインバウンド市場での戦略的業務提携) は本文も読み、ステーブルコインの話ではない。11/27 の Midnight Foundation・WEA JAPAN との MOU はこの一覧に載っていない。',
    sourceUrl: 'https://www.netstars.co.jp/',
  },
  {
    // 週次更新 第 20 回。JPYC EX のお知らせ announce-0056 の追記 (題が【解消】に変わり、障害発生期間を「2026年12月4日 23時59分頃
    // ～ 2026年12月5日 2時10分頃」と明記) と JPYC 公式 X の復旧の告知 (12/05 03:03 JST・
    // https://x.com/jpyc_official/status/2128913003647234100)。発生の告知は第 19 回の jpyc 12/05 の行。復旧の行は slug を
    // jpyc-ex に置く (第 19 回で user 承認・鍵 jpyc|2026-12-05|updated とぶつけない・10/16 の Polygon 発行遅延と同じ slug)。
    // date は復旧の発表日 (公式 X の 12/05 03:03 JST・解消も 12/05)。お知らせの「最終公開日 2026/12/05 0:27」は UTC の表示
    // (= 09:27 JST)。
    date: '2026-12-05',
    collectedAt: '2026-12-07',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC EX reported that the failure in an external system used by JPYC, which from around 23:59 JST on 2026-12-04 had delayed the completion of JPYC issuance and redemption and could prevent registering a new wallet address, ended around 02:10 JST on 2026-12-05, and the recovery work by the system provider has been completed. Issuance and redemption accepted during the failure resumed processing and are being completed in order, and new wallet addresses can be registered as usual. The cause was given only as a failure in the external system.',
    summaryJa:
      '2026-12-04 の 23 時 59 分頃 (日本時間) からの外部連携システムの障害 (JPYC の発行・償還の処理の完了が遅れ、ウォレットアドレスの新規登録がエラーになる場合があった) は、2026-12-05 の 2 時 10 分頃 (日本時間) に解消し、提供元による復旧作業は完了。障害中に受け付けた発行と償還は順次処理を再開し、順次完了している。ウォレットアドレスの新規登録も通常どおり。原因は「外部連携システムにおける障害」とだけ公表。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0056',
  },
  {
    date: '2026-12-07',
    collectedAt: '2026-12-07',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-12-07 was still the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-12-07 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版のままで、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-12-07',
    collectedAt: '2026-12-07',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; it carries the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC are listed to present cases) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-12-07',
    collectedAt: '2026-12-07',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; it carries the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC are listed to present cases) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // Mi&T の PR TIMES の一覧 (company_id 187870) の最新は 2026-11-11 のまま。府のページの「実証開始公表」の欄の Mi&T の期間
    // (11/16〜2027 年 3 月中旬を予定) は現況行 (startedAt・plannedPeriod) と同じ。5 店舗程度は交付決定事業一覧の計画の規模
    // (現況行に店舗数の項目はない)。公式 X (12/05) の「ハム大生限定、先着100名に500円分のJPYC」(投稿時点で残り 95 人分) と
    // ウォレット連携の手順は販促と案内なので書かない。
    date: '2026-12-07',
    collectedAt: '2026-12-07',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; it carries the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC are listed to present cases) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11): Mi&T pilot schedule unchanged (from 2026-11-16 to mid-March 2027 as listed in the section on started pilots on the page; the planned scale of about five shops in the award list); no new Mi&T release after 2026-11-11 on its PR TIMES list (https://prtimes.jp/main/html/searchrlp/company_id/187870).',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) が載っている) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま) で再確認: Mi&T の実証の予定 (ページの実証開始の公表の欄で 2026-11-16〜2027 年 3 月中旬を予定・交付決定事業一覧の計画で 5 店舗程度) に変更なし。Mi&T の PR TIMES の一覧 (https://prtimes.jp/main/html/searchrlp/company_id/187870) に 2026-11-11 のあとの新しい発表はない。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // トップページのお知らせ (最新 8 件) で確かめた。前回 (12/05) と同じ 8 件で、増えたものはない。
    date: '2026-12-07',
    collectedAt: '2026-12-07',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the news section of the NetStars website: the list still shows the same eight news headlines dated 2026-11-05 through 2026-12-01 as at the previous check on 2026-12-05, and none of them reports a change to the launch date, fees or supported chains of Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式サイトのお知らせで再確認: 前回 (2026-12-05) と同じ 2026-11-05〜12-01 の 8 件の見出しのままで、Stablecoin Pay の稼働日・手数料・対応チェーンの変更を伝えるものはない。',
    sourceUrl: 'https://www.netstars.co.jp/',
  },
  // ── 第 21 回週次更新 (2026-12-13・収集窓 2026-12-07〜12-13) ──
  {
    // 合同会社暗号屋の PR TIMES (2026-12-07 09:08)。決済スコープだけに載せ、新しい社と現況行を足す。7/10 の最初の発表
    // (https://prtimes.jp/main/html/rd/p/000000050.000062107.html・サービスの発表と WebX2026 での展示で、提供を始める日付は
    // 書いていない) のあと、今回「本番サービスを一般公開」し、招待なしで加盟店の登録を受け付けた。一般公開の前の提供の形と
    // 日付は本文にないので、7/10 の行は足さない。手数料 5% は加盟店の負担で、購入者への上乗せはない (料金のページ https://stbl-pay.com/fees/)。
    // 対応チェーンは本文にも料金のページにも書いていないので chains は付けない。
    date: '2026-12-07',
    collectedAt: '2026-12-13',
    scopes: ['stablecoin-payments'],
    provider: 'STBLpay (Angoya)',
    changeType: 'added',
    changeCategory: 'service_launch',
    assets: ['JPYC'],
    summary:
      'Angoya LLC, based in Fukuoka, said it had opened the production service of STBLpay, a stablecoin payment service it first announced in July 2026, to the public and started recruiting merchants. Buyers pay starting from a yen bank transfer (or directly with JPYC if they already hold enough), and merchants receive JPYC in a wallet they manage themselves at the time of payment; JPYC is issued and redeemed by JPYC Inc., and Angoya provides the wallet, checkout screens and other systems. Businesses and sole proprietors that meet the terms can register as merchants without an invitation or credit screening. There are no initial or monthly fees and the payment fee is a flat 5%, which the fee page says is paid by the merchant and not added to the price paid by the buyer. First-time buyers need to open a JPYC EX account and complete identity verification. The service is aimed at e-commerce sites and online services.',
    summaryJa:
      '福岡市の合同会社暗号屋が、2026 年 7 月に発表したステーブルコイン決済サービス「すてぶるペイ (STBLpay)」の本番サービスを一般公開し、加盟店の募集を始めたと発表。購入者は日本円の銀行振込を起点に支払い (十分な JPYC の残高があれば振込なしでも払える)、加盟店は決済と同時に JPYC を自分で管理するウォレットで受け取る (JPYC の発行・償還は JPYC 株式会社が行い、暗号屋はウォレットや決済画面などのシステムを提供する)。利用規約の条件を満たす事業者・個人事業主は、招待なし・与信審査なしで加盟店登録ができる。初期費用・月額費用は無料で、決済手数料は一律 5% (料金のページによれば加盟店の負担で、購入者への上乗せはない)。初回の購入者は JPYC EX でのアカウント開設と本人確認が必要。対象は EC サイトやオンラインサービス。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000053.000062107.html',
  },
  {
    // x402 株式会社の PR TIMES (2026-12-09 08:10)。決済スコープだけに載せ、新しい社と現況行を足す (同社の AgentPay402 MCP は
    // 買う側の道具で、EDINET402 はデータを売る側のサービスなので別の社の行にする)。α 版なので現況行の stage は pilot。
    // JPYC は Polygon・USDC は Solana (本文)。JPYC で払えるのは中心の API (/api/edinet/company/{証券コード}) だけで、ほかの
    // API は USDC の価格だけが書いてある。12/08 の決済の確認は同社による確認で、利用の件数ではない。対象の基準日は日本語の本文が
    // 2026-12-07・英語の本文が 2026-12-08 と食い違うので、日本語の本文 (正) に合わせる。
    date: '2026-12-09',
    collectedAt: '2026-12-13',
    scopes: ['stablecoin-payments'],
    provider: 'EDINET402 (x402 Inc.)',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['JPYC', 'USDC'],
    chains: ['polygon', 'solana'],
    summary:
      'x402 Inc. launched the alpha version of EDINET402 on its Onchain Stock Data site, an x402-enabled data API that sells Japanese stock data built from EDINET filings one listed issue at a time, with no account, API key or monthly contract. One call to the main endpoint for a single securities code costs 0.75 JPYC on Polygon or 0.005 USDC on Solana and returns tender offers, large shareholding reports, share buybacks, extraordinary reports and five fiscal years of financials (financials are not included for J-REITs). JPYC payments are currently offered on that endpoint, and the other endpoints list USDC prices only. On 2026-12-08 the company confirmed that data for four issues from different market segments could be bought with JPYC on Polygon through its AgentPay402 MCP, and also confirmed a USDC payment on Solana for Toyota Motor. Coverage is 3,810 listed companies and 61 J-REITs, based on the EDINET code list as of 2026-12-07; during the alpha the company plans to verify payments issue by issue and publish the results. The company states that EDINET402 is not affiliated with the Financial Services Agency, which does not guarantee its content, and that it is not investment advice.',
    summaryJa:
      'x402 株式会社が、EDINET の開示書類をもとにした日本株データを銘柄ごとに x402 で買えるデータ API「EDINET402」の α 版を、同社の Onchain Stock Data 上で公開。アカウントの作成・API キーの発行・月額の契約は要らない。中心の API は証券コードを 1 つ指定して 1 回 0.75 JPYC (Polygon) または 0.005 USDC (Solana) で、その銘柄の公開買付・大量保有・自己株買い・臨時報告書・5 期分の財務 (J-REIT は財務を除く) を返す。JPYC で払えるのは今はこの API だけで、ほかの API は USDC の価格だけが書いてある。2026-12-08 に、市場区分の異なる 4 銘柄で、同社の AgentPay402 MCP から Polygon の JPYC で決済してデータを受け取れることを確かめ、トヨタ自動車では Solana の USDC での決済も確かめたとしている。対象は 2026-12-07 時点の EDINET コード一覧で証券コードを持つ上場会社 3,810 社と J-REIT 61 銘柄で、α 版の期間中は銘柄ごとに決済を確かめて結果を公表するとしている。同社は、EDINET402 は金融庁とは関係がなく金融庁が内容を保証するものではないこと、投資助言ではないことを明記している。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000010.000188987.html',
  },
  {
    // LINE NEXT の PR TIMES (2026-12-09 12:26)。決済スコープには入れない (旅行者向けの乗車券の販売で、加盟店の決済の提供や
    // 実証ではない。8/06 の K-Pick と同じ扱い)。JPYC の決済に使うチェーンは発表に書いていない (Unifi の JPYC は Kaia 上だが、
    // この発表では確かめられない) ので chains は付けない。
    date: '2026-12-09',
    collectedAt: '2026-12-13',
    scopes: ['jpyc-services'],
    slug: 'unifi',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'LINE NEXT said it had started selling tickets for the AREX express train between Incheon International Airport and Seoul Station on 2026-12-08 in Unifi mini, the wallet service it offers in Japan as a LINE mini app, for Japanese users visiting Korea. Tickets are sold in yen (one way is the equivalent of KRW 11,500, so the yen price varies with the exchange rate) and can be paid with JPYC or a credit card. The release does not say which chain is used for JPYC payments.',
    summaryJa:
      'LINE NEXT が、日本向けの LINE ミニアプリ版ウォレット「Unifi mini」で、韓国の空港鉄道「AREX」の直通列車 (仁川国際空港〜ソウル駅) の乗車券の販売を 2026-12-08 に始めたと発表。対象は韓国を訪れる日本人で、日本円で販売し (片道 11,500 ウォン相当で、円の価格は為替レートで変わる)、支払いは JPYC かクレジットカード。JPYC の決済に使うチェーンは発表に書いていない。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000041.000145432.html',
  },
  {
    // SBI VC トレードのお知らせ (2026-12-10)。決済スコープには入れない (ポイントの交換で、加盟店の決済ではない)。
    // 「国内初」はアプラスの調べ (発表の注) で、対象は「ポイント交換賞品に JPYSC が登場すること」(クレジットカードのポイントを
    // JPYC に換えるサービスは 5/26 に記録済みなので、ステーブルコイン一般の国内初とは書かない・Codex レビュー)。同じ日の SBI VC トレード公式 X の JPYSC の貸コインの募集は利回りの案内なので
    // 載せない。
    date: '2026-12-10',
    collectedAt: '2026-12-13',
    scopes: ['jpyc-services'],
    slug: 'jpysc',
    changeType: 'updated',
    changeCategory: 'update',
    summary:
      'Aplus, a credit card company in the SBI Shinsei Bank group, and SBI VC Trade added JPYSC to the rewards for which Aplus card points can be exchanged, starting 2026-12-10: 2,100 points can be exchanged for 2,000 JPYSC per unit. According to Aplus research, this is the first time in Japan that JPYSC, a stablecoin, has appeared as a point exchange reward. Only individual cardholders are eligible, the JPYSC is credited to the VCTRADE service account at SBI VC Trade (the BITPOINT service is not eligible) by the 27th of the month after the request, and JPYSC currently cannot be deposited to or withdrawn from SBI VC Trade.',
    summaryJa:
      'アプラス (SBI 新生銀行グループのクレジットカード会社) と SBI VC トレードが、2026-12-10 からアプラスポイントの交換賞品に JPYSC を追加 (2,100 ポイントを 1 口として 2,000 JPYSC)。ポイントの交換賞品にステーブルコインである JPYSC が登場するのは国内初としている (アプラス調べ)。対象は個人のお客さまだけで、進呈先は SBI VC トレードの VCTRADE サービス口座 (BITPOINT サービスは対象外)、進呈は交換申込月の翌月 27 日まで。現在、SBI VC トレードでは JPYSC の入出庫はできない。',
    sourceUrl: 'https://www.sbivc.co.jp/newsview/xuugl6d1axj',
  },
  {
    // コインチェックのプレスリリース (2026-12-11)。決済スコープに新しい社と現況行を足す (USDC の決済サービスで、JPYC は扱わない)。
    // 導入第 1 号の即成院 (https://corporate.coincheck.com/press/XX9bjxBZ) と菊川市との協定 (https://corporate.coincheck.com/press/yTiGb3uc)
    // は同じ日の別の発表だが、同じサービスの話なので、この行にまとめる。日本円での受け取り・手数料 0%・スプレッドは
    // サービスのページ (https://corporate.coincheck.com/partners/pay/lp) による。対応チェーンはどれにも書いていない。
    date: '2026-12-11',
    collectedAt: '2026-12-13',
    scopes: ['stablecoin-payments'],
    provider: 'Coincheck Pay (Coincheck)',
    changeType: 'added',
    changeCategory: 'service_launch',
    assets: ['USDC'],
    summary:
      'Coincheck launched Coincheck Pay on 2026-12-11, a QR code payment and donation service in USDC that it provides as a registered Electronic Payment Instruments Exchange Service Provider. It starts with offerings at shrines and temples and is meant to extend later to in-store payments, where the business only needs to put up a QR code; payers use an external wallet and do not need a Coincheck account, while the business needs a Coincheck corporate account and must apply and pass Coincheck screening (service page). According to the service page (https://corporate.coincheck.com/partners/pay/lp), Coincheck converts the USDC received into yen and credits it to the business, with no initial fee and a 0% payment fee, but the business bears the spread between the Coincheck rate and the market rate. The first user is Sokujoin, a temple in Higashiyama, Kyoto, which started accepting offerings in USDC, mainly from foreign visitors, as actual operation rather than a pilot. Coincheck also signed an agreement with Kikugawa City, Shizuoka, to study accepting disaster donations from overseas in USDC through Coincheck Pay; the timing is to be decided. The announcements do not name the supported chains.',
    summaryJa:
      'コインチェックが、電子決済手段等取引業の登録業者として提供する USDC の QR コード決済・寄付受付サービス「Coincheck Pay」を 2026-12-11 に開始。まず寺社の賽銭の受付から始め、将来は実店舗の決済にも広げる想定で、その場合も導入事業者は QR コードを置くだけで導入できる。支払う側は Coincheck の口座が要らず外部のウォレットから払えるが、導入事業者は Coincheck の暗号資産取引口座 (法人) を開設し、利用を申し込んで同社の審査を通る必要がある (サービスのページ)。サービスのページ (https://corporate.coincheck.com/partners/pay/lp) によれば、受け取った USDC は Coincheck が日本円に交換して導入事業者に付与し、初期費用は 0 円・決済手数料は 0% で、Coincheck の為替レートと市場の実勢レートの差 (スプレッド) は導入事業者の負担。導入第 1 号は京都市東山区の寺院・即成院で、主に訪日外国人観光客からの賽銭を USDC で受け付ける (実証ではなく実際の運用)。静岡県菊川市とは、災害時に海外から USDC で寄付を受け付ける仕組みを Coincheck Pay で検討する協定を結んだ (導入時期は今後決める)。対応チェーンはどの発表にも書いていない。',
    sourceUrl: 'https://corporate.coincheck.com/press/8ZYvx2sY',
  },
  {
    // 同じ発表を JPYC Service Monitor のコインチェックの行にも載せる (エントリの事実は変えない = changelog のみ。取引所で
    // USDC の売買を始めたとは書いていないので、エントリの tokens と supportsUsdc は空と false のまま)。このスコープでは
    // 新しいサービスの開始も update で記録してきた (9/30 の αU wallet と同じ)。
    date: '2026-12-11',
    collectedAt: '2026-12-13',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['USDC'],
    summary:
      'Coincheck launched Coincheck Pay on 2026-12-11, a QR code payment and donation service in USDC that it provides as a registered Electronic Payment Instruments Exchange Service Provider (No. 00002). Payers send USDC and the business receives yen; the same-day releases on Sokujoin and Kikugawa City add that payers need no Coincheck account and can pay from an external wallet. The first user is Sokujoin, a temple in Kyoto, for offerings mainly from foreign visitors, and Coincheck also agreed with Kikugawa City, Shizuoka, to study accepting disaster donations from overseas in USDC.',
    summaryJa:
      'コインチェックが、電子決済手段等取引業の登録業者 (第00002号) として提供する USDC の QR コード決済・寄付受付サービス「Coincheck Pay」を 2026-12-11 に開始。支払う側は USDC を送り、導入事業者は日本円で受け取る (同じ日の即成院と菊川市の発表によれば、支払う側は Coincheck の口座が要らず外部のウォレットから払える)。導入第 1 号は京都の即成院 (主に訪日外国人観光客からの賽銭) で、静岡県菊川市とは災害時に海外から USDC で寄付を受け付ける仕組みの検討で協定を結んだ。',
    sourceUrl: 'https://corporate.coincheck.com/press/8ZYvx2sY',
  },
  // ── 第 21 回週次更新の verified (2026-12-13) ──
  {
    date: '2026-12-13',
    collectedAt: '2026-12-13',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-12-13 was still the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-12-13 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版のままで、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-12-13',
    collectedAt: '2026-12-13',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC were listed to present cases, is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-13): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-13 に本文を読み直した) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // 12/11 のフォーラムでマイナウォレットが説明したという通天閣の実証 (2027 年 1 月中旬〜2 月末・JPYC と USDC・stera) は、
    // 報道 (NADA NEWS ほか) とフォーラムでの発言だけで、マイナウォレットの公式の発表 (お知らせの一覧の最新は 12/02) が無いので
    // 書かない (公式の発表が出たら記録する)。
    date: '2026-12-13',
    collectedAt: '2026-12-13',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC were listed to present cases, is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-13): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-13 に本文を読み直した) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // Mi&T の PR TIMES の一覧 (company_id 187870) の最新は 2026-11-11 のまま。府のページの「実証開始公表」の欄の Mi&T の期間
    // (11/16〜2027 年 3 月中旬を予定) は現況行 (startedAt・plannedPeriod) と同じ。5 店舗程度は交付決定事業一覧の計画の規模。
    date: '2026-12-13',
    collectedAt: '2026-12-13',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11, where HashPort, Mina Wallet, Mi&T and SBI XDC Network APAC were listed to present cases, is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-13): Mi&T pilot schedule unchanged (from 2026-11-16 to mid-March 2027 as listed in the section on started pilots on the page; the planned scale of about five shops in the award list); no new Mi&T release after 2026-11-11 on its PR TIMES list (https://prtimes.jp/main/html/searchrlp/company_id/187870).',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。HashPort・マイナウォレット・Mi&T・SBI XDC Network APAC が事例を紹介する 2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-13 に本文を読み直した) で再確認: Mi&T の実証の予定 (ページの実証開始の公表の欄で 2026-11-16〜2027 年 3 月中旬を予定・交付決定事業一覧の計画で 5 店舗程度) に変更なし。Mi&T の PR TIMES の一覧 (https://prtimes.jp/main/html/searchrlp/company_id/187870) に 2026-11-11 のあとの新しい発表はない。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // トップページのお知らせ (最新 8 件) で確かめた。前回 (12/07) と同じ 8 件で、増えたものはない。
    date: '2026-12-13',
    collectedAt: '2026-12-13',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the news section of the NetStars website: the list still shows the same eight news headlines dated 2026-11-05 through 2026-12-01 as at the previous check on 2026-12-07, and none of them reports a change to the launch date, fees or supported chains of Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式サイトのお知らせで再確認: 前回 (2026-12-07) と同じ 2026-11-05〜12-01 の 8 件の見出しのままで、Stablecoin Pay の稼働日・手数料・対応チェーンの変更を伝えるものはない。',
    sourceUrl: 'https://www.netstars.co.jp/',
  },
  // ── 第 22 回週次更新 (2026-12-17・収集窓 2026-12-13〜12-17) ──
  {
    // デジタルガレージのニュースリリース (2026-12-14・同じ本文が PR TIMES https://prtimes.jp/main/html/rd/p/000000497.000023393.html
    // にもある)。決済スコープだけに載せ、新しい社と現況行を足す (2/19 の DG・JCB・りそな HD の実証や 8/03 のローソンの実証と
    // 同じ扱い)。対象チェーンは本文の表 (「実証実験当日までに対象チェーンは変更となる可能性」の注つき) と、JCB の実証の案内
    // ページ (https://sc-payment.com/proofofconcept・2026-12-17 に確認) で一致した。加盟店への支払いは本文が「法定通貨」とだけ
    // 書くので、円とは書かない。DG の役割は DG SPS の提供と技術サポートで、DG SPS 自体が JPYC や Polygon に対応したとは
    // 書いていないので、dg-sps の現況行とエントリは変えない。
    date: '2026-12-14',
    collectedAt: '2026-12-17',
    scopes: ['stablecoin-payments'],
    provider: 'Digital Garage / JCB / CPS / Matsuya',
    changeType: 'added',
    changeCategory: 'pilot',
    assets: ['USDC', 'JPYC'],
    chains: ['arc', 'base', 'polygon'],
    summary:
      'Digital Garage, JCB, Canal Payment Service (CPS) and Matsuya signed a basic agreement and are running an in-store stablecoin payment pilot at the Matsuya Ginza department store from 2026-12-14 to 2027-02-28, in some sections of the store (the international boutiques on floors 1 and 2, jewelry and watches on floor 4, & SLEEP on floor 6 and Table Joy on floor 7, with some sections excluded). It is open to individual users from Japan and abroad, mainly foreign visitors, and users are to be identity-verified, for example by eKYC. The payer shows a barcode of their wallet address on a smartphone, and it is read with a dedicated payment terminal in the store (consumer-presented mode). Accepted stablecoins are USDC on Arc, Base and Polygon and JPYC on Polygon, and the supported wallets are Coinbase Wallet (USDC on Base only) and MetaMask. The release said the supported chains could change up to the day of the pilot; the JCB guide page for the pilot (https://sc-payment.com/proofofconcept), checked on 2026-12-17, lists the same assets and chains and requires prior registration with identity verification. JCB provides the stablecoin payment service, receives the stablecoins from users and later pays the merchant in fiat currency; Digital Garage provides its DG Stablecoin Payment Service platform and technical support; CPS provides the payment terminal app and the gateway to the JCB service; and Matsuya provides the store.',
    summaryJa:
      'デジタルガレージ・JCB・キャナルペイメントサービス (CPS)・松屋の 4 社が基本合意書を結び、百貨店「松屋銀座」の店頭でステーブルコインを用いた決済の実証実験を 2026-12-14 から 2027-02-28 まで実施。対象は銀座店の一部の売場 (1・2 階インターナショナルブティック・4 階宝飾時計・6 階＆スリープ・7 階テーブルジョイ。一部の売場は対象外) で、訪日外国人を中心に、国内の利用者を含む国内外の個人を対象とし、利用者には eKYC 等による本人確認を実施する予定。利用者がスマートフォンに表示したウォレットアドレスのバーコードを、店頭の専用決済端末で読み取る CPM 方式。対象は USDC (Arc・Base・Polygon) と JPYC (Polygon) で、対応ウォレットは Coinbase Wallet (Base の USDC のみ) と MetaMask。本文は当日までに対象チェーンが変わる可能性があるとしていたが、2026-12-17 に確認した JCB の実証の案内ページ (https://sc-payment.com/proofofconcept) も同じ銘柄とチェーンで、事前の利用登録と本人確認が必要としている。JCB がステーブルコイン決済サービスを提供し、利用者のステーブルコインを受け取って後日加盟店へ法定通貨で支払う。デジタルガレージは決済基盤 DG Stablecoin Payment Service の提供と技術サポート、CPS は決済端末用アプリと JCB のサービスにつなぐゲートウェイ、松屋は店舗環境を担う。',
    sourceUrl: 'https://www.garage.co.jp/pr/release/20261214/',
  },
  {
    // 株式会社クロスパの PR TIMES (2026-12-16 09:22)。決済スコープだけに載せ、新しい社と現況行を足す (購入型・寄付型の
    // クラウドファンディングで、支援金を JPYC / USDC で受け取る。投資・融資・利益分配の金融型ではないと本文が明記)。
    // 「正式展開し、掲載募集を開始」の日付は本文に無い (すてぶるペイと同じ) ので、現況行の startedAt は null。利用料 10% (税込) は
    // 通常プロジェクト (購入型) のもので、0% はクロスパが主催する災害支援募金 (寄付型)。紹介報酬はオーナーが別に払うもので、利用料とは別。
    // 12/17 のサイトのトップ (https://crowdboost.net/) に載るプロジェクトは 2027-01-24 募集開始予定 (トップだけを見たので、募集中の
    // プロジェクトが無いとは書かない・Fable の監査)。
    date: '2026-12-16',
    collectedAt: '2026-12-17',
    scopes: ['stablecoin-payments'],
    provider: 'CrowdBoost (ClosePa)',
    changeType: 'added',
    changeCategory: 'service_launch',
    assets: ['JPYC', 'USDC'],
    chains: ['polygon', 'base'],
    summary:
      'ClosePa Co., Ltd., based in Kobe, officially launched CrowdBoost, a crowdfunding platform where supporters back projects with JPYC on Polygon or USDC on Base, and opened applications for project listings from owners. It covers reward-based projects (all-in) and disaster relief donations, and the company states that it is not investment, lending or profit-sharing crowdfunding. For regular projects the release says CrowdBoost does not hold the funds (non-custodial): when a pledge is completed, 90% of it is sent automatically to the wallet of the owner and a 10% fee (tax included) to CrowdBoost. Disaster relief donations run by CrowdBoost carry a 0% fee. CrowdBoost pays the gas for eligible pledges, so supporters do not need POL or ETH, and supporters use a self-custody wallet such as MetaMask. Owners can set a referral reward of 1% to 50% of the pledge amount before the fee, which they send to referrers themselves. The site can be shown in Japanese or English. On 2026-12-17 the top page of the site featured a project whose pledges were scheduled to open on 2027-01-24.',
    summaryJa:
      '神戸市の株式会社クロスパが、JPYC (Polygon) と USDC (Base) でプロジェクトを支援できるクラウドファンディング「CrowdBoost」を正式に展開し、プロジェクトオーナーの掲載の募集を始めた。購入型 (All-in 方式) と災害支援の寄付型に対応し、投資・融資・利益分配を目的とした金融型ではないと明記している。通常プロジェクトは運営が支援金を預からない「ノンカストディアル型」で、支援の成立と同時に、支援額の 90% がオーナーの受取ウォレットへ、利用料 10% (税込) が CrowdBoost へ自動で振り分けて送られる。CrowdBoost が主催する災害支援募金の利用料は 0%。対象となる支援のガス代は CrowdBoost が負担し、支援者は POL や ETH を用意しなくてよい (ウォレットは MetaMask などの自己管理型)。オーナーは支援額 (利用料控除前) の 1〜50% の紹介報酬を任意に設定でき、紹介者へはオーナーが直接送る。サイトは日本語と英語の表示を切り替えられる。2026-12-17 時点でサイトのトップに載っていたプロジェクトは、募集開始予定が 2027-01-24。',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000007.000134208.html',
  },
  // ── 第 22 回週次更新の verified (2026-12-17) ──
  {
    date: '2026-12-17',
    collectedAt: '2026-12-17',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-12-17 was still the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-12-17 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版のままで、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-12-17',
    collectedAt: '2026-12-17',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-17): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-17 に本文を読み直した) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // 通天閣の実証 (12/11 のフォーラムでの発言と報道) は、今回の収集窓でもマイナウォレットの公式の発表が見つからないので
    // 書かない (第 21 回と同じ・公式の発表が出たら記録する)。
    date: '2026-12-17',
    collectedAt: '2026-12-17',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-17): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-17 に本文を読み直した) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-12-17',
    collectedAt: '2026-12-17',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-17): Mi&T pilot schedule unchanged (from 2026-11-16 to mid-March 2027 as listed in the section on started pilots on the page; the planned scale of about five shops in the award list); no new Mi&T release after 2026-11-11 on its PR TIMES list (https://prtimes.jp/main/html/searchrlp/company_id/187870).',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-17 に本文を読み直した) で再確認: Mi&T の実証の予定 (ページの実証開始の公表の欄で 2026-11-16〜2027 年 3 月中旬を予定・交付決定事業一覧の計画で 5 店舗程度) に変更なし。Mi&T の PR TIMES の一覧 (https://prtimes.jp/main/html/searchrlp/company_id/187870) に 2026-11-11 のあとの新しい発表はない。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // トップページのお知らせ (最新 8 件) で確かめた。前回 (12/13) から増えたのは 12/15 のお知らせ 1 件 (法人向けの請求・支払い
    // 業務管理サービス「StarPay-Biz for Hotel」への不正アクセス・https://www.netstars.co.jp/notification/20031/) だけで、
    // そのお知らせは StarPay や他の DX プロダクトとは別のシステムで、決済や精算は影響を受けていないとしている。
    date: '2026-12-17',
    collectedAt: '2026-12-17',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the news section of the NetStars website: the latest eight headlines now run from 2026-11-06 to 2026-12-15. The only item added since the previous check on 2026-12-13 is a 2026-12-15 notice about unauthorized access to StarPay-Biz for Hotel, a billing and payment management service for corporate customers; the notice says that system is separate from the StarPay payment service and that payments and settlement were not affected. None of the headlines reports a change to the launch date, fees or supported chains of Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式サイトのお知らせで再確認: 最新 8 件の見出しは 2026-11-06〜12-15 になった。前回 (2026-12-13) から増えたのは、法人向けの請求・支払い業務管理サービス「StarPay-Biz for Hotel」への不正アクセスについての 12/15 のお知らせ 1 件だけで、そのお知らせは対象のシステムが決済サービス StarPay とは別のもので、決済や精算は影響を受けていないとしている。Stablecoin Pay の稼働日・手数料・対応チェーンの変更を伝える見出しはない。',
    sourceUrl: 'https://www.netstars.co.jp/',
  },
  // ── 第 23 回週次更新 (2026-12-20・収集窓 2026-12-17〜12-20) ──
  {
    // 合同会社暗号屋の加盟店向けガイドの用語集 (日本語 https://stbl-pay.com/docs/reference/glossary/・英語
    // https://stbl-pay.com/docs/en/reference/glossary/) を 2026-12-20 に開いて確かめた。ページに日付が無いので、変更の発表では
    // なく確認として載せる (diffs は付けない = 前の値を明示した一次ソースが無い)。第 21 回 (12/13) は、12/07 の発表と料金のページに
    // 対応チェーンの記載がなかったため、chains を空にしていた。同じ日にトップページとプレスキットで一般提供の開始日 (12/07) と
    // 店頭の QR 払いも確かめたので、現況行の chains・startedAt・integrations を同じ PR で直す (Codex レビュー)。
    date: '2026-12-20',
    collectedAt: '2026-12-20',
    scopes: ['stablecoin-payments'],
    provider: 'STBLpay (Angoya)',
    changeType: 'verified',
    assets: ['JPYC'],
    chains: ['polygon'],
    summary:
      'Re-verified on the official STBLpay website (checked on 2026-12-20). The glossary of the merchant integration guide (https://stbl-pay.com/docs/reference/glossary/; the page shows no date) says Polygon is the blockchain STBLpay uses and that the buyer\'s wallet and the merchant\'s receiving wallet are on it, while noting that JPYC EX itself supports four networks (Ethereum, Polygon, Avalanche and Kaia). The top page (https://stbl-pay.com/) and the press kit (https://stbl-pay.com/press/, updated 2026-12-12) say general availability began on 2026-12-07. The top page also says that at a shop\'s register a buyer can scan a QR code and pay from their balance (described as being for regular customers), and that a merchant can start with a QR code put up in the shop without integrating anything into a website. The 2026-12-07 release and the fee page stated neither the chain nor a start date, and the release, which recruited merchants running e-commerce sites or online services, did not mention paying by QR code at a shop.',
    summaryJa:
      'すてぶるペイの公式サイトで再確認 (2026-12-20 に確認): 加盟店向け連携ガイドの用語集 (https://stbl-pay.com/docs/reference/glossary/・ページに日付はない) は、すてぶるペイが使うブロックチェーンを Polygon とし、利用者のウォレットと加盟店の受取ウォレットがここにあると書いている (JPYC EX 自体は Ethereum・Polygon・Avalanche・Kaia の 4 つに対応、とも添えている)。トップページ (https://stbl-pay.com/) とプレスキット (https://stbl-pay.com/press/・更新日 2026-12-12) は、2026-12-07 に一般提供を始めたと書いている。トップページは、お店のレジでは QR を読んで残高から払えること (常連さん向け) と、QR ならサイトへの組み込みなしでお店に貼って始められることも書いている。12/07 の発表と料金のページには、対応チェーンも開始日も書いていなかった。12/07 の発表は EC サイトやオンラインサービスを運営する事業者を対象に加盟店を募集しており、お店での QR 払いには触れていなかった。',
    sourceUrl: 'https://stbl-pay.com/docs/reference/glossary/',
  },
  // ── 第 23 回週次更新の verified (2026-12-20) ──
  {
    date: '2026-12-20',
    collectedAt: '2026-12-20',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-12-20 was still the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-12-20 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版のままで、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    // HashPort と Datachain の 12/18 の発表 (プライバシー保護型の店舗決済の実証の第 1 段階の完了) は、開発環境で JPYC を
    // 想定したテスト用トークンを使った検証なので載せない (マイナウォレットの静岡の実証の実験用トークンと同じ扱い)。
    // 第 2 段階の実店舗の実証は、参加店と時期が後日の発表。発表は大阪府の補助の実証に触れていない。
    date: '2026-12-20',
    collectedAt: '2026-12-20',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-20): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-20 に本文を読み直した) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // 通天閣の実証 (12/11 のフォーラムでの発言と報道) は、今回の収集窓でもマイナウォレットの公式の発表が見つからないので
    // 書かない (第 21・22 回と同じ・公式の発表が出たら記録する)。
    date: '2026-12-20',
    collectedAt: '2026-12-20',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-20): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-20 に本文を読み直した) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-12-20',
    collectedAt: '2026-12-20',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-20): Mi&T pilot schedule unchanged (from 2026-11-16 to mid-March 2027 as listed in the section on started pilots on the page; the planned scale of about five shops in the award list); no new Mi&T release after 2026-11-11 on its PR TIMES list (https://prtimes.jp/main/html/searchrlp/company_id/187870).',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-20 に本文を読み直した) で再確認: Mi&T の実証の予定 (ページの実証開始の公表の欄で 2026-11-16〜2027 年 3 月中旬を予定・交付決定事業一覧の計画で 5 店舗程度) に変更なし。Mi&T の PR TIMES の一覧 (https://prtimes.jp/main/html/searchrlp/company_id/187870) に 2026-11-11 のあとの新しい発表はない。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // トップページのお知らせ (最新 8 件) で確かめた。前回 (12/17) と同じ 8 件。
    date: '2026-12-20',
    collectedAt: '2026-12-20',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the news section of the NetStars website: the list still shows the same eight news headlines dated 2026-11-06 through 2026-12-15 as at the previous check on 2026-12-17, and none of them reports a change to the launch date, fees or supported chains of Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式サイトのお知らせで再確認: 前回 (2026-12-17) と同じ 2026-11-06〜12-15 の 8 件の見出しのままで、Stablecoin Pay の稼働日・手数料・対応チェーンの変更を伝えるものはない。',
    sourceUrl: 'https://www.netstars.co.jp/',
  },
  // ── 第 24 回週次更新 (2026-12-27・収集窓 2026-12-20〜12-27) ──
  {
    // JPYC EX のお知らせ announce-0057 (作成日 2026/12/21・最終公開日 12/23 で、最初に公開した日は分からない)。date は公式 X の告知の日 (2026-12-22 15:35 JST)。
    // 理由の記載はない。手数料・対応チェーン・上限の変更の記載はないので、エントリの事実は不変。
    date: '2026-12-22',
    collectedAt: '2026-12-27',
    scopes: ['jpyc-services'],
    slug: 'jpyc-ex',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'JPYC EX announced maintenance over the year-end and New Year holidays, from 15:00 JST on 2026-12-29 to 9:00 JST on 2027-01-04. During the period, logging in, new issuance and redemption reservations, My Page, viewing transaction history, account opening and other features that need a login, such as identity verification, are unavailable. For reservations already made, deposits and transfers received during the maintenance are processed as usual, and JPYC already issued can still be moved on the blockchain. Customer support is closed from 2026-12-30 to 2027-01-03 and resumes on 2027-01-04. JPYC EX asks customers who want a new issuance or redemption reservation to make it before the maintenance starts. It was also announced in an official post on 2026-12-22: https://x.com/jpyc_official/status/2135262993076380010.',
    summaryJa:
      'JPYC EX が年末年始のシステムメンテナンスを告知。期間は 2026-12-29 15:00〜2027-01-04 9:00 で、ログイン・発行と償還の新規予約・マイページ・取引履歴の確認・新規口座開設と、本人確認などログインが必要な機能が利用不可。申し込み済みの予約への入金・入庫は期間中も通常どおり実行され、発行済みの JPYC は期間中もブロックチェーン上で移転できる。カスタマーサポートは 2026-12-30〜2027-01-03 が休業で、2027-01-04 から通常どおり対応する。新規の発行・償還の予約は、メンテナンスの開始前に済ませるよう案内している。2026-12-22 に公式 X でも告知: https://x.com/jpyc_official/status/2135262993076380010。',
    sourceUrl: 'https://faq.jpyc.co.jp/s/article/announce-0057',
  },
  {
    // 1SBC の公式サイトの提携のページ (2026-12-24 付・2026-12-27 に確認)。PR TIMES の配信は 12/25 10:00
    // (https://prtimes.jp/main/html/rd/p/000000082.000025943.html) なので、date は先に出た公式ページの日 (Codex レビュー)。
    date: '2026-12-24',
    collectedAt: '2026-12-27',
    scopes: ['stablecoin-payments'],
    provider: '1SBC / JPYC',
    changeType: 'added',
    changeCategory: 'partnership',
    assets: ['JPYC'],
    summary:
      'One Stop Business Center (1SBC), which runs virtual offices at 51 locations across Japan, and JPYC announced a business alliance to support entrepreneurs with JPYC (basic agreement signed on 2026-12-09). 1SBC members are scheduled to be able to pay their monthly fees in JPYC from around February 2027, with a discount for members who pay in JPYC. The start date, payment steps and discount terms will be announced later. 1SBC will also use JPYC internally for employee expense settlement and reimbursements, and the two companies will hold joint seminars on using JPYC. The press release was distributed on 2026-12-25: https://prtimes.jp/main/html/rd/p/000000082.000025943.html.',
    summaryJa:
      '全国 51 拠点でバーチャルオフィスを運営するワンストップビジネスセンター (1SBC) と JPYC 株式会社が、JPYC を活用した起業家支援の業務提携を発表 (基本合意書の締結は 2026-12-09)。1SBC の会員は 2027 年 2 月頃から月額利用料を JPYC で払えるようになる予定で、JPYC で払う会員向けの割引も行う。開始日・支払いの手順・割引の内容は後日案内する。1SBC の社内では従業員の経費精算・立替金の返金に JPYC を使い、JPYC の活用セミナーも両社で共同開催する。PR TIMES での配信は 2026-12-25: https://prtimes.jp/main/html/rd/p/000000082.000025943.html。',
    sourceUrl: 'https://www.1sbc.com/partners/jpyc/',
  },
  {
    // 合同会社暗号屋の公式 X (2026-12-25 14:19 JST・本文を fxtwitter API で確認)。一時的な停止なので、現況行の値は変わらない。
    date: '2026-12-25',
    collectedAt: '2026-12-27',
    scopes: ['stablecoin-payments'],
    provider: 'STBLpay (Angoya)',
    changeType: 'updated',
    changeCategory: 'update',
    assets: ['JPYC'],
    summary:
      'Angoya said some STBLpay features will be unavailable from 15:00 JST on 2026-12-29 to 9:00 JST on 2027-01-04 because of the JPYC EX maintenance: adding to or withdrawing from the balance, payments when the balance is insufficient, and opening a JPYC EX account. Payments within the balance, and receipts and refunds by merchants, remain available. It asks customers to add to or withdraw from the balance before the period starts.',
    summaryJa:
      '合同会社暗号屋が、JPYC EX のメンテナンスのため、2026-12-29 15:00〜2027-01-04 9:00 はすてぶるペイの一部の機能を利用できないと告知。利用できないのは、残高の追加と引き出し・残高が不足している場合の決済・JPYC EX の口座開設。残高内での決済と、お店の受け取り・返金は利用できる。残高の追加と引き出しは、開始前に手続きするよう案内している。',
    sourceUrl: 'https://x.com/ango_ya/status/2136331048598548843',
  },
  {
    // SBI VC トレードのお知らせ (2026-12-25・同じ発表は PR TIMES https://prtimes.jp/main/html/rd/p/000000232.000059421.html)。
    // 開始の前の発表なので、エントリの事実 (入出庫は未対応) は 2027-01-06 の開始を確かめてから直す。決済スコープには入れない (加盟店の
    // 決済ではなく、取引所の入出庫)。昭和リースほかの実証は同じ日の別の発表だが、同じ JPYSC の話で、同じ日の jpysc の updated は
    // 1 行だけ (dedupe の鍵) なので、この行にまとめる。その本文は PDF
    // (https://corp.sbishinseibank.co.jp/ja/news/news/20261225a/main/01/link/261225_sl_tz_jpysc_j.pdf) で確かめた。Solana は引渡しを記録した
    // NFT のチェーンなので chains に入れない。グループ内の法人間の売買で、加盟店の決済ではない。
    date: '2026-12-25',
    collectedAt: '2026-12-27',
    scopes: ['jpyc-services'],
    slug: 'jpysc',
    changeType: 'updated',
    changeCategory: 'update',
    chains: ['ethereum'],
    summary:
      'SBI Holdings, SBI Shinsei Bank, SBI Shinsei Trust Bank, SBI VC Trade and Startale Group announced that JPYSC, until now limited to use inside SBI VC Trade accounts, will start circulating on a public blockchain on 2027-01-06. SBI VC Trade plans to open JPYSC deposits and withdrawals at around 16:00 JST that day, after its regular maintenance, for individual and corporate account holders. Ethereum is the only supported network (layer 2 networks and sidechains are not supported). There is no deposit or withdrawal fee and no limit of 1 million yen per transfer, and the maximum withdrawal is 999,999,999 JPYSC each time; every withdrawal is checked beforehand for risks such as those of the destination, withdrawals above a certain amount may not be completed on the day they are requested, and only one withdrawal request can be open at a time and in principle cannot be cancelled. The announcement follows the Cabinet decision on the fiscal 2027 tax reform outline on 2026-12-25. The issued balance, including lending, was 32.5 billion yen as of 2026-12-24. In a separate announcement on 2026-12-25 (https://www.sbigroup.co.jp/news/2026/1225_16817.html), Showa Leasing (a member of the SBI Shinsei Bank group), its consolidated subsidiary Tozai Boeki and SBI Solana Global reported a pilot of business-to-business settlement in JPYSC for a sale of used construction machinery. Tozai Boeki paid Showa Leasing in JPYSC, and Showa Leasing then transferred to Tozai Boeki NFTs on Solana that record the delivery of the machines. The process was completed on 2026-12-16 in an actual transaction covering three machines worth 13 million yen in total. JPYSC was moved by a method that does not involve withdrawals from SBI VC Trade; this operation was carried out for the pilot and is not a service SBI VC Trade generally offers. The transfer of the NFT alone does not complete a transfer of ownership or other legal rights.',
    summaryJa:
      'SBI ホールディングス・SBI 新生銀行・SBI 新生信託銀行・SBI VC トレード・Startale Group が、これまで SBI VC トレードの口座内に限られていた JPYSC の、パブリックチェーン上での流通を 2027-01-06 に始めると発表。SBI VC トレードは同日の定期メンテナンスの終了後 (16:00 頃の予定) から、口座を持つ個人・法人向けに JPYSC の入出庫を始める。対応ネットワークは Ethereum だけで、レイヤー 2 とサイドチェーンには対応しない。入出庫の手数料はかからない。1 回あたり 100 万円の上限はなく、1 回あたりの出庫数量の上限は 999,999,999 JPYSC。すべての出庫は送付の前に送付先のリスクなどを確認し、一定額を超える出庫は予約の当日中に完了しないことがある。出庫の予約は 1 件までで、原則として取り消せない。2026-12-25 に令和 9 年度税制改正の大綱が閣議決定されたことを受けたもの。発行残高 (レンディング残高を含む) は 2026-12-24 時点で 325 億円。2026-12-25 の別の発表 (https://www.sbigroup.co.jp/news/2026/1225_16817.html) で、昭和リース (SBI 新生銀行グループ)・その連結子会社のトーザイ貿易・SBI Solana Global が、中古建設機械の売買の代金を JPYSC で払う法人間決済の実証の結果を発表。トーザイ貿易が昭和リースに JPYSC で代金を払い、昭和リースが建設機械の引渡しを記録した Solana 上の NFT をトーザイ貿易に移転した。2026-12-16 に、建設機械 3 台・総額 1,300 万円の実取引で一連のプロセスを完了できることを確認。JPYSC の移転は、SBI VC トレードからの出庫を伴わない方法で行った (今回の実証のためのもので、SBI VC トレードが一般に提供するサービスではない)。NFT の移転だけで、所有権などの法的な権利の移転が完結するものではない。',
    sourceUrl: 'https://www.sbivc.co.jp/newsview/antclunyhe',
  },
  // ── 第 24 回週次更新の verified (2026-12-27) ──
  {
    date: '2026-12-27',
    collectedAt: '2026-12-27',
    scopes: ['jpyc-services'],
    slug: 'coincheck',
    changeType: 'verified',
    assets: ['USDC'],
    summary:
      'Re-verified the FSA register of Electronic Payment Instruments Exchange Service Providers: the published register checked on 2026-12-27 was still the version as of 2026-08-27 and listed two providers, SBI VC Trade (No. 00001) and Coincheck (No. 00002, USDC).',
    summaryJa:
      '金融庁の電子決済手段等取引業者登録一覧で再確認: 2026-12-27 に確認した公表の一覧は令和 8 年 8 月 27 日現在の版のままで、掲載は SBI VC トレード (第00001号) とコインチェック (第00002号・USDC) の 2 社。',
    sourceUrl: 'https://www.fsa.go.jp/menkyo/menkyoj/denshikessaisyudan.pdf',
  },
  {
    date: '2026-12-27',
    collectedAt: '2026-12-27',
    scopes: ['stablecoin-payments'],
    provider: 'HashPort (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-27): HashPort pilot schedule (an assumed one week or more between January and March 2027) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-27 に本文を読み直した) で再確認: HashPort の実証の予定 (2027 年 1〜3 月の間で 1 週間以上を想定) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // 通天閣の実証は、今回の収集窓でもマイナウォレットの公式の発表が見つからないので書かない (第 21〜23 回と同じ)。
    date: '2026-12-27',
    collectedAt: '2026-12-27',
    scopes: ['stablecoin-payments'],
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC', 'USDC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-27): Mina Wallet / Sumitomo Mitsui Card pilot schedule (around October 2026 to February 2027, a few days to about a month) unchanged.',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-27 に本文を読み直した) で再確認: マイナウォレット / 三井住友カードの実証の予定 (2026 年 10 月〜2027 年 2 月頃の間で数日〜1 か月程度) に変更なし。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    date: '2026-12-27',
    collectedAt: '2026-12-27',
    scopes: ['stablecoin-payments'],
    provider: 'Mi&T (Osaka Pref. subsidy)',
    changeType: 'verified',
    assets: ['JPYC'],
    summary:
      'Re-verified on the Osaka Prefecture page (last updated date still 2026-11-30; the notice dated 2026-11-30 for the Fintech Forum in OSAKA event on 2026-12-11 is unchanged, and nothing about the event has been added since) and its award list (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf, last modified still 2026-11-11; the text was re-read on 2026-12-27): Mi&T pilot schedule unchanged (from 2026-11-16 to mid-March 2027 as listed in the section on started pilots on the page; the planned scale of about five shops in the award list); no new Mi&T release after 2026-11-11 on its PR TIMES list (https://prtimes.jp/main/html/searchrlp/company_id/187870).',
    summaryJa:
      '大阪府公式ページ (更新日は 2026-11-30 のまま。2026-12-11 のイベント「Fintech Forum in OSAKA」の告知 (11/30 付) はそのままで、イベントについての追記はない) と交付決定事業一覧 (https://www.pref.osaka.lg.jp/documents/132917/senkutekihozyokinichiran.pdf・最終更新は 2026-11-11 のまま・2026-12-27 に本文を読み直した) で再確認: Mi&T の実証の予定 (ページの実証開始の公表の欄で 2026-11-16〜2027 年 3 月中旬を予定・交付決定事業一覧の計画で 5 店舗程度) に変更なし。Mi&T の PR TIMES の一覧 (https://prtimes.jp/main/html/searchrlp/company_id/187870) に 2026-11-11 のあとの新しい発表はない。',
    sourceUrl:
      'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html',
  },
  {
    // トップページのお知らせ (最新 8 件) で確かめた。前回 (12/20) と同じ 8 件。
    date: '2026-12-27',
    collectedAt: '2026-12-27',
    scopes: ['stablecoin-payments'],
    provider: 'NetStars Stablecoin Pay',
    changeType: 'verified',
    assets: ['JPYC', 'USDT'],
    summary:
      'Re-verified on the news section of the NetStars website: the list still shows the same eight news headlines dated 2026-11-06 through 2026-12-15 as at the previous check on 2026-12-20, and none of them reports a change to the launch date, fees or supported chains of Stablecoin Pay.',
    summaryJa:
      'ネットスターズ公式サイトのお知らせで再確認: 前回 (2026-12-20) と同じ 2026-11-06〜12-15 の 8 件の見出しのままで、Stablecoin Pay の稼働日・手数料・対応チェーンの変更を伝えるものはない。',
    sourceUrl: 'https://www.netstars.co.jp/',
  },
];

// ディレクトリ初期公開日。baseline の 'added' はこの固定日に立てる — entry.updatedAt 由来に
// すると週次更新で updatedAt を進めた瞬間に「追加日」まで動いてしまう (第 1 回運用で発覚)。
export const BASELINE_DATE = '2026-07-13';
