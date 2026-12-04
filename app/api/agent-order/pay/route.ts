// GET /api/agent-order/pay?h=&cart=&table=&pickupAt= — エージェント注文の **x402 リソース**。
//
// 402 → X-PAYMENT / PAYMENT-SIGNATURE → facilitator verify/settle という既存 x402 レール
// (app/api/paid/_shared.ts) を **踏襲** する。ただし amount / payTo / resource が注文ごとに動的なため
// _shared の first-party 固定価格 helper は使えないため、同形のフローをこの route に閉じて組む。
//   - amount   = computeAgentOrder が menu から確定した合計 (顧客申告額は信じない)
//   - payTo    = record.config.to (@handle 権威・project_mobileorder_receiver_config_to)
//   - resource = 正規順 (h, cart, table, pickupAt) で組んだ自 URL (MCP の accepts.resource 照合用)
//   - chain    = storefront.chain の deployment (facilitator/forwarder 未対応は 422 unsupported_chain)
// 新規 settle 前に不変 snapshot を予約し、nonce 束縛の finalizer で店主へ届ける。
// 予約導入前の redelivery データだけ旧 notify を使う。登録失敗は決済成功を巻き込まない (掟13)。
//
// flag: enableX402Facilitator && enableOrderRelay && enableAgentOrder が全 true でなければ 404。

import { NextResponse } from 'next/server';
import { getAddress, formatUnits, type Address } from 'viem';
import { env } from '@/lib/env';
import { normalizeHandle, isValidHandleFormat } from '@/lib/handle';
import { resolveHandle } from '@/lib/handleStore';
import { chainForSlug } from '@/lib/chains';
import { resolveDeployment } from '@/lib/tokens';
import { configuredJpycForwarderFor } from '@/lib/relay/forwarderConfig';
import { readShopLive } from '@/lib/shopLiveStore';
import { isBeforeOpen, isPastLastOrder, nearestPickupSlot, pickupSlots } from '@/lib/shopTime';
import { createJpycPaymentRequirements } from '@/lib/x402/requirements';
import { parseFacilitatorRequest } from '@/lib/x402/facilitatorSettle';
import { x402FacilitatorConfig } from '@/lib/x402/facilitatorConfig';
import { resolveFacilitatorPaymentStatus } from '@/lib/x402/facilitatorStatus';
import { OPENPAY_CANONICAL_ORIGIN } from '@/lib/x402/firstParty';
import { caip2ForChainId } from '@/lib/x402/network';
import { decodeAgentCart, computeAgentOrder } from '@/lib/agentOrder';
import { ORDER_DUST_FLOOR_WEI, sanitizeTable } from '@/lib/orderRelay';
import {
  createAgentOrderSnapshot,
  parseAgentOrderSettlement,
  parseBoundAgentOrderSnapshot,
  pickupAtForAgentOrderSnapshot,
  type AgentOrderSettlement,
  type AgentOrderSnapshot,
} from '@/lib/x402/agentOrderRecovery';
import {
  claimPaymentRedelivery,
  isFacilitatorHostedGateRejection,
  isFacilitatorPreBroadcastRejection,
  lookupPaymentRedelivery,
  paymentRedeliveryIdentity,
  promotePaymentRedelivery,
  releasePaymentRedelivery,
  type PaymentRedeliveryBinding,
  type PaymentRedeliveryIdentity,
  type PaymentRedeliveryRecord,
} from '@/lib/x402/paymentRedelivery';
import { checkFacilitatorStatusRateLimit } from '@/lib/x402/facilitatorStatusRateLimit';
import {
  buildPaymentRequiredV2,
  decodePaymentSignatureHeaderValue,
  encodePaymentRequiredHeaderValue,
  encodePaymentResponseHeaderValue,
  toV2Accept,
  v2PayloadToV1Body,
} from '@/lib/x402/v2';
import { POST as verifyPayment } from '@/app/api/facilitator/verify/route';
import { POST as settlePayment } from '@/app/api/facilitator/settle/route';
import { POST as notifyOrder } from '@/app/api/order/notify/route';

import { logger } from '@/lib/logger';
import { resolveStandardFeeConfig } from '@/lib/order/orderFeeObligation';
import { finalizeAgentOrder } from '@/lib/order/agentOrderFinalize';
import {
  checkAgentOrderAuthorization,
  lookupAgentOrderReservation,
  reserveAgentOrder,
  reservationForBinding,
  reservationRecoveryRecord,
  rememberAgentSettlement,
  releaseAgentOrderAttempt,
  claimAgentOrderRetry,
  type AgentOrderReservation,
} from '@/lib/order/agentOrderReservation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

type Accepts = ReturnType<typeof createJpycPaymentRequirements>;

type VerifyBody = { isValid?: boolean; invalidReason?: string; payer?: string };
type SettleBody = {
  success?: boolean;
  errorReason?: string;
  payer?: string;
  transaction?: string | null;
  network?: string;
} & Record<string, unknown>;

function agentOrderEnabled(): boolean {
  return (
    env.enableX402Facilitator && env.enableOrderRelay && env.enableAgentOrder
  );
}

function encodeJsonBase64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

function decodePaymentHeader(raw: string): unknown {
  return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as unknown;
}

// verify/settle へ渡す転送ヘッダ (レート制限の IP 判定用に元 IP を引き継ぐ・_shared と同形)。
function cloneForwardHeaders(req: Request): Headers {
  const h = new Headers({ 'content-type': 'application/json' });
  // Cloudflare 配下では接続元 (x-vercel-forwarded-for) と cf-connecting-ip の両方が要る (lib/net/ipHash.ts)。
  for (const name of ['x-forwarded-for', 'x-real-ip', 'x-vercel-forwarded-for', 'cf-connecting-ip']) {
    const value = req.headers.get(name);
    if (value) h.set(name, value);
  }
  return h;
}

// 正規順 (h, cart, table, pickupAt) の resource URL を組む。**受信した生 cart 文字列をそのまま echo**
// する (MCP も URLSearchParams で同順・同エンコードに組むため byte 一致し、MCP の resource 照合を通す)。
function canonicalResourceUrl(
  handle: string,
  cartParam: string,
  table: string | null,
  pickupAt: string | null,
): string {
  const params = new URLSearchParams();
  params.set('h', handle);
  params.set('cart', cartParam);
  if (table !== null) params.set('table', table);
  if (pickupAt !== null) params.set('pickupAt', pickupAt);
  return `${OPENPAY_CANONICAL_ORIGIN}/api/agent-order/pay?${params.toString()}`;
}

// 応答に載せる受取時刻 (第 7 回レビュー B12・user 裁定 R3)。402 の pickupAt = エージェントの指定値の echo、
// pickupAtEstimate = 402 発行時の候補枠での最寄り枠 (指定値と違うときだけ・**見込み**: 正規化は受注を保存する瞬間に
// 行うので、枠の境界を越えて払えば動きうる)。保存された受注の時刻は 200 の pickupAt (finalize の結果) が正。
function pickupFields(
  pickupAt: number | null,
  estimate: number | null = null,
): { pickupAt?: number; pickupAtEstimate?: number } {
  if (pickupAt === null) return {};
  return { pickupAt, ...(estimate !== null && estimate !== pickupAt ? { pickupAtEstimate: estimate } : {}) };
}

function paymentInvalidResponse(): NextResponse {
  return NextResponse.json(
    { x402Version: 1, error: 'payment_invalid' },
    { status: 402 },
  );
}

function pendingRecoveryResponse(snapshot: AgentOrderSnapshot): NextResponse {
  return NextResponse.json(
    {
      success: false,
      errorReason: 'pending',
      transaction: null,
      network: caip2ForChainId(snapshot.chainId),
      payer: snapshot.payer,
    },
    { status: 202 },
  );
}

async function authorizationOriginFailure(
  facilitatorBody: Record<string, unknown>,
  snapshot: AgentOrderSnapshot,
  hasPriorAgentBinding: boolean,
): Promise<NextResponse | null> {
  const origin = await checkAgentOrderAuthorization(facilitatorBody, hasPriorAgentBinding);
  if (origin === 'clear') return null;
  if (origin === 'unavailable') {
    return NextResponse.json({ error: 'storage_unavailable' }, { status: 503 });
  }
  if (origin === 'indeterminate') return pendingRecoveryResponse(snapshot);
  const accepts = [facilitatorBody.paymentRequirements] as Accepts;
  return challenge(
    snapshot.resource, accepts[0].description, accepts, 'payment_invalid', pickupFields(snapshot.pickupAt),
  );
}

function unusedExpiredChallenge(
  facilitatorBody: Record<string, unknown>,
  snapshot: AgentOrderSnapshot,
): NextResponse | null {
  const parsed = parseFacilitatorRequest(facilitatorBody);
  if (!parsed.ok || parsed.parsed.params.validBefore >= BigInt(Math.floor(Date.now() / 1000))) {
    return null;
  }
  // Call only on positive unused status: unknown settlement must never prompt another payment.
  const accepts = [facilitatorBody.paymentRequirements] as Accepts;
  return challenge(
    snapshot.resource, accepts[0].description, accepts, 'expired', pickupFields(snapshot.pickupAt),
  );
}

async function settledOrderResponse(input: {
  req: Request;
  snapshot: AgentOrderSnapshot;
  settlement: AgentOrderSettlement;
  reservation: AgentOrderReservation | null;
  allowLegacy?: boolean;
}): Promise<NextResponse> {
  const { req, snapshot, settlement, reservation } = input;
  const txHash = settlement.transaction;
  const orderId = `agent-${(reservation?.record.tuple.nonce ?? txHash).slice(0, 18)}`;

  // Registration failure must not turn an irreversible settled payment into another payment
  // challenge. Preserve 200 + txHash and expose registration failure for same-payment repair.
  let orderRegistered = false;
  let retryWithSameHeader = reservation !== null;
  // 保存された受注の受取時刻 (finalize が正規化して保存した値・重複なら保存済みから読んだ値)。
  let storedPickup: { pickupAt?: number; pickupAtRequested?: number } = {};
  try {
    if (reservation) {
      await rememberAgentSettlement(reservation, settlement);
      const finalized = await finalizeAgentOrder({ reservation, settlement });
      orderRegistered = finalized.ok;
      if (finalized.ok && finalized.pickupAt !== undefined) {
        storedPickup = {
          pickupAt: finalized.pickupAt,
          ...(finalized.pickupAtRequested !== undefined ? { pickupAtRequested: finalized.pickupAtRequested } : {}),
        };
      }
      retryWithSameHeader = !finalized.ok &&
        (finalized.reason === 'processing' || finalized.reason === 'storage_unavailable');
      if (!finalized.ok) {
        logger.error('order.agent.registration_failed', {
          reason: finalized.reason, txHash, orderId,
        });
      }
    } else if (input.allowLegacy !== false) {
      // No retroactive reservation: it cannot close a pre-upgrade race. Preserve legacy behavior
      // and make the compatibility exception observable without logging payment credentials.
      logger.warn('order.agent.legacy_unreserved', { txHash, orderId });
      const notifyReq = new Request(
        new URL(
          `/api/order/notify?h=${encodeURIComponent(snapshot.handle)}`,
          req.url,
        ),
        {
          method: 'POST',
          headers: cloneForwardHeaders(req),
          body: JSON.stringify({
            token: 'jpyc',
            txHash,
            chainId: snapshot.chainId,
            merchant: snapshot.merchant,
            orderId,
            items: snapshot.items,
            description: snapshot.table ?? undefined,
            pickupAt: snapshot.pickupAt ?? undefined,
            from: settlement.payer,
          }),
        },
      );
      const notifyRes = await notifyOrder(notifyReq);
      const notifyBody = (await notifyRes.json()) as { ok?: boolean };
      orderRegistered = notifyRes.status === 200 && notifyBody.ok === true;
    } else {
      logger.error('order.agent.registration_failed', {
        reason: 'reservation_unavailable', txHash, orderId,
      });
    }
  } catch (error) {
    logger.error('order.agent.registration_failed', { error, txHash, orderId });
    orderRegistered = false;
  }

  const res = NextResponse.json({
    ok: true,
    orderId,
    txHash,
    amountJpyc: formatUnits(
      BigInt(snapshot.totalMinor),
      snapshot.decimals,
    ),
    orderRegistered,
    ...storedPickup,
    ...(!orderRegistered && (reservation || input.allowLegacy === false) ? {
      paymentSettled: true,
      repair: { action: 'do_not_pay_again', retryWithSameHeader, txHash },
    } : {}),
  });
  res.headers.set('X-PAYMENT-RESPONSE', encodeJsonBase64(settlement));
  res.headers.set(
    'PAYMENT-RESPONSE',
    encodePaymentResponseHeaderValue(settlement),
  );
  return res;
}

async function recoverMatchedPayment(input: {
  req: Request;
  identity: PaymentRedeliveryIdentity;
  binding: PaymentRedeliveryBinding;
  record: PaymentRedeliveryRecord;
  reservation?: AgentOrderReservation;
}): Promise<NextResponse> {
  const { req, identity, binding, record } = input;
  const snapshot = parseBoundAgentOrderSnapshot({
    context: record.context,
    facilitatorBody: record.facilitatorBody,
    resource: binding.resource,
    identity,
  });
  if (snapshot === null) return paymentInvalidResponse();
  const originFailure = await authorizationOriginFailure(record.facilitatorBody, snapshot, true);
  if (originFailure) return originFailure;

  const owned = input.reservation
    ? { kind: 'match' as const, reservation: input.reservation }
    : await reservationForBinding(identity, snapshot, record.facilitatorBody);
  const reservation = owned.kind === 'match' ? owned.reservation : null;
  const allowLegacy = owned.kind === 'missing';
  if (reservation && record.state !== 'settled') {
    const owner = await claimAgentOrderRetry(reservation);
    if (owner) {
      // 下限 (B1) を入れる前に予約された 1 JPYC 未満の注文は、支払うと受注が残らない。未送信が確定した
      // 再試行でだけ断る (送った可能性がある・成立済みの復旧応答は下の従来どおり)。
      if (BigInt(snapshot.totalMinor) < ORDER_DUST_FLOOR_WEI) {
        await releaseAgentOrderAttempt(reservation, owner);
        return NextResponse.json({ error: 'order_below_minimum' }, { status: 422 });
      }
      // Only a proven pre-broadcast rejection resumes settlement. Use the saved binding,
      // never today's menu/handle; an ambiguous prior attempt remains status-only.
      let verifyRes: Awaited<ReturnType<typeof verifyPayment>>;
      let verified: VerifyBody;
      try {
        verifyRes = await verifyPayment(
          new Request(new URL('/api/facilitator/verify', req.url), {
            method: 'POST',
            headers: cloneForwardHeaders(req),
            body: JSON.stringify(record.facilitatorBody),
          }),
        );
        verified = await verifyRes.json() as VerifyBody;
      } catch (error) {
        // verify は broadcast しないので、ここで投げたら未送信が確定している。上で取った再試行の印を
        // 残すと、同じ署名では署名の期限まで払い直せない。その波及を断つため印を戻し、例外は今までどおり上へ投げる
        // (応答は変えない・2026-12 の監査 R2-M-08)。印を戻す処理は投げない (失敗は warn・lib/order/agentOrderReservation.ts)。
        await releaseAgentOrderAttempt(reservation, owner);
        throw error;
      }
      if (verifyRes.status !== 200 || verified.isValid !== true) {
        await releaseAgentOrderAttempt(reservation, owner);
        if (verifyRes.status !== 200) {
          return NextResponse.json(verified, { status: verifyRes.status });
        }
        const accepts = [record.facilitatorBody.paymentRequirements] as Accepts;
        return challenge(
          snapshot.resource, accepts[0].description, accepts,
          verified.invalidReason ?? 'payment_invalid',
          pickupFields(snapshot.pickupAt),
        );
      }
      const accepts = [record.facilitatorBody.paymentRequirements] as Accepts;
      return settleBoundOrder({
        req, identity, binding, snapshot,
        facilitatorBody: record.facilitatorBody,
        recoveryClaimed: false,
        recoveryOwnerToken: null,
        reservation,
        reservationOwner: owner,
        accepts,
        resourceUrl: snapshot.resource,
        description: accepts[0].description,
      });
    }
  }

  if (record.state === 'settled') {
    const settlement = parseAgentOrderSettlement(
      record.settlement,
      snapshot,
    );
    return settlement === null
      ? paymentInvalidResponse()
      : settledOrderResponse({ req, snapshot, settlement, reservation, allowLegacy });
  }

  if (!(await checkFacilitatorStatusRateLimit(req))) {
    return pendingRecoveryResponse(snapshot);
  }
  const status = await resolveFacilitatorPaymentStatus(
    record.facilitatorBody,
  );
  if (status.ok && status.state === 'unused') {
    const expired = unusedExpiredChallenge(record.facilitatorBody, snapshot);
    if (expired) return expired;
  }
  if (
    !status.ok ||
    status.state !== 'settled' ||
    status.txHash === null
  ) {
    return pendingRecoveryResponse(snapshot);
  }
  const settlement = parseAgentOrderSettlement(
    {
      success: true,
      transaction: status.txHash,
      network: caip2ForChainId(status.chainId),
      payer: status.payer,
    },
    snapshot,
  );
  if (settlement === null) return paymentInvalidResponse();

  const promotion = await promotePaymentRedelivery({
    identity,
    binding,
    settlement,
  });
  return settledOrderResponse({
    req, snapshot, settlement, reservation,
    allowLegacy: allowLegacy && promotion.kind !== 'conflict',
  });
}

function paymentRequired(
  res: NextResponse,
  resourceUrl: string,
  description: string,
  accepts: Accepts,
  error: string,
): NextResponse {
  const paymentRequiredV2 = buildPaymentRequiredV2({
    url: resourceUrl,
    description,
    mimeType: 'application/json',
    accepts: accepts.map(toV2Accept),
    error,
  });
  res.headers.set(
    'PAYMENT-REQUIRED',
    encodePaymentRequiredHeaderValue(paymentRequiredV2),
  );
  return res;
}

function challenge(
  resourceUrl: string,
  description: string,
  accepts: Accepts,
  error: string,
  extra: Record<string, unknown> = {},
  status = 402,
): NextResponse {
  return paymentRequired(
    NextResponse.json({ x402Version: 1, accepts, error, ...extra }, { status }),
    resourceUrl,
    description,
    accepts,
    error,
  );
}

export async function GET(req: Request): Promise<NextResponse> {
  if (!agentOrderEnabled()) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  const url = new URL(req.url);
  const handle = normalizeHandle(url.searchParams.get('h') ?? '');
  if (!handle || !isValidHandleFormat(handle)) {
    return NextResponse.json({ error: 'invalid_handle' }, { status: 422 });
  }
  const cartParam = url.searchParams.get('cart') ?? '';
  const tableParam = url.searchParams.get('table'); // 生値 (resource echo 用・notify が sanitize)
  const pickupAtParam = url.searchParams.get('pickupAt');
  const resourceUrl = canonicalResourceUrl(
    handle,
    cartParam,
    tableParam,
    pickupAtParam,
  );
  const binding: PaymentRedeliveryBinding = {
    scope: 'agent-order',
    resource: resourceUrl,
  };

  const paymentSignatureHeader = req.headers.get('PAYMENT-SIGNATURE');
  const paymentHeader = req.headers.get('x-payment');
  let decodedPaymentPayload: unknown;
  let decodedPaymentPayloadReady = false;
  if (paymentSignatureHeader) {
    try {
      decodedPaymentPayload = decodePaymentSignatureHeaderValue(
        paymentSignatureHeader,
      );
      decodedPaymentPayloadReady = true;
    } catch {
      // 既存 challenge 形を保つため、current requirements 生成後の payload error へ委ねる。
    }
  } else if (paymentHeader) {
    try {
      decodedPaymentPayload = decodePaymentHeader(paymentHeader);
      decodedPaymentPayloadReady = true;
    } catch {
      // 既存 challenge 形を保つため、current requirements 生成後の payload error へ委ねる。
    }
  }

  const paymentIdentity = decodedPaymentPayloadReady
    ? paymentRedeliveryIdentity(decodedPaymentPayload)
    : null;
  let paymentScopeConflict = false;
  if (paymentIdentity) {
    const delivery = await lookupPaymentRedelivery(
      paymentIdentity,
      binding,
    );
    // The durable reservation is the original binding, including after redelivery promotion,
    // expiry or conflict. Do not roundtrip its snapshot through the short-lived cache.
    const reserved = await lookupAgentOrderReservation(paymentIdentity, binding);
    if (reserved.kind === 'match') {
      return recoverMatchedPayment({
        req, identity: paymentIdentity, binding,
        record: await reservationRecoveryRecord(reserved.reservation),
        reservation: reserved.reservation,
      });
    }
    if (reserved.kind === 'conflict') paymentScopeConflict = true;
    if (!paymentScopeConflict && delivery.kind === 'match') {
      // Pre-upgrade bindings remain recoverable without reevaluating today's menu/live state.
      return recoverMatchedPayment({
        req, identity: paymentIdentity, binding, record: delivery.record,
      });
    }
    // Unavailable lookup cannot unlock anything: every new settlement still requires atomic reserve.
    paymentScopeConflict ||= delivery.kind === 'conflict';
  }

  const cartItems = decodeAgentCart(cartParam);
  if (cartItems === null) {
    return NextResponse.json({ error: 'invalid_cart' }, { status: 422 });
  }

  const resolved = await resolveHandle(handle);
  if (!resolved.ok) {
    return NextResponse.json({ error: 'kv_unavailable' }, { status: 503 });
  }
  const record = resolved.record;
  if (!record || !record.storefront) {
    return NextResponse.json({ error: 'no_storefront' }, { status: 404 });
  }
  let configTo: Address;
  try {
    configTo = getAddress(record.config.to);
  } catch {
    return NextResponse.json({ error: 'no_storefront' }, { status: 404 });
  }

  // storefront.chain (JPYC slug) → network-aware chainId。facilitator 対象外、forwarder / JPYC
  // 未設定チェーンは分割 settle 不可 = 422 unsupported_chain (誤設定を silent に成立させない)。
  const chainId = chainForSlug(record.storefront.chain).id;
  const deployment = resolveDeployment('jpyc', chainId);
  if (
    !x402FacilitatorConfig.supportedChainIds.includes(chainId) ||
    !deployment ||
    configuredJpycForwarderFor(chainId) === null
  ) {
    return NextResponse.json({ error: 'unsupported_chain' }, { status: 422 });
  }

  const order = computeAgentOrder(
    record.storefront,
    cartItems,
    deployment.decimals,
  );
  if (!order.ok) {
    return NextResponse.json({ error: order.reason }, { status: 422 });
  }
  // 受注は店舗の着金が 1 JPYC (ORDER_DUST_FLOOR_WEI) 未満の注文を保存しない (人間の notify と同じ下限)。支払い後に
  // 受注が残らない注文を作らないよう、challenge を出す前に断る (第 7 回レビュー B1・user 裁定 R3・掟 12 の例外)。
  if (order.totalMinor < ORDER_DUST_FLOOR_WEI) {
    return NextResponse.json({ error: 'order_below_minimum' }, { status: 422 });
  }

  // 不可逆な支払い challenge を作る前に、人間経路と同じ店舗受付状態を検証する。
  // 静的停止は live flag 非依存。live 読取の KV 障害は readShopLive が EMPTY へ fail-open し、
  // 付帯状態ストアの障害が決済本体へ波及するのを防ぐ (掟13)。
  if (record.storefront.acceptingOrders === false) {
    return NextResponse.json({ error: 'store_not_accepting' }, { status: 409 });
  }
  let soldOut: Set<string> | null = null;
  if (env.enableShopLive) {
    const live = await readShopLive(handle);
    if (live.paused) {
      return NextResponse.json({ error: 'store_not_accepting' }, { status: 409 });
    }
    soldOut = new Set(live.soldOut);
  }
  if (
    env.enablePreorderTime &&
    isBeforeOpen(Date.now(), record.storefront.openFrom)
  ) {
    return NextResponse.json({ error: 'store_not_accepting' }, { status: 409 });
  }
  if (
    env.enablePreorderTime &&
    isPastLastOrder(Date.now(), record.storefront.lastOrder)
  ) {
    return NextResponse.json({ error: 'store_not_accepting' }, { status: 409 });
  }
  // 受取時刻: 予約 snapshot には生の指定値を入れ (digest が時刻に依存しない = main と同じ)、正規化は finalize が
  // 受注を保存する瞬間に行う。ここでは 402 用の見込み (今の候補枠での最寄り枠) だけ出す (第 7 回レビュー B12)。
  const pickupAtRaw = pickupAtForAgentOrderSnapshot(pickupAtParam);
  let pickupAtEstimate: number | null = null;
  if (env.enablePreorderTime && record.storefront.mode === 'preorder') {
    const slots = pickupSlots(
      Date.now(),
      record.storefront.minLeadMinutes,
      record.storefront.lastOrder,
    );
    if (slots.length === 0) {
      return NextResponse.json({ error: 'store_not_accepting' }, { status: 409 });
    }
    if (pickupAtRaw !== null) pickupAtEstimate = nearestPickupSlot(slots, pickupAtRaw);
  }
  const pickup = pickupFields(pickupAtRaw, pickupAtEstimate);
  if (soldOut && cartItems.some((item) => soldOut.has(item.id))) {
    return NextResponse.json({ error: 'item_sold_out' }, { status: 409 });
  }

  const shopName =
    record.storefront.shopName || record.config.name?.trim() || `@${handle}`;
  const description = `${shopName} — ${order.summary}`.slice(0, 240);

  let accepts: Accepts;
  try {
    accepts = createJpycPaymentRequirements({
      amount: order.totalMinor,
      payTo: configTo,
      resource: resourceUrl,
      description,
      chainId,
      mimeType: 'application/json',
    });
  } catch (e) {
    // 誤設定 (feeReceiver=burn 等) の壊れた requirements をエージェントへ渡さない (503 に倒す)。
    return NextResponse.json(
      {
        x402Version: 1,
        error: 'payment_facility_unavailable',
        message: e instanceof Error ? e.message : String(e),
      },
      { status: 503 },
    );
  }

  if (!paymentSignatureHeader && !paymentHeader) {
    return challenge(resourceUrl, description, accepts, 'payment_required', pickup);
  }
  if (paymentScopeConflict) {
    return challenge(resourceUrl, description, accepts, 'payment_invalid', pickup);
  }
  if (decodedPaymentPayloadReady && paymentIdentity === null) {
    return challenge(
      resourceUrl,
      description,
      accepts,
      'invalid_payment_payload',
      pickup,
    );
  }

  // payload (v2 PAYMENT-SIGNATURE / v1 X-PAYMENT) → facilitator v1 body に正規化 (_shared と同形)。
  let facilitatorBody: Record<string, unknown>;
  if (paymentSignatureHeader) {
    let payloadV2: unknown;
    try {
      payloadV2 = decodedPaymentPayloadReady
        ? decodedPaymentPayload
        : decodePaymentSignatureHeaderValue(paymentSignatureHeader);
    } catch {
      return challenge(
        resourceUrl,
        description,
        accepts,
        'invalid_payment_payload',
        pickup,
      );
    }
    const v1Body = v2PayloadToV1Body(payloadV2, accepts);
    if (!v1Body) {
      return challenge(
        resourceUrl,
        description,
        accepts,
        'invalid_payment_payload',
        pickup,
      );
    }
    facilitatorBody = { ...v1Body };
  } else {
    let payload: unknown;
    try {
      payload = decodedPaymentPayloadReady
        ? decodedPaymentPayload
        : decodePaymentHeader(paymentHeader!);
    } catch {
      return challenge(
        resourceUrl,
        description,
        accepts,
        'invalid_payment_payload',
        pickup,
      );
    }
    facilitatorBody = {
      x402Version: 1,
      paymentPayload: payload,
      paymentRequirements: accepts[0],
    };
  }

  const bodyText = JSON.stringify(facilitatorBody);
  const verifyRes = await verifyPayment(
    new Request(new URL('/api/facilitator/verify', req.url), {
      method: 'POST',
      headers: cloneForwardHeaders(req),
      body: bodyText,
    }),
  );
  const verifyBody = (await verifyRes.json()) as VerifyBody;
  if (verifyRes.status !== 200 || verifyBody.isValid !== true) {
    // status recovery は verify 前に exact payment→resource record が一致した経路だけで行う。
    // 任意の expired/invalid payload を current cart の受注へ付け替える波及を断つ。
    if (verifyRes.status !== 200) {
      return NextResponse.json(verifyBody, { status: verifyRes.status });
    }
    return challenge(
      resourceUrl,
      description,
      accepts,
      verifyBody.invalidReason ?? 'payment_invalid',
      pickup,
    );
  }

  if (paymentIdentity === null) {
    return challenge(resourceUrl, description, accepts, 'payment_invalid', pickup);
  }
  let payer: Address;
  try {
    payer = getAddress(verifyBody.payer ?? '');
  } catch {
    return challenge(resourceUrl, description, accepts, 'payment_invalid', pickup);
  }

  const snapshot = createAgentOrderSnapshot({
    handle,
    merchant: configTo,
    payer,
    chainId,
    decimals: deployment.decimals,
    items: order.items,
    totalMinor: order.totalMinor,
    resource: resourceUrl,
    table: sanitizeTable(tableParam),
    pickupAt: pickupAtRaw,
  });
  if (
    snapshot === null ||
    parseBoundAgentOrderSnapshot({
      context: snapshot,
      facilitatorBody,
      resource: resourceUrl,
      identity: paymentIdentity,
    }) === null
  ) {
    return challenge(resourceUrl, description, accepts, 'payment_invalid', pickup);
  }

  // Check before either pre-broadcast record is created: a rejected human authorization must
  // not leave a redelivery record that would be mistaken for proof of our own submission.
  const originFailure = await authorizationOriginFailure(facilitatorBody, snapshot, false);
  if (originFailure) return originFailure;

  const claim = await claimPaymentRedelivery({
    identity: paymentIdentity,
    binding,
    facilitatorBody,
    context: snapshot,
  });
  if (claim.kind === 'conflict') {
    return challenge(resourceUrl, description, accepts, 'payment_invalid', pickup);
  }
  if (claim.kind === 'match') {
    return recoverMatchedPayment({
      req,
      identity: paymentIdentity,
      binding,
      record: claim.record,
    });
  }
  // Even when redelivery is unavailable, the independent immutable reservation is mandatory.
  const recoveryClaimed = claim.kind === 'claimed';
  const recoveryOwnerToken =
    claim.kind === 'claimed' ? claim.record.ownerToken : null;

  const reserved = await reserveAgentOrder({
    identity: paymentIdentity, snapshot, facilitatorBody,
    feeConfig: resolveStandardFeeConfig(record.storefront, chainId),
    // 手数料は x402 の料金 (買い手上乗せ・server の requirements が決めた額を Settled で照合) で徴収済み。人払いの
    // モバイル注文の料金式で判定し直さない (第 7 回レビュー B2・user 裁定 R3)。
    feeModel: 'x402',
  });
  if (reserved.kind !== 'created' && reserved.kind !== 'match') {
    // Unbound payment must never broadcast. Release only our pre-broadcast cache claim so a
    // failed write is retryable. The reservation helper CAS-releases only this request's attempt.
    if (recoveryOwnerToken) {
      await releasePaymentRedelivery({
        identity: paymentIdentity, binding, ownerToken: recoveryOwnerToken,
      });
    }
    if (reserved.kind === 'conflict') {
      return challenge(resourceUrl, description, accepts, 'payment_invalid', pickup);
    }
    return NextResponse.json({ error: 'storage_unavailable' }, { status: 503 });
  }
  if (reserved.kind === 'match') {
    return recoverMatchedPayment({
      req, identity: paymentIdentity, binding,
      record: await reservationRecoveryRecord(reserved.reservation),
      reservation: reserved.reservation,
    });
  }
  return settleBoundOrder({
    req, identity: paymentIdentity, binding, snapshot, facilitatorBody, recoveryClaimed,
    recoveryOwnerToken: recoveryOwnerToken ?? null,
    reservation: reserved.reservation,
    reservationOwner: reserved.owner,
    accepts, resourceUrl, description,
  });
}

async function settleBoundOrder(input: {
  req: Request;
  identity: PaymentRedeliveryIdentity;
  binding: PaymentRedeliveryBinding;
  snapshot: AgentOrderSnapshot;
  facilitatorBody: Record<string, unknown>;
  recoveryClaimed: boolean;
  recoveryOwnerToken: string | null;
  reservation: AgentOrderReservation;
  reservationOwner: string;
  accepts: Accepts;
  resourceUrl: string;
  description: string;
}): Promise<NextResponse> {
  const {
    req, identity, binding, snapshot, facilitatorBody, recoveryClaimed, recoveryOwnerToken,
    reservation, reservationOwner, accepts, resourceUrl, description,
  } = input;
  const settleRes = await settlePayment(
    new Request(new URL('/api/facilitator/settle', req.url), {
      method: 'POST',
      headers: cloneForwardHeaders(req),
      body: JSON.stringify(facilitatorBody),
    }),
  );
  const settleBody = (await settleRes.json()) as SettleBody;
  // 未送信が確定した拒否。一覧のほか、settle の hosted intent の関門の 2 つの応答 (503 storage_unavailable・
  // 409 hosted_intent_required) も数える: 関門は検証と submit の前なので、この呼び出しは broadcast していない。
  // 数えないと、KV の一瞬の障害の 503 で下の 2 つの印が残り、同じ署名で払い直せない (2026-12 の監査 R2-M-08)。
  const preBroadcastRejection =
    isFacilitatorPreBroadcastRejection(settleRes.status, settleBody) ||
    isFacilitatorHostedGateRejection(settleRes.status, settleBody);
  if (recoveryOwnerToken !== null && preBroadcastRejection) {
    await releasePaymentRedelivery({
      identity,
      binding,
      ownerToken: recoveryOwnerToken,
    });
  }
  if (preBroadcastRejection) {
    await releaseAgentOrderAttempt(reservation, reservationOwner);
  }
  if (settleRes.status !== 200 || settleBody.success !== true) {
    if (
      settleBody.errorReason === 'pending' &&
      (await checkFacilitatorStatusRateLimit(req))
    ) {
      const originFailure = await authorizationOriginFailure(facilitatorBody, snapshot, true);
      if (originFailure) return originFailure;
      const status = await resolveFacilitatorPaymentStatus(
        facilitatorBody,
      );
      if (status.ok && status.state === 'unused') {
        const expired = unusedExpiredChallenge(facilitatorBody, snapshot);
        if (expired) return expired;
      }
      if (
        status.ok &&
        status.state === 'settled' &&
        status.txHash !== null
      ) {
        const recovered = parseAgentOrderSettlement(
          {
            success: true,
            transaction: status.txHash,
            network: caip2ForChainId(status.chainId),
            payer: status.payer,
          },
          snapshot,
        );
        if (recovered) {
          const promotion = await promotePaymentRedelivery({
            identity,
            binding,
            settlement: recovered,
          });
          if (promotion.kind === 'conflict') {
            logger.warn('order.agent.redelivery_promotion_conflict');
          }
          return settledOrderResponse({
            req,
            snapshot,
            settlement: recovered,
            reservation,
          });
        }
      }
    }
    if (settleRes.status === 200) {
      return challenge(
        resourceUrl,
        description,
        accepts,
        settleBody.errorReason ?? 'settlement_failed',
        pickupFields(snapshot.pickupAt),
      );
    }
    return NextResponse.json(settleBody, { status: settleRes.status });
  }

  const settlement = parseAgentOrderSettlement(
    {
      ...settleBody,
      success: true,
      network: settleBody.network ?? caip2ForChainId(snapshot.chainId),
      payer: settleBody.payer ?? snapshot.payer,
    },
    snapshot,
  );
  if (settlement === null) {
    // malformed な内部 success が空 txHash の受注登録へ波及するのを断つ。facilitator の
    // 正常 success 契約は transaction/network/payer を常に返すため、通常応答は不変。
    return NextResponse.json(
      { success: false, errorReason: 'settlement_invalid' },
      { status: 502 },
    );
  }
  if (recoveryClaimed) {
    const promotion = await promotePaymentRedelivery({
      identity,
      binding,
      settlement,
    });
    if (promotion.kind === 'conflict') {
      logger.warn('order.agent.redelivery_promotion_conflict');
    }
  }
  return settledOrderResponse({ req, snapshot, settlement, reservation });
}
