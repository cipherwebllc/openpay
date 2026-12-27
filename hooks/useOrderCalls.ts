'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { env } from '@/lib/env';
import { asOwner, forgetLastLoaded, forgetOnSignOut, orderActorHeaders, retryUnlessSignedOut } from '@/lib/orderOwnerRequest';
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
      ? { queryFn: ({ client }) => forgetOnSignOut(client, token, () => fetchOrderCalls(token)) }
      : {
          queryFn: ({ client }) =>
            asOwner(() => forgetOnSignOut(client, sessionAddress, () => fetchOrderCalls(undefined, sessionAddress)), onSessionLost),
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
      if (response.status === 401) {
        forgetLastLoaded(queryClient, scope);
        // 店員用リンクの失効は、一覧の取得が 401 になったときに画面が扱う。次の定期取得を待たずに確かめる。
        // すでに取得中 (やり直しの途中) なら、中断せずにその結果を待つ。
        if (token) void queryClient.invalidateQueries({ queryKey: orderCallsQueryKey(scope) }, { cancelRefetch: false });
        else onSessionLost?.();
      }
      const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) {
        throw new Error(typeof json.error === 'string' ? json.error : `http_${response.status}`);
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orderCallsQueryKey(scope) }),
  });
  // 最後の「対応した」を送れなかった呼び出しの id (送信中・成功の後は undefined)。
  const failedId = resolve.isError ? resolve.variables : undefined;
  return { calls, resolve, failedId };
}
