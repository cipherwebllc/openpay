import { afterEach, expect, it } from 'vitest';
import type { Address } from 'viem';
import { hasAnyResumeState, hasSavedResume } from '@/lib/crossChain/resumePresence';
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

// 親フォームは key の形だけを読む。実物の保存で書いた key に当たり、別の宛先・受取人・口座の記録に当たらないこと。
const scope = { account, destChainId: 80002, recipient };

it.each<ResumeSessionKey['kind']>(['cctp-v2', 'gateway'])('この請求の宛先・受取人への %s の記録を、送金元と額によらず見つける', (kind) => {
  expect(hasSavedResume(scope)).toBe(false);
  saveResumeState({ account, kind, sourceChainId: 84532, destChainId: 80002, recipient, valueAtomic: 999_000n, feeAtomic: 1_000n }, {});
  expect(hasSavedResume(scope)).toBe(true);
  expect(hasSavedResume({ ...scope, account: account.toLowerCase(), recipient: recipient.toUpperCase().replace('0X', '0x') })).toBe(true);
  expect(hasSavedResume({ ...scope, destChainId: 84532 })).toBe(false);
  expect(hasSavedResume({ ...scope, recipient: account })).toBe(false);
  expect(hasSavedResume({ ...scope, account: recipient })).toBe(false);
});

it('storage を読めないときは、子の走査を待つ側に倒す', () => {
  const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new Error('SecurityError'); } });
  try {
    expect(hasSavedResume(scope)).toBe(true);
  } finally {
    Object.defineProperty(window, 'localStorage', original);
  }
});
