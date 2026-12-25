// 前に送った USDC ガスレスの支払いのうち、結果を確かめ直すべき記録の選び方 (lib/circlePending の findUnsettled)。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from 'viem';
import {
  computeIdempotencyKey,
  findUnsettled,
  PENDING_KEY_PREFIX,
  setStableAttemptId,
  STALE_SUBMITTING_WINDOW_MS,
  SUBMITTING_RETENTION_MS,
  TERMINAL_RETENTION_MS,
  type PendingRecord,
} from '@/lib/circlePending';

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SENDER = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address;
const PAYMENT = { chainId: 8453, sender: SENDER, callHash: `0x${'11'.repeat(32)}` as Hex };
const NOW = 1_800_000_000_000;

function seed(attemptId: string, patch: Partial<PendingRecord>, payment = PAYMENT) {
  const key = computeIdempotencyKey({ ...payment, paymentAttemptId: attemptId });
  const rec = {
    schemaVersion: 1,
    key,
    status: 'submitting',
    ...payment,
    paymentAttemptId: attemptId,
    provider: 'circle',
    paymaster: SENDER,
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  };
  window.localStorage.setItem(PENDING_KEY_PREFIX + key, JSON.stringify(rec));
}
const found = () => findUnsettled({ ...PAYMENT, now: NOW })?.paymentAttemptId;

beforeEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('findUnsettled', () => {
  it('記録が無ければ undefined。対応も作らない', () => {
    expect(found()).toBeUndefined();
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(0);
  });

  it.each([
    ['ちょうど 30 分', STALE_SUBMITTING_WINDOW_MS, 'other'],
    ['30 分より後', STALE_SUBMITTING_WINDOW_MS + 1, undefined],
  ])('別のタブの submitting: %s', (_label, age, expected) => {
    seed('other', { updatedAt: NOW - age });
    expect(found()).toBe(expected);
  });

  it.each([
    ['submitting・30 分より後', { updatedAt: NOW - STALE_SUBMITTING_WINDOW_MS - 1 }, 'mine'],
    ['submitting・保持期間の後', { updatedAt: NOW - SUBMITTING_RETENTION_MS - 1 }, undefined],
    ['confirmed・成功', { status: 'confirmed', success: true, updatedAt: NOW - 600_000 }, 'mine'],
    ['confirmed・success の無い古い記録', { status: 'confirmed' }, 'mine'],
    ['confirmed・revert', { status: 'confirmed', success: false }, undefined],
    ['confirmed・保持期間の後', { status: 'confirmed', updatedAt: NOW - TERMINAL_RETENTION_MS - 1 }, undefined],
    ['署名の途中', { status: 'awaiting_signature' }, undefined],
    ['failed', { status: 'failed' }, undefined],
    ['abandoned', { status: 'abandoned' }, undefined],
  ] as const)('このタブの対応が指す記録: %s', (_label, patch, expected) => {
    setStableAttemptId(PAYMENT, 'mine');
    seed('mine', patch);
    expect(found()).toBe(expected);
  });

  it('別のタブの confirmed・署名の途中は入れない', () => {
    seed('a', { status: 'confirmed', success: true });
    seed('b', { status: 'signed' });
    expect(found()).toBeUndefined();
  });

  it('順は、対応の記録 → 新しい順', () => {
    seed('old', { updatedAt: NOW - 2_000 });
    seed('new', { updatedAt: NOW - 1_000 });
    expect(found()).toBe('new');
    setStableAttemptId(PAYMENT, 'mine');
    seed('mine', { updatedAt: NOW - 3_000 });
    expect(found()).toBe('mine');
  });

  it('口座・チェーン・内容が違う記録は入れない', () => {
    seed('a', {}, { ...PAYMENT, chainId: 137 });
    seed('b', {}, { ...PAYMENT, sender: '0x1111111111111111111111111111111111111111' });
    seed('c', {}, { ...PAYMENT, callHash: `0x${'22'.repeat(32)}` });
    expect(found()).toBeUndefined();
  });

  it('sessionStorage だけ読めなくても、localStorage の記録は見つける。localStorage も読めなければ throw', () => {
    seed('other', {});
    const real = Storage.prototype.getItem;
    let broken: 'session' | 'both' = 'session';
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (broken === 'both' || this === window.sessionStorage) throw new Error('blocked');
      return real.call(this, key);
    });
    expect(found()).toBe('other');
    broken = 'both';
    expect(found).toThrow();
  });
});
