import { describe, expect, it } from 'vitest';
import { RESERVED_HANDLES } from '@/lib/handle';
import { buildTipPath, parseTipParams } from '@/lib/url';
import { TIP_HANDLE_PARAM, parseTipHandleParam } from '@/lib/tipHandle';

const ADDR = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const sp = (query: string) => new URLSearchParams(query);

describe('parseTipHandleParam', () => {
  it.each([
    ['handle=alice', 'alice'],
    ['handle=%40Alice', 'alice'],
    ['handle=@ALICE_01', 'alice_01'],
    ['handle=%20alice%20', 'alice'],
    [`handle=${'a'.repeat(30)}`, 'a'.repeat(30)],
  ])('%s → %s', (query, expected) => {
    expect(parseTipHandleParam(sp(query))).toBe(expected);
  });

  it.each([
    ['', '無い'],
    ['handle=', '空'],
    ['handle=al', '2 字'],
    [`handle=${'a'.repeat(31)}`, '31 字'],
    ['handle=a-b', '記号'],
    ['handle=%E3%81%82%E3%81%84%E3%81%86', '英数字でない'],
  ])('%s (%s) → undefined (エラーにしない)', (query) => {
    expect(parseTipHandleParam(sp(query))).toBeUndefined();
  });

  it('予約語は弾かない (/@handle のページと同じ扱い)', () => {
    const reserved = [...RESERVED_HANDLES].find((name) => /^[a-z0-9_]{3,30}$/.test(name))!;
    expect(parseTipHandleParam(sp(`handle=${reserved}`))).toBe(reserved);
  });

  it('項目の名前は handle', () => {
    expect(TIP_HANDLE_PARAM).toBe('handle');
  });
});

describe('handle= はチップの URL の解釈に混ざらない (既存のリンク・埋め込みは今と同じ)', () => {
  it('parseTipParams の結果は handle= の有無で同じ', () => {
    const base = 'token=jpyc&chain=polygon&name=%E5%B1%B1%E7%94%B0&color=%231e3a8a&preset=100,500';
    const without = parseTipParams(ADDR, sp(base));
    const withHandle = parseTipParams(ADDR, sp(`${base}&handle=alice`));
    expect(without.ok).toBe(true);
    expect(withHandle).toStrictEqual(without);
  });

  it('作った URL (buildTipPath) に handle は出ない', () => {
    const parsed = parseTipParams(ADDR, sp('token=jpyc&chain=polygon&handle=alice'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(buildTipPath(parsed.params)).not.toContain('handle');
  });
});
