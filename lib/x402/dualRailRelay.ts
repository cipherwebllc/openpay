// dual-rail 出品の USDC/Base 面: 出品者サーバー ⇄ CDP facilitator の中継 (server-only)。
//
// 出品者は自分のドメインで 402 を返し (JPYC accepts + ここが配る USDC accepts の並記)、
// USDC 支払いの verify/settle だけを当社リレー経由で CDP facilitator に中継する。
//   - コンテンツ配信と解錠判定は出品者サーバーの責任 (当社はホストしない)。
//   - 資金は購入者 → 出品者 payTo へ直接 (EIP-3009・当社は USDC 側の手数料を取らない)。
//   - Bazaar 掲載メタ (resource/extensions) は**当社レジストリの登録値のみ**から注入する。
//     呼び出し body 由来の URL/description を載せると、他人が任意 URL を我々の CDP 鍵で
//     カタログ登録できてしまう (catalog poisoning) — その経路を断つのがこのリレーの要。
//     出品者が別に登録した Bazaar のメタ (説明・tags・出力の例と schema・載せない) も、owner だけが書ける
//     レジストリの値として同じ扱いにする (lib/x402/bazaarMeta.ts・URL は掲載の登録値のまま)。
//   - CDP が判定と一緒に返す EXTENSION-RESPONSES (Bazaar の受け付け状態) は、同じ値で出品者への応答ヘッダに写す
//     (判定 body は CDP のまま)。出品者はこのヘッダを買い手へ渡さない (公式の @x402/core も買い手向けからは外す)。
//
// ゲート: ENABLE_X402_DUAL_RAIL (server-only・既定 OFF=404) AND enableX402Facilitator
// (レジストリの親 flag)。動作には X402_VANILLA_FACILITATOR=cdp (CDP 鍵) が必要 (無ければ 503
// = 「掲載されない中継」を黙って提供しない)。
//
// 認証なし (verify/settle は IP ごとの rate limit のみ) で安全な理由: verify/settle の入力は購入者が
// EIP-3009 で署名した支払いそのもの。第三者が横取りしても settle 先は登録済み出品者の payTo に固定され、
// nonce は一度で消費される — 不正者が得るものがない。requirements は公開情報 (402 に載る内容) のみで、
// KV の rate limit も置かない (handleDualRailRequirements の注記)。

import 'server-only';

import { NextResponse } from 'next/server';
import type { Address } from 'viem';
import { env } from '@/lib/env';
import { readJsonBodyCapped } from '@/lib/httpBodyCap';
import { logger } from '@/lib/logger';
import { crossZoneWorkerZone, logCrossZoneWorker } from '@/lib/net/workerZone';
import { atomicToHuman, recordSettleLedgerAfterResponse } from '@/lib/x402/settleLedger';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';
import { warnThrottled } from '@/lib/warnThrottle';
import { arcFundsClaim, holdArcFunds, releaseArcFunds, releaseSettledArcFunds } from './arcFunds';
import { x402Config } from './config';
import { getResource, type X402Resource } from './registry';
import {
  arcMarkIdentity,
  beginArcSettle,
  claimArcPending,
  markArcSettled,
  readArcMark,
  releaseArcSettling,
  type ArcMarkState,
} from './relayArcMarks';
import {
  buildRelayAccepts,
  decodeVanillaPaymentHeaderWithRail,
  EXTENSION_RESPONSES_HEADER,
  FacilitatorRejectedError,
  FacilitatorSettlementPendingError,
  postFacilitatorWithStatus,
  SETTLEMENT_PENDING,
  txHashOrNull,
  type FacilitatorExtensionResponses,
  type FacilitatorRail,
  type PreparedAccepts,
} from './vanillaGate';
import {
  buildPaymentRequiredV2,
  deepStrictEqual,
  encodePaymentRequiredHeaderValue,
  toV2Accept,
} from './v2';
import type { FacilitatorV1Body } from './v2';
import {
  PAYMENT_REQUIRED_HEADER_MAX,
  paymentRequiredDiscovery,
  readBazaarMeta,
  readResourceWithBazaarMeta,
  relayDiscoveryWire,
  type BazaarMetaRead,
} from './bazaarMeta';

export const RELAY_BODY_MAX_BYTES = 32 * 1024; // v2 支払い封筒 (base64) + 余白
export const RELAY_RATE_LIMIT_MAX = 60;
export const RELAY_RATE_LIMIT_WINDOW_SEC = 60;
const MAX_RESOURCE_ID = 100;

function noStore(res: NextResponse): NextResponse {
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

const EXTENSION_REASON_LOG_MAX = 200;

/**
 * CDP の EXTENSION-RESPONSES (Bazaar の受け付け状態 success / processing / rejected と rejectedReason など) を、
 * 同じ値で出品者への応答に写す。出品者が「載った」「断られた (理由)」を知るためのもので、判定 body は変えない。
 * 運営も断られたことに気づけるよう、Bazaar の状態と理由 (長さを切る) をログに残す。
 */
function withExtensionResponses(
  res: NextResponse,
  ext: FacilitatorExtensionResponses | undefined,
  context: { action: 'verify' | 'settle'; resourceId: string },
): NextResponse {
  if (!ext) return res;
  res.headers.set(EXTENSION_RESPONSES_HEADER, ext.header);
  const bazaar = ext.value.bazaar;
  const b =
    typeof bazaar === 'object' && bazaar !== null && !Array.isArray(bazaar)
      ? (bazaar as Record<string, unknown>)
      : null;
  // logger.record: CDP の掲載の受け付け状態を本番で確かめるため (中継の verify / settle 1 回に 1 行・ヘッダのある応答だけ)。
  logger.record('x402.dualrail.extension_responses', {
    ...context,
    extensions: Object.keys(ext.value).slice(0, 10),
    bazaarStatus: typeof b?.status === 'string' ? b.status.slice(0, 32) : null,
    bazaarRejectedReason:
      typeof b?.rejectedReason === 'string'
        ? b.rejectedReason.slice(0, EXTENSION_REASON_LOG_MAX)
        : null,
  });
  return res;
}

/**
 * facilitator から判定をもらえなかったことの記録。settle は払われたかもしれず 1 件目で通知するので、お金の動かない
 * verify と名前を分ける (scripts/setup-sentry-alerts.mjs)。
 */
function warnUnavailable(fields: {
  action: 'verify' | 'settle';
  rail?: 'arc-gateway';
  resourceId: string;
  error: string;
  transaction?: string;
}): void {
  if (fields.action === 'settle') logger.warn('x402.dualrail.settle_unavailable', fields);
  else logger.warn('x402.dualrail.facilitator_unavailable', fields);
}

function failureFields(e: unknown): { error: string; transaction?: string } {
  return {
    error: e instanceof Error ? e.message : String(e),
    // 「送ったが未確定」の取引。支払いを確かめる手がかりになる。
    ...(e instanceof FacilitatorSettlementPendingError ? { transaction: e.transaction } : {}),
  };
}

/** settle の答えが届いたのに結果が分からないとき (まだ終わっていない・判定の形でない) の、記録する内容。分かれば null。 */
function unresolvedFields(
  judgment: Record<string, unknown>,
): { error: string; transaction?: string } | null {
  const pending = judgment.errorReason === SETTLEMENT_PENDING;
  if (!pending && typeof judgment.success === 'boolean') return null;
  const transaction = txHashOrNull(judgment.transaction);
  return {
    error: pending ? SETTLEMENT_PENDING : 'indeterminate settle judgment',
    ...(transaction ? { transaction } : {}),
  };
}

function jsonError(status: number, error: string): NextResponse {
  return noStore(NextResponse.json({ error }, { status }));
}

// flag OFF は 404 (完全 inert)。ON でも CDP 鍵が無ければ 503 — fallback facilitator へ
// 黙って流すと「Bazaar に掲載される」という dual-rail の約束が満たせないまま成功に見える。
function gate(): NextResponse | null {
  if (!env.enableX402DualRail || !env.enableX402Facilitator) {
    return jsonError(404, 'not_found');
  }
  if (!x402Config.vanillaFacilitator.cdpAuth) {
    logger.warn('x402.dualrail.misconfigured', { reason: 'cdp_auth_missing' });
    return jsonError(503, 'relay_unconfigured');
  }
  return null;
}

async function rateLimit(req: Request): Promise<NextResponse | null> {
  logCrossZoneWorker(req, 'relay');
  // 別のゾーンの Worker の要求は CF-Connecting-IP が 1 つの IP なので、IP で数えると全部の Worker が 1 つの枠を
  // 分け合い、ほかの Worker の大量の要求で出品者の Worker の verify / settle が 429 になる。Worker の要求は
  // CF-Worker のゾーンごとに数える (lib/net/workerZone.ts)。上限と窓は IP の枠と同じ。ゾーン名は公開の値なので
  // ハッシュにしない (IP_HASH_SECRET が無い環境でも数える)。
  const zone = crossZoneWorkerZone(req);
  const allowed = await checkIpRateLimit(
    zone === null ? 'x402-dual-rail' : 'x402-dual-rail-zone',
    zone ?? hashIpBucket(clientIp(req)),
    RELAY_RATE_LIMIT_MAX,
    RELAY_RATE_LIMIT_WINDOW_SEC,
  );
  return allowed ? null : jsonError(429, 'rate_limited');
}

type RelayTarget = {
  resource: X402Resource;
  usdc: NonNullable<X402Resource['usdc']>;
  accepts: PreparedAccepts;
};

// accepts を作れなかったときの警告の出し方。'every' = 失敗のたびに出す (verify / settle = 決済の経路)。
// 'throttled' = warnThrottled を通す (requirements = KV の IP 制限を置かない公開の GET・lib/warnThrottle.ts)。
type AcceptsFailedWarn = 'every' | 'throttled';

type ResolvedTarget = { ok: true; target: RelayTarget } | { ok: false; response: NextResponse };

// resourceId → 中継対象 (verify / settle)。
async function resolveTarget(resourceId: unknown): Promise<ResolvedTarget> {
  if (
    typeof resourceId !== 'string' ||
    resourceId.length < 1 ||
    resourceId.length > MAX_RESOURCE_ID
  ) {
    return { ok: false, response: jsonError(400, 'invalid_resource_id') };
  }
  return targetFor(await getResource(resourceId), 'every');
}

// 読んだ掲載 → 中継対象。未存在 / 無効化 / モデレーション hidden / USDC 面なしはすべて 404
// (存在の有無を外部に区別させない)。accepts は登録値だけから決定的に生成する。
function targetFor(
  resource: X402Resource | null,
  acceptsFailedWarn: AcceptsFailedWarn,
): ResolvedTarget {
  if (!resource || !resource.active || resource.hidden === true || !resource.usdc) {
    return { ok: false, response: jsonError(404, 'resource_not_found') };
  }
  let accepts: PreparedAccepts;
  try {
    accepts = buildRelayAccepts({
      resourceUrl: resource.url,
      description: resource.description,
      price: resource.usdc.priceUsd,
      payTo: resource.usdc.payTo,
      // Arc 面はリレーの Arc flag と出品者のオプトインの両方が揃ったときだけ (Arc rail 自体の
      // ENABLE_X402_ARC_GATEWAY も buildRelayAccepts が確認する)。
      arc: env.enableX402DualRailArc && resource.usdc.arc === true,
    });
  } catch (e) {
    // network が base 系でない等の設定不正。壊れた要件を配らない。
    const fields = {
      resourceId: resource.id,
      error: e instanceof Error ? e.message : String(e),
    };
    if (acceptsFailedWarn === 'throttled') {
      warnThrottled('x402.dualrail.accepts_failed', fields);
    } else {
      logger.warn('x402.dualrail.accepts_failed', fields);
    }
    return { ok: false, response: jsonError(503, 'relay_unconfigured') };
  }
  return { ok: true, target: { resource, usdc: resource.usdc, accepts } };
}

/**
 * GET /api/x402/relay/requirements?resourceId=…
 * 出品者が自分の 402 に埋め込む USDC 要件一式を返す (公開情報のみ)。
 *   - v1Accepts: v1 JSON body の accepts[] 要素 (x402scan / v1 client 互換)
 *   - v2Accept: PAYMENT-REQUIRED の accepts[] 要素 (CAIP-2)
 *   - paymentRequiredHeader: そのまま `PAYMENT-REQUIRED` ヘッダに載せられる encoded 値。出品者が登録した Bazaar の
 *     メタ (説明・tags・出力の例) も載せる: CDP は出品者の 402 を読んで掲載を作る (lib/x402/bazaarMeta.ts)
 * 出品者側で組み立てさせず完成形を配ることで、リレー側の検証 (accepts 照合) と
 * 402 表面がずれて支払いが通らなくなるドリフトを防ぐ。
 * edge (CDN) には置かない: verify/settle の 409 (価格の不一致) を受けた gate はキャッシュを捨てて
 * ここを取り直す (SDK dualGate・スニペット)。edge が古い要件を返すと、価格を変えた後の USDC 決済が
 * edge の期限まで 409 を繰り返して止まる。/api/discovery/[id] (JPYC) は取り直しの経路が無いので 5 分置く。
 *
 * KV で数える IP ごとの制限は置かない (verify / settle の rateLimit() はそのまま):
 *   - 判定 (INCR + EXPIRE NX の 2 コマンド・制限に当たった後の request でも 2) が、守っている
 *     読み取り (掲載と Bazaar のメタの MGET) 1 コマンドより高い。置かなければ、どれだけ呼ばれても KV は 1 回 1 コマンド。
 *   - 返すのは公開の情報だけ。
 *   - 回数の制限は open-pay.jp の入口の Cloudflare の rule だけ (2026-11-16 に確認した値は docs/DEPLOY_CHECKLIST.md
 *     §14.9c・rule を変えたらそこを見直す)。Cloudflare を通らない経路 (*.vercel.app など) には回数の制限が無い。
 *   - verify / settle の枠 ('x402-dual-rail') をここで使わない: ここを呼ばれても、同じ IP の verify / settle の
 *     枠は減らない。
 *   - accepts を作れない設定不正の警告は、ここから呼んだときだけ instance ごとに 60 秒に 1 回まで
 *     (targetFor の 'throttled')。verify / settle から呼んだときは失敗のたびに出す。
 * ここ自身は 429 を返さない。tests/app/api/x402-public-reads-kv.test.ts。
 */
export async function handleDualRailRequirements(req: Request): Promise<NextResponse> {
  const gated = gate();
  if (gated) return gated;
  logCrossZoneWorker(req, 'requirements');
  // resolveTarget と同じ ID の範囲を先に見る。形の合わない照会は KV を読まずに 400。
  const resourceId = new URL(req.url).searchParams.get('resourceId');
  if (!resourceId || resourceId.length > MAX_RESOURCE_ID) {
    return jsonError(400, 'invalid_resource_id');
  }
  const { resource: listed, bazaarRead } = await readResourceWithBazaarMeta(resourceId);
  const resolved = targetFor(listed, 'throttled');
  if (!resolved.ok) return resolved.response;
  const { resource, usdc, accepts } = resolved.target;
  const v2Accept = toV2Accept(accepts.v1Caip2);
  const arcV2Accept = accepts.arc ? toV2Accept(accepts.arc) : undefined;
  const encodeHeaders = (read: BazaarMetaRead) => {
    const discovery = paymentRequiredDiscovery(resource.description, read);
    const paymentRequired = buildPaymentRequiredV2({
      url: resource.url,
      description: discovery.description,
      mimeType: 'application/json',
      ...(usdc.serviceName ? { serviceName: usdc.serviceName } : {}),
      ...(discovery.tags ? { tags: discovery.tags } : {}),
      accepts: [v2Accept],
      bazaar: discovery.bazaar,
      error: 'payment_required',
    });
    return {
      base: encodePaymentRequiredHeaderValue(paymentRequired),
      arc: arcV2Accept
        ? encodePaymentRequiredHeaderValue({ ...paymentRequired, accepts: [v2Accept, arcV2Accept] })
        : undefined,
    };
  };
  // 長いほうのヘッダが上限を超えるときは、登録が無いときと同じ 402 にする (登録したせいで、今までより大きくて払えない 402 には
  // しない)。Base と Arc で別々に決めない: ゲートウェイは 2 つのヘッダの accepts 以外が同じことを確かめ、違えば Arc を
  // 出さなくなる。
  const registered = encodeHeaders(bazaarRead);
  const headers =
    Math.max(registered.base.length, registered.arc?.length ?? 0) > PAYMENT_REQUIRED_HEADER_MAX
      ? encodeHeaders({ ok: true, meta: null })
      : registered;
  // Arc 面は既存 4 フィールドを変えずに `arc` として足す。既存の paymentRequiredHeader に Arc を
  // 混ぜると、稼働中の出品者サーバー / SDK の pin 検証 (全 accepts が Base であること) が両レールを
  // 止めるため。Arc を知るクライアントは 402 のヘッダを arc.paymentRequiredHeader (Base + Arc の
  // 完成形) に差し替える — 組み立てさせない (ドリフト防止)。
  const arc = arcV2Accept
    ? { v2Accept: arcV2Accept, paymentRequiredHeader: headers.arc }
    : undefined;
  return noStore(
    NextResponse.json({
      resourceId: resource.id,
      v1Accepts: accepts.v1,
      v2Accept,
      paymentRequiredHeader: headers.base,
      ...(arc ? { arc } : {}),
    }),
  );
}

const BASE_MONEY_FIELDS = ['payTo', 'maxAmountRequired', 'asset', 'network', 'scheme'] as const;

/**
 * 出品者サーバーが送った pin (paymentRequirements) がどの rail の現行条件と一致するか。
 * pin の形で rail を決める: v1 形 (maxAmountRequired を持つ) = Base は従来の 5 項目、
 * v2 形 = Arc はリレー自身の Arc accept と構造的に完全一致。どれとも一致しなければ null (409)。
 */
function pinnedRail(pinned: unknown, accepts: PreparedAccepts): FacilitatorRail | null {
  if (typeof pinned !== 'object' || pinned === null || Array.isArray(pinned)) return null;
  const p = pinned as Record<string, unknown>;
  if ('maxAmountRequired' in p) {
    return BASE_MONEY_FIELDS.every((field) => p[field] === accepts.v1[field]) ? 'base' : null;
  }
  return accepts.arc && deepStrictEqual(p, toV2Accept(accepts.arc)) ? 'arc-gateway' : null;
}

function usedReason(state: ArcMarkState | 'in_use'): string {
  return state === 'settled' ? 'authorization_already_used' : 'authorization_in_use';
}

// Gateway の settle の拒否理由 (Circle の仕様 gateway-nanopayments.yaml の errorReason)。ログに書いてよい語の一覧
// (外部の応答をそのまま書くと、アドレスなどが混ざりうる)。応答には使わない。
const GATEWAY_SETTLE_REASONS: ReadonlySet<string> = new Set([
  'unsupported_scheme',
  'unsupported_network',
  'unsupported_asset',
  'invalid_payload',
  'address_mismatch',
  'amount_mismatch',
  'invalid_signature',
  'authorization_not_yet_valid',
  'authorization_expired',
  'authorization_validity_too_short',
  'self_transfer',
  'insufficient_balance',
  'nonce_already_used',
  'unsupported_domain',
  'wallet_not_found',
]);

/**
 * Arc 面の verify / settle。Circle Gateway へ中継し、使用済み署名の使い回しを KV の印で止める
 * (relayArcMarks.ts の冒頭コメントの状態遷移)。verify は、支払い者の残高も確かめてから印を置く (arcFunds.ts)。掲載メタは Gateway に送らない (Bazaar は CDP 専用)。
 * 印による拒否も facilitator の判定と同じ形 (200 + isValid/success:false) で返す。
 */
async function relayArc(
  action: 'verify' | 'settle',
  body: FacilitatorV1Body,
  target: RelayTarget,
): Promise<NextResponse> {
  const { resource, accepts } = target;
  const arcAccept = accepts.arc!;
  // 印は verify を通った支払いそのもの (payload と、この出品・Gateway へ送る accept) に結び付ける
  // (relayArcMarks.ts の binding)。改変した settle で印を進めたり消したりさせない。
  const id = arcMarkIdentity(arcAccept.network, body.paymentPayload.payload, {
    resourceId: resource.id,
    accept: toV2Accept(arcAccept),
  });
  if (!id) return jsonError(400, 'invalid_payment_payload');
  // from / nonce の形は arcMarkIdentity が確かめている。
  const { from, nonce } = (
    body.paymentPayload.payload as { authorization: { from: Address; nonce: string } }
  ).authorization;
  const funds = arcFundsClaim({
    network: arcAccept.network,
    payer: from,
    nonce,
    amount: arcAccept.maxAmountRequired,
    owner: ['relay', id.credential, id.binding],
  });

  if (action === 'verify') {
    const before = await readArcMark(id);
    if (before !== 'none' && before !== 'unavailable') {
      return noStore(NextResponse.json({ isValid: false, invalidReason: usedReason(before) }));
    }
  } else {
    // settle は verify を通った同じ署名の処理中の印があるときだけ進める (決済中の隙間に別の verify を
    // 通さない・不正な署名の settle で正規の印を動かさない)。KV 障害時は fail-open で進む。
    const started = await beginArcSettle(id);
    if (started === 'not_verified') {
      return noStore(
        NextResponse.json({ success: false, errorReason: 'authorization_not_verified' }),
      );
    }
    if (started === 'in_use' || started === 'settled') {
      return noStore(NextResponse.json({ success: false, errorReason: usedReason(started) }));
    }
  }

  let judgment: Record<string, unknown>;
  try {
    judgment = (
      await postFacilitatorWithStatus(
        `/${action}`,
        body,
        {
          accept: toV2Accept(arcAccept),
          resource: { resourceUrl: resource.url, description: resource.description },
        },
        'arc-gateway',
      )
    ).body;
  } catch (e) {
    // settle の結果が分からない (決済されたかもしれない) ので、印は決済済み側に倒す。
    if (action === 'settle') await markArcSettled(id);
    warnUnavailable({ action, rail: 'arc-gateway', resourceId: resource.id, ...failureFields(e) });
    return jsonError(503, 'facilitator_unavailable');
  }

  if (action === 'verify') {
    if (judgment.isValid === true) {
      // 出品者に通す前に、支払い者の残高を確かめる (arcFunds.ts)。「処理中」の印を置く前に行う: 印があると settle に
      // 進めるので、確認が終わるまで置かない。断った支払いは印が無いままで、入金や時間をおいたあとに同じ署名で再試行できる。
      const held = await holdArcFunds(funds);
      if (held.status !== 'ok') {
        // logger.record: 残高の確認で断った支払いを本番で数えるため (断った verify 1 回に 1 行・支払い者は書かない)。
        logger.record('x402.dualrail.arc_funds_refused', { resourceId: resource.id, reason: held.status });
        if (held.status === 'unavailable') return jsonError(503, 'facilitator_unavailable');
        return noStore(
          NextResponse.json({
            isValid: false,
            invalidReason: held.status === 'in_use' ? usedReason('in_use') : 'insufficient_balance',
          }),
        );
      }
      const claimed = await claimArcPending(id);
      if (claimed !== 'none' && claimed !== 'unavailable') {
        await releaseArcFunds(funds, held.hold);
        return noStore(NextResponse.json({ isValid: false, invalidReason: usedReason(claimed) }));
      }
    }
    return noStore(NextResponse.json(judgment));
  }

  const unresolved = unresolvedFields(judgment);
  if (unresolved) warnUnavailable({ action, rail: 'arc-gateway', resourceId: resource.id, ...unresolved });

  if (judgment.success === true) {
    await Promise.all([markArcSettled(id), releaseSettledArcFunds(funds)]);
    const transaction =
      typeof judgment.transaction === 'string' ? judgment.transaction : null;
    logger.info('x402.dualrail.settled', { resourceId: resource.id, rail: 'arc-gateway', transaction });
    // network は Gateway のエコーではなくローカルの CAIP-2 (台帳と応答の両方)。transaction は Gateway の UUID。
    recordSettleLedgerAfterResponse({
      at: new Date().toISOString(),
      source: 'usdc-dual-rail',
      network: arcAccept.network,
      resource: resource.url,
      payer: typeof judgment.payer === 'string' ? judgment.payer : null,
      payTo: arcAccept.payTo,
      amount: atomicToHuman(arcAccept.maxAmountRequired, 6),
      asset: 'USDC',
      tx: transaction,
    });
    return noStore(NextResponse.json({ ...judgment, network: arcAccept.network }));
  }
  if (judgment.success !== false) {
    // 2xx でも判定の形をしていない応答。決済されたかもしれないので印は決済済み側に倒し、判定なし (503)。
    await markArcSettled(id);
    return jsonError(503, 'facilitator_unavailable');
  }
  // nonce_already_used は Gateway が「使用済み」を明言した確定シグナル。消すと、決済済みの印の書き込みが
  // 一度落ちただけで再送 → verify 通過 → 上流実行 → 印削除… が回り続ける。
  if (judgment.errorReason === 'nonce_already_used') {
    await Promise.all([markArcSettled(id), releaseSettledArcFunds(funds)]);
  } else {
    // 枠 → 印の順 (理由は arcFunds.ts の 3)。
    await releaseSettledArcFunds(funds);
    await releaseArcSettling(id);
  }
  // logger.record: 出品者の上流が動いたあとに決済が断られた理由を本番で追うため (断られた settle 1 回に 1 行・支払い者は
  // 書かない)。
  logger.record('x402.dualrail.arc_settle_refused', {
    resourceId: resource.id,
    reason:
      typeof judgment.errorReason === 'string' && GATEWAY_SETTLE_REASONS.has(judgment.errorReason)
        ? judgment.errorReason
        : 'other',
  });
  return noStore(NextResponse.json(judgment));
}

/**
 * POST /api/x402/relay/{verify|settle}
 * body: { resourceId, paymentSignatureHeader? (v2), paymentHeader? (v1) } — どちらか必須。
 * facilitator の判定 body (isValid / success …) を 200 で素通しする。判定の解釈
 * (true 以外は解錠しない fail-closed) は出品者サーバーの責任で、リレーは真実を写すだけ。
 * facilitator 障害 (5xx / timeout) は 503 — 判定が出ていない状態を成功にも失敗にも見せない。
 * CDP が判定の形でない 4xx で要求を断ったとき (FacilitatorRejectedError) は、verify は 200 + isValid:false、settle は 503。
 */
export async function handleDualRailRelay(
  req: Request,
  action: 'verify' | 'settle',
): Promise<NextResponse> {
  const gated = gate();
  if (gated) return gated;
  const limited = await rateLimit(req);
  if (limited) return limited;
  const body = await readJsonBodyCapped(req, RELAY_BODY_MAX_BYTES);
  if (!body.ok) {
    return jsonError(body.reason === 'too_large' ? 413 : 400, body.reason);
  }
  if (typeof body.value !== 'object' || body.value === null) {
    return jsonError(400, 'invalid_body');
  }
  const b = body.value as Record<string, unknown>;
  // 出品者が登録した Bazaar の掲載メタ (lib/x402/bazaarMeta.ts) を、掲載の読み取りと同時に読み始める。この関数は米国東部
  // (iad1)・KV は東京にあり、順に読むと verify / settle のたびに KV の往復が 1 回増える。readBazaarMeta は reject しないので、
  // 下で早く返して待たずに捨てても未処理の reject にならない (掲載が無い要求でも KV を 1 コマンド読む)。
  const bazaarReadPending =
    typeof b.resourceId === 'string' && b.resourceId.length > 0 && b.resourceId.length <= MAX_RESOURCE_ID
      ? readBazaarMeta(b.resourceId)
      : null;
  const resolved = await resolveTarget(b.resourceId);
  if (!resolved.ok) return resolved.response;
  const { resource, usdc, accepts } = resolved.target;

  // Listing edits must not substitute money terms after the seller pins them. Display metadata
  // is excluded so description/URL edits do not break payment; all forwarded fields, including
  // the fixed USDC domain/timeout, still come from the registry/config, never this snapshot.
  // The pin is checked before decoding the payment; its shape names the rail it pins.
  let pinRail: FacilitatorRail | null = null;
  if ('paymentRequirements' in b) {
    pinRail = pinnedRail(b.paymentRequirements, accepts);
    if (pinRail === null) {
      logger.warn('x402.dualrail.requirements_mismatch', { resourceId: resource.id, action });
      return jsonError(409, 'requirements_mismatch');
    }
  }

  const v2Header =
    typeof b.paymentSignatureHeader === 'string' ? b.paymentSignatureHeader : null;
  const v1Header = typeof b.paymentHeader === 'string' ? b.paymentHeader : null;
  const decoded = decodeVanillaPaymentHeaderWithRail({ v2: v2Header, v1: v1Header }, accepts);
  if (!decoded) {
    return jsonError(400, 'invalid_payment_payload');
  }
  // A seller server that pinned one rail must not be charged on another: its terms for the
  // other rail were never checked (e.g. a stale face that does not know Arc yet). 409 makes it
  // refetch the requirements and ask the buyer again.
  if (pinRail !== null && decoded.rail !== pinRail) {
    logger.warn('x402.dualrail.requirements_mismatch', {
      resourceId: resource.id,
      action,
      reason: 'rail_mismatch',
    });
    return jsonError(409, 'requirements_mismatch');
  }
  if (decoded.rail === 'arc-gateway') {
    return relayArc(action, decoded.body, resolved.target);
  }
  const facilitatorBody = decoded.body;
  // 登録が無ければ今までどおりの宣言。読めなければ宣言しない (支払いは変わらない・理由は relayDiscoveryWire)。
  // resolveTarget が通った ID は上の形の検査も通っているので、ここで null は起こらない。
  const bazaarRead = (await bazaarReadPending) ?? { ok: false as const };
  if (!bazaarRead.ok) {
    logger.warn('x402.dualrail.bazaar_meta_unavailable', { resourceId: resource.id, action });
  }
  const discovery = relayDiscoveryWire(resource.description, bazaarRead);

  try {
    const { body: judgment, extensionResponses } = await postFacilitatorWithStatus(`/${action}`, facilitatorBody, {
      accept: toV2Accept(accepts.v1Caip2),
      // 掲載メタは registry と、出品者 (SIWE で確かめた owner) が登録した Bazaar のメタだけ (catalog poisoning 防止・
      // 冒頭コメント参照)。呼び出し body の値は載せない。
      resource: {
        resourceUrl: resource.url,
        description: discovery.description,
        ...(usdc.serviceName ? { serviceName: usdc.serviceName } : {}),
        ...(discovery.tags ? { tags: discovery.tags } : {}),
      },
      ...(discovery.bazaar ? { bazaar: discovery.bazaar } : {}),
    }, 'base', { withExtensionResponses: true });
    if (action === 'settle' && judgment.success === true) {
      const transaction =
        typeof judgment.transaction === 'string' ? judgment.transaction : null;
      logger.info('x402.dualrail.settled', { resourceId: resource.id, transaction });
      // 運営台帳 (誰が・どの商品を・いくらで)。応答返却後・no-throw (掟 12/13)。
      recordSettleLedgerAfterResponse({
        at: new Date().toISOString(),
        source: 'usdc-dual-rail',
        network:
          typeof judgment.network === 'string' ? judgment.network : accepts.v1.network,
        resource: resource.url,
        payer: typeof judgment.payer === 'string' ? judgment.payer : null,
        payTo: accepts.v1.payTo,
        amount: atomicToHuman(accepts.v1.maxAmountRequired, 6),
        asset: 'USDC',
        tx: transaction,
      });
    }
    // 応答は変えない (判定の解釈は出品者の責任)。
    const unresolved = action === 'settle' ? unresolvedFields(judgment) : null;
    if (unresolved) warnUnavailable({ action, resourceId: resource.id, ...unresolved });
    return withExtensionResponses(noStore(NextResponse.json(judgment)), extensionResponses, {
      action,
      resourceId: resource.id,
    });
  } catch (e) {
    if (e instanceof FacilitatorRejectedError) {
      // facilitator が要求を断った (判定の形でない 4xx)。障害ではないので「使えない」とは記録せず、示した理由を残す。
      logger.warn('x402.dualrail.facilitator_rejected', {
        action,
        resourceId: resource.id,
        status: e.status,
        reason: e.reason,
      });
      if (action === 'verify') {
        // verify はお金を動かさない。facilitator の判定の形 (200 + isValid:false) で返し、「あとでやり直して」(503) を
        // 繰り返させない。理由は x402 の決まった語 (strict な client は一覧にない語を受け取れない) から中立のものを使う。
        return noStore(NextResponse.json({ isValid: false, invalidReason: 'unexpected_verify_error' }));
      }
      // settle は送金の前に断られたと言い切れない (未知の理由は送信済み側に倒す・paymentRedelivery の
      // isFacilitatorPreBroadcastRejection と同じ考え) ので、応答は従来どおり 503。
      return jsonError(503, 'facilitator_unavailable');
    }
    warnUnavailable({ action, resourceId: resource.id, ...failureFields(e) });
    return jsonError(503, 'facilitator_unavailable');
  }
}
