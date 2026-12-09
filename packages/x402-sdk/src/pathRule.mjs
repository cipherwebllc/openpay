// A catalog listing may carry a "path rule": one fixed path followed by one identifier that has a
// fixed prefix and a fixed length, for sellers whose payment URL differs per job
// (`/api/v1/pay/web-diff-1/job_<22 characters>`). OpenPay adds a rule only to listings it has
// reviewed. A rule cannot express another host, a query string, or a variable part anywhere but the
// last path segment, and the identifier is at least 16 characters so that a short word (an action
// name such as `cancel`) can never stand in its place.
//
// Pure functions without imports: the OpenPay server keeps an implementation with the same results
// (lib/x402/reviewedPathRules.ts) and both are tested against one shared table.

// A catalog with more rules than this cannot be checked for overlap here, so the caller drops every
// rule and falls back to exact URL matching.
export const MAX_CATALOG_PATTERNS = 200;

const RULE_KEYS = ['idLength', 'idPrefix', 'prefix'];
const MAX_PREFIX_SEGMENTS = 15;
const SEGMENT = /^[A-Za-z0-9._~-]{1,64}$/;
const ID_PREFIX = /^[A-Za-z0-9_-]{0,16}$/;
const ID_BODY = /^[A-Za-z0-9_-]+$/;
const MIN_ID_LENGTH = 16;
const MAX_ID_LENGTH = 64;
// `https://` + a lower-case DNS name of two or more labels. The last label starts with a letter, so
// an IP literal (decimal or hexadecimal number labels, or brackets) cannot be written; a trailing
// dot, a port, a path, user info and upper-case or Unicode spellings do not fit either.
const ORIGIN =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_HOST_LENGTH = 253;

// True when `origin` is an origin a path rule may be bound to. The OpenPay server applies the same
// condition to the rules it publishes; a rule on any other origin (an IP address, `localhost`,
// `example.com.`) is not a rule, whichever catalog it came from.
export function isPathRuleOrigin(origin) {
  if (
    typeof origin !== 'string' ||
    origin.length - 'https://'.length > MAX_HOST_LENGTH ||
    !ORIGIN.test(origin)
  ) {
    return false;
  }
  try {
    // The string is already the form the URL parser gives back.
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
}

// Returns a frozen { prefix, idPrefix, idLength }, or null when the rule is not exactly that shape.
// A rule with a missing, mistyped or unknown field is refused whole: a field this version does not
// know may narrow the rule, and ignoring it would trust more URLs than the catalog meant.
export function parsePathRule(rule) {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) return null;
  const keys = Object.keys(rule).sort();
  if (
    keys.length !== RULE_KEYS.length ||
    keys.some((key, index) => key !== RULE_KEYS[index])
  ) {
    return null;
  }
  const { prefix, idPrefix, idLength } = rule;
  if (
    typeof prefix !== 'string' ||
    !prefix.startsWith('/') ||
    !prefix.endsWith('/')
  ) {
    return null;
  }
  const segments = prefix.slice(1, -1).split('/');
  if (
    segments.length > MAX_PREFIX_SEGMENTS ||
    segments.some(
      (segment) => !SEGMENT.test(segment) || segment === '.' || segment === '..',
    )
  ) {
    return null;
  }
  if (typeof idPrefix !== 'string' || !ID_PREFIX.test(idPrefix)) return null;
  if (
    !Number.isInteger(idLength) ||
    idLength < MIN_ID_LENGTH ||
    idLength > MAX_ID_LENGTH
  ) {
    return null;
  }
  return Object.freeze({ prefix, idPrefix, idLength });
}

// True only when rawUrl, exactly as written, is `pattern.origin + pattern.prefix + pattern.idPrefix`
// followed by `pattern.idLength` characters of [A-Za-z0-9_-]. `pattern` is a parsed rule plus the
// origin of its listing's own URL, which must satisfy `isPathRuleOrigin` (a rule on any other
// origin matches nothing). parsedUrl must be `new URL(rawUrl)`; the href comparison rejects
// anything else, and with it every spelling the URL parser would rewrite (an upper-case or Unicode
// host, `:443`, dot segments, backslashes, surrounding whitespace).
export function matchPathRule(rawUrl, parsedUrl, pattern) {
  if (typeof rawUrl !== 'string' || !(parsedUrl instanceof URL)) return false;
  if (typeof pattern !== 'object' || pattern === null) return false;
  const { origin, prefix, idPrefix, idLength } = pattern;
  if (
    typeof origin !== 'string' ||
    typeof prefix !== 'string' ||
    typeof idPrefix !== 'string' ||
    !Number.isInteger(idLength)
  ) {
    return false;
  }
  if (!isPathRuleOrigin(origin)) return false;
  if (parsedUrl.href !== rawUrl) return false;
  if (
    parsedUrl.protocol !== 'https:' ||
    parsedUrl.username !== '' ||
    parsedUrl.password !== '' ||
    parsedUrl.port !== '' ||
    parsedUrl.search !== '' ||
    parsedUrl.hash !== '' ||
    // `search` and `hash` are also empty for a bare trailing `?` or `#`.
    rawUrl.includes('?') ||
    rawUrl.includes('#')
  ) {
    return false;
  }
  if (parsedUrl.origin !== origin) return false;
  const path = parsedUrl.pathname;
  if (!path.startsWith(prefix)) return false;
  const id = path.slice(prefix.length);
  if (!id.startsWith(idPrefix) || id.length !== idPrefix.length + idLength) {
    return false;
  }
  return ID_BODY.test(id.slice(idPrefix.length));
}
