// origin 直下の /openapi.json。x402 のインデクサ (x402scan / @agentcash/discovery) は
// `${origin}/openapi.json` **だけ**を discovery ドキュメントとして読むため、/api 配下の
// 同一文書とは別にここでも配信する (旧 /.well-known/x402 は legacy 扱いで既に読まれない)。
// middleware の matcher はドットを含む path を除外するため locale リダイレクトは掛からない。

import type { NextResponse } from 'next/server';
import { serveOpenApiDocument } from '@/lib/openapi/route';

export const runtime = 'nodejs';
// x402 の支払いの確認・精算 (Coinbase CDP・Circle Gateway) を呼ぶので米国東部で動かす。プロジェクトの既定は東京
// (vercel.json の regions・KV が東京にあるため)。日本の IP から CDP を認証つきで呼べるかを確かめていないので、
// 決済の経路は今までと同じ場所に置く (2026-12-02)。tests/config/functionRegions.test.ts が見張る。
export const preferredRegion = 'iad1';

export async function GET(): Promise<NextResponse> {
  return serveOpenApiDocument();
}
