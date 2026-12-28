import { NextResponse } from 'next/server';
import { requireCronAuth } from '@/lib/cronAuth';
import { logger } from '@/lib/logger';
import { dateSettlements } from '@/lib/x402/settlementRetention';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// maxDuration までに、最後の KV 1 回 (上限 5 秒) と結果の記録を終える。
const BUDGET_MS = 45_000;

export async function GET(request: Request): Promise<NextResponse> {
  const started = Date.now();
  const respond = (body: unknown, status = 200) =>
    NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  if (!requireCronAuth(request)) return respond({ error: 'unauthorized' }, 401);
  const { complete, ...counts } = await dateSettlements(started, { deadline: started + BUDGET_MS });
  if (!complete) {
    logger.warn('x402.settlement-retention-incomplete', counts);
    return respond({ error: 'retention_incomplete', ...counts }, 503);
  }
  // 1 日 1 行。件数だけを本番のログに残す。
  logger.record('x402.settlement-retention', counts);
  return respond(counts);
}
