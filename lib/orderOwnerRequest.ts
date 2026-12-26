// 受注・呼び出しの API (/api/order/feed・/api/order/calls) を呼ぶ側の共通部分。

import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';

/** 誰として読むか: 店員用リンクのトークン、無ければ画面が見ているサインイン中の本人 (server が cookie の本人と照合する)。 */
export function orderActorHeaders(token: string | null | undefined, wallet: string | null | undefined): Record<string, string> {
  return token ? { 'x-order-token': token } : screenWalletHeaders(wallet);
}

const isSignedOutError = (error: unknown) => (error as { status?: number } | null)?.status === 401;

/** 店主の要求。サインイン中の本人が替わった・切れた (401) なら onSessionLost (= /me の取り直し) を呼び、失敗はそのまま返す。 */
export async function asOwner<T>(run: () => Promise<T>, onSessionLost: (() => void) | undefined): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isSignedOutError(error)) onSessionLost?.();
    throw error;
  }
}

/** 401 はやり直しても変わらない。ほかは TanStack Query の既定と同じ 3 回。 */
export const retryUnlessSignedOut = (count: number, error: unknown) => !isSignedOutError(error) && count < 3;
