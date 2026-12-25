import { afterEach, expect, it } from 'vitest';
import type { Address } from 'viem';
import { hasAnyResumeState } from '@/lib/crossChain/resumePresence';
import { saveResumeState, type ResumeSessionKey } from '@/lib/crossChain/resumeStore';

const account = '0xAbCdEf0000000000000000000000000000000001' as Address;
const recipient = '0x00000000000000000000000000000000000aBcD2' as Address;

afterEach(() => localStorage.clear());

it.each<ResumeSessionKey['kind']>(['cctp-v2', 'gateway'])('resumeStore が書いた %s の記録を、その口座だけで見つける', (kind) => {
  expect(hasAnyResumeState(account)).toBe(false);
  saveResumeState({ account, kind, sourceChainId: 84532, destChainId: 80002, recipient, valueAtomic: 999_000n, feeAtomic: 1_000n }, {});
  expect(hasAnyResumeState(account)).toBe(true);
  expect(hasAnyResumeState(recipient)).toBe(false);
});
