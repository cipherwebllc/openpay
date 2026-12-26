'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { env } from '@/lib/env';
import { asOwner, orderActorHeaders, retryUnlessSignedOut } from '@/lib/orderOwnerRequest';
import type { StoredCall } from '@/lib/orderRelay';

export function orderCallsQueryKey(scope: string | null | undefined) {
  return ['order-calls', scope] as const;
}

export async function fetchOrderCalls(token?: string, wallet?: string | null): Promise<StoredCall[]> {
  const response = await fetch('/api/order/calls', { headers: orderActorHeaders(token, wallet) });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    // message は今までどおり。HTTP の status も持たせる (トークンの失効 = 401 かつ invalid_token の判定用)。
    throw Object.assign(
      new Error(typeof json.error === 'string' ? json.error : `http_${response.status}`),
      { status: response.status },
    );
  }
  return Array.isArray(json.calls) ? (json.calls as StoredCall[]) : [];
}

export function useOrderCalls(
  sessionAddress: string | null | undefined,
  isSignedIn: boolean,
  refetchMs = 12_000,
  token?: string | null,
  /** サインイン中の本人が替わった・切れた (401・token モード以外)。呼び元が /me を取り直す。 */
  onSessionLost?: () => void,
) {
  const queryClient = useQueryClient();
  const scope = token || sessionAddress;
  const calls = useQuery({
    queryKey: orderCallsQueryKey(scope),
    enabled: env.enableOrderCall && (Boolean(token) || isSignedIn),
    refetchInterval: refetchMs,
    ...(token
      ? { queryFn: () => fetchOrderCalls(token) }
      : {
          queryFn: () => asOwner(() => fetchOrderCalls(undefined, sessionAddress), onSessionLost),
          retry: retryUnlessSignedOut,
        }),
  });
  const resolve = useMutation({
    // 押した本人に固定する: 応答や復帰を待つ間に本人が替わっても、送る相手・反映先を替えず、前の失敗も持ち越さない。
    mutationKey: orderCallsQueryKey(scope),
    mutationFn: async (id: string) => {
      const response = await fetch('/api/order/calls', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...orderActorHeaders(token, sessionAddress),
        },
        body: JSON.stringify({ id, done: true }),
      });
      if (response.status === 401 && !token) onSessionLost?.();
      const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) {
        throw new Error(typeof json.error === 'string' ? json.error : `http_${response.status}`);
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orderCallsQueryKey(scope) }),
  });
  return { calls, resolve };
}
