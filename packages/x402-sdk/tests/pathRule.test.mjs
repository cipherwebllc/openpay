import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { isPathRuleOrigin, matchPathRule, parsePathRule } from '../src/pathRule.mjs';

// The table shared with the OpenPay server (lib/x402/reviewedPathRules.ts). It lives outside the
// package, so this test runs from the repository (npm test / prepublishOnly), not from the tarball.
const vectors = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/x402/path-rule-vectors.json', import.meta.url), 'utf8'),
);

test('matchPathRule gives the shared table answer for every URL', () => {
  let rows = 0;
  for (const group of vectors.urlGroups) {
    for (const entry of group.cases) {
      let parsed = null;
      try {
        parsed = new URL(entry.url);
      } catch {
        parsed = null;
      }
      const matched = parsed !== null && matchPathRule(entry.url, parsed, group.rule);
      assert.equal(matched, entry.match, entry.name);
      rows += 1;
    }
  }
  assert.ok(rows > 60);
});

test('parsePathRule gives the shared table answer for every rule shape', () => {
  for (const shape of vectors.ruleShapes) {
    const parsed = parsePathRule(shape.rule);
    assert.equal(parsed !== null, shape.valid, shape.name);
    if (parsed !== null) {
      assert.deepEqual({ ...parsed }, shape.rule);
      assert.ok(Object.isFrozen(parsed));
    }
  }
});

test('isPathRuleOrigin gives the shared table answer, and a rule on a refused origin matches nothing', () => {
  assert.ok(vectors.origins.length > 30);
  for (const { name, origin, valid } of vectors.origins) {
    assert.equal(isPathRuleOrigin(origin), valid, name);
    const url = `${origin}${vectors.originRule.prefix}${'A'.repeat(vectors.originRule.idLength)}`;
    let parsed = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    const matched = parsed !== null && matchPathRule(url, parsed, { origin, ...vectors.originRule });
    assert.equal(matched, valid, name);
  }
  for (const value of [null, undefined, 1, {}, new URL('https://seller.example')]) {
    assert.equal(isPathRuleOrigin(value), false);
  }
});
