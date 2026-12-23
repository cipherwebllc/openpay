import {
  buildTypedDataFromPaymentRequirements,
  createAuthorization,
  decodePaymentResponse,
  encodePaymentPayload,
  paymentPayloadFor,
} from './payment.mjs';
import {
  evaluatePaymentGuards,
  findCatalogListing,
  REASONS,
  recordSuccessfulPayment,
  safeErrorMessage,
} from './guards.mjs';
import {
  DEFAULT_PAYMENT_FETCH_TIMEOUT_MS,
  fetchPaymentTarget,
  parseSafePaymentUrl,
} from './network.mjs';
import { verifyBoundPaymentResponse } from './receipt.mjs';

const sessionReservations = new WeakMap();
// session -> authorization nonce -> { key, validBefore, sent } of a payment that left this
// process without the purchased content coming back. Its authorization can settle until
// validBefore, so a second pay() for the same URL (key) could charge the buyer twice. Kept per
// payment: content returned by a forced retry says nothing about the payment before it. In memory,
// like the session itself.
const sessionUnresolved = new WeakMap();
// session -> the last queued pay(). Per session, not per executor: executors that share a session
// share its limits and its unresolved payments, so each must see how the one before it ended.
const sessionPayChains = new WeakMap();

// Seller responses are read with a byte cap so a listed seller cannot fill the buyer's process
// memory: the 15-second request timeout alone still lets a fast link deliver hundreds of MB.
// Responses read before anything is signed (the 402 challenge) are small JSON documents.
export const MAX_CHALLENGE_BODY_BYTES = 256 * 1024;
// The response to the X-PAYMENT request is the purchased content, so its cap is larger and
// callers can change it with `maxPaidBodyBytes`.
export const DEFAULT_MAX_PAID_BODY_BYTES = 16 * 1024 * 1024;

const BODY_TOO_LARGE = Symbol('body_too_large');

function isObject(value) {
  return typeof value === 'object' && value !== null;
}

function parseJsonText(text) {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// Returns the decoded text, or BODY_TOO_LARGE after cancelling the stream at the first chunk that
// crosses maxBytes. Bytes are counted from the stream itself; Content-Length may be absent or wrong.
async function readTextCapped(response, maxBytes) {
  const stream = response.body;
  if (typeof stream?.getReader !== 'function') {
    // A custom fetchImpl may hand back a body that is not a WHATWG stream (node-fetch's Node
    // stream, or an object with only text()). That transport is the caller's trusted boundary
    // (README), so it is read as before and only the size verdict is applied to it.
    const text = await response.text();
    return Buffer.byteLength(text, 'utf8') > maxBytes ? BODY_TOO_LARGE : text;
  }
  const reader = stream.getReader();
  // UTF-8 with invalid bytes replaced and one leading BOM removed, as the Fetch spec's text()
  // decodes. (undici's text() also drops a second leading BOM; that edge is not reproduced.)
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // With the default transport, cancel destroys the Node response behind nodeResponseBody and
      // with it the unfinished connection, so nothing past the cap is buffered. Not awaited, and
      // any outcome ignored: after X-PAYMENT a custom transport whose cancel throws, returns a
      // non-promise, rejects or never settles must not turn the paid_body_too_large result
      // (receipt, nonce) into a throw or a hang.
      Promise.resolve().then(() => reader.cancel()).catch(() => {});
      return BODY_TOO_LARGE;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

// Only a 402 body is ever used. Any other status already yields expected_402_with_accepts, so its
// body is dropped unread: its size must not change that result. Not awaited, and any outcome
// ignored, so a custom transport whose cancel throws, returns a non-promise, rejects or never
// settles cannot replace or delay the result.
function discardBody(response) {
  const stream = response.body;
  if (typeof stream?.cancel === 'function') {
    Promise.resolve().then(() => stream.cancel()).catch(() => {});
  }
}

async function readChallengeJson(response) {
  const text = await readTextCapped(response, MAX_CHALLENGE_BODY_BYTES);
  // Nothing has been signed when the challenge is read, so refusing it costs the buyer nothing.
  if (text === BODY_TOO_LARGE) {
    throw new Error('payment_target_response_too_large');
  }
  return parseJsonText(text);
}

function firstAccept(body) {
  if (!isObject(body) || !Array.isArray(body.accepts) || body.accepts.length === 0) {
    return null;
  }
  return body.accepts[0];
}

// How the catalog admitted the URL: 'exact' (a listing's own URL) or 'pattern' (a reviewed
// listing's path rule). Absent when the host is in ALLOWED_HOSTS or nothing admitted the URL.
function catalogMatchField(guard) {
  return guard.catalogMatch === 'exact' || guard.catalogMatch === 'pattern'
    ? { catalogMatch: guard.catalogMatch }
    : {};
}

// A refusal after the target was fetched reports how the catalog admitted the URL for that fetch,
// whatever the guard that refuses finds by then (the listing may have been removed, or an exact
// listing for the URL added, in between): the seller has been contacted that way.
function withAccessMatch(guard, access) {
  return access.catalogMatch === null
    ? guard
    : { ...guard, catalogMatch: access.catalogMatch };
}

function quoteShape(url, status, guard) {
  return {
    url,
    status,
    ok: guard.ok,
    reasons: guard.reasons,
    priceJpyc: guard.summary?.priceJpyc ?? null,
    feeJpyc: guard.summary?.feeJpyc ?? null,
    totalJpyc: guard.summary?.totalJpyc ?? null,
    network: guard.summary?.network ?? null,
    asset: guard.summary?.asset ?? null,
    description: undefined,
    ...catalogMatchField(guard),
  };
}

function rejectedQuote(url, status, guard, reason) {
  return quoteShape(url, status, {
    ...guard,
    ok: false,
    reasons: [...new Set([...guard.reasons, reason])],
  });
}

// Checked on entry: a wrong value found after the payment was sent could no longer stop anything.
function readSignal(signal) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new Error('signal must be an AbortSignal');
  }
  return signal;
}

function sanitizedError(error, config) {
  return new Error(safeErrorMessage(error, config));
}

function reservationLedger(session) {
  let ledger = sessionReservations.get(session);
  if (ledger === undefined) {
    ledger = new Map();
    sessionReservations.set(session, ledger);
  }
  return ledger;
}

function sessionPendingAtomic(session) {
  let total = 0n;
  for (const reservation of reservationLedger(session).values()) {
    total += reservation.amountAtomic;
  }
  return total;
}

function reserveSession(session, reservation, maxSessionAtomic) {
  const ledger = reservationLedger(session);
  const existing = ledger.get(reservation.id);
  if (existing !== undefined) {
    return (
      existing.amountAtomic === reservation.amountAtomic &&
      existing.validBefore === reservation.validBefore
    );
  }
  if (
    session.spentAtomic +
      sessionPendingAtomic(session) +
      reservation.amountAtomic >
    maxSessionAtomic
  ) {
    return false;
  }
  ledger.set(reservation.id, reservation);
  return true;
}

function cancelUnsentSessionReservation(session, id) {
  reservationLedger(session).delete(id);
}

function unresolvedPayments(session) {
  let payments = sessionUnresolved.get(session);
  if (payments === undefined) {
    payments = new Map();
    sessionUnresolved.set(session, payments);
  }
  return payments;
}

// The fragment never reaches the seller and an empty query means none: neither makes a different
// resource.
function unresolvedKey(parsedUrl) {
  const target = new URL(parsedUrl.href);
  target.hash = '';
  if (target.search === '') target.search = '';
  return target.href;
}

// The live payment that expires last, or null. Expired ones stay in the map: another call may have
// been made earlier, or read another clock, and still need them. There is one per payment whose
// content did not come back, so the map stays small.
function findUnresolvedPayment(session, key, nowSeconds) {
  let latest = null;
  for (const payment of unresolvedPayments(session).values()) {
    if (
      payment.key === key &&
      BigInt(payment.validBefore) > BigInt(nowSeconds) &&
      (latest === null ||
        BigInt(payment.validBefore) > BigInt(latest.validBefore))
    ) {
      latest = payment;
    }
  }
  return latest;
}

function unresolvedQuote(url, { sent }) {
  return {
    ...quoteShape(url, 0, {
      ok: false,
      reasons: [REASONS.previousPaymentUnresolved],
      summary: null,
    }),
    ...sent,
  };
}

function confirmSessionReservation(session, id, amountAtomic) {
  recordSuccessfulPayment(session, amountAtomic);
  reservationLedger(session).delete(id);
}

function utcDate(value) {
  const instant = value instanceof Date ? value : new Date(value);
  const timestamp = instant.getTime();
  if (!Number.isFinite(timestamp)) return null;
  return instant.toISOString().slice(0, 10);
}

// Settlement truth for one paid call. HTTP 200 only means the seller returned a body; it is not
// evidence that the facilitator settled on chain, and an LLM reading `status: 200` will assume it is.
//   'verified'            — a receipt header was present and the facilitator signature bound it to this payment
//   'unverified'          — a receipt header was present but unsigned, malformed, forged, or mismatched
//   'receipt_unavailable' — no receipt header, or the facilitator signer could not be resolved
export const SETTLEMENT = Object.freeze({
  verified: 'verified',
  unverified: 'unverified',
  unavailable: 'receipt_unavailable',
});

async function settlementOutcome(
  raw,
  reservation,
  normalizedAccept,
  resolveReceiptSigner,
) {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { receipt: null, settlement: SETTLEMENT.unavailable };
  }
  try {
    const decoded = decodePaymentResponse(raw);
    // A header that cannot be decoded is a seller claim we could not check, not an absent claim.
    if (decoded === null) {
      return { receipt: null, settlement: SETTLEMENT.unverified };
    }
    const expectedSigner = await resolveReceiptSigner();
    if (expectedSigner === null) {
      return { receipt: null, settlement: SETTLEMENT.unavailable };
    }
    const bound = await verifyBoundPaymentResponse(decoded, {
      expectedSigner,
      payer: reservation.payer,
      network: reservation.network,
      asset: reservation.asset,
      chainId: normalizedAccept.chainId,
      merchant: normalizedAccept.extra.openpay.merchant,
      merchantValue: normalizedAccept.extra.openpay.merchantValue,
      feeValue: normalizedAccept.extra.openpay.feeValue,
      nonce: reservation.id,
    });
    return bound
      ? { receipt: decoded, settlement: SETTLEMENT.verified }
      : { receipt: null, settlement: SETTLEMENT.unverified };
  } catch {
    // A seller-controlled receipt header must not erase an unlocked body and invite a duplicate payment.
    return { receipt: null, settlement: SETTLEMENT.unverified };
  }
}

export function createPaymentExecutor({
  config,
  session,
  signer = null,
  signerAddress = signer?.address ?? null,
  spendStore = null,
  fetchImpl = fetch,
  lookup,
  requestTimeoutMs = DEFAULT_PAYMENT_FETCH_TIMEOUT_MS,
  nowSec = () => Math.floor(Date.now() / 1000),
  now = () => new Date(),
  resolveCatalogListings = async () => null,
  resolveReceiptSigner = async () => null,
  maxPaidBodyBytes = DEFAULT_MAX_PAID_BODY_BYTES,
}) {
  if (!Number.isSafeInteger(maxPaidBodyBytes) || maxPaidBodyBytes <= 0) {
    throw new Error('maxPaidBodyBytes must be a positive integer');
  }
  const dailyLimitEnabled =
    config.maxDailyAtomic !== null && config.maxDailyAtomic !== undefined;
  if (dailyLimitEnabled && spendStore === null) {
    throw new Error(
      'spendStore is required when maxDailyAtomic is configured',
    );
  }

  function currentSessionExposure() {
    return session.spentAtomic + sessionPendingAtomic(session);
  }

  function currentDailyKey() {
    if (!dailyLimitEnabled || typeof signerAddress !== 'string') return null;
    const date = utcDate(now());
    return date === null
      ? null
      : `${signerAddress.toLowerCase()}:${date}`;
  }

  async function loadDailySpend() {
    const key = currentDailyKey();
    if (key === null) return { key: null, spentAtomic: null };
    try {
      const stored = await spendStore.load(key);
      if (typeof stored !== 'string' || !/^[0-9]+$/.test(stored)) {
        return { key, spentAtomic: null };
      }
      return { key, spentAtomic: BigInt(stored) };
    } catch {
      return { key, spentAtomic: null };
    }
  }

  async function reserveDailySpend(dailySpend, amountAtomic, reservation) {
    if (dailySpend.key === null || dailySpend.spentAtomic === null) {
      return { ok: false, reason: 'unavailable' };
    }
    if (typeof spendStore.reserve === 'function') {
      try {
        const result = await spendStore.reserve(
          dailySpend.key,
          amountAtomic.toString(),
          config.maxDailyAtomic.toString(),
          reservation,
        );
        if (
          !isObject(result) ||
          (result.ok !== true && result.ok !== false)
        ) {
          return { ok: false, reason: 'unavailable' };
        }
        if (result.ok === false) {
          return result.reason === 'limit_exceeded'
            ? result
            : { ok: false, reason: 'unavailable' };
        }
        if (
          typeof result.totalAtomic !== 'string' ||
          !/^[0-9]+$/.test(result.totalAtomic)
        ) {
          return { ok: false, reason: 'unavailable' };
        }
        const totalAtomic = BigInt(result.totalAtomic);
        if (
          totalAtomic < dailySpend.spentAtomic + amountAtomic ||
          totalAtomic > config.maxDailyAtomic
        ) {
          return { ok: false, reason: 'unavailable' };
        }
        return result;
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
    }

    // Legacy custom stores remain callable, but a write is verified before exposing the signature.
    try {
      const fresh = await spendStore.load(dailySpend.key);
      if (typeof fresh !== 'string' || !/^[0-9]+$/.test(fresh)) {
        return { ok: false, reason: 'unavailable' };
      }
      const next = BigInt(fresh) + amountAtomic;
      if (next > config.maxDailyAtomic) {
        return {
          ok: false,
          reason: 'limit_exceeded',
          totalAtomic: fresh,
        };
      }
      await spendStore.save(dailySpend.key, next.toString());
      const persisted = await spendStore.load(dailySpend.key);
      if (
        typeof persisted !== 'string' ||
        !/^[0-9]+$/.test(persisted) ||
        BigInt(persisted) < next
      ) {
        return { ok: false, reason: 'unavailable' };
      }
      return { ok: true, totalAtomic: persisted };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  async function confirmDailyReservation(id) {
    if (typeof spendStore?.confirm !== 'function') return;
    try {
      await spendStore.confirm(id);
    } catch {
      // Confirmation metadata is ancillary; its failure must not replace a completed unlock response.
    }
  }

  async function targetAccess(url) {
    const parsedUrl = parseSafePaymentUrl(url);
    if (parsedUrl === null) {
      return {
        ok: false,
        parsedUrl: null,
        catalogListings: null,
        catalogMatch: null,
        reasons: [REASONS.invalidUrl],
      };
    }
    const hostAllowed = config.allowedHosts.includes(
      parsedUrl.hostname.toLowerCase(),
    );
    let catalogListings = null;
    // 'exact' | 'pattern' when the catalog (not ALLOWED_HOSTS) is what admits the URL.
    let catalogMatch = null;
    if (!hostAllowed && config.catalogTrust) {
      catalogListings = await resolveCatalogListings();
      // The same function the pre-sign guard uses, still before any request to the target: a URL
      // that is neither a listing's exact URL nor inside exactly one reviewed path rule is never
      // fetched.
      catalogMatch =
        findCatalogListing(url, parsedUrl, config, catalogListings, {
          allowPattern: true,
        })?.via ?? null;
    }
    const reasons = [];
    if (!hostAllowed && catalogMatch === null) {
      reasons.push(REASONS.hostNotAllowed);
    }
    if (parsedUrl.protocol !== 'https:') {
      reasons.push(REASONS.unsupportedScheme);
    }
    return {
      ok: reasons.length === 0,
      parsedUrl,
      catalogListings,
      catalogMatch,
      reasons,
    };
  }

  function fetchTarget(url, headers, onSend) {
    return fetchPaymentTarget(url, {
      fetchImpl,
      headers,
      lookup,
      timeoutMs: requestTimeoutMs,
      onSend,
    });
  }

  async function withForwarderCatalogFallback(guardInput, catalogListings) {
    let guard = evaluatePaymentGuards({
      ...guardInput,
      catalogListings,
    });
    if (
      catalogListings === null &&
      config.catalogTrust &&
      guard.reasons.includes(REASONS.invalidOpenpayForwarder)
    ) {
      const resolved = await resolveCatalogListings();
      guard = evaluatePaymentGuards({
        ...guardInput,
        catalogListings: resolved,
      });
      return { guard, catalogListings: resolved };
    }
    return { guard, catalogListings };
  }

  async function quoteImpl(url) {
    if (typeof url !== 'string') throw new Error('url is required');
    const access = await targetAccess(url);
    if (!access.ok) {
      return quoteShape(url, 0, {
        ok: false,
        reasons: access.reasons,
        summary: null,
      });
    }
    const response = await fetchTarget(url, {
      accept: 'application/json',
    });
    if (response.status !== 402) {
      discardBody(response);
      return {
        url,
        status: response.status,
        ok: false,
        reasons: ['expected_402_with_accepts'],
        ...catalogMatchField(access),
      };
    }
    const body = await readChallengeJson(response);
    const accept = firstAccept(body);
    if (response.status !== 402 || accept === null) {
      return {
        url,
        status: response.status,
        ok: false,
        reasons: ['expected_402_with_accepts'],
        ...catalogMatchField(access),
      };
    }
    const dailySpend = dailyLimitEnabled ? await loadDailySpend() : null;
    const { guard } = await withForwarderCatalogFallback(
      {
        url,
        accept,
        config,
        sessionSpentAtomic: currentSessionExposure(),
        dailySpentAtomic: dailySpend?.spentAtomic ?? null,
      },
      access.catalogListings,
    );
    return quoteShape(url, response.status, withAccessMatch(guard, access));
  }

  async function quote(url) {
    try {
      return await quoteImpl(url);
    } catch (error) {
      throw sanitizedError(error, config);
    }
  }

  // `attempt.sent` is filled in when the signed request is handed to the transport, so pay() can
  // tell a failure after that point (the seller may hold the authorization) from one before it.
  async function payImpl(
    url,
    { maxTotalJpyc, retryUnresolved, signal, calledAt },
    attempt,
  ) {
    if (typeof url !== 'string') throw new Error('url is required');
    const parsedUrl = parseSafePaymentUrl(url);
    const paymentKey = parsedUrl === null ? null : unresolvedKey(parsedUrl);
    // Before the catalog is read: while it is unreachable the buyer still learns which payment to check.
    // Expired only when it was so at the time of the call and still is: neither the wait in the queue
    // nor a clock that was set back may end the refusal early.
    const cancelled = () => signal?.aborted === true;
    // Asked again up to the moment of sending: a caller can cancel at any time, and the cancel of an
    // earlier call whose content came back makes that payment unresolved again.
    const stopped = (status, guard) => {
      const unresolved =
        retryUnresolved === true
          ? null
          : findUnresolvedPayment(
              session,
              paymentKey,
              Math.min(calledAt, nowSec()),
            );
      if (unresolved !== null) return unresolvedQuote(url, unresolved);
      return cancelled()
        ? rejectedQuote(url, status, guard, REASONS.cancelledBeforePayment)
        : null;
    };
    const stoppedAtStart = stopped(0, { reasons: [], summary: null });
    if (stoppedAtStart !== null) return stoppedAtStart;
    const access = await targetAccess(url);
    if (!access.ok) {
      return quoteShape(url, 0, {
        ok: false,
        reasons: access.reasons,
        summary: null,
      });
    }
    const response = await fetchTarget(url, {
      accept: 'application/json',
    });
    if (response.status !== 402) {
      discardBody(response);
      return {
        url,
        status: response.status,
        ok: false,
        reasons: ['expected_402_with_accepts'],
        ...catalogMatchField(access),
      };
    }
    const body = await readChallengeJson(response);
    const accept = firstAccept(body);
    if (response.status !== 402 || accept === null) {
      return {
        url,
        status: response.status,
        ok: false,
        reasons: ['expected_402_with_accepts'],
        ...catalogMatchField(access),
      };
    }
    let dailySpend = dailyLimitEnabled ? await loadDailySpend() : null;
    const initialGuard = await withForwarderCatalogFallback(
      {
        url,
        accept,
        config,
        sessionSpentAtomic: currentSessionExposure(),
        dailySpentAtomic: dailySpend?.spentAtomic ?? null,
        maxTotalJpyc,
        requireMaxTotal: true,
        requireSigner: true,
        signerAvailable: signer !== null,
      },
      access.catalogListings,
    );
    let guard = initialGuard.guard;
    const catalogListings = initialGuard.catalogListings;
    if (!guard.ok) {
      return quoteShape(url, response.status, withAccessMatch(guard, access));
    }

    const stoppedBeforeSigning = stopped(
      response.status,
      withAccessMatch(guard, access),
    );
    if (stoppedBeforeSigning !== null) return stoppedBeforeSigning;

    const authorization = createAuthorization(
      signer.address,
      guard.accept.maxTimeoutSeconds,
      nowSec(),
    );
    const { accept: normalizedAccept, typedData } =
      buildTypedDataFromPaymentRequirements(accept, authorization);
    const signature = await signer.signTypedData(typedData);
    const paymentPayload = paymentPayloadFor(
      normalizedAccept,
      authorization,
      signature,
    );
    const reservation = {
      id: typedData.message.nonce,
      amountAtomic: guard.summary.totalAtomic,
      payer: typedData.message.from,
      network: normalizedAccept.network,
      asset: normalizedAccept.asset,
      validBefore: authorization.validBefore,
    };
    const validBefore = String(authorization.validBefore);
    // What the buyer needs to look this payment up on chain. Read before a custom spendStore is
    // handed the reservation object.
    const sent = {
      authorizationNonce: reservation.id,
      validBefore,
      payer: reservation.payer,
      network: reservation.network,
    };

    // Re-read all mutable counters after the last pre-sign await. A UTC rollover or
    // another process reservation must be visible before this authorization leaves.
    dailySpend = dailyLimitEnabled ? await loadDailySpend() : null;
    guard = evaluatePaymentGuards({
      url,
      accept,
      config,
      sessionSpentAtomic: currentSessionExposure(),
      dailySpentAtomic: dailySpend?.spentAtomic ?? null,
      maxTotalJpyc,
      requireMaxTotal: true,
      requireSigner: true,
      signerAvailable: signer !== null,
      catalogListings,
    });
    if (!guard.ok) {
      return quoteShape(url, response.status, withAccessMatch(guard, access));
    }

    if (
      dailyLimitEnabled &&
      (dailySpend?.key === null ||
        utcDate(Number(authorization.validBefore) * 1000) !==
          dailySpend.key.slice(-10))
    ) {
      return rejectedQuote(
        url,
        response.status,
        withAccessMatch(guard, access),
        REASONS.dailyAuthorizationCrossesUtcDay,
      );
    }

    // Before the reservations: the daily one cannot be taken back.
    const stoppedBeforeReserving = stopped(
      response.status,
      withAccessMatch(guard, access),
    );
    if (stoppedBeforeReserving !== null) return stoppedBeforeReserving;
    if (!reserveSession(session, reservation, config.maxSessionAtomic)) {
      return rejectedQuote(
        url,
        response.status,
        withAccessMatch(guard, access),
        REASONS.sessionLimitExceeded,
      );
    }
    if (dailyLimitEnabled) {
      const reserved = await reserveDailySpend(
        dailySpend,
        guard.summary.totalAtomic,
        reservation,
      );
      if (!reserved.ok) {
        // This signature has not crossed a process boundary, so only this unsent reservation is safe to release.
        cancelUnsentSessionReservation(session, reservation.id);
        return rejectedQuote(
          url,
          response.status,
          withAccessMatch(guard, access),
          reserved.reason === 'limit_exceeded'
            ? REASONS.dailyLimitExceeded
            : REASONS.dailySpendUnavailable,
        );
      }
    }

    // Last look before the signed authorization leaves this process, for a URL admitted by a
    // path rule. The daily reservation above awaits a store, and the catalog Map belongs to the
    // caller: a listing withdrawn (or changed) in that time must not be paid. This is the same
    // guard as above with the counters taken out, because this payment's own reservations are
    // already in them; every other input is unchanged, so it can only fail on the catalog.
    // A URL admitted as a listing's exact URL is sent as before.
    if (guard.catalogMatch === 'pattern') {
      const beforeSend = evaluatePaymentGuards({
        url,
        accept,
        config,
        sessionSpentAtomic: 0n,
        dailySpentAtomic: dailyLimitEnabled ? 0n : null,
        maxTotalJpyc,
        requireMaxTotal: true,
        requireSigner: true,
        signerAvailable: signer !== null,
        catalogListings,
      });
      if (!beforeSend.ok) {
        // The signature has not left this process, so the session reservation is released. The
        // daily store has no way to take a reservation back (its total only grows): that amount
        // stays counted against today's limit, which errs on the side of spending less.
        cancelUnsentSessionReservation(session, reservation.id);
        return quoteShape(
          url,
          response.status,
          withAccessMatch(beforeSend, access),
        );
      }
    }

    const payments = unresolvedPayments(session);
    const payment = { key: paymentKey, validBefore, sent };
    const stoppedNow = () =>
      stopped(response.status, withAccessMatch(guard, access));
    let stoppedAtSend = null;
    let unlocked;
    try {
      unlocked = await fetchTarget(
        url,
        {
          accept: 'application/json',
          'X-PAYMENT': encodePaymentPayload(paymentPayload),
        },
        // Not before: a request refused earlier (for example by the name lookup) gave the seller nothing.
        () => {
          // The last moment the payment can be stopped. Afterwards the request is not interrupted:
          // the seller could settle it all the same, and the outcome would be lost.
          stoppedAtSend = stoppedNow();
          if (stoppedAtSend !== null) throw new Error('payment_not_sent');
          attempt.sent = sent;
          payments.set(sent.authorizationNonce, payment);
        },
      );
    } catch (error) {
      // The request can also fail by itself before it is sent, while the caller cancels.
      if (attempt.sent === null) stoppedAtSend ??= stoppedNow();
      if (stoppedAtSend === null) throw error;
      // As for beforeSend above: the session amount is released, the daily one stays counted. Not by
      // reservation.id: a custom spendStore was handed that object.
      cancelUnsentSessionReservation(session, sent.authorizationNonce);
      return stoppedAtSend;
    }
    const unlockedText = await readTextCapped(unlocked, maxPaidBodyBytes);
    const unlockedBody =
      unlockedText === BODY_TOO_LARGE ? null : parseJsonText(unlockedText);
    const { status } = unlocked;
    const accepted = status >= 200 && status < 300;
    if (accepted) {
      confirmSessionReservation(
        session,
        reservation.id,
        guard.summary.totalAtomic,
      );
      if (dailyLimitEnabled) {
        await confirmDailyReservation(reservation.id);
      }
    }
    const delivered = accepted && unlockedText !== BODY_TOO_LARGE;
    const { receipt, settlement } = await settlementOutcome(
      unlocked.headers.get('x-payment-response'),
      reservation,
      normalizedAccept,
      resolveReceiptSigner,
    );
    if (unlockedText === BODY_TOO_LARGE) {
      // The authorization has already left this process, so an oversized body must not read as a
      // failed purchase: keep the settlement and the identifiers the buyer needs before paying again.
      return {
        status,
        body: null,
        receipt,
        settlement,
        error: 'paid_body_too_large',
        maxPaidBodyBytes,
        txHash: settlement === SETTLEMENT.verified ? receipt.transaction : null,
        ...sent,
        note: `The payment authorization was sent, but the seller's response exceeded maxPaidBodyBytes (${maxPaidBodyBytes}) and was discarded. Check settlement, txHash or the authorization nonce on chain before paying again.`,
        ...catalogMatchField(guard),
      };
    }
    const result = {
      status,
      body: unlockedBody,
      receipt,
      settlement,
      ...(delivered ? {} : sent),
      ...catalogMatchField(guard),
    };
    // Last: a failure above must not end the refusal while the caller has no content.
    // A caller that cancelled has dropped this result, so to it the payment is still unresolved. The
    // cancel may also come after pay() returned, while the caller passes the result on. No await in
    // between: an abort there would be seen neither by the check nor by the listener.
    if (delivered && !cancelled()) {
      signal?.addEventListener(
        'abort',
        () => payments.set(sent.authorizationNonce, payment),
        { once: true },
      );
      payments.delete(sent.authorizationNonce);
    }
    return result;
  }

  // Serialize the full read → sign → reserve → unlock → record path so concurrent calls cannot
  // observe the same pre-payment session total and exceed the cumulative cap.
  async function pay(url, options = {}) {
    // Fixed now, not when the queue reaches this call: the caller may reuse its options object, and an
    // earlier payment that was unresolved at the time of the call must not expire while it waits.
    let request;
    try {
      const { maxTotalJpyc, retryUnresolved, signal } = options;
      request = {
        maxTotalJpyc,
        retryUnresolved,
        signal: readSignal(signal),
        calledAt: nowSec(),
      };
    } catch (error) {
      throw sanitizedError(error, config);
    }
    const execute = async () => {
      const attempt = { sent: null };
      try {
        return await payImpl(url, request, attempt);
      } catch (error) {
        const safeError = sanitizedError(error, config);
        throw attempt.sent === null
          ? safeError
          : Object.assign(safeError, { paymentSent: true, ...attempt.sent });
      }
    };
    const previous = sessionPayChains.get(session) ?? Promise.resolve();
    const run = previous.then(execute);
    // A failed payment must not prevent later independent payments from entering the queue.
    sessionPayChains.set(
      session,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run;
  }

  return { quote, pay };
}
