# Changelog

## 0.16.0 — 2026-12-30

**Behaviour change for sellers (`createJpycGate`, `createDualGate`):** when the outcome
of a settlement is not known, the gate no longer answers with a `402`. A `402` tells
the buyer to sign another payment, and the first one may already have been settled.

`settle()` and `handle()` now read OpenPay's reply in this order:

1. HTTP 202, or the reason `pending` or `settlement_pending`: a `503` with the error
   `settlement_pending`.
2. HTTP 200 with `success: true`: paid. No other reply counts as paid.
3. HTTP 200 with `success: false`, or any other 4xx: refused, a `402` as before. A 4xx
   whose body is not JSON used to throw, except for a relay `409`.
4. Anything else (no response, 5xx, unreadable JSON, a `success` that is not a boolean): a
   `503` with the error `settlement_unknown`.

- The `503` has no `accepts`. Its body is `{ x402Version, error, message, settlement:
  { status, network, transaction } }`; `transaction` is `null` unless OpenPay reported one.
- `settle()` no longer throws when the request to OpenPay fails or its reply is not JSON.
  It still throws when the USDC requirements, fetched again after a relay `409`, are
  unavailable or do not match your pins.
- Unchanged: `verify()`, what is sent to OpenPay, how long a payment is claimed, and
  everything for buyers.

Gate code that you pasted from OpenPay does not update itself. Copy it again from your
dashboard to get the same behaviour.

## 0.15.0 — 2026-12-23

- `pay(url, { maxTotalJpyc, signal })` accepts an `AbortSignal`, for callers that may
  stop waiting for a call. Aborted before the signed request is handed to the
  transport, nothing is paid: the call returns `ok: false` with `reasons: ['cancelled_before_payment']`
  (`REASONS.cancelledBeforePayment`) and the session amount is released; an amount
  already reserved in the daily store stays counted for that day.
- Aborted afterwards, the payment is not interrupted, but its result counts as not
  received: `pay()` for the same URL returns `previous_payment_unresolved` until the
  authorization expires. This also holds when the signal is aborted after `pay()`
  returned, so use a new signal for every call. A `pay()` for that URL that has started
  but not sent its request is stopped too.
- A `signal` that is not an `AbortSignal` is refused before any request.
- Unchanged when no signal is passed: what is signed and sent, the spend limits and the
  results. `previous_payment_unresolved` is now checked again before signing, before
  reserving and before sending.

## 0.14.0 — 2026-12-23

**Behaviour change, on by default:** after a payment was sent and the content did
not come back, `pay()` for the same URL on the same client is refused until that
authorization expires.

- The refusal is `ok: false` with `reasons: ['previous_payment_unresolved']` and
  the earlier payment's `authorizationNonce`, `validBefore`, `payer` and
  `network`, without a request to the seller. Pass `retryUnresolved: true` to pay
  again anyway, for that call only.
- An error thrown after the signed request was handed to the transport carries
  `paymentSent: true` and the same four fields. Its message is unchanged.
- A signed request answered with a status outside 200-299 returns the same four
  fields; `paid_body_too_large` now carries all four too. Code that recognised
  `paid_body_too_large` by the presence of `authorizationNonce` must use
  `'error' in result && result.error === 'paid_body_too_large'` instead, and code
  that recognised a refusal by the presence of `network` must use `'ok' in result`
  (`'ok' in result && 'network' in result` narrows to `GuardedQuote`).
- `pay()` calls are queued per session. Before, executors created with
  `createPaymentExecutor` that share a session ran at the same time. Do not await
  a `pay()` on the same session inside a callback of another one. The options of a
  queued call are the ones it was called with, and a call made before an earlier
  payment expired is refused even if it runs later.
- `fetchPaymentTarget` accepts `onSend`, called right before the request is handed
  to the transport.
- Unchanged: what is signed and sent, the spend limits, and the result of a
  payment whose content was returned.

## 0.13.0 — 2026-12-13

**Behaviour change, on by default:** the buyer now pays a URL that is not itself
in the catalog when it fits the path rule of a listing OpenPay has reviewed.
The OpenPay catalog carries no rule until OpenPay adds one, so nothing changes
until then. Set `catalogPatternTrust: false` (`CATALOG_PATTERN_TRUST=false`) to
keep exact URL matching only.

- Catalog items may carry `pathRule: { prefix, idPrefix, idLength }`. Such a
  listing also covers URLs on the origin of its own `resource` whose path is
  `prefix` followed by `idPrefix` and exactly `idLength` characters of
  `[A-Za-z0-9_-]` (https, canonical form, no port, query or fragment). This is
  for sellers whose payment URL differs per job. Only OpenPay can add a rule,
  after reviewing the listing.
- An exact URL match and a host in `allowedHosts` behave exactly as in 0.12.0.
  Rules are consulted only for a URL that is neither.
- The decision is still made before any request to the URL: a URL that fits no
  rule, or more than one rule, returns `host_not_allowed` and is not fetched.
  The same holds when the rule's listing could not be paid as it stands (its
  accept is malformed, names another URL or an unsupported asset, uses a
  forwarder outside `SUPPORTED_JPYC_FORWARDERS`, asks for an authorization
  longer than `MAX_SUPPORTED_TIMEOUT_SECONDS`, or names a total that does not
  fit a uint256).
- For a URL admitted by a rule, the live 402 must match the listing field by
  field as before (`catalog_accept_mismatch`), its `resource` must equal the
  requested URL character for character (`resource_mismatch`; the exact path
  keeps its existing comparison), and a forwarder outside
  `SUPPORTED_JPYC_FORWARDERS` is refused (`invalid_openpay_forwarder`) even when
  the listing names the same one.
- A rule that is malformed, has an unknown field, or does not cover its own
  listing's `resource` is ignored; the listing stays payable at its exact URL.
  So is a rule whose listing is not on a plain DNS host name: an IP address, a
  single label such as `localhost`, or a name with a trailing dot
  (`isPathRuleOrigin`). A catalog with more than 200 rules is read as having
  none; rules dropped because their URL is listed twice (next item) are not
  counted.
- A listing URL that the catalog names more than once has no rule: the Map
  keeps one accept per URL (the last item's, as before), so a rule from one
  item would be paid on the terms of another. Exact URL matching is unchanged.
- `quote()` results, and `pay()` results (including `paid_body_too_large`),
  carry `catalogMatch: 'exact' | 'pattern'` when the catalog, not
  `allowedHosts`, admitted the URL. This includes the
  `expected_402_with_accepts` result for a seller response that is not a usable
  402, such as the 404 of a job that does not exist. A refusal after the
  seller was contacted reports how the URL was admitted for that first
  request, whatever the catalog Map holds by then.
  `evaluatePaymentGuards` returns the same field.
- New exports: `parsePathRule`, `matchPathRule`, `isPathRuleOrigin`,
  `MAX_CATALOG_PATTERNS`, `findCatalogListing`,
  `DEFAULT_CATALOG_PATTERN_TRUST`. The Map returned by
  `resolveCatalogListings` / `createCatalogResolver` is still a Map of exact
  URL to accept; the rules are a read-only `patterns` property on it. A
  hand-built Map without `patterns` matches exact URLs only.
- Each entry of `patterns` names its listing's own URL (`resource`) and holds
  no accept. A rule is used only while that URL is still a key of the Map, with
  the accept stored there, so deleting a listing from the Map (or clearing it)
  also removes its rule. Entries that name the same URL are all ignored, also
  when only one of them is well formed.
- `pay()` checks a rule match once more immediately before the signed request
  is sent, after the daily-limit reservation: if the listing has left the Map
  or its terms have changed by then, nothing is sent and the session
  reservation is released. The amount stays counted against that day's limit
  (`SpendStore` has no way to take a reservation back).
- Types: `PathRule`, `PathPattern`, `CatalogPattern`, `CatalogListings`,
  `CatalogMatch`; `DiscoveryItem.pathRule`; `catalogPatternTrust` on the client
  options and `RuntimeConfig`.
- No dependency changes.

## 0.12.0 — 2026-12-06

- `createListingClient().register()` and `update()` now send `title` (the
  catalog heading) and `trigger` (when an agent should buy). Earlier versions
  dropped them, so a listing registered with the SDK had neither, and an
  `update()` cleared values that had been set in the web form.
- New `createListingClient().patch(id, changes)` changes only the fields you pass.
  It reads your current listing with `list()`, applies the changes and sends the
  whole listing, so fields you leave out keep their current values, including
  your JPYC `payTo` and `usdc.payTo`. `usdc` is merged field by field, so
  changing only `payTo` keeps `usdc.payTo` (pass both to move both). `null`
  clears an optional field, `usdc: null` removes the USDC face, `payTo: null`
  goes back to the signed-in wallet and `usdc: { payTo: null }` goes back to the
  JPYC recipient. Unknown fields, values of the wrong type, empty recipients and
  `null` for required fields throw before any request. An ID that is not among
  your active listings throws without sending a PATCH. An edit made by someone
  else between the read and the write is overwritten, recipients included.
- `update()` is unchanged: it replaces every editable field, so an optional
  field you leave out is cleared or reset to its default (without `payTo` the
  JPYC recipient goes back to the signed-in wallet). The README and types now
  say so.
- Types: `ListingInput` gains `title` and `trigger`, `ListingUsdcInput` gains
  `arc` (seller consent for USDC on Arc; `createDualGate` still serves Base
  only), `ListingRecord` gains `title`, `trigger`, `usdc.arc` and
  `pendingFirstVerification`, and `ListingChanges` and `ListingUsdcChanges` are
  new.
- The package description now says the SDK covers sellers too.
- No dependency changes.

## 0.11.1 — 2026-11-12

- Docs only. The 0.11.0 heading below now carries its release date (it said
  "unreleased" in the 0.11.0 tarball), and the Cloudflare R2 example README now
  says to install the published SDK, 0.11.0 or later, from the official npm
  registry (it still described an unpublished 0.8.0 artifact). The code is
  unchanged and there are no dependency changes.

## 0.11.0 — 2026-11-10

**Migration:** `DeliveryVerification.basis` gains a third value, `'seller'`, and
the delivery verifier now admits seller tickets by default. If your code switches
exhaustively on `basis` (TypeScript reports the new member), or treats a
successful verification as "this is a buyer or holder", add a `seller` branch or
deny when `basis === 'seller'`. Nothing else changes; this is a minor version
because of that contract change.

- `openpay-x402-sdk/delivery` accepts delivery tickets whose `basis` is `seller`.
  OpenPay issues them only to the product's own seller, from "Test delivery" in
  the seller dashboard, so the seller can check a protected delivery destination
  without buying the product. The ticket is otherwise the same: 60 seconds, the
  product and audience you configured, and the current revision (always 1 for a
  license). `DeliveryVerification.basis` is now `'purchase' | 'holder' | 'seller'`.
  A destination that should serve only buyers and holders can deny after
  verification when `basis === 'seller'`. Older SDKs keep rejecting these tickets.
- A seller test checks the current revision only. Buyers who bought an earlier
  revision still receive that revision, so keep its object mapped.
- No other changes and no dependency changes.

## 0.10.5 — 2026-10-30

- Read seller responses with a byte cap counted from the stream (not from
  `Content-Length`). Previously `quote()` and `pay()` read the whole response
  with `response.text()`, so a listed seller could make the buyer's process hold
  as much as the 15-second timeout let through.
- The 402 challenge may be at most 256 KiB (`MAX_CHALLENGE_BODY_BYTES`). A larger
  one is cancelled and `quote()` / `pay()` throw
  `payment_target_response_too_large` before anything is signed. A response with
  any other status is no longer read (its body is cancelled) and still returns
  `expected_402_with_accepts`, whatever its size.
- The response to the paid `X-PAYMENT` request may be at most 16 MiB by default
  (`DEFAULT_MAX_PAID_BODY_BYTES`, new option `maxPaidBodyBytes` on
  `createOpenPayClient` and `createPaymentExecutor`). Over that cap the stream is
  cancelled and `pay()` returns `error: 'paid_body_too_large'`, `body: null`, the
  usual `receipt` and `settlement`, `txHash` (verified receipts only) and
  `authorizationNonce` instead of throwing, because the payment may already have
  settled. Session and daily accounting are the same as for any other response.
- The default transport turns the Node.js response into the body stream itself
  instead of `Readable.toWeb`. On Node.js 22, cancelling an over-cap body through
  `Readable.toWeb` could raise an uncaught `Controller is already closed` error.
- Responses within the caps are returned exactly as before. No dependency changes.
- Docs and comments only: catalog listings are no longer called reviewed or
  verified. A listing means the URL passed OpenPay's automated probe at
  registration and its periodic re-checks; it does not prove that the seller
  controls the URL. What protects the payment is the `catalog_accept_mismatch`
  check and the money caps. No behavior change.

## 0.10.4 — 2026-10-22

- Raise `engines.node` from `>=20` to `>=22`. Node.js 20 reached end-of-life and
  does not receive security releases (for example the October 2026 release that
  fixes the Brotli decoder used when `fetch` decodes a `br` response). The code
  is unchanged.

## 0.10.3 — 2026-10-10

- Widen `isPrivatePaymentHost` / `parseSafePaymentUrl` to the same IANA
  special-purpose table the OpenPay server uses: NAT64 (`64:ff9b::/96`,
  `64:ff9b:1::/48`), 6to4 (`2002::/16`), Teredo (`2001::/32`), the deprecated
  6to4 relay (`192.88.99.0/24`), IPv4-translated (`::ffff:0:0:0/96`),
  documentation, benchmarking, IETF-assignment, discard-only, segment-routing,
  site-local and reserved ranges are now rejected before DNS, before a custom
  transport runs and at connect time. Mapped IPv4 is judged against the full
  IPv4 table. A `::` that stands for no group is treated as malformed (rejected).
  Public addresses next to each range stay allowed.
- `resolveLicense` accepts `productUrl: null` (the seller released their last
  @handle). The descriptor keeps the license identity, so gates keep working;
  only the store page link is absent. Any non-null `productUrl` is validated as
  before. `LicenseDescriptor.productUrl` is now `string | null`. 0.10.2 and
  earlier reject such a descriptor with `invalid_response`.
- No dependency changes.

## 0.10.2 — 2026-09-24

- Fix `createDualGate` USDC authorization reuse before settlement. Reuse JPYC's
  local claim manager for v1/v2 payments, keyed by pinned chain, asset, payer and
  nonce; share the USDC ledger across gate instances and endpoints in one process
  to reject duplicates before relay verification and upstream execution.
- Enforce the configured upstream plus settlement validity margin before USDC
  verify and again before granting upstream work. Reject unclaimable payloads.
  Release tentative claims on verify rejection/failure; retain claims after
  verification through upstream abandonment, settlement success, rejection and
  ambiguous settlement until authorization expiry. Margins remain specific to each
  calling gate. JPYC behavior/wire is unchanged.
- Clarify README/types: USDC claims are process-local, are lost on restart, and
  provide no coordination across processes/isolates. Holding after definitive
  settlement rejection is deliberate; retrying upstream requires a fresh nonce
  and signature. Claims do not reserve funds or guarantee settlement.
  No dependencies added.

## 0.10.1 — 2026-09-23

- Create spend-store directories with mode 0700, including compatibility saves,
  so an env-key user's spend directory can later hold an MCP keystore without
  failing its permission checks. Existing directories are never chmod-ed; inspect
  and manually repair legacy 0755 directories before switching to keystore mode.
  Mode 0700 also applies to newly created intermediate directories at custom
  spend-store paths; pre-existing shared/group directories keep their permissions.
- Preserve spend reservations, locks, accounting and wallet 0600/0700 checks.
  No dependencies added.

## 0.10.0 — 2026-09-23

- Breaking: seller gates require a trusted `resourceId` and `expectedRecipient`;
  dual gates also require `expectedUsdcRecipient`. Missing/invalid pins fail at
  construction. JPYC pins `extra.openpay.merchant`; USDC pins `payTo` in every
  advertised representation. Mismatches log and throw before payment advertising
  or processing, without a fallback to registry-supplied recipients.
- Fetch seller listings by exact ID using `/api/discovery/{resourceId}`, independent
  of duplicate URLs, catalog order or pagination. Cache only validated requirements
  and retain each payment's snapshot through verify/settle. USDC relay requests
  carry the snapshot for comparison of money fields against the current registry.
  On relay 409, discard the USDC cache and return freshly pinned terms without
  replaying payment. JPYC unavailability does not block USDC; trust failures use
  `SellerPinError` and still stop both rails.
- Update seller types, examples and generated snippets. Existing sellers must
  configure pins and redeploy the SDK/snippet; deploy the matching relay update
  first. No dependencies added.

## 0.9.0 — 2026-09-21

- Add explicit `keystore` signer mode and `wallet_not_initialized` guard reason. `createSigner` requires the caller to supply keystore keys via `createSignerFromOptions`; no env-key fallback.
- Redact any `0x` + 64-hex value in error text as `[redacted_32byte_hex]` (a key configured through the SDK is still replaced as `[redacted_private_key]`). The generic label is deliberate: the same shape is also a transaction hash or a nonce, and it must not read as "your key leaked". Signature redaction is unchanged. Update public types; existing env-key / Steward behavior is unchanged.

## 0.8.1

- Fix `openpay-x402-sdk/delivery` on Cloudflare Workers: the JWKS fetch called a
  detached `fetch`, which Workers reject with "Illegal invocation", so every ticket
  failed with `keys_unavailable`. Verified on a real Worker deployment (2026-09-10).
- Templates: send `Content-Disposition: attachment; filename="<object key>"` only on
  successful file responses. An error response carrying `attachment` made Chrome
  show ERR_INVALID_RESPONSE instead of the JSON body.

## 0.8.0

- Add the typed `openpay-x402-sdk/delivery` Web-API-only subpath: strict Ed25519
  delivery-ticket verification, request extraction, startup readiness and RFC 7638
  thumbprints. Preserve all root exports and dependencies.
- Bound JWKS fetches, enforce complete key-set validation, honor Age in a 300-second
  cache, share concurrent fetches, throttle unknown-kid refresh and reject stale
  trust. Supplied keys never fetch or automatically refresh.
- Add optional atomic replay consumption with fail-closed errors and final expiry
  rechecks; ship private R2/Durable Object and Node presigned-redirect templates.
- Cross-check shared fixtures and fresh server signatures, packed subpath imports,
  types, runtime capability failures, and template authorization boundaries.
- Document bearer/session-wallet semantics and the Node/Workers acceptance matrix.
  No dependencies added. Initial generation only: human review and real private R2
  deployment acceptance remain required before adoption; publication is separate.

## 0.7.1

- Add `resolveLicense({ product, origin?, fetch? })` for validated v1 product
  descriptors, HTTPS-only discovery, redirect rejection and token derivation checks.
- Let `hasLicense` and `createLicenseGate` accept a product ID in place of the
  explicit chain/contract/token tuple. Polygon/Amoy RPC remains optional.
- Discover gate identity at first challenge/verify or `await gate.ready()`, sharing
  concurrent discovery and caching the descriptor for the gate lifetime. Failed
  discovery can retry. Synchronous `check()` throws `not_ready` until initialized.
- Preserve explicit identity and synchronous session checks. Add `session.origin`
  to bind signatures to your service independently of descriptor discovery.
- Document integration with `LICENSE_PRODUCT_ID` and `LICENSE_SESSION_SECRET`.
  No new dependencies. This workspace release has not been published.

## 0.7.0

- Add `hasLicense` for standard ERC-1155 ownership with a required chain/contract/
  uint256 token identity, block-pinned reads, and typed RPC errors. Token IDs
  accept bigint or hex, never JS numbers.
- Add `verifyLicense` for the trusted HTTPS v1 status API, with schema and
  address/product identity validation. Preserve `entitled: null` as unknown and
  reject redirects; allow HTTP only on localhost/127.0.0.1.
- Add `createLicenseGate`: five-minute EIP-4361-style EOA challenges, atomic
  single-use nonces, on-chain ownership, and HMAC sessions bound to the service
  origin and full license identity. Default sessions last five minutes; support
  an injectable nonce store without adding other persistence.
- Add TypeScript declarations, mocked RPC/fetch and real-signature unit tests,
  and the entry-license + x402 pay-per-use README pattern. Keep existing exports'
  behavior and spend defaults unchanged; add no dependencies.
- Keep licenses standard ERC-1155; the ERC-8217 agent-binding format will be
  published later. This release does not implement binding metadata.

## 0.6.0

- Add `createDualGate` — a dual-rail seller gate that serves both JPYC (Polygon,
  OpenPay facilitator) and USDC (Base, standard x402 relayed via OpenPay to the
  CDP facilitator). USDC payments settle directly to the seller wallet with 0%
  OpenPay fee; if the USDC face cannot be fetched, the gate degrades to
  JPYC-only and never blocks JPYC payments.
- Add `createListingClient` — programmatic marketplace listing (register, list,
  update, deactivate) with built-in SIWE sign-in, so sellers and agents can
  publish listings without the web form. `register` requires an explicit
  `attested: true` (the SDK never attests on your behalf); set `usdc` to also
  appear on the x402 Bazaar after the first settled purchase.
- Return an explicit `settlement` field from `pay()`, because HTTP `200` only
  means the seller returned a body and is not evidence that the payment settled.
  `verified` means a receipt header was present and the facilitator signature
  bound it to this payment, `unverified` means a header was present but
  unsigned, malformed, forged, or mismatched, and `receipt_unavailable` means no
  header was returned or the facilitator signer could not be resolved. Treat
  anything but `verified` as not proven paid. `receipt` keeps its previous
  meaning and an unlocked response body is still never discarded.
- Take over a spend lock left behind by a killed process instead of failing
  budgeted payments forever. A lock whose last modification is older than
  `SPEND_LOCK_STALE_MS` (60s, now exported) is moved aside with an atomic
  `rename` — never `unlink` — and the mover re-inspects the moved file to prove
  it took the very lock it measured, so two processes that observe the same
  stale lock cannot both enter the critical section. A lock younger than the
  window is left alone, so a live holder is never displaced.
- Record the owning `pid` and `createdAt` in the lock file, name the lock path in
  a new `detail` on `{ ok: false, reason: 'unavailable' }`, and treat an
  already-absent lock at release time as a completed release. A custom `fsImpl`
  without `stat`/`rename` keeps the previous fail-closed behavior and now warns
  once instead of disabling the takeover silently.
- Resolve the target hostname before calling an injected custom `fetchImpl`, so a
  public name pointing at a private or link-local address is rejected before the
  custom transport runs. Connection-time rebinding protection still requires
  supplying `lookup`; a resolver failure does not block, since only the transport
  that opens the socket can re-validate the address it connects to.
- Require `DISCOVERY_URL` to be `https`, with plaintext `http` allowed only for
  `localhost` / `127.0.0.1`. The discovery origin is the authority for catalog
  trust — URLs it lists are payable without an `ALLOWED_HOSTS` entry — so a
  substitutable plaintext catalog could pass an attacker's resource off as
  reviewed. Both `readRuntimeConfig` and `parseClientOptions` enforce it.
- Declare the new surface in `index.d.ts` (`SETTLEMENT`, `SettlementStatus`,
  `PaymentResult.settlement`, `SPEND_LOCK_STALE_MS`, `SpendReservationResult.detail`,
  `fsImpl.stat`, `createDualGate`, `createListingClient` and their inputs) and
  document dual-rail selling, code-side listing, settlement truth, stale-lock
  takeover, and the custom-transport boundary in the README.

## 0.5.0

- Reserve session and daily capacity immediately before exposing a signed
  authorization. Non-2xx responses, timeouts, and connection failures retain
  the reservation; successful 2xx responses keep the existing confirmed-spend
  accounting.
- Make the file daily store cross-process atomic with an exclusive lock, reject
  UTC-crossing authorizations, and fail closed when a configured store is
  unavailable.
- Enforce host/catalog admission before target I/O, block private and rebinding
  destinations, require exact catalog URLs, stop redirects, and bound buyer
  requests with a timeout.
- Bind supported networks to the canonical JPYC v3 contract/domain, cap
  seller-declared authorization lifetimes, bind signature destinations to a
  known or catalog-reviewed forwarder, and locally reserve seller-gate
  authorizations across verify and settle without requiring facilitator tokens.
- Verify facilitator-signed payment receipts against the advertised signer and
  bind every money field and authorization nonce before returning them.

## 0.4.0

- Add an opt-in persistent daily buyer limit with UTC signer/date keys, file and
  injectable spend stores, quote-time visibility, and fail-closed reads.
- Record daily spend only after successful 2xx unlocks while isolating store
  write failures from already completed payment responses.

## 0.3.0

- Add `createJpycGate` for seller-side x402 gates backed by the OpenPay catalog,
  including five-minute `accepts` caching and request-specific resource URLs.
- Support both one-shot verify-to-settle handling and split verification followed
  by settlement after an expensive upstream operation succeeds.
- Use Edge-compatible UTF-8 base64 handling for payment and settlement headers.

## 0.2.1

- Compare `accept.resource` against the requested URL using decoded query
  canonicalization (ordered `URLSearchParams` pairs) instead of byte equality.
  Hosts such as Vercel/Next.js normalize `%20` to `+` before the app sees the
  request, which made honest sellers fail `resource_mismatch`. Distinct decoded
  values (`%2B`, double encoding, reordered or extra params) still mismatch.

## 0.2.0

- Trust query-string variants of a query-free catalog URL after the live
  challenge passes the same catalog money-field verification.
- Keep exact catalog URL matches, explicit host allowlisting, resource matching,
  and public API declarations unchanged.

## 0.1.0

- Add the ESM `createOpenPayClient` API for discovery, free shop lookup, quotes,
  guarded x402 payment, and immutable session snapshots.
- Add local private-key, seven-field Steward, and custom signer options with an
  exclusive startup contract.
- Export the payment, guard, signer, catalog, and serialized executor primitives
  with TypeScript declarations.
