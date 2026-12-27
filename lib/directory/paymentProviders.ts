// Japan Stablecoin Payment Monitor の「事業者の現況行」(2026-09-02 裁定 2/2)。
// イベント (何が起きたか) に加え、**同じ固定項目で毎週確認した現況**を返す。項目が一次ソースに
// 無ければ null — null も「確認したが公表されていない」という確認結果であり、推測で埋めない
// (sourced-facts-only)。現況行とイベントは表示名ではなく識別子 eventKeys で結ぶ (provider は表示だけ・
// 改名してよい)。全イベントがちょうど 1 社に属することは tests/lib/directory/paymentMonitor.test.ts が検証する。
//
// 週次更新の掟: 現況が変わったら (1) ここを更新 (2) changelog に diffs 付きイベントを追記 —
// 同一 PR で。verifiedAt は一次ソースを再確認した日。

export const PAYMENT_PROVIDER_STAGES = ['partnership', 'pilot', 'commercial', 'closed'] as const;
export type PaymentProviderStage = (typeof PAYMENT_PROVIDER_STAGES)[number];

export const PAYMENT_INTEGRATIONS = ['api', 'in-store', 'ec', 'wallet'] as const;
export type PaymentIntegration = (typeof PAYMENT_INTEGRATIONS)[number];

export type PaymentProviderRecord = {
  /** 表示名 (現在の名前)。改名したらここだけ変える — 結合には使わない。 */
  provider: string;
  /** ディレクトリエントリに紐づく場合のみ。 */
  slug?: string;
  /**
   * イベントとの結合の識別子 (応答には出さない)。決済スコープの changelog イベントは `slug ?? provider`
   * (どちらも記録時に固定) を鍵として、この配列を持つ社の現況行に結び付く。ディレクトリ掲載の事業者は slug、
   * 非掲載はイベントに記録した provider 名。**改名しても既存の値は消さない** (過去イベントは旧い名前のまま)。
   * 新しい名前でイベントを記録したら、その名前をここに足す (第 7 回レビュー E17 の follow-up)。
   */
  eventKeys: readonly string[];
  stage: PaymentProviderStage;
  /** 対象ステーブルコイン (例 ['USDC','JPYC'])。 */
  assets: readonly string[];
  /** 対象チェーン (判明分のみ・不明は [])。 */
  chains: readonly string[];
  /** 加盟店への精算通貨 (例 'JPY')。一次ソースが明示しない場合は null。 */
  settlementCurrency: string | null;
  /** 加盟店手数料 (正規化した文字列)。非公表は null。 */
  merchantFee: string | null;
  /** 導入方式 (固定語彙)。不明は []。 */
  integrations: readonly PaymentIntegration[];
  /** POS 連携の有無。公表が無ければ null。 */
  posIntegration: boolean | null;
  /** 対象地域 (例 'Japan' / 'Osaka')。 */
  region: string | null;
  /** 発表日 (一次ソースの日付・YYYY-MM-DD)。 */
  announcedAt: string;
  /** 商用/実証の開始日 (一次ソースが開始を明示した場合のみ)。 */
  startedAt: string | null;
  /** 予定期間 (例 '2027-01..2027-03')。実施済み/未公表は null。 */
  plannedPeriod: string | null;
  sourceUrl: string;
  /** 一次ソースを最後に再確認した日。 */
  verifiedAt: string;
};

const OSAKA_SUBSIDY_URL =
  'https://www.pref.osaka.lg.jp/o020060/kikaku/osaka-kokusaikinyu/senkuteki_hojokin.html';

export const PAYMENT_PROVIDERS: readonly PaymentProviderRecord[] = [
  {
    provider: 'TIS / JPYC',
    eventKeys: ['TIS / JPYC'],
    stage: 'partnership',
    assets: ['JPYC'],
    chains: [],
    settlementCurrency: null,
    merchantFee: null,
    integrations: [],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2025-11-14',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://www.tis.co.jp/news/2025/tis_news/20251114_1.html',
    verifiedAt: '2026-09-04',
  },
  {
    provider: 'Digital Garage / JCB / Resona HD',
    eventKeys: ['Digital Garage / JCB / Resona HD'],
    stage: 'pilot',
    assets: ['USDC', 'JPYC'],
    chains: [],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['in-store'],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-02-19',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://www.garage.co.jp/pr/release/20260219/',
    verifiedAt: '2026-09-04',
  },
  {
    provider: 'JCB / Circle',
    eventKeys: ['JCB / Circle'],
    stage: 'partnership',
    assets: ['USDC'],
    chains: [],
    settlementCurrency: null,
    merchantFee: null,
    integrations: [],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-07-15',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000001423.000011361.html',
    verifiedAt: '2026-09-04',
  },
  {
    // 2026-11-18 (第 15 回): Arc への対応 (デジタルガレージの 2026-11-10 のリリース) を chains に足した。Base は 8/10 の
    // リリースの記録 (11/10 のリリースは前の対応チェーンを書いていないので、changelog の行に diffs は付けない)。
    provider: 'DG Stablecoin Payment Service',
    slug: 'dg-sps',
    eventKeys: ['dg-sps'],
    stage: 'commercial',
    assets: ['USDC'],
    chains: ['base', 'arc'],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['api'],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-08-10',
    startedAt: '2026-08-10',
    plannedPeriod: null,
    // 2026-11-18: 出典を Arc 対応の 11/10 のリリースに (chains の arc の根拠)。announcedAt / startedAt は 8/10 の商用展開のまま。
    sourceUrl: 'https://www.garage.co.jp/pr/release/20261110/',
    verifiedAt: '2026-11-18',
  },
  {
    provider: 'HashPort (Osaka Pref. subsidy)',
    eventKeys: ['HashPort (Osaka Pref. subsidy)'],
    stage: 'pilot',
    assets: ['JPYC', 'USDC'],
    chains: [],
    settlementCurrency: 'JPY',
    merchantFee: null,
    integrations: ['in-store', 'ec'],
    posIntegration: null,
    region: 'Osaka',
    announcedAt: '2026-08-26',
    startedAt: null,
    plannedPeriod: '2027-01..2027-03',
    sourceUrl: OSAKA_SUBSIDY_URL,
    // 2026-12-07 (第 20 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-13 (第 21 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-17 (第 22 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-20 (第 23 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま・本文も前回と同じ) で再確認。項目の値は変わらない。
    // 2026-12-27 (第 24 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま・本文も前回と同じ) で再確認。項目の値は変わらない。
    verifiedAt: '2026-12-27',
  },
  {
    provider: 'Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)',
    eventKeys: ['Mina Wallet / Sumitomo Mitsui Card (Osaka Pref. subsidy)'],
    stage: 'pilot',
    assets: ['JPYC', 'USDC'],
    chains: [],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['wallet'],
    posIntegration: null,
    region: 'Osaka',
    announcedAt: '2026-08-26',
    startedAt: null,
    plannedPeriod: '2026-10..2027-02',
    sourceUrl: OSAKA_SUBSIDY_URL,
    // 2026-12-07 (第 20 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-13 (第 21 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-17 (第 22 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-20 (第 23 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま・本文も前回と同じ) で再確認。項目の値は変わらない。
    // 2026-12-27 (第 24 回): 府のページ (更新日 11/30 のまま) と交付決定事業一覧 (最終更新 11/11 のまま・本文も前回と同じ) で再確認。項目の値は変わらない。
    verifiedAt: '2026-12-27',
  },
  {
    provider: 'Mi&T (Osaka Pref. subsidy)',
    eventKeys: ['Mi&T (Osaka Pref. subsidy)'],
    stage: 'pilot',
    assets: ['JPYC'],
    // 2026-11-18 (第 15 回): 2026-11-11 の自社 PR TIMES「現時点では、Kaia 上の JPYC に対応」。
    chains: ['kaia'],
    settlementCurrency: null,
    // 2026-08-31 Mi&T 自社 PR TIMES で「決済額の 1.0% のみ」と開示 (changelog fee_change と同一 PR)。
    // 2026-11-11 の PR TIMES も合計 1.0% (インフラ利用料 0.5% + 利用者還元の原資 0.5%) で変わらない。
    merchantFee: '1.0%',
    integrations: ['in-store'],
    posIntegration: null,
    region: 'Osaka',
    announcedAt: '2026-08-26',
    // 2026-11-18 (第 15 回): 2026-11-11 の PR TIMES が明示した開始日 (「開始日：2026年11月16日（月）」)。MisePay・
    // ローソンと同じく、発表が明示した開始日を入れる。終わりは「2027年3月中旬まで（予定）」なので plannedPeriod は残す。
    startedAt: '2026-11-16',
    plannedPeriod: '2026-11..2027-03',
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000005.000187870.html',
    // 2026-11-23 (第 16 回): Mi&T 公式 X (11/23) の報告 (登録者 50 人超・中百舌鳥のお店) で、項目の値は変わらない。
    // 2026-12-01 (第 18 回): 府のページ (11/30 更新) と PR TIMES の一覧で再確認。項目の値は変わらない。
    // 2026-12-05 (第 19 回): 府のページ (更新日 11/30 のまま) と PR TIMES の一覧 (最新 11/11 のまま) で再確認。12/02 からの
    // 公式 X の学生向けの 500 JPYC の配布は販促なので項目に入れない。項目の値は変わらない。
    // 2026-12-07 (第 20 回): 府のページ (更新日 11/30 のまま) と PR TIMES の一覧 (最新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-13 (第 21 回): 府のページ (更新日 11/30 のまま) と PR TIMES の一覧 (最新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-17 (第 22 回): 府のページ (更新日 11/30 のまま) と PR TIMES の一覧 (最新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-20 (第 23 回): 府のページ (更新日 11/30 のまま) と PR TIMES の一覧 (最新 11/11 のまま) で再確認。項目の値は変わらない。
    // 2026-12-27 (第 24 回): 府のページ (更新日 11/30 のまま) と PR TIMES の一覧 (最新 11/11 のまま) で再確認。項目の値は変わらない。
    verifiedAt: '2026-12-27',
  },
  {
    // 2026-09-04 の第 2 回週次更新で追跡開始 (発表は 2026-07-13・backfill)。
    provider: 'NetStars Stablecoin Pay',
    eventKeys: ['NetStars Stablecoin Pay'],
    stage: 'commercial',
    assets: ['USDC', 'USDT', 'JPYC'],
    chains: ['solana', 'polygon'],
    settlementCurrency: null,
    merchantFee: '0.98% (tax-exempt)',
    integrations: ['in-store'],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-07-13',
    startedAt: '2026-07-13',
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000185.000019526.html',
    // 2026-11-29 (第 17 回): Midnight Foundation・WEA JAPAN との MOU (11/27) の発表は、協業の対象の銘柄・開始時期・手数料を
    // 示していないので、項目の値は変わらない。
    // 2026-12-01 (第 18 回): 公式サイトのお知らせ (11/02〜11/30 の 8 件) で再確認。項目の値は変わらない。
    // 2026-12-05 (第 19 回): 公式サイトのお知らせ (11/05〜12/01 の 8 件・増えたのは 12/01 のエンジョイジャパンとの提携だけで
    // ステーブルコインに触れない) で再確認。項目の値は変わらない。
    // 2026-12-07 (第 20 回): 公式サイトのお知らせ (前回と同じ 11/05〜12/01 の 8 件) で再確認。項目の値は変わらない。
    // 2026-12-13 (第 21 回): 公式サイトのお知らせ (前回と同じ 11/05〜12/01 の 8 件) で再確認。項目の値は変わらない。
    // 2026-12-17 (第 22 回): 公式サイトのお知らせ (11/06〜12/15 の 8 件・増えたのは 12/15 の StarPay-Biz for Hotel への不正アクセスの
    // お知らせだけで、決済や精算は別のシステムで影響なしとしている) で再確認。項目の値は変わらない。
    // 2026-12-20 (第 23 回): 公式サイトのお知らせ (前回と同じ 11/06〜12/15 の 8 件) で再確認。項目の値は変わらない。
    // 2026-12-27 (第 24 回): 公式サイトのお知らせ (前回と同じ 11/06〜12/15 の 8 件) で再確認。項目の値は変わらない。
    verifiedAt: '2026-12-27',
  },
  {
    // 2026-09-29 の第 6 回週次更新で追跡開始 (発表は 2026-01-28 の PR TIMES・backfill)。
    // 手数料・対象資産・導入方式は公式ページ (2026-07-09) の記載: 手数料ゼロ・JPYC/USDC・店頭 QR (③)。チェーンは明記なし。
    // stage=commercial の根拠 = 同ページ「最短即日から決済受付を開始」「千房など多くの飲食店で利用」。
    // PR TIMES (1/28) は「開始予定」のみなので startedAt は null。
    provider: 'HashPort Wallet for Biz',
    eventKeys: ['HashPort Wallet for Biz'],
    stage: 'commercial',
    assets: ['JPYC', 'USDC'],
    chains: [],
    settlementCurrency: null,
    merchantFee: '0%',
    integrations: ['in-store'],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-01-28',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://wallet.hashport.com/news/forbiz',
    verifiedAt: '2026-09-29',
  },
  {
    // 2026-09-29 の第 6 回週次更新で追跡開始 (発表は 2026-07-07・backfill)。開始は 2026-07-08 (PR TIMES 本文「2026年7月8日より」)。
    provider: 'MisePay (Sowaka Japan)',
    eventKeys: ['MisePay (Sowaka Japan)'],
    stage: 'pilot',
    assets: ['JPYC'],
    chains: [],
    settlementCurrency: null,
    merchantFee: '0%',
    integrations: ['in-store'],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-07-07',
    startedAt: '2026-07-08',
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000001.000186655.html',
    verifiedAt: '2026-09-29',
  },
  {
    // 2026-09-29 の第 6 回週次更新で追跡開始 (発表は 2026-08-03・backfill)。関係者限定の実証 (8/6・8/17)。
    provider: 'Lawson (POS pilot)',
    eventKeys: ['Lawson (POS pilot)'],
    stage: 'pilot',
    assets: ['JPYC', 'USDC', 'USDT'],
    chains: [],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['in-store'],
    posIntegration: true,
    region: 'Japan',
    announcedAt: '2026-08-03',
    startedAt: '2026-08-06',
    plannedPeriod: null,
    sourceUrl: 'https://www.lawson.co.jp/company/news/detail/1530711_2504.html',
    verifiedAt: '2026-09-29',
  },
  {
    // 2026-10-08 の第 7 回週次更新で追跡開始。KDDI ニュースルーム: 2026-09-30 13:00 提供開始。
    // JPYC を au PAY 残高 (前払式支払手段) にチャージして au PAY 加盟店で使う wallet 型 (Mina Wallet 行と同じ型)。
    // WBTC・ETH は非ステーブルコインなので assets に入れない。チェーン・精算通貨・手数料は記載なし → [] / null。
    provider: 'αU wallet (KDDI / au Coincheck Digital Assets / HashPort)',
    eventKeys: ['αU wallet (KDDI / au Coincheck Digital Assets / HashPort)'],
    stage: 'commercial',
    assets: ['JPYC'],
    chains: [],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['wallet'],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-09-30',
    startedAt: '2026-09-30',
    plannedPeriod: null,
    sourceUrl: 'https://newsroom.kddi.com/news/detail/kddi_nr-1182_4741.html',
    verifiedAt: '2026-10-08',
  },
  {
    // 2026-11-02 の第 12 回週次更新で追跡開始。発表 2026-10-30・実証 2026-09-01〜09-08 (実施済み)。
    // 銘柄・チェーン・精算通貨・手数料は発表に記載なし → [] / null。POS は連動せず専用端末を単独で操作 (発表の前提条件)。
    provider: 'TISI / CARDNET',
    eventKeys: ['TISI / CARDNET'],
    stage: 'pilot',
    assets: [],
    chains: [],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['in-store'],
    posIntegration: false,
    region: 'Japan',
    announcedAt: '2026-10-30',
    startedAt: '2026-09-01',
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000001991.000011650.html',
    verifiedAt: '2026-11-02',
  },
  {
    // 2026-11-24 の第 16 回週次更新で追跡開始 (発表は 2026-11-19 の PR TIMES)。自社の EC サイトでの試験導入。
    // 本文は「導入しました」だが開始の日付は書いていないので startedAt は null。手数料・精算の記載はない (null)。
    provider: 'Nihon Chokuhan (EC pilot)',
    eventKeys: ['Nihon Chokuhan (EC pilot)'],
    stage: 'pilot',
    assets: ['JPYC'],
    chains: ['polygon'],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['ec'],
    posIntegration: null,
    // 自社の EC サイトでの導入で、決済の対象地域は本文に書いていない (本社が東京なのは所在地の記載) ので null。
    region: null,
    announcedAt: '2026-11-19',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000081.000166086.html',
    verifiedAt: '2026-11-23',
  },
  {
    // 2026-12-01 の第 18 回週次更新で追跡開始。AI エージェントとの会話から x402 対応の有料 API を 1 回ごとに買うリモート MCP の
    // α 版 (α 版なので stage は pilot)。α 版は 2026-11-27 の PR TIMES (https://prtimes.jp/main/html/rd/p/000000007.000188987.html・
    // 英文 "today launched the alpha version"・USDC だけ・Solana と Base) で公開・開始したので announcedAt と startedAt は 11/27。
    // 出典は JPYC on Polygon を足した 11/30 の発表 (DG SPS の行と同じく、出典を後の発表にしても発表日と開始日は最初のまま)。
    // assets と chains は 11/30 の本文の対応ネットワークの表 (Base の USDC・Solana の USDC と USDT・Polygon の JPYC と USDC と USDT)。
    // integrations は、利用者が API の利用料を 1 回ごとに払う型なので api。
    // 決済は利用者と各提供元の間の取引で、同社は仕組みの提供だけ (本文) なので、精算通貨・手数料は null。対象地域の記載はない。
    provider: 'AgentPay402 MCP (x402 Inc.)',
    eventKeys: ['AgentPay402 MCP (x402 Inc.)'],
    stage: 'pilot',
    assets: ['JPYC', 'USDC', 'USDT'],
    chains: ['base', 'solana', 'polygon'],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['api'],
    posIntegration: null,
    region: null,
    announcedAt: '2026-11-27',
    startedAt: '2026-11-27',
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000008.000188987.html',
    verifiedAt: '2026-12-01',
  },
  {
    // 2026-12-01 の第 18 回週次更新で追跡開始 (発表は 2026-12-01 の PR TIMES)。クリプタクトの有料プランの支払いに、自社で開発した
    // ステーブルコイン決済を導入 (本文は「導入しました」で試験とは書いていないので commercial・開始の日付は書いていないので
    // startedAt は null)。クリプタクト自身が受け取る側で、USDC の 1% は利用者が払う為替手数料なので merchantFee は null。
    // 受け取りは利用者のウォレットから同社への直接の送金で、円への精算の記載はない。対象地域の記載もない。
    provider: 'Cryptact (pafin)',
    eventKeys: ['Cryptact (pafin)'],
    stage: 'commercial',
    assets: ['USDC', 'JPYC'],
    chains: ['polygon'],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['ec'],
    posIntegration: null,
    region: null,
    announcedAt: '2026-12-01',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000104.000031324.html',
    verifiedAt: '2026-12-01',
  },
  {
    // 2026-12-13 の第 21 回週次更新で追跡開始。合同会社暗号屋のステーブルコイン決済「すてぶるペイ」。最初の発表は 2026-07-10 の
    // PR TIMES (https://prtimes.jp/main/html/rd/p/000000050.000062107.html) なので announcedAt は 7/10。12/07 の PR TIMES で
    // 「本番サービスを一般公開」し招待なしで加盟店の登録を受け付けたので stage は commercial。公開した日付は本文に書いていない
    // (「一般公開し、加盟店の募集を開始しました」だけ) ので startedAt は null (クリプタクトの行と同じ・Codex レビュー・第 23 回で 12/07 に)。加盟店は決済と同時に JPYC を自分のウォレットで受け取り、円への精算は
    // 書いていない (円にするのは加盟店が JPYC EX で償還する・料金のページ) ので settlementCurrency は null (Mi&T の行と同じ)。
    // 手数料は一律 5% で加盟店の負担 (料金のページ https://stbl-pay.com/fees/・国内の加盟店は消費税込み・国外の加盟店は消費税が
    // かからない = NetStars の行の '0.98% (tax-exempt)' と同じく税の扱いを括弧で補う・Fable の監査)。対象は EC サイトやオンラインサービスで、加盟店はサーバーから API で決済を作り、返ってきた決済ページ
    // (checkoutUrl) へ利用者を移す (加盟店向けのガイド https://stbl-pay.com/docs/) ので integrations は api と ec (第 23 回で in-store を追加)
    // (Codex レビュー)。対象地域は本文にも料金のページにも書いていない。
    // 2026-12-20 (第 23 回): 対応チェーンは 12/07 の本文と料金のページに無かったが、加盟店向けガイドの用語集
    // (https://stbl-pay.com/docs/reference/glossary/・ページに日付なし) が「STBLpay が使うブロックチェーン」を Polygon とし、
    // 利用者のウォレットと加盟店の受取ウォレットがここにあると書いているので chains を polygon にした (確認の行・diffs なし)。
    // 同じ日にトップページ (https://stbl-pay.com/) とプレスキット (https://stbl-pay.com/press/・更新日 12/12) が「2026年12月7日に
    // 一般提供を開始しました」と書いているのを確かめたので startedAt を 12/07 に (発表が明示した開始日を入れる MisePay・Mi&T と同じ)。
    // トップページは「お店のレジでは、QR を読んで残高から払えます (常連さん向け)」「QR なら、サイトへの組み込みなしで、お店に貼って
    // 始められます」とも書くので integrations に in-store を足した (POS との連携は書いていないので posIntegration は null のまま)。
    // 出典は chains の根拠の用語集に (DG SPS の行の前例・12/07 の発表は changelog の added の行に残る)。Codex レビュー。
    // 2026-12-27 (第 24 回): 12/29〜1/4 の一部停止の告知 (12/25) は changelog のみ (一時的な停止で、項目の値は変わらない)。
    provider: 'STBLpay (Angoya)',
    eventKeys: ['STBLpay (Angoya)'],
    stage: 'commercial',
    assets: ['JPYC'],
    chains: ['polygon'],
    settlementCurrency: null,
    merchantFee: '5% (tax-inclusive in Japan)',
    integrations: ['api', 'ec', 'in-store'],
    posIntegration: null,
    region: null,
    announcedAt: '2026-07-10',
    startedAt: '2026-12-07',
    plannedPeriod: null,
    sourceUrl: 'https://stbl-pay.com/docs/reference/glossary/',
    verifiedAt: '2026-12-20',
  },
  {
    // 2026-12-13 の第 21 回週次更新で追跡開始 (発表は 2026-12-09 の PR TIMES・α 版の提供を開始)。日本株の開示データを銘柄ごとに
    // x402 で売るデータ API の α 版なので stage は pilot。公開した日付は本文に書いていない (「公開しました」だけで、11/27 の
    // AgentPay402 MCP の "today launched" と違う) ので startedAt は null (Codex レビュー)。同じ x402 株式会社の AgentPay402 MCP (買う側の道具) とは別の行。
    // JPYC は Polygon・USDC は Solana (本文)。integrations は、利用者が API の利用料を 1 回ごとに払う型なので api。
    // 同社自身が売り手で受け取る側なので、精算通貨・加盟店手数料は null。対象地域の記載はない。
    provider: 'EDINET402 (x402 Inc.)',
    eventKeys: ['EDINET402 (x402 Inc.)'],
    stage: 'pilot',
    assets: ['JPYC', 'USDC'],
    chains: ['polygon', 'solana'],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['api'],
    posIntegration: null,
    region: null,
    announcedAt: '2026-12-09',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000010.000188987.html',
    verifiedAt: '2026-12-13',
  },
  {
    // 2026-12-13 の第 21 回週次更新で追跡開始 (発表と開始は 2026-12-11 のコインチェックのプレスリリース)。USDC の QR コード決済・
    // 寄付受付で、導入第 1 号の即成院は「実証実験ではなく実際の運用」(同日の別の発表) なので stage は commercial。
    // 精算通貨・手数料はサービスのページ (https://corporate.coincheck.com/partners/pay/lp): 受け取った USDC を Coincheck が
    // 日本円に交換して導入事業者に付与・決済手数料 0%・Coincheck の為替レートと市場の実勢レートの差 (スプレッド) は導入事業者の
    // 負担 (NetStars の行の '0.98% (tax-exempt)' と同じく括弧で補う)。今は寺社の賽銭の受付で、参拝者がその場で賽銭箱の脇の
    // QR コードを読み取って払う (即成院の発表) = 店頭の QR と同じ対面の受け取りなので integrations は in-store (将来は実店舗の
    // 決済にも広げる想定)。POS との連携は書いていない。対応チェーンはどの発表にも書いていない。
    provider: 'Coincheck Pay (Coincheck)',
    eventKeys: ['Coincheck Pay (Coincheck)'],
    stage: 'commercial',
    assets: ['USDC'],
    chains: [],
    settlementCurrency: 'JPY',
    merchantFee: '0% (FX spread borne by merchant)',
    integrations: ['in-store'],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-12-11',
    startedAt: '2026-12-11',
    plannedPeriod: null,
    sourceUrl: 'https://corporate.coincheck.com/press/8ZYvx2sY',
    verifiedAt: '2026-12-13',
  },
  {
    // 2026-12-17 の第 22 回週次更新で追跡開始 (発表と開始は 2026-12-14 のデジタルガレージのニュースリリース・本文「2026年12月14日より
    // 実施します」)。松屋銀座の一部の売場での店頭決済の実証なので stage は pilot・integrations は in-store。region は Japan
    // (店舗は東京都中央区銀座だが、都内 2 店舗のローソンの実証の行と同じく国で書く)。期間は 2026-12-14〜2027-02-28 (本文の表)。対象チェーンは本文の表と
    // JCB の実証の案内ページ (https://sc-payment.com/proofofconcept・2026-12-17 に確認) で一致: USDC は Arc / Base / Polygon・
    // JPYC は Polygon。JCB は利用者のステーブルコインを受け取り、後日加盟店へ「法定通貨」で支払う (本文) が、円とは書いていない
    // ので settlementCurrency は null。専用決済端末と CPS のアプリ・ゲートウェイを使うと書くが、POS との連携は書いていない。
    // 手数料は書いていない。2/19 の DG・JCB・りそな HD の実証とは発表も参加社も別なので、別の行にする。
    provider: 'Digital Garage / JCB / CPS / Matsuya',
    eventKeys: ['Digital Garage / JCB / CPS / Matsuya'],
    stage: 'pilot',
    assets: ['USDC', 'JPYC'],
    chains: ['arc', 'base', 'polygon'],
    settlementCurrency: null,
    merchantFee: null,
    integrations: ['in-store'],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-12-14',
    startedAt: '2026-12-14',
    plannedPeriod: '2026-12..2027-02',
    sourceUrl: 'https://www.garage.co.jp/pr/release/20261214/',
    verifiedAt: '2026-12-17',
  },
  {
    // 2026-12-17 の第 22 回週次更新で追跡開始 (発表は 2026-12-16 の PR TIMES)。JPYC (Polygon) と USDC (Base) で支援を受ける
    // 購入型・寄付型のクラウドファンディングで、「正式展開し、掲載募集を開始」なので stage は commercial。その日付は本文に
    // 書いていないので startedAt は null (すてぶるペイの行と同じ)。オーナーは支援の成立と同時に支援額の 90% を JPYC / USDC で
    // 自分のウォレットに受け取り、円への精算は書いていないので settlementCurrency は null。merchantFee は通常プロジェクト
    // (購入型) の利用料 10% (税込) で、対象を括弧で補う (Codex レビュー・災害支援募金の 0% はクロスパ自身が主催する募金のもの・オーナーが任意に設定する 1〜50% の
    // 紹介報酬は利用料と別でオーナーが紹介者へ払う)。支援はウェブサイトの上で行うので integrations は ec。会社は神戸市だが、
    // 対象地域は書いていない (日本語と英語の表示) ので region は null。
    provider: 'CrowdBoost (ClosePa)',
    eventKeys: ['CrowdBoost (ClosePa)'],
    stage: 'commercial',
    assets: ['JPYC', 'USDC'],
    chains: ['polygon', 'base'],
    settlementCurrency: null,
    merchantFee: '10% (tax-inclusive, reward-based projects)',
    integrations: ['ec'],
    posIntegration: null,
    region: null,
    announcedAt: '2026-12-16',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://prtimes.jp/main/html/rd/p/000000007.000134208.html',
    verifiedAt: '2026-12-17',
  },
  {
    // 2026-12-27 の第 24 回週次更新で追跡開始 (発表は 2026-12-24 付の公式サイトの提携のページ・PR TIMES は 12/25)。バーチャルオフィスの月額利用料の JPYC 払いは
    // 「2027年2月頃から」の予定で、まだ始まっていないので stage は partnership・startedAt は null。終わりのある期間ではなく
    // 開始の時期だけの予定なので plannedPeriod は null (時期は changelog の行に書いた)。1SBC 自身が受け取る側で、手数料・精算・
    // 対応チェーン・支払いの方法は書いていない。全国 51 拠点の利用料が対象なので region は Japan。
    provider: '1SBC / JPYC',
    eventKeys: ['1SBC / JPYC'],
    stage: 'partnership',
    assets: ['JPYC'],
    chains: [],
    settlementCurrency: null,
    merchantFee: null,
    integrations: [],
    posIntegration: null,
    region: 'Japan',
    announcedAt: '2026-12-24',
    startedAt: null,
    plannedPeriod: null,
    sourceUrl: 'https://www.1sbc.com/partners/jpyc/',
    verifiedAt: '2026-12-27',
  },
];
