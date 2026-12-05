// 新規登録と URL の変更で受け付ける URL の書き方 (2026-12 の監査 R2-H-01)。
//
// 重複の検査の鍵 (resourceUrlClaim.mjs) は、書いたままの URL から作る (scheme と host の小文字化・既定の port の除去だけ)。
// そのため、同じ請求先になる別の書き方 (`#x`・`https://@a.com/x`・`a.com:/x`・`https://a.com` と `https://a.com/`・
// `/./x`・path の中の backslash やタブ・`/%61` と `/a` など) が別の掲載として登録でき、他人の URL に別の題と説明が
// 付いた掲載を作れた。受け付ける書き方を 1 つの請求先につき 1 つに絞ると、今ある鍵のままで重複が見つかる。
//
// 受け付ける条件 (全部):
//   1. URL の標準の形 (WHATWG の href) と 1 文字も違わない (host の大文字・既定の port・`/./`・`/../`・host だけの
//      URL の `/` の省略・path の backslash・タブと改行・punycode でない host がここで落ちる)。
//   2. 標準の形でも請求先が変わらずに残る部分が無い: fragment (`#` 以降)・ユーザー名とパスワード・ホスト名の末尾の
//      ドット・中身の無い `?`。
//   3. path の % 表記が 1 通り: 英数字と `-._~` は % 表記にしない・16 進は大文字 (RFC 3986 6.2.2 の正規化と同じ)。
//      16 進 2 桁を伴わない `%` は path に置けない (URL として正しくない書き方で、% 表記をそろえると別の % 表記が
//      生まれる: `/%%36%31` → `/%61`)。
//   4. path に `|` と `^` をそのまま書かない (`%7C`・`%5E` と書く)。RFC 3986 の予約文字でも非予約文字でもなく、
//      WHATWG がそのままでも % 表記でも通す (`^` は実行環境の版で扱いが違う) ので、片方に決めないと 2 通りが通る。
//
// 見ないもの (別の請求先でありうるので、書き方の違いとは決められない): クエリの中身と順序 (`?x=1`)・path の大文字と
// 小文字・path の末尾の `/` の有無 (`/x` と `/x/`)・`//`・http と https・予約文字 (`:/?#[]@!$&'()*+,;=`) の % 表記
// (`/items:search` と `/items%3Asearch` はどちらも通る)。
//
// 効かせるのは新規登録と URL の変更だけ。今ある掲載の読み出し・再検証・削除・URL を変えない編集には使わない
// (normalizeResourceUrl に入れると、それらが巻き添えで落ちる)。

// 登録の入力が受け付ける URL の長さの上限 (parseResourceInput の検査と同じ値・registry.ts が使う)。
export const RESOURCE_URL_MAX_LENGTH = 2048;

export type ResourceUrlFormCheck =
  | { ok: true }
  // canonical = 同じ請求先の、受け付ける書き方 (それをそのまま入れれば通る)。作れない書き方では付かない。
  | { ok: false; canonical?: string };

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
// 16 進 2 桁を伴わない `%`。
const BARE_PERCENT = /%(?![0-9A-Fa-f]{2})/;

// path の % 表記を 1 通りにする。全部の `%` が 16 進 2 桁を伴う path にだけ使う (その path では、直した結果をもう一度
// 直しても変わらない: 残る % 表記は `%` + 大文字の 16 進 2 桁で、戻した文字は英数字と `-._~` だけなので、新しい % 表記は
// 生まれない)。
// `|` と `^` は % 表記の側にそろえる (`%7C`・`%5E` は英数字と `-._~` でないので、上の置き換えで戻らない)。そのまま書いた
// path はここで変わるので、acceptable の「そろえても変わらない」の検査で落ちる (条件 4)。`^` の置き換えは、URL の実装が
// `^` を path にそのまま残す版の実行環境のため (Node 26 は読み取りの時点で `%5E` にするので、この版では通らない行)。
function normalizePathEscapes(pathname: string): string {
  return pathname
    .replace(/%([0-9A-Fa-f]{2})/g, (_all, hex: string) => {
      const ch = String.fromCharCode(parseInt(hex, 16));
      return UNRESERVED.test(ch) ? ch : '%' + hex.toUpperCase();
    })
    .replace(/\|/g, '%7C')
    .replace(/\^/g, '%5E');
}

function acceptable(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.href === url &&
    !url.includes('#') &&
    parsed.username === '' &&
    parsed.password === '' &&
    !parsed.hostname.endsWith('.') &&
    !(parsed.search === '' && url.includes('?')) &&
    !BARE_PERCENT.test(parsed.pathname) &&
    normalizePathEscapes(parsed.pathname) === parsed.pathname
  );
}

export function checkResourceUrlForm(url: string): ResourceUrlFormCheck {
  if (acceptable(url)) return { ok: true };
  let canonical: string;
  try {
    const u = new URL(url);
    u.hash = '';
    u.username = '';
    u.password = '';
    // 中身の無い `?` を落とす (`https://a.com/x?` は search が空のまま href に `?` が残る。空を代入すると消える)。
    if (u.search === '') u.search = '';
    // 末尾のドットは 1 つだけ落とす。2 つ以上のホスト名 (`0xc0000201..`) は、落とすと数字の並びが IPv4 として読まれて
    // 別のホストになるので、通る書き方を返さない。落とした結果がそのままホスト名にならないときも返さない。
    if (u.hostname.endsWith('.')) {
      const stripped = u.hostname.slice(0, -1);
      if (stripped === '' || stripped.endsWith('.')) return { ok: false };
      u.hostname = stripped;
      if (u.hostname !== stripped) return { ok: false };
    }
    // 16 進 2 桁を伴わない `%` のある path は、どの書き方が同じ請求先かを決められないので、通る書き方を返さない
    // (% 表記をそろえると `/%%36%31` → `/%61` のように別の請求先になる)。
    if (BARE_PERCENT.test(u.pathname)) return { ok: false };
    // `%2e` のドットの区間は new URL がすでに畳んでいるので、% 表記をそろえるのは 1 回で足りる。
    u.pathname = normalizePathEscapes(u.pathname);
    canonical = u.href;
  } catch {
    return { ok: false };
  }
  // 入れ直せない書き方は返さない: 上限より長いもの (日本語の path を % 表記にすると 9 倍になる) と、条件を通らないもの。
  return canonical.length <= RESOURCE_URL_MAX_LENGTH && acceptable(canonical)
    ? { ok: false, canonical }
    : { ok: false };
}
