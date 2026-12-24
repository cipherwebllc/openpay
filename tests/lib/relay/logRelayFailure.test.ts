import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/lib/logger';
import { logRelayFailure } from '@/lib/relay/logRelayFailure';

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe('logRelayFailure', () => {
  beforeEach(() => vi.clearAllMocks());

  it('残高不足は info で残し、error にしない', () => {
    logRelayFailure('payment.relay.failed', new Error('insufficient_balance'));
    expect(logger.info).toHaveBeenCalledWith('payment.relay.failed', { reason: 'insufficient_balance' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('ほかの失敗は error で残す', () => {
    const error = new Error('relay_not_configured');
    logRelayFailure('payment.relay.failed', error);
    expect(logger.error).toHaveBeenCalledWith('payment.relay.failed', { error });
  });
});
