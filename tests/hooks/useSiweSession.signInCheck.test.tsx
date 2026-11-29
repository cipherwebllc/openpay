// useSiweSession の signInCheck (isSignedIn の判定がどこまで決まったか) を検証する。
// isSignedIn は /me の取得とウォレットの復元が終わるまで false なので、false だけでは「未サインイン」と
// 「まだ決まっていない」を区別できない。店員用リンクのトークンは、未サインインが確定するまで保存しない。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSiweSession } from '@/hooks/useSiweSession';

const OWNER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const OTHER = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const wallet = vi.hoisted(() => ({
  address: undefined as string | undefined,
  status: 'disconnected' as 'connected' | 'connecting' | 'reconnecting' | 'disconnected',
}));

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: wallet.address, chainId: 137, status: wallet.status }),
  useSignMessage: () => ({ signMessageAsync: vi.fn() }),
}));

function jsonResponse(ok: boolean, body: unknown, status: number): Response {
  return { ok, status, json: async () => body } as Response;
}

function render() {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retryDelay: 0 } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  Wrapper.displayName = 'SignInCheckTestWrapper';
  return renderHook(() => useSiweSession(), { wrapper: Wrapper });
}

describe('useSiweSession: signInCheck', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    fetchSpy.mockReset();
    wallet.address = undefined;
    wallet.status = 'disconnected';
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('/me を取るまでは resolving (isSignedIn は false だが、まだ決まっていない)', async () => {
    let resolveMe: (response: Response) => void = () => {};
    fetchSpy.mockReturnValue(new Promise<Response>((resolve) => (resolveMe = resolve)));
    const { result } = render();
    expect(result.current.isSignedIn).toBe(false);
    expect(result.current.signInCheck).toBe('resolving');

    resolveMe(jsonResponse(true, { ok: true, address: null }, 200));
    await waitFor(() => expect(result.current.signInCheck).toBe('settled'));
    expect(result.current.isSignedIn).toBe(false);
  });

  it('セッションなし: ウォレットの復元の途中でも settled (未サインインで決まり・待つのは /me の 1 往復だけ)', async () => {
    wallet.status = 'reconnecting';
    fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address: null }, 200));
    const { result } = render();
    await waitFor(() => expect(result.current.signInCheck).toBe('settled'));
    expect(result.current.isSignedIn).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each(['connecting', 'reconnecting'] as const)(
    'セッションあり + ウォレットが %s: resolving (復元が終わるとサインイン済みになりうる)',
    async (status) => {
      wallet.status = status;
      fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address: OWNER }, 200));
      const { result, rerender } = render();
      await waitFor(() => expect(result.current.sessionAddress).toBe(OWNER));
      expect(result.current.isSignedIn).toBe(false);
      expect(result.current.signInCheck).toBe('resolving');

      // 復元が終わって同じアドレスで接続 → サインイン済みで決まり。
      wallet.status = 'connected';
      wallet.address = OWNER;
      rerender();
      expect(result.current.isSignedIn).toBe(true);
      expect(result.current.signInCheck).toBe('settled');
    },
  );

  it('セッションあり + ウォレットの復元が終わって未接続: settled (未サインインで決まり)', async () => {
    wallet.status = 'disconnected';
    fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address: OWNER }, 200));
    const { result } = render();
    await waitFor(() => expect(result.current.sessionAddress).toBe(OWNER));
    expect(result.current.isSignedIn).toBe(false);
    expect(result.current.signInCheck).toBe('settled');
  });

  it('セッションあり + 別のアドレスで接続済み: settled (未サインインで決まり・mismatch)', async () => {
    wallet.status = 'connected';
    wallet.address = OTHER;
    fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address: OWNER }, 200));
    const { result } = render();
    await waitFor(() => expect(result.current.sessionAddress).toBe(OWNER));
    expect(result.current.isSignedIn).toBe(false);
    expect(result.current.mismatch).toBe(true);
    expect(result.current.signInCheck).toBe('settled');
  });

  it('/me を取れない: failed (セッションの有無が分からない = 未サインインとは決めない)', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(false, { ok: false, error: 'session_storage_unavailable' }, 503),
    );
    const { result } = render();
    await waitFor(() => expect(result.current.signInCheck).toBe('failed'));
    expect(result.current.isSignedIn).toBe(false);
  });
});
