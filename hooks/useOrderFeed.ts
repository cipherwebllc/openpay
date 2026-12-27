'use client';

// 店主の受注フィード共有 hook (OrderFulfillmentBoard = 厨房 / ホール・OrderPickupMonitor。店主の取得は OrderFeedPanel・OrdersTabBadge とも共用)。
// GET /api/order/feed を react-query でポーリング + POST {txHash, orderId, ts, op} で状態更新 (op は orderRelay)。
// read/write authz は server 側 (session.address === 受取アドレス)。マウントは呼出側が
// env.enableOrderRelay / enableOrderFulfillment でゲートする (react-query Provider 前提)。

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { asOwner, forgetLastLoaded, forgetOnSignOut, orderActorHeaders, retryUnlessSignedOut } from '@/lib/orderOwnerRequest';
import type { OrderFeedOp, StoredOrder } from '@/lib/orderRelay';

export function orderFeedQueryKey(scope: string | null | undefined) {
  return ['order-feed', scope] as const;
}

// token があれば x-order-token ヘッダで送る (店員端末の閲覧トークン)。SIWE cookie とは独立。無ければ画面の本人 (wallet) を送る。
export async function fetchOrderFeed(token?: string, wallet?: string | null): Promise<StoredOrder[]> {
  const res = await fetch('/api/order/feed', { headers: orderActorHeaders(token, wallet) });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  // KV 障害 (503) を「受注ゼロ」と偽装しない (isError でエラー表示)。
  // message は今までどおり (既存の呼び元は message を見る)。HTTP の status も持たせ、トークンの失効
  // (401 かつ invalid_token) を message だけで決めないようにする (hooks/useOrderStaffToken.ts)。
  if (!res.ok) {
    throw Object.assign(new Error(typeof json.error === 'string' ? json.error : `http_${res.status}`), {
      status: res.status,
    });
  }
  return Array.isArray(json.orders) ? (json.orders as StoredOrder[]) : [];
}

/** 店主 (SIWE) の受注フィードの key・取得・やり直し。同じ cache を読む画面 (受注パネル・タブの件数・厨房 / ホール・受け渡し) で共有する。 */
export function ownerOrderFeedQuery(sessionAddress: string | null | undefined, onSessionLost?: () => void) {
  return {
    queryKey: orderFeedQueryKey(sessionAddress),
    queryFn: ({ client }: { client: QueryClient }) =>
      asOwner(() => forgetOnSignOut(client, sessionAddress, () => fetchOrderFeed(undefined, sessionAddress)), onSessionLost),
    retry: retryUnlessSignedOut,
  };
}

export function useOrderFeed(
  sessionAddress: string | null | undefined,
  isSignedIn: boolean,
  refetchMs = 12_000,
  // 受注閲覧トークン (店員端末)。指定時は SIWE 不要でこのトークンの受取アドレスの受注を読む。
  token?: string | null,
  /** サインイン中の本人が替わった・切れた (401・token モード以外)。呼び元が /me を取り直す。 */
  onSessionLost?: () => void,
) {
  const qc = useQueryClient();
  // token / wallet 切替で前主体の cache を流用しないようキーをスコープ (token 優先)。
  const scope = token || sessionAddress;
  const feed = useQuery({
    ...(token
      ? { queryKey: orderFeedQueryKey(token), queryFn: ({ client }: { client: QueryClient }) => forgetOnSignOut(client, token, () => fetchOrderFeed(token)) }
      : ownerOrderFeedQuery(sessionAddress, onSessionLost)),
    enabled: Boolean(token) || isSignedIn,
    refetchInterval: refetchMs,
  });
  const update = useMutation({
    // 押した本人に固定する: 応答や復帰を待つ間に本人が替わっても、送る相手・反映先を替えず、前の失敗も持ち越さない。
    mutationKey: orderFeedQueryKey(scope),
    // 対象は txHash + 受付番号 + 保存時刻で指す (orderFeedTarget)。同じ txHash の注文が 2 件あっても取り違えない。
    mutationFn: async (vars: { txHash: string; orderId: string; ts: number; op: OrderFeedOp }) => {
      const res = await fetch('/api/order/feed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...orderActorHeaders(token, sessionAddress) },
        body: JSON.stringify(vars),
      });
      if (res.status === 401) forgetLastLoaded(qc, scope);
      if (res.status === 401 && !token) onSessionLost?.();
      if (!res.ok) throw new Error(`http_${res.status}`);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: orderFeedQueryKey(scope) }),
  });
  return { feed, update };
}
