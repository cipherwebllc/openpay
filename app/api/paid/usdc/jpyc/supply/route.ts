// JPYC のチェーン別 totalSupply を USDC (Base) の vanilla x402 で販売する route。
// 設計と価格根拠は plans/jpyc-live-data-api.md と lib/jpyc/liveResources.ts。

import { type NextRequest, type NextResponse } from 'next/server';
import { allFailed, parseChainParam, readSupply } from '@/lib/jpyc/live';
import { USDC_JPYC_SUPPLY } from '@/lib/jpyc/liveResources';
import { envelope, gated, invalidQuery, rpcUnavailable } from '@/lib/jpyc/liveRoute';

export const runtime = 'nodejs';
// x402 の支払いの確認・精算 (Coinbase CDP・Circle Gateway) を呼ぶので米国東部で動かす。プロジェクトの既定は東京
// (vercel.json の regions・KV が東京にあるため)。日本の IP から CDP を認証つきで呼べるかを確かめていないので、
// 決済の経路は今までと同じ場所に置く (2026-12-02)。tests/config/functionRegions.test.ts が見張る。
export const preferredRegion = 'iad1';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  const sp = new URL(request.url).searchParams;
  for (const key of sp.keys()) if (key !== 'chain') return invalidQuery();
  const chains = parseChainParam(sp.get('chain'));
  if (chains === null) return invalidQuery();

  return gated(request, USDC_JPYC_SUPPLY, async () => {
    const items = await readSupply(chains);
    if (allFailed(items)) return rpcUnavailable();
    return envelope({ items });
  });
}
