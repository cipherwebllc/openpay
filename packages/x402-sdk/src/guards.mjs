import { formatUnits, isHex } from 'viem';
import {
  MAX_AUTHORIZATION_TIMEOUT_SECONDS,
  normalizePaymentRequirements,
} from './payment.mjs';
import {
  parseSignerOptions,
  readSignerMode,
  SIGNER_MODES,
} from './signer.mjs';
import {
  MAX_CATALOG_PATTERNS,
  matchPathRule,
  parsePathRule,
} from './pathRule.mjs';

export const JPYC_DECIMALS = 18;
export const DEFAULT_MAX_PER_CALL_JPYC = '10';
export const DEFAULT_MAX_SESSION_JPYC = '100';
export const DEFAULT_MAX_TIMEOUT_SECONDS = 600;
// OpenPay facilitator の有効期限上限 (20分) より長い authorization を設定で
// 許可すると、売り手が facilitator を迂回して後日直接 settle できる波及を残す。
export const MAX_SUPPORTED_TIMEOUT_SECONDS = MAX_AUTHORIZATION_TIMEOUT_SECONDS;
export const DEFAULT_ALLOWED_HOSTS = 'open-pay.jp';
// カタログ信頼 (既定 ON): OpenPay のカタログ (/api/discovery) に載っている URL への支払いを、
// ALLOWED_HOSTS への手動追加なしで許可する。掲載は OpenPay の自動の probe (登録時と定期の
// 再検証) を通ったもの。probe は応答の形 (誰でも 200 で読めないか・402 が OpenPay 方式
// (forwarder-split) か) を見るだけで、URL の持ち主が出品者かは確かめないので、偽の掲載も
// 再検証で隠されるまでは載りうる。支払いを守るのは掲載ではなく、署名前にライブ accept を掲載
// accept と照合する catalogAcceptConsistent (catalog_accept_mismatch) と、本設定と無関係に
// 常に効く金額の防御 (per-call/session/maxTotalJpyc)。CATALOG_TRUST=false で無効化できる。
export const DEFAULT_CATALOG_TRUST = true;
// Path rules (default ON, only meaningful while catalog trust is ON): a listing that OpenPay has
// reviewed may carry a `pathRule`, and a URL that is no listing's exact URL but fits exactly one rule
// (same origin, the rule's fixed path, one identifier of the rule's prefix and length, no query)
// is then admitted with that listing's accept. The live accept must still equal the listed accept
// field by field, its `resource` must be the requested URL character for character, and a rule
// match never admits a forwarder outside SUPPORTED_JPYC_FORWARDERS.
// CATALOG_PATTERN_TRUST=false keeps exact URL matching only.
export const DEFAULT_CATALOG_PATTERN_TRUST = true;
export const DEFAULT_DISCOVERY_URL = 'https://open-pay.jp/api/discovery';

export const REASONS = {
  invalidUrl: 'invalid_url',
  hostNotAllowed: 'host_not_allowed',
  unsupportedScheme: 'unsupported_scheme',
  unsupportedNetwork: 'unsupported_network',
  invalidOpenpayMode: 'invalid_openpay_mode',
  invalidOpenpayForwarder: 'invalid_openpay_forwarder',
  amountMismatch: 'amount_mismatch',
  invalidJpycAsset: 'invalid_jpyc_asset',
  timeoutTooLong: 'timeout_too_long',
  resourceMismatch: 'resource_mismatch',
  invalidAccept: 'invalid_accept',
  maxTotalRequired: 'max_total_required',
  maxTotalInvalid: 'max_total_invalid',
  totalExceedsMaxTotal: 'total_exceeds_max_total',
  maxTotalAbovePerCallLimit: 'max_total_above_per_call_limit',
  perCallLimitExceeded: 'per_call_limit_exceeded',
  sessionLimitExceeded: 'session_limit_exceeded',
  dailyLimitExceeded: 'daily_limit_exceeded',
  dailySpendUnavailable: 'daily_spend_unavailable',
  dailyAuthorizationCrossesUtcDay: 'daily_authorization_crosses_utc_day',
  // The signed authorization of an earlier pay() for this URL may still settle.
  previousPaymentUnresolved: 'previous_payment_unresolved',
  // The caller aborted the signal of this pay() before the signed request was sent.
  cancelledBeforePayment: 'cancelled_before_payment',
  buyerPrivateKeyMissing: 'buyer_private_key_missing',
  stewardSignerUnconfigured: 'steward_signer_unconfigured',
  walletNotInitialized: 'wallet_not_initialized',
  // catalog trust 経由 (第三者ドメイン) の URL で、支払い時にライブ fetch した accept が
  // discovery 掲載 accept (OpenPay サーバー生成の権威値) と食い違う = bait-and-switch。
  catalogAcceptMismatch: 'catalog_accept_mismatch',
};

const JPYC_V3_ADDRESS = '0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29';
const JPYC_V3_DEFINITION = Object.freeze({
  address: JPYC_V3_ADDRESS,
  name: 'JPY Coin',
  version: '1',
  decimals: JPYC_DECIMALS,
});

// Buyer が署名してよい JPYC v3 domain の単一情報源。asset と自己申告 metadata を
// network ごとの既知値へ束縛し、allowlist 済み売り手が別 token の署名を得る波及を断つ。
export const SUPPORTED_JPYC_ASSETS = Object.freeze({
  'eip155:137': JPYC_V3_DEFINITION,
  'eip155:80002': JPYC_V3_DEFINITION,
  'eip155:8217': JPYC_V3_DEFINITION,
  'eip155:1001': JPYC_V3_DEFINITION,
  'eip155:43114': JPYC_V3_DEFINITION,
  'eip155:43113': JPYC_V3_DEFINITION,
});

export const SUPPORTED_NETWORKS = new Set(Object.keys(SUPPORTED_JPYC_ASSETS));

// OpenPay が deploy 済みとして公開している Eip3009Forwarder。未掲載 chain の
// forwarder は catalog の掲載 accept (OpenPay サーバーが生成) との完全一致が取れた場合だけ許可する。
// ホスト allowlist だけで署名の `to` を攻撃者 EOA へ差し替え、表示した分配を
// 迂回して総額を直接受領する波及を断つ。
export const SUPPORTED_JPYC_FORWARDERS = Object.freeze({
  'eip155:137': '0x0F4560a777415580F0680F8B56a79B0022C6B848',
  'eip155:80002': '0x752B7AaD0089286EB7b553d84D05233d80c9FCB4',
});

function nonEmpty(raw) {
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function unique(values) {
  return [...new Set(values)];
}

function isObject(value) {
  return typeof value === 'object' && value !== null;
}

function parseMaxTimeoutSeconds(value, label) {
  const parsed =
    typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
  if (
    !Number.isSafeInteger(parsed) ||
    parsed <= 0 ||
    parsed > MAX_SUPPORTED_TIMEOUT_SECONDS
  ) {
    throw new Error(
      `${label} must be an integer between 1 and ${MAX_SUPPORTED_TIMEOUT_SECONDS}`,
    );
  }
  return parsed;
}

export function parseJpycToAtomic(value, label) {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !/^[0-9]+(?:\.[0-9]{1,18})?$/.test(raw)) {
    throw new Error(`${label} must be a JPYC decimal with up to 18 decimals`);
  }
  const [whole, fraction = ''] = raw.split('.');
  const atomic = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0'));
  if (atomic <= 0n) throw new Error(`${label} must be greater than 0`);
  return atomic;
}

export function formatAtomicJpyc(value) {
  return formatUnits(value, JPYC_DECIMALS);
}

function parseAllowedHosts(raw) {
  const source = nonEmpty(raw) ?? DEFAULT_ALLOWED_HOSTS;
  const hosts = source.split(',').map((part) => part.trim()).filter(Boolean);
  if (hosts.length === 0) throw new Error('ALLOWED_HOSTS must include at least one host');
  return unique(
    hosts.map((host) => {
      if (host.includes('://')) {
        throw new Error('ALLOWED_HOSTS entries must be bare hosts, not URLs');
      }
      let parsed;
      try {
        parsed = new URL(`http://${host}`);
      } catch {
        throw new Error(`ALLOWED_HOSTS entry is invalid: ${host}`);
      }
      if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
        throw new Error(`ALLOWED_HOSTS entry is invalid: ${host}`);
      }
      return parsed.hostname.toLowerCase();
    }),
  );
}

function parseOptionalPrivateKey(raw) {
  const key = nonEmpty(raw);
  if (key === undefined) return null;
  if (!isHex(key) || key.length !== 66) {
    throw new Error('BUYER_PRIVATE_KEY must be a 32-byte 0x-prefixed hex string');
  }
  return key;
}

function parseHttpUrl(raw, label) {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url;
  } catch {
    return null;
  }
}

// DISCOVERY_URL は catalog trust の権威 (ここに載る URL は ALLOWED_HOSTS への手動追加なしで
// 支払える)。平文 http はネットワーク上で差し替え可能なので、攻撃者のカタログが「OpenPay の掲載」に
// 化けて支払い先を乗っ取る波及を断つため https に限る。例外はローカル開発 (localhost /
// 127.0.0.1) のみ — 自機の facilitator/カタログを立てて配線を確かめる用途。
function requireDiscoveryUrl(raw, label) {
  const url = parseHttpUrl(raw, label);
  if (url === null) throw new Error(`${label} must be an http(s) URL`);
  if (
    url.protocol === 'http:' &&
    url.hostname !== 'localhost' &&
    url.hostname !== '127.0.0.1'
  ) {
    throw new Error(`${label} must use https (http is allowed only for localhost)`);
  }
  return url.toString();
}

export function readMoneyConfig(env = process.env) {
  return {
    signerMode: readSignerMode(env),
    buyerPrivateKey: parseOptionalPrivateKey(env.BUYER_PRIVATE_KEY),
    stewardApiKey: nonEmpty(env.STEWARD_API_KEY) ?? null,
    stewardSignerSecret: nonEmpty(env.STEWARD_SIGNER_SECRET) ?? null,
    maxPerCallAtomic: parseJpycToAtomic(
      nonEmpty(env.MAX_PER_CALL_JPYC) ?? DEFAULT_MAX_PER_CALL_JPYC,
      'MAX_PER_CALL_JPYC',
    ),
    maxSessionAtomic: parseJpycToAtomic(
      nonEmpty(env.MAX_SESSION_JPYC) ?? DEFAULT_MAX_SESSION_JPYC,
      'MAX_SESSION_JPYC',
    ),
    maxTimeoutSeconds: parseMaxTimeoutSeconds(
      nonEmpty(env.MAX_TIMEOUT_SECONDS) ?? DEFAULT_MAX_TIMEOUT_SECONDS,
      'MAX_TIMEOUT_SECONDS',
    ),
    maxDailyAtomic:
      nonEmpty(env.MAX_DAILY_JPYC) === undefined
        ? null
        : parseJpycToAtomic(env.MAX_DAILY_JPYC, 'MAX_DAILY_JPYC'),
    allowedHosts: parseAllowedHosts(env.ALLOWED_HOSTS),
    catalogTrust:
      env.CATALOG_TRUST === undefined || env.CATALOG_TRUST === ''
        ? DEFAULT_CATALOG_TRUST
        : env.CATALOG_TRUST === 'true',
    catalogPatternTrust:
      env.CATALOG_PATTERN_TRUST === undefined || env.CATALOG_PATTERN_TRUST === ''
        ? DEFAULT_CATALOG_PATTERN_TRUST
        : env.CATALOG_PATTERN_TRUST === 'true',
  };
}

export function readRuntimeConfig(env = process.env) {
  return {
    ...readMoneyConfig(env),
    discoveryUrl: requireDiscoveryUrl(
      nonEmpty(env.DISCOVERY_URL) ?? DEFAULT_DISCOVERY_URL,
      'DISCOVERY_URL',
    ),
  };
}

function optionAmount(value, fallback) {
  return value === undefined || value === '' ? fallback : value;
}

export function parseClientOptions(options = {}) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('client options must be an object');
  }
  const parsedSigner = parseSignerOptions(options);
  if (
    options.allowedHosts !== undefined &&
    typeof options.allowedHosts !== 'string'
  ) {
    throw new Error('ALLOWED_HOSTS must be a comma-separated string');
  }
  if (
    options.catalogTrust !== undefined &&
    typeof options.catalogTrust !== 'boolean'
  ) {
    throw new Error('catalogTrust must be a boolean');
  }
  if (
    options.catalogPatternTrust !== undefined &&
    typeof options.catalogPatternTrust !== 'boolean'
  ) {
    throw new Error('catalogPatternTrust must be a boolean');
  }

  return {
    signerMode:
      parsedSigner.kind === 'steward' || parsedSigner.kind === 'custom'
        ? SIGNER_MODES.steward
        : SIGNER_MODES.envKey,
    buyerPrivateKey:
      parsedSigner.kind === 'private-key' ? parsedSigner.privateKey : null,
    stewardApiKey:
      parsedSigner.kind === 'steward' ? parsedSigner.config.apiKey : null,
    stewardSignerSecret:
      parsedSigner.kind === 'steward' ? parsedSigner.config.signerSecret : null,
    maxPerCallAtomic: parseJpycToAtomic(
      optionAmount(options.maxPerCallJpyc, DEFAULT_MAX_PER_CALL_JPYC),
      'MAX_PER_CALL_JPYC',
    ),
    maxSessionAtomic: parseJpycToAtomic(
      optionAmount(options.maxSessionJpyc, DEFAULT_MAX_SESSION_JPYC),
      'MAX_SESSION_JPYC',
    ),
    maxTimeoutSeconds: parseMaxTimeoutSeconds(
      optionAmount(options.maxTimeoutSeconds, DEFAULT_MAX_TIMEOUT_SECONDS),
      'maxTimeoutSeconds',
    ),
    maxDailyAtomic:
      options.maxDailyJpyc === undefined || options.maxDailyJpyc === ''
        ? null
        : parseJpycToAtomic(options.maxDailyJpyc, 'MAX_DAILY_JPYC'),
    allowedHosts: parseAllowedHosts(options.allowedHosts),
    catalogTrust: options.catalogTrust ?? DEFAULT_CATALOG_TRUST,
    catalogPatternTrust:
      options.catalogPatternTrust ?? DEFAULT_CATALOG_PATTERN_TRUST,
    discoveryUrl: requireDiscoveryUrl(
      nonEmpty(options.discoveryUrl) ?? DEFAULT_DISCOVERY_URL,
      'DISCOVERY_URL',
    ),
  };
}

export function createPaymentSession(initialSpentAtomic = 0n) {
  if (initialSpentAtomic < 0n) {
    throw new Error('initialSpentAtomic must be non-negative');
  }
  return { spentAtomic: initialSpentAtomic };
}

export function recordSuccessfulPayment(session, amountAtomic) {
  session.spentAtomic += amountAtomic;
  return session.spentAtomic;
}

export function isHostAllowed(url, allowedHosts) {
  const parsed = parseHttpUrl(url, 'url');
  if (parsed === null) return false;
  return allowedHosts.includes(parsed.hostname.toLowerCase());
}

function reasonFromNormalizeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('unsupported scheme')) return REASONS.unsupportedScheme;
  if (message.startsWith('unsupported network') || message === 'network must be a string') {
    return REASONS.unsupportedNetwork;
  }
  if (message === 'extra.openpay.forwarder-split is required') {
    return REASONS.invalidOpenpayMode;
  }
  if (message === 'maxAmountRequired must equal merchantValue + feeValue') {
    return REASONS.amountMismatch;
  }
  return REASONS.invalidAccept;
}

function addAssetReasons(reasons, rawAccept, accept) {
  const extra = isObject(rawAccept) ? rawAccept.extra : undefined;
  const expected =
    accept === null ? undefined : SUPPORTED_JPYC_ASSETS[accept.network];
  if (
    expected === undefined ||
    accept.asset !== expected.address ||
    !isObject(extra) ||
    extra.name !== expected.name ||
    extra.version !== expected.version ||
    extra.decimals !== expected.decimals
  ) {
    reasons.push(REASONS.invalidJpycAsset);
  }
}

// クエリの正準比較: URLSearchParams でデコードした (key, value) 列の順序付き一致。
// Vercel/Next 系ホストは request.url の時点でスペースを `+` に正規化するため (`%20` の原文は
// サーバー側で復元不可能)、accept.resource と要求 URL のバイト一致要求は正当な売り手を
// 恒常的に落とす (gateway.open-pay.jp で実害)。`%20` と `+` は form-urlencoding で同一の
// スペースにデコードされる一方、`%2B` (リテラル +) や二重エンコードは異なる値にデコード
// されるので、この比較は同義エンコーディングだけを同一視し resource 束縛は緩めない。
function sameQuery(a, b) {
  const ap = [...a.searchParams];
  const bp = [...b.searchParams];
  if (ap.length !== bp.length) return false;
  return ap.every(([k, v], i) => bp[i][0] === k && bp[i][1] === v);
}

function addResourceReason(reasons, rawAccept, requestUrl) {
  const requested = parseHttpUrl(requestUrl, 'url');
  const resource =
    isObject(rawAccept) && typeof rawAccept.resource === 'string'
      ? parseHttpUrl(rawAccept.resource, 'accept.resource')
      : null;
  if (
    requested === null ||
    resource === null ||
    resource.hostname.toLowerCase() !== requested.hostname.toLowerCase() ||
    resource.origin !== requested.origin ||
    resource.pathname !== requested.pathname ||
    resource.username !== requested.username ||
    resource.password !== requested.password ||
    !sameQuery(resource, requested)
  ) {
    reasons.push(REASONS.resourceMismatch);
  }
}

export function summarizeAccept(accept) {
  const merchantValue = accept.extra.openpay.merchantValue;
  const feeValue = accept.extra.openpay.feeValue;
  const total = merchantValue + feeValue;
  return {
    priceAtomic: merchantValue,
    feeAtomic: feeValue,
    totalAtomic: total,
    priceJpyc: formatAtomicJpyc(merchantValue),
    feeJpyc: formatAtomicJpyc(feeValue),
    totalJpyc: formatAtomicJpyc(total),
    network: accept.network,
    asset: accept.asset,
    description: undefined,
  };
}

export function validateAcceptForPayment(rawAccept, requestUrl) {
  const reasons = [];
  let accept = null;
  let summary = null;

  try {
    accept = normalizePaymentRequirements(rawAccept);
    summary = summarizeAccept(accept);
  } catch (error) {
    reasons.push(reasonFromNormalizeError(error));
  }

  if (accept !== null && !SUPPORTED_NETWORKS.has(accept.network)) {
    reasons.push(REASONS.unsupportedNetwork);
  }
  addAssetReasons(reasons, rawAccept, accept);
  addResourceReason(reasons, rawAccept, requestUrl);

  return {
    ok: reasons.length === 0,
    reasons: unique(reasons),
    accept,
    summary,
  };
}

// catalog trust の掲載 accept (discovery = OpenPay サーバー権威) とライブ accept が、金銭に効く
// 全フィールド (asset/有効期限/forwarder/受取先/各金額/commit) まで一致するかを照合する。第三者ドメインが
// 掲載時と別の forwarder/asset を bait-and-switch して buyer に攻撃者宛の署名を作らせる P0 を塞ぐ。
// どちらかが正規化不能なら不一致 (fail-close)。
function catalogAcceptConsistent(liveRawAccept, listedRawAccept) {
  try {
    const a = normalizePaymentRequirements(liveRawAccept);
    const b = normalizePaymentRequirements(listedRawAccept);
    return (
      a.network === b.network &&
      a.asset === b.asset &&
      a.maxTimeoutSeconds === b.maxTimeoutSeconds &&
      a.extra.openpay.forwarder === b.extra.openpay.forwarder &&
      a.extra.openpay.merchant === b.extra.openpay.merchant &&
      a.extra.openpay.merchantValue === b.extra.openpay.merchantValue &&
      a.extra.openpay.feeReceiver === b.extra.openpay.feeReceiver &&
      a.extra.openpay.feeValue === b.extra.openpay.feeValue &&
      a.extra.openpay.commitVersion === b.extra.openpay.commitVersion
    );
  } catch {
    return false;
  }
}

const CATALOG_PATTERN_KEYS = ['idLength', 'idPrefix', 'origin', 'prefix', 'resource'];

// One entry of `catalogListings.patterns`, checked again at the point of use: the public primitives
// accept a hand-built Map, so nothing built elsewhere is taken on trust here. An entry is usable
// only when it has exactly the known fields (an unknown field may narrow the rule, and dropping it
// would trust more URLs than its author meant), its rule is well formed, and its own listing URL
// (`resource`) is itself a URL the rule covers.
function checkedCatalogPattern(entry) {
  if (!isObject(entry) || Array.isArray(entry)) return null;
  const keys = Object.keys(entry).sort();
  if (
    keys.length !== CATALOG_PATTERN_KEYS.length ||
    keys.some((key, index) => key !== CATALOG_PATTERN_KEYS[index])
  ) {
    return null;
  }
  if (typeof entry.origin !== 'string' || typeof entry.resource !== 'string') {
    return null;
  }
  const rule = parsePathRule({
    prefix: entry.prefix,
    idPrefix: entry.idPrefix,
    idLength: entry.idLength,
  });
  if (rule === null) return null;
  const pattern = { origin: entry.origin, ...rule };
  let parsedResource;
  try {
    parsedResource = new URL(entry.resource);
  } catch {
    return null;
  }
  if (!matchPathRule(entry.resource, parsedResource, pattern)) return null;
  return { pattern, resource: entry.resource };
}

// Whether the listing behind a rule can be paid at all: its accept passes the same validation a
// live accept must pass for the listing's own URL, names that URL character for character, uses a
// forwarder built into this SDK (a rule never admits another one), asks for no longer an
// authorization than this SDK ever signs (the absolute limit, not the buyer's own, lower one:
// that one is a budget and is reported after the quote like the other budgets), and names a total
// that an authorization can carry (a uint256). A URL inside the rule of a listing that fails this
// could only be refused after the seller had been contacted, so it is refused before.
const MAX_UINT256 = 2n ** 256n - 1n;
function patternListingUsable(listedAccept, resource) {
  const validation = validateAcceptForPayment(listedAccept, resource);
  if (!validation.ok || listedAccept.resource !== resource) return false;
  const { openpay } = validation.accept.extra;
  return (
    openpay.forwarder === SUPPORTED_JPYC_FORWARDERS[validation.accept.network] &&
    validation.accept.maxTimeoutSeconds <= MAX_SUPPORTED_TIMEOUT_SECONDS &&
    openpay.merchantValue + openpay.feeValue <= MAX_UINT256
  );
}

// The Map key a rule entry's `resource` stands for, or the string itself when it is no URL.
function patternResourceKey(resource) {
  try {
    return new URL(resource).toString();
  } catch {
    return resource;
  }
}

// The single place that decides which catalog listing, if any, covers a URL. Both the pre-fetch
// admission (executor `targetAccess`) and the pre-sign guard (`evaluatePaymentGuards`) call it, so
// the two cannot disagree. `parsedUrl` must be `new URL(rawUrl)`.
//   1. Catalog trust off, or no catalog: null.
//   2. The URL is a listing's exact URL: { accept, via: 'exact' }. Rules are not consulted.
//   3. With `allowPattern`, unless `config.catalogPatternTrust === false`: the URL fits exactly one
//      path rule whose listing is still in the Map: { accept, via: 'pattern' }, with the accept the
//      Map holds for that listing now. A rule whose listing was removed from the Map (`delete`,
//      `clear`, a filtered copy that kept `patterns`) no longer exists.
//   4. Otherwise null, also when two or more rules fit (an ambiguous URL is treated as unlisted)
//      and when the one listing's accept is not payable as it stands.
export function findCatalogListing(
  rawUrl,
  parsedUrl,
  config,
  catalogListings,
  { allowPattern = false } = {},
) {
  if (!config?.catalogTrust || !(catalogListings instanceof Map)) return null;
  if (!(parsedUrl instanceof URL)) return null;
  const exact = catalogListings.get(parsedUrl.toString());
  if (exact !== undefined) return { accept: exact, via: 'exact' };
  if (!allowPattern || config.catalogPatternTrust === false) return null;
  const patterns = catalogListings.patterns;
  if (!Array.isArray(patterns) || patterns.length > MAX_CATALOG_PATTERNS) {
    return null;
  }
  // A listing URL named by two rule entries has no rule: each entry would borrow the one accept
  // the Map holds for that URL. (resolveCatalogListings never builds such a Map; a hand-built or
  // merged one can.) Every entry that names the URL counts, also one that is itself unusable
  // (an unknown field, a malformed rule, another spelling of the URL): which of the two was meant
  // for the accept in the Map cannot be told from here.
  const checkedEntries = [];
  const timesNamed = new Map();
  for (const entry of patterns) {
    if (isObject(entry) && typeof entry.resource === 'string') {
      const key = patternResourceKey(entry.resource);
      timesNamed.set(key, (timesNamed.get(key) ?? 0) + 1);
    }
    const checked = checkedCatalogPattern(entry);
    if (checked !== null) checkedEntries.push(checked);
  }
  let matched = null;
  for (const checked of checkedEntries) {
    if (
      timesNamed.get(checked.resource) !== 1 ||
      !matchPathRule(rawUrl, parsedUrl, checked.pattern)
    ) {
      continue;
    }
    const accept = catalogListings.get(checked.resource);
    if (accept === undefined) continue;
    if (matched !== null) return null;
    matched = { accept, resource: checked.resource };
  }
  if (matched === null || !patternListingUsable(matched.accept, matched.resource)) {
    return null;
  }
  return { accept: matched.accept, via: 'pattern' };
}

function parseMaxTotalArg(value, reasons) {
  if (value === undefined || value === null) {
    reasons.push(REASONS.maxTotalRequired);
    return null;
  }
  try {
    return parseJpycToAtomic(value, 'maxTotalJpyc');
  } catch {
    reasons.push(REASONS.maxTotalInvalid);
    return null;
  }
}

export function evaluatePaymentGuards({
  url,
  accept,
  config,
  sessionSpentAtomic = 0n,
  dailySpentAtomic = null,
  maxTotalJpyc,
  requireMaxTotal = false,
  requirePrivateKey = false,
  requireSigner = false,
  signerAvailable = false,
  // Map<string, rawAccept> | null。カタログ信頼用に呼び出し側が解決した「掲載 URL → 掲載 accept
  // (OpenPay サーバー生成の権威値)」。URL 一致で支払いを許可し、accept を bait-and-switch 照合に使う。
  // resolveCatalogListings が返す Map には、審査済みの掲載の型 (path rule) が `patterns` として付く。
  catalogListings = null,
}) {
  const reasons = [];
  const maxDailyAtomic = config.maxDailyAtomic ?? null;
  const configuredMaxTimeoutSeconds =
    config.maxTimeoutSeconds ?? DEFAULT_MAX_TIMEOUT_SECONDS;
  // 公開 primitive では config を手組みできるため、parser を迂回した不正な上限値が
  // authorization の絶対上限を広げる波及を断ち、無効値は 0 扱いで fail-close する。
  const maxTimeoutSeconds =
    Number.isSafeInteger(configuredMaxTimeoutSeconds) &&
    configuredMaxTimeoutSeconds > 0
      ? Math.min(
          configuredMaxTimeoutSeconds,
          MAX_SUPPORTED_TIMEOUT_SECONDS,
        )
      : 0;
  const parsedUrl = parseHttpUrl(url, 'url');
  // 'exact' | 'pattern' | null。ALLOWED_HOSTS ではなくカタログ信頼で通した URL にだけ入る。
  let catalogMatch = null;
  // 未知の forwarder を許してよいのは、掲載の URL そのもの (完全一致) の accept と一致したときだけ。
  let exactListingAcceptMatches = false;
  if (parsedUrl === null) {
    reasons.push(REASONS.invalidUrl);
  } else {
    const hostAllowed = config.allowedHosts.includes(parsedUrl.hostname.toLowerCase());
    // catalog admission は完全一致が先。query-free 掲載を任意 query へ広げると、GET 副作用を持つ
    // 未掲載の URL へ buyer を到達させる波及が残るので、それは今もしない。完全一致で見つからず、
    // ALLOWED_HOSTS のホストでもない URL に限り、OpenPay が審査した掲載の型 (固定のパス + 固定長の
    // ID 1 つ・query なし) にちょうど 1 つ合えば、その掲載の accept を使う (findCatalogListing)。
    const listing = findCatalogListing(url, parsedUrl, config, catalogListings, {
      allowPattern: !hostAllowed,
    });
    const catalogListed = listing !== null;
    const catalogAcceptMatches =
      catalogListed && catalogAcceptConsistent(accept, listing.accept);
    exactListingAcceptMatches = catalogAcceptMatches && listing.via === 'exact';
    if (!hostAllowed && !catalogListed) {
      reasons.push(REASONS.hostNotAllowed);
    } else if (!hostAllowed && catalogListed) {
      catalogMatch = listing.via;
      // ALLOWED_HOSTS 直 (open-pay.jp) はサーバー権威ゆえ照合不要。catalog trust 経由 (第三者
      // ドメイン) でのみ、ライブ accept が掲載 accept と金銭フィールドまで一致するか照合する。
      if (!catalogAcceptMatches) {
        reasons.push(REASONS.catalogAcceptMismatch);
      }
      // 型で通した URL は掲載の URL そのものではないので、ライブの resource が要求 URL と 1 文字も
      // 違わないことを求める。下の addResourceReason は fragment と空の `?` を区別せず、facilitator の
      // 予約は resource を文字列で比べるため、ここで食い違いを残すと別の URL の支払いに化けうる。
      if (
        listing.via === 'pattern' &&
        !(isObject(accept) && accept.resource === url)
      ) {
        reasons.push(REASONS.resourceMismatch);
      }
    }
  }

  const acceptValidation = validateAcceptForPayment(accept, url);
  reasons.push(...acceptValidation.reasons);
  if (acceptValidation.accept !== null) {
    const knownForwarder =
      SUPPORTED_JPYC_FORWARDERS[acceptValidation.accept.network];
    // 型の一致は forwarder の信頼を広げない: 既知の forwarder 以外は、完全一致の掲載と照合できた
    // ときだけ許す。
    if (
      acceptValidation.accept.extra.openpay.forwarder !== knownForwarder &&
      !exactListingAcceptMatches
    ) {
      reasons.push(REASONS.invalidOpenpayForwarder);
    }
  }

  let maxTotalAtomic = null;
  if (requireMaxTotal) {
    maxTotalAtomic = parseMaxTotalArg(maxTotalJpyc, reasons);
    if (maxTotalAtomic !== null && maxTotalAtomic > config.maxPerCallAtomic) {
      reasons.push(REASONS.maxTotalAbovePerCallLimit);
    }
  }

  if (acceptValidation.summary !== null) {
    const total = acceptValidation.summary.totalAtomic;
    if (maxTotalAtomic !== null && total > maxTotalAtomic) {
      reasons.push(REASONS.totalExceedsMaxTotal);
    }
    if (!requireMaxTotal && total > config.maxPerCallAtomic) {
      reasons.push(REASONS.perCallLimitExceeded);
    }
    if (sessionSpentAtomic + total > config.maxSessionAtomic) {
      reasons.push(REASONS.sessionLimitExceeded);
    }
    if (
      maxDailyAtomic !== null &&
      dailySpentAtomic !== null &&
      dailySpentAtomic + total > maxDailyAtomic
    ) {
      reasons.push(REASONS.dailyLimitExceeded);
    }
  }

  if (
    acceptValidation.accept !== null &&
    acceptValidation.accept.maxTimeoutSeconds > maxTimeoutSeconds
  ) {
    reasons.push(REASONS.timeoutTooLong);
  }

  if (maxDailyAtomic !== null && dailySpentAtomic === null) {
    reasons.push(REASONS.dailySpendUnavailable);
  }

  if (requirePrivateKey || requireSigner) {
    if (config.signerMode === SIGNER_MODES.steward) {
      if (!signerAvailable) reasons.push(REASONS.stewardSignerUnconfigured);
    } else if (config.signerMode === SIGNER_MODES.keystore) {
      if (!signerAvailable) reasons.push(REASONS.walletNotInitialized);
    } else if (config.buyerPrivateKey === null) {
      reasons.push(REASONS.buyerPrivateKeyMissing);
    }
  }

  return {
    ok: reasons.length === 0,
    reasons: unique(reasons),
    accept: acceptValidation.accept,
    summary: acceptValidation.summary,
    ...(catalogMatch === null ? {} : { catalogMatch }),
  };
}

export function redactSensitiveText(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[redacted_private_key]');
    }
  }
  return out
    .replace(/\b0x[0-9a-fA-F]{130}\b/g, '[redacted_signature]')
    // 32 バイトの hex は秘密鍵と同じ形だが、取引ハッシュや nonce でもあり得る。「鍵が漏れた」と
    // 誤解させないラベルにする (既知の秘密の置換は上の [redacted_private_key] のまま)。
    .replace(/\b0x[0-9a-fA-F]{64}\b/g, '[redacted_32byte_hex]');
}

export function safeErrorMessage(error, config = {}) {
  const message = error instanceof Error ? error.message : String(error);
  return redactSensitiveText(message, [
    config.buyerPrivateKey,
    config.stewardApiKey,
    config.stewardSignerSecret,
  ]);
}
