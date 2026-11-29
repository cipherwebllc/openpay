// TypeScript 型宣言 — テストから import するとき用。実装は scripts/lib/pimlico-balance-output.mjs。

/** Pimlico 残高チェックの出力の見出し (本番設定の検証がログで探す文字列)。 */
export const PIMLICO_BALANCE_HEADER: string;

/** 文の中の URL (http / https) を `[URL]` に置き換える (RPC の URL に入る API キーをログと通知に出さない)。 */
export function redactUrls(text: unknown): string;
