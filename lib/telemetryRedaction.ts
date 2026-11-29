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
const REFERER_TRACE_KEYS = new Set([
  'http.request.header.referer',
  'http.request.header.referrer',
]);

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

// 接続元の IP を運ぶ header。名前 (小文字) がこの語のどれかを含めば落とす。部分一致にしているのは、一段目
// (instrumentation.ts の dataCollection.httpHeaders の deny・SDK は語を部分一致で比べる) と二段目 (下の scrubber) を
// 同じ規則にするため。上の 6 語で、SDK が IP を読む header (@sentry/core の vendor/getIpAddress.js の ipHeaderNames の
// 12 個) と、Vercel・Cloudflare が request に付ける header を全部拾う:
//   forwarded        … forwarded (RFC 7239・Vercel が for=<IP> を入れる)・x-forwarded-for・x-forwarded・forwarded-for・
//                      x-vercel-forwarded-for・x-original-forwarded-for。IP を持たない x-forwarded-host・-proto・-port も
//                      一緒に落ちる (単体の forwarded を部分一致で拾える語がほかに無い・host は host の header と
//                      request.url に残る)。
//   proxied-for      … x-vercel-proxied-for
//   client-ip        … x-client-ip・true-client-ip・fly-client-ip・fastly-client-ip・x-cluster-client-ip
//   real-ip          … x-real-ip
//   connecting-ip    … cf-connecting-ip・cf-connecting-ipv6
//   pseudo-ip        … cf-pseudo-ipv4
// 下の 4 語は、OpenPay の手前には無い proxy が接続元の IP を入れる header (接続元やその手前の proxy が付けてきたときの分)。
// どれも各社の文書で、値が接続元の IP だと確かめた:
//   external-address … x-envoy-external-address (Envoy・信頼できる接続元のアドレス)
//   clientip         … x-azure-clientip (Azure Front Door・接続元の IP)
//   socketip         … x-azure-socketip (Azure Front Door・TCP の接続元の IP)
//   viewer-address   … cloudfront-viewer-address (CloudFront・接続元の IP と port)
// どの語も、同じ所が付ける IP を持たない header には当たらない (x-envoy-internal・x-azure-ref・cloudfront-viewer-country・
// x-amzn-trace-id は残る・tests/lib/telemetryRedaction.test.ts の KEPT_HEADERS)。
// SDK の既定の語 (PII_HEADER_SNIPPETS) の `-ip`・`remote-`・`via`・`-user` は使わない。`-ip` は IP そのものではない
// 位置の header (x-vercel-ip-country・cf-ipcountry など) を、`via`・`-user` は IP と関係のない header (sec-fetch-user
// など) を落とす。
// 拾っていない header (値が接続元の IP だという根拠を確かめられなかった): x-appengine-user-ip (Google の文書は名前を
// 「内部用」と挙げるだけで値を書いていない)・x-nf-client-connection-ip (Netlify の文書に見つからなかった)・x-amzn-*
// (接続元の IP を持つ header を AWS の文書に見つけられなかった)・remote-addr (header として付ける proxy を確かめていない)。
export const CLIENT_IP_HEADER_SNIPPETS: readonly string[] = [
  'forwarded',
  'proxied-for',
  'client-ip',
  'real-ip',
  'connecting-ip',
  'pseudo-ip',
  'external-address',
  'clientip',
  'socketip',
  'viewer-address',
];

function isClientIpHeader(lowerName: string): boolean {
  return CLIENT_IP_HEADER_SNIPPETS.some((snippet) => lowerName.includes(snippet));
}

// span の属性の形から header の名前に戻して、上と同じ規則で比べる。
const TRACE_REQUEST_HEADER_PREFIX = 'http.request.header.';
function isClientIpTraceKey(lowerKey: string): boolean {
  return (
    lowerKey.startsWith(TRACE_REQUEST_HEADER_PREFIX) &&
    isClientIpHeader(lowerKey.slice(TRACE_REQUEST_HEADER_PREFIX.length).replace(/_/g, '-'))
  );
}

// cookie の値を運ぶ header (名前は小文字)。cookie のほかに、応答の Set-Cookie と、Next.js が middleware の Set-Cookie を
// 後段の request の header へ写したもの (x-middleware-set-cookie・next/dist/server/lib/router-utils/resolve-routes.js。
// middleware の応答の set-cookie もそのまま req.headers へ写る) がある。next-intl が言語を切り替えると
// `NEXT_LOCALE=…` がここに入る。SDK の cookies: false が request.headers から外すのは cookie だけで、この 2 つを
// request.headers から外す設定は SDK に無い。cookie の値を名前を問わず第三者 (Sentry) へ波及させないよう、ここで落とす
// (request.headers の cookie は上の SECRET_HEADER_NAMES が落とす・ここでは span の属性の形を作るために並べる)。
const COOKIE_HEADER_NAMES = new Set(['cookie', 'set-cookie', 'x-middleware-set-cookie']);

// span の属性の形。SDK の header の変換 (@sentry/core の utils/request.js の httpHeadersToSpanAttributes) は、向き
// (request / response) と header の名前を別々に組むので、request 側の set_cookie も response 側の cookie も作れる。
// cookie と set-cookie は 1 個ずつの属性 (….cookie.<cookie の名前>) にもなり、名前で伏せられるのは SDK が秘密と見た
// cookie だけで、ほかは値がそのまま入る。向きと形を問わず落とす。
const COOKIE_TRACE_KEY_RE = new RegExp(
  `^http\\.(?:request|response)\\.header\\.(?:${[...COOKIE_HEADER_NAMES].map((name) => name.replace(/-/g, '_')).join('|')})(?:\\.|$)`,
);

function scrubRefererHeaders(headers: Record<string, string> | undefined): void {
  if (!headers) return;
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (SECRET_HEADER_NAMES.has(lower) || COOKIE_HEADER_NAMES.has(lower) || isClientIpHeader(lower)) delete headers[key];
  }
  for (const [key, value] of Object.entries(headers)) {
    if (REFERER_HEADER_NAMES.has(key.toLowerCase()) || key.toLowerCase() === 'location') {
      assign(headers, key, urlOriginForTelemetry(value));
    }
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
  delete data['http.client_ip'];
  if (span.op === 'http.server' || data['otel.kind'] === 'SERVER') delete data['net.peer.ip'];
  // 受けた request の本文 (http.request.body.*) を span に持たせない (下の scrubSentryServerEvent の request.data と同じ理由)。
  for (const key of Object.keys(data)) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith('http.request.body') ||
      SECRET_TRACE_HEADER_KEYS.has(lower) ||
      COOKIE_TRACE_KEY_RE.test(lower) ||
      isClientIpTraceKey(lower)
    ) {
      delete data[key];
    }
  }
  // span 側にも同じ別表現が付き得る (上の scrubUrlFields と同じ理由)。
  delete data['http.query'];
  delete data['http.fragment'];
  if (typeof data['http.target'] === 'string') {
    assign(data, 'http.target', withoutQueryOrFragment(data['http.target']));
  }
  for (const [key, value] of Object.entries(data)) {
    if (REFERER_TRACE_KEYS.has(key.toLowerCase()) && typeof value === 'string') {
      assign(data, key, urlOriginForTelemetry(value));
    }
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

export function scrubSentryTransaction(
  event: TransactionEvent,
): TransactionEvent | null {
  try {
    scrubTraceUrlFields(event);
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
      scrubRefererHeaders(event.request.headers);
    }
    // 接続元の IP を第三者 (Sentry) へ波及させない。SDK は IP の header から読んだ値を user.ip_address に入れる
    // (一段目は instrumentation.ts の dataCollection.userInfo: false・ここは二段目)。IP の header そのものは
    // scrubRefererHeaders と scrubServerTraceData が落とす。request.headers のうち SDK が IP を読まない header
    // (x-vercel-proxied-for・cf-connecting-ipv6・x-envoy-external-address など) は SDK の設定では外せないので、落とすのは
    // scrubRefererHeaders だけ。user のほかの欄 (id など) は触らない。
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
  return scrubSentryServerEvent(event);
}
