// dual-rail 出品の USDC verify 中継 (CDP facilitator)。実装: lib/x402/dualRailRelay.ts。
import { NextResponse } from 'next/server';
import { handleDualRailRelay } from '@/lib/x402/dualRailRelay';

export const runtime = 'nodejs';
// x402 の支払いの確認・精算 (Coinbase CDP・Circle Gateway) を呼ぶので米国東部で動かす。プロジェクトの既定は東京
// (vercel.json の regions・KV が東京にあるため)。日本の IP から CDP を認証つきで呼べるかを確かめていないので、
// 決済の経路は今までと同じ場所に置く (2026-12-02)。tests/config/functionRegions.test.ts が見張る。
export const preferredRegion = 'iad1';
export const maxDuration = 30;

export async function POST(req: Request): Promise<NextResponse> {
  return handleDualRailRelay(req, 'verify');
}
