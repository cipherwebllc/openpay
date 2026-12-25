// USDC ガスレス (Circle) の支払いの記録が、この口座・チェーンにあるかだけを同期で見る。記録の中身は読まない (読む circlePending は
// 遅延読み込み)。記録が無い大多数の画面で、余分な JS を読み込ませないための入口。

// localStorage の記録の key の接頭辞。後ろに computeIdempotencyKey の値 (chainId:口座 (小文字):試行 ID:hash) が続く。
export const PENDING_KEY_PREFIX = 'openpay.circle.pending.';

/** 記録があるか。localStorage を読めなければ undefined (無いとは言えない)。 */
export function hasCirclePending(chainId: number, sender: string): boolean | undefined {
  try {
    const prefix = `${PENDING_KEY_PREFIX}${chainId}:${sender.toLowerCase()}:`;
    return Object.keys(window.localStorage).some((key) => key.startsWith(prefix));
  } catch {
    return undefined;
  }
}
