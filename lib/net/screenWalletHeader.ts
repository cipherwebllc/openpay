/** 画面が「この人としてサインイン中」と見ているウォレットを server へ伝える header (照合は lib/net/screenWallet)。画面からも読む。 */
export const SCREEN_WALLET_HEADER = 'x-openpay-wallet';

/** fetch の headers に足す形。本人が分からないとき (null) は header ごと省く (空の値は不一致として断られる)。 */
export function screenWalletHeaders(sessionAddress: string | null | undefined): Record<string, string> {
  return sessionAddress ? { [SCREEN_WALLET_HEADER]: sessionAddress } : {};
}
