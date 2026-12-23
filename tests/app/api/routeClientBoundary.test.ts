import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parseSource, readSource, runtimeClosure } from '../../_helpers/runtimeImports';

// server の route が 'use client' の module を (間に何段挟んでも) import すると、その export は server では中身の無い参照に
// 置き換わり、呼んだときだけ例外になる。vitest は 'use client' を無視し、next build も通るので、ここで構文から止める。

/** 先頭の directive の並びに 'use client' があるか ('use strict' などの後でも有効)。 */
function isClientModule(file: string, source = readSource(file)): boolean {
  if (!/\.[cm]?[jt]sx?$/.test(file) || !source.includes('use client')) return false;
  for (const stmt of parseSource(file, source).statements) {
    if (!ts.isExpressionStatement(stmt) || !ts.isStringLiteral(stmt.expression)) return false;
    if (stmt.expression.text === 'use client') return true;
  }
  return false;
}

// glob は使わない: Node の版で `.well-known` のような隠しディレクトリの扱いが違い、黙って対象から外れる。
function routeFiles(dir: string): string[] {
  return readdirSync(join(process.cwd(), dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return routeFiles(path);
    return /^route\.[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

describe('server の route は client の module に届かない', () => {
  // 重い走査は test の外で 1 度だけ (coverage つきの CI は遅く、test の時間制限に当てない)。
  const routes = routeFiles('app');
  const reached = runtimeClosure(routes).files.filter((file) => isClientModule(file));

  it('隠しディレクトリと .tsx の route も対象に入る', () => {
    expect(routes).toContain('app/api/order/notify/route.ts');
    expect(routes.some((file) => file.startsWith('app/.well-known/'))).toBe(true);
    expect(routes.some((file) => file.endsWith('/route.tsx'))).toBe(true);
  });

  it("'use client' は directive としてだけ数える", () => {
    expect(isClientModule('lib/history.ts')).toBe(true);
    expect(isClientModule('a.mjs', "'use strict'; 'use client';\nexport const a = 1;")).toBe(true);
    expect(isClientModule('b.ts', "// 'use client'\nexport const b = 'use client';")).toBe(false);
  });

  it("どの route の runtime import にも 'use client' の file が無い", () => {
    expect(reached).toEqual([]);
  });
});
