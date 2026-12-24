import { logger } from '@/lib/logger';

/**
 * relay の失敗を記録する。残高不足は、お客さまの残高の状態で、こちらの不具合ではない (画面には理由を出す) ので、
 * Sentry に error として送らない。
 */
export function logRelayFailure(event: string, error: Error): void {
  if (error.message === 'insufficient_balance') {
    logger.info(event, { reason: error.message });
    return;
  }
  logger.error(event, { error });
}
