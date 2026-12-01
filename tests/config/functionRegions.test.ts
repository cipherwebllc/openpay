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
  const src = readFileSync(file, 'utf8');
  const specs = [...src.matchAll(/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)].map(
    (m) => m[1] ?? m[2],
  );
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

  it('functions で地域を変えるのは iad1 だけ (ほかの地域・ほかの項目を混ぜない)', () => {
    for (const [glob, v] of Object.entries(config.functions ?? {})) {
      expect(v, glob).toEqual({ regions: ['iad1'] });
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

  it('iad1 に置くのは x402 につながる route だけ (ほかは既定の東京で動かす)', () => {
    const extra = routeFiles()
      .map((f) => relative(root, f))
      .filter(pinnedToIad1)
      .filter((rel) => !reachesFacilitator(join(root, rel)));
    expect(extra).toEqual([]);
  });

  it('route の preferredRegion は使わない (Vercel の Node.js の関数では効かないため・vercel.json に集める)', () => {
    const using = routeFiles()
      .filter((f) => /export const preferredRegion/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f));
    expect(using).toEqual([]);
  });

  it('glob の変換 (** は 0 個以上のディレクトリ)', () => {
    expect(globToRegExp('app/api/paid/**/route.ts').test('app/api/paid/hello/route.ts')).toBe(true);
    expect(globToRegExp('app/api/paid/**/route.ts').test('app/api/paid/usdc/jpyc/supply/route.ts')).toBe(true);
    expect(globToRegExp('app/api/facilitator/resources/**/route.ts').test('app/api/facilitator/resources/route.ts')).toBe(true);
    expect(globToRegExp('app/api/paid/**/route.ts').test('app/api/paidx/route.ts')).toBe(false);
  });
});
