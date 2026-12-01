// @vitest-environment node
// 関数を動かす場所 (2026-12-02)。プロジェクトの既定は東京 (vercel.json の regions = hnd1)。本番の KV (Upstash) が
// 東京にあり、米国東部 (iad1) からは KV を呼ぶたびに約 160ms の往復がかかっていた (Vercel の outgoing request の p50)。
// ただし x402 の支払いの確認・精算 (Coinbase CDP・Circle Gateway) を呼ぶ route は、日本の IP から CDP を認証つきで
// 呼べるかを確かめていないので、今までと同じ米国東部に置く (route の preferredRegion = 'iad1')。
// x402 の facilitator のモジュールに import でつながる route を足したのに iad1 を書き忘れると、ここで落ちる。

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

const PINNED = "export const preferredRegion = 'iad1';";

describe('関数を動かす場所 (vercel.json の regions と route の preferredRegion)', () => {
  it('プロジェクトの既定は東京 (hnd1) の 1 か所', () => {
    const config = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')) as { regions?: unknown };
    expect(config.regions).toEqual(['hnd1']);
  });

  it('x402 の facilitator (CDP・Circle Gateway) につながる route は、すべて米国東部 (iad1) に置く', () => {
    const routes = routeFiles();
    // 取り出しが壊れて 0 件で素通りしないように (2026-12-02 時点で route は 134・つながるものは 22)。
    expect(routes.length).toBeGreaterThan(100);
    const reaching = routes.filter(reachesFacilitator);
    expect(reaching.length).toBeGreaterThanOrEqual(20);
    const missing = reaching.filter((f) => !readFileSync(f, 'utf8').includes(PINNED)).map((f) => relative(root, f));
    expect(missing, 'x402 を呼ぶ route に preferredRegion = iad1 を書く').toEqual([]);
  });

  it('iad1 の指定は x402 につながる route だけ (ほかは既定の東京で動かす)', () => {
    const pinned = routeFiles().filter((f) => readFileSync(f, 'utf8').includes('preferredRegion'));
    const extra = pinned.filter((f) => !reachesFacilitator(f)).map((f) => relative(root, f));
    expect(extra).toEqual([]);
  });
});
