// useBillingInvoice の実コードを検証。fetch のみ境界モックし、/api/billing/invoice の応答パース・
// enabled ゲート・エラー伝播を実際に通す。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const siwe = vi.hoisted(() => ({ sessionAddress: '0xA', refreshSession: vi.fn() }));
vi.mock('@/hooks/useSiweSession', () => ({ useSiweSession: () => siwe }));

import { useBillingInvoice } from '@/hooks/useBillingInvoice';

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

const sampleData = {
  ok: true,
  feeCurrent: false,
  expiresAt: null,
  lastPaidPeriod: null,
  bypass: false,
  due: { period: '2026-07', count: 5, volumeWei: '5000', rateBps: 100, feeWei: '50', free: false },
  current: { period: '2026-08', count: 1, volumeWei: '100', rateBps: 100, feeWei: '1', free: false },
};

beforeEach(() => {
  vi.restoreAllMocks();
  siwe.sessionAddress = '0xA';
  siwe.refreshSession.mockReset();
});

describe('useBillingInvoice (実コード)', () => {
  it('enabled=false → fetch しない', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { result } = renderHook(() => useBillingInvoice(false), { wrapper });
    expect(result.current.data).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('成功: /api/billing/invoice を読み data を返す', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(sampleData), { status: 200 }));
    const { result } = renderHook(() => useBillingInvoice(true), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetchSpy).toHaveBeenCalledWith('/api/billing/invoice', { headers: { 'x-openpay-wallet': '0xA' } });
    expect(result.current.data?.due.feeWei).toBe('50');
    expect(result.current.data?.feeCurrent).toBe(false);
  });

  it('別の本人でサインインし直したら、前の本人の請求を出さずに読み直す', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let answer: (response: Response) => void = () => {};
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleData), { status: 200 }))
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { result, rerender } = renderHook(() => useBillingInvoice(true), {
      wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.data?.due.feeWei).toBe('50'));

    siwe.sessionAddress = '0xB';
    rerender();
    expect(result.current.data).toBeUndefined();
    answer(new Response(JSON.stringify({ ...sampleData, due: { ...sampleData.due, feeWei: '7' } }), { status: 200 }));
    await waitFor(() => expect(result.current.data?.due.feeWei).toBe('7'));
  });

  it('請求を出した後の取り直しが 401 でも、請求を残し、サインインの状態を変えない・再試行もしない', async () => {
    const qc = new QueryClient();
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleData), { status: 200 }))
      .mockImplementation(async () => new Response(JSON.stringify({ ok: false, error: 'session_mismatch' }), { status: 401 }));
    const { result } = renderHook(() => useBillingInvoice(true), {
      wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.data?.due.feeWei).toBe('50'));
    expect(result.current.isError).toBe(false);
    await act(() => qc.invalidateQueries({ queryKey: ['billing-invoice'] }));
    await waitFor(() => expect(result.current.isError).toBe(true));
    // 支払いの途中の案内は請求の表示の中にあるので、消さない。
    expect(result.current.data?.due.feeWei).toBe('50');
    expect(siwe.refreshSession).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('初めての取得が 401 なら、再試行せずにサインインの状態を取り直す', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ ok: false, error: 'session_mismatch' }), { status: 401 }));
    const { result } = renderHook(() => useBillingInvoice(true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(siwe.refreshSession).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('エラー応答 (ok:false) → isError・error 伝播', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: 'billing_disabled' }), { status: 404 }),
    );
    const { result } = renderHook(() => useBillingInvoice(true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error).message).toBe('billing_disabled');
  });
});
