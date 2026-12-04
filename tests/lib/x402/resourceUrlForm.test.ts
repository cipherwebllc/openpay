// 新規登録と URL の変更で受け付ける URL の書き方 (監査 R2-H-01)。
import { describe, expect, it } from 'vitest';
import { checkResourceUrlForm, RESOURCE_URL_MAX_LENGTH } from '@/lib/x402/resourceUrlForm';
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
    'https://a.com/x?a=%zz&b=%',
    'https://a.com/%2561',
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

  // 16 進 2 桁を伴わない % は path に置けない。% 表記をそろえると別の請求先になるので、通る書き方も返さない
  // (`/%%36%31` → `/%61` → `/a`・`/a/%%32%65/b` → `/a/%2e/b` → `/a/b`・`/%2%35` → `/%25`)。
  it.each([
    'https://a.com/%zz',
    'https://a.com/%',
    'https://a.com/x%',
    'https://example.test/paid/%%36%31',
    'https://example.test/a/%%32%65/b',
    'https://a.com/%2%35',
    'https://A.com/%zz',
  ])('16 進 2 桁を伴わないパーセント記号のある path は、通る書き方なしで断る: %s', (url) => {
    expect(checkResourceUrlForm(url)).toEqual({ ok: false });
  });

  // `|` と `^` は予約文字でも非予約文字でもなく、WHATWG がそのままでも % 表記でも通す。% 表記の側だけを受け付ける。
  it.each([
    ['https://a.com/a|b', 'https://a.com/a%7Cb'],
    ['https://a.com/a%7cb', 'https://a.com/a%7Cb'],
    ['https://a.com/a%5eb', 'https://a.com/a%5Eb'],
    ['https://a.com/|/%61|', 'https://a.com/%7C/a%7C'],
  ])('path の | と ^ は % 表記だけを受け付ける: %s', (url, canonical) => {
    expect(checkResourceUrlForm(url)).toEqual({ ok: false, canonical });
    expect(checkResourceUrlForm(canonical)).toEqual({ ok: true });
  });

  it('path にそのまま書いた ^ は、実行環境の版によらず通らない (通るのは %5E だけ)', () => {
    expect(checkResourceUrlForm('https://a.com/a^b')).toEqual({ ok: false, canonical: 'https://a.com/a%5Eb' });
    expect(checkResourceUrlForm('https://a.com/a%5Eb')).toEqual({ ok: true });
  });

  // 決めてあること: 別の請求先でありうる違いは見ない (どちらの書き方も通り、鍵は別のまま)。
  it.each([
    ['https://a.com/v1/items:search', 'https://a.com/v1/items%3Asearch'],
    ['https://a.com/a+b', 'https://a.com/a%2Bb'],
    ['https://a.com/Paid', 'https://a.com/paid'],
    ['https://a.com/x', 'https://a.com/x/'],
    ['https://a.com/x', 'https://a.com//x'],
    ['https://a.com/x?a=1&b=2', 'https://a.com/x?b=2&a=1'],
    ['https://a.com/x?q=a|b', 'https://a.com/x?q=a%7Cb'],
  ])('見ない違いは、どちらの書き方も通る: %s / %s', (a, b) => {
    expect(checkResourceUrlForm(a)).toEqual({ ok: true });
    expect(checkResourceUrlForm(b)).toEqual({ ok: true });
    expect(resourceUrlClaimKey(a)).not.toBe(resourceUrlClaimKey(b));
  });

  it('返す書き方は、もう一度そろえても変わらない (% 表記から新しい % 表記が生まれない)', () => {
    for (const [url, canonical] of [
      ['https://a.com/%25%36%31', 'https://a.com/%2561'],
      ['https://a.com/%2f%61%2F', 'https://a.com/%2Fa%2F'],
      ['https://a.com/%e3%81%82%2d%7e', 'https://a.com/%E3%81%82-~'],
    ]) {
      expect(checkResourceUrlForm(url)).toEqual({ ok: false, canonical });
      expect(checkResourceUrlForm(canonical)).toEqual({ ok: true });
    }
  });

  // 末尾のドットが 2 つ以上のホスト名は、落とすと別のホストになりうる (`0xc0000201..` → 192.0.2.1) ので、通る書き方を返さない。
  it.each([
    'https://0xc0000201../p',
    'https://a.com../p',
    'https://3221225985../p',
  ])('末尾のドットが 2 つ以上のホスト名は、通る書き方なしで断る: %s', (url) => {
    expect(checkResourceUrlForm(url)).toEqual({ ok: false });
  });

  it('通る書き方のホスト名は、元のホスト名から末尾のドット 1 つを除いたものと同じ', () => {
    for (const url of ['https://a.com./p', 'https://xn--wgv71a119e.jp./p', 'https://sub.a.com.:8443/p?x=1']) {
      const r = checkResourceUrlForm(url);
      expect(r.ok).toBe(false);
      const canonical = (r as { canonical?: string }).canonical!;
      expect(new URL(canonical).hostname).toBe(new URL(url).hostname.slice(0, -1));
      expect(new URL(canonical).port).toBe(new URL(url).port);
    }
  });

  it('通る書き方が上限 (2,048 文字) より長くなるときは返さない (入れ直しても invalid_url になる)', () => {
    const long = 'https://example.test/' + 'あ'.repeat(230);
    expect(long.length).toBeLessThanOrEqual(RESOURCE_URL_MAX_LENGTH);
    expect(new URL(long).href.length).toBeGreaterThan(RESOURCE_URL_MAX_LENGTH);
    expect(checkResourceUrlForm(long)).toEqual({ ok: false });
    const fits = 'https://example.test/' + 'あ'.repeat(225);
    expect(checkResourceUrlForm(fits)).toEqual({ ok: false, canonical: new URL(fits).href });
    expect(new URL(fits).href.length).toBeLessThanOrEqual(RESOURCE_URL_MAX_LENGTH);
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
