import { NextResponse } from 'next/server';
import { requireCronAuth } from '@/lib/cronAuth';
import { logger } from '@/lib/logger';
import { pruneTipMessages } from '@/lib/tipMessageRetention';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// maxDuration までに、最後の KV 1 回 (上限 5 秒) と結果の記録を終える。
const PRUNE_BUDGET_MS = 45_000;

export async function GET(request: Request): Promise<NextResponse> {
  const started = Date.now();
  const respond = (body: unknown, status = 200) =>
    NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  if (!requireCronAuth(request)) return respond({ error: 'unauthorized' }, 401);
  const { complete, ...counts } = await pruneTipMessages(started, { deadline: started + PRUNE_BUDGET_MS });
  if (!complete) {
    logger.warn('tip-message.retention-incomplete', counts);
    return respond({ error: 'retention_incomplete', ...counts }, 503);
  }
  // 1 日 1 行。消したメッセージは元に戻せないので、件数だけを本番のログに残す。
  logger.record('tip-message.retention', counts);
  return respond(counts);
}
