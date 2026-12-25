import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { getAddress } from 'viem';
import { useCircleRecheck } from '@/hooks/useCircleRecheck';
import { hasUnsettledCirclePayment } from '@/lib/circleRecheck';
import { PENDING_KEY_PREFIX } from '@/lib/circlePendingPresence';

vi.mock('@/lib/circleRecheck', () => ({ hasUnsettledCirclePayment: vi.fn(() => true) }));

const SENDER = getAddress('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
const payment = {
  tokenAddress: SENDER, merchant: SENDER, merchantAmount: 1n, feeReceiver: SENDER, feeAmount: 0n,
};
const look = vi.mocked(hasUnsettledCirclePayment);
const save = (chainId = 8453, sender = SENDER.toLowerCase()) =>
  window.localStorage.setItem(`${PENDING_KEY_PREFIX}${chainId}:${sender}:id:0x1`, '{}');

function setup(start: Partial<{ content: string; busy: boolean; payment: typeof payment | null; sender: typeof SENDER | undefined }> = {}) {
  return renderHook(
    (p) => useCircleRecheck(8453, p.sender, p.content, p.payment, p.busy),
    { initialProps: { content: 'A', busy: false, payment, sender: SENDER as typeof SENDER | undefined, ...start } as { content: string; busy: boolean; payment: typeof payment | null; sender: typeof SENDER | undefined } },
  );
}

beforeEach(() => {
  window.localStorage.clear();
  look.mockReset().mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('useCircleRecheck', () => {
  it.each([
    ['記録が無い', () => {}, {}],
    ['別のチェーンの記録', () => save(1), {}],
    ['別の口座の記録', () => save(8453, '0x1'), {}],
    ['USDC でない・金額が無い', () => save(), { payment: null }],
    ['口座が分からない', () => save(), { sender: undefined }],
  ])('%s: 中身を読みに行かない', async (_name, prepare, start) => {
    prepare();
    const view = setup(start);
    await act(async () => {});
    expect(view.result.current).toBe('none');
    expect(look).not.toHaveBeenCalled();
  });

  it('記録があれば、読み終わるまで reading、結果に応じて found か none', async () => {
    save();
    const view = setup();
    expect(view.result.current).toBe('reading');
    await waitFor(() => expect(view.result.current).toBe('found'));
    look.mockReturnValue(false);
    view.rerender({ content: 'B', busy: false, payment, sender: SENDER });
    expect(view.result.current).toBe('reading'); // 前の内容の答えを使わない
    await waitFor(() => expect(view.result.current).toBe('none'));
  });

  it('自分の試みの途中は読まず、終わったら読み直す', async () => {
    save();
    const view = setup();
    await waitFor(() => expect(view.result.current).toBe('found'));
    look.mockClear().mockReturnValue(false);
    view.rerender({ content: 'A', busy: true, payment, sender: SENDER });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => {});
    expect(look).not.toHaveBeenCalled();
    expect(view.result.current).toBe('found');
    view.rerender({ content: 'A', busy: false, payment, sender: SENDER });
    await waitFor(() => expect(view.result.current).toBe('none'));
  });

  it('前面に戻ったとき・別のタブが記録を変えたときに読み直す。関係のない key では読まない', async () => {
    save();
    const view = setup();
    await waitFor(() => expect(view.result.current).toBe('found'));
    look.mockClear();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'openpay:other' })); });
    await act(async () => {});
    expect(look).not.toHaveBeenCalled();
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(look).toHaveBeenCalledTimes(1));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: `${PENDING_KEY_PREFIX}x` })); });
    await waitFor(() => expect(look).toHaveBeenCalledTimes(2));
  });

  it('読めないときは、前の答えを変えない', async () => {
    save();
    const view = setup();
    await waitFor(() => expect(view.result.current).toBe('found'));
    look.mockImplementation(() => { throw new Error('storage'); });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => {});
    expect(view.result.current).toBe('found');
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('denied'); });
    view.rerender({ content: 'A', busy: false, payment, sender: SENDER });
    expect(view.result.current).toBe('found');
  });

  it('「無い」の後に別のタブが記録を変えたら、読み終わるまで「無い」と言わない。読めなければそのまま', async () => {
    save();
    look.mockReturnValue(false);
    const view = setup();
    await waitFor(() => expect(view.result.current).toBe('none'));
    look.mockReturnValue(true);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: `${PENDING_KEY_PREFIX}x` })); });
    expect(view.result.current).toBe('reading');
    await waitFor(() => expect(view.result.current).toBe('found'));
    look.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(view.result.current).toBe('none'));
    look.mockImplementation(() => { throw new Error('storage'); });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => {});
    expect(view.result.current).toBe('reading');
    // 読めるようになれば、何もしなくても抜ける。
    look.mockReset().mockReturnValue(false);
    await waitFor(() => expect(view.result.current).toBe('none'), { timeout: 8_000 });
  }, 12_000);

  it('最初に端末の記録を読めなければ「無い」と言わず、読めるようになれば自分で読み直す', async () => {
    save();
    const denied = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('denied'); });
    look.mockImplementation(() => { throw new Error('storage'); });
    const view = setup();
    await act(async () => {});
    expect(view.result.current).toBe('reading');
    denied.mockRestore();
    look.mockReset().mockReturnValue(true);
    await waitFor(() => expect(view.result.current).toBe('found'), { timeout: 8_000 });
  }, 12_000);
});
