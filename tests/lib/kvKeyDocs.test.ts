// KV の鍵の一覧 (docs/KV_KEYS.md) とコードの照合。
//
// 鍵を足したときに「何を書くか・期限・日次の archive に入るか」を決めずに通ることを防ぐ。コードの文字列と template を
// AST で拾い、可変の部分を <*> にした形が、表の行か、鍵ではない文字列の一覧 (NOT_KEYS) のどちらかにあることを求める。
// 見つけられない書き方 (既にある鍵の後ろに足す・共通の関数に渡す scope) は docs/KV_KEYS.md に書いてある。

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { isAllowedKey } from '../../scripts/lib/kv-backup-core.mjs';

const root = process.cwd();

type Row = { key: string; shape: string; cells: string[] };

const rows: Row[] = readFileSync(resolve(root, 'docs/KV_KEYS.md'), 'utf8').split('\n')
  .filter((line) => line.startsWith('| `'))
  .map((line) => {
    const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
    const key = cells[1]!.replace(/^`|`$/g, '').replace(/\\\|/g, '|');
    return { key, shape: key.replace(/\[<[^>]*>:\]|<[^>]*>/g, '<*>'), cells: cells.slice(1, -1) };
  });

// CSS の文字列だけを持つファイル。
const CSS_FILES = new Set(['lib/storeEmbedCard.ts', 'lib/orderLinkSiteButton.ts']);

// URL・CSS の class・ほかの仕様の接頭辞。
const NOT_KEY_SCHEME = /^(https?|wss?|data|mailto|blob|sms|tel|node|eip155|ethereum|about|sha256|hover|focus|sm|md|lg|max-sm):/;

// 鍵の形をしているが、KV の鍵ではない文字列。足すときは、KV へ渡していないことを確かめる。
const NOT_KEYS = new Set<string>([
  // 表にある鍵の途中までの形 (後ろに足す)。freee:<*>:<*> は、渡している ns を下で別に拾う。
  'freee:<*>:<*>', 'relay:fee-avoid:<*>:<*>:<*>', 'relay:move:<*>:<*>:<*>', 'store:license:repair:',
  // rate limit の key・scope。鍵は relay:rl:・rl:read:・iprl:v1: の行。
  'order:tx:<*>:<*>', 'order:<*>', 'orderstatus:<*>', 'orderstatus:token:<*>', 'admission:<*>', 'handleavail:<*>', 'logpay:<*>',
  'x402verify:<*>', 'x402receipt:<*>', 'x402res:<*>', 'pushsub:<*>:<*>', 'pushtest:<*>:<*>', 'creator-store:<*>', 'creator-store:<*>:<*>',
  'images:<*>:wallet:<*>', 'images:upload:wallet:<*>', 'images:upload:ip:<*>', 'store-listing-assistant:global',
  // 鍵の値・zset の member の接頭辞。
  'r:', 'r:store:<*>', 'p:', 'pending:', 'registration:', 'mint:',
  // hash・署名に入れる文字列。
  'freee:tok:<*>:v1', 'ip:<*>', 'openpay-license1155-v1:', 'openpay:license:', 'openpay:<*>:<*>',
  'store-handoff-id:v1:<*>', 'store-handoff-token:v1:<*>', 'store-handoff:<*>',
  // Next.js の cache の tag。
  'tip-handle-card:v1', 'tip-handle-card:<*>',
  // ブラウザの localStorage と event の名前。
  'openpay:history:v1', 'openpay:history-changed', 'openpay:todaySummary:v1', 'openpay:image-owner:v1:', 'openpay:last-order:v1:',
  'openpay:lastQr:v1', 'openpay:order-confirmation:v2:', 'openpay:order-paid:v1:', 'openpay:order-link-checked:v1', 'openpay:order-token',
  'openpay:payerReceipts:v1', 'openpay:payer-receipts-changed', 'openpay:payment-log-failure', 'openpay:qr-sale-recorded:v1',
  'openpay:order-feed-recorded:v1', 'openpay:success-sound', 'openpay:order-alert-sound', 'openpay:store-device-sent:v1',
  'openpay:store-gas-wallet', 'openpay:store-gas-wallet:v1', 'openpay:store-gas-wallet:persist-asked:v1',
  'openpay:store-gas-wallet:topup:v2', 'openpay:store-gas-wallet:withdraw:v1',
  // JSON-LD の property の名前。
  'openpay:usage.<*>', 'openpay:usage.note', 'openpay:usage.disclaimer', 'openpay:usdcEnabled', 'openpay:license.descriptor',
  // 記録の id・エラーの理由・連絡先の種類・IPv6 の範囲。
  'external:<*>', 'first-party:<*>', 'tx:<*>', 'gateway:<*>:<*>', 'h:<*>', 'addr:<*>', 'in:<*>', 'out:<*>', 'overflow:<*>',
  'freee_token_persist_failed:<*>', 'freee_meta_persist_failed:<*>', 'authorization_lookup_incomplete:<*>',
  'bundler-status:<*>', 'unreadable:malformed', 'unreadable:<*>',
  'line:<*>', 'line:', 'mail:<*>', 'mail:', 'fc00::', 'fe80::', 'fec0::', 'ff00::',
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(resolve(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(rel);
    return /\.(tsx?|mjs)$/.test(entry.name) ? [rel] : [];
  });
}

const KEY_SHAPE = /^[a-z][a-z0-9_-]*:[^\s;(){}='"]*$/;
// Lua の中の 'a:b:' (後ろに変数をつなぐ書き方)。
const LUA_LITERAL = /['"]([a-z][a-z0-9_-]*:(?:[a-z0-9_.-]+:)*[a-z0-9_.-]*)['"]/g;

function keyShapes(source: string, file = 'x.ts'): string[] {
  const found = new Set<string>();
  const add = (text: string) => {
    if (KEY_SHAPE.test(text) && !NOT_KEY_SCHEME.test(text)) found.add(text);
    for (const match of text.matchAll(LUA_LITERAL)) if (!NOT_KEY_SCHEME.test(match[1]!)) found.add(match[1]!);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) add(node.text);
    else if (ts.isTemplateExpression(node)) {
      add(node.head.text + node.templateSpans.map((span) => '<*>' + span.literal.text).join(''));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return [...found];
}

// ':' で終わる文字列は、後ろに変数をつなぐ接頭辞。最初の可変の部分までが同じ行を探す。
const matches = (row: Row, shape: string) => row.shape === shape || (shape.endsWith(':') && row.shape.split('<*>')[0] === shape);
const documented = (shape: string) => rows.some((row) => matches(row, shape));

const shapes = new Map<string, string>();
for (const file of [...sourceFiles('app'), ...sourceFiles('lib')]) {
  if (CSS_FILES.has(file)) continue;
  const source = readFileSync(resolve(root, file), 'utf8');
  if (/^\s*['"]use client['"]/m.test(source)) continue;
  for (const shape of keyShapes(source, file)) if (!shapes.has(shape)) shapes.set(shape, file);
}
// 鍵の種類を引数で渡す builder。
const FREEE_STORE = 'app/api/freee/_store.ts';
for (const [, ns] of readFileSync(resolve(root, FREEE_STORE), 'utf8').matchAll(/\bkey\(\s*['"`]([^'"`$]+)['"`]/g)) shapes.set(`freee:${ns}:<*>`, FREEE_STORE);

// 表にはあるが、上の拾い方では見つからない鍵。同じ書き方で新しく足した鍵には、この test は気づかない。
const NOT_SEEN = new Set<string>([
  // 組み立てた鍵の後ろに足す。
  'relay:fee-avoid:<month>:<chainId>:<receiver>:count', 'relay:fee-avoid:<month>:<chainId>:<receiver>:avoided_cjpyc',
  'relay:fee-avoid:<month>:<chainId>:<receiver>:warned', 'relay:move:<month>:<chainId>:<dest>:<sender>',
  'relay:move:<month>:<chainId>:<dest>:senders', 'relay:move:<month>:<chainId>:<dest>:warned',
  'csvpass:revenue:recorded:<chainId>:<txHash>', 'pro:revenue:recorded:<chainId>:<txHash>',
  // 接頭辞の定数に、種類を渡してつなぐ。
  'store:license:repair:hold', 'store:license:repair:mint', 'store:license:repair:registration',
  'storehandoff:v1:nonce:<chainId>:<token>:<from>:<nonce>',
]);

describe('docs/KV_KEYS.md', () => {
  it('コードの中の鍵の形は、表か NOT_KEYS にある', () => {
    const missing = [...shapes].filter(([shape]) => !documented(shape) && !NOT_KEYS.has(shape)).map(([shape, file]) => `${shape} (${file})`);
    expect(missing, 'KV の鍵なら docs/KV_KEYS.md に行を足す。鍵でない文字列なら NOT_KEYS に足す').toEqual([]);
  });

  it('NOT_KEYS に、もうコードに無い文字列と、表にもある文字列は無い', () => {
    expect([...NOT_KEYS].filter((shape) => !shapes.has(shape) || documented(shape))).toEqual([]);
  });

  it('表の行はコードの中に見つかる。見つからない書き方の鍵は NOT_SEEN と同じ', () => {
    const unseen = rows.filter((row) => ![...shapes.keys()].some((shape) => matches(row, shape))).map((row) => row.key);
    expect(unseen.sort()).toEqual([...NOT_SEEN].sort());
  });

  it('表の行は、型・期限・中身・backup が全部埋まっている', () => {
    const types = ['string', 'list', 'set', 'zset', 'hash'];
    expect(rows.filter(({ cells }) => cells.length !== 5 || cells.some((cell) => cell === '') || !types.includes(cells[1]!)).map((row) => row.key)).toEqual([]);
  });

  it('表に同じ鍵は 2 行無く、「backup」の列は archive の判定と同じ', () => {
    expect(rows.length).toBeGreaterThan(100);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    const example = (key: string) => Buffer.from(key.replace(/<[^>]*>/g, 'x').replace(/[[\]]/g, ''));
    expect(rows.filter((row) => row.cells[4] !== (isAllowedKey(example(row.key)) ? '○' : '×')).map((row) => row.key)).toEqual([]);
  });

  it('可変の部分の後ろに足した新しい鍵も、別の形として拾う', () => {
    expect(keyShapes('const a = `x402:hosted:${id}:newkind`; const b = "local k=\'store:newkind:\'..id";')).toEqual(['x402:hosted:<*>:newkind', 'store:newkind:']);
    expect(documented('x402:hosted:<*>:newkind')).toBe(false);
    expect(documented('store:newkind:')).toBe(false);
  });
});
