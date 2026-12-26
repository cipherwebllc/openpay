import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSiweSession } from '@/hooks/useSiweSession';

const wallet = vi.hoisted(() => ({
  address: '0x52d4901142e2B5680027da5EB47C86CB02a3cA81',
  chainId: 137,
  signMessageAsync: vi.fn(),
}));

vi.mock('wagmi', () => ({
  useAccount: () => ({
    address: wallet.address,
    chainId: wallet.chainId,
  }),
  useSignMessage: () => ({
    signMessageAsync: wallet.signMessageAsync,
  }),
}));

function jsonResponse(ok: boolean, body: unknown, status: number): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: 0,
        retryDelay: 0,
      },
    },
  });
}

function wrapper(client: QueryClient) {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  Wrapper.displayName = 'SiweSessionTestWrapper';
  return Wrapper;
}

describe('useSiweSession', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    fetchSpy.mockReset();
    wallet.signMessageAsync
      .mockReset()
      .mockResolvedValue(`0x${'a'.repeat(130)}`);
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refreshSession は再描画しても同じ参照 (effect の依存に入れても取り直しが続かない)', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address: wallet.address }, 200));
    const { result, rerender } = renderHook(() => useSiweSession(), { wrapper: wrapper(makeClient()) });
    const first = result.current.refreshSession;
    await act(async () => { await first(); });
    rerender();
    expect(result.current.refreshSession).toBe(first);
  });

  it('/me の 503 を null の成功値として cache せず query error にする', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        false,
        { ok: false, error: 'session_storage_unavailable' },
        503,
      ),
    );
    const client = makeClient();

    renderHook(() => useSiweSession(), { wrapper: wrapper(client) });

    await waitFor(() => {
      expect(client.getQueryState(['siwe', 'me'])?.status).toBe('error');
    });
    expect(client.getQueryData(['siwe', 'me'])).toBeUndefined();
    expect(client.getQueryState(['siwe', 'me'])?.error).toEqual(
      new Error('siwe_me_http_503'),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('サインイン成功時に接続 address 別 tip-messages cache を invalidate する', async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonResponse(true, { ok: true, address: null }, 200))
      .mockResolvedValueOnce(jsonResponse(true, { nonce: '12345678' }, 200))
      .mockResolvedValueOnce(jsonResponse(true, { ok: true }, 200))
      .mockResolvedValue(
        jsonResponse(true, { ok: true, address: wallet.address }, 200),
      );
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useSiweSession(), {
      wrapper: wrapper(client),
    });
    await waitFor(() =>
      expect(client.getQueryState(['siwe', 'me'])?.status).toBe('success'),
    );

    await act(async () => {
      await result.current.signIn('OpenPay test sign-in');
    });

    expect(fetchSpy).toHaveBeenCalledWith('/api/auth/siwe/nonce', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['tip-messages'],
    });
  });

  it.each([403, 415, 503, 'network'] as const)('surfaces logout failure %s without successful invalidation or clearing the cached session', async (failure) => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(true, { ok: true, address: wallet.address }, 200));
    if (failure === 'network') fetchSpy.mockRejectedValueOnce(new Error('offline'));
    else fetchSpy.mockResolvedValueOnce(jsonResponse(false, { error: 'session_revoke_failed' }, failure));
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current.isSignedIn).toBe(true));
    const message = failure === 'network' ? 'offline' : `siwe_logout_http_${failure}`;
    await act(async () => { await expect(result.current.signOut()).rejects.toThrow(message); });
    await waitFor(() => expect(result.current.signOutError?.message).toBe(message));
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(result.current.isSignedIn).toBe(true);
    expect(client.getQueryData(['siwe', 'me'])).toEqual({ ok: true, address: wallet.address });
  });

  it('画像: imageUpload は今の取得が成功していて、セッションが接続中の wallet と一致するときだけ true', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(true, { ok: true, address: wallet.address, imageUpload: true, imageUploadSignIn: true }, 200),
    );
    const client = makeClient();
    const { result, rerender } = renderHook(() => useSiweSession(), { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current.imageUpload).toBe(true));
    expect(result.current.imageUploadSignIn).toBe(true);

    // 別の wallet に切り替えた (セッションは前の wallet のまま) → 前の true を使わない。
    const original = wallet.address;
    wallet.address = '0x2222222222222222222222222222222222222222';
    rerender();
    expect(result.current.isSignedIn).toBe(false);
    expect(result.current.imageUpload).toBe(false);
    expect(result.current.imageUploadSignIn).toBe(true);
    wallet.address = original;
    rerender();
    expect(result.current.imageUpload).toBe(true);

    // 取り直しが失敗した (503) → cache に前の値が残っていても false。
    fetchSpy.mockResolvedValue(jsonResponse(false, { ok: false, error: 'session_storage_unavailable' }, 503));
    await act(async () => {
      await client.refetchQueries({ queryKey: ['siwe', 'me'] });
    });
    await waitFor(() => expect(client.getQueryState(['siwe', 'me'])?.status).toBe('error'));
    expect(result.current.imageUpload).toBe(false);
    expect(result.current.imageUploadSignIn).toBe(false);
  });

  it('refreshSession は /me を取り直す (画面の API が本人の違い・権限の喪失を返したとき)', async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonResponse(true, { ok: true, address: wallet.address, imageUpload: true, imageUploadSignIn: true }, 200))
      .mockResolvedValue(jsonResponse(true, { ok: true, address: '0x2222222222222222222222222222222222222222', imageUploadSignIn: true }, 200));
    const client = makeClient();
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current.imageUpload).toBe(true));
    act(() => {
      result.current.refreshSession();
    });
    await waitFor(() => expect(result.current.isSignedIn).toBe(false));
    expect(result.current.imageUpload).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('recheckSession は進行中の /me を取り消さずに待つ (繰り返し呼んでも終わる)', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(true, { ok: true, address: wallet.address }, 200));
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(makeClient()) });
    await waitFor(() => expect(result.current.isSignedIn).toBe(true));
    let answer: (response: Response) => void = () => {};
    fetchSpy.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    act(() => { void result.current.recheckSession(); });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    act(() => { void result.current.recheckSession(); void result.current.recheckSession(); });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await act(async () => { answer(jsonResponse(true, { ok: true, address: '0x2222222222222222222222222222222222222222' }, 200)); });
    await waitFor(() => expect(result.current.isSignedIn).toBe(false));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('画像: server が送らない (段階 off) ときはどれも false', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address: wallet.address }, 200));
    const client = makeClient();
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current.isSignedIn).toBe(true));
    expect(result.current.imageUpload).toBe(false);
    expect(result.current.imageUploadSignIn).toBe(false);
    expect(result.current.imageUploadOpen).toBe(false);
  });

  it('画像: imageUploadOpen (段階 all) は今の取得が成功しているときだけ true (サインインの前でも)', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address: null, imageUploadSignIn: true, imageUploadOpen: true }, 200));
    const client = makeClient();
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current.imageUploadOpen).toBe(true));
    expect(result.current.isSignedIn).toBe(false);
    fetchSpy.mockResolvedValue(jsonResponse(false, { ok: false, error: 'session_storage_unavailable' }, 503));
    await act(async () => {
      await client.refetchQueries({ queryKey: ['siwe', 'me'] });
    });
    await waitFor(() => expect(client.getQueryState(['siwe', 'me'])?.status).toBe('error'));
    expect(result.current.imageUploadOpen).toBe(false);
  });

  it('サインアウト成功時にも tip-messages cache を invalidate する', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        jsonResponse(true, { ok: true, address: wallet.address }, 200),
      )
      .mockResolvedValueOnce(jsonResponse(true, { ok: true }, 200))
      .mockResolvedValue(
        jsonResponse(true, { ok: true, address: null }, 200),
      );
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useSiweSession(), {
      wrapper: wrapper(client),
    });
    await waitFor(() => expect(result.current.isSignedIn).toBe(true));

    await act(async () => {
      await result.current.signOut();
    });

    expect(fetchSpy).toHaveBeenCalledWith('/api/auth/siwe/logout', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['tip-messages'],
    });
  });

  it('サインアウトの直後に、応援メッセージを取り直さない (その 401 で、進行中の /me を取り消さない)', async () => {
    let meCalls = 0;
    const reads: string[] = [];
    fetchSpy.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/auth/siwe/me') {
        meCalls += 1;
        return jsonResponse(true, { ok: true, address: meCalls === 1 ? wallet.address : null }, 200);
      }
      if (url === '/api/auth/siwe/logout') return jsonResponse(true, { ok: true }, 200);
      reads.push(url);
      return jsonResponse(true, { ok: true }, 200);
    });
    const { result } = renderHook(() => {
      const session = useSiweSession();
      useQuery({ queryKey: ['tip-messages', wallet.address], queryFn: async () => (await fetch('/tip-messages')).status, enabled: session.isSignedIn });
      return session;
    }, { wrapper: wrapper(makeClient()) });
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => { await result.current.signOut(); });
    await waitFor(() => expect(result.current.isSignedIn).toBe(false));
    expect(reads).toHaveLength(1);
    expect(meCalls).toBe(2);
  });

  it('サインアウトしたら、送ってある応援メッセージの取得を取り消す', async () => {
    fetchSpy.mockImplementation(async (input) => jsonResponse(true, { ok: true, address: String(input).endsWith('/me') ? wallet.address : null }, 200));
    let aborted = false;
    const { result } = renderHook(() => {
      const session = useSiweSession();
      useQuery({ queryKey: ['tip-messages', wallet.address], queryFn: ({ signal }) => new Promise<never>(() => { signal.addEventListener('abort', () => { aborted = true; }); }), enabled: session.isSignedIn });
      return session;
    }, { wrapper: wrapper(makeClient()) });
    await waitFor(() => expect(result.current.isSignedIn).toBe(true));
    expect(aborted).toBe(false);
    await act(async () => { await result.current.signOut(); });
    expect(aborted).toBe(true);
  });

  it('サインアウトの前から取り直していた /me が後で届いても、サインイン中に戻さない', async () => {
    let answerOld: (response: Response) => void = () => {};
    let meCalls = 0;
    fetchSpy.mockImplementation(async (input) => {
      if (String(input) !== '/api/auth/siwe/me') return jsonResponse(true, { ok: true }, 200);
      meCalls += 1;
      if (meCalls === 2) return new Promise<Response>((resolve) => { answerOld = resolve; });
      return meCalls === 1 ? jsonResponse(true, { ok: true, address: wallet.address }, 200) : jsonResponse(false, {}, 503);
    });
    const client = makeClient();
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current.isSignedIn).toBe(true));
    void result.current.refreshSession();
    await waitFor(() => expect(meCalls).toBe(2));
    await act(async () => { await result.current.signOut(); });
    await act(async () => {
      answerOld(jsonResponse(true, { ok: true, address: wallet.address }, 200));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(client.getQueryState(['siwe', 'me'])?.status).toBe('error'));
    expect(result.current.isSignedIn).toBe(false);
  });

  it('最初の /me の応答を待つ間にサインアウトしても、後で届いた応答でサインイン中にしない', async () => {
    let answerFirst: (response: Response) => void = () => {};
    let meCalls = 0;
    fetchSpy.mockImplementation(async (input) => {
      if (String(input) !== '/api/auth/siwe/me') return jsonResponse(true, { ok: true }, 200);
      meCalls += 1;
      if (meCalls === 1) return new Promise<Response>((resolve) => { answerFirst = resolve; });
      return jsonResponse(true, { ok: true, address: null }, 200);
    });
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(makeClient()) });
    await waitFor(() => expect(meCalls).toBe(1));
    await act(async () => { await result.current.signOut(); });
    await act(async () => {
      answerFirst(jsonResponse(true, { ok: true, address: wallet.address }, 200));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(result.current.signInCheck).toBe('settled'));
    expect(result.current.isSignedIn).toBe(false);
  });

  it('サインアウトしたら、読んであった応援メッセージを手元に残さない', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address: null }, 200));
    const client = new QueryClient();
    client.setQueryData(['tip-messages', wallet.address], [{ message: 'secret' }]);
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(client) });
    await act(async () => { await result.current.signOut(); });
    expect(client.getQueryData(['tip-messages', wallet.address])).toBeUndefined();
  });

  it('サインアウトできたら、続く /me の取り直しに失敗しても、未サインインのままにする', async () => {
    let signedOut = false;
    fetchSpy.mockImplementation(async (input) => {
      if (String(input) === '/api/auth/siwe/logout') { signedOut = true; return jsonResponse(true, { ok: true }, 200); }
      return signedOut ? jsonResponse(false, {}, 503) : jsonResponse(true, { ok: true, address: wallet.address, imageUpload: true, imageUploadSignIn: true }, 200);
    });
    const client = makeClient();
    const { result } = renderHook(() => useSiweSession(), { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current.isSignedIn).toBe(true));
    await act(async () => { await result.current.signOut(); });
    await waitFor(() => expect(client.getQueryState(['siwe', 'me'])?.status).toBe('error'));
    expect(result.current.isSignedIn).toBe(false);
    expect(result.current.sessionAddress).toBeNull();
    expect(result.current.imageUpload).toBe(false);
  });
});
