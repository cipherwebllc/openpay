// 「残りを戻す」で送った取引の記録 (lib/storeGasWithdraw.ts)。記録がある間、ガス用ウォレットの鍵を消させない
// (2026-12 の監査 R2-M-10)。記録は receipt・期限・鍵の削除でだけ片付く。
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  STORE_GAS_WITHDRAW_KEY,
  WITHDRAW_BLOCK_TTL_MS,
  clearStoreGasWithdraws,
  finishStoreGasWithdraw,
  noteStoreGasWithdraw,
  onStoreGasWithdrawChange,
  pendingStoreGasWithdraws,
} from '@/lib/storeGasWithdraw';

const GAS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const OTHER = '0x1111111111111111111111111111111111111111';
const TX = `0x${'ab'.repeat(32)}` as const;
const TX2 = `0x${'cd'.repeat(32)}` as const;
const NOW = 1_800_000_000_000;

describe('storeGasWithdraw', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('送った引き出しを残し、同じガス用ウォレットの記録だけを返す (アドレスの大文字小文字は見ない)', () => {
    expect(noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX, at: NOW }, NOW)).toBe(true);
    expect(noteStoreGasWithdraw({ address: OTHER, chainId: 137, hash: TX2, at: NOW }, NOW)).toBe(true);
    expect(pendingStoreGasWithdraws(GAS.toLowerCase() as `0x${string}`, NOW)).toEqual([{ address: GAS, chainId: 137, hash: TX, at: NOW }]);
    expect(pendingStoreGasWithdraws(OTHER, NOW)).toHaveLength(1);
  });

  it('チェーンごとに 1 件: 同じチェーンの新しい引き出しは前の記録を置き換え、別のチェーンは並ぶ', () => {
    noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX, at: NOW }, NOW);
    noteStoreGasWithdraw({ address: GAS, chainId: 8217, hash: TX, at: NOW }, NOW);
    noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX2, at: NOW + 1 }, NOW + 1);
    expect(pendingStoreGasWithdraws(GAS, NOW + 1).map((r) => [r.chainId, r.hash]).sort()).toEqual([[137, TX2], [8217, TX]]);
  });

  it('片付けるのは hash が同じときだけ (前の引き出しの結果で、後から送った引き出しの記録を消さない)', () => {
    noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX2, at: NOW }, NOW);
    finishStoreGasWithdraw(GAS, 137, TX, NOW);
    expect(pendingStoreGasWithdraws(GAS, NOW)).toHaveLength(1);
    finishStoreGasWithdraw(GAS, 8217, TX2, NOW); // 別のチェーン
    expect(pendingStoreGasWithdraws(GAS, NOW)).toHaveLength(1);
    finishStoreGasWithdraw(GAS, 137, TX2.toUpperCase().replace('0X', '0x') as `0x${string}`, NOW);
    expect(pendingStoreGasWithdraws(GAS, NOW)).toEqual([]);
    expect(window.localStorage.getItem(STORE_GAS_WITHDRAW_KEY)).toBeNull(); // 空になったら鍵ごと消す
  });

  it('期限 (30 分) を過ぎた記録は止めない (落ちた取引で、鍵を永久に消せなくしない)', () => {
    noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX, at: NOW }, NOW);
    expect(pendingStoreGasWithdraws(GAS, NOW + WITHDRAW_BLOCK_TTL_MS - 1)).toHaveLength(1);
    expect(pendingStoreGasWithdraws(GAS, NOW + WITHDRAW_BLOCK_TTL_MS)).toEqual([]);
  });

  it('壊れた値・形の違う記録・先の時刻の記録は捨てる (壊れた記録で鍵を消せなくしない)', () => {
    for (const raw of [
      'not json',
      '[]',
      JSON.stringify({ a: { address: 'x', chainId: 137, hash: TX, at: NOW } }),
      JSON.stringify({ a: { address: GAS, chainId: '137', hash: TX, at: NOW } }),
      JSON.stringify({ a: { address: GAS, chainId: 137, hash: '0x12', at: NOW } }),
      JSON.stringify({ a: { address: GAS, chainId: 137, hash: TX, at: 'now' } }),
      JSON.stringify({ a: { address: GAS, chainId: 137, hash: TX, at: NOW + 6 * 60 * 1000 } }),
    ]) {
      window.localStorage.setItem(STORE_GAS_WITHDRAW_KEY, raw);
      expect(pendingStoreGasWithdraws(GAS, NOW)).toEqual([]);
    }
    // 時計の小さなずれ (5 分まで) は許す
    window.localStorage.setItem(STORE_GAS_WITHDRAW_KEY, JSON.stringify({ a: { address: GAS, chainId: 137, hash: TX, at: NOW + 60_000 } }));
    expect(pendingStoreGasWithdraws(GAS, NOW)).toHaveLength(1);
  });

  it('鍵を消した後の片付け: そのガス用ウォレットの記録だけを消す', () => {
    noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX, at: NOW }, NOW);
    noteStoreGasWithdraw({ address: GAS, chainId: 8217, hash: TX, at: NOW }, NOW);
    noteStoreGasWithdraw({ address: OTHER, chainId: 137, hash: TX2, at: NOW }, NOW);
    clearStoreGasWithdraws(GAS, NOW);
    expect(pendingStoreGasWithdraws(GAS, NOW)).toEqual([]);
    expect(pendingStoreGasWithdraws(OTHER, NOW)).toHaveLength(1);
  });

  it('鍵を消した後の片付けは、期限の切れた記録も保存から落とす (時計が戻っても生き返らない)', () => {
    noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX, at: NOW }, NOW);
    const later = NOW + WITHDRAW_BLOCK_TTL_MS + 1;
    expect(pendingStoreGasWithdraws(GAS, later)).toEqual([]);
    clearStoreGasWithdraws(GAS, later);
    expect(window.localStorage.getItem(STORE_GAS_WITHDRAW_KEY)).toBeNull();
    expect(pendingStoreGasWithdraws(GAS, NOW)).toEqual([]);
  });

  it('保存できなければ false を返し、投げない (引き出しの本体を巻き込まない)', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX, at: NOW }, NOW)).toBe(false);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(pendingStoreGasWithdraws(GAS, NOW)).toEqual([]);
  });

  it('同じタブの購読者に、書き込みが成功したときだけ知らせる', () => {
    const listener = vi.fn();
    const off = onStoreGasWithdrawChange(listener);
    noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX, at: NOW }, NOW);
    expect(listener).toHaveBeenCalledTimes(1);
    finishStoreGasWithdraw(GAS, 137, TX2, NOW); // 片付けるものが無い
    expect(listener).toHaveBeenCalledTimes(1);
    finishStoreGasWithdraw(GAS, 137, TX, NOW);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    noteStoreGasWithdraw({ address: GAS, chainId: 137, hash: TX, at: NOW }, NOW);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
