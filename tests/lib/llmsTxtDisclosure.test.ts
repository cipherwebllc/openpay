// public/llms.txt の開示ドリフト・フェンス (掟 14③)。
// 開示 3 点セットのうち LP (①) と法務文書 (②) は tests/app/legal.test.tsx 等が守るが、
// llms.txt は静的ファイルで今までフェンスが無く「変更時に目視 grep」の手動運用だった
// (放置すると AI 検索・AI エージェントが古い料率を引用し続ける)。
// 本テストは lib/legal.ts の DISCLOSED_* と各有料リソースの価格 SoT から期待文字列を
// **導出**して llms.txt に含まれることを検証する — 数値の直書きはしない (直書きすると
// フェンス自体がドリフト源になる)。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DISCLOSED_TIP_FEE_MODELS,
  DISCLOSED_CCTP_FEE,
  DISCLOSED_DUAL_RAIL_USDC,
  DISCLOSED_MOBILE_ORDER_FEE,
  DISCLOSED_RECOVER_FEE,
  DISCLOSED_SALES_MOVE,
  DISCLOSED_STORE_USDC_PAYMENT,
  DISCLOSED_X402_FEE,
  DISCLOSED_LICENSE_NFT,
  cctpFeeDisclosureValues,
} from '@/lib/legal';
import {
  DIRECTORY_DETAIL_PRICE_JPYC,
  JPYC_PAYMENTS_RESOURCE,
  JPYC_SERVICES_RESOURCE,
} from '@/lib/directory/paidResources';
import {
  USDC_DIRECTORY_DETAIL,
  USDC_DIRECTORY_LICENSED,
  USDC_DIRECTORY_LIST,
  USDC_DIRECTORY_SEARCH,
  USDC_PAYMENT_MONITOR,
  USDC_SERVICE_MONITOR,
} from '@/lib/directory/usdcResource';
import {
  USDC_JPYC_ACTIVITY,
  USDC_JPYC_ATTEST,
  USDC_JPYC_BALANCE,
  USDC_JPYC_SUPPLY,
  USDC_JPYC_TRANSFERS,
} from '@/lib/jpyc/liveResources';
import { USDC_STORES } from '@/lib/x402/usdcStores';

const llms = readFileSync(join(process.cwd(), 'public', 'llms.txt'), 'utf8');
const lines = llms.split('\n');

/** path を `GET <path>` で言及している行 (無ければ fail — 商品が llms.txt から消えている)。 */
function lineMentioning(path: string): string {
  const hit = lines.find((l) => l.includes(`\`GET ${path}`));
  expect(hit, `llms.txt に \`GET ${path}\` の行が無い`).toBeDefined();
  return hit!;
}

/**
 * `GET <path>` の言及位置から、その直後の「x402 利用料」までの断片。
 *
 * 素朴に「行が `<price> JPYC` を含む」で検査すると、行末の「x402 利用料 1%・最低 1 JPYC」に
 * 誤マッチして price='1' の検査が常に真になり (フェンスとして無意味)、1 行に 2 商品が並ぶ行
 * (demo と stores) では隣の商品の価格でも通ってしまう。商品名の直後だけを見る。
 */
function priceSegment(path: string): string {
  const line = lineMentioning(path);
  const from = line.indexOf(`\`GET ${path}`);
  const rest = line.slice(from);
  const feeAt = rest.indexOf('x402 利用料');
  return feeAt === -1 ? rest : rest.slice(0, feeAt);
}

/** regex の全一致について、捕捉した数値が期待どおりであることを検証 (少なくとも 1 件)。 */
function expectEveryMatch(re: RegExp, expected: string[], label: string): void {
  const matches = [...llms.matchAll(re)];
  expect(matches.length, `${label}: llms.txt に一致箇所が無い (文言の型が変わった?)`).toBeGreaterThan(0);
  for (const m of matches) {
    expect(m.slice(1), `${label}: ${m[0]}`).toEqual(expected);
  }
}

const pct = (bps: number): string => String(bps / 100);

const SELLER = '0x00000000000000000000000000000000000000A1';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('public/llms.txt 開示同期 (掟 14③)', () => {
  it('limits same-transaction fee splitting to gasless payments in the non-custody summary', () => {
    const line = lines.find((line) => line.startsWith('- ノンカストディ:'))!;
    expect(line).toContain('ガスレス決済では利用料が決済と同一取引内で分割され');
    expect(line).toContain('商品代金は店舗のウォレットへ直接・即時に着金');
  });

  // 2026-10-07: レジの通常決済の利用料を廃止。ガスレスは決済QR・レジ共通で % と最低額、通常決済の無料はレジを含む。
  // 2026-11-05: 注文リンク (/create の「注文リンク」タブ・JPYC だけ) のガスレス決済も同じ利用料なので、場面に足した。
  it('gasless JPYC (payment QR, register and order links) is percent + floor; standard payments are free including the register', () => {
    const fees = lines.find((line) => line.startsWith('- OpenPay 利用料:'))!;
    expect(fees).toContain(`JPYC ガスレス決済（決済QR・レジ（POS）・注文リンク）は決済額の ${pct(DISCLOSED_RECOVER_FEE.percentFromJulyBps)}%・最低 ${DISCLOSED_RECOVER_FEE.floorJpyc} JPYC（店舗負担）`);
    expect(fees).toContain('モバイル注文を除く通常決済（レジ（POS）を含む）・USDC 決済は OpenPay 利用料無料');
    expect(fees).toContain('レジの通常決済の利用料は 2026 年 10 月 7 日に廃止しました');
    expect(fees).not.toContain('レジ（POS）の JPYC 決済は通常決済（ガスあり）も');
    expect(fees).not.toContain('レジの JPYC 決済・モバイル注文を除く');
  });
  it('discloses the 13-tool profile and owner-only web purchase history', () => {
    const line = lines.find((line) => line.startsWith('- MCP パッケージ:'))!;
    expect(line).toContain('全 13 ツール');
    expect(line).toContain('`wallet_prove` は持ち主が /agent で SIWE ログインしたうえで一度だけ開く紐づけリンクを返し');
    expect(line).toContain('自分の Agent の購入履歴 (何を・いくら・tx) を閲覧できる');
  });
  it('x402 server records disclose retention from the last record', () => {
    expect(llms).toContain('x402 の決済記録 (買い手アドレス・商品 URL・金額・tx・日時) を最後の記録から 400 日保持する');
    expect(llms).not.toContain('OpenPay のサーバーは買い手別の購入履歴を保持しない');
  });
  it('license の行はチェーン・商品政策・権利・不明を同じ文脈で開示する', () => {
    const line = lineMentioning('/api/license/verify');
    expect(lineMentioning('/api/license/products/<id>')).toBe(line);
    for (const text of ['ENABLE_LICENSE_NFT_PUBLIC=1', 'プロフィール・SIWE', '認証不要の v1 商品 descriptor', 'remaining:null', 'SDK 0.7.1']) expect(line).toContain(text);
    const d = DISCLOSED_LICENSE_NFT;
    for (const fact of [d.chainName, d.testChainName, d.asset, d.standard, '販売数 ' + d.minSupply + '〜' + d.maxSupply.toLocaleString('en-US'), '整数価格 ' + d.minPriceJpyc.toLocaleString('en-US') + ' JPYC 以上']) expect(line).toContain(fact);
    for (const text of ['flag 既定 OFF', '譲渡不可が既定', '回数・残高はない', '権利は購入時', '発行遅延・失敗でも無効にならない', '売り手負担の別送金', 'gating は保証しない', '公開台帳', 'entitled:null', '法的適合性の認定ではない']) expect(line).toContain(text);
  });
  it('決済 QR (recover) 利用料 = DISCLOSED_RECOVER_FEE', () => {
    expectEveryMatch(
      /決済額の (\d+)%・最低 (\d+) JPYC/g,
      [pct(DISCLOSED_RECOVER_FEE.percentFromJulyBps), String(DISCLOSED_RECOVER_FEE.floorJpyc)],
      'recover',
    );
  });

  // 2026-11-07 (改定案): 「売上をほかのウォレットへ移す」は決済ではないので「- OpenPay 利用料:」の行に混ぜず、別の行に書く。
  // 型 = 「送金 1 回につき N JPYC」の全一致 (= DISCLOSED_SALES_MOVE.feeJpyc)。チップ・利用料の行のフェンスが数える語
  // (「チップは」「徴収はありません」) は新しい行に入れない (下のチップのフェンスが 1 回だけと固定している)。
  // 文の中身 (利用条件・JPYC EX と取引所・取消不可) は tests/lib/salesMoveDisclosure.test.ts が見る。
  it('売上の移動 = DISCLOSED_SALES_MOVE (別の行・送金 1 回につき N JPYC の全一致・チェーン)', () => {
    expectEveryMatch(/送金 1 回につき (\d+) JPYC/g, [String(DISCLOSED_SALES_MOVE.feeJpyc)], 'sales move');
    const line = lines.find((l) => l.startsWith('- 売上の移動:'))!;
    expect(line).toBeDefined();
    expect(line).toContain(`${DISCLOSED_SALES_MOVE.chainNames.join('・')} の JPYC`);
    expect(line).toContain(`利用料は送金 1 回につき ${DISCLOSED_SALES_MOVE.feeJpyc} JPYC で、移す額に上乗せ`);
    expect(line).toContain(`移す額は 1 回 ${DISCLOSED_SALES_MOVE.minJpyc} JPYC 以上`);
    expect(line).not.toContain('チップは');
    expect(line).not.toContain('徴収はありません');
    // 「- OpenPay 利用料:」の行 (決済・チップ) には混ぜない。
    expect(lines.find((l) => l.startsWith('- OpenPay 利用料:'))).not.toContain('売上をほかのウォレットへ移す');
  });

  it('モバイル注文 利用料 = DISCLOSED_MOBILE_ORDER_FEE (本文・冒頭は詳細へ案内)', () => {
    expectEveryMatch(
      /店内 (\d+)%・時間指定の事前注文 (\d+)%/g,
      [pct(DISCLOSED_MOBILE_ORDER_FEE.storefrontBps), pct(DISCLOSED_MOBILE_ORDER_FEE.preorderBps)],
      'mobile order',
    );
    // 冒頭は上限料率を断定せず、最低額と負担者を含む下の料金説明へ案内する。
    expect(lines.find((line) => line.startsWith('> OpenPay'))).toContain('料率・最低額・負担者は下記');
    expect(llms).not.toMatch(/手数料0〜\d+%/);
  });

  it('x402 利用料 (JPYC 購入の買い手負担) = DISCLOSED_X402_FEE — 言及箇所すべて', () => {
    expectEveryMatch(
      /x402 利用料[（ ](?:価格の )?(\d+)%・最低 (\d+) JPYC/g,
      [pct(DISCLOSED_X402_FEE.bps), String(DISCLOSED_X402_FEE.floorJpyc)],
      'x402 fee',
    );
  });

  it('ストア USDC 決済 / dual-rail USDC = チェーン名と 0% が開示定数と一致', () => {
    expectEveryMatch(
      /USDC 購入（(\w+)）では OpenPay の x402 利用料は (\d+)%/g,
      [DISCLOSED_STORE_USDC_PAYMENT.chainName, pct(DISCLOSED_STORE_USDC_PAYMENT.openPayFeeBps)],
      'store usdc',
    );
    expectEveryMatch(
      /OpenPay の USDC 側手数料 (\d+)%/g,
      [pct(DISCLOSED_DUAL_RAIL_USDC.openPayFeeBps)],
      'dual-rail',
    );
    expect(llms).toContain(`USDC（${DISCLOSED_DUAL_RAIL_USDC.chainName}・標準 x402）`);
    // 第三者出品の Arc (出品者のオプトイン) は Circle Gateway で精算し、売上は出品者の Gateway 残高に入る。
    expect(llms).toContain(`${DISCLOSED_DUAL_RAIL_USDC.arcChainName}（\`eip155:${DISCLOSED_DUAL_RAIL_USDC.arcChainId}\`）の USDC も提示する`);
    expect(llms).toContain('売上は出品者の受取アドレスの Gateway 残高に入り、出品者が https://open-pay.jp/ja/discovery/arc-payout で受取アドレスのウォレットから全額を Arc の USDC として引き出す');
    // 引き出しの費用 (Circle の手数料・受け取りの取引のネットワーク手数料は出品者) と受取先の制限 (2026-10-21)。
    // 2026-10-30 (D-3): Circle の手数料は Circle が決めて変わりうるので固定額を書かず、引き出し画面の見積もりへ案内する
    // (固定額を書くと、Circle が変えたときに AI 検索・エージェントが古い額を引用し続け、CI も気づかない)。
    expect(llms).toContain('Circle の手数料は引き出すたびに Gateway 残高から引かれる〔引き出し画面に見積もり額を表示〕・受け取りの取引のネットワーク手数料は出品者のウォレットの Arc の USDC・受取先は EOA に限る');
    const payoutTerms = llms.match(/Arc の USDC として引き出す（[^）]*）/)?.[0];
    expect(payoutTerms).toBeDefined();
    expect(payoutTerms).not.toMatch(/\d[\d.,]*\s*USDC/);
    expect(llms).not.toContain('第三者出品の USDC 面は Base のみ');
    expect(llms).toContain('コードを書かずに使えるゲートウェイ x402-jpyc-gateway で動かしている出品は（SDK 版のゲートは Arc を提示しない）');
    // 「Arc は通常決済のみ」「店舗のウォレットへ直接着金」にも x402 の Circle Gateway 経由の例外。
    expect(llms).toContain('Arc は通常決済のみ〔x402 で Circle Gateway を通す支払いは除く・後述〕');
    expect(llms).toContain('直接・即時に着金（x402 で Circle Gateway を通す Arc の支払いは、受取先の Gateway 残高に入り受取先が引き出す');
  });

  // E17: FIRST_PARTY_RESOURCES はカタログ flag で伸び縮みするので、全 flag を ON にして
  // 最大のカタログ (openapi-discovery.test.ts の load() と同じ手順) で網羅性を検証する。
  // 個別 named import の手書きリストだと新規追加時の載せ忘れ (/api/paid/demo・/stores 等) を
  // 検出できない — カタログそのものを SoT にする。
  it('有料 API の価格 = 各リソース SoT (JPYC 建て・FIRST_PARTY_RESOURCES 全件を網羅)', async () => {
    vi.stubEnv('NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY', '1');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_X402_FACILITATOR', '1');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_SHOPS_API', '1');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_ORDER_RELAY', '1');
    vi.stubEnv('ENABLE_AGENT_ORDER', '1');
    vi.stubEnv('X402_PAY_TO_ADDRESS', SELLER);
    vi.resetModules();
    const { FIRST_PARTY_RESOURCES } = await import('@/lib/x402/firstParty');
    // flag の stub 漏れでカタログが縮んだまま「全件 OK」になるのを防ぐ (openapi-discovery.test.ts と同じ数)。
    expect(FIRST_PARTY_RESOURCES.length).toBe(7);
    for (const r of FIRST_PARTY_RESOURCES) {
      expect(priceSegment(r.path), r.path).toContain(`${r.priceJpyc} JPYC`);
    }
  });

  it('有料 API の価格 = 各リソース SoT (USDC 建て)', () => {
    for (const r of [
      USDC_DIRECTORY_LICENSED,
      USDC_DIRECTORY_LIST,
      USDC_DIRECTORY_SEARCH,
      USDC_SERVICE_MONITOR,
      USDC_PAYMENT_MONITOR,
      USDC_JPYC_SUPPLY,
      USDC_JPYC_BALANCE,
      USDC_JPYC_TRANSFERS,
      USDC_JPYC_ACTIVITY,
      USDC_JPYC_ATTEST,
      USDC_STORES,
    ]) {
      expect(lineMentioning(r.path), r.path).toContain(`${r.priceUsd} USDC`);
    }
  });

  it('1 件 (slug) の価格 = SoT (JPYC は額面 + 利用料・USDC は上乗せなし)', () => {
    expect(priceSegment('/api/paid/japan-web3-directory/{slug}')).toContain(
      `1 件 ${DIRECTORY_DETAIL_PRICE_JPYC} JPYC + `,
    );
    const line = lineMentioning(USDC_DIRECTORY_DETAIL.path);
    const from = line.indexOf(`\`GET ${USDC_DIRECTORY_DETAIL.path}`);
    const segment = line.slice(from, line.indexOf('）', from));
    expect(segment).toContain(`1 件 ${USDC_DIRECTORY_DETAIL.priceUsd} USDC`);
  });

  it('licensed export copy uses the price SoT', () => {
    expect(lineMentioning(USDC_DIRECTORY_LICENSED.path)).toContain(
      `ライセンス版 \`GET ${USDC_DIRECTORY_LICENSED.path}\`（全件 + 商用利用条件 + 署名 ${USDC_DIRECTORY_LICENSED.priceUsd} USDC）`,
    );
  });

  it('Monitor の無料 teaser と nextChangedSince エコーが両商品の行に載っている', () => {
    for (const [paid, teaser] of [
      [JPYC_SERVICES_RESOURCE.path, '/api/jpyc/services/teaser'],
      [JPYC_PAYMENTS_RESOURCE.path, '/api/stablecoin-payments/teaser'],
    ] as const) {
      const line = lineMentioning(paid);
      expect(line).toContain(`\`GET ${teaser}\``);
      expect(line).toContain('nextChangedSince');
    }
  });

  // 第 7 回レビュー E17 follow-up (Codex): 「1 日が分割されない」は delta の limit だけの保証。snapshot は
  // 直近 limit 件で切るので同じ日の途中で切れる。両商品の行で区別して書き、続きの再送の扱いも分ける。
  it('Monitor の limit は delta = 日付境界・snapshot = 直近 limit 件と書き分け、再送なしは delta のページ間に限る', () => {
    for (const paid of [JPYC_SERVICES_RESOURCE.path, JPYC_PAYMENTS_RESOURCE.path]) {
      const line = lineMentioning(paid);
      expect(line).toContain('delta の `limit` は日付境界で丸められ 1 日が分割されることはない');
      expect(line).toContain('スナップショットは直近 `limit` 件で、同じ日の途中で切れることがある');
      expect(line).toContain('delta のページ間では再送も取りこぼしもなし');
      expect(line).not.toMatch(/(?<!delta の )`limit` は日付境界で丸められ/); // 限定なしの書き方に戻さない
    }
  });

  // 同 follow-up: Payment Monitor の重複排除キーは slug (無いときは provider)。slug が付く前に保存した
  // イベントは provider の鍵なので、slug つきの行は同じ行の provider で組んだ旧い鍵とも照合する。
  it('Payment Monitor の行に重複排除キーと slug 移行の手順が載っている', () => {
    const line = lineMentioning(JPYC_PAYMENTS_RESOURCE.path);
    expect(line).toContain('重複排除は slug+date+changeCategory');
    expect(line).toContain('slug が付く前に保存したイベントは provider で保存されているので、slug つきの行は同じ行の provider で組んだ旧い鍵とも照合する');
    expect(line).toContain('provider はイベントごとに記録時の名前で固定され、改名に追随しない');
  });

  // 料金ページ (/pricing) の行は「主要ページ」の「OpenPay トップ」の直後。料率は「- OpenPay 利用料:」行が正で、
  // この行に数字を書くと上の全一致フェンスの外で料率の面が 1 つ増える (掟 14③) ので、数字を入れない。
  it('主要ページに料金ページの行があり、その行に料率・金額の数字を書かない', () => {
    const at = lines.findIndex((l) => l.startsWith('- [料金](https://open-pay.jp/ja/pricing):'));
    expect(at, 'llms.txt に料金ページ (https://open-pay.jp/ja/pricing) の行が無い').toBeGreaterThan(-1);
    expect(lines[at - 1]).toMatch(/^- \[OpenPay トップ\]\(https:\/\/open-pay\.jp\/ja\):/);
    const line = lines[at];
    expect(line).not.toMatch(/\d+\s*%/);
    expect(line).not.toMatch(/\d+\s*JPYC/);
    expect(line).not.toMatch(/\d+\s*(?:USDC|wei|円)/);
    expect(line).toContain('料率は上の「OpenPay 利用料」と同じ');
    // 「上の」が指す「- OpenPay 利用料:」行は、この行より前にある。
    expect(lines.findIndex((l) => l.startsWith('- OpenPay 利用料:'))).toBeLessThan(at);
  });

  it('Activity は独立した価格・preview・observedAt/expiresAt の再購入ルールを持つ', () => {
    const line = lineMentioning(USDC_JPYC_ACTIVITY.path);
    expect(line).toContain(USDC_JPYC_ACTIVITY.priceUsd + ' USDC');
    // Attestation は別行 (下の専用検査) なので、この行の価格は Activity だけ。
    expect(line.match(/\b[0-9.]+ USDC\b/g)).toEqual([USDC_JPYC_ACTIVITY.priceUsd + ' USDC']);
    expect(line).toContain('GET /api/jpyc/activity/preview?chain=polygon');
    expect(line).toContain('observedAt');
    expect(line).toContain('expiresAt');
    expect(line).toContain('同じなら買わない');
    expect(line).toContain('settle なし');
  });
});

it('Attestation の価格と法的証明でない旨を開示する', () => {
  const line = lineMentioning(USDC_JPYC_ATTEST.path);
  expect(line).toContain('GET ' + USDC_JPYC_ATTEST.path + '?chain=&tx=');
  expect(line).toContain('署名付き JSON で返す ' + USDC_JPYC_ATTEST.priceUsd + ' USDC');
  expect(line).toContain('法的証明ではない');
  expect(line).toContain('観測時点');
  expect(line).toContain('確定を保証しない');
  expect(line).toContain('confirmations・finality は署名対象外');
  expect(line).toContain('未確定・確定状況不明でも署名');
  // 課金前に止まる分岐 (未採掘・組み替えで外れたと確認できた tx・JPYC 転送なし・RPC 障害) を AI に伝える。
  expect(line).toContain('課金なし');
  // 組み替えで外れたと確認できた tx は署名も課金もしない (lib/jpyc/paymentRecord.ts)。この条件だけが文から消えると、
  // AI が「未確定でも署名される = 外れた tx でも課金される」と読むので、開示の後退を検出する。
  expect(line).toContain('チェーンの組み替えで外れたと確認できた tx');
});

it('tip disclosure distinguishes all three fee models unconditionally', () => {
  const feeLine = lines.find((line) => line.startsWith('- OpenPay 利用料:'))!;
  // 下の split はチップの文を最初の「チップは」で切り出す。2 つ目が入ると別の文で切れてフェンスが素通りになる。
  expect(feeLine.split('チップは'), '「- OpenPay 利用料:」行の「チップは」は 1 回だけ').toHaveLength(2);
  const tip = feeLine.split('チップは')[1].split('クリエイターのデジタル商品')[0];
  expect(tip).toContain(`約 ${DISCLOSED_TIP_FEE_MODELS.jpycRelay.floorJpyc} JPYC`);
  expect(tip).toContain('USDC (Base) は送る側が Paymaster');
  expect(tip).toContain('USDC (Arc) は標準モード');
  expect(tip).toContain('ネットワーク手数料を USDC でウォレットから直接負担');
  expect(tip).toContain('いずれも OpenPay の徴収はありません');
  expect(tip).not.toMatch(/(?:全て|すべて).*ガス不要/);
  // 2026-10-11 (D1): JPYC のガス相当額は OpenPay へ届く。「徴収なし」は USDC の文の中に限る
  // (JPYC の文の直後に「いずれも徴収なし」を置くと、JPYC のチップからも受け取らないと読める)。
  const usdcAt = tip.indexOf('USDC (Base) は');
  const jpyc = tip.slice(tip.indexOf('JPYC は送る側'), usdcAt);
  expect(jpyc).toContain('この分は OpenPay へ送られます');
  expect(jpyc).not.toContain('徴収はありません');
  expect(tip.slice(usdcAt)).toContain('USDC ではいずれも OpenPay の徴収はありません');
  expect(tip.split('徴収はありません'), '「徴収はありません」は USDC の文の 1 回だけ').toHaveLength(2);
});

// 2026-10-11 (D2): AI エージェントが x402 で直接払うモバイル注文 (/api/agent-order/pay・本番 ON) は、モバイル注文の
// 利用料ではなく x402 利用料を買い手が上乗せする。数字は上の「x402 利用料」の全一致フェンスでも照合される型にする。
it('AI エージェントが x402 で直接払うモバイル注文の利用料を「- OpenPay 利用料:」行で開示する', () => {
  const feeLine = lines.find((line) => line.startsWith('- OpenPay 利用料:'))!;
  expect(feeLine).toContain(
    `AI エージェントが x402 で直接支払うモバイル注文は、モバイル注文の利用料に代えて x402 利用料（価格の ${pct(DISCLOSED_X402_FEE.bps)}%・最低 ${DISCLOSED_X402_FEE.floorJpyc} JPYC）を買い手が上乗せ（店舗は注文額をそのまま受領）`,
  );
  // モバイル注文の料率の文のあとに置く (人が払う注文の料率と並べて読めるように)。
  expect(feeLine.indexOf('AI エージェントが x402 で直接支払うモバイル注文')).toBeGreaterThan(feeLine.indexOf('時間指定の事前注文'));
});

// 2026-10-12: 他のチェーンから Arc 以外のチェーン宛てに払う (Circle CCTP V2) とき、Circle の転送手数料は受け取る側の
// 着金額から差し引かれる (Arc 宛ては支払う側が上乗せ)。上限は DISCLOSED_CCTP_FEE から導いた値と全一致で照合する。
it('他チェーンから Arc 以外への支払いは、Circle の転送手数料 (上限 = DISCLOSED_CCTP_FEE) が受け取る側の着金額から差し引かれる', () => {
  const v = cctpFeeDisclosureValues(DISCLOSED_CCTP_FEE);
  expectEveryMatch(
    /Circle の転送手数料〔決済額の最大 ([\d.]+)%・([\d.]+) USDC 未満は最大 ([\d.]+) USDC〕/g,
    [v.cctpMaxPercent, v.cctpSmallBelowUsdc, v.cctpSmallCapUsdc],
    'cctp fee',
  );
  const line = lines.find((l) => l.startsWith('- 対応チェーン:'))!;
  const arc = line.indexOf('他チェーンの USDC から Arc への支払いは Circle の転送で対応し、転送手数料は支払う側が上乗せ負担・OpenPay 徴収なし');
  const cctp = line.indexOf(
    `他の 6 チェーンはクロスチェーン支払い自動対応で、Circle の転送手数料〔決済額の最大 ${v.cctpMaxPercent}%・${v.cctpSmallBelowUsdc} USDC 未満は最大 ${v.cctpSmallCapUsdc} USDC〕は支払う側への上乗せではなく受け取る側の着金額から差し引かれ、OpenPay 徴収なし`,
  );
  expect(arc).toBeGreaterThan(-1);
  expect(cctp).toBeGreaterThan(arc);
});
