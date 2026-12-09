import {
  DEFAULT_PAYMENT_FETCH_TIMEOUT_MS,
  fetchPaymentTarget,
} from './network.mjs';
import {
  MAX_CATALOG_PATTERNS,
  matchPathRule,
  parsePathRule,
} from './pathRule.mjs';

export const CATALOG_CACHE_MS = 5 * 60_000;

function isObject(value) {
  return typeof value === 'object' && value !== null;
}

async function readJson(response) {
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// The path rule of one catalog item, bound to the origin of the item's own URL and to that URL
// (`resource`, the key of the item in the returned Map). The entry carries no accept: the terms are
// read from the Map when the rule is used, so a listing removed from the Map takes its rule with it.
// Returns null when the item has no usable rule: the rule is malformed, or the item's own URL is
// not itself a URL the rule covers (which also requires that URL to be a canonical https URL
// without port, query or fragment, on an origin a rule may be bound to). The item then stays an
// exact-URL listing only.
function catalogPattern(item, parsedResource) {
  if (item.pathRule === undefined) return null;
  const rule = parsePathRule(item.pathRule);
  if (rule === null) return null;
  const pattern = Object.freeze({
    origin: parsedResource.origin,
    prefix: rule.prefix,
    idPrefix: rule.idPrefix,
    idLength: rule.idLength,
    resource: item.resource,
  });
  return matchPathRule(item.resource, parsedResource, pattern) ? pattern : null;
}

export function createCatalogCache() {
  return { listings: null, cachedAt: 0 };
}

export async function resolveCatalogListings({
  config,
  fetchImpl = fetch,
  lookup,
  requestTimeoutMs = DEFAULT_PAYMENT_FETCH_TIMEOUT_MS,
  now = Date.now,
  cache = createCatalogCache(),
}) {
  if (!config.catalogTrust) return null;
  if (
    cache.listings !== null &&
    now() - cache.cachedAt < CATALOG_CACHE_MS
  ) {
    return cache.listings;
  }

  try {
    const response = await fetchPaymentTarget(config.discoveryUrl, {
      fetchImpl,
      lookup,
      timeoutMs: requestTimeoutMs,
      headers: { accept: 'application/json' },
    });
    const body = await readJson(response);
    if (!response.ok || !isObject(body) || !Array.isArray(body.items)) {
      return null;
    }
    const listings = new Map();
    let patterns = [];
    // How many catalog items name each URL (by Map key). A rule is bound to its listing by that
    // key alone, so a URL the catalog lists twice cannot carry one: the Map keeps the terms of the
    // later item, and the rule of one item would be paid on the terms of the other.
    const timesListed = new Map();
    for (const item of body.items) {
      if (!isObject(item) || typeof item.resource !== 'string') continue;
      let parsedResource;
      try {
        parsedResource = new URL(item.resource);
      } catch {
        // One malformed catalog entry must not hide otherwise valid listings.
        continue;
      }
      const key = parsedResource.toString();
      // Counted before the accepts check: an item that cannot be paid still names the URL.
      timesListed.set(key, (timesListed.get(key) ?? 0) + 1);
      if (Array.isArray(item.accepts) && item.accepts.length > 0) {
        // Exact-URL listings are as before: a later item with the same URL replaces the earlier.
        listings.set(key, item.accepts[0]);
        const pattern = catalogPattern(item, parsedResource);
        if (pattern !== null) patterns.push(pattern);
      }
    }
    // A rule entry's `resource` is its listing's Map key (a rule only exists for a URL already in
    // canonical form), so this drops every rule of a URL that appears more than once.
    patterns = patterns.filter((pattern) => timesListed.get(pattern.resource) === 1);
    // More rules than this client checks for overlap: trust none of them rather than a subset.
    // Counted after the step above, so a duplicated URL costs only its own rule.
    // Exact-URL listings are unaffected.
    if (patterns.length > MAX_CATALOG_PATTERNS) patterns = [];
    // The return value stays a Map of exact URL → accept. The rules ride along as a read-only,
    // non-enumerable property so that code which copies or compares the Map sees no new entry.
    Object.defineProperty(listings, 'patterns', {
      value: Object.freeze(patterns),
      enumerable: false,
    });
    cache.listings = listings;
    cache.cachedAt = now();
    return listings;
  } catch {
    // A discovery outage must not expand trust beyond the explicit host allowlist.
    return null;
  }
}

export function createCatalogResolver({
  config,
  fetchImpl = fetch,
  lookup,
  requestTimeoutMs = DEFAULT_PAYMENT_FETCH_TIMEOUT_MS,
  now = Date.now,
}) {
  const cache = createCatalogCache();
  return () =>
    resolveCatalogListings({
      config,
      fetchImpl,
      lookup,
      requestTimeoutMs,
      now,
      cache,
    });
}
