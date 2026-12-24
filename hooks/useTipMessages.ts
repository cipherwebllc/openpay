'use client';

// 受け取った応援メッセージ (GET /api/tip-messages・SIWE) の取得。受信箱 (/create のチップ) と /me のカードが同じ cache を使い、
// 片方で消したらもう片方にも残らないようにする。

import { useQuery } from '@tanstack/react-query';
import { useSiweSession } from '@/hooks/useSiweSession';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';

export type TipMessageItem = {
  from: string;
  amountWei: string;
  chainId: number;
  txHash: string;
  message: string;
  ts: number;
};

/** 本人ごとの cache の鍵。先頭の 'tip-messages' は、サインインの状態が変わったときに useSiweSession が破棄する。 */
export const tipMessagesKey = (wallet: string | null) => ['tip-messages', wallet] as const;

class TipMessagesError extends Error {
  constructor(readonly status: number) {
    super(`tip_messages_http_${status}`);
  }
}

async function fetchTipMessages(wallet: string | null): Promise<TipMessageItem[]> {
  const res = await fetch('/api/tip-messages', { cache: 'no-store', headers: screenWalletHeaders(wallet) });
  if (!res.ok) throw new TipMessagesError(res.status);
  const json = (await res.json()) as { items?: unknown };
  if (!Array.isArray(json.items)) throw new Error('tip_messages_invalid_response');
  return json.items as TipMessageItem[];
}

const isSignedOut = (error: unknown) => error instanceof TipMessagesError && error.status === 401;

export function useTipMessages() {
  const { isSignedIn, sessionAddress, refreshSession } = useSiweSession();
  return useQuery({
    queryKey: tipMessagesKey(sessionAddress),
    queryFn: async () => {
      try {
        return await fetchTipMessages(sessionAddress);
      } catch (error) {
        // サインイン中の本人が替わった・切れた: 画面の表示を実際の本人に合わせる。
        if (isSignedOut(error)) void refreshSession();
        throw error;
      }
    },
    enabled: isSignedIn && !!sessionAddress,
    retry: (failures, error) => failures < 1 && !isSignedOut(error),
  });
}
