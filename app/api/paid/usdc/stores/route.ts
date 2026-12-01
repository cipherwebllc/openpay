// stores (JPYC 受け入れ先の curated JSON) を USDC (Base) の vanilla x402 で販売する route。
// データは JPYC 版 (/api/paid/stores) と同一の EXPLORE_ENTRIES。静的データのため
// storage 依存がなく flag も不要 (hello と同じ・支払い面の kill-switch は
// X402_PAY_TO_ADDRESS を外せば 503 に縮退する)。

import { NextResponse, type NextRequest } from 'next/server';
import { EXPLORE_ENTRIES } from '@/lib/explore';
import { OPENPAY_CANONICAL_ORIGIN } from '@/lib/x402/firstParty';
import { USDC_STORES, USDC_STORES_BAZAAR } from '@/lib/x402/usdcStores';
import { handleVanillaPaidGet } from '@/lib/x402/vanillaGate';

export const runtime = 'nodejs';
// x402 の支払いの確認・精算 (Coinbase CDP・Circle Gateway) を呼ぶので米国東部で動かす。プロジェクトの既定は東京
// (vercel.json の regions・KV が東京にあるため)。日本の IP から CDP を認証つきで呼べるかを確かめていないので、
// 決済の経路は今までと同じ場所に置く (2026-12-02)。tests/config/functionRegions.test.ts が見張る。
export const preferredRegion = 'iad1';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return handleVanillaPaidGet(
    request,
    {
      resourceUrl: `${OPENPAY_CANONICAL_ORIGIN}${USDC_STORES.path}`,
      description: USDC_STORES.description,
      serviceName: USDC_STORES.serviceName,
      tags: USDC_STORES.tags,
      price: USDC_STORES.price,
      outputSchema: {
        input: { type: 'http', method: 'GET', discoverable: true },
      },
      bazaar: USDC_STORES_BAZAAR,
    },
    () =>
      NextResponse.json({
        items: EXPLORE_ENTRIES.map((entry) => ({
          name: entry.name,
          category: entry.category,
          url: entry.url,
          ...(entry.badges ? { badges: entry.badges } : {}),
          ...(entry.tokens ? { assets: entry.tokens } : {}),
        })),
      }),
  );
}
