#!/usr/bin/env node
// 運営向け x402 settle 台帳レポート (誰が・どの商品を・いくらで)。
// lib/x402/settleLedger が KV に残す 1 行/settle を読むだけ — 管理 API/画面は作らない。
//
// 使い方 (creds は scripts/metrics-report.mjs と同じ):
//   read -s KV_REST_API_TOKEN && export KV_REST_API_TOKEN
//   export KV_REST_API_URL=https://xxxx.upstash.io
//   node scripts/settle-ledger-report.mjs            # 今月+先月
//   node scripts/settle-ledger-report.mjs 2026-09    # 指定月
//   node scripts/settle-ledger-report.mjs 2026-09 --json   # 生データを JSON で出す
//
// ⚠️ 台帳は「server が観測できた settle 成功」のヒントで、KV 障害時は欠損しうる。
// 決済の真実はオンチェーン (Basescan / Polygonscan)。自社・関係者ウォレット (lib/firstPartyWallets.json・
// lib/externalPurchases.ts の FIRST_PARTY_WALLETS と同じ一覧) は payer 側で印を付ける (外部購入の集計と同じ線引き)。

import { readFileSync } from 'node:fs';
import { monthOf } from './lib/month-of.mjs';
import { createReportKv } from './lib/report-kv.mjs';

const url = process.env.KV_REST_API_URL;
const token = process.env.KV_REST_API_TOKEN;
if (!url || !token) {
  console.error('KV_REST_API_URL / KV_REST_API_TOKEN を export してください (ヘッダーコメント参照)');
  process.exit(1);
}

// 自社ウォレット一覧は externalPurchases.ts と同じ JSON の SoT から読む (cwd 非依存)。
const firstPartyWallets = JSON.parse(readFileSync(new URL('../lib/firstPartyWallets.json', import.meta.url), 'utf8'));
const firstParty = new Set(
  firstPartyWallets.map(({ address }) => address.toLowerCase()),
);

const kv = createReportKv({ url, token });

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const monthArgs = args.filter((a) => /^\d{4}-\d{2}$/.test(a));
const months = monthArgs.length > 0 ? monthArgs : [monthOf(0), monthOf(-1)];

const short = (addr) => (addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : '-');
const pathOf = (resource) => {
  try {
    return new URL(resource).pathname;
  } catch {
    return resource || '(unknown)';
  }
};
// 審査済みの掲載の型 (ジョブごとの支払い URL) で買われた行は、掲載 ID (listingId) つきで、resource の末尾が
// 切り詰めた ID になっている (lib/x402/settleLedger.ts)。パスのままだとジョブごとに別の商品に割れるので、
// 掲載 ID を集計のキーにする (パスは表示にだけ使う。審査し直してパスが変わっても、同じ掲載は 1 行)。
// listingId の無い行は今までどおりパスがキーで、表示もパス。
const listingOf = (row) => (typeof row.listingId === 'string' && row.listingId !== '' ? row.listingId : null);
const productKey = (row) => {
  const listing = listingOf(row);
  // 2 種類のキーを名前空間で分ける (resource が `data:listing:<id>` の行の pathname が `listing:<id>` になり、
  // 掲載 ID のキーと重ならないように)。キーは集計にだけ使い、表示には出ない。
  return listing === null ? `path:${pathOf(row.resource)}` : `listing:${listing}`;
};
// 渡した行の商品ごとの表示 (出てきた順)。掲載 ID つきの商品は、渡した行に出てきた「固定のパス + *」と掲載 ID。
// 表示は渡した行だけから作る: 購入者の欄に、その人が使っていないパス (ほかの購入者の行のパス) を出さない。
function productLabels(rows) {
  const products = new Map();
  for (const row of rows) {
    const listing = listingOf(row);
    const path = pathOf(row.resource);
    const cur = products.get(productKey(row)) ?? { listing, path, prefixes: new Set() };
    if (listing !== null) cur.prefixes.add(`${path.slice(0, path.lastIndexOf('/') + 1)}*`);
    products.set(productKey(row), cur);
  }
  return [...products.values()].map((product) =>
    product.listing === null
      ? product.path
      : `${[...product.prefixes].join(' | ')} (listing ${product.listing})`,
  );
}
const sum = (rows) => rows.reduce((acc, r) => acc + Number(r.amount || 0), 0);

for (const month of months) {
  const raw = (await kv(['LRANGE', `x402:settle:ledger:${month}`, '0', '-1'])) ?? [];
  const rows = raw
    .map((s) => {
      try {
        return JSON.parse(s);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  if (asJson) {
    console.log(JSON.stringify({ month, rows }, null, 1));
    continue;
  }
  console.log(`\n== ${month} (UTC 月・server 観測範囲・${rows.length} settle) ==`);
  if (rows.length === 0) continue;

  const external = rows.filter((r) => !firstParty.has(String(r.payer || '').toLowerCase()));
  console.log(`  外部 payer の settle: ${external.length} / ${rows.length}`);

  console.log('\n  -- 商品別 (外部のみ) --');
  const byResource = new Map();
  for (const r of external) {
    const k = `${r.asset} ${productKey(r)}`;
    const cur = byResource.get(k) ?? { count: 0, payers: new Set(), rows: [], asset: r.asset };
    cur.count += 1;
    cur.payers.add(String(r.payer || '').toLowerCase());
    cur.rows.push(r);
    byResource.set(k, cur);
  }
  for (const v of [...byResource.values()].sort((a, b) => b.count - a.count)) {
    console.log(
      `  ${String(v.count).padStart(4)} 件  ${v.payers.size} payer  ${sum(v.rows).toFixed(6)}  ${v.asset} ${productLabels(v.rows)[0]}`,
    );
  }

  console.log('\n  -- payer 別 (外部のみ) --');
  const byPayer = new Map();
  for (const r of external) {
    const k = String(r.payer || '').toLowerCase();
    const cur = byPayer.get(k) ?? { rows: [] };
    cur.rows.push(r);
    byPayer.set(k, cur);
  }
  for (const [k, v] of [...byPayer.entries()].sort((a, b) => b[1].rows.length - a[1].rows.length)) {
    const first = v.rows[0].at.slice(0, 10);
    const last = v.rows[v.rows.length - 1].at.slice(0, 10);
    console.log(
      `  ${String(v.rows.length).padStart(4)} 件  ${short(k)}  ${first}〜${last}  ${productLabels(v.rows).join(', ')}`,
    );
  }
}
console.log('');
