import type { Event, TransactionEvent } from '@sentry/core';
import type { Breadcrumb } from '@sentry/nextjs';

const SHORT_SHA256_HEX_LENGTH = 16;
const URL_BREADCRUMB_CATEGORIES = new Set([
  'fetch',
  'http',
  'xhr',
  'navigation',
]);
const BREADCRUMB_URL_KEYS = ['url', 'from', 'to', 'location', 'Location'] as const;
const TRACE_URL_KEYS = ['http.url', 'url.full', 'http.response.header.location'] as const;
const REFERER_HEADER_NAMES = new Set(['referer', 'referrer']);

function currentOrigin(): string | undefined {
  return typeof globalThis.location?.origin === 'string'
    ? globalThis.location.origin
    : undefined;
}

// URL の path/query/userinfo を捨て、送信先 origin だけを telemetry に残す。
export function urlOriginForTelemetry(raw: string): string {
  try {
    const base = currentOrigin();
    const url = base ? new URL(raw, base) : new URL(raw);
    return url.origin;
  } catch {
    return '[invalid-url]';
  }
}

// viem の error (RpcRequestError・HttpRequestError・TimeoutError など) の message は、`URL: <bundler の URL (API key つき)>`
// と `Request body: <送った JSON>` の行を持つ。eth_sendUserOperation の失敗では、その本文が署名済みの UserOperation
// (署名・paymasterData) になる。log の出口 (logger の console と Sentry・Sentry の beforeSend・決済の監査 log) で
// この関数を通し、署名済みの op と key つきの URL が console・Sentry・監査 log へ出るのを断つ。
// 伏せるのは 3 つだけ: Request body の行 (行末まで)・`URL:` の path と query (origin は残す)・129 桁以上つづく 16 進
// (署名 65 byte = 130 桁・callData・paymasterData)。64 桁の tx hash・userOpHash と 40 桁のアドレスは監査で要るので残す。
// 2 回通しても結果は同じ (伏せた後の `Request body: [redacted]` は、その後ろの文を消さないようにもう一度は拾わない)。
// URL の scheme は大文字小文字を問わない (RPC の上書きの URL は書かれたままの大文字で viem の文に入る)。
export function redactLogText(text: string): string {
  return text
    .replace(/Request body:(?! \[redacted\]).*/g, 'Request body: [redacted]')
    .replace(/URL: (https?:\/\/[^\s"'\\]+)/gi, (match, url: string) => match.slice(0, 5) + urlOriginForTelemetry(url))
    .replace(/(?:0x)?[0-9a-fA-F]{129,}/g, '[redacted]');
}

// 保存する error の文 (決済の監査 log・端末の履歴・Gateway の再開の記録) を伏せる。redactLogText に加えて、署名済みの
// UserOperation の欄 (callData・signature・paymasterData・paymasterAndData・factoryData・initCode) の値を、欄の名前で長さに
// 関係なく伏せる。`Request Arguments:` の形 (`  callData:   0x…` を 1 行ずつ・`Request body:` の行を持たない) は、500 字に
// 切られると 129 桁に満たない切れ端になり、129 桁に満たない欄 (factoryData など) と同じく redactLogText の規則をすり抜ける。
// それが監査 log・履歴の画面・CSV・localStorage へ出るのを断つ。2 回通しても結果は同じ (伏せた後の値は 0 で始まらない)。
// logger が全部の文に通す redactLogText には足さない (欄の名前を持つふつうの log の文まで変えない)。
const SIGNED_OP_FIELD_RE =
  /\b(callData|signature|paymasterData|paymasterAndData|factoryData|initCode)("?\s*:\s*"?)0x?[0-9a-f]*/gi;

export function redactStoredErrorText(text: string): string {
  return redactLogText(text).replace(SIGNED_OP_FIELD_RE, '$1$2[redacted]');
}

// 中の文字列を伏せた写しを返す (元は書き換えない・伏せる所が無ければ元をそのまま返す)。たどるのは配列と plain な object
// だけで、depth 段まで (Error・DOM などの元の引数はたどらない)。
function redactValues<T>(value: T, depth: number): T {
  if (typeof value === 'string') return redactLogText(value) as T;
  if (depth < 1 || !value || typeof value !== 'object') return value;
  const isArray = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (!isArray && proto !== Object.prototype && proto !== null) return value;
  const entries = Object.entries(value);
  const clean = entries.map(([key, item]) => [key, redactValues(item, depth - 1)] as const);
  if (clean.every(([, item], index) => item === entries[index][1])) return value;
  return (isArray ? clean.map(([, item]) => item) : Object.fromEntries(clean)) as T;
}

// Sentry が normalize した後の JSON の形 (extra・breadcrumb の data) の中の文字列を伏せた写しを返す (元は書き換えない)。
export function redactLogData<T>(value: T): T {
  return redactValues(value, Infinity);
}

// 値が変わるときだけ書く。Sentry は元の object の一部 (contexts.trace・exception・request) を event に持ち続けるので、
// それが凍結されていても、伏せる所が無ければ event をそのまま通す。
function assign(target: object, key: string, value: unknown): void {
  const record = target as Record<string, unknown>;
  if (record[key] !== value) record[key] = value;
}

async function shortSha256(raw: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('webcrypto_unavailable');
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  )
    .join('')
    .slice(0, SHORT_SHA256_HEX_LENGTH);
}

export async function redactUrlForTelemetry(
  raw: string,
): Promise<{ origin: string; hash: string }> {
  const origin = urlOriginForTelemetry(raw);
  try {
    return { origin, hash: await shortSha256(raw) };
  } catch {
    // telemetry redaction の障害を、完了済み決済や resource 応答へ波及させない。
    return { origin, hash: 'sha256-unavailable' };
  }
}

function scrubUrlFields(
  data: Record<string, unknown> | undefined,
  keys: readonly string[],
): void {
  if (!data) return;
  // 配布 ticket/owner 限定 URL が network data に付いた場合も telemetry へ波及させない。
  delete data.ticket;
  delete data.deliveryUrl;
  // Sentry の外向き fetch breadcrumb は `url` から query を剥がす一方で、query 文字列を `http.query` に
  // **別のキーで丸ごと**入れる (@sentry/node-core outgoingFetchRequest の getBreadcrumbData)。
  // 上流 API のキーを query で渡す fetch (例: Etherscan の apikey) が、エラー event に載って Sentry へ波及するのを断つ。
  delete data['http.query'];
  delete data['http.fragment'];
  for (const key of keys) {
    if (typeof data[key] === 'string') assign(data, key, urlOriginForTelemetry(data[key]));
  }
}

function withoutQueryOrFragment(raw: string): string {
  const queryIndex = raw.indexOf('?');
  const fragmentIndex = raw.indexOf('#');
  const endIndexes = [queryIndex, fragmentIndex].filter((index) => index >= 0);
  return endIndexes.length > 0 ? raw.slice(0, Math.min(...endIndexes)) : raw;
}

type TraceSpan = { op?: string; description?: string; data?: Record<string, unknown> };

// 別の origin への request の span は、description と URL の欄を origin だけにする。RPC の URL は path に API key を
// 持つ (https://…/v2/<key>) が、SDK が付ける description (`POST <URL>`)・url・url.path・http.target は path を残す
// (http.url と url.full は上で origin)。自分の app の span (相対 path・同じ origin・受けた request の http.server) は
// 今までの scrub のまま。own は event の request (browser は開いているページ・server は受けた request) の origin で、
// request が無ければ location の origin (server で両方無ければ、絶対 URL は全部別の origin として扱う)。
function scrubForeignSpanUrls(span: TraceSpan | undefined, own: string | undefined): void {
  if (!span || span.op === 'http.server') return;
  const foreign = (raw: unknown): raw is string =>
    typeof raw === 'string' && /^https?:\/\//i.test(raw) && urlOriginForTelemetry(raw) !== own;
  if (typeof span.description === 'string') {
    assign(span, 'description', span.description.replace(/https?:\/\/\S+/gi, (url) => (foreign(url) ? urlOriginForTelemetry(url) : url)));
  }
  const data = span.data;
  if (data && [data.url, data['url.full'], data['http.url']].some(foreign)) {
    if (typeof data.url === 'string') assign(data, 'url', urlOriginForTelemetry(data.url));
    delete data['url.path'];
    delete data['http.target'];
  }
}

function scrubTraceUrlFields(event: Event): void {
  let own = currentOrigin();
  if (typeof event.request?.url === 'string') {
    own = urlOriginForTelemetry(event.request.url);
    assign(event.request, 'url', own);
  }
  scrubUrlFields(event.contexts?.trace?.data, TRACE_URL_KEYS);
  scrubForeignSpanUrls(event.contexts?.trace, own);
  for (const span of event.spans ?? []) {
    scrubUrlFields(span.data, TRACE_URL_KEYS);
    scrubForeignSpanUrls(span, own);
  }
}

// 認可に使うヘッダ (お店の端末の受け渡しトークン・受注フィードのトークン)。RequestData integration が
// error event の request.headers に生値を残すので、大文字小文字を問わず落とす。
// 受けた request の header のうち、秘密の値を持つもの。x402 の支払いの署名 (v2 の PAYMENT-SIGNATURE・v1 の X-PAYMENT) は
// captureRequestError の request.headers と transaction の http.request.header.* の両方に載る (Codex が実 SDK で確かめた)。
// 署名を第三者 (Sentry) へ波及させない。authorization・cookie も同じ理由で落とす。
// x-vercel-oidc-token は Vercel が関数への request に付ける OIDC の token (画像のアップロードの Blob の認証に使う・
// lib/images/blobStore)。持っていればその project として Blob などに書けるので、同じく落とす。
// x-openpay-wallet は画像の一覧・削除の画面が送る「今つないでいるウォレット」(lib/images/library の IMAGE_LIBRARY_WALLET_HEADER)。
// 秘密ではないが、画像の route はアドレスをログに出さない方針なので、Sentry にも載せない。
// x-openpay-origin-key は Cloudflare が open-pay.jp 宛ての request に付ける合い言葉 (Vercel の firewall の規則が値の一致を
// 求め、Cloudflare を通らない直接の接続を断る)。値は Cloudflare と Vercel の画面にだけ置き、repo にも env にも置かない。
// app は読まないが、受けた request の header として関数まで届くので、知られると守りを素通りされる値を Sentry へ波及させない。
const SECRET_HEADER_NAMES = new Set([
  'x-store-handoff-token',
  'x-order-token',
  'payment-signature',
  'x-payment',
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-vercel-oidc-token',
  'x-openpay-wallet',
  'x-openpay-origin-key',
]);
// span の属性の形 (http.request.header.<小文字・- は _>)。
const SECRET_TRACE_HEADER_KEYS = new Set(
  [...SECRET_HEADER_NAMES].map((name) => `http.request.header.${name.replace(/-/g, '_')}`),
);

// Sentry へ送る header は、下の「残す一覧」に名前がある header だけ。一覧に無い header は、名前が何であっても落とす。
// 落とす名前を数え上げる形 (cookie の header・接続元の IP の header) は、proxy や framework ごとに名前があって終わりが
// 無く、一覧に無い名前がそのまま第三者 (Sentry) へ波及した。なので、残す名前の方を数え上げる。
// 対象は 3 か所: event.request.headers・span の属性の http.request.header.<名前>・http.response.header.<名前>。
// 名前は小文字にし、`_` と `-` を同じに扱う (SDK は属性の名前の `-` を `_` にする・OpenTelemetry の形は `-` のまま)。
// 一覧に載せないと決めているもの (足す前にここを読む・迷ったら残さない):
//   cookie を運ぶ header (cookie・set-cookie・Next.js が middleware の Set-Cookie を写す x-middleware-set-cookie など)
//     … サインインのセッションの値が入る。
//   接続元の IP を運ぶ header (x-forwarded-for・cf-connecting-ip・x-real-ip など) … proxy ごとに名前があるので数え上げない。
//   authorization・x-openpay-origin-key などの秘密 … SECRET_HEADER_NAMES も別に落とす (下の二段目)。
//   forwarded・via・x-forwarded-host・-proto・-port … 中継の経路の header で、IP の header と同じ系統 (host は host に残る)。
//   国より細かい位置 (x-vercel-ip-city・-latitude・-longitude・-postal-code など) と、Vercel・Cloudflare が付けない国の
//     header (x-azure-clientip-country など) … 位置は国だけで足りる。
//   next-router-state-tree・next-url・x-matched-path … 値に URL の path が入る (path は token を持ちうる)。
//   sentry-trace・baggage … trace の ID は contexts.trace にあり、baggage にはほかの値も載りうる。
// 限界: 一覧にある header の値は見ない (referer と location の URL を origin だけにする処理のほかは、値をそのまま残す。
// 接続元が user-agent に IP を書いてきても残る)。
export const KEPT_REQUEST_HEADER_NAMES: ReadonlySet<string> = new Set([
  // 中身の種類と交渉。
  'accept',
  'accept-encoding',
  'accept-language',
  'content-type',
  'content-length',
  'cache-control',
  // どこから来たか (referer の値は origin だけにする)。
  'host',
  'origin',
  'referer',
  'user-agent',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  // Next.js と Vercel の切り分け (x-deployment-id は Skew Protection で古い版を呼んだ request を見分ける)。
  'rsc',
  'next-action',
  'next-router-prefetch',
  'x-vercel-id',
  'x-vercel-deployment-url',
  'x-deployment-id',
  // 位置は国だけ (Vercel と Cloudflare が付ける 2 つ)。
  'x-vercel-ip-country',
  'cf-ipcountry',
]);
// 応答の header (span の属性の http.response.header.<名前>)。set-cookie は残さない。location の値は origin だけにする。
export const KEPT_RESPONSE_HEADER_NAMES: ReadonlySet<string> = new Set([
  'content-type',
  'content-length',
  'cache-control',
  'x-vercel-cache',
  'x-vercel-id',
  'location',
]);

function headerNameOf(raw: string): string {
  return raw.toLowerCase().replace(/_/g, '-');
}

// 残す一覧に無い名前を落とす。SECRET_HEADER_NAMES は、秘密の header が残す一覧へ誤って足されたときに、その値が
// 第三者 (Sentry) へ波及するのを断つ二段目。
function isKeptHeader(name: string, kept: ReadonlySet<string>): boolean {
  return kept.has(name) && !SECRET_HEADER_NAMES.has(name);
}

function scrubRequestHeaders(headers: Record<string, string> | undefined): void {
  if (!headers) return;
  for (const key of Object.keys(headers)) {
    if (!isKeptHeader(headerNameOf(key), KEPT_REQUEST_HEADER_NAMES)) delete headers[key];
  }
  for (const [key, value] of Object.entries(headers)) {
    if (REFERER_HEADER_NAMES.has(key.toLowerCase()) || key.toLowerCase() === 'location') {
      assign(headers, key, urlOriginForTelemetry(value));
    }
  }
}

// span の属性の http.request.header.<名前> と http.response.header.<名前>。接頭辞の後ろの全部を header の名前として
// 残す一覧と比べ、一覧に無い名前の属性を落とす (属性の名前の大文字小文字と `-` / `_` の表記を問わない)。
// 接頭辞の後ろに `.` がある属性は、必ず落ちる (残す一覧の名前は `.` を持たない)。header の名前は `.` を含められる
// (RFC 9110 の token) ので、http.request.header.accept.extra は「header accept.extra」なのか「header accept の副の名前
// extra」(SDK は cookie を ….cookie.<cookie の名前> の形にもする) なのかを属性の名前から区別できない。区別できない
// ものを、残す header の名前で通さない。
const TRACE_HEADER_PREFIXES = [
  ['http.request.header.', KEPT_REQUEST_HEADER_NAMES],
  ['http.response.header.', KEPT_RESPONSE_HEADER_NAMES],
] as const;

function scrubTraceHeader(data: Record<string, unknown>, key: string): void {
  const lower = key.toLowerCase();
  const entry = TRACE_HEADER_PREFIXES.find(([prefix]) => lower.startsWith(prefix));
  if (!entry) return;
  const name = headerNameOf(lower.slice(entry[0].length));
  if (!isKeptHeader(name, entry[1])) {
    delete data[key];
  } else if (name === 'referer' || name === 'location') {
    // 残す referer と location の URL は origin だけにする (文字列でない値は落とす)。origin 化は 1 つの属性に 1 回だけ:
    // 2 回通すと、1 回目の結果 (about:blank や mailto: の "null" など) を URL として解き直して、別の値になる。
    // http.response.header.location (TRACE_URL_KEYS にあるこの表記そのもの) は、先に scrubTraceUrlFields が origin だけに
    // してあるので、ここでは通さない (scrubTraceUrlFields は client の transaction と共用で、変えない)。
    const value = data[key];
    if (typeof value !== 'string') delete data[key];
    else if (!(TRACE_URL_KEYS as readonly string[]).includes(key)) assign(data, key, urlOriginForTelemetry(value));
  }
}

function scrubServerTraceData(span: TraceSpan | undefined): void {
  const data = span?.data;
  if (!data) return;
  delete data['url.query'];
  // SDK の受信 HTTP の計測 (@sentry/node-core の httpServerSpansIntegration・@sentry/core の http/server-subscription) は、
  // 受けた request の span に接続元の IP を http.client_ip (x-forwarded-for の先頭) と net.peer.ip (socket の相手) で
  // 付ける。今は instrumentation.ts の disableIncomingRequestSpans: true で作られないが、その設定が外れたときに接続元の IP が
  // 第三者 (Sentry) へ波及しないよう落とす。net.peer.ip は外向きの request の span にも付き (そちらは接続先の IP)、
  // 障害の調査に使うので、受けた request の span (op が http.server・otel.kind が SERVER) だけで落とす。
  // network.peer.address は SDK が外向きの span にしか付けないので触らない。
  // 限界: header の形でない属性は、ここに名前を挙げたものだけを落とす (別の計測が、挙げていない名前の属性に IP や
  // cookie を入れた場合は拾えない)。
  delete data['http.client_ip'];
  if (span.op === 'http.server' || data['otel.kind'] === 'SERVER') delete data['net.peer.ip'];
  // 受けた request の本文 (http.request.body.*) を span に持たせない (下の scrubSentryServerEvent の request.data と同じ理由)。
  for (const key of Object.keys(data)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('http.request.body') || SECRET_TRACE_HEADER_KEYS.has(lower)) delete data[key];
    else scrubTraceHeader(data, key);
  }
  // span 側にも同じ別表現が付き得る (上の scrubUrlFields と同じ理由)。
  delete data['http.query'];
  delete data['http.fragment'];
  if (typeof data['http.target'] === 'string') {
    assign(data, 'http.target', withoutQueryOrFragment(data['http.target']));
  }
}

// breadcrumb の伏せた写しを返す (元の breadcrumb と data は書き換えない・伏せる所が無ければ元をそのまま返す)。
// console の breadcrumb には、console に出た error の文がそのまま入る (logger を通らない console.error も)。message と
// data (console は data.arguments に引数を持つ) を伏せる。depth は data をたどる段数 (redactValues)。
function scrubBreadcrumb(breadcrumb: Breadcrumb, depth: number): Breadcrumb {
  const { category, data } = breadcrumb;
  let message = breadcrumb.message;
  if (typeof message === 'string') message = redactLogText(message);
  let clean = data && redactValues(data, depth);
  if (category && URL_BREADCRUMB_CATEGORIES.has(category)) {
    if (clean) {
      clean = { ...clean };
      scrubUrlFields(clean, BREADCRUMB_URL_KEYS);
    }
    if (typeof message === 'string' && (/^https?:\/\//i.test(message) || message.startsWith('/'))) {
      message = urlOriginForTelemetry(message);
    }
  }
  return message === breadcrumb.message && clean === data ? breadcrumb : { ...breadcrumb, message, data: clean };
}

// Sentry に渡す hook (beforeBreadcrumb・beforeSend・beforeSendTransaction) は投げない。scrubber の失敗 (凍結された
// object・throw する getter・Proxy) が、(a) app の呼び出し元 (console.* や addBreadcrumb。Sentry は beforeBreadcrumb の
// throw を受け止めない) に届くこと、(b) Sentry がその例外を内部の event として beforeSend を通さずに送ること
// (@sentry/core の client.js の _processEvent) を断つ。伏せられなかった breadcrumb / event は捨てる (null = 積まない・送らない)。

// beforeBreadcrumb。積む時点の data は normalize される前の元の引数 (Error・循環する object・DOM もある) なので、伏せるのは
// data の欄と、その配列・plain な object の 1 段目の文字列だけ (depth 2)。Error などの中の文は、normalize された写しを
// beforeSend と beforeSendTransaction が伏せる (scrubEventBreadcrumbs)。
export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  try {
    return scrubBreadcrumb(breadcrumb, 2);
  } catch {
    return null;
  }
}

// event に載った breadcrumb (SDK が normalize した写し)。console の breadcrumb は、引数 (Error の message・stack) を
// data.arguments にも持つ。transaction は beforeSend を通らないので、beforeSendTransaction でも同じ関数を通す。
function scrubEventBreadcrumbs(event: Event): void {
  const breadcrumbs = event.breadcrumbs ?? [];
  breadcrumbs.forEach((breadcrumb, index) => {
    const clean = scrubBreadcrumb(breadcrumb, Infinity);
    if (clean !== breadcrumb) breadcrumbs[index] = clean;
  });
}

// 文の中の URL から query と # を落とす。SDK と Next.js は、URL を `GET /p?a=b` (next.span_name)・`:8443/p?a=b` (resource の
// 名前)・JSON の文字列の中など、いろいろな形で span に入れる。なので 2 段で見る:
// 1. URL の形 (http(s)://・/・./・../・:<port>) で始まる文字列と、その前に 1 語だけ付いた文字列は、最初の ? か # から後ろを
//    全部落とす (値に空白や引用符があっても残さない)。
// 2. それ以外は、どこにあっても `?名前=値`・`#名前=値` の形を、空白か引用符まで落とす (後ろに続く閉じ括弧も落ちる)。
//    SQL の `a = ?`・`a=?,b=?` と CSS の `div#main`・`#main[type="x"]` は変えない (名前に , ( ) や [ ] を許さないのはこのため)。
// 限界: 2 の文字列で、`=` の無い query (`文 "/p?値"`) は残る。
function withoutUrlQueries(text: string): string {
  const head = /^(?:\S+ )?(?:https?:\/\/|\.{0,2}\/|:\d)/i.test(text) ? withoutQueryOrFragment(text) : text;
  return head.replace(/(?:\?[^\s?#="'<>,()]*|#[^\s?#="'<>[\]]*)=[^\s"'<>\\]*/g, '');
}

// transaction の名前と、全部の span の description・属性から、URL の query と # を落とす (path は残す)。query と # には支払いの
// 宛先・メモや一回限りのトークンが入りうる。URL を持つ欄は SDK の版と計測ごとに増え、名前を数え上げる形 (TRACE_URL_KEYS)
// では新しい欄がそのまま第三者 (Sentry) へ波及するので、欄の名前でなく値の形で見る。名前も見るのは、SDK が `GET /_error` の
// transaction の名前を、受けた request の URL (query つき) に戻すため。query の無い名前 (集計の鍵) は変わらない。
// 使うのは transaction だけ。error の event (beforeSend) には通さない: ここの失敗で error の通知まで捨てる (null) のを断つ。
// 限界: 文字列でない属性 (配列) と span の links は見ない (今の計測で URL が入る所は無い)。
function scrubTransactionSpanUrls(event: TransactionEvent): void {
  if (event.transaction) assign(event, 'transaction', withoutUrlQueries(event.transaction));
  const spans: (TraceSpan | undefined)[] = [event.contexts?.trace, ...(event.spans ?? [])];
  for (const span of spans) {
    if (!span) continue;
    if (span.description) assign(span, 'description', withoutUrlQueries(span.description));
    const { data } = span;
    if (!data) continue;
    // 切り分けた後の query と # だけを持つ欄 (`=` の無い値もあるので、欄ごと落とす)。
    delete data['url.query'];
    delete data['url.fragment'];
    for (const [key, value] of Object.entries(data)) {
      if (typeof value !== 'string') continue;
      // url は fetch / XHR の呼び出し時の URL そのもの (`x?a=b` のような相対 URL もある)。形を見ずに切る。
      assign(data, key, key === 'url' ? withoutQueryOrFragment(value) : withoutUrlQueries(value));
    }
  }
}

export function scrubSentryTransaction(
  event: TransactionEvent,
): TransactionEvent | null {
  try {
    scrubTraceUrlFields(event);
    scrubTransactionSpanUrls(event);
    // SDK が付けるのは Referer と User-Agent。Referer の URL を origin だけにする (残す一覧に無い header は落ちる)。
    scrubRequestHeaders(event.request?.headers);
    scrubEventBreadcrumbs(event);
    return event;
  } catch {
    return null;
  }
}

/**
 * Server/edge event に Next.js / RequestData integration が付ける URL の別表現を
 * まとめて落とす。1 つでも残ると order-status token が Sentry へ波及するため、
 * transaction と error の両方で同じ scrubber を使う。
 */
export function scrubSentryServerEvent<T extends Event>(event: T): T | null {
  try {
    scrubTraceUrlFields(event);
    if (event.request) {
      delete event.request.query_string;
      // 受けた request の本文を Sentry へ送らない。httpServerIntegration は既定 ('medium') で本文を event.request.data に
      // 入れる (instrumentation.ts で 'none' にした・ここは別の入口 (captureRequestError 等) の分の二段目)。本文には
      // 出品の有料の本文・納品 URL・署名などが入りうるので、第三者 (Sentry) へ波及させない。
      delete event.request.data;
      // SDK (RequestData integration) は cookie の header を解いて、名前ごとの値を event.request.cookies にそのまま入れる
      // (header の cookie は上の SECRET_HEADER_NAMES で落とすが、こちらは別の欄)。サインインのセッションの cookie の値を
      // 第三者 (Sentry) へ波及させない。一段目は instrumentation.ts の dataCollection.cookies: false で、ここは
      // その設定が外れたとき・SDK の別の入口や版の違いで cookie が入ったときの二段目。
      delete event.request.cookies;
      scrubRequestHeaders(event.request.headers);
    }
    // 接続元の IP を第三者 (Sentry) へ波及させない。SDK は IP の header から読んだ値を user.ip_address に入れる
    // (一段目は instrumentation.ts の dataCollection.userInfo: false・ここは二段目)。IP の header そのものは、残す一覧に
    // 無いので scrubRequestHeaders と scrubServerTraceData が落とす (request.headers から SDK が外すのは cookie と、SDK が
    // IP を読む 12 個だけで、ほかを外す設定は SDK に無い)。user のほかの欄 (id など) は触らない。
    if (event.user) delete event.user.ip_address;
    scrubServerTraceData(event.contexts?.trace);
    for (const span of event.spans ?? []) {
      scrubServerTraceData(span);
    }
    const nextjs = event.contexts?.nextjs;
    if (nextjs && typeof nextjs.request_path === 'string') {
      assign(nextjs, 'request_path', withoutQueryOrFragment(nextjs.request_path));
    }
    scrubEventBreadcrumbs(event);
    // error の文 (logger の captureException・未捕捉の例外・error boundary・onRequestError) は、ここで伏せる。
    // exception.values は cause の連なりと AggregateError の子を 1 つずつ持つので、全部を通す。
    if (typeof event.message === 'string') assign(event, 'message', redactLogText(event.message));
    for (const exception of event.exception?.values ?? []) {
      if (typeof exception.value === 'string') assign(exception, 'value', redactLogText(exception.value));
      // Sentry の browser の stack parser は、stack の先頭に入った message の `URL: <url>` の行を frame として読む
      // (function が 'URL: '・filename が key つきの URL)。その filename を origin だけにする。
      for (const frame of exception.stacktrace?.frames ?? []) {
        if (frame.function === 'URL: ' && frame.filename) {
          assign(frame, 'filename', urlOriginForTelemetry(frame.filename));
        }
      }
    }
    assign(event, 'extra', redactLogData(event.extra));
    return event;
  } catch {
    return null;
  }
}

export function scrubSentryServerTransaction(
  event: TransactionEvent,
): TransactionEvent | null {
  const clean = scrubSentryServerEvent(event);
  if (!clean) return null;
  try {
    scrubTransactionSpanUrls(clean);
    return clean;
  } catch {
    return null;
  }
}
