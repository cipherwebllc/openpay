// 顧客向け「注文状況」read 専用エンドポイント (お渡し準備完了通知・flag NEXT_PUBLIC_ENABLE_ORDER_PICKUP)。
// 顧客端末が生成した不可推測の status トークン (?t=) で **自分の 1 注文の coarse な状態だけ** を返す:
//   token → order:sv:<token> = {merchant,chainId,txHash,orderId,ts} を逆引き → 受取アドレスの受注リストから当該
//   txHash を探し orderPickupState を導出。
// 返却は最小 (state / orderId / pickupAt / readyAt / updatedAt のみ)。items / table / 金額 / 支払元は
// 返さない = トークンが万一漏れてもプライバシー被害を最小化する。書込・送金は一切しない (read only)。
// flag OFF=404・KV 未設定/障害=503・不正トークン=400・未知/失効/受注消滅=404。設計: plans/order-pickup-notify.md。
//
// rate-limit: 注文トークンごと 120/分 + subnet backstop 600/分を pointer 参照の前に置く。
// 公開 read の flood が KV read 圧力へ波及するのを抑え、共有 NAT の 16 客が 8s ごとに
// poll する 128 req/分 (複数タブ/復帰再取得も含む余裕) を共有枠で止めない。

import { NextResponse } from 'next/server';
import { isAddress } from 'viem';
import { env } from '@/lib/env';
import { kvGet, kvLrange, isKvConfigured } from '@/lib/kv';
import {
  orderStatusPointerKey,
  orderListKey,
  parseStoredOrder,
  parseOrderStatusPointer,
  orderMatchesIdentity,
  orderPickupState,
  ORDER_LIST_MAX,
} from '@/lib/orderRelay';
import { isOrderTokenLike } from '@/lib/orderToken';
import { checkReadRateLimit } from '@/lib/relay/relayGuards';
import { clientIp } from '@/lib/net/ipHash';
import { anonymizeIp } from '@/lib/relay/relayRoute';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 10;

const NO_STORE = { 'Cache-Control': 'no-store' };

function err(error: string, status: number): NextResponse {
  return NextResponse.json({ ok: false, error }, { status, headers: NO_STORE });
}

export async function GET(req: Request): Promise<NextResponse> {
  if (!env.enableOrderPickup) return err('not_found', 404); // err は no-store 付き (CDN に stale 404 を残さない)
  if (!isKvConfigured()) {
    logger.warn('order.status.kv_unavailable'); // KV env 欠落デプロイを無音にしない
    return err('kv_unavailable', 503);
  }

  const token = new URL(req.url).searchParams.get('t') ?? '';
  if (!isOrderTokenLike(token)) return err('invalid_token', 400);

  // token を替える flood は subnet、単一注文の連打は token ごとに抑える。
  // limiter storage 障害は helper の fail-open で注文状況の取得へ波及させない。
  const ipPrefix = anonymizeIp(
    clientIp(req) ?? '',
  );
  if (!(await checkReadRateLimit(`orderstatus:${ipPrefix}`, 600, 60))) {
    return err('rate_limited', 429);
  }
  if (!(await checkReadRateLimit(`orderstatus:token:${token}`, 120, 60))) {
    return err('rate_limited', 429);
  }

  // token → 受注の所在。未知/失効 (72h TTL 切れ) は pointer が null。
  const ptr = await kvGet(orderStatusPointerKey(token));
  if (!ptr.ok) {
    logger.warn('order.status.kv_error', { reason: ptr.reason, op: 'pointer' });
    return err('kv_error', 503);
  }
  if (ptr.value === null) return err('not_found', 404);

  const loc = parseOrderStatusPointer(ptr.value);
  if (!loc || !isAddress(loc.merchant)) return err('not_found', 404);
  const txLower = loc.txHash.toLowerCase();

  // 受取アドレスの受注リストから当該 txHash を探す。token はその注文固有の秘密ゆえ、顧客は
  // 自分の 1 注文の状態だけに到達する (他注文/他店舗は読めない)。
  const list = await kvLrange(orderListKey(loc.merchant), 0, ORDER_LIST_MAX - 1);
  if (!list.ok) {
    logger.warn('order.status.kv_error', { reason: list.reason, op: 'list' });
    return err('kv_error', 503);
  }

  for (const raw of list.value ?? []) {
    const order = parseStoredOrder(raw);
    // txHash + chainId 両方一致 (冪等は chainId+txHash モデル・pointer の chainId も照合し KV 不整合に堅牢)。
    // pointer に識別子 (受付番号 + 保存時刻) があれば、それも一致する注文だけを返す。同じお店・同じ txHash の注文が 2 件
    // あるとき (束ねられた取引・監査 R2-H-04) に、もう 1 件の番号と状態を返さない。一致が無ければ下の 404 (別の注文へは
    // 落とさない)。識別子の無い古い pointer は今までどおり最初の一致。
    if (
      order &&
      order.txHash.toLowerCase() === txLower &&
      order.chainId === loc.chainId &&
      (loc.identity === undefined || orderMatchesIdentity(order, loc.identity))
    ) {
      return NextResponse.json(
        {
          ok: true,
          state: orderPickupState(order),
          orderId: order.orderId,
          ...(order.pickupAt !== undefined ? { pickupAt: order.pickupAt } : {}),
          ...(order.readyAt !== undefined ? { readyAt: order.readyAt } : {}),
          updatedAt: order.ts,
        },
        { headers: NO_STORE },
      );
    }
  }
  // pointer はあるが受注が見つからない (リスト上限で押し出し / TTL 失効)。
  return err('not_found', 404);
}
