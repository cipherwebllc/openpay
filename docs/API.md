# x402, API and agent payments

> The detailed API reference behind the [README](../README.md). Listing rules live in [LISTING_POLICY.md](./LISTING_POLICY.md).
> README の詳しい版です（x402・AI エージェント決済・API・料金表）。掲載ルールは [LISTING_POLICY.md](./LISTING_POLICY.md) にあります。

- [Checkout links](#checkout-links--リンクで決済を受け取る)
- [Pay-per-request APIs on Arc](#pay-per-request-apis-on-arc-x402--arc-の-usdc-で買える有料-api)
- [x402 / API / agent payments](#x402--api--agent-payments)
- [Japan Web3 Directory API](#japan-web3-directory-api)
- [JPYC Shops API](#jpyc-shops-api)

## Checkout links · リンクで決済を受け取る

`https://open-pay.jp/ja/checkout?to=…&token=jpyc&items=…` opens a JPYC / USDC payment page from URL parameters alone — only the receiving address is needed (no API key, no sign-up). After payment the page redirects to `success_url` with `tx_hash` and related values; those can be tampered with, so verify the payment on-chain. There is no webhook. Parameters, the redirect fields and the on-chain verification steps (with a Node.js example) are in [CHECKOUT.md](./CHECKOUT.md) (Japanese).

URL のパラメーターだけで支払いページを開けるリンクです。パラメーター・支払い後に返る値・オンチェーンで入金を確かめる手順は [CHECKOUT.md](./CHECKOUT.md) にあります。

## Pay-per-request APIs on Arc (x402) · Arc の USDC で買える有料 API

Every USDC-priced API on open-pay.jp answers `402` with **two ways to pay the same price: USDC on Base, or USDC on [Arc](https://www.arc.io/)** (`eip155:5042`).
The Arc option settles through the **Circle Gateway x402 facilitator** (`GatewayWalletBatched`): the buyer pays from a Gateway balance with no gas, and content is released only after the facilitator's verify + settle succeed.
Live on Arc mainnet since 2026-09-17 — see it without a wallet:

```bash
curl -si https://open-pay.jp/api/paid/hello | grep -i '^payment-required:' | cut -d' ' -f2 | base64 -d
# → accepts: [ eip155:8453 (USD Coin), eip155:5042 (GatewayWalletBatched) ] — same amount, same payee
```

Buy with Arc USDC from a browser wallet (no private key in the script): `node scripts/arc-gateway-buyer-smoke.mjs` · Catalogue: [`/openapi.json`](https://open-pay.jp/openapi.json) · [`/llms.txt`](https://open-pay.jp/llms.txt) · Runbook: [`docs/DEPLOY_CHECKLIST.md`](./DEPLOY_CHECKLIST.md) §14.8

## x402 / API / agent payments

OpenPay includes **experimental** x402 protocol support for per-request paid API endpoints (AI agent / API use cases — separate from the human checkout flow).

`GET /api/paid/hello` returns HTTP 402 (x402 v1 + v2 dual-stack); clients (e.g. `x402-fetch`) sign an EIP-3009 authorization and retry.

OpenPay verifies + settles via an external facilitator (`X402_FACILITATOR_URL`; production uses payai — x402.org cannot settle Base mainnet) before returning content.

**When the outcome of a settlement is unknown** (the facilitator timed out, gave no verdict, or reported `settlement_pending`), these USDC endpoints answer `503 payment_facility_unavailable` without payment terms and add a `settlement` object: `status` (`pending` when the transaction is known, otherwise `unknown`), `network`, `payer`, `payTo`, `amount` (the signed amount, atomic units), `authorizationNonce`, `validBefore`, `transaction`. The payment may already have been settled, so **check it before you sign a new one**:

- Base: look up `transaction`, or call `authorizationState(payer, authorizationNonce)` on the USDC contract. `true` means the authorization was used (or cancelled by its payer). `false` rules the payment out only when you read it at a finalized block whose timestamp is `validBefore` or later; until then, treat the outcome as unknown.
- Arc: `GET https://gateway-api.circle.com/v1/x402/transfers?from=<payer>&nonce=<authorizationNonce>` (`gateway-api-testnet.circle.com` for Arc testnet).

Sending the same signed header again cannot charge you twice (a nonce can be used only once), but a `402` in reply to it does not mean that the first payment failed. A newly signed payment is a separate charge. If the payment was settled and you did not receive the content, contact info@cipher-web.com with the `settlement` object.

A `503` from the endpoint without `settlement` means that this request did not submit a payment. If you get no answer at all, or a gateway error (`502`, `504`) without this JSON body, treat the outcome as unknown too. The answer to a paid request can take a minute or more.

The same vanilla path also sells `GET /api/paid/usdc/japan-web3-directory[/search|/:slug]` and `GET /api/paid/usdc/stores` in USDC on Base (no OpenPay fee; listed on x402scan).

Setting `X402_VANILLA_FACILITATOR=cdp` (with `CDP_API_KEY_ID`/`CDP_API_KEY_SECRET`) routes verify/settle for these USDC endpoints through the Coinbase CDP facilitator instead, which auto-indexes discoverable endpoints into the x402 Bazaar and agentic.market; unset, behavior is unchanged.

With `ENABLE_X402_ARC_GATEWAY=1` the same endpoints also accept **USDC on Arc** (`eip155:5042`): the x402 v2 challenge lists a second `accepts` entry that is verified and settled through the Circle Gateway x402 facilitator (`GatewayWalletBatched` domain; buyers pay gaslessly from a Gateway balance, the seller is credited in its Gateway balance, no OpenPay fee).

Base remains the CDP/Bazaar rail and is unchanged.

Third-party listings that sell in USDC too (dual-rail, relayed by `/api/x402/relay/*`) get the same Arc option when the seller also opts in (`usdc.arc` on the listing), serves the listing with the no-code `x402-jpyc-gateway` (the `openpay-x402-sdk` gate keeps Base only), and `ENABLE_X402_DUAL_RAIL_ARC=1`: the relay's requirements add an Arc face (x402 v2 only, same amount and payee as Base) settled through Circle Gateway (buyers pre-deposit into Gateway and sign with an EOA), and revenue lands in the seller's Gateway balance, which the seller withdraws. OpenPay takes no fee. The catalog JSON's `usdc` field does not say whether a listing offers Arc; read the 402's `accepts`.

The owner of a dual-rail listing can also register how it appears in the CDP Bazaar: `GET`/`PUT`/`DELETE /api/facilitator/resources/:id/bazaar` (SIWE, owner only). `PUT` gets `409 usdc_not_enabled` on listings without a `usdc` face, and replaces the whole entry: `description` (one line, up to 480 characters; CDP rejects verify and settle when the description is over 500), `tags` (up to 5, each 1–32 printable ASCII characters, no duplicates ignoring case), `output` (`example`, a JSON object, and an optional JSON Schema `schema` for it, nested up to 32 levels) and `discoverable` (default `true`). The whole entry is capped at 16 KiB, unknown fields are rejected, and text that reads like instructions to an agent (for example "ignore previous instructions") is rejected with `instruction_like_text`. OpenPay does not check the example against the schema; CDP does, and a mismatch rejects the listing only. With `discoverable: false` the relay stops declaring the listing to the Bazaar, so CDP does not index it; a listing CDP has already indexed stays until CDP drops it (CDP has no delisting; it drops listings with no settlement for 30 days). CDP updates a listing from the metadata that the seller's URL returns with its `402` when the next payment settles: on 2026-12-22 the `tags` and output `example` in a listing came from the `PAYMENT-REQUIRED` header, and an entry that only the relay sent did not show up. So the `paymentRequiredHeader` from `GET /api/x402/relay/requirements` (and the one under `arc`) carries the entry's `description`, `tags` and output `example`. Sellers that serve that header as is, such as the SDK and the gateway, need nothing else; sellers that build their own header must put the same metadata in it. The `schema` is only sent to CDP with verify and settle, never put in the header, so do not expect it in the listing. Keep the description, tags and example under about 800 bytes together (a Japanese character is 3 bytes, and a long URL leaves less room): when either header would be longer than 3,072 characters (the one under `arc` is the longer), the whole entry is left out of both. An oversized header can stop buyers from paying, because a proxy in front of the seller may refuse the `402` (nginx allows 4 or 8 KB for all response headers by default). Sellers cache the requirements (5 minutes in the SDK, up to 30 minutes in the gateway), so settle once your `402` shows the new entry. Without an entry, with `discoverable: false`, or when the entry cannot be read, the header has the listing's own description and a minimal `GET` declaration, as before. The listing URL, price and payees are still edited with `PATCH /api/facilitator/resources/:id`. The relay's `verify` and `settle` are limited to 60 requests per 60 seconds per client IP; requests from a Cloudflare Worker on another zone are counted per calling zone (the `CF-Worker` header Cloudflare sets) instead, because all such Workers reach OpenPay from one IP. CDP's answer about the listing comes back in the `EXTENSION-RESPONSES` header of the relay's verify and settle responses (base64 JSON; `bazaar.status` is `success`, `processing` or `rejected`, with `bazaar.rejectedReason`); the header is for the seller and must not be passed on to buyers.

**Client interoperability (verified with real settlements, 2026-07-29/30):** the Base USDC products are standard x402 (exact scheme) and were purchased end-to-end with the official clients `x402-fetch` 1.2 (v1 `X-PAYMENT`) and `@x402/fetch` 2.20 (v2 `PAYMENT-SIGNATURE`).

The JPYC products use OpenPay's forwarder-split and require `openpay-x402-sdk` / `openpay-x402-mcp`; standard clients reject them safely **before signing** (the v1 client stops at schema validation because `eip155:137` is not in its network enum), so no funds can move.

Note that `@x402/mcp`'s buyer side wraps MCP tool calls (`mcp://tool/…`) and does not target plain HTTP endpoints. The client only signs — the facilitator submits the on-chain tx and pays gas, so agents need **no native gas** on the target chain.

**OpenPay's distinct angle — JPYC support.** The wider x402 ecosystem is largely USDC-only (Coinbase's reference and most public servers).

OpenPay's x402 server also accepts **JPYC v3 on Polygon / Polygon Amoy**, making it usable for **JPY-denominated agent / API billing** without routing through a USD asset. USDC on Base / Base-Sepolia is also supported.

**Managed JPYC facilitator + discovery** (flag-gated `NEXT_PUBLIC_ENABLE_X402_FACILITATOR` — **live in production** with real settlements; code default off).

Beyond *using* an external facilitator, OpenPay can run its **own** JPYC x402 facilitator: `GET /api/facilitator/supported`, `POST /api/facilitator/verify`, `POST /api/facilitator/settle`, first-party paid resources (`GET /api/paid/demo`, `GET /api/paid/stores`), a discovery catalog (`GET /api/discovery` + `/discovery` page) and SIWE-gated resource management — owners register, edit, and remove their own listings (`POST /api/facilitator/resources`, `PATCH`/`DELETE /api/facilitator/resources/:id`; removal is a soft-delete that drops the listing from the catalog while retaining the record for settlement audit, and only the owning wallet — `merchant === SIWE session` — may edit or remove).

`scripts/x402-buyer-example.mjs` is a single-file buyer example using the npm packages `openpay-x402-sdk` and `viem` for the first-party demo.

It collects a **1% facilitator fee (1 JPYC minimum), added on the buyer's side** — the seller receives the listed amount in full — **non-custodially**: settlement reuses OpenPay's existing EIP-3009 forwarder (`settle()` atomically splits seller + fee in one tx; the relayer only pays gas and never touches JPYC).

Each settlement returns an OpenPay-signed **receipt** verifiable offline (`POST /api/facilitator/verify-receipt`; the signer is published in `/supported`).

Because the split needs an OpenPay-flavored authorization, **vanilla single-auth x402 clients are not yet compatible** (Phase 2).

Registration is **abuse-moderated** — a listing must actually be payment-gated, so the server best-effort probes the URL and rejects ones that return `200` to anyone, and **scheme-checked** — a URL whose 402 advertises a non-OpenPay facilitator (e.g. USDC/Base accepts) is rejected with `gate_not_openpay` plus a copy-paste self-contained JPYC gate snippet, so the catalog promise ("payable in JPYC") stays true (registrants also attest they have the right to charge and gate it). The URL must be written in **canonical form**: exactly as the WHATWG URL parser serializes it (lowercase host, no default port, a path of at least `/`, no `.`/`..` segments), with no fragment, no credentials, no trailing dot after the host name, no empty `?`, and RFC 3986-normalized percent-escapes in the path (every `%` followed by two hex digits, unreserved characters unescaped, uppercase hex; `|` and `^` written as `%7C` and `%5E`). A URL that passes the basic input checks (otherwise `400 invalid_url`) but is written in another spelling is rejected with `400 url_not_canonical`, and the response carries the accepted spelling in `canonical` when there is one. This applies to new registrations and to edits that change the URL (a listing saved earlier in another spelling can still be edited as long as its URL stays the same), so two new registrations cannot differ only in these spellings. Differences that may name a different target are not compared: the query string, the case of the path, a trailing `/` on the path, `//`, `http` versus `https`, and percent-escaped reserved characters (`/items:search` and `/items%3Asearch` are both accepted). Listings saved before this check are not re-examined. When the probe gets an OpenPay 402, its JPYC accept must match the registration (recipient `extra.openpay.merchant`, network, JPYC asset and forwarder), otherwise the registration is rejected with `gate_accept_mismatch` (this stops misconfigured gates and listings that reuse someone else's 402; a gate built to echo the registered recipient still passes). When the probe is inconclusive (404, 3xx, timeout, 5xx — for example a gate that cannot start before it has its listing ID), the registration is accepted but the listing stays out of the public catalog until the hourly check first sees a valid OpenPay 402; its exact-ID lookup (`/api/discovery/{id}`) still answers so the seller's gate can start. An edit that changes the listing URL (`PATCH`) is treated like a new registration: an OpenPay 402 at the new URL must match the listing as saved (otherwise `gate_accept_mismatch` and nothing is saved — so changing the URL and the recipient in one edit fails while the new gate still returns the old recipient; change the URL first, then the recipient), and an inconclusive probe saves the edit but takes a live listing out of the public catalog until the hourly check sees a valid OpenPay 402 at the new URL. Edits that keep the URL (description, price, recipient) are not matched at edit time; the hourly check matches the recipient afterwards. Successful exact-ID lookups are edge-cached for up to 5 minutes (errors are never cached), so a listing change can take that long, plus the gate's own 5-minute cache, to reach seller gates: after a price edit the gate keeps serving the old price and SDK/MCP buyers that compare it with `/api/discovery` decline to pay until it catches up, a stopped or hidden listing can keep selling until then, and right after a recipient change a gate already pinned to the new recipient stops selling rather than paying the old one. The USDC requirements (`/api/x402/relay/requirements`) are not cached, so a gate that re-fetches them after a `409` always gets the current terms. The probe is **SSRF-hardened** (private/loopback/link-local hosts blocked, including IPv4-mapped IPv6 forms, and DNS-rebinding is re-checked at connect time).

**Per-job payment URLs (`pathRule`, reviewed listings only).** Catalog admission is by exact URL. The one exception: a listing that OpenPay reviewed individually may carry `pathRule: { prefix, idPrefix, idLength }` in `GET /api/discovery` and `GET /api/discovery/:id`. Its `resource` is then one example, and any URL on the same origin whose path is `prefix` + `idPrefix` + exactly `idLength` characters of `A-Z a-z 0-9 _ -` (no query, fragment, port or user info) is payable on the same listed terms. Sellers cannot add a rule themselves; rules live in the server-only `X402_REVIEWED_PATH_RULES` setting, and a rule is published only while the listing's URL and recipient are exactly the reviewed values (while either differs, the listing is an ordinary one-URL listing). Buyers need `openpay-x402-sdk` 0.13.0 / `openpay-x402-mcp` 0.21.0 or later to pay such URLs (older versions ignore the field and keep exact-URL admission). A buyer should pay a per-job URL only when the seller's own API returned it for the buyer's own request. In the operator's settlement ledger these URLs are stored with the job ID cut to its first 6 characters, together with `pathTag` (the first 8 hex digits of the SHA-256 of the full path, the same tag the buyer's purchase history shows), and next to the listing ID when the purchase can be attributed to that listing.

The public catalog is edge-cached and its KV reads are bounded-concurrency, so it stays responsive under agent polling. Disclosed fee numbers are pinned in `lib/legal.ts` `DISCLOSED_X402_FEE` with a divergence fence.

Plan: `plans/x402-jpyc-facilitator.md`; go-live runbook: `docs/DEPLOY_CHECKLIST.md` §14.

The catalog's `verifiedAt` is the last time OpenPay's automated re-check passed, not a static label or a human review: an hourly maintenance loop re-probes first-party and registered x402 URLs with the same SSRF protections, records the last successful check, and temporarily hides a listing after three confirmed contract violations. Neither the registration probe nor these re-checks prove that the seller controls the URL. For a third-party URL, `openpay-x402-sdk` (and `openpay-x402-mcp`, which uses it) requires the live 402 to match the listing field by field before signing (`catalog_accept_mismatch`); that check protects the buyer's payment, not the listing itself.

Transient network, rate-limit, authentication, Cloudflare-challenge, and server failures do not count toward hiding; a later valid OpenPay 402 restores the listing automatically.
Listing rules (what may be listed, reverification, prohibited listings) are in [LISTING_POLICY.md](./LISTING_POLICY.md).

**Agent order** (flag-gated `ENABLE_AGENT_ORDER`, **server-only, default OFF — fully inert**, additionally requires `NEXT_PUBLIC_ENABLE_X402_FACILITATOR` + `NEXT_PUBLIC_ENABLE_ORDER_RELAY`). Turns a `@handle` mobile-order shop into something an AI agent can order from end-to-end.

`GET /api/agent-order/menu?h=<handle>` returns the shop's **public** menu (item ids, names, prices, `hasOptions`); `GET /api/agent-order/pay?h=&cart=&table=&pickupAt=` is an x402 resource where the cart (`base64url([{id,qty}])`) is **priced by the server from the menu** (never from a client-supplied amount) — items with options are rejected (`item_has_options`) in v1.

The 402 `accepts` use the same forwarder-split rail (buyer-side 1% fee, `payTo` = the shop's `config.to`), so payment goes through the unchanged `x402_pay` path.

`pickupAt` (ms) is advisory: on a preorder shop with time controls on, a value outside the shop's pickup slots (earliest-lead / last-order window, 15-minute grid) is normalized to the nearest slot when the paid order is stored, not rejected.

The settled `200` `pickupAt` is authoritative (with the agent's original value as `pickupAtRequested` when it differs); `pickupAtEstimate` in the 402 challenge is advisory and may move later if the payment lands after a slot boundary.

Before settlement, the route stores an immutable order snapshot for 24 hours, bound to the payment authorization; a reservation storage failure returns `503 storage_unavailable` without settling.

Already-consumed authorizations without an existing agent binding, and human recover claims, are rejected with the existing `402 payment_invalid` challenge.

After settlement, an internal finalizer verifies the exact forwarder `Settled` event and atomically registers the reserved order.

Public `/api/order/notify` rejects a reserved authorization with `409 reserved_order`.

The legacy notify path runs only when a payment header is redelivered and no reservation is found for it (`missing`). New payments always reserve before settlement, so this is a compatibility exception; redelivery records have a 30-minute TTL (set when created and again when promoted), so records from before reservations were introduced (merged 2026-09-24) are gone. If registration fails on this path, the response is still `200` with `orderRegistered: false`, but it carries neither `paymentSettled` nor `repair`. The payment is settled all the same: **do not call `x402_pay` again**; keep the `txHash` for manual follow-up with the shop.

If registration fails on the new path, payment remains successful (`200`, `paymentSettled: true`, `orderRegistered: false`, `txHash`), with `repair: {action: "do_not_pay_again", retryWithSameHeader, txHash}`. **Do not call `x402_pay` again:** it signs a new payment.

`retryWithSameHeader: true` means replaying the identical signed payment header can repair registration; `false` means that retry cannot repair the identified conflict and the `txHash` is needed for investigation.

Recovery is request-driven, not a background job; the 24-hour snapshot does not extend the status lookup's 10,000-block hash-discovery window. Plan: `plans/a2b-agent-order-reservation.md`.

The `openpay-x402-mcp` package (≥ 0.9.0) has two explicit profiles.

`openpay-order-mcp` is the keyless human-pays profile: it exposes four tools — free shop discovery with `find_shops`, then `order_menu`, `order_summary`, and `createOrderLink`; the customer opens the returned link and pays from their own wallet.

Run it with `npx --yes --package=openpay-x402-mcp -- openpay-order-mcp`.

The full `openpay-x402-mcp` profile exposes nine tools: the unchanged previous seven plus `find_shops` and the guarded paid-search convenience tool `search_shops` for agents that perform autonomous x402 payments.
Node.js developers can use the `openpay-x402-sdk` npm package for guarded discovery, quotes, and x402 payments without MCP.
First-party paid resources are dual-stack: v1 buyers still use the JSON 402 body + `X-PAYMENT` / `X-PAYMENT-RESPONSE`, while v2 buyers can use `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, and `PAYMENT-RESPONSE` headers.

Vanilla v2 clients still need to construct the OpenPay forwarder nonce from `extra.openpay.commitVersion`; without that OpenPay-aware payload, settle rejects the payment.
Local MCP buyers can use [`packages/x402-mcp`](../packages/x402-mcp) for guarded JPYC x402 discovery, quote, and pay tools.

| Network | Asset | Status |
|---|---|---|
| `base` | USDC (Circle native) | mainnet |
| `base-sepolia` | USDC (Circle native testnet) | testnet (default) |
| `polygon` | JPYC v3 | mainnet (verified) |
| `polygon-amoy` | JPYC v3 (testnet) | testnet |

**Scope notes (different from the human checkout flow).** A paid route is pinned to **one (network, asset)** pair — agents must hold the token on that exact chain.

The human checkout's Circle CCTP V2 / Gateway cross-chain bridging is **not** part of the x402 path (bridge overhead exceeds typical per-request micropayment value). Choose the network per route via `X402_NETWORK`.

Wrap your own paid route in two lines:

```ts
import { withX402Payment } from '@/lib/x402/middleware';
export const GET = withX402Payment(async () => NextResponse.json({ ok: true }));
```

Configure via `X402_*` env vars (see `.env.local.example`).

## Japan Web3 Directory API

The Japan Web3 Directory is a flag-gated structured dataset for discovering services connected to Japan's JPYC, USDC, Web3, and AI-agent ecosystem.

Human-readable cards are available at `/ja/directory` and `/en/directory`; agents can use the JSON APIs and the OpenAPI 3.1 document at `GET /api/openapi.json`. `NEXT_PUBLIC_ENABLE_WEB3_DIRECTORY` is off by default, and paid routes additionally require the x402 facilitator flag.

### Data policy

Facts and OpenPay-written editorial summaries are kept separate. Unknown capabilities stay `false` or empty instead of being inferred, and only `published` records are returned. The five permitted source classes are:

1. Official product or organization websites.
2. Official documentation and help centers.
3. Official announcements and press releases.
4. Official source-code repositories.
5. Operator-reviewed manual submissions from the service owner or maintainer.

Do not add data through unauthorized scraping, access-control or paywall bypasses, copied third-party descriptions, personal data, rumors, or unsupported claims.

A source URL, attribution, and verification date are required; current conditions must still be checked with the cited source.

### Endpoints and prices

| Access | Endpoint | Result | Price |
|---|---|---|---:|
| Free | `GET /api/directory?limit=5` | Published teaser list (maximum 5 records) | Free |
| Free | `GET /api/directory/categories` | Published category counts | Free |
| Free | `GET /api/directory/tags` | Published tag counts | Free |
| Schema | `GET /api/openapi.json` | OpenAPI 3.1 for free and paid routes (also served at `GET /openapi.json` for x402 indexers) | Free |
| x402 | `GET /api/paid/japan-web3-directory` | Full published list | 2 JPYC |
| x402 (USDC) | `GET /api/paid/usdc/japan-web3-directory` | Full published list — standard x402, USDC on Base mainnet, no OpenPay fee (listed price is the full charge) | 0.02 USDC |
| x402 (USDC) | `GET /api/paid/usdc/japan-web3-directory/search` | Filtered search — standard x402, USDC on Base mainnet, no OpenPay fee | 0.02 USDC |
| x402 (USDC) | `GET /api/paid/usdc/japan-web3-directory/:slug` | One published record — standard x402, USDC, no OpenPay fee; unknown slugs return 404 before any payment | 0.01 USDC |
| x402 (USDC) | `GET /api/paid/usdc/jpyc/supply` | JPYC Supply by Chain — current contract-reported totalSupply per chain (Polygon / Kaia / Avalanche / Ethereum) with the observed block number | 0.002 USDC |
| x402 (USDC) | `GET /api/paid/usdc/jpyc/balance?address=` | JPYC Wallet Balance — current balanceOf of any address across chains with the observed block number | 0.002 USDC |
| x402 (USDC) | `GET /api/paid/usdc/jpyc/transfers?chain=` | Recent JPYC Transfers — Transfer events on one chain within an ≈1-hour window ending at head - depth (64 blocks on Polygon/Ethereum; 2 blocks on Kaia/Avalanche); snapshot newest first, cursor delta oldest first; optional address filter. Wait for that depth before checking a payment | 0.005 USDC |
| x402 (USDC) | `GET /api/paid/usdc/jpyc/activity?chain=polygon&window=24h` | JPYC Network Activity — approximately 24 hours of metrics computed hourly from finalized Polygon buckets; exact range in response. Free `/api/jpyc/activity/preview?chain=polygon`; buy again when observedAt advances and before expiresAt | 0.01 USDC |
| x402 | `GET /api/paid/japan-web3-directory/search` | Filtered search | 2 JPYC |
| x402 | `GET /api/paid/japan-web3-directory/:slug` | One published record | 1 JPYC |

The managed facilitator adds its disclosed **1% fee (minimum 1 JPYC) on the buyer's side**; the listed dataset price is paid to the seller in full. Search accepts allowlisted filters such as `keyword`, `category`, `token`, `chain`, `language`, and the `supports*` capabilities.

See the OpenAPI document for the complete query schema and response envelope.

Inspect the payment challenge without paying:

```bash
curl -i https://open-pay.jp/api/paid/japan-web3-directory
```

The response is HTTP 402 and includes the payable `accepts` requirements. To sign, pay, and retry with Node.js 22+, install `openpay-x402-sdk` and `viem` in your working directory, then use the single-file [`scripts/x402-buyer-example.mjs`](../scripts/x402-buyer-example.mjs):

```bash
npm install openpay-x402-sdk viem
curl -fsSL https://raw.githubusercontent.com/cipherwebllc/openpay/main/scripts/x402-buyer-example.mjs -o x402-buyer-example.mjs
BUYER_PRIVATE_KEY=0x... RESOURCE_URL=https://open-pay.jp/api/paid/japan-web3-directory node x402-buyer-example.mjs
```

Use a dedicated buyer wallet, start on testnet, and fund it only with the amount needed for the request.

### MCP use

The existing `openpay-x402-mcp` flow needs no package-specific directory tool: call `discovery_search` to find the list or search resource, then use `x402_pay` to inspect the quote and make the guarded JPYC payment.

Dedicated names such as `search_japan_web3_directory` are a possible future convenience API, not currently exposed tools.

### Adding or updating data

Directory records live in [`lib/directory/data.ts`](../lib/directory/data.ts). Submit a code PR with the factual fields, an allowed primary source, attribution, and verification date.

New records move through `draft` → `review` → `published`; use `rejected` when review fails and `archived` when a previously published service should no longer appear. API and UI publication is always limited to `published` records.

Directory source URLs are checked once per UTC day by the same maintenance cron. API items add `sourceCheckedAt` and three-valued `sourceOk` (`null` means no current result for that exact URL).

This is only a reachability check and does not establish that the directory information is true; the editorial `verifiedAt` remains a separate human-review date.

Source names, trademarks, linked content, and third-party database rights remain with their respective owners.

OpenPay's original code is MIT-licensed, but that does not grant a blanket license to reuse third-party source content; each API response includes its own attribution and license notice.

The directory is informational, may be incomplete or stale, and is not an endorsement or financial, legal, tax, or investment advice. Verify availability, supported networks, token contracts, fees, and regulatory eligibility with the cited official source before acting.

## JPYC Shops API

The Shops API uses a “discovery is free, data is paid” model. AI agents can find a shop handle and current three-valued ordering availability without a key or payment, then continue into the existing free menu and human-pays ordering flow.

Richer discovery data and filters remain behind the paid x402 search. Listings are strictly opt-in: a shop appears only after its owner selects the AI-agent listing option and republishes.

Responses use only information the shop has already made public, exclude phone numbers, and include per-shop attribution plus a bilingual license notice.

Shops can opt out by clearing the option and republishing; the index and materialized search summary are deleted, with shared-cache removal taking up to about 90 seconds.

The feature is default-off and requires all four guards: `NEXT_PUBLIC_ENABLE_SHOPS_API`, `NEXT_PUBLIC_ENABLE_X402_FACILITATOR`, `NEXT_PUBLIC_ENABLE_ORDER_RELAY`, and server-only `ENABLE_AGENT_ORDER`.

The “verified” foundation differs by dataset: Shops are built from owner opt-in materialized records and live availability snapshots, while the x402 catalog and Directory cited sources are continuously rechecked by the maintenance cron described above.

A source reachability result is never presented as proof that its factual claims are true.

| Access | Endpoint | Result | Price |
|---|---|---|---:|
| Free | `GET /api/shops` | Listing count plus the fixed first three samples (`name` / `mode` only) | Free |
| Free | `GET /api/shops/find?q=&limit=10` | Name-only discovery with `handle` / `name` / `mode` / `acceptingNow` (maximum 10) | Free |
| x402 | `GET /api/paid/jpyc-shops/search` | Filtered shop search with live ordering availability | 2 JPYC |
| Free | `GET /api/agent-order/menu?h=<handle>` | Full public menu for a returned shop | Free |
| Schema | `GET /api/openapi.json` | OpenAPI 3.1 for free and paid routes (also served at `GET /openapi.json` for x402 indexers) | Free |

The free find endpoint accepts optional `q` (case-insensitive partial shop-name match) and `limit` (default and maximum 10). Its items contain exactly four fields: `handle`, `name`, `mode`, and `acceptingNow`.

Address, opening-time fields, menu summary, `dineIn` / `mode` filtering, and live-state details are reserved for the paid search.

The paid search accepts `q`, `mode`, `dineIn`, `acceptingNow`, `limit` (maximum 20), and `offset`.

`acceptingNow` is intentionally three-valued: `true` means every required check definitely passes; `false` means a definite stop condition applies (static stop, pause, time boundary, no pickup slot, unavailable forwarder, or all menu items sold out); `null` means a live read failed or legacy summary data is insufficient to decide.

Filtering with `acceptingNow=true` returns only `true` and never includes `null`.

Inspect the 2 JPYC payment challenge without paying:

```bash
curl -i 'https://open-pay.jp/api/paid/jpyc-shops/search?q=cafe&acceptingNow=true&limit=10'
```

The managed facilitator adds its disclosed 1% fee (minimum 1 JPYC) on the buyer's side. After payment, use each result's `pageUrl` to recheck current shop details and `menuUrl` to retrieve the free public menu.

Shops API data is licensed for search and ordering assistance; resale or bulk redistribution of the dataset itself is restricted.
