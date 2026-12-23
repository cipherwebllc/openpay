import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex, PublicClient } from 'viem';

vi.mock('@/lib/smartAccount/circleAccount', () => ({
  entryPoint08Address: '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108',
}));
vi.mock('@/lib/circleReceiptVerifier', () => ({ verifyCircleReceiptOnChain: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { auditCircleReceipt } from '@/lib/circleReceiptAudit';
import { verifyCircleReceiptOnChain } from '@/lib/circleReceiptVerifier';
import { logger } from '@/lib/logger';

const publicClient = {} as PublicClient;
const txHash = `0x${'a'.repeat(64)}` as Hex;
const userOpHash = `0x${'b'.repeat(64)}` as Hex;
const sender = `0x${'1'.repeat(40)}` as Address;
const paymaster = `0x${'2'.repeat(40)}` as Address;
const token = `0x${'3'.repeat(40)}` as Address;
const audit = () => auditCircleReceipt({ publicClient, txHash, userOpHash, sender, paymaster, token });
const verify = vi.mocked(verifyCircleReceiptOnChain);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('auditCircleReceipt', () => {
  it('照合できたら net USDC を返し、送った支払いの値で照合する', async () => {
    verify.mockResolvedValue({ status: 'verified', netUsdc: 12_345n, pulledUsdc: 15_000n, refundedUsdc: 2_655n });
    expect(await audit()).toEqual({ circlePaymasterNetUsdc: '12345', circleVerification: 'client-reported' });
    expect(verify).toHaveBeenCalledWith({
      publicClient,
      txHash,
      expected: { userOpHash, sender, paymaster, token, entryPoint: '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108' },
    });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ['binding-paymaster', 'error', 'circle.receipt.binding-violation'],
    ['binding-sender', 'error', 'circle.receipt.binding-violation'],
    ['reverted', 'warn', 'circle.receipt.unreconciled'],
    ['event-absent', 'warn', 'circle.receipt.unreconciled'],
    ['no-charge', 'warn', 'circle.receipt.unreconciled'],
  ] as const)('%s は %s で記録し、net を返さない', async (kind, level, key) => {
    verify.mockResolvedValue({ status: 'unreconciled', kind, reason: 'why' });
    expect(await audit()).toEqual({ circleVerification: 'unreconciled' });
    expect(logger[level]).toHaveBeenCalledExactlyOnceWith(key, { kind, reason: 'why', userOpHash, sender, paymaster });
    expect(logger[level === 'error' ? 'warn' : 'error']).not.toHaveBeenCalled();
  });

  it('receipt を取れなくても throw しない', async () => {
    verify.mockRejectedValue(new Error('rpc down'));
    expect(await audit()).toEqual({ circleVerification: 'unreconciled' });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('circle.receipt.verify-failed', { userOpHash, error: 'rpc down' });
  });
});
