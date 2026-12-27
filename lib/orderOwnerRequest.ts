// 受注・呼び出しの API (/api/order/feed・/api/order/calls) を呼ぶ側の共通部分。

import type { QueryClient } from '@tanstack/react-query';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';

/** 誰として読むか: 店員用リンクのトークン、無ければ画面が見ているサインイン中の本人 (server が cookie の本人と照合する)。 */
export function orderActorHeaders(token: string | null | undefined, wallet: string | null | undefined): Record<string, string> {
  return token ? { 'x-order-token': token } : screenWalletHeaders(wallet);
}

const isSignedOutError = (error: unknown) => (error as { status?: number } | null)?.status === 401;

/** 認証が切れた主体 (店員用リンクのトークン・受取アドレス) の、前回取得した受注と呼び出し (店主なら店員用リンクも) を手元から消す。画面は取得に失敗しても
 *  前回の内容を出し続ける (isRefetchError) ので、残しておくと、切れた後も出てしまう。 */
export function forgetLastLoaded(client: QueryClient, scope: string | null | undefined): void {
  const error = Object.assign(new Error('signed_out'), { status: 401 });
  for (const name of ['order-feed', 'order-calls', 'order-token']) {
    const query = client.getQueryCache().find({ queryKey: [name, scope] });
    if (query?.state.data !== undefined) query.setState({ data: undefined, dataUpdatedAt: 0, status: 'error', error });
  }
}

/** 受注・呼び出しの取得。401 なら、その主体の前回の一覧を消してから失敗を返す。 */
export async function forgetOnSignOut<T>(client: QueryClient, scope: string | null | undefined, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isSignedOutError(error)) forgetLastLoaded(client, scope);
    throw error;
  }
}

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
