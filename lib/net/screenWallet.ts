import { NextResponse } from 'next/server';
import { requireSession, type RequireSessionResult } from '@/lib/siweSession';
import { SCREEN_WALLET_HEADER } from '@/lib/net/screenWalletHeader';

/**
 * 画面が見ているウォレットと、サインイン中の本人 (cookie) が違うか。header の無い要求は照合しない (false): 外部からの利用と、
 * header を送らない版の開いたままの画面を止めないため。
 */
export function screenWalletMismatch(req: Request, sessionAddress: string): boolean {
  const screen = req.headers.get(SCREEN_WALLET_HEADER);
  return screen !== null && screen.trim().toLowerCase() !== sessionAddress.toLowerCase();
}

/** requireSession に、画面のウォレットとの照合を足したもの。違えば 401 session_mismatch (cache の header は呼び元が付ける)。 */
export async function requireScreenSession(req: Request): Promise<RequireSessionResult> {
  const session = await requireSession();
  if (session.ok && screenWalletMismatch(req, session.address)) {
    return { ok: false, response: NextResponse.json({ ok: false, error: 'session_mismatch' }, { status: 401 }) };
  }
  return session;
}
