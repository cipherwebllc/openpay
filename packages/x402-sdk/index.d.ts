import type { Address, Hex, PublicClient } from 'viem';

export type JpycAmount = string | number;

export interface StewardOptions {
  url: string;
  tenant: string;
  apiKey: string;
  agentId: string;
  agentAddress: string;
  signerId: string;
  signerSecret: string;
}

export interface PaymentTypedData {
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: Address;
  };
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: {
    from: Address;
    to: Address;
    value: bigint;
    validAfter: bigint;
    validBefore: bigint;
    nonce: Hex;
  };
}

export interface PaymentSigner {
  readonly mode?: string;
  readonly address: Address;
  signTypedData(typedData: PaymentTypedData): Hex | Promise<Hex>;
}

export interface SpendStore {
  /**
   * Return the atomic JPYC spent for the key, `'0'` when no record exists, or
   * `null` only on read failure. `null` fails closed (payments are refused),
   * so an absent entry must be reported as `'0'`, never `null`.
   */
  load(key: string): Promise<string | null>;
  /**
   * Atomically check the limit and reserve an authorization before it is sent.
   * Custom legacy stores may omit this method; new cross-process stores should
   * implement it to avoid lost updates.
   */
  reserve?(
    key: string,
    amountAtomic: string,
    limitAtomic: string,
    reservation: SpendReservation,
  ): Promise<SpendReservationResult>;
  /** Mark reservation metadata confirmed without reducing the reserved total. */
  confirm?(id: string): Promise<boolean>;
  /** Persist the new cumulative atomic amount. Failures must not throw. */
  save(key: string, atomicString: string): Promise<void>;
}

export interface SpendReservation {
  id: string;
  payer: Address;
  network: string;
  asset: Address;
  validBefore: string;
}

export type SpendReservationResult =
  | { ok: true; totalAtomic: string }
  | {
      ok: false;
      reason: 'limit_exceeded' | 'unavailable';
      totalAtomic?: string;
      /**
       * Operator-facing hint for `unavailable`, present only when the block came from the
       * lock file (it names the lock path). Never parse it; it is diagnostic text.
       */
      detail?: string;
    };

export type PaymentLookup = (
  hostname: string,
) => Promise<Array<{ address: string; family?: number }>>;

export interface FileSpendStoreOptions {
  path?: string;
  fsImpl?: {
    readFile(path: string, encoding: 'utf8'): Promise<string>;
    mkdir(path: string, options: { recursive: true }): Promise<unknown>;
    writeFile(
      path: string,
      data: string,
      encoding: 'utf8',
    ): Promise<unknown>;
    open?(
      path: string,
      flags: 'wx',
    ): Promise<{ close(): Promise<unknown> }>;
    rename?(from: string, to: string): Promise<unknown>;
    unlink?(path: string): Promise<unknown>;
    /**
     * Required (together with `rename`) for taking over a lock left behind by a killed
     * process. When either is missing the takeover is disabled and the SDK warns once —
     * a stale lock then blocks budgeted payments until it is removed by hand.
     */
    stat?(path: string): Promise<{ mtimeMs?: number; mtime?: Date | number }>;
  };
}

/**
 * A spend lock older than this cannot belong to a live holder, so it may be taken over.
 * Exported so operators and tests can reason about the same window as the store.
 */
export const SPEND_LOCK_STALE_MS: number;

interface ClientCommonOptions {
  maxPerCallJpyc?: JpycAmount;
  maxSessionJpyc?: JpycAmount;
  maxDailyJpyc?: JpycAmount;
  maxTimeoutSeconds?: number;
  spendStore?: SpendStore;
  allowedHosts?: string;
  catalogTrust?: boolean;
  /**
   * Default `true`. With catalog trust on, a URL that is no listing's exact URL but fits exactly
   * one reviewed listing's `pathRule` is payable with that listing's terms. `false` keeps exact
   * URL matching only.
   */
  catalogPatternTrust?: boolean;
  discoveryUrl?: string;
  fetchImpl?: typeof globalThis.fetch;
  lookup?: PaymentLookup;
  requestTimeoutMs?: number;
  /**
   * Byte cap for the seller's response to the paid (X-PAYMENT) request. Default
   * `DEFAULT_MAX_PAID_BODY_BYTES` (16 MiB). Over the cap the stream is cancelled and
   * `pay()` returns a `PaidBodyTooLargeResult` instead of the body.
   */
  maxPaidBodyBytes?: number;
  nowSec?: () => number;
  now?: () => Date | number;
}

type NoSignerOptions = {
  privateKey?: undefined;
  steward?: undefined;
  signer?: undefined;
};

type PrivateKeyOptions = {
  privateKey: string;
  steward?: never;
  signer?: never;
};

type StewardSignerOptions = {
  privateKey?: never;
  steward: StewardOptions;
  signer?: never;
};

type CustomSignerOptions = {
  privateKey?: never;
  steward?: never;
  signer: PaymentSigner;
};

export type OpenPayClientOptions = ClientCommonOptions &
  (
    | NoSignerOptions
    | PrivateKeyOptions
    | StewardSignerOptions
    | CustomSignerOptions
  );

export interface RuntimeConfig {
  signerMode: 'env-key' | 'steward' | 'keystore';
  buyerPrivateKey: string | null;
  stewardApiKey: string | null;
  stewardSignerSecret: string | null;
  maxPerCallAtomic: bigint;
  maxSessionAtomic: bigint;
  maxDailyAtomic: bigint | null;
  /**
   * Maximum seller-declared authorization lifetime. Optional here so existing
   * consumers that construct RuntimeConfig manually remain source-compatible.
   */
  maxTimeoutSeconds?: number;
  allowedHosts: string[];
  catalogTrust: boolean;
  /**
   * Whether path rules of reviewed listings are honoured. Optional so existing consumers that
   * construct RuntimeConfig manually remain source-compatible; absent is read as `true`, and it
   * has no effect while `catalogTrust` is `false`.
   */
  catalogPatternTrust?: boolean;
  discoveryUrl: string;
}

export interface PaymentSession {
  spentAtomic: bigint;
}

export interface OpenPaySession {
  readonly spentAtomic: bigint;
  readonly spentJpyc: string;
}

export interface DiscoveryItem {
  /** Present for registered seller listings; obtain trusted gate pins from your own config. */
  id?: string;
  /** Short display name (first-party, or seller-provided). */
  title?: string;
  /** One line describing when an agent should buy this resource (optional). */
  trigger?: string;
  resource: string;
  /**
   * Present only on listings OpenPay has reviewed for per-job payment URLs. The listing then also
   * covers every URL on the origin of `resource` whose path is `prefix` followed by `idPrefix` and
   * exactly `idLength` characters of `[A-Za-z0-9_-]`, with no query. `resource` is one such URL.
   */
  pathRule?: PathRule;
  description?: string;
  category?: string;
  priceJpyc?: string;
  docsUrl?: string;
  license?: string;
  updatedAt?: string;
  network?: string;
  accepts: unknown[];
  verifiedAt?: number | null;
  [key: string]: unknown;
}

/** The path rule of a reviewed catalog listing (see `DiscoveryItem.pathRule`). */
export interface PathRule {
  /** Fixed path: starts and ends with `/`, 1 to 15 segments of `[A-Za-z0-9._~-]{1,64}`. */
  prefix: string;
  /** Fixed start of the identifier: 0 to 16 characters of `[A-Za-z0-9_-]`. */
  idPrefix: string;
  /** Number of `[A-Za-z0-9_-]` characters after `idPrefix`: an integer from 16 to 64. */
  idLength: number;
}

/** A path rule bound to the origin of its listing's own URL. */
export interface PathPattern extends PathRule {
  /** `new URL(listing.resource).origin`; must satisfy `isPathRuleOrigin`. */
  origin: string;
}

/**
 * `true` when a path rule may be bound to `origin`: `https://` followed by a lower-case DNS name of
 * two or more labels whose last label starts with a letter. An IP address, a single label such as
 * `localhost`, a trailing dot, a port, a path, user info and upper-case or Unicode spellings are
 * refused. A rule on any other origin matches nothing.
 */
export function isPathRuleOrigin(origin: unknown): boolean;

/** A catalog with more path rules than this is read as having none (exact URLs still match). */
export const MAX_CATALOG_PATTERNS: 200;
/**
 * Returns a frozen copy of a well-formed rule, or `null`. A rule with a missing, mistyped or
 * unknown field is refused.
 */
export function parsePathRule(rule: unknown): Readonly<PathRule> | null;
/**
 * `true` only when `rawUrl`, exactly as written, is `pattern.origin + pattern.prefix +
 * pattern.idPrefix` followed by `pattern.idLength` characters of `[A-Za-z0-9_-]`: https, no
 * userinfo, port, query or fragment, and no spelling that URL parsing would rewrite.
 * `parsedUrl` must be `new URL(rawUrl)`. The pattern is assumed to come from `parsePathRule`;
 * `false` when `pattern.origin` does not satisfy `isPathRuleOrigin`.
 */
export function matchPathRule(
  rawUrl: string,
  parsedUrl: URL,
  pattern: PathPattern,
): boolean;

export interface DiscoveryEnvelope {
  x402Version: number;
  items: DiscoveryItem[];
  [key: string]: unknown;
}

export interface ShopFindItem {
  handle: string;
  name: string;
  mode: 'storefront' | 'preorder';
  acceptingNow: boolean | null;
}

export interface ShopFindEnvelope {
  schemaVersion: '1.0';
  query: { q?: string; limit: number };
  items: ShopFindItem[];
  total: number;
  generatedAt: string;
  dataFreshness: {
    oldestUpdatedAt: string | null;
    newestUpdatedAt: string | null;
  };
  licenseNotice: string;
  attribution: string[];
  [key: string]: unknown;
}

export type FreeApiResult<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; status: number; error: string; body: unknown };

export interface GuardedQuote {
  url: string;
  status: number;
  ok: boolean;
  reasons: string[];
  priceJpyc: string | null;
  feeJpyc: string | null;
  totalJpyc: string | null;
  network: string | null;
  asset: Address | null;
  description?: string;
  /**
   * See `CatalogMatch`. Absent when the host is in `allowedHosts` or the URL was not admitted. A
   * refusal after the seller was contacted reports how the URL was admitted for that first
   * request, whatever the catalog Map holds by then.
   */
  catalogMatch?: CatalogMatch;
}

/**
 * How the catalog admitted a URL whose host is not in `allowedHosts`: `exact` when the URL is a
 * listing's own URL, `pattern` when it fits a reviewed listing's `pathRule`.
 */
export type CatalogMatch = 'exact' | 'pattern';

/**
 * `pay()` refuses with `reasons: ['previous_payment_unresolved']`, before any request to the seller,
 * while the authorization of an earlier payment for the same URL can still settle.
 */
export interface UnresolvedPaymentQuote extends GuardedQuote {
  ok: false;
  /** The network (CAIP-2) of the earlier payment. */
  network: string;
  /** The wallet that signed the earlier payment. */
  payer: Address;
  /** The earlier payment's EIP-3009 authorization nonce (on-chain `authorizationState`). */
  authorizationNonce: Hex;
  /** Unix seconds until which the earlier authorization can settle. */
  validBefore: string;
}

export interface InvalidChallengeQuote {
  url: string;
  status: number;
  ok: false;
  reasons: ['expected_402_with_accepts'];
  /** See `CatalogMatch`. Absent when the host is in `allowedHosts`. */
  catalogMatch?: CatalogMatch;
}

export type QuoteResult = GuardedQuote | InvalidChallengeQuote;

/**
 * Settlement truth for one paid call. `status: 200` alone is not evidence of settlement.
 * - `verified`: a receipt header was present and the facilitator signature bound it to this payment.
 * - `unverified`: a receipt header was present but unsigned, malformed, forged, or mismatched.
 * - `receipt_unavailable`: no receipt header, or the facilitator signer could not be resolved.
 */
export type SettlementStatus = 'verified' | 'unverified' | 'receipt_unavailable';

/** The `SettlementStatus` values as a runtime object (`unavailable` = `receipt_unavailable`). */
export const SETTLEMENT: {
  readonly verified: 'verified';
  readonly unverified: 'unverified';
  readonly unavailable: 'receipt_unavailable';
};

export interface PaymentResult {
  status: number;
  body: unknown;
  receipt: unknown;
  /**
   * Optional so objects built before this field existed stay source-compatible. Absent must be
   * read the same way as `receipt_unavailable`: no settlement was proven.
   */
  settlement?: SettlementStatus;
  /**
   * Set when the signed request was answered without the purchased content (a status outside
   * 200-299, or `paid_body_too_large`): the EIP-3009 authorization nonce of this payment. Check it
   * on chain before paying again. To detect `PaidBodyTooLargeResult`, use
   * `'error' in result && result.error === 'paid_body_too_large'`.
   */
  authorizationNonce?: Hex;
  /** Set together with `authorizationNonce`: Unix seconds until which this payment can settle. */
  validBefore?: string;
  /** Set together with `authorizationNonce`: the wallet that signed this payment. */
  payer?: Address;
  /** Set together with `authorizationNonce`: the network (CAIP-2) of this payment. */
  network?: string;
  /** See `CatalogMatch`. Absent when the host is in `allowedHosts`. */
  catalogMatch?: CatalogMatch;
}

/**
 * What `pay()` adds to the Error it throws once the signed request was handed to the transport
 * (connection loss, timeout, unreadable response). An Error without `paymentSent` was thrown
 * before that point, so no authorization left the process.
 */
export interface PaymentSentErrorFields {
  paymentSent: true;
  authorizationNonce: Hex;
  validBefore: string;
  payer: Address;
  network: string;
}

export interface PayOptions {
  maxTotalJpyc: JpycAmount;
  /**
   * Pay again although an earlier payment for this URL may still settle. The buyer can be charged
   * twice. Default `false`: such a call returns `previous_payment_unresolved`.
   */
  retryUnresolved?: boolean;
  /**
   * Abort it when you stop waiting for this call. Before the signed request is handed to the
   * transport, nothing is paid and the call returns `cancelled_before_payment`. Afterwards the
   * payment is not interrupted, but its result counts as not received: `pay()` for the same URL
   * returns `previous_payment_unresolved` until the authorization expires, even when the signal is
   * aborted after this call returned. Use a new signal for every call.
   */
  signal?: AbortSignal;
}

/**
 * Returned by `pay()` when the X-PAYMENT request was sent but the seller's response exceeded
 * `maxPaidBodyBytes`. The body was cancelled unread; the payment may still have settled, so
 * check `settlement`, `txHash` or `authorizationNonce` on chain before paying again.
 */
export interface PaidBodyTooLargeResult extends PaymentResult {
  body: null;
  settlement: SettlementStatus;
  error: 'paid_body_too_large';
  maxPaidBodyBytes: number;
  /** The settled transaction from a `verified` receipt; `null` for any other settlement. */
  txHash: Hex | null;
  /** The EIP-3009 authorization nonce of this payment (on-chain `authorizationState`). */
  authorizationNonce: Hex;
  note: string;
}

export interface OpenPayClient {
  discover(options?: {
    query?: string;
    category?: string;
  }): Promise<FreeApiResult<DiscoveryEnvelope>>;
  findShops(options?: {
    q?: string;
    limit?: number;
  }): Promise<FreeApiResult<ShopFindEnvelope>>;
  quote(url: string): Promise<QuoteResult>;
  pay(
    url: string,
    options: PayOptions,
  ): Promise<
    QuoteResult | UnresolvedPaymentQuote | PaymentResult | PaidBodyTooLargeResult
  >;
  readonly session: OpenPaySession;
}

export function createOpenPayClient(
  options?: OpenPayClientOptions,
): OpenPayClient;

export interface JpycGateOptions {
  resourceUrl: string;
  /** Trusted listing ID from your own seller dashboard/config; never a URL search result. */
  resourceId: string;
  /** Seller JPYC recipient (extra.openpay.merchant), NOT the forwarder payTo. */
  expectedRecipient: Address;
  openpayOrigin?: string;
  fetchImpl?: typeof globalThis.fetch;
  now?: () => number;
  /** Worst-case seller upstream duration; applies to both rails in createDualGate. Default: 60. */
  maxUpstreamSeconds?: number;
  /** Extra validity retained for settlement after upstream work. Default: 30. */
  settlementGraceSeconds?: number;
}

export interface JpycGatePaymentResponse {
  paymentResponseHeader: string;
}

export interface VerifiedJpycPayment {
  /**
   * Call once, and return a `Response` to the buyer as is. `402`: this settlement was refused and
   * not charged. `503` (`settlement_pending` / `settlement_unknown`): the payment may already have
   * been settled, so the body has no payment terms; do not turn it into a `402`. A later `402` for
   * the same signed payment does not mean that this one failed. Throws only when the USDC
   * requirements, fetched again after a relay `409`, are unavailable or do not match your pins.
   */
  settle(): Promise<Response | JpycGatePaymentResponse>;
}

export interface JpycGate {
  handle(request: Request): Promise<Response | JpycGatePaymentResponse>;
  verify(request: Request): Promise<Response | VerifiedJpycPayment>;
}

export function createJpycGate(options: JpycGateOptions): JpycGate;

/** uint256 identity; JS numbers and decimal strings are intentionally unsupported. */
export type LicenseTokenId = bigint | Hex;

export interface LicenseIdentity {
  chainId: number;
  contract: Address;
  tokenId: LicenseTokenId;
}

export type LicensePublicClient = Pick<PublicClient, 'getChainId' | 'getBlockNumber' | 'readContract'>;

/** Polygon/Amoy public RPC defaults; other chains require an explicit transport. */
export type LicenseTransport =
  | { rpcUrl?: string; publicClient?: never }
  | { rpcUrl?: never; publicClient: LicensePublicClient };

export interface ResolveLicenseOptions {
  /** OpenPay product ID: h_ followed by 32 lowercase hex digits. */
  product: string;
  /** Trusted descriptor authority; HTTPS only, even on localhost. Default https://open-pay.jp. */
  origin?: string;
  /** Must honor redirect: 'manual' and the AbortSignal. */
  fetch?: typeof globalThis.fetch;
}

export interface LicenseDescriptor {
  version: 1;
  productId: string;
  chainId: 137 | 80002;
  contract: Address;
  tokenId: Hex;
  transferable: boolean;
  termsUrl: string;
  termsVersion: string;
  supply: number;
  /** Display only; null means stock could not be read. */
  remaining: number | null;
  saleActive: boolean;
  registered: boolean;
  /** Store page link; null when the seller no longer has a public @handle (the license identity stays valid). */
  productUrl: string | null;
  /** Append the wallet address query parameter to check rights. */
  verifyUrl: string;
  sellerRole: 'operator' | 'third_party';
}

/** Validates the v1 descriptor, product echo and token derivation; rejects all redirects. */
export function resolveLicense(options: ResolveLicenseOptions): Promise<LicenseDescriptor>;

export type LicenseSelector =
  | (LicenseIdentity & { product?: never })
  | (ResolveLicenseOptions & { chainId?: never; contract?: never; tokenId?: never });

export type HasLicenseOptions = LicenseSelector & LicenseTransport & { address: Address };

export interface LicenseBalance {
  holder: boolean;
  balance: bigint;
  /** The block used for balanceOf, fetched without the viem block-number cache. */
  blockNumber: bigint;
}

export type LicenseErrorCode =
  | 'rpc_error' | 'network_error' | 'http_error' | 'redirect' | 'invalid_response'
  | 'nonce_store_error' | 'invalid_challenge' | 'challenge_expired'
  | 'invalid_signature' | 'invalid_nonce' | 'no_license'
  | 'invalid_session' | 'session_expired' | 'not_ready';

export class LicenseError extends Error {
  readonly code: LicenseErrorCode;
  constructor(code: LicenseErrorCode, message: string, options?: { cause?: unknown });
}

export class LicenseRpcError extends LicenseError {
  readonly code: 'rpc_error';
  constructor(message?: string, options?: { cause?: unknown });
}

/** RPC failures (including a wrong chain or malformed result) throw LicenseRpcError. */
export function hasLicense(options: HasLicenseOptions): Promise<LicenseBalance>;

export type LicenseNftStatus =
  | 'awaiting_finality' | 'pending' | 'submitted' | 'minted' | 'registered'
  | 'retryable' | 'needs_repair' | 'unknown';

export interface VerifyLicenseOptions {
  address: Address;
  /** OpenPay hosted product ID: h_ followed by 32 lowercase hex digits. */
  product: string;
  /** Trusted HTTPS authority. Default: https://open-pay.jp. HTTP only on localhost/127.0.0.1. */
  origin?: string;
  /** Must honor redirect: 'manual' and the AbortSignal. */
  fetch?: typeof globalThis.fetch;
}

export interface LicenseVerification {
  version: 1;
  address: Address;
  license: { chainId: number; contract: Address; tokenId: Hex; productId: string };
  /** null means UNKNOWN, never false. This status response is not authentication. */
  entitled: boolean | null;
  basis: 'purchase' | 'holder' | null;
  nft: { status: LicenseNftStatus; mintTxHash?: Hex };
  observedBlock?: string;
  checkedAt: string;
}

/** Validates the v1 response and address/product identity. Rejects all redirects. */
export function verifyLicense(options: VerifyLicenseOptions): Promise<LicenseVerification>;

export interface LicenseNonceRecord {
  message: string;
  /** Unix milliseconds. */
  expiresAt: number;
}

export interface LicenseNonceStore {
  /** Persist until expiresAt. Throw on failure. */
  set(nonce: string, record: LicenseNonceRecord): void | Promise<void>;
  /** Atomically return AND delete once across workers. Never implement as separate get/delete. */
  consume(nonce: string): LicenseNonceRecord | null | undefined | Promise<LicenseNonceRecord | null | undefined>;
}

export type LicenseGateOptions = LicenseSelector & LicenseTransport & {
  session: {
    /** Server-only random secret, at least 32 UTF-8 bytes. */
    secret: string;
    /** Seconds, 1–86400. Default 300. Ownership is cached for this lifetime. */
    ttlSeconds?: number;
    /** Your service's signing origin/session audience. Defaults to the top-level origin. */
    origin?: string;
  };
  /** Product form: descriptor authority (HTTPS only). Explicit identity: signing origin.
   * Defaults to https://open-pay.jp. Set session.origin to use a separate signing origin. */
  origin?: string;
  /** Single-line ASCII SIWE statement. */
  statement?: string;
  /** Default: a bounded in-memory store for this gate instance. */
  nonceStore?: LicenseNonceStore;
  /** Clock in Unix milliseconds. Default Date.now. */
  now?: () => number;
};

export interface LicenseSession {
  address: Address;
  tokenId: bigint;
  /** Unix seconds. */
  exp: number;
}

export interface LicenseGate {
  /** Resolve and cache the product identity for this gate's lifetime; no IO for explicit identity. */
  ready(): Promise<Readonly<LicenseDescriptor> | undefined>;
  /** An EIP-4361-style message, valid for five minutes. */
  challenge(address: Address): Promise<string>;
  /** EOA signature recovery, atomic nonce consumption, balanceOf, then HMAC session issuance. */
  verify(input: { message: string; signature: Hex }): Promise<string>;
  /** Synchronous signature/scope/expiry validation; no IO. Throws not_ready before discovery. */
  check(token: string): LicenseSession;
}

export function createLicenseGate(options: LicenseGateOptions): LicenseGate;

export interface DualGateOptions extends JpycGateOptions {
  /** Trusted USDC recipient (payTo); required even when equal to the JPYC recipient. */
  expectedUsdcRecipient: Address;
}

/**
 * Dual-rail seller gate: JPYC (Polygon, OpenPay facilitator) plus USDC (Base, standard x402
 * relayed to the CDP facilitator via OpenPay). If the USDC face cannot be fetched (relay off
 * or unavailable), the gate degrades to JPYC-only. Identity/recipient mismatches throw and log
 * before any 402 or payment call; they never trigger a rail fallback.
 * USDC authorizations are not resource-bound: all gate instances in one process share a pinned
 * chain/asset + payer/nonce ledger, lost on restart and not shared across processes/isolates.
 * JPYC claims remain per instance. USDC v1/v2 require the calling gate's upstream + settlement
 * validity margin before relay verify and before granting upstream work. Tentative verify failures
 * release the claim; after upstream is granted, it remains until validBefore even if upstream is
 * abandoned or settlement fails/has an unknown outcome. Holding after definitive rejection is
 * deliberate: retrying upstream requires a fresh nonce/signature. Claims do not reserve buyer
 * funds or guarantee settlement. USDC has no JPYC reservation token.
 */
export function createDualGate(options: DualGateOptions): JpycGate;

export interface ListingUsdcInput {
  /** USD price without a $ sign, up to 6 decimals (e.g. "0.005"). */
  priceUsd: string;
  /** USDC (Base) receiving address. Defaults to the JPYC payTo. */
  payTo?: string;
  /** Display name for x402 Bazaar search (max 60 chars). */
  serviceName?: string;
  /**
   * Seller consent, stored with the listing, to also accept USDC on Arc through Circle Gateway
   * (OpenPay refuses it when the USDC payTo is a contract). createDualGate in this SDK serves USDC
   * on Base only; it does not serve Arc payments.
   */
  arc?: boolean;
}

export interface ListingInput {
  url: string;
  description: string;
  /** Integer JPYC price as a string (e.g. "100"). */
  priceJpyc: string;
  category: string;
  /** Display name shown as the catalog heading (max 60 chars). */
  title?: string;
  /** When to use this resource: the one line an agent uses to decide to buy (max 200 chars). */
  trigger?: string;
  docsUrl?: string;
  license?: string;
  /** JPYC receiving address. Defaults to the signed-in wallet. */
  payTo?: string;
  /** Enable the USDC (Base) face — also lists on the x402 Bazaar after the first settle. */
  usdc?: ListingUsdcInput;
}

export interface RegisterListingInput extends ListingInput {
  /**
   * Required, must be literally true: your personal attestation that you have the right to
   * provide and charge for this resource and that it is payment-gated (HTTP 402).
   * The SDK never sets this for you.
   */
  attested: true;
}

export interface ListingRecord {
  id: string;
  url: string;
  description: string;
  priceJpyc: string;
  category: string;
  title?: string;
  trigger?: string;
  payTo: string;
  docsUrl?: string;
  license?: string;
  usdc?: { payTo: string; priceUsd: string; serviceName?: string; arc?: boolean };
  paywallSnippet?: string;
  hidden?: boolean;
  /** true while the listing is hidden waiting for its first verified OpenPay 402. */
  pendingFirstVerification?: boolean;
}

/**
 * USDC changes for ListingClient.patch, merged field by field into the current USDC face.
 * priceUsd cannot be cleared.
 */
export interface ListingUsdcChanges {
  priceUsd?: string | undefined;
  /** null resets the USDC recipient to the listing's JPYC recipient. An empty string is refused. */
  payTo?: string | null | undefined;
  serviceName?: string | null | undefined;
  arc?: boolean | null | undefined;
}

/**
 * Changes for ListingClient.patch. A field left out (or undefined) keeps its current value. null clears an
 * optional field; url, description, priceJpyc and category cannot be cleared.
 */
export interface ListingChanges {
  url?: string | undefined;
  description?: string | undefined;
  priceJpyc?: string | undefined;
  category?: string | undefined;
  title?: string | null | undefined;
  trigger?: string | null | undefined;
  docsUrl?: string | null | undefined;
  license?: string | null | undefined;
  /** null resets the JPYC recipient to the signed-in wallet. An empty string is refused. */
  payTo?: string | null | undefined;
  /** null removes the USDC face. Changing only payTo keeps usdc.payTo. */
  usdc?: ListingUsdcChanges | null | undefined;
}

export interface RegisterListingResult {
  resource: ListingRecord;
  /** Copy-paste 402 gate for your server (dual-rail x402Gate when usdc is set). */
  paywallSnippet: string;
}

export interface ListingClient {
  /** The seller wallet address that signs in via SIWE (checksummed). */
  address: Address;
  register(input: RegisterListingInput): Promise<RegisterListingResult>;
  /** Your active listings (hidden ones included), each with its paywallSnippet. */
  list(): Promise<ListingRecord[]>;
  /**
   * Replaces every editable field. An optional field left out is cleared or reset to its default:
   * without usdc the USDC face is removed, and without payTo the JPYC recipient goes back to the
   * signed-in wallet. Use patch to change only some fields.
   */
  update(id: string, input: ListingInput): Promise<{ resource: ListingRecord }>;
  /**
   * Changes only the given fields: reads your current listing with list(), applies the changes and sends the
   * whole listing, so fields you leave out (including recipients) keep their current values. Changing only
   * payTo keeps usdc.payTo; pass both to move both. Unknown fields, values of the wrong type and empty
   * recipients throw before any request. An ID that is not among your active listings throws without
   * sending a PATCH. Another edit made between the read and the write is overwritten, recipients included.
   */
  patch(id: string, changes: ListingChanges): Promise<{ resource: ListingRecord }>;
  deactivate(id: string): Promise<boolean>;
}

/**
 * Programmatic listing client — register, list, update, patch, and deactivate OpenPay marketplace
 * listings without the web form. Signs in with SIWE using the given private key on first use;
 * the key is only used to sign locally and is never transmitted.
 */
export function createListingClient(options: {
  privateKey: string;
  openpayOrigin?: string;
  fetchImpl?: typeof globalThis.fetch;
  /** SIWE chainId (default 137 = Polygon). */
  chainId?: number;
  statement?: string;
  now?: () => number;
}): ListingClient;

export const RECEIVE_WITH_AUTHORIZATION_TYPES: {
  ReceiveWithAuthorization: Array<{ name: string; type: string }>;
};
export const MAX_AUTHORIZATION_TIMEOUT_SECONDS: 1200;

export interface NormalizedPaymentRequirements {
  scheme: 'exact';
  network: string;
  chainId: number;
  asset: Address;
  maxTimeoutSeconds: number;
  extra: {
    name: string;
    version: string;
    openpay: {
      forwarder: Address;
      merchant: Address;
      merchantValue: bigint;
      feeReceiver: Address;
      feeValue: bigint;
      commitVersion: Hex;
    };
  };
}

export interface ForwarderSettleParams {
  from: Address;
  merchant: Address;
  merchantValue: bigint;
  feeReceiver: Address;
  feeValue: bigint;
  validAfter: bigint;
  validBefore: bigint;
  intentSalt: Hex;
}

export interface PaymentAuthorization {
  from: Address;
  validAfter: string;
  validBefore: string;
  intentSalt: Hex;
}

export interface PaymentPayload {
  x402Version: 1;
  scheme: string;
  network: string;
  payload: {
    signature: Hex;
    authorization: PaymentAuthorization;
  };
}

export function chainIdFromNetwork(network: unknown): number;
export function normalizePaymentRequirements(
  raw: unknown,
): NormalizedPaymentRequirements;
export function buildForwarderNonce(
  params: ForwarderSettleParams,
  chainId: number,
  forwarder: Address,
  commitVersion: Hex,
): Hex;
export function buildTypedDataFromPaymentRequirements(
  rawAccept: unknown,
  authorization: PaymentAuthorization,
): {
  accept: NormalizedPaymentRequirements;
  params: ForwarderSettleParams;
  typedData: PaymentTypedData;
};
export function createAuthorization(
  from: Address,
  maxTimeoutSeconds: number,
  nowSec?: number,
): PaymentAuthorization;
export function encodePaymentPayload(payload: PaymentPayload): string;
export function decodePaymentResponse(raw: string | null): unknown;
export function paymentPayloadFor(
  accept: NormalizedPaymentRequirements,
  authorization: PaymentAuthorization,
  signature: Hex,
): PaymentPayload;

export const JPYC_DECIMALS: 18;
export const DEFAULT_MAX_PER_CALL_JPYC: '10';
export const DEFAULT_MAX_SESSION_JPYC: '100';
export const DEFAULT_MAX_TIMEOUT_SECONDS: 600;
export const MAX_SUPPORTED_TIMEOUT_SECONDS: 1200;
export const DEFAULT_ALLOWED_HOSTS: 'open-pay.jp';
export const DEFAULT_CATALOG_TRUST: true;
export const DEFAULT_CATALOG_PATTERN_TRUST: true;
export const DEFAULT_DISCOVERY_URL: 'https://open-pay.jp/api/discovery';
export const REASONS: {
  invalidUrl: 'invalid_url';
  hostNotAllowed: 'host_not_allowed';
  unsupportedScheme: 'unsupported_scheme';
  unsupportedNetwork: 'unsupported_network';
  invalidOpenpayMode: 'invalid_openpay_mode';
  invalidOpenpayForwarder: 'invalid_openpay_forwarder';
  amountMismatch: 'amount_mismatch';
  invalidJpycAsset: 'invalid_jpyc_asset';
  timeoutTooLong: 'timeout_too_long';
  resourceMismatch: 'resource_mismatch';
  invalidAccept: 'invalid_accept';
  maxTotalRequired: 'max_total_required';
  maxTotalInvalid: 'max_total_invalid';
  totalExceedsMaxTotal: 'total_exceeds_max_total';
  maxTotalAbovePerCallLimit: 'max_total_above_per_call_limit';
  perCallLimitExceeded: 'per_call_limit_exceeded';
  sessionLimitExceeded: 'session_limit_exceeded';
  dailyLimitExceeded: 'daily_limit_exceeded';
  dailySpendUnavailable: 'daily_spend_unavailable';
  dailyAuthorizationCrossesUtcDay: 'daily_authorization_crosses_utc_day';
  previousPaymentUnresolved: 'previous_payment_unresolved';
  cancelledBeforePayment: 'cancelled_before_payment';
  buyerPrivateKeyMissing: 'buyer_private_key_missing';
  stewardSignerUnconfigured: 'steward_signer_unconfigured';
  walletNotInitialized: 'wallet_not_initialized';
  catalogAcceptMismatch: 'catalog_accept_mismatch';
};
export const SUPPORTED_JPYC_ASSETS: Readonly<
  Record<
    string,
    Readonly<{
      address: Address;
      name: 'JPY Coin';
      version: '1';
      decimals: 18;
    }>
  >
>;
export const SUPPORTED_JPYC_FORWARDERS: Readonly<
  Partial<Record<string, Address>>
>;
export const SUPPORTED_NETWORKS: Set<string>;

export const DEFAULT_PAYMENT_FETCH_TIMEOUT_MS: 15000;
/** Byte cap for responses read before signing (the 402 challenge). Over it, quote()/pay() throw. */
export const MAX_CHALLENGE_BODY_BYTES: 262144;
/** Default byte cap for the response to the paid (X-PAYMENT) request (16 MiB). */
export const DEFAULT_MAX_PAID_BODY_BYTES: 16777216;
export function isPrivatePaymentHost(hostname: string): boolean;
export function parseSafePaymentUrl(raw: unknown): URL | null;
export function fetchPaymentTarget(
  url: string,
  options?: {
    fetchImpl?: typeof globalThis.fetch;
    headers?: HeadersInit;
    lookup?: PaymentLookup;
    timeoutMs?: number;
    /** Called once, after every check passed and right before the request is handed to the transport. */
    onSend?: () => void;
  },
): Promise<Response>;

export type ReceiptSignerResolver = () => Promise<Address | null>;
export function createReceiptSignerResolver(options: {
  discoveryUrl: string;
  fetchImpl?: typeof globalThis.fetch;
  lookup?: PaymentLookup;
  requestTimeoutMs?: number;
}): ReceiptSignerResolver;
export function verifyBoundPaymentResponse(
  paymentResponse: unknown,
  expected: {
    expectedSigner: Address;
    payer: Address;
    network: string;
    asset: Address;
    chainId: number;
    merchant: Address;
    merchantValue: bigint;
    feeValue: bigint;
    nonce: Hex;
  },
): Promise<boolean>;

export interface AcceptSummary {
  priceAtomic: bigint;
  feeAtomic: bigint;
  totalAtomic: bigint;
  priceJpyc: string;
  feeJpyc: string;
  totalJpyc: string;
  network: string;
  asset: Address;
  description?: string;
}

export interface GuardResult {
  ok: boolean;
  reasons: string[];
  accept: NormalizedPaymentRequirements | null;
  summary: AcceptSummary | null;
  /** Set by `evaluatePaymentGuards` only; see `CatalogMatch`. */
  catalogMatch?: CatalogMatch;
}

export function parseJpycToAtomic(value: JpycAmount, label: string): bigint;
export function formatAtomicJpyc(value: bigint): string;
export function readMoneyConfig(
  env?: Record<string, string | undefined>,
): Omit<RuntimeConfig, 'discoveryUrl'>;
export function readRuntimeConfig(
  env?: Record<string, string | undefined>,
): RuntimeConfig;
export function parseClientOptions(
  options?: OpenPayClientOptions,
): RuntimeConfig;
export function createPaymentSession(initialSpentAtomic?: bigint): PaymentSession;
export function createFileSpendStore(
  options?: FileSpendStoreOptions,
): SpendStore;
export function recordSuccessfulPayment(
  session: PaymentSession,
  amountAtomic: bigint,
): bigint;
export function isHostAllowed(url: string, allowedHosts: string[]): boolean;
export function summarizeAccept(
  accept: NormalizedPaymentRequirements,
): AcceptSummary;
export function validateAcceptForPayment(
  rawAccept: unknown,
  requestUrl: string,
): GuardResult;
export function evaluatePaymentGuards(options: {
  url: string;
  accept: unknown;
  config: Omit<RuntimeConfig, 'discoveryUrl'> | RuntimeConfig;
  sessionSpentAtomic?: bigint;
  dailySpentAtomic?: bigint | null;
  maxTotalJpyc?: JpycAmount;
  requireMaxTotal?: boolean;
  requirePrivateKey?: boolean;
  requireSigner?: boolean;
  signerAvailable?: boolean;
  catalogListings?: CatalogListings | null;
}): GuardResult;
/**
 * The catalog listing that covers a URL, or `null`. An exact URL match wins and never consults
 * path rules. With `allowPattern` (and unless `config.catalogPatternTrust === false`) a URL that
 * fits exactly one rule in `catalogListings.patterns` returns `via: 'pattern'` with the accept the
 * Map holds now for that rule's own listing URL (`pattern.resource`). A rule whose listing is no
 * longer in the Map does not exist; a URL that fits two or more rules is treated as unlisted; and
 * a rule whose listing accept is not itself payable (malformed, another URL, unsupported asset, a
 * forwarder outside `SUPPORTED_JPYC_FORWARDERS`) covers nothing. `parsedUrl` must be
 * `new URL(rawUrl)`. This only finds the listing: `evaluatePaymentGuards` still has to pass.
 */
export function findCatalogListing(
  rawUrl: string,
  parsedUrl: URL,
  config: Pick<RuntimeConfig, 'catalogTrust' | 'catalogPatternTrust'>,
  catalogListings: CatalogListings | null | undefined,
  options?: { allowPattern?: boolean },
): { accept: unknown; via: CatalogMatch } | null;
export function redactSensitiveText(
  text: unknown,
  secrets?: Array<string | null | undefined>,
): string;
export function safeErrorMessage(
  error: unknown,
  config?: Partial<RuntimeConfig>,
): string;

export const SIGNER_MODES: {
  envKey: 'env-key';
  steward: 'steward';
  keystore: 'keystore';
};
export function readSignerMode(
  env?: Record<string, string | undefined>,
): 'env-key' | 'steward' | 'keystore';
export function createSigner(
  env?: Record<string, string | undefined>,
  options?: { fetchImpl?: typeof globalThis.fetch },
): PaymentSigner;
export type ParsedSignerOptions =
  | { kind: 'none' }
  | { kind: 'private-key'; privateKey: string }
  | { kind: 'steward'; config: StewardOptions & { agentAddress: Address } }
  | { kind: 'custom'; signer: PaymentSigner; address: Address };
export function parseSignerOptions(
  options?: OpenPayClientOptions,
): ParsedSignerOptions;
export function createSignerFromOptions(
  options?: OpenPayClientOptions,
  runtime?: { fetchImpl?: typeof globalThis.fetch },
): PaymentSigner | null;

export const CATALOG_CACHE_MS: number;
/**
 * One reviewed listing's path rule, as kept on `CatalogListings`. It has exactly these five fields
 * (an entry with any other field is ignored) and no accept of its own.
 */
export interface CatalogPattern extends PathPattern {
  /** The listing's own URL: a key of the Map, and itself a URL the rule covers. */
  resource: string;
}
/**
 * Exact listing URL → listed accept. The Map that `resolveCatalogListings` returns also carries
 * the path rules of reviewed listings as a read-only, non-enumerable `patterns` property; a
 * hand-built Map without it matches exact URLs only. A rule is used only while its `resource` is
 * still a key of the Map, with the accept stored there: removing a listing removes its rule.
 * A URL the catalog names more than once gets no rule, and entries of `patterns` that name the
 * same `resource` are all ignored (an entry that is itself malformed counts too).
 */
export type CatalogListings = Map<string, unknown> & {
  readonly patterns?: readonly CatalogPattern[];
};
export interface CatalogCache {
  listings: CatalogListings | null;
  cachedAt: number;
}
export function createCatalogCache(): CatalogCache;
export function resolveCatalogListings(options: {
  config: Pick<RuntimeConfig, 'catalogTrust' | 'discoveryUrl'>;
  fetchImpl?: typeof globalThis.fetch;
  lookup?: PaymentLookup;
  requestTimeoutMs?: number;
  now?: () => number;
  cache?: CatalogCache;
}): Promise<CatalogListings | null>;
export function createCatalogResolver(options: {
  config: Pick<RuntimeConfig, 'catalogTrust' | 'discoveryUrl'>;
  fetchImpl?: typeof globalThis.fetch;
  lookup?: PaymentLookup;
  requestTimeoutMs?: number;
  now?: () => number;
}): () => Promise<CatalogListings | null>;

export interface PaymentExecutor {
  quote(url: string): Promise<QuoteResult>;
  pay(
    url: string,
    options: PayOptions,
  ): Promise<
    QuoteResult | UnresolvedPaymentQuote | PaymentResult | PaidBodyTooLargeResult
  >;
}
export function createPaymentExecutor(options: {
  config: RuntimeConfig;
  session: PaymentSession;
  signer?: PaymentSigner | null;
  signerAddress?: Address | null;
  spendStore?: SpendStore | null;
  fetchImpl?: typeof globalThis.fetch;
  lookup?: PaymentLookup;
  requestTimeoutMs?: number;
  nowSec?: () => number;
  now?: () => Date | number;
  resolveCatalogListings?: () => Promise<CatalogListings | null>;
  resolveReceiptSigner?: ReceiptSignerResolver;
  /** Default `DEFAULT_MAX_PAID_BODY_BYTES`; must be a positive integer. */
  maxPaidBodyBytes?: number;
}): PaymentExecutor;
