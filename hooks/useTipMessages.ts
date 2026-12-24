'use client';

// 受け取った応援メッセージ (GET /api/tip-messages・SIWE) の取得。受信箱 (/create のチップ) と /me のカードが同じ cache を使い、
// 片方で消したらもう片方にも残らないようにする。

import { useQuery } from '@tanstack/react-query';
import { useSiweSession } from '@/hooks/useSiweSession';
import { HttpStatusError, isSignedOutError, retryUnlessRefused } from '@/lib/net/httpStatusError';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';

export type TipMessageItem = {
  from: string;
  amountWei: string;
  chainId: number;
  txHash: string;
  message: string;
  ts: number;
};

const NO_ITEMS: TipMessageItem[] = [];

/** 本人ごとの cache の鍵。先頭の 'tip-messages' は、サインインの状態が変わったときに useSiweSession が破棄する。 */
export const tipMessagesKey = (wallet: string | null) => ['tip-messages', wallet] as const;

async function fetchTipMessages(wallet: string | null): Promise<TipMessageItem[]> {
  const res = await fetch('/api/tip-messages', { cache: 'no-store', headers: screenWalletHeaders(wallet) });
  if (!res.ok) throw new HttpStatusError(`tip_messages_http_${res.status}`, res.status);
  const json = (await res.json()) as { items?: unknown };
  if (!Array.isArray(json.items)) throw new Error('tip_messages_invalid_response');
  return json.items as TipMessageItem[];
}

/** cache の値。null = サインインが切れた・本人が違った (失敗にすると前の一覧が残り、後の別の失敗でまた出てしまう)。 */
export type TipMessagesData = TipMessageItem[] | null;

/** latest: 開いたときに必ず取り直す (全件を消せる受信箱で、もう一方の画面が取った少し前の一覧だけを見せない)。 */
export function useTipMessages({ latest = false }: { latest?: boolean } = {}) {
  const { isSignedIn, sessionAddress, refreshSession } = useSiweSession();
  const query = useQuery<TipMessagesData>({
    queryKey: tipMessagesKey(sessionAddress),
    queryFn: async () => {
      try {
        return await fetchTipMessages(sessionAddress);
      } catch (error) {
        // サインイン中の本人が替わった・切れた: 画面の表示を実際の本人に合わせる。
        if (!isSignedOutError(error)) throw error;
        void refreshSession();
        return null;
      }
    },
    enabled: isSignedIn && !!sessionAddress,
    retry: retryUnlessRefused(1),
    // サインインが切れたという結果 (null) は使い回さない。
    staleTime: (q) => (latest || q.state.data === null ? 0 : 10_000),
    ...(latest ? { refetchOnMount: 'always' as const } : {}),
  });
  return {
    items: query.data ?? NO_ITEMS,
    isLoading: query.isLoading,
    /** 取り直しが終わっていない (通信が切れて止まっている間を含む)。 */
    isRefreshing: query.fetchStatus !== 'idle',
    isError: query.isError || query.data === null,
    refetch: query.refetch,
  };
}
