// 新規登録と URL の変更で受け付ける URL の書き方 (2026-12 の監査 R2-H-01)。
//
// 重複の検査の鍵 (resourceUrlClaim.mjs) は、書いたままの URL から作る (scheme と host の小文字化・既定の port の除去だけ)。
// そのため、同じ請求先になる別の書き方 (`#x`・`https://@a.com/x`・`a.com:/x`・`https://a.com` と `https://a.com/`・
// `/./x`・path の中の backslash やタブ・`/%61` と `/a` など) が別の掲載として登録でき、他人の URL に別の題と説明が
// 付いた掲載を作れた。受け付ける書き方を 1 つの請求先につき 1 つに絞ると、今ある鍵のままで重複が見つかる。
//
// 受け付ける条件 (全部):
//   1. URL の標準の形 (WHATWG の href) と 1 文字も違わない (host の大文字・既定の port・`/./`・`/../`・末尾の `/` の
//      省略・path の backslash・タブと改行・punycode でない host がここで落ちる)。
//   2. 標準の形でも請求先が変わらずに残る部分が無い: fragment (`#` 以降)・ユーザー名とパスワード・ホスト名の末尾の
//      ドット・中身の無い `?`。
//   3. path の % 表記が 1 通り: 英数字と `-._~` は % 表記にしない・16 進は大文字 (RFC 3986 6.2.2 の正規化と同じ)。
//
// 見ないもの (別の請求先でありうるので、書き方の違いとは決められない): クエリの中身と順序 (`?x=1`)・path の大文字と
// 小文字・path の末尾の `/` の有無・`//`・http と https。
//
// 効かせるのは新規登録と URL の変更だけ。今ある掲載の読み出し・再検証・削除・URL を変えない編集には使わない
// (normalizeResourceUrl に入れると、それらが巻き添えで落ちる)。

export type ResourceUrlFormCheck =
  | { ok: true }
  // canonical = 同じ請求先の、受け付ける書き方 (それをそのまま入れれば通る)。作れない書き方では付かない。
  | { ok: false; canonical?: string };

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

// path の % 表記を 1 通りにする。% の後が 16 進 2 桁でない並びは WHATWG が そのまま残すので、ここでも触らない。
function normalizePathEscapes(pathname: string): string {
  return pathname.replace(/%([0-9A-Fa-f]{2})/g, (_all, hex: string) => {
    const ch = String.fromCharCode(parseInt(hex, 16));
    return UNRESERVED.test(ch) ? ch : '%' + hex.toUpperCase();
  });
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
    if (u.search === '') u.search = '';
    u.hostname = u.hostname.replace(/\.+$/, '');
    // % 表記を直すと `%2e` が `.` になり、`/./` や `/../` として畳まれうる。畳んだ後の形でもう一度そろえる
    // (下の acceptable が最後に確かめるので、そろわなければ canonical を付けないだけ)。
    u.pathname = normalizePathEscapes(u.pathname);
    u.pathname = normalizePathEscapes(u.pathname);
    canonical = u.href;
  } catch {
    return { ok: false };
  }
  return canonical !== url && acceptable(canonical) ? { ok: false, canonical } : { ok: false };
}
