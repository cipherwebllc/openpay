// 出品者がコードで AI ストアに出品する面 (SIWE サインイン → POST /api/facilitator/resources) の OpenAPI 記述。
// 掲載は enableX402Facilitator に連動する (lib/openapi/document.ts の buildOpenApiDocument)。
//
// 2026-12-06: 英語で入口を通した確認で、コードでの登録が /openapi.json に無く、AI のコーディングエージェントが
// 「出品はウォレットをつないだフォームだけ」と判断して止まると分かったので足した。route の動きは変えない (記述だけ)。
// 値の上限は registry と SIWE の定数から取る (literal を書くとドリフト源になる)。サインインの有効期間の上限
// (15 分) だけは lib/siwe.ts の MAX_SIWE_VALIDITY_MS が export されていないので文で書く。

import { NONCE_TTL_SEC, SESSION_TTL_SEC, SIWE_VERIFY_BODY_MAX_BYTES } from '@/lib/siwe';
import { RESOURCE_URL_MAX_LENGTH } from '@/lib/x402/resourceUrlForm';
import { RESOURCE_BODY_MAX_BYTES } from '@/lib/x402/resourceRequestGuards';
import {
  MAX_CATEGORY,
  MAX_DESC,
  MAX_PRICE_DIGITS,
  MAX_RESOURCE_DOCS_URL,
  MAX_RESOURCE_LICENSE,
  MAX_RESOURCE_TITLE,
  MAX_RESOURCE_TRIGGER,
  MAX_RESOURCES_PER_MERCHANT,
  MAX_USDC_SERVICE_NAME,
  USDC_PRICE_RE,
} from '@/lib/x402/registry';

const SESSION_DAYS = SESSION_TTL_SEC / 86_400;
const NONCE_MINUTES = NONCE_TTL_SEC / 60;
const SIWE_VERIFY_BODY_KIB = SIWE_VERIFY_BODY_MAX_BYTES / 1024;

const ADDRESS = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' } as const;

function errorResponse(description: string, codes: readonly string[]) {
  return {
    description,
    content: {
      'application/json': {
        schema: {
          allOf: [
            { $ref: '#/components/schemas/SellerListingError' },
            { properties: { error: { enum: codes } } },
          ],
        },
      },
    },
  };
}

const NOT_SIGNED_IN_OR_OTHER_WALLET =
  'Not signed in, or the optional x-openpay-wallet header (sent by the OpenPay website) names a wallet other than the signed-in one.';

export const LISTING_OPENAPI_PATHS = {
  '/api/auth/siwe/nonce': {
    post: {
      operationId: 'siweNonce',
      tags: ['Seller Listings'],
      summary: 'Get a one-time nonce for Sign-In with Ethereum',
      description: `Step 1 of signing in to manage your own AI Store listings from code. The nonce is single-use and expires after ${NONCE_MINUTES} minutes. No request body is needed: send no Content-Type, or application/json.`,
      security: [],
      responses: {
        '200': {
          description: 'A fresh nonce',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['ok', 'nonce'],
                properties: { ok: { type: 'boolean', const: true }, nonce: { type: 'string' } },
              },
            },
          },
        },
        '403': errorResponse('A browser request from another origin (including another subdomain of the same site).', [
          'cross_site_request',
        ]),
        '415': errorResponse('A Content-Type other than application/json was sent.', ['unsupported_media_type']),
        '429': errorResponse('Too many requests from this IP address.', ['rate_limited']),
        '503': errorResponse('Sign-in is temporarily unavailable.', ['kv_not_configured', 'nonce_issue_failed']),
      },
    },
  },
  '/api/auth/siwe/verify': {
    post: {
      operationId: 'siweVerify',
      tags: ['Seller Listings'],
      summary: 'Sign in with an EIP-4361 message and receive a session cookie',
      description: `Step 2. Sign an EIP-4361 (SIWE) message with the seller wallet and send it with the signature. On open-pay.jp the message's domain is \`open-pay.jp\` and its uri is an https URL on that host (for example \`https://open-pay.jp\`). It also needs a chain ID that OpenPay supports (openpay-x402-sdk uses 137, Polygon), the nonce from /api/auth/siwe/nonce, and both issuedAt and expirationTime, with expirationTime after issuedAt and at most 15 minutes later. On success the response sets the session cookie (valid for ${SESSION_DAYS} days); send it back in the Cookie header of the listing requests. Send Content-Type: application/json; the body may be up to ${SIWE_VERIFY_BODY_KIB} KiB. Contract wallets are verified with ERC-1271 / ERC-6492 on the message's chain.`,
      security: [],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['message', 'signature'],
              properties: {
                message: { type: 'string', description: 'The full EIP-4361 message that was signed' },
                signature: { type: 'string', pattern: '^0x[0-9a-fA-F]*$' },
              },
            },
          },
        },
      },
      responses: {
        '200': {
          description: 'Signed in. The Set-Cookie header carries the session cookie.',
          headers: {
            'Set-Cookie': {
              description: 'The session cookie (`__Host-op_sess`, HttpOnly, Secure, SameSite=Lax).',
              schema: { type: 'string' },
            },
          },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['ok', 'address'],
                properties: { ok: { type: 'boolean', const: true }, address: ADDRESS },
              },
            },
          },
        },
        '400': errorResponse('The body or the message is malformed, or the chain is not supported.', [
          'invalid_json',
          'invalid_request',
          'invalid_message',
          'unsupported_chain',
        ]),
        '401': errorResponse('The domain, nonce or signature did not verify.', [
          'domain_mismatch',
          'nonce_invalid',
          'invalid_signature',
        ]),
        '403': errorResponse('A browser request from another origin (including another subdomain of the same site).', [
          'cross_site_request',
        ]),
        '413': errorResponse(`The body is larger than ${SIWE_VERIFY_BODY_KIB} KiB.`, ['payload_too_large']),
        '415': errorResponse('Content-Type is not application/json.', ['unsupported_media_type']),
        '429': errorResponse('Too many requests from this IP address.', ['rate_limited']),
        '503': errorResponse('Sign-in is temporarily unavailable. Retry later.', ['kv_not_configured', 'verify_failed']),
      },
    },
  },
  '/api/facilitator/resources': {
    get: {
      operationId: 'listMyListings',
      tags: ['Seller Listings'],
      summary: 'List the listings owned by the signed-in wallet',
      description:
        'Returns the active listings of the signed-in wallet, including hidden ones, each with its copy-paste paywall snippet (the listing ID and recipient are already filled in). Deactivated listings are not returned, but they still count toward the per-wallet registration limit. Listings that are waiting for their first automatic check have `hidden: true` and `pendingFirstVerification: true`.',
      security: [{ siweSession: [] }],
      responses: {
        '200': {
          description: 'Your listings',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['resources'],
                properties: {
                  resources: {
                    type: 'array',
                    items: {
                      allOf: [
                        { $ref: '#/components/schemas/SellerListing' },
                        {
                          type: 'object',
                          required: ['paywallSnippet'],
                          properties: { paywallSnippet: { type: 'string' } },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
        '401': errorResponse(NOT_SIGNED_IN_OR_OTHER_WALLET, ['unauthenticated', 'session_mismatch']),
        '503': errorResponse('Storage is temporarily unavailable.', [
          'storage_unavailable',
          'session_storage_unavailable',
        ]),
      },
    },
    post: {
      operationId: 'registerListing',
      tags: ['Seller Listings'],
      summary: 'Register a payment-gated URL as an AI Store listing',
      description: `Registers one listing for the signed-in wallet and returns it with a copy-paste paywall snippet. openpay-x402-sdk wraps this call as \`createListingClient().register()\`. Send Content-Type: application/json. Setup order: deploy your gate first (it cannot answer 402 until it has the listing ID), register, then set the returned listing ID and your own JPYC receiving wallet in the gate and redeploy. Before saving, OpenPay probes the URL: a URL that returns 200 to anyone is rejected (resource_not_gated); a 402 that is not OpenPay's forwarder-split JPYC 402 is rejected (gate_not_openpay), so a standard x402 402 with your own wallet as payTo does not pass; an OpenPay 402 that does not match the registration is rejected (gate_accept_mismatch): every OpenPay option must name the registered JPYC receiving wallet in extra.openpay.merchant, and one must be on the registered chain with the expected JPYC asset and forwarder. A URL that does not answer 402 yet (for example 404, 5xx or a timeout) is accepted with \`pendingFirstVerification: true\` and stays out of the public catalog until the hourly automatic check sees a valid OpenPay 402 there (waiting listings are checked a few at a time, so this can take a few hours); while the flag is set, GET /api/discovery/{id} answers for the listing so the gate can start. A URL that OpenPay recently hid for violations may be registered hidden without the flag. The URL must be in canonical form (url_not_canonical returns the accepted spelling in \`canonical\` when there is one). Each wallet can register up to ${MAX_RESOURCES_PER_MERCHANT} listings in total; deactivated listings still count. Edit or remove a listing with PATCH or DELETE /api/facilitator/resources/{id} from the same session (createListingClient().update() / .deactivate()). PATCH replaces every editable field: send the whole listing each time. An optional field left out is cleared or reset to its default, so a custom payTo or usdc.payTo left out goes back to the signed-in wallet (or the JPYC receiving wallet for USDC). createListingClient().update() sends a PATCH like this one (title and trigger only from SDK 0.12.0, so older versions clear them). From SDK 0.12.0, createListingClient().patch() reads the listing and changes only the fields you pass, so the fields you leave out keep their current values, recipients included.`,
      security: [{ siweSession: [] }],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/SellerListingInput' },
          },
        },
      },
      responses: {
        '201': {
          description: 'Registered',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['resource', 'paywallSnippet'],
                properties: {
                  resource: { $ref: '#/components/schemas/SellerListing' },
                  paywallSnippet: {
                    type: 'string',
                    description: 'A self-contained Node 18+ gate with this listing ID and recipient filled in.',
                  },
                },
              },
            },
          },
        },
        '400': errorResponse('The input is invalid, the URL is not canonical, or the URL is free to access.', [
          'invalid_json',
          'invalid_body',
          'attestation_required',
          'invalid_url',
          'url_not_canonical',
          'invalid_description',
          'invalid_price',
          'invalid_category',
          'invalid_title',
          'invalid_trigger',
          'invalid_docs_url',
          'invalid_license',
          'invalid_pay_to',
          'invalid_usdc',
          'invalid_usdc_price',
          'invalid_usdc_pay_to',
          'invalid_usdc_service_name',
          'invalid_usdc_arc',
          'usdc_arc_contract_pay_to',
          'resource_not_gated',
        ]),
        '401': errorResponse(NOT_SIGNED_IN_OR_OTHER_WALLET, ['unauthenticated', 'session_mismatch']),
        '403': errorResponse('A browser request from another origin (including another subdomain of the same site).', [
          'cross_site_request',
        ]),
        '409': errorResponse('Another listing already uses this URL.', ['url_taken']),
        '413': errorResponse(`The body is larger than ${RESOURCE_BODY_MAX_BYTES} bytes.`, ['payload_too_large']),
        '415': errorResponse('Content-Type is not application/json.', ['unsupported_media_type']),
        '422': errorResponse('The URL answers a 402 that cannot be listed as it is (see the description).', [
          'gate_not_openpay',
          'gate_accept_mismatch',
        ]),
        '429': errorResponse('Too many requests, or the wallet already has the maximum number of listings.', [
          'rate_limited',
          'too_many_resources',
        ]),
        '503': errorResponse('A required check or storage is temporarily unavailable. Retry later.', [
          'storage_unavailable',
          'session_storage_unavailable',
          'usdc_arc_check_unavailable',
        ]),
      },
    },
  },
} as const;

export const LISTING_OPENAPI_SCHEMAS = {
  SellerListingInput: {
    type: 'object',
    description:
      'This schema describes the form to send. The server also accepts some looser forms and normalizes them (for example, it trims surrounding spaces). It removes control characters from the optional text fields, and an empty string in title, trigger, docsUrl, license, payTo, usdc.payTo or usdc.serviceName means not set. Length limits count UTF-16 code units, so a character outside the Basic Multilingual Plane (such as an emoji) counts as 2. Addresses are checked like viem isAddress: a mixed-case address must carry a valid EIP-55 checksum.',
    required: ['url', 'description', 'priceJpyc', 'category', 'attested'],
    properties: {
      url: {
        type: 'string',
        format: 'uri',
        pattern: '^https?://',
        maxLength: RESOURCE_URL_MAX_LENGTH,
        description:
          'The payment-gated URL (http or https), in canonical form. Private, loopback and link-local hosts and open-pay.jp itself are not accepted.',
      },
      description: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_DESC,
        pattern: '\\S',
        description: 'What comes back, stated plainly.',
      },
      priceJpyc: {
        type: 'string',
        pattern: `^[1-9][0-9]{0,${MAX_PRICE_DIGITS - 1}}$`,
        description: 'The price in whole JPYC, as a string.',
      },
      category: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_CATEGORY,
        pattern: '\\S',
        description: 'Free text, for example "api" or "data".',
      },
      attested: {
        type: 'boolean',
        const: true,
        description:
          "Required. The seller's own statement that they have the right to sell this resource and that it is payment-gated. OpenPay and the SDK never set it for you.",
      },
      title: { type: 'string', maxLength: MAX_RESOURCE_TITLE, description: 'Display name shown as the catalog heading.' },
      trigger: {
        type: 'string',
        maxLength: MAX_RESOURCE_TRIGGER,
        description: 'When to use this resource: the one line an agent uses to decide to buy.',
      },
      docsUrl: {
        type: 'string',
        pattern: '^(https://[^/?#\\s]+.*)?$',
        maxLength: MAX_RESOURCE_DOCS_URL,
        description: 'An https URL with a host.',
      },
      license: {
        type: 'string',
        description: `Terms of use, short text. Text longer than ${MAX_RESOURCE_LICENSE} characters is shortened to ${MAX_RESOURCE_LICENSE}.`,
      },
      payTo: {
        type: 'string',
        pattern: '^(0x[0-9a-fA-F]{40})?$',
        description: 'JPYC receiving wallet. Defaults to the signed-in wallet.',
      },
      usdc: {
        type: ['object', 'null'],
        description: 'Also sell in USDC on Base (standard x402). null means JPYC only.',
        required: ['priceUsd'],
        properties: {
          priceUsd: {
            type: 'string',
            allOf: [{ pattern: USDC_PRICE_RE.source }, { pattern: '[1-9]' }],
            description: 'For example "0.10". Up to 6 decimal places; must not be zero.',
          },
          payTo: {
            type: 'string',
            pattern: '^(0x[0-9a-fA-F]{40})?$',
            description: 'USDC receiving wallet. Defaults to the JPYC receiving wallet.',
          },
          serviceName: { type: 'string', maxLength: MAX_USDC_SERVICE_NAME, pattern: '^$|\\S' },
          arc: { type: 'boolean', description: 'Also accept USDC on Arc. The receiving wallet must not be a contract.' },
        },
      },
    },
  },
  SellerListing: {
    type: 'object',
    required: ['id', 'merchant', 'url', 'description', 'priceJpyc', 'category', 'payTo', 'network', 'active', 'createdAt'],
    properties: {
      id: { type: 'string', description: 'The listing ID to set in your gate.' },
      merchant: { ...ADDRESS, description: 'The wallet that signed in and owns the listing.' },
      url: { type: 'string', format: 'uri' },
      description: { type: 'string' },
      priceJpyc: { type: 'string' },
      category: { type: 'string' },
      title: { type: 'string' },
      trigger: { type: 'string' },
      docsUrl: { type: 'string' },
      license: { type: 'string' },
      payTo: { ...ADDRESS, description: 'The JPYC receiving wallet to set in your gate as the expected recipient.' },
      network: { type: 'string', description: 'CAIP-2 chain ID of the JPYC payment, for example "eip155:137".' },
      active: { type: 'boolean', description: 'false after the listing is deactivated.' },
      createdAt: { type: 'integer', description: 'Unix time in milliseconds.' },
      updatedAt: { type: 'integer', description: 'Unix time in milliseconds.' },
      usdc: { type: 'object' },
      hidden: { type: 'boolean', description: 'true while the listing is out of the public catalog.' },
      pendingFirstVerification: {
        type: 'boolean',
        description:
          "true while OpenPay has not yet seen a valid OpenPay 402 at the listing's current URL (after a new registration, or after an edit that changes the URL). While it is true and the listing is active, GET /api/discovery/{id} answers for the listing. It is removed when the automatic check publishes the listing, or when repeated failures move the listing to ordinary moderation (it then stays hidden and the exact-ID lookup returns 404).",
      },
    },
  },
  SellerListingError: {
    type: 'object',
    required: ['error'],
    properties: {
      ok: { type: 'boolean', const: false },
      error: { type: 'string' },
      canonical: { type: 'string', description: 'With url_not_canonical: the accepted spelling of the URL.' },
      mismatch: { type: 'string', description: 'With gate_accept_mismatch: which field of the 402 differs.' },
    },
  },
} as const;

export const LISTING_OPENAPI_SECURITY_SCHEMES = {
  siweSession: {
    type: 'apiKey',
    in: 'cookie',
    name: '__Host-op_sess',
    description: 'The session cookie set by POST /api/auth/siwe/verify.',
  },
} as const;
