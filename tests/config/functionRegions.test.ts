// @vitest-environment node
// 関数を動かす場所 (2026-12-02)。プロジェクトの既定は東京 (vercel.json の regions = hnd1)。本番の KV (Upstash) が
// 東京にあり、米国東部 (iad1) からは KV を呼ぶたびに約 160ms の往復がかかっていた (Vercel の outgoing request の p50)。
// ただし x402 の支払いの確認・精算 (Coinbase CDP・Circle Gateway) を呼ぶ route は、日本の IP から CDP を認証つきで
// 呼べるかを確かめていないので、今までと同じ米国東部に置く (vercel.json の functions の regions = iad1)。
// route の preferredRegion は Vercel の Node.js の関数では使われない (Codex のレビュー・公式に載る関数ごとの地域の
// 指定は vercel.json の functions) ので使わない。x402 の facilitator のモジュールに import でつながる route を足したのに
// functions の対象から外れていると、ここで落ちる。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
// サーバーから CDP (api.cdp.coinbase.com) と Circle Gateway (gateway-api.circle.com) の x402 を呼ぶ入口のモジュール。
const FACILITATOR_MODULES = ['lib/x402/config.ts', 'lib/x402/cdpJwt.ts'].map((p) => resolve(root, p));
const EXTS = ['.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx'];

function resolveSpec(spec: string, from: string): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = join(root, spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec);
  else return null;
  if (existsSync(base) && statSync(base).isFile()) return base;
  for (const ext of EXTS) if (existsSync(base + ext)) return base + ext;
  return null;
}

const depsCache = new Map<string, string[]>();
function deps(file: string): string[] {
  const cached = depsCache.get(file);
  if (cached) return cached;
  // TypeScript の前処理で import を取り出す (from・export from・副作用だけの import・文字列の import()・require() を拾う。
  // import type も数える = つながりを多めに見る側に倒す)。
  const specs = ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles.map((f) => f.fileName);
  const out = specs.map((s) => resolveSpec(s, file)).filter((p): p is string => p !== null);
  depsCache.set(file, out);
  return out;
}

function reachesFacilitator(file: string): boolean {
  const seen = new Set<string>();
  const stack = [file];
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    if (FACILITATOR_MODULES.includes(f)) return true;
    stack.push(...deps(f));
  }
  return false;
}

function routeFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/^route\.tsx?$/.test(name)) out.push(path);
    }
  };
  walk(join(root, 'app'));
  return out;
}

type VercelConfig = { regions?: unknown; functions?: Record<string, { regions?: unknown }> };
const config = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')) as VercelConfig;

// vercel.json の functions の glob を正規表現に (** は 0 個以上のディレクトリ、* は / を含まない 1 区切り)。
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      // "**/" は 0 個以上のディレクトリ
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const iad1Globs = Object.entries(config.functions ?? {})
  .filter(([, v]) => JSON.stringify(v.regions) === JSON.stringify(['iad1']))
  .map(([glob]) => glob);
const pinnedToIad1 = (rel: string) => iad1Globs.some((g) => globToRegExp(g).test(rel));

describe('関数を動かす場所 (vercel.json の regions と functions)', () => {
  it('プロジェクトの既定は東京 (hnd1) の 1 か所', () => {
    expect(config.regions).toEqual(['hnd1']);
  });

  it('functions で変える地域は iad1 だけ (maxDuration などは足してよい)', () => {
    for (const [glob, v] of Object.entries(config.functions ?? {})) {
      expect(v.regions, glob).toEqual(['iad1']);
    }
  });

  it('functions の glob は route だけに当たり、どれも 1 つ以上の route に当たる (page・layout は既定のまま)', () => {
    const rels = routeFiles().map((f) => relative(root, f));
    for (const glob of iad1Globs) {
      expect(glob, glob).toMatch(/\/route\.ts$/);
      // 使う記号は * と ** だけ (Vercel の glob では [id] が文字の集まりになり、ここの変換と食い違うため)。
      expect(glob, glob).not.toMatch(/[[\]{}?!()+@]/);
      expect(rels.some((rel) => globToRegExp(glob).test(rel)), glob).toBe(true);
    }
  });

  // 外部の出品の URL を確かめる場所をそろえる: 出品の登録・編集 (app/api/facilitator/resources) が確かめた URL を、
  // 再確認の cron (app/api/cron/reverify) が別の地域から確かめると、出品先が地域で答えを変える場合に、登録は通るのに
  // 再確認で失敗が続き、公開中の出品が非表示になる (Codex のレビュー・2026-12-02)。
  it('外部の出品の URL の登録と再確認は同じ地域 (iad1)', () => {
    for (const rel of [
      'app/api/facilitator/resources/route.ts',
      'app/api/facilitator/resources/[id]/route.ts',
      'app/api/cron/reverify/route.ts',
    ]) {
      expect(pinnedToIad1(rel), rel).toBe(true);
    }
  });

  it('x402 の facilitator (CDP・Circle Gateway) につながる route は、すべて米国東部 (iad1) に置く', () => {
    const routes = routeFiles();
    // 取り出しが壊れて 0 件で素通りしないように (2026-12-02 時点で route は 134・つながるものは 22)。
    expect(routes.length).toBeGreaterThan(100);
    const reaching = routes.filter(reachesFacilitator).map((f) => relative(root, f));
    expect(reaching.length).toBeGreaterThanOrEqual(20);
    expect(reaching.filter((rel) => !pinnedToIad1(rel)), 'x402 を呼ぶ route を vercel.json の functions (iad1) に入れる').toEqual([]);
  });

  it('iad1 に置くのは x402 につながる route と、外部の出品の再確認の cron だけ (ほかは既定の東京で動かす)', () => {
    const extra = routeFiles()
      .map((f) => relative(root, f))
      .filter(pinnedToIad1)
      .filter((rel) => !reachesFacilitator(join(root, rel)))
      .filter((rel) => rel !== 'app/api/cron/reverify/route.ts');
    expect(extra).toEqual([]);
  });

  it('route の preferredRegion は使わない (Vercel の Node.js の関数では効かないため・vercel.json に集める)', () => {
    const using = routeFiles()
      .filter((f) => /export const preferredRegion/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f));
    expect(using).toEqual([]);
  });

  it('import の取り出し (副作用だけの import・require・文字列の import() も拾う)', () => {
    const names = ts
      .preProcessFile("import './a';\nconst b = require('./b');\nawait import('./c');\nexport { d } from './d';\n", true, true)
      .importedFiles.map((f) => f.fileName);
    expect(names.sort()).toEqual(['./a', './b', './c', './d']);
  });

  it('glob の変換 (** は 0 個以上のディレクトリ)', () => {
    expect(globToRegExp('app/api/paid/**/route.ts').test('app/api/paid/hello/route.ts')).toBe(true);
    expect(globToRegExp('app/api/paid/**/route.ts').test('app/api/paid/usdc/jpyc/supply/route.ts')).toBe(true);
    expect(globToRegExp('app/api/facilitator/resources/**/route.ts').test('app/api/facilitator/resources/route.ts')).toBe(true);
    expect(globToRegExp('app/api/paid/**/route.ts').test('app/api/paidx/route.ts')).toBe(false);
  });
});
