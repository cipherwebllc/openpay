// 運営が掲載を外す・戻す要求の本文の検証 (外部の監査 M-05)。
import { describe, expect, it } from 'vitest';
import { AGENT_SHOP_ADMIN_BATCH_MAX } from '@/lib/handleStore';
import {
  ADMIN_SHOPS_NOTE_MAX,
  parseDelistInput,
  parseRelistInput,
} from '@/lib/shops/adminShopsInput';

const names = (n: number) => Array.from({ length: n }, (_, i) => `shop_${i}`);
const ok = { handles: ['alice', 'bob'], reason: 'flood' };

describe('parseDelistInput', () => {
  it('正しい本文は handles・reason を返し、note が無ければ欄ごと無い', () => {
    const res = parseDelistInput(ok);
    expect(res).toEqual({ ok: true, handles: ['alice', 'bob'], reason: 'flood' });
    expect(res).not.toHaveProperty('note');
  });

  it('reason は 3 種 (flood / content / other)', () => {
    for (const reason of ['flood', 'content', 'other']) {
      expect(parseDelistInput({ ...ok, reason })).toMatchObject({ ok: true, reason });
    }
  });

  it('handles: 1 件と 25 件は通り、0 件・26 件・配列でない・無いは invalid_handles', () => {
    expect(AGENT_SHOP_ADMIN_BATCH_MAX).toBe(25);
    expect(parseDelistInput({ ...ok, handles: names(1) })).toMatchObject({ ok: true });
    expect(parseDelistInput({ ...ok, handles: names(25) })).toMatchObject({ ok: true });
    for (const handles of [[], names(26), 'alice', null, 5, { 0: 'alice' }, undefined]) {
      expect(parseDelistInput({ ...ok, handles }), JSON.stringify(handles)).toEqual({ ok: false, error: 'invalid_handles' });
    }
  });

  it('形の違う handle が 1 つでもあれば invalid_handles (正規化しない: 大文字・短い・長い・記号・数・空)', () => {
    for (const bad of ['Alice', 'ab', 'a'.repeat(31), 'al-ice', 'alice ', ' alice', '@alice', '', 'ａｌｉｃｅ', 'ali\nce']) {
      expect(parseDelistInput({ ...ok, handles: ['bob', bad] }), JSON.stringify(bad)).toEqual({ ok: false, error: 'invalid_handles' });
    }
    expect(parseDelistInput({ ...ok, handles: ['bob', 5] })).toEqual({ ok: false, error: 'invalid_handles' });
    expect(parseDelistInput({ ...ok, handles: ['bob', null] })).toEqual({ ok: false, error: 'invalid_handles' });
  });

  it('重複は除いて (最初の順のまま) 返す。重複を除いた後の件数で 26 件目を数えない・25 件を超える生の件数は断る', () => {
    expect(parseDelistInput({ ...ok, handles: ['bob', 'alice', 'bob', 'alice', 'bob'] })).toMatchObject({
      ok: true,
      handles: ['bob', 'alice'],
    });
    // 件数の上限は受け取った配列の長さ (重複を含む) で数える = 1 回の EVAL の大きさの上限を要求の側で守る。
    expect(parseDelistInput({ ...ok, handles: [...names(25), 'shop_0'] })).toEqual({ ok: false, error: 'invalid_handles' });
  });

  it('reason が無い・知らない・文字列でない → invalid_reason', () => {
    for (const reason of [undefined, 'spam', 'FLOOD', '', null, 1, ['flood']]) {
      expect(parseDelistInput({ handles: ['alice'], reason }), JSON.stringify(reason)).toEqual({ ok: false, error: 'invalid_reason' });
    }
  });

  it('note: 前後の空白を trim して返す・120 字は通り 121 字は invalid_note (数えるのは文字)', () => {
    expect(parseDelistInput({ ...ok, note: '  転載の疑い  ' })).toMatchObject({ ok: true, note: '転載の疑い' });
    expect(ADMIN_SHOPS_NOTE_MAX).toBe(120);
    expect(parseDelistInput({ ...ok, note: 'あ'.repeat(120) })).toMatchObject({ ok: true });
    expect(parseDelistInput({ ...ok, note: 'あ'.repeat(121) })).toEqual({ ok: false, error: 'invalid_note' });
    // サロゲートペア (1 文字 = UTF-16 の 2 要素) も文字で数える。
    expect(parseDelistInput({ ...ok, note: '𠮷'.repeat(120) })).toMatchObject({ ok: true });
    expect(parseDelistInput({ ...ok, note: '𠮷'.repeat(121) })).toEqual({ ok: false, error: 'invalid_note' });
    // 余白は数えない (trim の後で数える)。
    expect(parseDelistInput({ ...ok, note: ` ${'あ'.repeat(120)} ` })).toMatchObject({ ok: true });
  });

  it('note: 改行・制御文字 (タブ・NUL・DEL・C1) は invalid_note', () => {
    for (const note of ['a\nb', 'a\r\nb', 'a\tb', 'a\u0000b', 'a\u007fb', 'a\u0085b', 'a\u009fb']) {
      expect(parseDelistInput({ ...ok, note }), JSON.stringify(note)).toEqual({ ok: false, error: 'invalid_note' });
    }
  });

  it('note: 数・null・配列は invalid_note・空白だけは note なし (欄ごと無い)', () => {
    for (const note of [5, null, ['a'], {}, true]) {
      expect(parseDelistInput({ ...ok, note }), JSON.stringify(note)).toEqual({ ok: false, error: 'invalid_note' });
    }
    for (const note of ['', '   ', '　']) {
      const res = parseDelistInput({ ...ok, note });
      expect(res).toEqual({ ok: true, handles: ['alice', 'bob'], reason: 'flood' });
      expect(res).not.toHaveProperty('note');
    }
  });

  it('本文がオブジェクトでない (null・配列・文字列・数) → invalid_body', () => {
    for (const body of [null, undefined, [], 'x', 5, true]) {
      expect(parseDelistInput(body), JSON.stringify(body)).toEqual({ ok: false, error: 'invalid_body' });
    }
  });

  it('検証の順: handles → reason → note (最初の誤りだけ返す)', () => {
    expect(parseDelistInput({ handles: [], reason: 'x', note: 5 })).toEqual({ ok: false, error: 'invalid_handles' });
    expect(parseDelistInput({ handles: ['alice'], reason: 'x', note: 5 })).toEqual({ ok: false, error: 'invalid_reason' });
  });
});

describe('parseRelistInput', () => {
  it('handles だけを見る (reason・note は無視)・重複を除く', () => {
    expect(parseRelistInput({ handles: ['alice', 'alice', 'bob'], reason: 'x', note: 5 })).toEqual({
      ok: true,
      handles: ['alice', 'bob'],
    });
  });

  it('0 件・26 件・形の違う handle → invalid_handles・本文がオブジェクトでない → invalid_body', () => {
    expect(parseRelistInput({ handles: [] })).toEqual({ ok: false, error: 'invalid_handles' });
    expect(parseRelistInput({ handles: names(26) })).toEqual({ ok: false, error: 'invalid_handles' });
    expect(parseRelistInput({ handles: names(25) })).toMatchObject({ ok: true });
    expect(parseRelistInput({ handles: ['Alice'] })).toEqual({ ok: false, error: 'invalid_handles' });
    expect(parseRelistInput({})).toEqual({ ok: false, error: 'invalid_handles' });
    for (const body of [null, [], 'x', 5]) {
      expect(parseRelistInput(body)).toEqual({ ok: false, error: 'invalid_body' });
    }
  });
});
