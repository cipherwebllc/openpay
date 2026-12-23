#!/usr/bin/env node
// next build 後に、サーバーバンドル内の Lua (Upstash EVAL 用 CAS スクリプト) がソースどおりに
// 残っているかを検査する。
//
// 動機 (2026-09-03〜06 実害): Next.js の minifier が `+` 連結の中のテンプレートリテラル
// (`...${REVERIFY_HIDE_THRESHOLD} then hidden=true end; ` + '...') の **`${}` 以降の末尾と後続の
// 文字列片を落とし**、本番だけ Lua が `failures>=3if ARGV[5]==...` に化けて EVAL が構文エラー (400)
// → 再検証 cron が 3 日間 503。vitest (ソース文字列) / dev / 本番 DB 直叩きは全部通るため、
// **ビルド成果物を見る以外に検出手段が無い**。
//
// 検査:
//   (1) 期待断片 (ソースの reverifyThresholds.ts から閾値を読んで組み立て) が .next/server 配下の
//       いずれかの chunk に **そのまま** 含まれること
//   (2) 壊れ方の典型 (`>=<数字>if ` のように文が連結される) が server 配下に無いこと
// 使い方: `npm run build` の後に `node scripts/check-lua-bundle.mjs` (CI の build ステップで実行)。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { checkComposition } from './lib/luaBundleComposition.mjs';

const root = process.cwd();
const thresholdsSrc = readFileSync(join(root, 'lib/x402/reverifyThresholds.ts'), 'utf8');
const hide = /REVERIFY_HIDE_THRESHOLD = (\d+)/.exec(thresholdsSrc)?.[1];
const authHide = /REVERIFY_AUTH_HIDE_THRESHOLD = (\d+)/.exec(thresholdsSrc)?.[1];
if (!hide || !authHide) {
  console.error('check-lua-bundle: reverifyThresholds.ts から閾値を読めませんでした');
  process.exit(2);
}

// ソース (lib/x402/reverify.ts) の REVERIFY_COUNTER_TRANSITION の「閾値の直後から次の閾値の直前まで」を
// 期待値にする。minifier が落とした断片 (テンプレートの末尾 + 後続 2 文) をちょうど跨ぐ。閾値そのものは
// バンドルで `"..."+String(3)+"..."` のまま残る (畳み込まれない) ことがあるので、閾値を含めずに前後の
// 定数片だけを検査し、閾値が `>=3 then` に畳み込まれた場合も `>="+String(3)+" then` の場合も通す。
const EXPECTED = [
  'if ARGV[5]==',
  'v.lease.token~=ARGV[1] then return -1 end;',
  'active~=ARGV[4] then return 0 end;',
  'stock.reserved+stock.sold>=stock.supply then return -4 end;',
  'stock.sold=stock.sold+1; quota=quota-1;',
  'reservation.state=',
  'for _,w in ipairs(writes) do realRedis.call(unpack(w)) end; return result;',

  "if ARGV[4]=='violation' and failures>=",
  " then hidden=true end; if ARGV[5]=='clear' then authFailures=0; " +
    "elseif ARGV[5]=='block' then authFailures=authFailures+1; end; " +
    "if ARGV[5]=='block' and authFailures>=",
  ' then hidden=true end; local v={lastCheckedAt=ARGV[2],failures=failures,lastRunId=ARGV[3],probedUrl=ARGV[1]}; ',
  'return cjson.encode({failures=failures,authFailures=authFailures,before=before,after=hidden})',

  // 最初の再検証を待つ新規掲載の印 (pendingFirstVerification・PR-09b)。落ちると、閾値で隠れた掲載が ID の照会で
  // 引けたまま台帳も書かれない / 台帳を継承した掲載が印を持ったままになる。
  // reverify.ts REVERIFY_PENDING_FIRST_VERIFICATION (条件と nil 代入。閾値は下の THRESHOLD_FORMS)
  "if (not hidden) or (ARGV[4]=='violation' and failures>=",
  ") or (ARGV[5]=='block' and authFailures>=",
  ') then o.pendingFirstVerification=nil end; ',
  // reverify.ts REVERIFY_HIDDEN_URL_LEDGER (印つきの hidden には台帳を書かない)
  "if hidden and o.pendingFirstVerification~=true and o.confirmedUrl==o.url then redis.call('SET',KEYS[2],ARGV[6],'EX',ARGV[7]) end; ",
  // registry.ts CAS_CREATE (台帳がある URL は hidden の doc = ARGV[4] で作る。印を付けないのは JS 側の
  // createResource が ARGV[4] を印なしで組むため = Lua の連結ではないので tests/lib/x402/registry-moderation-lua.test.ts が検査)
  "redis.call('EXISTS',KEYS[6])==1 then doc=ARGV[4]; code=3; list=KEYS[7] end; redis.call('LPUSH',list,ARGV[2]); " +
    "redis.call('SET',KEYS[1],doc); ",
  // registry.ts CAS_CREATE (監査 R2-H-01 の b: 公開中で作る掲載だけ index・hidden で作る掲載は公開待ちの LIST)。落ちると、
  // hidden の掲載が index の窓を埋める / 公開中の掲載が公開待ちの LIST に入る。
  "local doc=ARGV[1]; local code=1; local list=KEYS[2]; if ARGV[5]=='1' then list=KEYS[7] end; ",
  // 入れる LIST への LPUSH は record と claim の前 (LIST の型が壊れた回は何も書かずに止まる)。
  "redis.call('SET',KEYS[5],ARGV[2]); redis.call('LPUSH',KEYS[3],ARGV[2]); return code",
  // registry.ts CAS_UPDATE (台帳済 URL への PATCH で印を外す・確かめていない URL への PATCH は公開中の掲載だけ hidden + 印に
  // する = 第 10 回レビュー B3-3)。`and o.hidden~=true` が落ちると、モデレーションで隠された掲載が URL を替えるだけで印を得る。
  "redis.call('EXISTS',KEYS[5])==1 then o.hidden=true; o.pendingFirstVerification=nil " +
    "elseif ARGV[15]=='1' and o.hidden~=true then o.hidden=true; o.pendingFirstVerification=true end; end; " +
    'local toPending=(wasVisible and o.hidden==true); if toPending then o.everPublic=true end; ' +
    'if o.url~=ARGV[2] and o.hidden~=true then o.confirmedUrl=ARGV[2] end; o.url=ARGV[2]; ',
  // registry.ts CAS_UPDATE (公開中の掲載を hidden にした編集は、保存の後で index から公開待ちの LIST へ移す・監査 R2-H-01 の b。
  // 公開待ちの LIST は保存の前に読む)。落ちると、hidden になった掲載が index の窓に残る (公開はされないが窓を埋める) /
  // 公開待ちの LIST に入らず再検証の枠に届かない。
  "local inPending=false; if toPending then inPending=redis.call('LPOS',KEYS[7],ARGV[14]) end; " +
    "redis.call('SET',KEYS[1],updated); if toPending then if not inPending then " +
    "redis.call('LPUSH',KEYS[7],ARGV[14]) end; redis.call('LREM',KEYS[6],0,ARGV[14]) end; ",
  // registry.ts CAS_DEACTIVATE_WITH_LEDGER (印つきの削除は台帳を書かない)
  "if o.url~=ARGV[5] then return -4 end; if o.active~=false and o.hidden==true and o.pendingFirstVerification~=true and o.confirmedUrl==o.url then " +
    "redis.call('SET',KEYS[3],ARGV[3],'EX',ARGV[4]) end; ",
  // reverify.ts REVERIFY_LIST_STATE / REVERIFY_MARK_EVER_PUBLIC / REVERIFY_LIST_MOVE (監査 R2-H-01 の b: 掲載をあるべき LIST へ
  // 移す・一度も公開されていない掲載だけ index の先頭)。落ちると、公開した掲載が一覧 (index) に入らない / hidden になった掲載が
  // index に残る / 隠す → 戻すで先頭へ割り込める。
  "local firstPublic=(o.pendingFirstVerification==true and o.everPublic~=true); ",
  'if (not before) or (not hidden) then o.everPublic=true end; ',
  // reverify.ts REVERIFY_MARK_CONFIRMED_URL。落ちると、公開されて違反した掲載の台帳が立たない。
  'if (not before) or lastOk then o.confirmedUrl=o.url end; ',
  "if hidden then if before~=hidden or ARGV[10]~='pending' then " +
    "if not redis.call('LPOS',KEYS[4],ARGV[8]) then redis.call('LPUSH',KEYS[4],ARGV[8]) end; " +
    "redis.call('LREM',KEYS[5],0,ARGV[8]) end; " +
    "elseif before~=hidden or ARGV[10]~='index' then " +
    "if not redis.call('LPOS',KEYS[5],ARGV[8]) then " +
    "if firstPublic then redis.call('LPUSH',KEYS[5],ARGV[8]) else redis.call('RPUSH',KEYS[5],ARGV[8]) end; end; " +
    "redis.call('LREM',KEYS[4],0,ARGV[8]) end; ",
  // reverify.ts REVERIFY_ROTATE_PENDING (公開待ちの LIST を末尾から 1 件ずつ先頭へ回す)。落ちると、再検証が公開待ちを選べない。
  "for i=1,n do out[i+1]=redis.call('RPOPLPUSH',KEYS[1],KEYS[1]) end; return out",
  // reverify.ts REVERIFY_DROP_DEAD_PENDING (削除済み・record なしの id だけを両方の LIST から消す)。`type(o)~='table'` が落ちると
  // "123" のような record を削除済みと読む。
  "if not ok or type(o)~='table' or o.active~=false then return 0 end; end; " +
    "redis.call('LREM',KEYS[2],0,ARGV[1]); redis.call('LREM',KEYS[3],0,ARGV[1]); return 1",
  // reverify.ts REVERIFY_MATCHED_PAY_TO_GUARD (E-3: 照合に使った受取先が probe の間に編集されたら結果を捨てる)。
  // 落ちると、payTo だけの PATCH の前に始まった probe の ok が、確かめていない新しい受取先のまま掲載を公開する。
  "if ARGV[9]~='' and o.payTo~=ARGV[9] then return -5 end; ",
];
// 閾値がソースと一致することは、畳み込まれた形か String(<n>) の形のどちらかで確認する。
const THRESHOLD_FORMS = [
  [`failures>=${hide} then`, `failures>="+String(${hide})+" then`],
  [`authFailures>=${authHide} then`, `authFailures>="+String(${authHide})+" then`],
  // REVERIFY_PENDING_FIRST_VERIFICATION の 2 つの閾値 (カウンタ遷移の `>=n then` とは後ろの形で区別する)。
  // ⚠️ ここに Lua の印 (ARGV[ / KEYS[ / redis.call) を入れない: テンプレートの中にあると
  // tests/lib/luaTemplateFence.test.ts がこの配列を Lua の定義とみなして違反にする。
  [`failures>=${hide}) or (`, `failures>="+String(${hide})+") or (`],
  [
    `authFailures>=${authHide}) then o.pendingFirstVerification=nil`,
    `authFailures>="+String(${authHide})+") then o.pendingFirstVerification=nil`,
  ],
];
// 断片が残っているだけでなく、CAS の決まった位置に連結されていることの検査。minifier は単発の定数を
// その場に畳み込むか、変数のまま `"+X+"` で連結するので、`+` の連結を AST でたどり、変数は使われた場所から
// 見えている宣言の値を求めて、断片の全体と一致するかを見る (scripts/lib/luaBundleComposition.mjs・限界もそこ)。
// expected は Lua の断片の全体 (閾値はソースの reverifyThresholds.ts から)。
const COMPOSED = [
  {
    // reverify.ts CAS_EXTERNAL_REVERIFY: 印の解除は restore の判定の直後・保存の前。
    name: '再検証の CAS が restore の判定の後で印を外す',
    after: "if checked and claim==-5 then restoreBlocked='url_taken' end; end; end; ",
    expected:
      "if (not hidden) or (ARGV[4]=='violation' and failures>=" + hide +
      ") or (ARGV[5]=='block' and authFailures>=" + authHide +
      ') then o.pendingFirstVerification=nil end; ',
  },
  {
    // reverify.ts CAS_EXTERNAL_REVERIFY: 確かめ済みの印は record の保存の前。後ろにずれると保存されず、次の回に台帳を延ばせない。
    name: '再検証の CAS が保存の前に確かめ済みの印を付ける',
    after: 'if (not before) or (not hidden) then o.everPublic=true end; ',
    expected: "if (not before) or lastOk then o.confirmedUrl=o.url end; redis.call('SET',KEYS[1],cjson.encode(o)); ",
  },
  {
    // reverify.ts CAS_EXTERNAL_REVERIFY: 受取先の検査は URL の検査の直後・カウンタの遷移と保存の前 (E-3)。
    name: '再検証の CAS が URL の直後に照合した受取先を確かめる',
    after: 'if o.active~=true then return 0 end; if o.url~=ARGV[1] then return -3 end; ',
    expected: "if ARGV[9]~='' and o.payTo~=ARGV[9] then return -5 end; ",
  },
  // registry.ts CAS_DEACTIVATE_BODY: 削除は discovery index と公開待ちの LIST の両方から id を消す (監査 R2-H-01 の b)。
  // 落ちると、削除済みの id が公開待ちの LIST に残り、再検証の公開待ちの枠を使い続ける。断片の有無だけ (EXPECTED) だと、
  // 同じ CAS がほかの chunk にも入っているとき、片方だけ壊れても通る。index の LREM のある所すべてで続くことを見る。
  {
    name: '削除の CAS (削除済みへの再 DELETE) が index の直後に公開待ちの LIST からも消す',
    after: "if o.active==false then redis.call('LREM',KEYS[2],0,ARGV[2]); ",
    expected: "redis.call('LREM',KEYS[5],0,ARGV[2]); return 2 end; ",
  },
  {
    name: '削除の CAS (初回の削除) が index の直後に公開待ちの LIST からも消す',
    after: "o.active=false; redis.call('SET',KEYS[1],cjson.encode(o)); redis.call('LREM',KEYS[2],0,ARGV[2]); ",
    expected: "redis.call('LREM',KEYS[5],0,ARGV[2]); return 1",
  },
  {
    // reverify.ts CAS_EXTERNAL_REVERIFY: LIST の移動は、record の保存・claim の確定・hidden URL 台帳の直後 (その前に失敗しても
    // LIST だけが動かない・LIST で止まっても台帳は立っている)。
    name: '再検証の CAS が claim の確定と台帳の後で掲載をあるべき LIST へ移す',
    after: "if hidden and o.pendingFirstVerification~=true and o.confirmedUrl==o.url then redis.call('SET',KEYS[2],ARGV[6],'EX',ARGV[7]) end; ",
    expected:
      "if hidden then if before~=hidden or ARGV[10]~='pending' then " +
      "if not redis.call('LPOS',KEYS[4],ARGV[8]) then redis.call('LPUSH',KEYS[4],ARGV[8]) end; " +
      "redis.call('LREM',KEYS[5],0,ARGV[8]) end; " +
      "elseif before~=hidden or ARGV[10]~='index' then " +
      "if not redis.call('LPOS',KEYS[5],ARGV[8]) then " +
      "if firstPublic then redis.call('LPUSH',KEYS[5],ARGV[8]) else redis.call('RPUSH',KEYS[5],ARGV[8]) end; end; " +
      "redis.call('LREM',KEYS[4],0,ARGV[8]) end; ",
  },
  {
    // reverify.ts CAS_EXTERNAL_REVERIFY: 「初めての公開か」は lastRunId の検査の直後・カウンタの遷移 (と印の解除) の前に読む。
    // 印を外した後に読むと、初めての公開が index の末尾になる。
    name: '再検証の CAS がカウンタの遷移の前に初めての公開かを読む',
    // (公式の CAS にも同じ lastRunId の検査があるので、外部の CAS だけにある受取先の検査から続けて指す)
    after: "o.payTo~=ARGV[9] then return -5 end; if type(o.verification)=='table' and o.verification.lastRunId==ARGV[3] then return -4 end; ",
    expected: "local firstPublic=(o.pendingFirstVerification==true and o.everPublic~=true); ",
  },
];
// 文が連結された壊れ方 (数字の直後に空白なしで if/local/return が続く)。
const BROKEN = /(?:(?:>=|==)\d+|stock\.supply|stock\.sold\+1)(?:if|local|return|elseif)\b/;

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

const serverDir = join(root, '.next', 'server');
let files;
try {
  files = walk(serverDir, []);
} catch {
  console.error('check-lua-bundle: .next/server がありません (先に next build)');
  process.exit(2);
}

const found = EXPECTED.map(() => null);
const thresholdFound = THRESHOLD_FORMS.map(() => null);
// 連結はバンドル全体で数える: `after` の出現が 1 つ以上あり、どのファイルのどの出現にも断片が続くこと。
const composedStats = COMPOSED.map(() => ({ total: 0, okFiles: [], failingFiles: [] }));
const broken = [];
for (const file of files) {
  const src = readFileSync(file, 'utf8');
  EXPECTED.forEach((fragment, i) => {
    if (found[i] === null && src.includes(fragment)) found[i] = file;
  });
  THRESHOLD_FORMS.forEach((forms, i) => {
    if (thresholdFound[i] === null && forms.some((f) => src.includes(f))) thresholdFound[i] = file;
  });
  COMPOSED.forEach(({ after, expected }, i) => {
    const { total, failing } = checkComposition(src, after, expected, file);
    if (total === 0) return;
    composedStats[i].total += total;
    (failing > 0 ? composedStats[i].failingFiles : composedStats[i].okFiles).push(file.replace(root + '/', ''));
  });
  const m = BROKEN.exec(src);
  if (m) broken.push({ file, sample: src.slice(Math.max(0, m.index - 60), m.index + 40) });
}

let failed = false;
EXPECTED.forEach((fragment, i) => {
  if (found[i]) {
    console.log(`[OK] Lua 断片 ${i + 1} が ${found[i].replace(root + '/', '')} に無傷で存在`);
  } else {
    failed = true;
    console.error(`[NG] Lua 断片 ${i + 1} がサーバーバンドルに見つかりません (minifier が落とした疑い):`);
    console.error(`     ${fragment.slice(0, 120)}...`);
  }
});
THRESHOLD_FORMS.forEach((forms, i) => {
  if (thresholdFound[i]) {
    console.log(`[OK] 閾値 ${i + 1} (${forms[0]}) がバンドルに存在`);
  } else {
    failed = true;
    console.error(`[NG] 閾値 ${i + 1} がバンドルに見つかりません: ${forms.join(' / ')}`);
  }
});
COMPOSED.forEach(({ name }, i) => {
  const { total, okFiles, failingFiles } = composedStats[i];
  if (total > 0 && failingFiles.length === 0) {
    console.log(`[OK] 連結 ${i + 1} (${name}) が ${total} か所すべてで続く: ${okFiles.join(', ')}`);
  } else if (total === 0) {
    failed = true;
    console.error(`[NG] 連結 ${i + 1} (${name}) の直前の断片がバンドルに見つかりません`);
  } else {
    failed = true;
    console.error(`[NG] 連結 ${i + 1} (${name}) が続かない箇所があります (断片が落ちたか、変数の値が違う): ${failingFiles.join(', ')}`);
  }
});
for (const b of broken) {
  failed = true;
  console.error(`[NG] 文が連結された Lua を検出: ${b.file.replace(root + '/', '')}`);
  console.error(`     ...${b.sample}...`);
}
if (failed) {
  console.error('check-lua-bundle: FAIL — Lua 連結にテンプレートリテラルを使わない (lib/x402/reverify.ts 冒頭の注意)');
  process.exit(1);
}
console.log('check-lua-bundle: OK');
