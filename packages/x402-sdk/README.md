# openpay-x402-sdk

Node.js 22+ SDK for discovering, quoting, and buying OpenPay x402 resources priced
in JPYC. It ships as plain ESM and has no build step.

Wire compatibility: x402 v1 transport (JSON 402 body with `x402Version: 1`, plus the
`X-PAYMENT` / `X-PAYMENT-RESPONSE` headers) with the OpenPay `extra.openpay`
forwarder-split extension. OpenPay's first-party resources also accept the v2 header
transport; this SDK speaks v1.

## Quick start

```bash
npm install openpay-x402-sdk
```

```js
import { createOpenPayClient } from 'openpay-x402-sdk';

const client = createOpenPayClient({
  privateKey: process.env.BUYER_PRIVATE_KEY,
  maxPerCallJpyc: '10',
  maxSessionJpyc: '100',
  maxDailyJpyc: '250',
  maxTimeoutSeconds: 600,
  allowedHosts: 'open-pay.jp',
});

const catalog = await client.discover({ query: 'demo' });
const quote = await client.quote('https://open-pay.jp/api/paid/demo');
if (quote.ok) {
  const result = await client.pay(quote.url, { maxTotalJpyc: '2' });
  console.log(result.body, client.session);
}
```

`discover()` and `findShops({ q?, limit? })` return the server response unchanged
inside `{ ok, status, body }`. `quote()` fetches and validates a 402 challenge but
does not need a signer and never pays. `pay()` requires a signer and serializes
concurrent calls so every call sees the latest session total.

## Sell with the SDK

**An AI model is never the security boundary for payment state.** Do not unlock on any
model- or tool-produced claim of payment — a "paid" string, a success message, or a
transaction id appearing in text. The gate unlocks only on the facilitator's `verify` and
`settle` responses, which are backed by on-chain settlement; replayed or already-used
authorizations are refused at that layer.

Create a gate with the resource URL, listing ID and expected recipient from your
own seller dashboard/config. Never obtain these pins from the discovery response
being checked. In 0.10.0, `resourceId` and `expectedRecipient` are required;
missing/invalid pins throw at construction. For inexpensive content, `handle()`
verifies and settles the payment in one call:

```js
import { createJpycGate } from 'openpay-x402-sdk';

const gate = createJpycGate({
  resourceUrl: process.env.MY_RESOURCE_URL,
  resourceId: process.env.MY_RESOURCE_ID,
  expectedRecipient: process.env.EXPECTED_RECIPIENT,
  maxUpstreamSeconds: 60,
});

export async function GET(request) {
  const payment = await gate.handle(request);
  if (payment instanceof Response) return payment;

  const response = Response.json({ your: 'paid content' });
  response.headers.set(
    'X-PAYMENT-RESPONSE',
    payment.paymentResponseHeader,
  );
  return response;
}
```

For an expensive upstream operation, verify first and settle only after the
operation succeeds. If `callUpstream()` fails, return an error before calling
`settle()` so the buyer remains uncharged:

```js
export async function GET(request) {
  const payment = await gate.verify(request);
  if (payment instanceof Response) return payment;

  let data;
  try {
    data = await callUpstream();
  } catch {
    return Response.json({ error: 'upstream_failed' }, { status: 502 });
  }

  const settlement = await payment.settle();
  if (settlement instanceof Response) return settlement;

  const response = Response.json(data);
  response.headers.set(
    'X-PAYMENT-RESPONSE',
    settlement.paymentResponseHeader,
  );
  return response;
}
```

`createJpycGate` fetches the single public listing at `/api/discovery/{resourceId}`,
checks its ID/URL and every JPYC `extra.openpay.merchant` against your recipient,
and caches only validated requirements for five minutes. JPYC's top-level `payTo`
is the OpenPay forwarder, not your recipient. Hidden/inactive/missing listings
cannot bootstrap a gate. Identity/recipient mismatches log an error and throw
before a 402, verification or settlement; map these errors to an HTTP 500 response.
Each payment retains its validated requirements through settlement. Pass
`openpayOrigin` to use an origin other than `https://open-pay.jp`.

Upgrade existing seller deployments to 0.10.2 and configure the required pins,
or regenerate and redeploy your snippet from your own dashboard. Old installed
SDKs and pasted snippets remain vulnerable until replaced; a package release does
not update them. Register the listing, then retrieve its pinned snippet from the
dashboard before serving payments.

Before `verify()` contacts the facilitator, each JPYC gate instance claims a canonical
authorization identity until its `validBefore` time. Set `maxUpstreamSeconds`
(default `60`) to the seller's worst-case upstream duration; the gate also
retains `settlementGraceSeconds` (default `30`) and rejects a duplicate before
upstream work begins. A failed facilitator verification releases the tentative
claim, while a successful verification keeps it through settlement so an
unknown settlement result cannot expose the same authorization twice.

#### When the outcome of a settlement is unknown

When `settle()` returns a `Response`, return it to the buyer as is:

- `402` — this settlement was refused and not charged.
- `503` with `error` `settlement_pending` or `settlement_unknown` — the payment may already
  have been settled: it is still pending, or OpenPay did not answer in time or gave no
  verdict. The body has no `accepts`, so that the buyer does not pay twice. Do not turn it
  into a `402`. `settlement.transaction` is the transaction hash when OpenPay reported one.

The content is not delivered in either case. If the buyer sends the same signed payment
again after a `503`, the gate answers with a `402` (`authorization_reserved`, or
`insufficient_validity_window` close to its expiry) and does not verify or settle it again.
That `402` does not mean that the first payment failed. When a buyer contacts you, check the
payment on chain before you deliver the content or refund it.

After a relay `409`, `settle()` fetches the USDC requirements again, and throws if they are
unavailable or do not match your pins. Before 0.16.0 an unknown outcome was answered with a
`402`, or threw. Pasted snippets do not update themselves: copy yours again from the
dashboard to get the same behaviour.

The JPYC facilitator reservation is an optional additional defense. The gate forwards
its token when one is returned and continues on the established token-less wire
when it is not. The JPYC local claim covers concurrent requests sharing one gate
instance; separate processes or serverless isolates do not share its in-memory
ledger.

The copy-paste paywall snippet generated by OpenPay provides the same one-shot
gate; `createJpycGate` is its importable SDK counterpart with split settlement.

### Dual-rail: also sell in USDC (Base) and appear on the x402 Bazaar

If your listing has the USDC face enabled, use `createDualGate` with the listing
id and both expected recipients from your own config (shown in the generated
snippet). `expectedUsdcRecipient` is also required, even if both addresses match.
USDC uses `payTo`; it is checked in the v1 body, v2 accept and every accept in the
`PAYMENT-REQUIRED` header before caching or advertising. The 402 then carries
both JPYC and USDC `accepts` plus a `PAYMENT-REQUIRED` header; USDC payments are
relayed by OpenPay to the CDP facilitator and settle directly to your Base
address with 0% OpenPay fee. If the USDC face cannot be fetched (relay off or
unavailable), the gate degrades to JPYC-only. JPYC catalog unavailability likewise
allows USDC-only challenges and payments. Identity/recipient mismatches raise
`SellerPinError` and stop both rails. The gate sends the same validated USDC
requirements to relay verify/settle; the relay compares payTo, amount, asset,
network and scheme against the registry. Display metadata edits do not interrupt
payments. A relay 409 clears the USDC cache and returns a freshly fetched,
pin-validated 402 without replaying the payment. A poisoned refresh still fails
closed; an unavailable refresh never re-advertises the stale USDC terms. Deploy
the matching OpenPay relay update before upgrading seller gates.

```js
import { createDualGate } from 'openpay-x402-sdk';

const gate = createDualGate({
  resourceUrl: process.env.MY_RESOURCE_URL,
  resourceId: process.env.MY_RESOURCE_ID,
  expectedRecipient: process.env.EXPECTED_RECIPIENT,
  expectedUsdcRecipient: process.env.EXPECTED_USDC_RECIPIENT,
});
```

`handle()` / `verify()` support the same verify → upstream → settle pattern on
both rails. Starting in 0.10.2, USDC v1 and v2 requests share a claim keyed by the
pinned chain and asset plus the authorization's payer and nonce. Header formatting,
address/nonce casing, request URL and other envelope metadata do not create new
claims. USDC authorizations are not bound to a resource, so the USDC ledger is
shared across gate instances and endpoints in the same process. It is lost on
restart; separate processes and serverless isolates do not coordinate. JPYC
claims remain per gate instance.

USDC rejects duplicate authorizations with `authorization_reserved` and requires
at least `maxUpstreamSeconds + settlementGraceSeconds` remaining before relay
verification and again before returning the upstream capability (defaults: 60 + 30
seconds). Each call uses its gate's configured margin even though USDC claims
are shared. Insufficient time returns `insufficient_validity_window`; an unreadable
authorization identity or expiry returns `invalid_payment_payload`.

Verify rejection or failure releases the tentative USDC claim because upstream
work has not been authorized and verify cannot settle. After verification grants
upstream work, the claim remains until `validBefore`, including when upstream is
abandoned, settlement succeeds, settlement rejects (including a relay 409), or its
outcome is unknown due to transport/JSON/503 errors. Holding after a definitive
settle rejection is deliberate: it does not undo upstream work. Even after a
balance top-up, that signature cannot start new work before `validBefore`; a retry
requires a newly signed authorization with a fresh nonce. Claims do not reserve
buyer funds: different nonces may all verify against the same balance and later
fail to settle. This local claim does not guarantee settlement or replace
facilitator/on-chain verification, and USDC does not use JPYC's reservation token.

### Register listings without the web form

`createListingClient` signs in with SIWE and manages your marketplace listings
programmatically — so a seller (or an agent) can go from nothing to a dual-rail
listing entirely in code:

```js
import { createListingClient } from 'openpay-x402-sdk';

const listings = createListingClient({ privateKey: process.env.SELLER_PRIVATE_KEY });
const { resource, paywallSnippet } = await listings.register({
  url: 'https://api.example.com/paid/report',
  description: 'What the purchase completes, in one paragraph.',
  priceJpyc: '100',
  category: 'api',
  title: 'Example Report API', // optional: the catalog heading
  trigger: 'When you need a one-page report on a Japanese company.', // optional: when an agent should buy
  usdc: { priceUsd: '0.01', serviceName: 'Example Report API' }, // optional USDC face
  attested: true, // your personal attestation — the SDK never sets this for you
});
// Pin resource.id, your JPYC payTo and your USDC payTo in createDualGate,
// or paste paywallSnippet from this authenticated registration response.
```

`register` refuses to run without an explicit `attested: true`: you must
personally affirm that you have the right to provide and charge for the
resource and that it is payment-gated (HTTP 402). `list()`, `patch(id, changes)`,
`update(id, input)` and `deactivate(id)` complete the lifecycle. The private key
signs locally and is never transmitted.

To change part of a listing, use `patch`. It reads your current listing, applies
only the fields you pass and sends the whole listing back, so everything else,
including your JPYC and USDC recipients, keeps its current value. `usdc` is merged
field by field:

```js
await listings.patch(resource.id, { priceJpyc: '120', usdc: { priceUsd: '0.012' } });
```

OpenPay stores the USDC recipient separately, so changing only `payTo` leaves
`usdc.payTo` where it was. To move both, pass both:
`patch(id, { payTo: newWallet, usdc: { payTo: newWallet } })`.

`null` clears an optional field (`title`, `trigger`, `docsUrl`, `license`,
`usdc.serviceName`, `usdc.arc`) and `usdc: null` removes the USDC face. For the
recipients, `payTo: null` goes back to the signed-in wallet and
`usdc: { payTo: null }` goes back to the JPYC recipient. `patch` refuses unknown
fields, values of the wrong type, empty recipients and `null` for required
fields before it sends anything. If someone else edits the listing between
`patch`'s read and its write, `patch` overwrites that edit, recipients included.

`update(id, input)` replaces every editable field, like the HTTP `PATCH` it sends.
An optional field you leave out is cleared or reset to its default: without
`usdc` the USDC face is removed, and without `payTo` the JPYC recipient goes back
to the signed-in wallet.

## 利用ライセンス (License NFT)

SDK 0.10.0 resolves the NFT definition from
one product ID. For the license gate, set `LICENSE_PRODUCT_ID` and
`LICENSE_SESSION_SECRET` on your server. The usage gate below also requires your
own `MY_RESOURCE_ID` and `EXPECTED_RECIPIENT` pins. The license session secret must
contain at least 32 random bytes of key material
(for example 32 random bytes encoded as hex). Replace the service URLs below
with your own:

```js
import { createLicenseGate, createJpycGate } from 'openpay-x402-sdk';

const entry = createLicenseGate({
  product: process.env.LICENSE_PRODUCT_ID,
  session: {
    secret: process.env.LICENSE_SESSION_SECRET,
    origin: 'https://service.example',
  },
});
await entry.ready();
const usage = createJpycGate({
  resourceUrl: 'https://service.example/api/paid',
  resourceId: process.env.MY_RESOURCE_ID,
  expectedRecipient: process.env.EXPECTED_RECIPIENT,
});
```

Polygon (137) and Amoy (80002) use public RPC defaults; `rpcUrl` is optional.
`origin` defaults to `https://open-pay.jp` for product discovery. `session.origin`
binds the wallet signature and session to **your service**, independently of the
OpenPay descriptor origin; this is application configuration, not another secret.
If omitted, the signing origin remains the top-level `origin` for compatibility.

`createLicenseGate({ chainId, contract, tokenId, origin, session, ... })` remains
supported without discovery. An explicit `tokenId` must be a `bigint` or `0x` hex
uint256, never a JS number or decimal string. Do not mix `product` and an explicit
identity. OpenPay derives token IDs as
`keccak256(UTF8('openpay:license:' + productId))`, including the entire `h_…` ID.

### Resolve product metadata

```js
import { resolveLicense } from 'openpay-x402-sdk';
const descriptor = await resolveLicense({ product: process.env.LICENSE_PRODUCT_ID });
```

`resolveLicense({ product, origin?, fetch? })` calls
`GET /api/license/products/<id>`. It validates the v1 schema, product echo,
chain/contract/hex token identity and token derivation, terms, supply and remaining
stock, sale/registration booleans, canonical product/Verify links and seller role.
It returns only these public fields. `remaining: null` means unknown stock;
`remaining` and `saleActive` are cached display information, not reservations or
proof of ownership. Paused or unregistered products still have descriptors.
`verifyUrl` includes `product`; append `address` to query wallet rights.

Descriptor origins must be bare **HTTPS** origins, including on localhost.
Redirects are rejected and the injected `fetch` must honor `redirect: 'manual'`
and the 15-second AbortSignal. Failures throw `LicenseError` (`invalid_response`,
`redirect`, `http_error`, `network_error`); invalid options throw `TypeError`.
The selected origin is a trusted source, not a signed attestation. Descriptor
responses use `public, s-maxage=60, stale-while-revalidate=300`.

### Read ownership or purchase rights

```js
import { hasLicense, verifyLicense, LicenseRpcError } from 'openpay-x402-sdk';

const status = await verifyLicense({ address: walletAddress, product: productId });
if (status.entitled === null) {
  // UNKNOWN: retry later; do not treat this as non-ownership or ask for repurchase.
} else if (status.entitled === true) {
  // The trusted API reports rights. Authenticate the wallet separately.
}

try {
  const { holder, balance, blockNumber } = await hasLicense({
    address: walletAddress,
    product: productId,
  });
  console.log({ holder, balance, blockNumber });
} catch (error) {
  if (error instanceof LicenseRpcError) {
    // Ownership is unconfirmed. Report/retry the failure; do not convert it to false.
  } else throw error;
}
```

`hasLicense({ address, product, origin?, fetch?, rpcUrl? })` resolves once per call;
the explicit identity form also supports the same RPC transports. `hasLicense`
calls standard ERC-1155 `balanceOf(address, tokenId)` at the returned
`blockNumber`, using the latest block (not a finality guarantee). It checks the
RPC chain ID and returns `{ holder: boolean, balance: bigint, blockNumber: bigint }`.
Zero balance is a successful negative result; network errors, a wrong chain,
reverts and malformed RPC results throw `LicenseRpcError` (`code: 'rpc_error'`).
Pass either `rpcUrl` or a viem `publicClient` implementing `getChainId`,
`getBlockNumber` and `readContract`. Polygon (137) and Amoy (80002) use viem's
public RPC defaults if neither is supplied; other chains need an explicit
transport. Treat the chosen RPC/client as a trusted read source.

`verifyLicense({ address, product, origin?, fetch? })` calls
`GET /api/license/verify?address=…&product=…`. It validates version `1`, the
address/product echoes, the full license identity and token derivation,
`entitled`, `basis`, NFT status, optional mint transaction/observed block, and
`checkedAt`. The typed response keeps `entitled: boolean | null`; **null means
unknown**. `basis` is `purchase`, `holder` or `null`. NFT status is
`awaiting_finality`, `pending`, `submitted`, `minted`, `registered`, `retryable`,
`needs_repair` or `unknown`.

This is a trusted HTTPS status API, not wallet authentication or portable signed
proof. The default origin is `https://open-pay.jp`; an override must be a bare
HTTPS origin without credentials, path, query or fragment. HTTP is allowed only
for `localhost` and `127.0.0.1`. All redirects, including same-origin redirects,
are rejected. Injected `fetch` must honor `redirect: 'manual'` and the 15-second
AbortSignal. Invalid schemas, HTTP failures and transport failures throw
`LicenseError` with `invalid_response`, `http_error` or `network_error`; redirects
use `redirect`. Invalid caller options throw `TypeError`.

### Authenticate at entry, charge separately for use

Create one `entry` instance on your server using the pattern above. Set
`session.origin` to **your service's origin** so the signing domain and session
audience are correct. The explicit identity form can still use top-level `origin`
for this. `LICENSE_SESSION_SECRET` must be a
server-only, cryptographically random secret of at least 32 UTF-8 bytes, for
example a random 32-byte value encoded as hex. All workers must use the same
configuration and secret.

Product gates discover at the first `challenge()` or `verify()`, or explicitly
with `await entry.ready()` at startup. Concurrent initialization shares one
request. A successful descriptor is frozen and cached for the gate lifetime;
`ready()` returns it (or `undefined` for explicit identity). A failed request
installs no identity and a later call can retry. `check()` remains synchronous:
it throws `not_ready` before initialization and never performs discovery or RPC.
Call `ready()` at worker startup when accepting sessions issued by another worker.

```js
// Server challenge endpoint: send this message to the wallet.
const message = await entry.challenge(walletAddress);
// Wallet: sign the exact message with signMessage({ message }).
// Server verify endpoint: receive the message and signature from the wallet.
const token = await entry.verify({ message, signature });
// On protected requests, extract the token from your cookie or Authorization header.
const { address, tokenId, exp } = entry.check(token);
// After entry.check succeeds, charge each paid call with the existing usage gate.
const payment = await usage.handle(request);
if (payment instanceof Response) return payment;
// Return the paid content with payment.paymentResponseHeader as X-PAYMENT-RESPONSE.
```

`challenge` returns a five-minute [EIP-4361-style message](https://eips.ethereum.org/EIPS/eip-4361)
with a random nonce and the full license identity in its Resources field.
`verify` uses viem's EOA `verifyMessage` recovery, checks the exact issued message,
domain, URI, identity and expiry, atomically consumes its nonce, reads ownership,
then returns an HMAC-SHA256 session token. This version supports EOA signatures;
contract-wallet ERC-1271 verification is not implemented. The optional
`statement` must be single-line ASCII.

`check` is synchronous and returns `{ address, tokenId: bigint, exp }`, with `exp`
in Unix seconds. It authenticates the token and checks its audience, full license
identity and expiry. It performs no RPC: a transfer/burn after entry remains
effective in an existing session until expiry. `session.ttlSeconds` defaults to
300 (allowed 1–86400); use a short lifetime or call `hasLicense` again when fresh
ownership is required. The helper does not set cookies or expose HTTP endpoints;
your framework handles token transport, secure cookies and endpoint rate limits.

Authentication failures throw `LicenseError`: `invalid_challenge`,
`challenge_expired`, `invalid_signature`, `invalid_nonce`, `no_license`,
`invalid_session` or `session_expired`. RPC failures remain `LicenseRpcError`.
Once a valid signature consumes a nonce, even an RPC failure or zero balance
requires a fresh challenge. No session is issued on a nonce-store failure
(`nonce_store_error`).

The default nonce store is in memory per gate instance, prunes expired entries
on challenge creation and caps pending entries at 10,000. For multiple workers
or restarts, inject only a `nonceStore` with:

```ts
set(nonce: string, record: { message: string; expiresAt: number }): void | Promise<void>;
consume(nonce: string): LicenseNonceRecord | null | undefined | Promise<LicenseNonceRecord | null | undefined>;
```

`expiresAt` is Unix milliseconds. `consume` must return and delete the record
**atomically** across workers (for example with a Redis GETDEL); a separate
get/delete pair is unsafe. Expire records at `expiresAt` and throw on storage
failure. The SDK has no other persistence. Session tokens are bearer credentials;
keep the HMAC secret on the server and use HTTPS to carry the token.

`hasLicense` and `createLicenseGate` check NFT ownership only. OpenPay purchase
rights can exist before minting, and non-transferable licenses retain purchase
rights after burn; use the Verify API after separately authenticating the wallet
if your service needs that purchase-rights policy. For transferable licenses,
post-mint rights follow the current holder. Licenses carry no usage allowance or
spend balance; `createJpycGate` handles separate x402 pay-per-use. SDK spend
defaults remain unchanged.

ERC-8217 note: the license remains a standard ERC-1155. The agent-binding format
will be published later; SDK 0.7.1 does not emit or validate binding metadata.

### SDK verification in this repository

```bash
npm test --prefix packages/x402-sdk
npx vitest run tests/packages/x402-sdk-*.test.ts
```

The package's unit tests use Node's built-in test runner with mocked RPC/fetch
and real EOA signatures. Existing buyer/seller regression and tarball tests
remain in the root Vitest suite; `npm run typecheck` also checks license API
consumer types.

## 保護配布 (Delivery ticket)

SDK 0.8.0 adds delivery-ticket verification. OpenPay signs a 60-second bearer ticket after checking
entitlement. Sellers verify it with the public JWKS; no secret is shared with
OpenPay. The token is signed, not encrypted, and its claims are readable.
Possession authorizes admission during its lifetime; it is access control, not
copy protection or an allowance/payment balance.

Import the dedicated typed subpath. The existing package root remains Node-only
and does **not** re-export delivery helpers or types.

```js
import { createDeliveryGate, DeliveryError } from 'openpay-x402-sdk/delivery';

const delivery = createDeliveryGate({
  product: 'h_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  audience: 'https://files.example', // Trusted seller configuration, not Host/header input.
});
await delivery.ready(); // Probe standard Ed25519 and prefetch validated JWKS.

async function authorize(request) {
  try {
    const { product, revision, exp, address } = await delivery.verifyRequest(request);
    // Resolve (product, revision) using YOUR trusted map, then serve private bytes.
    return { product, revision, exp, address };
  } catch (error) {
    if (error instanceof DeliveryError) return null; // Deny; never log the request/ticket.
    throw error;
  }
}
```

`verifyDeliveryTicket({ ticket, product, audience, issuer?, origin?, fetch?, now?,
keys?, maxSkewSeconds?, replayStore? })` returns
`{ address, product, revision, basis, exp, iat, jti, kid }`.
`basis` is `purchase` (a buyer), `holder` (a license NFT holder) or `seller`
(0.11.0+: the product's own seller pressed "Test delivery" in the seller dashboard
to check the destination without buying; OpenPay issues it only to the product's
owner, for the current revision). Older SDKs reject `seller` tickets. To serve
only buyers and holders, deny when `basis === 'seller'` after verification.
`createDeliveryGate` takes the same options except `ticket`, and exposes async
`ready()`, `verify(ticket)`, and `verifyRequest(request)`.
`ticketFromRequest(request)` reads exactly one `?ticket=` or
`Authorization: Bearer <ticket>` and returns `null` if absent. Duplicate/query-plus-
authorization credentials, empty tickets and malformed authorization are rejected.
`deliveryKeyThumbprint(x)` computes the RFC 7638 public-key ID.

The expected `issuer` defaults to `https://open-pay.jp`; `origin` defaults to
`issuer` and controls only trusted HTTPS JWKS transport. Configure these yourself,
never from token headers/claims. Issuer/audience configuration is normalized with
`new URL(value).origin`; the signed claims must exactly match that normalized
origin. `now` returns Unix **milliseconds** (default `Date.now`); returned `iat`
and `exp` are Unix **seconds**. Future `iat` allows `maxSkewSeconds` (default 30);
expiry is strict, never extended by skew, and rechecked after async verification
and immediately before returning. `sub`/`address` means the session wallet at
issuance, **not proof that the presenter controls that wallet**. The SDK checks
`0x` plus 40 hex characters and preserves spelling; EIP-55 checksum is enforced
server-side at issuance, without adding a crypto dependency to the subpath.

Optional single-use storage must implement:

```ts
consume(jti: string, expSeconds: number): Promise<boolean>;
```

Reserve the jti **atomically across instances** until its absolute Unix-second
expiry: true for the first consume, false for a replay, throw on storage failure.
Namespace storage per issuer/product/audience. The SDK calls it only after full
verification, and denies on false (`replay`) or exceptions (`replay_store_error`).
Other return values also deny. Concurrent calls must yield exactly one true.
Without a store, reuse within TTL is allowed. After consumption, a downstream
failure, HEAD request or retry needs a fresh ticket; no consume is rolled back.
Workers KV get/put is not equivalent to atomic consume; the bundled example uses
a Durable Object. An admitted stream may finish after expiry; subsequent requests
(including resume/Range) must authenticate again.

Public keys are validated as a whole (at most 8, public Ed25519 only, matching
thumbprints, no duplicate kids). Fetches use an 8-second deadline, manual redirect
rejection and a 16 KiB response cap. Cache is scoped by issuer and configured key
origin for at most 300 seconds, subtracting upstream `Age` and fetch elapsed time.
Age >= 300 is rejected; expired cache entries are refetched and **never** used on
failure. Concurrent fetches share a request. Unknown kids trigger at most one
extra refresh per 60 seconds per scope, including failed attempts. Invalid refreshes
never replace good keys: still-fresh known cached keys remain usable, while the
failed refresh request denies. `keys` supplied directly are validated and used
exclusively, never fetched or automatically refreshed (even if empty/invalid).

Rotation must publish `old,new` before signing with new, wait at least 15 minutes,
switch to `new,old`, and retain old through propagation plus ticket lifetime.
Emergency removal requires CDN purge and verifier refresh/reconfiguration; leaked
keys can sign new tickets while cached public keys remain trusted. Turning off
issuance does not revoke an attacker's signing ability or recall downloaded bytes.

| Runtime | Delivery subpath requirement / acceptance |
| --- | --- |
| Node 22.13+ | Global WebCrypto with standard Ed25519; the package engine is Node >=22. |
| Node 24 | Same Web API entry point. |
| Cloudflare Workers | Standard `Ed25519`, no `nodejs_compat`. Verified end-to-end on a real Worker + private R2 deployment with SDK 0.8.1 (2026-09-10); re-run the smoke when you change the compatibility date. |

`ready()` detects missing Ed25519 support as `unsupported_crypto`; there is no
algorithm downgrade. The matrix is a release target, not proof that every runtime
was executed by package tests. A real Worker deployment/private R2 smoke is an
acceptance step. See [Node WebCrypto](https://nodejs.org/api/webcrypto.html) and
[Workers WebCrypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/).

Errors are `DeliveryError` with codes: `invalid_ticket`, `unsupported_algorithm`,
`unknown_key`, `keys_unavailable`, `ticket_expired`, `ticket_not_yet_valid`,
`wrong_issuer`, `wrong_audience`, `wrong_product`, `unsupported_crypto`, `replay`,
`replay_store_error`. SDK errors omit raw tickets, URLs and upstream bodies.

Start from the packaged [private R2 Worker template](examples/cloudflare-r2-delivery-gate/README.md)
or [Node presigned-redirect example](examples/node-delivery-gate.mjs). The Node
example uses `OPENPAY_PRODUCT_ID`, `AUDIENCE`, and optional `OBJECT_KEYS` (default
`{ "1": "file-v1.zip" }`), listens on 127.0.0.1:8787 behind HTTPS, and requires you
to implement the seller storage-SDK presigning stub. Its signature's absolute
expiry must be <= the ticket's `exp`, even if presigning is slow; a duration alone
must not extend that deadline. Presigned URLs are separate bearer capabilities.

“Product ID only” is an onboarding simplification: audience, a trusted revision
map, a private bucket binding and deployment compatibility still need configuration.
Reject unmapped revisions instead of serving the latest file. Authenticate before
all file/HEAD/Range/conditional paths and before any Cache API access. Close old
unsigned/public-bucket URLs. Success, error and redirect responses need
`Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`, and attachment
disposition. Redact tickets/URLs in seller/CDN logs, Location, JSON and exceptions;
no-referrer does not erase history or existing logs. Use a stable gate destination,
not a presigned URL that may be broken by query reserialization.

## Money guards

| Option | Default | Guard |
|---|---:|---|
| `maxPerCallJpyc` | `10` | Upper bound for the caller-provided `maxTotalJpyc`. |
| `maxSessionJpyc` | `100` | Cumulative cap for successful payments plus authorizations exposed to a seller. |
| `maxDailyJpyc` | Not set | Persistent cumulative cap per signer and UTC calendar date. |
| `maxTimeoutSeconds` | `600` | Reject seller-declared authorization lifetimes above this many seconds (maximum configurable value: `1200`). |
| `allowedHosts` | `open-pay.jp` | Comma-separated bare host allowlist. |
| `catalogTrust` | `true` | Also allows exact catalog URLs after the live challenge matches the catalog challenge. |
| `catalogPatternTrust` | `true` | With `catalogTrust`, also allows a URL that fits exactly one reviewed listing's path rule (see below). `false` keeps exact URLs only. |
| `discoveryUrl` | `https://open-pay.jp/api/discovery` | Catalog and OpenPay origin used by the client. |

Catalog admission is by exact URL, including the query string. A query
variant must have its own listing or an explicitly allowlisted host.

There is one exception, for sellers whose payment URL differs per job. A listing
that OpenPay has reviewed can carry a `pathRule`
(`{ prefix, idPrefix, idLength }`). The listing then also covers URLs on the
same origin whose path is `prefix` followed by one identifier: `idPrefix` plus
exactly `idLength` characters of `[A-Za-z0-9_-]`. Nothing else varies: the URL
must be https, written in its canonical form, with no port, query or fragment.
For example, with `prefix` `/api/v1/pay/report/`, `idPrefix` `job_` and
`idLength` 22, `https://seller.example/api/v1/pay/report/job_` followed by 22
such characters is covered, and the same URL with `?x=1`, a trailing `/`, or a
21-character identifier is not. Sellers cannot add a rule themselves.

- An exact URL match is tried first and behaves as before. Rules are consulted
  only for a URL that is no listing's exact URL and whose host is not in
  `allowedHosts`.
- The decision is made before any request to the URL. A URL that fits no rule,
  or more than one, is refused as `host_not_allowed` without being fetched. So
  is a URL whose rule belongs to a listing that could not be paid as it stands
  (for example a malformed accept, a timeout above
  `MAX_SUPPORTED_TIMEOUT_SECONDS`, or a total that does not fit a uint256).
- A listing URL that the catalog names more than once has no rule. Its exact
  URL is matched as before, with the terms of the last item.
- A catalog item that has no usable accept (for example `accepts: []`) is not
  in the Map, so it does not keep its URL out of another listing's rule. If
  that URL fits a rule, it is paid as that rule's listing, and only when the
  live 402 matches that listing's terms.
- A rule exists only on a plain DNS host name (not an IP address, a single
  label or a name with a trailing dot), and only while its listing is in the
  catalog Map: if you filter the Map that `resolveCatalogListings` returns,
  removing a listing removes its rule. `pay()` looks once more immediately
  before it sends the signed request; with a daily limit, an amount reserved
  for a payment that is then not sent stays counted for that day.
- If you pass your own resolver, keep each Map it returns unchanged while a
  payment that uses it is in progress, and return a new Map instead of
  editing one in place (the resolvers in this SDK do so). The look before
  sending is not atomic: a change to the Map after it, for example while the
  signed request's host name is being resolved, is not seen.
- The live 402 must match the listing field by field
  (`catalog_accept_mismatch`), and its `resource` must equal the requested URL
  character for character (`resource_mismatch`).
- A rule match accepts only the forwarders built into this SDK. A forwarder
  outside that list is accepted only for a listing's exact URL.
- A catalog with more than 200 rules is read as having none (rules of a URL
  listed twice are dropped first and do not count).
- `quote()` and `pay()` results carry `catalogMatch`: `'exact'` or `'pattern'`
  (absent when the host is in `allowedHosts`, and when the URL was refused
  before any request). A seller response that is not a usable 402, for example
  the 404 of a job that does not exist, carries it too. A refusal after the
  seller was contacted reports how the URL was admitted for that first
  request. A completed `pay()` reports what the checks at signing found; the
  last look before sending can stop a payment but does not change this field.

A rule tells the SDK which URLs a listing covers. It does not tell the SDK
whose job a URL is. Pay a per-job URL only when the seller's own API returned
it to you for a request you made. `CATALOG_PATTERN_TRUST` is the equivalent
setting for the exported environment config readers.

A listing means the URL passed OpenPay's automated probe at registration and
its periodic re-checks. The probe looks at the response: the resource must not
be readable for free, and its 402 must use the OpenPay `forwarder-split`
format. It does not prove that the seller controls the URL, so a false listing
can stay in the catalog until a re-check hides it. For a catalog URL whose host
is not in `allowedHosts`, the live 402 must match the listing field by field
before anything is signed (`catalog_accept_mismatch`). That check and the money
caps above protect the payment, not the listing itself.

`pay(url, { maxTotalJpyc })` always requires `maxTotalJpyc`. It is the maximum
total—including the resource price and x402 fee—that this individual call is
authorized to pay. It does not disable or raise `maxPerCallJpyc` or
`maxSessionJpyc`; every configured limit must allow the payment.

`maxDailyJpyc` is opt-in. When set, the client atomically reserves the amount in
`~/.openpay-x402/spend.json` immediately before sending a signed authorization,
keyed by the lower-cased signer address and UTC date. A non-2xx response,
connection loss, or timeout does not release that reservation: the seller may
already have settled it. Authorizations that could remain valid across UTC
midnight are refused instead of being charged to the wrong day.

A missing entry starts at zero. A corrupt/unreadable store, a failed reservation,
or a custom store returning `null` rejects payments with
`daily_spend_unavailable` (fail-closed). The built-in file store uses an
exclusive lock plus atomic replacement, so separate processes sharing a signer
cannot both reserve the same remaining daily capacity. Custom stores can add an
atomic `reserve(key, amount, limit, reservation)` method; legacy
`{ load, save }` stores remain accepted with a verified pre-send write.
`MAX_DAILY_JPYC` is the equivalent optional setting for the exported environment
config readers.

An abrupt process or machine stop can leave `spend.json.lock`; reservations then
fail closed instead of paying without a limit. The lock file records the owning
`pid` and `createdAt`, and a lock whose last modification is older than 60
seconds is taken over automatically on the next reservation, so a killed process
no longer blocks budgeted payments forever. A lock younger than that is left
alone and the rejection names the lock path in its `detail`. Stop every process
that uses the same store before removing a lock by hand.

The client also rejects non-JPYC metadata, unsupported networks or schemes,
non-canonical JPYC contracts or EIP-712 domains, seller timeouts above
`maxTimeoutSeconds`, forwarder destinations that are neither an OpenPay
deployed forwarder nor an exact match of the catalog listing, non-OpenPay
forwarder splits, amount inconsistencies,
resource URL mismatches, and catalog bait-and-switches before requesting a
signature. `MAX_TIMEOUT_SECONDS` is the equivalent setting for the exported
environment config readers. Target host/catalog admission and private-address
checks run before buyer target requests. The private-address check uses the
same IANA special-purpose table as the OpenPay server: loopback, private,
CGNAT, link-local, documentation, benchmarking, multicast and reserved IPv4;
IPv4-mapped/translated, NAT64, 6to4, Teredo, ULA, site-local and multicast
IPv6; plus `localhost`, `.localhost`, `.local` and `.internal` names. Those
requests require HTTPS, do not
follow redirects, and have a 15-second timeout. The default Node transport also
validates DNS before and during connection to block rebinding. A custom
`fetchImpl` still gets the pre-connection resolution check — a hostname that
resolves to a private or link-local address is rejected before the injected
transport is called — but connection-time rebinding protection requires also
supplying `lookup`, because only the transport that opens the socket can
re-validate the address it actually connects to. A custom `fetchImpl` without
`lookup` therefore remains a trusted transport boundary for connect-time
enforcement.

`pay()` returns a non-null `receipt` only when the facilitator signer advertised
by `/api/facilitator/supported` signed it and the transaction, payer, network,
asset, merchant amount, fee, chain, and authorization nonce all match this
payment. A missing, malformed, forged, or mismatched seller response header
becomes `receipt: null` without discarding the unlocked response body.

`pay()` also returns an explicit `settlement` field, because an HTTP `200` only
means the seller returned a body and is not evidence that the payment settled.
`verified` means a receipt header was present and its facilitator signature was
bound to this payment; `unverified` means a header was present but unsigned,
malformed, forged, or mismatched; `receipt_unavailable` means no header was
returned or the facilitator signer could not be resolved. Treat `unverified` and
`receipt_unavailable` as not proven paid.

Seller responses are read with a byte cap counted from the stream itself, not
from `Content-Length`. The 402 challenge, read before anything is signed, may be
at most 256 KiB (`MAX_CHALLENGE_BODY_BYTES`); a larger one is cancelled and
`quote()` / `pay()` throw `payment_target_response_too_large`. A response with
any other status is not read and returns `expected_402_with_accepts` as before,
whatever its size. The response to
the paid `X-PAYMENT` request may be at most 16 MiB by default
(`DEFAULT_MAX_PAID_BODY_BYTES`); set `maxPaidBodyBytes` to change it. Over that
cap the stream is cancelled and `pay()` does not throw, because the payment may
already have settled: it returns `error: 'paid_body_too_large'` and
`body: null` together with the usual `receipt` and `settlement`, `txHash` (from a
`verified` receipt, otherwise `null`) and the `authorizationNonce`. Check those
before paying again. A custom `fetchImpl` whose response body is not a WHATWG
`ReadableStream` is read in full and then held to the same caps.

### When a payment was sent but the content did not come back

Once the signed `X-PAYMENT` request is handed to the transport, the seller can
settle it until the authorization's `validBefore`, whatever this process sees
afterwards. In that case `pay()` reports the payment's identifiers:

- a thrown error (connection loss, timeout) carries `paymentSent: true`,
  `authorizationNonce`, `validBefore`, `payer` and `network`. An error without
  `paymentSent` means nothing was sent;
- a signed request answered with a status outside 200-299, or
  `paid_body_too_large`, carries the same fields except `paymentSent`.

Until `validBefore`, another `pay()` for the same URL on the same client makes no
request to the seller and returns `ok: false` with
`reasons: ['previous_payment_unresolved']` and the same fields of the earlier
payment (of the one that expires last, if there are several). This includes a
payment the seller answered with 402, for example because the balance was too
low: once the wallet is funded, that authorization can still settle. A call
made before `validBefore` is refused even if it had to wait for earlier calls until
after that time; call `pay()` again.

Check the nonce on the JPYC contract of that `network` with
`authorizationState(payer, nonce)`:

- `true` means it was used or cancelled. `AuthorizationCanceled(payer, nonce)`
  means no money moved. `AuthorizationUsed(payer, nonce)` means the JPYC left the
  payer; look at that transaction to confirm the seller received the price;
- `false` means it has not settled so far. It still can until `validBefore`.

To pay again anyway, pass `pay(url, { maxTotalJpyc, retryUnresolved: true })`;
the buyer can then be charged twice. The option applies to that call only: the
earlier payment keeps refusing later calls until its own `validBefore`, even
when the retry returned the content.

To stop waiting for a call, pass `pay(url, { maxTotalJpyc, signal })` and abort the
signal:

- before the signed request is handed to the transport, nothing is paid and the call returns `ok: false`
  with `reasons: ['cancelled_before_payment']`. An amount already reserved in the
  daily store stays counted for that day;
- afterwards the payment is not interrupted, because the seller could settle it all
  the same. Its result counts as not received: later calls for the same URL are
  refused as above until `validBefore`, whatever the seller answered. This also holds
  when the signal is aborted after `pay()` returned, and it stops a `pay()` for that URL
  that has already started but not sent its request.

The call does not return at the moment of the abort, but at its next check, or when the
request it is making ends. If another check refuses the payment first, or the call
fails before sending, you get that reason or error instead.

Create a new `AbortController` for every call. Aborting a signal that several calls
shared brings back the refusal for all of their URLs.

`pay()` calls on one session run one after another, also across executors made
with `createPaymentExecutor`. Do not await another `pay()` on the same session
inside a callback you pass in (`signer`, `spendStore`, `resolveReceiptSigner` and
so on): each would wait for the other.

This record lives in the client's memory. It does not cover another client,
another process, a restart, or the same resource under a different URL. After
`validBefore` the refusal ends, but the earlier payment may have settled before
then, so check the nonce first.

## Signers

The environment adapter accepts `SIGNER_MODE=env-key` (default), `steward`, or
`keystore`. Keystore is an explicit caller-managed mode: `createSigner(env)`
throws instead of loading a file or falling back to `BUYER_PRIVATE_KEY`. A caller
such as `openpay-x402-mcp` loads its wallet and uses
`createSignerFromOptions({ privateKey })`, passing the signer to the executor.
The keystore guard returns `wallet_not_initialized` when `signerAvailable` is
false; env-key and Steward retain their existing guard behavior. File storage
and the default daily limit for keystore are MCP responsibilities.

`safeErrorMessage` / `redactSensitiveText` redact 32-byte key hex and 65-byte
signature hex in error text. Do not apply these functions to payment payloads:
authorization nonces are also 32-byte hex. OpenPay does not receive, store, or
recover local wallet keys (OpenPay は鍵を受け取らない・保管しない・復元できない).

Choose exactly one of `privateKey`, `steward`, or `signer`. Supplying more than
one is a startup error. A custom signer has an EVM `address` and an async
`signTypedData(typedData)` method.

Steward keeps signing outside the SDK process:

```js
const client = createOpenPayClient({
  steward: {
    url: process.env.STEWARD_URL,
    tenant: process.env.STEWARD_TENANT,
    apiKey: process.env.STEWARD_API_KEY,
    agentId: process.env.STEWARD_AGENT_ID,
    agentAddress: process.env.STEWARD_AGENT_ADDRESS,
    signerId: process.env.STEWARD_SIGNER_ID,
    signerSecret: process.env.STEWARD_SIGNER_SECRET,
  },
});
```

The first Steward signature is verified locally against `agentAddress`. Steward
API keys, signer secrets, and local private keys are redacted from SDK-generated
errors and are not exposed as client properties.

## Security

Payments can be irreversible. Use a dedicated low-balance wallet, keep private
keys and Steward credentials in a secret manager, and never put them in source
code or logs. Set `maxTotalJpyc` from the amount authorized for the current
operation, not from the wallet balance. Keep conservative per-call and session
limits even when Steward applies an additional signing policy.

`client.session` returns a new frozen snapshot on every read:

```js
// { spentAtomic: 2000000000000000000n, spentJpyc: '2' }
console.log(client.session);
```

Advanced consumers may import the named payment, guard, signer, catalog, and
executor helpers from the package root.
