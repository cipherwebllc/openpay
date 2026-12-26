import { logger } from '@/lib/logger';

const running = new Set<string>();

export type InvoiceLockOutcome<T> = { acquired: true; value: T } | { acquired: false };

/**
 * 同じ請求の別チェーン払いを、このブラウザで一度に 1 つだけ進める。取れなければ run を呼ばずに返す (待たない)。
 * 何の波及を断つか: 片方の画面がウォレットの承認を待つ間はまだ記録が無く、もう片方も送金の関所を通って二重に送ること。
 * 同じページの中 (部品の作り直し) は Set、タブどうしは Web Locks で分ける。Web Locks が無い・使えないブラウザでは Set だけで
 * 進める (支払いの機能ごと止めない)。その場合の最低線は、記録を書く直前の読み直し (useCrossChainPayment の stopIfOtherWindow)。
 */
export async function withInvoiceLock<T>(scope: string, run: () => Promise<T>): Promise<InvoiceLockOutcome<T>> {
  const name = `openpay.xchain.${scope}`.toLowerCase();
  if (running.has(name)) return { acquired: false };
  running.add(name);
  let unavailable: unknown;
  try {
    let entered = false;
    try {
      const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
      if (locks?.request) {
        return await locks.request(name, { ifAvailable: true }, async (lock): Promise<InvoiceLockOutcome<T>> => {
          entered = true;
          return lock ? { acquired: true, value: await run() } : { acquired: false };
        });
      }
    } catch (error) {
      // run の中のエラーはそのまま投げる。ここで下へ進むと、支払いを 2 回走らせる。
      if (entered) throw error;
      unavailable = error;
    }
    logger.warn('cross-chain.invoice-lock.unavailable', { error: unavailable });
    return { acquired: true, value: await run() };
  } finally {
    running.delete(name);
  }
}
