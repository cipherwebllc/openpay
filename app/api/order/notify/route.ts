// モバイル注文「受注リレー」: 顧客の決済成功 webhook (openpay.checkout.success) を受け、
// txHash をオンチェーン検証して店主 (受取アドレス) の KV 受注リストへ追加する。
// SIWE 無し (顧客端末から発火) ゆえ、(1) @handle 束縛 (config.to===merchant)、(2) IP レート制限、
// (3) on-chain 検証 (from 非依存・to=merchant への実着金)、(4) txHash 冪等 (1 決済 1 注文) で守る。
// 受注は **advisory**: 実着金額を権威保存・商品/テーブルは顧客申告。flag OFF は 404 (本番 inert)。
// 設計: plans/swift-puzzling-sky.md。
import { orderBindEnforced, receiptHasRelayEvidence, verifyOrderBinding } from '@/lib/order/orderBindingVerify';
import { recordMetricAfterResponse } from '@/lib/metrics';
import { NextResponse, after } from 'next/server';
import { createPublicClient, getAddress, isAddress, parseUnits, type Address, type Hex } from 'viem';
import { env, isMainnet } from '@/lib/env';
import {
  chainObjectForId,
  transportForChain,
} from '@/lib/chains';
import { resolveDeployment } from '@/lib/tokens';
import {
  verifyJpycStandardFeePairOnChain,
  verifyJpycTransferToOnChain,
} from '@/lib/feeVerify';
import {
  kvSet,
  kvGet,
  kvDel,
  kvLpush,
  kvLrange,
  kvLtrim,
  kvExpire,
  kvEval,
  isKvConfigured,
} from '@/lib/kv';
import { checkRateLimit, checkReadRateLimit } from '@/lib/relay/relayGuards';
import { relayGasFeeValue } from '@/lib/relay/forwarderConfig';
import { readJsonBodyCapped } from '@/lib/httpBodyCap';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { anonymizeIp } from '@/lib/relay/relayRoute';
import { resolveHandle } from '@/lib/handleStore';
import { isValidHandleFormat, normalizeHandle } from '@/lib/handle';
import { storefrontDiscountWei } from '@/lib/mobileOrderDiscount';
import {
  orderListKey,
  orderUsedKey,
  orderUsedAuthKey,
  orderStatusPointerKey,
  orderIdentityOf,
  parseStoredOrder,
  serializeOrder,
  sanitizeOrderItems,
  sanitizeOrderMemo,
  sanitizeTable,
  declaredItemsTotalMinor,
  evaluateOrderAmount,
  isTxHashLike,
  ORDER_DUST_FLOOR_WEI,
  ORDER_LIST_MAX,
  ORDER_LIST_TTL_SEC,
  ORDER_MARK_PENDING,
  ORDER_DONE_TTL_SEC,
  ORDER_MARK_DONE,
  ORDER_PENDING_TTL_SEC,
  ORDER_ID_MAX,
  type StoredOrder,
} from '@/lib/orderRelay';
import { resolveStandardFeeConfig, standardFeeObligationFromReceipt } from '@/lib/order/orderFeeObligation';
import { receiptAuthorizations } from '@/lib/order/agentOrderReceipt';
import { settledSaleSplit } from '@/lib/order/settledSaleSplit';
import { agentReservationKey, agentTransactionKey, receiptHasAgentReservation } from '@/lib/order/agentOrderReservation';
import {
  legacyBillingPaymentKey,
  paymentClaimKey,
  paymentClaimResultValue,
} from '@/lib/paymentClaim';
import { isOrderTokenLike } from '@/lib/orderToken';
import { logger } from '@/lib/logger';
import { notifyPaymentReceived } from '@/lib/push/notify';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

// body 上限 (逐次読みで打ち切る)。受注 payload は明細 (ORDER_ITEMS_MAX) + オプション名 + メモが
// 上限で、64KB あれば正当な注文は通る。money-path は不変 (追加の 413 分岐のみ)。
const ORDER_NOTIFY_BODY_MAX_BYTES = 64 * 1024;

// 過去の着金が新規注文へ流用される波及を減らす暫定 replay 緩和。支払い目的の証明ではない。
// canonical block 時刻で 30 分以内 (境界含む) とし、server 時計に対する未来ずれは 2 分まで許容する。
const ORDER_PAYMENT_MAX_AGE_MS = 30n * 60n * 1000n;
const ORDER_PAYMENT_FUTURE_TOLERANCE_MS = 2n * 60n * 1000n;

const AMOUNT_ADVISORY_BPS_CAP = 300;

/** webhook の値引き (お客様の画面が URL から付けた額・token 単位の 10 進)。形が正しくなければ null。 */
function declaredDiscountMinor(raw: unknown, decimals: number): bigint | null {
  if (typeof raw !== 'string' || !/^\d+(\.\d+)?$/.test(raw)) return null;
  try {
    return parseUnits(raw, decimals);
  } catch {
    return null;
  }
}
const FEE_RECONCILE_RETRY_MS = [0, 1_000, 4_000, 10_000] as const;

// 既存 raw が残っているときだけ同じ位置へ置換し、Pro/CSV/billing と共有する fee tx の恒久
// claim も同一 Redis transaction 内で確定する。受注ボードの同時 fulfill 更新を失わず、1 本の
// fee tx が別注文・別商品へ波及する replay を断つ。list の位置と TTL は LPOS + LSET なので不変。
const RECONCILE_FEE =
  "local idx=redis.call('LPOS',KEYS[1],ARGV[1]); " +
  'if not idx then return 0 end; ' +
  "if redis.call('EXISTS',KEYS[2])==1 or redis.call('EXISTS',KEYS[3])==1 then return -1 end; " +
  "redis.call('SET',KEYS[2],ARGV[3]); " +
  "redis.call('LSET',KEYS[1],idx,ARGV[2]); return 1";

// 同一 receipt 内の fee を徴収済みとして保存する瞬間に、その txHash を用途横断 claim する。
// claim 確認と注文 LPUSH の間へ別注文 reconciliation が割り込んで同じ fee を二重充当する波及を
// Redis 1 transaction で断つ。既存 global/legacy claim があれば未収版を保存し badge を残す。
// Lua の runtime error は先行 write を rollback しないため、未収版 LPUSH→SET claim→徴収済み版
// LSET の順にする。どこで止まっても「未保存」または「未収表示が安全側に残る」だけにし、
// claim 無しの徴収済み注文や、claim だけ残る受注喪失へ波及させない。
const STORE_ORDER_WITH_INLINE_FEE_CLAIM =
  'local claimed=0; ' +
  "if redis.call('EXISTS',KEYS[2])==0 and redis.call('EXISTS',KEYS[3])==0 then " +
  "redis.call('LPUSH',KEYS[1],ARGV[1]); redis.call('SET',KEYS[2],ARGV[3]); " +
  "redis.call('LSET',KEYS[1],0,ARGV[2]); claimed=1; " +
  "else redis.call('LPUSH',KEYS[1],ARGV[1]); end; return claimed";

function fail(error: string, status: number) {
  return NextResponse.json({ ok: false, error }, { status });
}

// 429 の warn `order.notify.rate_limited` (ENABLE_ORDER_BIND_ENFORCE の点灯判断・docs/DEPLOY_CHECKLIST.md §13.7)。
// logger.warn は 1 回ごとに Sentry へも送る (lib/logger.ts) ので、拒否のたびに書くと、無認証のこの endpoint では
// 攻撃者が Sentry のイベント量を決められ、Sentry の枠を使い切ってほかの警告が届かなくなる波及になる。それを断つため
// lib/agent/activityRateLimit.ts と同じく、プロセス内で 1 分に 1 回だけ書く。枠ごとに数え (subnet の枠の flood が
// txHash の枠の拒否を隠さない)、書かなかった数は次の warn の suppressed に載せる。応答と制御の流れは変えない (掟 12)。
const RATE_LIMITED_WARN_INTERVAL_MS = 60_000;
const rateLimitedWarn = {
  tx: { lastAtMs: 0, suppressed: 0 },
  subnet: { lastAtMs: 0, suppressed: 0 },
};

function warnRateLimited(limiter: 'tx' | 'subnet', ipPrefix: string): void {
  const state = rateLimitedWarn[limiter];
  const now = Date.now();
  if (now - state.lastAtMs < RATE_LIMITED_WARN_INTERVAL_MS) {
    state.suppressed += 1;
    return;
  }
  // ログには生 IP を残さない (subnet の枠の鍵と同じ匿名化済みの prefix だけ)。
  logger.warn('order.notify.rate_limited', { limiter, ipPrefix, suppressed: state.suppressed });
  state.lastAtMs = now;
  state.suppressed = 0;
}

async function reconcileCollectedStandardFee(args: {
  merchant: Address;
  merchantTxHash: Hex;
  feeTxHash: Hex;
  chainId: number;
  token: Address;
  feeReceiver: Address;
  waitForOrder: boolean;
  checkReservation: boolean;
  publicClient: Parameters<
    typeof verifyJpycStandardFeePairOnChain
  >[0]['publicClient'];
}): Promise<void> {
  const listKey = orderListKey(args.merchant);
  let verifiedObligation: {
    merchantAmount: string;
    feeAmount: string;
    feeAlternateAmount?: string;
  } | null = null;
  let sawTarget = false;

  for (let attempt = 0; attempt < FEE_RECONCILE_RETRY_MS.length; attempt++) {
    const delayMs = FEE_RECONCILE_RETRY_MS[attempt];
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const list = await kvLrange(listKey, 0, ORDER_LIST_MAX - 1);
    if (!list.ok) {
      logger.warn('order.notify.fee_reconcile_kv_error', {
        reason: list.reason,
        op: 'read',
        chainId: args.chainId,
        merchant: args.merchant,
      });
      continue;
    }

    let oldRaw: string | null = null;
    let storedOrder: StoredOrder | null = null;
    for (const raw of list.value ?? []) {
      const parsed = parseStoredOrder(raw);
      if (
        parsed?.txHash.toLowerCase() === args.merchantTxHash.toLowerCase() &&
        parsed.feeUncollected === true
      ) {
        oldRaw = raw;
        storedOrder = parsed;
        break;
      }
    }
    // fresh/pending POST と保存処理の短い race は bounded retry し、既に解消済み・72h 失効は no-op。
    if (!oldRaw || !storedOrder) {
      if (!args.waitForOrder) return;
      continue;
    }
    sawTarget = true;

    // 保存時に server が storefront 設定 + on-chain merchant leg から確定した obligation を使う。
    // 後日の mode/feePayer/flag 変更で既存未収が減額・回収不能へ波及するのを断つ。旧/壊れレコードで
    // expected が無い場合は badge を消さず安全側 no-op（body や現在設定から推測して補完しない）。
    // Bound relay orders cannot borrow a later standard fee pair; preserve their verified commitment.
    if (!storedOrder.feeExpectedAmount || storedOrder.bindingDigest) return;
    const merchantValue = BigInt(storedOrder.amount);
    const expectedFee = BigInt(storedOrder.feeExpectedAmount);
    const alternateFee = storedOrder.feeExpectedAmountAlt
      ? BigInt(storedOrder.feeExpectedAmountAlt)
      : undefined;

    if (
      verifiedObligation === null ||
      storedOrder.amount !== verifiedObligation.merchantAmount ||
      storedOrder.feeExpectedAmount !== verifiedObligation.feeAmount ||
      storedOrder.feeExpectedAmountAlt !==
        verifiedObligation.feeAlternateAmount
    ) {
      const result = await verifyJpycStandardFeePairOnChain({
        publicClient: args.publicClient,
        includeReceiptLogs: args.checkReservation,
        merchantTxHash: args.merchantTxHash,
        feeTxHash: args.feeTxHash,
        expected: {
          token: args.token,
          merchant: args.merchant,
          merchantValue,
          feeReceiver: args.feeReceiver,
          feeMinValue: expectedFee,
          ...(alternateFee !== undefined
            ? { feeAlternateValue: alternateFee }
            : {}),
        },
      });
      if (!result.ok) {
        logger.warn('order.notify.fee_reconcile_verify_failed', {
          reason: result.reason,
          chainId: args.chainId,
          merchant: args.merchant,
        });
        if (
          (result.reason === 'rpc_error' ||
            result.reason === 'tx_not_found') &&
          attempt + 1 < FEE_RECONCILE_RETRY_MS.length
        ) {
          continue;
        }
        return;
      }
      if (args.checkReservation) {
        // Classify inside after(): relay evidence cannot borrow a standard fee pair, and RPC
        // latency/failure must not change the historical duplicate/processing response.
        if (receiptHasRelayEvidence(args.chainId, args.token, result.receiptLogs)) return;
        if (await receiptHasAgentReservation(args.chainId, args.token, result.receiptLogs) !== 'clear') return;
      }
      verifiedObligation = {
        merchantAmount: storedOrder.amount,
        feeAmount: storedOrder.feeExpectedAmount,
        ...(storedOrder.feeExpectedAmountAlt
          ? { feeAlternateAmount: storedOrder.feeExpectedAmountAlt }
          : {}),
      };
    }

    const reconciled: StoredOrder = { ...storedOrder };
    delete reconciled.feeUncollected;
    delete reconciled.feeExpectedAmount;
    delete reconciled.feeExpectedAmountAlt;
    const cas = await kvEval<number>(
      RECONCILE_FEE,
      [
        listKey,
        paymentClaimKey(args.chainId, args.feeTxHash),
        legacyBillingPaymentKey(args.chainId, args.feeTxHash),
      ],
      [
        oldRaw,
        serializeOrder(reconciled),
        paymentClaimResultValue('order'),
      ],
    );
    if (!cas.ok) {
      logger.warn('order.notify.fee_reconcile_kv_error', {
        reason: cas.reason,
        op: 'cas',
        chainId: args.chainId,
        merchant: args.merchant,
      });
      continue;
    }
    if (cas.value === 1) {
      logger.info('order.notify.fee_reconciled', {
        chainId: args.chainId,
        merchant: args.merchant,
      });
      return;
    }
    if (cas.value === -1) {
      logger.warn('order.notify.fee_reconcile_replay', {
        chainId: args.chainId,
        merchant: args.merchant,
      });
      return;
    }
    // cas.value === 0: 受注ボードの同時更新で oldRaw が消えた。再読込して最新状態を位置維持で更新する。
  }

  if (sawTarget) {
    logger.warn('order.notify.fee_reconcile_conflict', {
      reason: 'retry_exhausted',
      chainId: args.chainId,
      merchant: args.merchant,
    });
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  if (!env.enableOrderRelay) return fail('not_found', 404);

  // handle は URL query (?h=) で受ける。MobileOrderView が webhook URL に固定し、
  // CheckoutForm は payload を POST するだけ (CheckoutForm 無改変)。
  const handle = normalizeHandle(new URL(req.url).searchParams.get('h') ?? '');
  if (!handle) return fail('handle_required', 400);
  if (!isValidHandleFormat(handle)) return fail('invalid_handle', 400);

  const capped = await readJsonBodyCapped(req, ORDER_NOTIFY_BODY_MAX_BYTES);
  if (!capped.ok) {
    if (capped.reason === 'too_large') return fail('payload_too_large', 413);
    return fail('invalid_json', 400);
  }
  const body: unknown = capped.value;
  if (typeof body !== 'object' || body === null) return fail('invalid_body', 400);
  const o = body as Record<string, unknown>;

  // 入力検証。txHash は mode により payload キーが違う (relay/gasless=txHash・standard=merchantTxHash)。
  if (o.token !== 'jpyc') return fail('unsupported_token', 400);
  const txHashRaw = o.txHash ?? o.merchantTxHash;
  if (!isTxHashLike(txHashRaw)) return fail('invalid_tx', 400);
  if (typeof o.merchant !== 'string' || !isAddress(o.merchant)) return fail('invalid_merchant', 400);
  if (typeof o.chainId !== 'number' || !Number.isInteger(o.chainId)) return fail('invalid_chain', 400);
  const txHash = txHashRaw as Hex;
  const merchant = getAddress(o.merchant);
  const chainId = o.chainId;

  // 書込 authz: @handle 公開店舗のみ (config.to === merchant)。bare ?s= 経由は書けない。
  const resolved = await resolveHandle(handle);
  if (!resolved.ok) return fail('kv_unavailable', 503);
  const record = resolved.record;
  if (!record) return fail('handle_not_found', 404);
  let configTo: Address;
  try {
    configTo = getAddress(record.config.to);
  } catch {
    return fail('handle_not_found', 404);
  }
  if (configTo !== merchant) return fail('merchant_mismatch', 403);

  // 決済後の登録なので 5/分の枠は txHash ごと: 同じ NAT / 店内 Wi-Fi の別客の通知が
  // 互いの枠を消費して受注喪失へ波及するのを断つ。同一決済の連打は既存の制限で抑える。
  // txHash を替える flood が RPC/KV 負荷へ波及するのは寛容な subnet backstop (120/分) で断つ。
  // 両 limiter の storage 障害は既存 helper と同じ fail-open で受注登録へ波及させない。
  const ipPrefix = anonymizeIp(
    clientIp(req) ?? '',
  );
  // txHash はオンチェーンで公開される。枠を txHash だけで数えると、受取ウォレット宛ての着金を見た
  // 第三者が同じ txHash を先に 5 回送るだけで枠を使い切り、お客様の正規の通知が 429 で受注ボードに
  // 出なくなる (第 9 回レビュー E-1・ORDER_BIND_ENFORCE の点灯後に効く)。枠を txHash と IP bucket
  // (hashIpBucket: IPv4 /32・IPv6 /64 の HMAC) の組にして、別の IP からの試行が正規の通知の枠を
  // 使わないようにする。鍵は txHash を含んだままなので、同じ NAT の別決済が互いの枠を使わない上の
  // 趣旨は変わらない。IP bucket が取れない要求 (IP_HASH_SECRET 欠落・IP ヘッダ無し) は 'none' の
  // 1 つの枠を共有する = 従来の txHash だけの鍵と同じ広さ。HMAC の 64 桁 hex なので 'none' と衝突しない。
  const txIpBucket = hashIpBucket(clientIp(req)) ?? 'none';
  const allowed = await checkRateLimit([`order:tx:${txHash.toLowerCase()}:${txIpBucket}`]);
  if (!allowed) {
    warnRateLimited('tx', ipPrefix);
    return fail('rate_limited', 429);
  }
  if (!(await checkReadRateLimit(`order:${ipPrefix}`, 120, 60))) {
    warnRateLimited('subnet', ipPrefix);
    return fail('rate_limited', 429);
  }

  const chain = chainObjectForId(chainId);
  const deployment = resolveDeployment('jpyc', chainId);
  if (!chain || !deployment) return fail('unsupported_chain', 400);
  const feeConfig = resolveStandardFeeConfig(record.storefront, chainId);
  const feeTxHash = isTxHashLike(o.feeTxHash)
    ? (o.feeTxHash as Hex)
    : null;

  const queueFeeReconciliation = (waitForOrder = false, checkReservation = false) => {
    if (!feeTxHash || !env.feeReceiverConfigured) return;
    after(async () => {
      try {
        const publicClient = createPublicClient({
          chain,
          transport: transportForChain(chainId),
        });
        if (checkReservation) {
          // Completed agent batches are fenced without another receipt RPC. Unknown public
          // claims are checked against the SAME merchant receipt used by fee verification below.
          const agent = await kvGet(agentTransactionKey(chainId, txHash));
          if (!agent.ok || agent.value !== null) return;
        }
        await reconcileCollectedStandardFee({
          merchant,
          merchantTxHash: txHash,
          feeTxHash,
          chainId,
          token: deployment.address,
          feeReceiver: getAddress(env.feeReceiver),
          waitForOrder,
          checkReservation,
          publicClient,
        });
      } catch (e) {
        // 手数料表示の付帯 reconciliation 障害を受注 webhook の既存応答へ波及させない。
        // 未収フラグを残す安全側に倒し、偽成功にせず observable にする。
        logger.warn('order.notify.fee_reconcile_unexpected', {
          reason: e instanceof Error ? e.message : String(e),
          chainId,
          merchant,
        });
      }
    });
  };

  // mainnet は KV 必須 (fail-open で未検証/未保存のまま素通りさせない)。
  if (isMainnet && !isKvConfigured()) return fail('kv_required', 503);

  // 冪等クレーム: **txHash のみ** (1 決済 1 注文)。**二段ロック** (P1-E/P1-F)。
  // ステージ1 = pending クレーム (短 TTL)。検証中に maxDuration タイムアウトで done 昇格前に強制終了しても
  // pending は ORDER_PENDING_TTL_SEC で自然失効する → 正規注文が最大 72h ロックされ消失する事故 (P1-F) を断つ。
  const usedKey = orderUsedKey(chainId, txHash);
  let existingMarker: 'done' | 'pending' | null = null;
  if (isKvConfigured()) {
    const claim = await kvSet(usedKey, ORDER_MARK_PENDING, {
      nx: true,
      ttlSec: ORDER_PENDING_TTL_SEC,
    });
    if (!claim.ok) return fail('kv_error', 503);
    if (claim.value === null) {
      // nx 失敗 = 既存マーカーあり。done (ORDER_DONE_TTL_SEC) と pending (検証中) を読み分ける。
      const existing = await kvGet(usedKey);
      if (!existing.ok) return fail('kv_error', 503);
      existingMarker = existing.value === ORDER_MARK_DONE ? 'done' : 'pending';
      // Bind-less duplicates retain their historical immediate response under either rollout flag.
      // The after() task verifies reservation and relay evidence before any standard fee claim.
      if (!Object.hasOwn(o, 'bind')) {
        queueFeeReconciliation(existingMarker === 'pending', true);
        return existingMarker === 'done'
          ? NextResponse.json({ ok: true, duplicate: true }) : fail('processing', 409);
      }
    }
  }

  // この通知が持っている冪等の鍵を 2 つの旗で持つ。releaseClaim は持っている鍵だけを消す。
  //   holdsTxKey   = txHash の鍵。既存の印が無いとき (上で pending を取ったとき) に持つ。今までの
  //                  `!existingMarker` と同じ値で始まり、下の「複数の支払いの receipt」の道でだけ下ろす。
  //   holdsAuthKey = 支払い (authorization) ごとの鍵。「複数の支払いの receipt」の道で pending を取ったときだけ立つ。
  //                  普通の注文 (AuthorizationUsed が 1 つ) では最後まで false で、この鍵を読みも書きもしない。
  let holdsTxKey = existingMarker === null;
  let holdsAuthKey = false;
  let authKey: string | null = null;
  // A rejected replay must not delete another request's pending/done marker.
  const releaseClaim = async () => {
    if (holdsTxKey) await kvDel(usedKey);
    if (holdsAuthKey && authKey) await kvDel(authKey);
  };

  // 受注保存の確定フラグ (kvLpush 成功で true)。catch の解放判定に使う: 保存確定後は pending/done を
  // 消さない (done 昇格済を消すと同一 tx が二重注文になり得るため・下記 catch 参照)。
  let orderStored = false;

  try {
    // on-chain 検証 (from 非依存・to=merchant への実着金合計 ≥ dust フロア)。
    const publicClient = createPublicClient({ chain, transport: transportForChain(chainId) });
    const result = await verifyJpycTransferToOnChain({
      publicClient,
      txHash,
      includeReceiptLogs: true,
      expected: {
        token: deployment.address,
        to: merchant,
        minValue: ORDER_DUST_FLOOR_WEI,
        ...(env.feeReceiverConfigured
          ? { feeReceiver: getAddress(env.feeReceiver) }
          : {}),
      },
    });

    if (!result.ok) {
      // 検証不成立 → クレーム解放。rpc_error は retryable(503)・それ以外は顧客起因(422)。
      await releaseClaim();
      logger.warn('order.notify.verify_failed', { reason: result.reason, chainId, merchant });
      return fail(result.reason, result.reason === 'rpc_error' ? 503 : 422);
    }

    // ここから 4 つは「複数の支払いの receipt」(multi) のための材料。定義だけで、ここでは何も読まない。
    //
    // Forwarder の settle は誰でも呼べるので、第三者がお客様の settle を自分の支払いと 1 つの取引に束ねて先に通せる。
    // そのとき取引ごとの冪等 (txHash の鍵) と取引ごとの予約の柵は、束ねた側の注文や予約に当たり、お客様の支払いが
    // お店に届いているのに注文が登録されない。この波及を断つために、次の 3 つがそろう注文だけ、冪等と予約を
    // 支払い (authorization) ごとに見る (multiAuthorizationOf が null でない = multi):
    //   - bind があり、注文の内容と secret から組んだ nonce が forwarder の settle とただ 1 つ合った
    //     (binding.order と binding.authorization。他人の支払いを自分の注文として名乗れない)
    //   - receipt に対象の token の AuthorizationUsed が 2 つ以上ある
    //   - KV がある (KV の無い環境は鍵を取らず保存もしない。今までの道のまま)
    // どれかが欠ける注文 (AuthorizationUsed が 1 つの普通の注文を含む) は multi の分岐に 1 つも入らない =
    // 応答・鍵・順番・KV の読み書きは今までと同じ。前へ動くのは KV も RPC も読まない binding の計算だけで、
    // それも AuthorizationUsed が 2 つ以上の receipt で、柵が reserved のときと 30 分の窓を過ぎたときに限る。
    const receiptHasMultipleAuthorizations = () =>
      !!result.receiptLogs && receiptAuthorizations(result.receiptLogs, deployment.address).length > 1;
    const computeBinding = () => verifyOrderBinding({
      body: o, handle, chainId, token: deployment.address, merchant, logs: result.receiptLogs,
      ...(env.feeReceiverConfigured ? { feeReceiver: getAddress(env.feeReceiver) } : {}),
    });
    const multiAuthorizationOf = (b: ReturnType<typeof verifyOrderBinding>) =>
      isKvConfigured() && b.ok && b.order && b.authorization && (b.authorizationCount ?? 0) > 1
        ? b.authorization
        : null;
    // 30 分の窓を過ぎた通知が、支払いごとの鍵で保存済みの注文の再送かどうか。multi の注文は txHash の鍵を done に
    // しないまま保存されることがある (ほかの支払いのエージェントの予約のために txHash の鍵を消したとき・同じ注文の
    // 2 通が競ったとき)。その注文の再送が窓を過ぎると、txHash の鍵が無いので下の鮮度の検査で tx_too_old になり、
    // 保存済みなのにお客様の画面に失敗が出る。その波及を断つため、保存済みと確かめられたときだけ true を返す。
    // 確かめられないとき (bind が無い・AuthorizationUsed が 1 つ・multi でない・柵や鍵が読めない・この支払いにエージェントの予約が
    // ある・鍵が done でない) は false = 今までと同じ tx_too_old。true でも新しく保存はしない。
    // KV を読むのは multi と分かった後だけ: bind が無い・bind が合わない・multi でない通知は、KV を 1 回も読まずに
    // false を返す (今までの tx_too_old と同じ KV の読み書き)。
    const staleMultiAlreadyStored = async (): Promise<boolean> => {
      // bind の無い通知は multi にならない (支払いごとの鍵で保存済みと認める道が無い)。
      if (!Object.hasOwn(o, 'bind')) return false;
      if (!receiptHasMultipleAuthorizations()) return false;
      const authorization = multiAuthorizationOf(computeBinding());
      if (!authorization) return false;
      const fence = await receiptHasAgentReservation(chainId, deployment.address, result.receiptLogs);
      if (fence === 'unavailable') return false;
      if (fence === 'reserved') {
        const ownReservation = await kvGet(agentReservationKey(
          chainId, deployment.address, authorization.authorizer, authorization.nonce,
        ));
        if (!ownReservation.ok || ownReservation.value !== null) return false;
      }
      const stored = await kvGet(orderUsedAuthKey(
        chainId, deployment.address, authorization.authorizer, authorization.nonce,
      ));
      return stored.ok && stored.value === ORDER_MARK_DONE;
    };

    if (!existingMarker) {
      // optional な blockNumber の欠落で getBlock が latest を返し、過去の着金が鮮度検査を
      // 素通りする波及を断つ。receipt の block が特定できるまで再試行可能な検証失敗にする。
      if (result.blockNumber === undefined) {
        await releaseClaim();
        logger.warn('order.notify.verify_failed', { reason: 'rpc_error', chainId, merchant });
        return fail('rpc_error', 503);
      }

      let blockTimestamp: bigint;
      try {
        const block = await publicClient.getBlock({ blockNumber: result.blockNumber });
        blockTimestamp = block.timestamp;
      } catch {
        // block RPC 障害が未検証の受理や pending claim の居座りへ波及しないよう、既存の再試行契約へ戻す。
        await releaseClaim();
        logger.warn('order.notify.verify_failed', { reason: 'rpc_error', chainId, merchant });
        return fail('rpc_error', 503);
      }
      const paymentAgeMs = BigInt(Date.now()) - blockTimestamp * 1000n;
      // block が server 時計より大きく未来 = server 側の時計ずれ。本物の着金を恒久拒否 (422) へ
      // 波及させないよう、再試行可能な検証失敗に倒す。
      if (paymentAgeMs < -ORDER_PAYMENT_FUTURE_TOLERANCE_MS) {
        await releaseClaim();
        logger.warn('order.notify.verify_failed', {
          reason: 'clock_skew', chainId, merchant, ageSec: Number(paymentAgeMs) / 1000,
        });
        return fail('rpc_error', 503);
      }
      if (paymentAgeMs > ORDER_PAYMENT_MAX_AGE_MS) {
        // 保存済みの multi の注文の再送だけ、重複として答える (上の staleMultiAlreadyStored)。上で取った txHash の
        // 鍵は戻す (何も保存しない)。それ以外は、この下の今までの tx_too_old。
        if (await staleMultiAlreadyStored()) {
          await releaseClaim();
          return NextResponse.json({ ok: true, duplicate: true });
        }
        await releaseClaim();
        logger.warn('order.notify.verify_failed', {
          reason: 'tx_too_old', chainId, merchant, ageSec: Number(paymentAgeMs) / 1000,
        });
        return fail('tx_too_old', 422);
      }
    }

    // Reuse the successful transfer verification's receipt, after A2a freshness checks.
    const reservation = await receiptHasAgentReservation(chainId, deployment.address, result.receiptLogs);

    // 柵は receipt の中のどれか 1 つの予約で reserved になる。複数の支払いの receipt では、束ねた側が自分の
    // エージェントの予約を入れるだけで、お客様の注文が 409 で断られる。その波及を断つため、柵が reserved で
    // AuthorizationUsed が 2 つ以上のときだけ、柵の応答の前に binding を計算して multi かどうかを見る。
    // AuthorizationUsed が 1 つの receipt と、柵が clear / unavailable のときは reservedBinding が null で、
    // 今までと同じ順 (柵の 409 / 503 を返してから binding を計算する)。
    const reservedBinding = reservation === 'reserved' && receiptHasMultipleAuthorizations() ? computeBinding() : null;
    const reservedMultiAuthorization = reservedBinding ? multiAuthorizationOf(reservedBinding) : null;
    // receipt に、この注文のものではない (束ねられたほかの支払いの) AI エージェントの予約がある。
    let foreignReservation = false;

    if (reservedMultiAuthorization) {
      // multi: この注文の authorization の予約だけを読む。
      const ownReservation = await kvGet(agentReservationKey(
        chainId, deployment.address, reservedMultiAuthorization.authorizer, reservedMultiAuthorization.nonce,
      ));
      if (!ownReservation.ok) {
        // 読めないまま進むと、エージェントが予約した支払いを人の経路が先に登録しうる。再試行できる失敗にする。
        await releaseClaim();
        return fail('storage_unavailable', 503);
      }
      if (ownReservation.value !== null) {
        // この支払いそのものがエージェントの予約 = 今までと同じ 409 (エージェントの注文の守りは弱めない)。
        await releaseClaim();
        return fail('reserved_order', 409);
      }
      foreignReservation = true;
    } else if (reservation !== 'clear') {
      await releaseClaim();
      return fail(reservation === 'reserved' ? 'reserved_order' : 'storage_unavailable', reservation === 'reserved' ? 409 : 503);
    }

    // 柵の前に計算したもの (reserved で AuthorizationUsed が 2 つ以上のとき) があればそれを使う。無ければ今までと
    // 同じくここで計算する。
    const binding = reservedBinding ?? computeBinding();
    const multiAuthorization = multiAuthorizationOf(binding);
    const multi = multiAuthorization !== null;
    if (!binding.ok) {
      await releaseClaim();
      // 追加のみ (掟 12): 断った理由を server のログにだけ残す (応答は従来どおり order_binding_mismatch の 1 つ)。
      // ENABLE_ORDER_BIND_ENFORCE の点灯判断で、bind が無いことで断った数 (bind_required) をほかの理由と分けて数える
      // (docs/DEPLOY_CHECKLIST.md §13.7)。txHash はオンチェーンで公開の値。bind の中身・IP・署名は載せない。
      logger.warn('order.notify.binding_rejected', {
        reason: binding.reason,
        enforce: orderBindEnforced(),
        bindPresent: Object.hasOwn(o, 'bind'),
        chainId,
        merchant,
        txHash,
      });
      return fail('order_binding_mismatch', 422);
    }
    if (existingMarker) {
      if (existingMarker === 'done' && binding.order) {
        // OFF's conflict warning is limited to the capped list; a trimmed unbound winner is undetectable here.
        const list = await kvLrange(orderListKey(merchant), 0, ORDER_LIST_MAX - 1);
        if (!list.ok) return fail('kv_error', 503);
        const conflict = (list.value ?? []).some((raw) => {
          const stored = parseStoredOrder(raw);
          return stored?.chainId === chainId && stored.txHash.toLowerCase() === txHash.toLowerCase() && stored.bindingMissing;
        });
        // OFF is observation only: never acknowledge the victim's opening as a registered order
        // when an unbound notification already won the transaction claim.
        if (conflict) return NextResponse.json({ ok: true, duplicate: true, bindingConflict: true });
      }
    }

    // multi で txHash の鍵に既存の印 (done / pending) があるとき。印は、同じ取引に束ねられたほかの支払いの注文が
    // 取ったものでありうるので、下の重複の応答で終わらせず、支払いごとの鍵で数え直す。ただし既存の印があると上の
    // 鮮度の検査 (自分で txHash の鍵を取ったときだけ通る) を通っていないので、同じ 30 分の窓をここで見る。窓の外の
    // 取引は保存し直さない (古い着金が新しい注文に流用される波及を断つ)。窓の外は multiWithinWindow が false の
    // ままで、下の重複の応答へ進む (txHash の鍵が done のときだけ、その前に支払いごとの鍵で確かめる = 下)。
    // ここでは鍵を 1 つも持っていない (txHash の鍵はほかの通知のもの・支払いごとの鍵はまだ取っていない) ので、
    // 途中で返すときに消す鍵は無い。
    let multiWithinWindow = false;
    if (existingMarker && multi) {
      // 上の鮮度の検査と同じ理由: block が特定できないまま進むと、過去の着金が検査を素通りする。
      if (result.blockNumber === undefined) {
        logger.warn('order.notify.verify_failed', { reason: 'rpc_error', chainId, merchant });
        return fail('rpc_error', 503);
      }
      let multiBlockTimestamp: bigint;
      try {
        const block = await publicClient.getBlock({ blockNumber: result.blockNumber });
        multiBlockTimestamp = block.timestamp;
      } catch {
        // block RPC の障害を「窓の中」とも「窓の外」とも決めない。再試行できる失敗にする。
        logger.warn('order.notify.verify_failed', { reason: 'rpc_error', chainId, merchant });
        return fail('rpc_error', 503);
      }
      const multiPaymentAgeMs = BigInt(Date.now()) - multiBlockTimestamp * 1000n;
      // server の時計のずれで本物の着金を重複や古い取引と決めない (上の検査と同じ扱い)。
      if (multiPaymentAgeMs < -ORDER_PAYMENT_FUTURE_TOLERANCE_MS) {
        logger.warn('order.notify.verify_failed', {
          reason: 'clock_skew', chainId, merchant, ageSec: Number(multiPaymentAgeMs) / 1000,
        });
        return fail('rpc_error', 503);
      }
      multiWithinWindow = multiPaymentAgeMs <= ORDER_PAYMENT_MAX_AGE_MS;
    }

    // 2026-12 の監査 R2-M-03: multi で窓の外・txHash の鍵が done のとき、その done は同じ取引に束ねられたほかの
    // 支払いの注文のものでありうる。そのまま duplicate を返すと、この支払いの注文は保存していないのに、お客様の画面は
    // 注文が届いたものとして進む (お店には届かない)。その波及を断つため、支払いごとの鍵 (multi の注文の保存の正本) を
    // 読んで答える: done → 下の今までの duplicate・pending → 409 processing (保存の途中)・無い → 上の窓の外と同じ
    // 422 tx_too_old (保存はしない)。読めないときは、保存済みとも未保存とも決めず、再試行できる失敗にする。
    // txHash の鍵が pending のとき (よその 1 通が処理中) と、multi でない注文は、今までの応答のまま (この鍵を読まない)。
    // 残る限界: 保存は済んだのに支払いごとの鍵が done で残っていない注文の、窓の外の再送は tx_too_old になる
    // (pending が残っている 120 秒のあいだは 409)。txHash の鍵が done のときだけの話で、無いときは今までも tx_too_old
    // (上の staleMultiAlreadyStored)。そうなるのは、鍵の昇格だけが失敗したとき (order.notify.promote_failed の warn)・
    // 保存と昇格の間で関数が落ちたとき・保存の応答だけが失われて下の後始末が鍵を消したあと、窓の中で送り直され
    // なかったとき (この 2 つは promote_failed の warn が出ない)・支払いごとの鍵が txHash の鍵より先に 7 日で切れた
    // とき (同じ取引のエージェントの注文が後から txHash の鍵を done にした)。
    // どれも注文はお店に届いていて、お客様の画面に失敗が出る。支払いごとの保存の証拠を受注の側に持たせるのは別の直し
    // (同じ tx の 2 件の取り違え = L6 と同じ設計)。
    if (existingMarker === 'done' && !multiWithinWindow && multiAuthorization) {
      const storedAuth = await kvGet(orderUsedAuthKey(
        chainId, deployment.address, multiAuthorization.authorizer, multiAuthorization.nonce,
      ));
      if (!storedAuth.ok) return fail('kv_error', 503);
      if (storedAuth.value === null) {
        logger.warn('order.notify.verify_failed', { reason: 'tx_too_old', chainId, merchant, multi: true });
        return fail('tx_too_old', 422);
      }
      if (storedAuth.value !== ORDER_MARK_DONE) return fail('processing', 409);
    }

    if (existingMarker && !multiWithinWindow) {
      // Only standard merchant/fee pairs are eligible; recover inline fees come from Settled.
      if (binding.kind === 'standard') queueFeeReconciliation(existingMarker === 'pending', true);
      return existingMarker === 'done'
        ? NextResponse.json({ ok: true, duplicate: true }) : fail('processing', 409);
    }

    if (multiAuthorization) {
      // receipt にほかの支払いのエージェントの予約があるとき、人の経路が txHash の鍵を done にすると、その
      // エージェントの注文の保存が衝突で断られる。自分が pending で持っている txHash の鍵を消し、以後は持って
      // いないものとして扱う (下の昇格でも done にしない)。この注文の冪等は支払いごとの鍵だけで数える。
      if (foreignReservation && holdsTxKey) {
        // 旗は消す前に下ろす (消す応答が失敗でも下ろしたまま)。消した後にエージェントの保存が txHash の鍵を done に
        // しても、この通知の後始末 (支払いごとの鍵が取れない・保存の失敗・例外) がそれをもう一度消さない。
        holdsTxKey = false;
        await kvDel(usedKey);
      }
      // 支払い (authorization) ごとの冪等。複数の支払いの receipt では、この鍵が「この支払いの注文は保存済みか」の
      // 正本 (受注の一覧とは照合しない: 内容が同じ別の注文を取り違えないため)。txHash の鍵と同じ 2 段 (pending → done)。
      authKey = orderUsedAuthKey(chainId, deployment.address, multiAuthorization.authorizer, multiAuthorization.nonce);
      const authClaim = await kvSet(authKey, ORDER_MARK_PENDING, { nx: true, ttlSec: ORDER_PENDING_TTL_SEC });
      if (!authClaim.ok) {
        // 冪等を数えられないまま保存すると二重の注文になりうる。持っている txHash の鍵を戻し、再試行できる失敗にする。
        await releaseClaim();
        return fail('kv_error', 503);
      }
      if (authClaim.value === null) {
        // 同じ支払いの注文が保存済み (done) か処理中 (pending)。txHash の鍵と同じ読み分けと応答。
        // 自分が取った txHash の鍵は戻す (この通知は何も保存しないので、pending を残さない)。
        const existingAuth = await kvGet(authKey);
        await releaseClaim();
        if (!existingAuth.ok) return fail('kv_error', 503);
        return existingAuth.value === ORDER_MARK_DONE
          ? NextResponse.json({ ok: true, duplicate: true }) : fail('processing', 409);
      }
      holdsAuthKey = true;
    }

    const receiptValue = binding.value ?? result.value;
    const snapshot = binding.order;

    const orderId = snapshot?.orderId ?? (
      typeof o.orderId === 'string' && o.orderId.length > 0
        ? o.orderId.slice(0, ORDER_ID_MAX)
        : txHash); // orderId 無し時は txHash で代替 (一意)
    const items = snapshot?.items ?? sanitizeOrderItems(o.items);
    const declaredMinor = declaredItemsTotalMinor(items, deployment.decimals);
    // 店舗の値引き (plans/discount-common.md)。正本は公開 storefront (body の値引きは使わない)。金額確認の期待額は
    // 申告明細の合計 − 値引き。値引きの無い店は 0 で従来どおり (advisory の判定式は変えない)。
    const discountMinor =
      declaredMinor === null
        ? 0n
        : storefrontDiscountWei(record.storefront?.discount, declaredMinor, deployment.decimals);
    const amountAdvisory = evaluateOrderAmount(
      declaredMinor === null ? null : declaredMinor - discountMinor,
      receiptValue,
      relayGasFeeValue(chainId),
      AMOUNT_ADVISORY_BPS_CAP,
    );

    const order: StoredOrder = {
      orderId,
      items,
      table: snapshot ? snapshot.description || null : sanitizeTable(o.description), // checkout description = テーブル番号ラベル (店内のみ)
      amount: receiptValue.toString(), // **実着金 (権威)** — recover は total−fee, free は total
      txHash,
      chainId,
      // **オンチェーン検証していない顧客申告値** (feeVerify は from を返さない・表示専用)。形式のみ検証。P1-D
      from: typeof o.from === 'string' && isAddress(o.from) ? getAddress(o.from) : '',
      ts: Date.now(),
      fulfilled: false,
    };
    if (binding.bindingMissing) order.bindingMissing = true;
    // 追加のみ (掟 12): 受理の判定は変えず、結びつけられない経路 (receipt に relay の証拠が無い = 通常の送金など)
    // で届いたことを記録し、受注のカードに「品物はお客様と確かめて」を出す (常時の開示文の代わり)。
    if (binding.kind === 'standard') order.unboundPayment = true;
    if (binding.digest) order.bindingDigest = binding.digest;
    if (amountAdvisory.mismatch) order.amountMismatch = true;
    if (amountAdvisory.unchecked) order.amountUnchecked = true;
    // 受注カードの「値引き −X」。金額が合い、お客様が今の公開設定と同じ値引きで払った注文だけ。定価で払った注文 (値引き前に
    // 開いた画面など) に、当てていない値引きを出さない。表示だけの判定で、受付・金額確認には使わない。
    // - bind で確かめた注文: お客様が払った注文の額を receipt から出し、値引き後の額とちょうど同じか。forwarder の Settled
    //   (authorization あり) は、着金と利用料が料金の式に合う形から出す (お店の履歴の行と同じ関数。どの式にも合わなければ
    //   null = 付けない)。free は着金がそのまま注文の額。body の値引きは bind の対象でないので見ない。
    //   支払いと通知の間に利用料の flag や回収の率が変わると、付かないことがある。
    // - ほか (通常の送金など): webhook の値引き (お客様の申告) が、公開設定から出した額と一致するか。
    const paidWithDiscount = (): boolean => {
      if (binding.digest === undefined) return declaredDiscountMinor(o.discount, deployment.decimals) === discountMinor;
      const paidOrderMinor = binding.authorization
        ? settledSaleSplit(receiptValue, binding.sameSourceFeeValue ?? 0n, chainId).saleAmount
        : receiptValue;
      return declaredMinor !== null && paidOrderMinor === declaredMinor - discountMinor;
    };
    if (discountMinor > 0n && !amountAdvisory.mismatch && paidWithDiscount()) {
      order.discount = discountMinor.toString();
    }
    const feeObligation = standardFeeObligationFromReceipt({
      receiptValue,
      sameSourceFeeValue: binding.sameSourceFeeValue ?? result.sameSourceFeeValue,
      config: feeConfig,
    });
    // 店舗送金確定後の fee leg 失敗が受注欠落へ波及しないよう未収状態を additive に記録する。
    // 判定/額は body でなく公開 storefront 設定 + on-chain direct merchant leg のみから導く。
    if (feeObligation && !feeObligation.collectedInline) {
      order.feeUncollected = true;
      order.feeExpectedAmount = feeObligation.expected.toString();
      if (feeObligation.alternate !== undefined) {
        order.feeExpectedAmountAlt = feeObligation.alternate.toString();
      }
    }
    // 受取予定時刻 (任意・preorder・顧客申告=advisory 表示用・items/table と同じ寛容さ)。正の有限数かつ
    // **near-future 窓内** (now-1h 〜 now+14d) のみ保存。スロット/lastOrder との厳密照合はしない (advisory)
    // が、年 9999 等の極端値で受注ボードの表示を汚さないよう sane 窓外は drop する (clock skew に -1h)。
    const pickupAt = snapshot?.pickupAt ?? o.pickupAt;
    if (typeof pickupAt === 'number' && Number.isFinite(pickupAt)) {
      const at = Math.floor(pickupAt);
      const nowMs = Date.now();
      if (at > nowMs - 60 * 60 * 1000 && at < nowMs + 14 * 24 * 60 * 60 * 1000) {
        order.pickupAt = at;
      }
    }
    const customerMemo = snapshot?.customerMemo ?? sanitizeOrderMemo(o.customerMemo);
    if (customerMemo) order.customerMemo = customerMemo;

    if (isKvConfigured()) {
      const key = orderListKey(merchant);
      const save = feeObligation?.collectedInline
        ? await kvEval<number>(
            STORE_ORDER_WITH_INLINE_FEE_CLAIM,
            [
              key,
              paymentClaimKey(chainId, txHash),
              legacyBillingPaymentKey(chainId, txHash),
            ],
            [
              serializeOrder({
                ...order,
                feeUncollected: true,
                feeExpectedAmount: feeObligation.expected.toString(),
                ...(feeObligation.alternate !== undefined
                  ? {
                      feeExpectedAmountAlt:
                        feeObligation.alternate.toString(),
                    }
                  : {}),
              }),
              serializeOrder(order),
              paymentClaimResultValue('order'),
            ],
          )
        : await kvLpush(key, serializeOrder(order));
      if (!save.ok) {
        await releaseClaim(); // 保存できなければ pending クレームも戻す (リトライで再投入可能に)
        return fail('kv_error', 503);
      }
      // inline 保存の Lua は 0 (未収版を保存) / 1 (徴収済み版を保存) だけを返す。kvEval は Redis の値の形までしか確かめない
      // ので、それ以外 (nil・文字列・配列) を保存済みと読まない: 受注 0 件のまま 200 と done マーカーを返し、再送も duplicate に
      // なって復旧できなくなる波及を断つ。保存失敗と同じく pending クレームを戻して 503 にする。
      if (feeObligation?.collectedInline && save.value !== 0 && save.value !== 1) {
        await releaseClaim();
        return fail('kv_error', 503);
      }
      if (feeObligation?.collectedInline && save.value !== 1) {
        order.feeUncollected = true;
        order.feeExpectedAmount = feeObligation.expected.toString();
        if (feeObligation.alternate !== undefined) {
          order.feeExpectedAmountAlt =
            feeObligation.alternate.toString();
        }
      }
      orderStored = true; // 受注は KV に確定。以降 pending クレームは消さない (下記 catch 参照)。
      // 追加のみ (掟 12): 束縛なしの relay 注文を保存したことを warn で残す (保存 1 回につき 1 回 = txHash の冪等で
      // ふつうは 1 支払いにつき 1 回)。info の order.notify.stored は既定の log level では出ないので、ENABLE_ORDER_BIND_ENFORCE
      // の点灯判断で本番 KV を読まずに数えられるようにする (docs/DEPLOY_CHECKLIST.md §13.7)。orderId はお客様の入力なので
      // 丸ごとは載せず、旧 agent 経路の手がかり (agent- で始まるか) だけを載せる。
      if (order.bindingMissing) {
        logger.warn('order.notify.binding_missing_stored', {
          chainId,
          merchant,
          txHash,
          orderIdAgentPrefix: orderId.startsWith('agent-'),
        });
      }
      // 月次メトリクス (運営ヒント・no-throw)。応答後に after() で完了させる (投げっぱなしは凍結で途切れる・第 7 回レビュー F9)。
      recordMetricAfterResponse('order');
      // ステージ2 = pending → done 昇格 (TTL を ORDER_DONE_TTL_SEC = 7 日へ上書き)。**保存確定の後**に昇格するのが肝:
      // 逆順 (昇格→保存) だと昇格後に保存失敗した tx が 7 日ブロックのまま喪失する (P1-F を悪化)。
      // 保存→昇格の順なら最悪でも「未昇格 pending の自然失効 → 再 POST で復旧」に倒れる (喪失より二重が安全)。
      // マーカーが消えた後の同じ tx は上の 30 分窓 (tx_too_old) が弾く (C10/R6・tests の characterization)。
      // txHash の鍵は、自分が持っているときだけ昇格する。multi でない注文はここで必ず持っている (既存の印が
      // あれば上の重複の応答で終わっている) ので、今までと同じ昇格。multi で持っていないのは、ほかの通知の印が
      // あるか、ほかの支払いのエージェントの予約のために上で消したとき (どちらも done を書かない)。
      if (holdsTxKey) {
        const promote = await kvSet(usedKey, ORDER_MARK_DONE, { ttlSec: ORDER_DONE_TTL_SEC });
        if (!promote.ok) {
          // finalize 失敗。受注は保存済ゆえ本体は止めない (fail-quiet) が、昇格漏れは pending 失効後の
          // 再 POST を許し二重注文になり得るため observable にする (掟13: 波及は断つが黙殺はしない)。
          logger.warn('order.notify.promote_failed', { reason: promote.reason, chainId, merchant });
        }
      }
      // 支払いごとの鍵の昇格 (multi で pending を取ったときだけ)。txHash の鍵と同じ扱い: 受注は保存済みなので
      // 失敗しても応答は変えず、昇格漏れ (pending の失効後の再送で二重の注文になりうる) を warn で見えるようにする。
      if (holdsAuthKey && authKey) {
        const promoteAuth = await kvSet(authKey, ORDER_MARK_DONE, { ttlSec: ORDER_DONE_TTL_SEC });
        if (!promoteAuth.ok) {
          logger.warn('order.notify.promote_failed', { reason: promoteAuth.reason, chainId, merchant, key: 'authorization' });
        }
      }
      await kvLtrim(key, 0, ORDER_LIST_MAX - 1); // 上限 200 (古いものから押し出し)
      await kvExpire(key, ORDER_LIST_TTL_SEC); // LTRIM は TTL を更新しないので毎回張り直す

      // 顧客向け「注文状況」の逆引きポインタ (flag ENABLE_ORDER_PICKUP)。顧客端末が生成した不可推測の
      // status トークン (43 文字 base64url) → 受注の所在 {merchant, chainId, txHash, orderId, ts} を保存し、顧客が
      // /api/order/status?t=<token> で **自分の 1 注文の状態だけ** を読めるようにする (token は秘密=列挙不可)。
      // 受注本体は上で保存済 = ここは付帯処理。失敗しても受注/決済は成立するため握り (fail-quiet)、
      // nx で重複保存を避ける (1 token 1 注文)。flag OFF / token 無し / 不正形式では何もしない (inert)。
      const statusToken = snapshot?.statusToken ?? o.statusToken;
      if (env.enableOrderPickup && isOrderTokenLike(statusToken)) {
        const ptr = await kvSet(
          orderStatusPointerKey(statusToken),
          // 受付番号と保存時刻も書く: 同じお店・同じ txHash の注文が 2 件あるとき (束ねられた取引・監査 R2-H-04) に、
          // /api/order/status がこの注文だけを返すため。受注の保存には触れない。
          JSON.stringify({ merchant, chainId, txHash, ...orderIdentityOf(order) }),
          { ttlSec: ORDER_LIST_TTL_SEC, nx: true },
        );
        // 付帯処理ゆえ受注/決済は止めない (fail-quiet) が、失敗は黙殺しない: ポインタ未保存だと顧客の
        // /api/order/status が 404 (status リンクが無言で機能しない) になるため observable にする。
        // nx 衝突 (既存 token) は ok:true (value:null) で warn しない — 1 token 1 注文の正常系。
        if (!ptr.ok) {
          logger.warn('order.notify.pointer_failed', { reason: ptr.reason, chainId, merchant });
        }
      }
    }

    if (orderStored && env.enablePushNotify) {
      after(() => notifyPaymentReceived(merchant, 'order'));
    }
    if (
      // multi では呼ばない。この後追いの照合は通常の送金 (standard) の利用料のためのもので、受注の一覧から
      // txHash が同じ未収の行を探す。複数の支払いの receipt では同じお店に txHash が同じ行が 2 つありうるので、
      // bind で確かめた relay の注文から呼ぶと、別の行の利用料を取り違える。
      !multi &&
      orderStored &&
      feeObligation &&
      (!feeObligation.collectedInline ||
        // inline claim が既存用途と衝突した場合は未収版を保存したため、同梱 feeTxHash があれば
        // 通常 reconciliation を試す（同じ claim なら badge は安全側に残る）。
        order.feeUncollected === true)
    ) {
      queueFeeReconciliation();
    }

    // 追加のみ (掟 12): 複数の支払いが束ねられた取引の注文を、支払いごとの冪等で保存したことを warn で残す。
    // OpenPay のリレーは 1 つの取引に 1 つの支払いしか入れないので、この道に入るのは第三者が束ねたときだけ。
    // 運営が束ねられたことに気づけるようにする (txHash はオンチェーンで公開の値。bind・署名・IP は載せない)。
    // 成功の応答の直前に置く: ログの障害 (例外) が、保存の後の処理 (2 つの鍵の昇格・受注の一覧の上限と 72 時間の
    // TTL・注文状況のポインタ・通知と利用料の照合の予約) に届いて、保存済みの注文の後始末が欠けないように。
    if (multi && orderStored) {
      logger.warn('order.notify.multi_settle_stored', {
        chainId,
        merchant,
        txHash,
        txMarker: existingMarker ?? 'own',
        foreignReservation,
      });
    }
    logger.info('order.notify.stored', { chainId, merchant, amount: order.amount });
    return NextResponse.json({ ok: true, orderId });
  } catch (e) {
    // 検証/保存の途中で予期せぬ例外 → pending クレームを解放しリトライ可能に戻す。ただし **保存確定後
    // (orderStored) は解放しない**: done 昇格済の恒久ブロックを消すと同一 tx の二重注文を招くため
    // (掟13: 断つべき波及=検証失敗時のクレーム居座りのみ・保存済の冪等は保つ)。
    if (!orderStored) await releaseClaim();
    logger.error('order.notify.unexpected', {
      reason: e instanceof Error ? e.message : String(e),
      chainId,
      merchant,
    });
    return fail('internal_error', 503);
  }
}
