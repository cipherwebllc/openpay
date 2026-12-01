// 任意アドレスの JPYC 残高 (チェーン横断) を USDC (Base) の vanilla x402 で販売する route。

import { type NextRequest, type NextResponse } from 'next/server';
import {
  allFailed,
  parseAddressParam,
  parseChainParam,
  readBalance,
} from '@/lib/jpyc/live';
import { USDC_JPYC_BALANCE } from '@/lib/jpyc/liveResources';
import { envelope, gated, invalidQuery, rpcUnavailable } from '@/lib/jpyc/liveRoute';

export const runtime = 'nodejs';
// x402 の支払いの確認・精算 (Coinbase CDP・Circle Gateway) を呼ぶので米国東部で動かす。プロジェクトの既定は東京
// (vercel.json の regions・KV が東京にあるため)。日本の IP から CDP を認証つきで呼べるかを確かめていないので、
// 決済の経路は今までと同じ場所に置く (2026-12-02)。tests/config/functionRegions.test.ts が見張る。
export const preferredRegion = 'iad1';
export const dynamic = 'force-dynamic';

const KEYS = new Set(['address', 'chain']);

export async function GET(request: NextRequest): Promise<NextResponse> {
  const sp = new URL(request.url).searchParams;
  for (const key of sp.keys()) if (!KEYS.has(key)) return invalidQuery();
  const chains = parseChainParam(sp.get('chain'));
  const addressRaw = sp.get('address');
  // 不正な値は支払い要求より先に 400。**欠落**は 402 を配る — CDP Bazaar のクローラは引数なしで
  // 叩いて 402 を検査するため (2026-08-21 validate 実測: 400 だと rejected で掲載されない)。
  const address = addressRaw ? parseAddressParam(addressRaw) : undefined;
  if (address === null || chains === null) return invalidQuery();

  return gated(request, USDC_JPYC_BALANCE, async () => {
    // 支払い付きで必須引数が無い場合はここで 400 → gate は settle しない (課金されない)。
    if (!address) return invalidQuery();
    const items = await readBalance(address, chains);
    if (allFailed(items)) return rpcUnavailable();
    return envelope({ address, items });
  });
}
