// 新規登録と URL の変更で受け付ける URL の書き方 (監査 R2-H-01)。
import { describe, expect, it } from 'vitest';
import { checkResourceUrlForm } from '@/lib/x402/resourceUrlForm';
import { resourceUrlClaimKey } from '@/lib/x402/resourceUrlClaim.mjs';

const VICTIM = 'https://api.example.jp/paid/translate';

describe('checkResourceUrlForm', () => {
  it.each([
    VICTIM,
    'https://a.com/',
    'https://a.com:8443/x',
    'http://a.com/x',
    'https://a.com/x?a=1&b=%61',
    'https://a.com/x/',
    'https://a.com//x',
    'https://a.com/x%20y',
    'https://a.com/%E3%81%82',
    'https://a.com/%2Fx',
    'https://a.com/~x;y=1',
    'https://xn--wgv71a119e.jp/x',
    'https://a.com/%zz',
  ])('受け付ける: %s', (url) => {
    expect(checkResourceUrlForm(url)).toEqual({ ok: true });
  });

  // 監査が挙げた 4 つ (fragment・中身の無い userinfo・中身の無い port・末尾のドット) と、同じ請求先になるほかの書き方。
  // どれも、重複の検査の鍵は被害者の URL と別になる (= 今までは別の掲載として登録できた) か、鍵は同じでも表示が違う。
  it.each([
    [VICTIM + '#x', VICTIM],
    [VICTIM + '#', VICTIM],
    ['https://@api.example.jp/paid/translate', VICTIM],
    ['https://user:pw@api.example.jp/paid/translate', VICTIM],
    ['https://user@api.example.jp/paid/translate', VICTIM],
    ['https://:pw@api.example.jp/paid/translate', VICTIM],
    ['https://api.example.jp:/paid/translate', VICTIM],
    ['https://api.example.jp./paid/translate', VICTIM],
    ['https://api.example.jp/paid/./translate', VICTIM],
    ['https://api.example.jp/paid/x/../translate', VICTIM],
    ['https://api.example.jp/paid/%2e/translate', VICTIM],
    ['https://api.example.jp/paid/x/%2E%2E/translate', VICTIM],
    ['https://api.example.jp/paid\\translate', VICTIM],
    ['https://api.example.jp/paid/trans\tlate', VICTIM],
    ['https://api.example.jp/paid/trans\nlate', VICTIM],
    ['https://api.example.jp/paid/translate?', VICTIM],
    ['https://api.example.jp/paid/translate?#', VICTIM],
    ['https://api.example.jp/paid/transl%61te', VICTIM],
    ['https://api.example.jp/p%61id/tr%61nslate', VICTIM],
    ['https://API.example.jp/paid/translate', VICTIM],
    ['HTTPS://api.example.jp/paid/translate', VICTIM],
    ['https://api.example.jp:443/paid/translate', VICTIM],
    ['https://a.com', 'https://a.com/'],
    ['https://a.com/%e3%81%82', 'https://a.com/%E3%81%82'],
    ['https://a.com/あ', 'https://a.com/%E3%81%82'],
    ['https://a.com/%2fx', 'https://a.com/%2Fx'],
    ['https://a.com/%7Ex', 'https://a.com/~x'],
    ['https://a.com/x y', 'https://a.com/x%20y'],
    ['https://日本語.jp/x', 'https://xn--wgv71a119e.jp/x'],
    ['https://a.com/x?a=1#f', 'https://a.com/x?a=1'],
  ])('断って、通る書き方を返す: %s', (url, canonical) => {
    expect(checkResourceUrlForm(url)).toEqual({ ok: false, canonical });
    // 返した書き方は、そのまま入れれば通る。
    expect(checkResourceUrlForm(canonical)).toEqual({ ok: true });
  });

  it('監査の 4 つの書き方は、鍵が被害者の URL と別だった (この検査が無ければ別の掲載になる)', () => {
    const victim = resourceUrlClaimKey(VICTIM);
    for (const alias of [
      VICTIM + '#x',
      'https://@api.example.jp/paid/translate',
      'https://api.example.jp:/paid/translate',
      'https://api.example.jp./paid/translate',
    ]) {
      expect(resourceUrlClaimKey(alias)).not.toBe(victim);
      expect(checkResourceUrlForm(alias)).toEqual({ ok: false, canonical: VICTIM });
    }
  });

  it('URL として読めない文字列は、通る書き方なしで断る', () => {
    expect(checkResourceUrlForm('not a url')).toEqual({ ok: false });
    expect(checkResourceUrlForm('')).toEqual({ ok: false });
  });

  it('クエリの違いは別の請求先でありうるので、どちらも受け付ける (この検査の外)', () => {
    expect(checkResourceUrlForm(VICTIM + '?x=1')).toEqual({ ok: true });
    expect(checkResourceUrlForm(VICTIM + '?b=2&a=1')).toEqual({ ok: true });
  });
});
