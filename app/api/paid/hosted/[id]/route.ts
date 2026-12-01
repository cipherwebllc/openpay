// Hosted creator product の x402 paid route。
//
// 既存 first-party の _shared.ts は wire 凍結対象なので変更せず、facilitator の route 関数を
// first-party と同じく直接 import する。hosted では PurchaseIntent が権威であり、
// verify 成功後の quoted→signed CAS と signed→settling CAS が完了するまで settle を呼ばない。

import { NextResponse, after } from 'next/server';
import { getAddress, isAddress, isAddressEqual, type Address, type Hex } from 'viem';
import { POST as settlePayment } from '@/app/api/facilitator/settle/route';
import { POST as verifyPayment } from '@/app/api/facilitator/verify/route';
import { env } from '@/lib/env';
import { hostedResourceUrl } from '@/lib/x402/storeWire';
import { licenseVisible, licenseSellerAllowed } from '@/lib/license/config';
import { sellerRoleFor } from '@/lib/license/sellerRole';
import type { LicenseRightsAdmission } from '@/lib/license/rightsAdmission';
import type { SellerRole } from '@/lib/licenseUi';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { cloneForwardHeaders } from '@/lib/net/forwardHeaders';
import { markHostedSettleRequest } from '@/lib/x402/hostedSettleRequest';
import { FORWARDER_COMMIT_VERSION } from '@/lib/relay/forwarderIntent';
import {
  getHostedContent,
  getHostedProduct,
  hostedPurchaseMetadata,
  sellerDisclosureComplete,
  type HostedContent,
} from '@/lib/x402/hostedStore';
import { recordHostedPurchase } from '@/lib/x402/purchaseStats';
import { notifyPaymentReceived } from '@/lib/push/notify';
import { recordMetric } from '@/lib/metrics';
import { formatJpycYenLabel } from '@/lib/format';
import { errorResponse, noStore, pendingResponse, scheduleAfterResponse } from '@/lib/x402/hostedRouteResponses';
import {
  buildPurchaseAuthorizationClaim,
  checkPurchaseQuoteRateLimit,
  claimPurchaseSettlement,
  claimSignedPurchaseIntent,
  createQuotedPurchaseIntent,
  extractPurchaseIntentSalt,
  finalizeHostedPurchase,
  getPurchaseIntent,
  markPurchaseFailedPrebroadcast,
  markPurchaseIndeterminate,
  PURCHASE_DEPLOYMENT_VERSION,
  PURCHASE_QUOTE_TTL_SEC,
  purchaseAuthorizationMatches,
  readPurchaseAnchorBlock,
  readSettledPurchaseAccess,
  reconcilePurchaseIntent,
  recordPurchaseTransaction,
  type PurchaseAuthorizationClaim,
  type PurchaseIntent,
  type SettledPurchaseIntent,
} from '@/lib/x402/purchaseIntent';
import { isFacilitatorPreBroadcastRejection } from '@/lib/x402/paymentRedelivery';
import { hostedAlreadySettledResponse } from '@/lib/x402/hostedRedelivery';
import {
  createJpycPaymentRequirements,
  type X402PaymentRequirements,
} from '@/lib/x402/requirements';
import { x402FacilitatorConfig } from '@/lib/x402/facilitatorConfig';
import { JPYC_V3_ASSET } from '@/lib/x402/types';
import {
  buildPaymentRequiredV2,
  decodePaymentSignatureHeaderValue,
  encodePaymentRequiredHeaderValue,
  encodePaymentResponseHeaderValue,
  toV2Accept,
  v2PayloadToV1Body,
} from '@/lib/x402/v2';
import {
  associateStoreRailIntent,
  claimStoreRailSelection,
  releaseActiveStoreRail,
} from '@/lib/x402/storeRailSelection';

export const runtime = 'nodejs';
// x402 の支払いの確認・精算 (Coinbase CDP・Circle Gateway) を呼ぶので米国東部で動かす。プロジェクトの既定は東京
// (vercel.json の regions・KV が東京にあるため)。日本の IP から CDP を認証つきで呼べるかを確かめていないので、
// 決済の経路は今までと同じ場所に置く (2026-12-02)。tests/config/functionRegions.test.ts が見張る。
export const preferredRegion = 'iad1';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

type VerifyBody = {
  isValid?: boolean;
  invalidReason?: string;
  payer?: string;
  reservationToken?: string;
};

type SettleBody = {
  success?: boolean;
  errorReason?: string;
  payer?: string;
  transaction?: string | null;
  network?: string;
} & Record<string, unknown>;

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

function jpycPurchaseIntentKey(intentSalt: string): string {
  return `store:intent:${intentSalt.toLowerCase()}`;
}

function decodePaymentHeader(raw: string): unknown {
  return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as unknown;
}

function requirementsForIntent(
  intent: PurchaseIntent,
): X402PaymentRequirements[] {
  const openpay = {
    mode: 'forwarder-split' as const,
    forwarder: intent.forwarder,
    merchant: intent.merchant,
    merchantValue: intent.merchantValue,
    feeReceiver: intent.feeReceiver,
    feeValue: intent.feeValue,
    commitVersion: intent.commitVersion,
    intentSalt: intent.intentSalt,
    authorizationValidBeforeMax: intent.authorizationValidBeforeMax,
    deploymentVersion: intent.deploymentVersion,
  };
  const requirement: X402PaymentRequirements = {
    scheme: 'exact',
    network: `eip155:${intent.chainId}`,
    maxAmountRequired: (
      BigInt(intent.merchantValue) + BigInt(intent.feeValue)
    ).toString(),
    resource: hostedResourceUrl(intent.resourceId, intent.payerHint, 'jpyc'),
    description: intent.metadata.title,
    mimeType: 'application/json',
    payTo: intent.forwarder,
    maxTimeoutSeconds: PURCHASE_QUOTE_TTL_SEC,
    asset: intent.token,
    extra: {
      name: JPYC_V3_ASSET.eip712.name,
      version: JPYC_V3_ASSET.eip712.version,
      decimals: JPYC_V3_ASSET.decimals,
      assetTransferMethod: 'eip3009',
      openpay,
    },
  };
  return [requirement];
}

function challenge(
  intent: PurchaseIntent,
  error = 'payment_required',
  sellerRole?: SellerRole,
): NextResponse {
  const accepts = requirementsForIntent(intent);
  const paymentRequired = buildPaymentRequiredV2({
    url: hostedResourceUrl(intent.resourceId, intent.payerHint, 'jpyc'),
    description: intent.metadata.title,
    mimeType: 'application/json',
    accepts: accepts.map(toV2Accept),
    error,
  });
  const response = NextResponse.json(
    // 販売者区分は画面用の応答だけへ追加し、requirements・snapshot には含めない。
    { x402Version: 1, accepts, error, ...(sellerRole ? { sellerRole } : {}) },
    { status: 402 },
  );
  response.headers.set(
    'PAYMENT-REQUIRED',
    encodePaymentRequiredHeaderValue(paymentRequired),
  );
  return response;
}

async function contentForIntent(
  intent: SettledPurchaseIntent,
): Promise<HostedContent | null | 'storage'> {
  return getHostedContent(intent.resourceId, intent.contentRevision);
}

async function settledContentResponse(input: {
  intent: SettledPurchaseIntent;
  settlement?: SettleBody;
}): Promise<NextResponse> {
  if (!licenseVisible(input.intent.metadata)) return errorResponse('not_found', 404);
  // settled shortcut より先に intent / ownership / purchase の三者整合を読む。
  // 復旧 cache や壊れた own key が別商品の content 解錠へ波及するのを断つ。
  let access = await readSettledPurchaseAccess(
    input.intent.intentSalt,
  );
  if (!access.ok) {
    // intent は settled だが index write の確認だけ欠けた場合、同じ原子的 finalizer を再実行する。
    // stale pending/library が購入済み content の恒久ロックへ波及するのを断つ。
    const healed = await finalizeHostedPurchase({
      intentSalt: input.intent.intentSalt,
      txHash: input.intent.txHash,
      settledAt: input.intent.settledAt,
    });
    if (healed.ok) {
      if (healed.kind === 'finalized') {
        // heal で初めて確定した購入も同じ付帯処理 (idempotent は増えない/飛ばない)。
        const healedIntent = healed.intent;
        scheduleAfterResponse(() =>
          Promise.allSettled([
            recordHostedPurchase(healedIntent.resourceId),
            recordMetric('store_purchase'),
            notifyPaymentReceived(
              healedIntent.merchant,
              'store',
              formatJpycYenLabel(BigInt(healedIntent.merchantValue)),
            ),
          ]),
        );
      }
      access = await readSettledPurchaseAccess(
        input.intent.intentSalt,
      );
    }
  }
  if (!access.ok) {
    return errorResponse(
      access.reason === 'storage'
        ? 'storage_unavailable'
        : 'purchase_inconsistent',
      503,
    );
  }
  if (access.intent.metadata.license) {
    const { resolveLicenseRights } = await import('@/lib/license/rights');
    // 第 9 回レビュー B-02: settlement の無い呼出 (確定済みの購入への署名ヘッダーの完全一致の再送) は、ヘッダーを
    // オンチェーンの calldata から組み立てられる誰でも何度でも送れる。譲渡可能な license の RPC (finalized block・
    // balanceOf) を同時実行枠 (lib/license/rightsBudget の再送用の鍵) に通し、上限の外で RPC を走らせない。
    // 鍵は認証済みの content / library / holders とも verify とも別にし、匿名の再送が枠を埋めても正規の利用者の
    // 権利照合を 503 にしない。枠は resolver が RPC の直前にだけ取り (譲渡不可・flag OFF は枠に触れない)、取れなければ
    // RPC 不明と同じ unknown = 既存の 503 license_rights_unknown。初回の購入 (settlement あり) は実際の決済 1 件に
    // つき 1 回しか来ないので枠に通さず、応答を変えない (掟 12)。
    let admission: LicenseRightsAdmission | undefined;
    if (input.settlement === undefined) {
      const { acquireLicenseResendRightsBudget, releaseLicenseResendRightsBudget } = await import('@/lib/license/rightsBudget');
      admission = { acquire: acquireLicenseResendRightsBudget, release: releaseLicenseResendRightsBudget };
    }
    const rights = await resolveLicenseRights({ address: access.intent.claim.payer, productId: access.intent.resourceId, definition: access.intent.metadata.license, ownership: access.ownership, ...(admission ? { admission } : {}) });
    if (rights.entitled === null) return errorResponse('license_rights_unknown', 503);
    if (!rights.entitled) return errorResponse('not_found', 404);
  }
  // settlement は、この request 自身が settle を呼んで成功したとき (初回の購入) だけ渡る。渡らない
  // 呼出はすべて確定済みの購入への署名ヘッダーの完全一致の再送で、本文を返さない (窓 0)。一致に要る値は
  // オンチェーンの calldata から組み立てられ、買い手の再試行と他人を区別できないため (lib/x402/hostedRedelivery.ts)。
  const settlement = input.settlement;
  if (settlement === undefined) {
    return hostedAlreadySettledResponse({
      rail: 'jpyc',
      resourceId: access.intent.resourceId,
      chainId: access.intent.chainId,
      txHash: access.intent.txHash,
      settledAt: access.intent.settledAt,
    });
  }
  const content = await contentForIntent(access.intent);
  if (content === 'storage') {
    return errorResponse('storage_unavailable', 503);
  }
  if (content === null) {
    return errorResponse('content_unavailable', 503);
  }
  const response = NextResponse.json({
    ok: true,
    state: 'settled',
    resourceId: access.intent.resourceId,
    contentRevision: access.intent.contentRevision,
    title: access.intent.metadata.title,
    kind: content.kind,
    ...(access.intent.metadata.productKind === 'license' ? {
      productKind: 'license', license: access.intent.metadata.license,
      sellerRole: sellerRoleFor(access.intent.metadata.owner),
    } : {}),
    value: content.value,
    txHash: access.intent.txHash,
  });
  const encoded = Buffer.from(JSON.stringify(settlement), 'utf8').toString(
    'base64',
  );
  response.headers.set('X-PAYMENT-RESPONSE', encoded);
  response.headers.set(
    'PAYMENT-RESPONSE',
    encodePaymentResponseHeaderValue(settlement),
  );
  return response;
}

async function quoteResponse(input: {
  req: Request;
  resourceId: string;
  payer: Address;
}): Promise<NextResponse> {
  const { req, resourceId, payer } = input;
  const product = await getHostedProduct(resourceId);
  if (product === 'storage') return errorResponse('storage_unavailable', 503);
  if (product?.productKind === 'license' && (!licenseVisible(product) || !licenseSellerAllowed(product.owner))) return errorResponse('not_found', 404);
  // 登録待ちは 409。署名要求 (402) を出さず、登録 job 完了後の再試行を示す。
  if (product?.productKind === 'license' && product.registration?.status !== 'registered') return errorResponse('license_registration_pending', 409);
  if (!product || !product.saleActive || !product.contentAvailable) {
    return errorResponse('not_found', 404);
  }
  const disclosure = await sellerDisclosureComplete(product.owner);
  if (disclosure === 'storage') {
    return errorResponse('storage_unavailable', 503);
  }
  if (!disclosure) return errorResponse('seller_disclosure_required', 409);

  // challenge 前に対象 revision の実体が存在することだけ確認する。本文自体は intent に複製せず、
  // contentRef + revision のみを保存して価格変更後も同じ商品世代へ収束させる。
  const content = await getHostedContent(product.id, product.contentRevision);
  if (content === 'storage') return errorResponse('storage_unavailable', 503);
  if (content === null) return errorResponse('content_unavailable', 409);

  const allowed = await checkPurchaseQuoteRateLimit({
    payer,
    resourceId,
    ipHash: hashIpBucket(clientIp(req)),
  });
  if (!allowed) {
    return NextResponse.json(
      { ok: false, error: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }

  if (product.productKind === 'license' && product.license) {
    const { checkLicenseRecipient } = await import('@/lib/license/recipient');
    const recipient = await checkLicenseRecipient(product.license, payer);
    if (recipient !== 'supported') return errorResponse(recipient === 'unsupported' ? 'recipient_unsupported' : 'license_simulation_unavailable', recipient === 'unsupported' ? 409 : 503);
  }

  let currentRequirements: ReturnType<typeof createJpycPaymentRequirements>;
  try {
    currentRequirements = createJpycPaymentRequirements({
      amount:
        BigInt(product.priceJpyc) *
        10n ** BigInt(x402FacilitatorConfig.jpycDecimals),
      payTo: product.payTo,
      resource: hostedResourceUrl(product.id, payer, 'jpyc'),
      description: product.title,
      chainId: x402FacilitatorConfig.chainId,
      mimeType: 'application/json',
      maxTimeoutSeconds: PURCHASE_QUOTE_TTL_SEC,
    });
  } catch {
    return errorResponse('payment_facility_unavailable', 503);
  }
  const requirement = currentRequirements[0];
  const anchorBlock = await readPurchaseAnchorBlock(
    x402FacilitatorConfig.chainId,
  );
  if (anchorBlock === null) {
    return errorResponse('payment_facility_unavailable', 503);
  }
  const quoted = await createQuotedPurchaseIntent({
    resourceId: product.id,
    contentRevision: product.contentRevision,
    metadata: hostedPurchaseMetadata(product),
    payer,
    token: requirement.asset,
    chainId: x402FacilitatorConfig.chainId,
    forwarder: requirement.extra.openpay.forwarder,
    merchant: requirement.extra.openpay.merchant,
    merchantValue: BigInt(requirement.extra.openpay.merchantValue),
    feeReceiver: requirement.extra.openpay.feeReceiver,
    feeValue: BigInt(requirement.extra.openpay.feeValue),
    anchorBlock,
    commitVersion: FORWARDER_COMMIT_VERSION,
    deploymentVersion: PURCHASE_DEPLOYMENT_VERSION,
  });
  if (!quoted.ok) {
    return errorResponse(
      quoted.reason === 'invalid'
        ? 'payment_facility_unavailable'
        : 'storage_unavailable',
      503,
    );
  }
  const parent = await associateStoreRailIntent({
    intentSalt: quoted.intent.intentSalt,
    intentKey: jpycPurchaseIntentKey(quoted.intent.intentSalt),
    payer,
    resourceId: quoted.intent.resourceId,
    contentRevision: quoted.intent.contentRevision,
  });
  if (!parent.ok) return errorResponse('storage_unavailable', 503);
  return challenge(quoted.intent, 'payment_required',
    product.productKind === 'license' ? sellerRoleFor(product.owner) : undefined);
}

async function decodeSubmittedPayment(req: Request): Promise<
  | {
      ok: true;
      paymentPayload: unknown;
      usesV2: boolean;
    }
  | { ok: false }
> {
  const v2 = req.headers.get('PAYMENT-SIGNATURE');
  const v1 = req.headers.get('x-payment');
  try {
    if (v2) {
      return {
        ok: true,
        paymentPayload: decodePaymentSignatureHeaderValue(v2),
        usesV2: true,
      };
    }
    if (v1) {
      return {
        ok: true,
        paymentPayload: decodePaymentHeader(v1),
        usesV2: false,
      };
    }
  } catch {
    return { ok: false };
  }
  return { ok: false };
}

function facilitatorBodyForPayment(input: {
  intent: PurchaseIntent;
  paymentPayload: unknown;
  usesV2: boolean;
}): Record<string, unknown> | null {
  const accepts = requirementsForIntent(input.intent);
  if (input.usesV2) {
    const body = v2PayloadToV1Body(input.paymentPayload, accepts);
    return body ? { ...body } : null;
  }
  return {
    x402Version: 1,
    paymentPayload: input.paymentPayload,
    paymentRequirements: accepts[0],
  };
}

function exactClaimOrError(input: {
  intent: PurchaseIntent;
  paymentPayload: unknown;
  facilitatorBody: Record<string, unknown>;
}):
  | {
      ok: true;
      claim: PurchaseAuthorizationClaim;
      authorizationHash: string;
      signatureFingerprint: string;
    }
  | { ok: false; response: NextResponse } {
  const built = buildPurchaseAuthorizationClaim({
    ...input,
    // 期限は新規 broadcast admission にだけ使う。既に claim 済みの完全一致 redelivery を
    // 期限後に遮断すると、恒久 entitlement と indeterminate 回復の両方へ波及する。
    // (確定済みの購入への再送では、settledContentResponse が本文を返さずに 409 を返す。)
    use:
      input.intent.state === 'quoted'
        ? 'broadcast-admission'
        : 'existing-claim-recovery',
  });
  if (!built.ok) {
    return {
      ok: false,
      response: errorResponse(built.reason, 409),
    };
  }
  if (
    input.intent.state !== 'quoted' &&
    !purchaseAuthorizationMatches(input.intent, built.claim)
  ) {
    return {
      ok: false,
      response: errorResponse('authorization_conflict', 409),
    };
  }
  return built;
}

async function submittedPaymentResponse(input: {
  req: Request;
  resourceId: string;
  payerQuery: Address;
}): Promise<NextResponse> {
  const decoded = await decodeSubmittedPayment(input.req);
  if (!decoded.ok) return errorResponse('invalid_payment_payload', 400);
  const intentSalt = extractPurchaseIntentSalt(decoded.paymentPayload);
  // intent 由来でない recover/legacy salt と salt 欠落は facilitator verify より前で拒否する。
  if (!intentSalt) return errorResponse('intent_salt_required', 400);
  const found = await getPurchaseIntent(intentSalt);
  if (found === 'storage' || found === 'corrupt') {
    return errorResponse('storage_unavailable', 503);
  }
  if (!found) return errorResponse('purchase_intent_not_found', 404);
  if (!licenseVisible(found.metadata)) return errorResponse('not_found', 404);
  if (found.metadata.productKind === 'license' && (found.state === 'quoted' || found.state === 'signed')) {
    const product = await getHostedProduct(found.resourceId);
    if (product === 'storage') return errorResponse('storage_unavailable', 503);
    if (!product || !licenseSellerAllowed(product.owner) || !product.saleActive) return errorResponse('not_found', 404);
    if (product.registration?.status !== 'registered' || product.license?.definitionHash !== found.metadata.license?.definitionHash) return errorResponse('license_registration_pending', 409);
  }
  if (
    found.resourceId !== input.resourceId ||
    !isAddressEqual(found.payerHint, input.payerQuery)
  ) {
    return errorResponse('purchase_intent_conflict', 409);
  }
  if (found.state === 'quoted' || found.state === 'signed') {
    const content = await getHostedContent(
      found.resourceId,
      found.contentRevision,
    );
    if (content === 'storage') {
      return errorResponse('storage_unavailable', 503);
    }
    if (content === null) {
      // moderation/欠損済み revision の署名を settle し、支払いだけ成立する波及を送金前に止める。
      return errorResponse('content_unavailable', 409);
    }
  }
  const facilitatorBody = facilitatorBodyForPayment({
    intent: found,
    paymentPayload: decoded.paymentPayload,
    usesV2: decoded.usesV2,
  });
  if (!facilitatorBody) {
    return errorResponse('invalid_payment_payload', 400);
  }
  const exact = exactClaimOrError({
    intent: found,
    paymentPayload: decoded.paymentPayload,
    facilitatorBody,
  });
  if (!exact.ok) return exact.response;

  if (found.state === 'settled') {
    return settledContentResponse({ intent: found });
  }
  if (
    found.state === 'settling' ||
    found.state === 'indeterminate' ||
    (found.metadata.productKind === 'license' && found.state === 'failed_prebroadcast')
  ) {
    const reconciled = await reconcilePurchaseIntent(intentSalt);
    if (!reconciled.ok) {
      return errorResponse(
        reconciled.reason === 'storage'
          ? 'storage_unavailable'
          : 'purchase_inconsistent',
        503,
      );
    }
    if (reconciled.state === 'settled') {
      const settled = await getPurchaseIntent(intentSalt);
      if (
        settled === 'storage' ||
        settled === 'corrupt' ||
        !settled ||
        settled.state !== 'settled'
      ) {
        return errorResponse('storage_unavailable', 503);
      }
      return settledContentResponse({ intent: settled });
    }
    return pendingResponse();
  }
  if (found.state === 'failed_prebroadcast') {
    return errorResponse('purchase_intent_failed', 409);
  }

  let signedIntent: PurchaseIntent = found;
  if (found.state === 'quoted') {
    if (Date.now() >= found.quoteExpiresAt) {
      return errorResponse('purchase_intent_expired', 409);
    }
    const bodyText = JSON.stringify(facilitatorBody);
    let verifyResponse: NextResponse;
    let verifyBody: VerifyBody;
    try {
      verifyResponse = await verifyPayment(
        new Request(new URL('/api/facilitator/verify', input.req.url), {
          method: 'POST',
          headers: cloneForwardHeaders(input.req),
          body: bodyText,
        }),
      );
      verifyBody = (await verifyResponse.json()) as VerifyBody;
    } catch {
      // verify/RPC の例外を未検証 authorization の CAS/broadcast へ波及させず、送金前に閉じる。
      return errorResponse('payment_verification_unavailable', 503);
    }
    if (verifyResponse.status !== 200) {
      return NextResponse.json(verifyBody, { status: verifyResponse.status });
    }
    if (
      verifyBody.isValid !== true ||
      typeof verifyBody.payer !== 'string' ||
      !isAddress(verifyBody.payer) ||
      !isAddressEqual(verifyBody.payer, exact.claim.payer)
    ) {
      return errorResponse(
        verifyBody.invalidReason ?? 'payment_invalid',
        402,
      );
    }
    const claimed = await claimSignedPurchaseIntent({
      intentSalt,
      claim: exact.claim,
      authorizationHash: exact.authorizationHash,
      ...(typeof verifyBody.reservationToken === 'string'
        ? { reservationToken: verifyBody.reservationToken }
        : {}),
    });
    if (!claimed.ok) {
      const status =
        claimed.reason === 'storage' || claimed.reason === 'corrupt'
          ? 503
          : claimed.reason === 'not_found'
            ? 404
            : 409;
      if (claimed.reason === 'sold_out' || claimed.reason === 'reservation_quota') return errorResponse(claimed.reason, 409);
      return errorResponse(
        claimed.reason === 'storage' || claimed.reason === 'corrupt'
          ? 'storage_unavailable'
          : `purchase_intent_${claimed.reason}`,
        status,
      );
    }
    signedIntent = claimed.intent;
  }
  if (signedIntent.state !== 'signed') {
    return pendingResponse();
  }

  const railParent = await associateStoreRailIntent({
    intentSalt,
    intentKey: jpycPurchaseIntentKey(intentSalt),
    payer: signedIntent.claim.payer,
    resourceId: signedIntent.resourceId,
    contentRevision: signedIntent.contentRevision,
  });
  if (!railParent.ok) return errorResponse('storage_unavailable', 503);
  const selected = await claimStoreRailSelection({
    parentIntentId: railParent.parentIntentId,
    intentSalt,
    intentKey: jpycPurchaseIntentKey(intentSalt),
    payer: signedIntent.claim.payer,
    resourceId: signedIntent.resourceId,
    contentRevision: signedIntent.contentRevision,
    rail: 'jpyc',
    authorizationHash: signedIntent.authorizationHash,
  });
  if (!selected.ok) {
    return errorResponse(
      selected.reason === 'conflict'
        ? 'purchase_rail_conflict'
        : 'storage_unavailable',
      selected.reason === 'conflict' ? 409 : 503,
    );
  }

  const settlementClaim = await claimPurchaseSettlement({
    intentSalt,
    claim: exact.claim,
  });
  if (!settlementClaim.ok) {
    if (settlementClaim.reason === 'expired') {
      await releaseActiveStoreRail({
        parentIntentId: railParent.parentIntentId,
        intentSalt,
        payer: signedIntent.claim.payer,
        resourceId: signedIntent.resourceId,
        contentRevision: signedIntent.contentRevision,
        rail: 'jpyc',
        authorizationHash: signedIntent.authorizationHash,
      });
    }
    const status =
      settlementClaim.reason === 'storage' ||
      settlementClaim.reason === 'corrupt'
        ? 503
        : settlementClaim.reason === 'not_found'
          ? 404
          : 409;
    return errorResponse(
      status === 503
        ? 'storage_unavailable'
        : `purchase_intent_${settlementClaim.reason}`,
      status,
    );
  }
  if (settlementClaim.kind === 'settled') {
    return settledContentResponse({ intent: settlementClaim.intent });
  }
  if (settlementClaim.kind === 'pending') return pendingResponse();

  const settling = settlementClaim.intent;
  const storedReservationToken = settling.reservationToken;
  // broadcast body は、この request で intent の完全 tuple/fingerprint と照合した payload から
  // 再構築する。恒久 KV には署名/body を残さず、補助 reservation token だけを引き継ぐ。
  const settlementBody = {
    ...facilitatorBody,
    ...(typeof storedReservationToken === 'string'
      ? { reservationToken: storedReservationToken }
      : {}),
  };
  let settleResponse: NextResponse;
  let settleBody: SettleBody;
  try {
    settleResponse = await settlePayment(
      // 買い手の IP の relay-admission の枠と分ける印 (lib/x402/hostedSettleRequest)。転送ヘッダは従来どおり。
      markHostedSettleRequest(new Request(new URL('/api/facilitator/settle', input.req.url), {
        method: 'POST',
        headers: cloneForwardHeaders(input.req),
        body: JSON.stringify(settlementBody),
      })),
    );
    settleBody = (await settleResponse.json()) as SettleBody;
  } catch {
    // settle 呼出開始後の例外は broadcast 有無を断定できない。failed に倒すと同じ署名を再利用して
    // 二重 submit へ波及するため、indeterminate のまま reconciler に委ねる。
    const marked = await markPurchaseIndeterminate({
      intentSalt,
      attemptId: settling.attemptId,
    });
    return marked === 'storage'
      ? errorResponse('storage_unavailable', 503)
      : pendingResponse();
  }

  const txHash =
    typeof settleBody.transaction === 'string' &&
    TX_HASH_RE.test(settleBody.transaction)
      ? (settleBody.transaction.toLowerCase() as Hex)
      : undefined;
  if (
    isFacilitatorPreBroadcastRejection(
      settleResponse.status,
      settleBody,
    )
  ) {
    const marked = await markPurchaseFailedPrebroadcast({
      intentSalt,
      ...(settling.metadata.productKind === 'license' ? { licenseIntent: settling } : {}),
      attemptId: settling.attemptId,
      reason:
        settleBody.errorReason ??
        (typeof settleBody.error === 'string'
          ? settleBody.error
          : 'settlement_rejected'),
    });
    if (marked === 'storage') {
      return errorResponse('storage_unavailable', 503);
    }
    if (marked === 'conflict') {
      const latest = await getPurchaseIntent(intentSalt);
      if (
        latest === 'storage' ||
        latest === 'corrupt' ||
        latest === null
      ) {
        return errorResponse('storage_unavailable', 503);
      }
      if (latest.state === 'settled') {
        return settledContentResponse({ intent: latest });
      }
      // 別 worker が txHash/chain evidence を記録済みなら、prebroadcast 応答で上書きしない。
      // payment truth の競合が偽の terminal failure へ波及するのを断つ。
      if (latest.state !== 'failed_prebroadcast') {
        return pendingResponse();
      }
    }
    await releaseActiveStoreRail({
      parentIntentId: railParent.parentIntentId,
      intentSalt,
      payer: signedIntent.claim.payer,
      resourceId: signedIntent.resourceId,
      contentRevision: signedIntent.contentRevision,
      rail: 'jpyc',
      authorizationHash: signedIntent.authorizationHash,
    });
    return NextResponse.json(settleBody, { status: settleResponse.status });
  }

  if (
    settleResponse.status !== 200 ||
    settleBody.success !== true ||
    txHash === undefined
  ) {
    const marked = await markPurchaseIndeterminate({
      intentSalt,
      attemptId: settling.attemptId,
      ...(txHash ? { txHash } : {}),
    });
    return marked === 'storage'
      ? errorResponse('storage_unavailable', 503)
      : pendingResponse();
  }
  if (
    settleBody.network !== `eip155:${settling.chainId}` ||
    typeof settleBody.payer !== 'string' ||
    !isAddress(settleBody.payer) ||
    !isAddressEqual(settleBody.payer, settling.claim.payer)
  ) {
    const marked = await markPurchaseIndeterminate({
      intentSalt,
      attemptId: settling.attemptId,
      txHash,
    });
    return marked === 'storage'
      ? errorResponse('storage_unavailable', 503)
      : pendingResponse();
  }

  const recorded = await recordPurchaseTransaction({
    intentSalt,
    attemptId: settling.attemptId,
    txHash,
  });
  if (recorded === 'storage' || recorded === 'conflict') {
    return errorResponse('storage_unavailable', 503);
  }
  const finalized = await finalizeHostedPurchase({
    intentSalt,
    txHash,
  });
  if (!finalized.ok) {
    // payment success を access-ready と偽らない。txHash を持つ intent を pending index に残し、
    // KV 復旧後の status/cron が同じ entitlement へ原子的に収束させる。
    await markPurchaseIndeterminate({
      intentSalt,
      attemptId: settling.attemptId,
      txHash,
    });
    return errorResponse('purchase_provisioning', 503);
  }
  if (finalized.kind === 'finalized') {
    // 初回確定のみの付帯処理 (応答後・掟 12・いずれも no-throw = 掟 13):
    // ①表示専用の購入数カウンタ ②出品者への「商品が売れました」push (opt-in 購読者のみ)。
    const soldIntent = finalized.intent;
    scheduleAfterResponse(() =>
      Promise.allSettled([
        recordHostedPurchase(soldIntent.resourceId),
        recordMetric('store_purchase'),
        notifyPaymentReceived(
          soldIntent.merchant,
          'store',
          formatJpycYenLabel(BigInt(soldIntent.merchantValue)),
        ),
      ]),
    );
  }
  if (finalized.intent.metadata.productKind === 'license') {
    // mint の RPC/KV/after 登録の失敗を、確定済み決済の応答へ波及させない。
    // Promise は after の中で完了させ、serverless の応答後凍結による中断を避ける。
    try {
      after(async () => {
        try {
          const { runLicenseWorker } = await import('@/lib/license/minter');
          const { computeLicensePaymentKey } = await import('@/lib/license/paymentKey');
          const c = finalized.intent.claim;
          await runLicenseWorker({ member: computeLicensePaymentKey({ paymentChainId: BigInt(c.chainId), paymentToken: c.token, payer: c.payer, authorizationNonce: c.nonce }), deadline: Date.now() + 8_000 });
        } catch {
          // 即時試行の障害は恒久義務と cron に委ね、購入成功を取り消さない。
        }
      });
    } catch {
      // request scope が無い場合も義務は保存済み。応答外の未追跡送信を開始しない。
    }
  }
  return settledContentResponse({
    intent: finalized.intent,
    settlement: settleBody,
  });
}

async function handleHostedPaidGet(
  req: Request,
  params: Promise<{ id: string }>,
): Promise<NextResponse> {
  if (!env.enableCreatorStore || !env.enableX402Facilitator) {
    return errorResponse('not_found', 404);
  }
  const { id } = await params;
  const payerRaw = new URL(req.url).searchParams.get('payer') ?? '';
  if (!isAddress(payerRaw)) {
    return errorResponse('invalid_payer', 422);
  }
  const payer = getAddress(payerRaw);
  if (new URL(req.url).searchParams.get('rail') === 'usdc') {
    const { handleHostedUsdcPaidGet } = await import(
      '@/lib/x402/hostedUsdcPaidRoute'
    );
    return handleHostedUsdcPaidGet(req, id, payer);
  }
  const hasPayment = Boolean(
    req.headers.get('PAYMENT-SIGNATURE') || req.headers.get('x-payment'),
  );
  return hasPayment
    ? submittedPaymentResponse({
        req,
        resourceId: id,
        payerQuery: payer,
      })
    : quoteResponse({ req, resourceId: id, payer });
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  return noStore(await handleHostedPaidGet(req, params));
}
