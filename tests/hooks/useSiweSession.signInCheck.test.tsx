// useSiweSession の signInCheck / signInLastKnown (isSignedIn の判定がどこまで決まったか) を検証する。
// isSignedIn は /me の取得とウォレットの復元が終わるまで false なので、false だけでは「未サインイン」と
// 「まだ決まっていない」を区別できない。店員用リンクのトークンは、未サインインが確定するまで保存しない。
//  - signInCheck: いまの取得まで含めた判定 (保存の判定)。cache に前の結果があっても、/me を取得中は
//    resolving、最後の取得が失敗なら failed。
//  - signInLastKnown: 最後に取れた /me (cache) で見た判定 (表示用)。取り直しの間も前の結果のまま。
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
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

// cached: 前に取れた /me の結果 (60 秒より古い = マウントで取り直される)。
function render(cached?: { address: string | null }) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retryDelay: 0 } } });
  if (cached) {
    client.setQueryData(
      ['siwe', 'me'],
      { address: cached.address, imageUpload: false, imageUploadSignIn: false, imageUploadOpen: false },
      { updatedAt: Date.now() - 120_000 },
    );
  }
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  Wrapper.displayName = 'SignInCheckTestWrapper';
  // 描画ごとの (signInCheck, isSignedIn)。「一度も〜にならない」を確かめるために全部の描画を残す。
  const renders: Array<[string, boolean]> = [];
  const view = renderHook(
    () => {
      const session = useSiweSession();
      renders.push([session.signInCheck, session.isSignedIn]);
      return session;
    },
    { wrapper: Wrapper },
  );
  return { ...view, renders };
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
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
  });

  it('/me を取るまでは resolving (isSignedIn は false だが、まだ決まっていない)', async () => {
    let resolveMe: (response: Response) => void = () => {};
    fetchSpy.mockReturnValue(new Promise<Response>((resolve) => (resolveMe = resolve)));
    const { result } = render();
    expect(result.current.isSignedIn).toBe(false);
    expect(result.current.signInCheck).toBe('resolving');
    expect(result.current.signInLastKnown).toBe('resolving');

    resolveMe(jsonResponse(true, { ok: true, address: null }, 200));
    await waitFor(() => expect(result.current.signInCheck).toBe('settled'));
    expect(result.current.signInLastKnown).toBe('settled');
    expect(result.current.isSignedIn).toBe(false);
  });

  // cache に前回の「セッションなし」がある状態での /me の取り直し。
  describe('cache はセッションなし + /me を取り直す', () => {
    function pendingMe() {
      let resolveMe: (response: Response) => void = () => {};
      fetchSpy.mockReturnValueOnce(new Promise<Response>((resolve) => (resolveMe = resolve)));
      return (response: Response) => resolveMe(response);
    }

    it('取り直しの間: signInCheck は resolving (cache を信じない)・signInLastKnown は settled のまま', async () => {
      const resolveMe = pendingMe();
      const { result } = render({ address: null });
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      expect(result.current.signInCheck).toBe('resolving');
      expect(result.current.signInLastKnown).toBe('settled');
      expect(result.current.isSignedIn).toBe(false);

      resolveMe(jsonResponse(true, { ok: true, address: null }, 200));
      await waitFor(() => expect(result.current.signInCheck).toBe('settled'));
      expect(result.current.isSignedIn).toBe(false);
    });

    it('取り直しが接続中のウォレットのアドレスを返す: 途中で settled にならず、サインイン済みで決まる', async () => {
      wallet.status = 'connected';
      wallet.address = OWNER;
      const resolveMe = pendingMe();
      const { result, renders } = render({ address: null });
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      expect(result.current.signInCheck).toBe('resolving');

      resolveMe(jsonResponse(true, { ok: true, address: OWNER }, 200));
      await waitFor(() => expect(result.current.isSignedIn).toBe(true));
      expect(result.current.signInCheck).toBe('settled');
      // 「未サインインが確定」(settled かつ !isSignedIn) の描画が一度も無い。
      expect(renders.filter(([check, signedIn]) => check === 'settled' && !signedIn)).toEqual([]);
    });

    // 通信断の間、react-query は取得を始めずに一時停止する (fetchStatus が paused・isFetching も isError も false)。
    it.each([
      ['本人のアドレス', OWNER, true],
      ['null', null, false],
    ] as const)(
      '通信断で取り直しが一時停止の間: signInCheck は resolving → 通信が戻って %s が返る',
      async (_name, address, signedIn) => {
        wallet.status = 'connected';
        wallet.address = OWNER;
        fetchSpy.mockResolvedValue(jsonResponse(true, { ok: true, address }, 200));
        onlineManager.setOnline(false);
        const { result, renders } = render({ address: null });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(result.current.signInCheck).toBe('resolving');
        expect(result.current.signInLastKnown).toBe('settled');
        expect(result.current.isSignedIn).toBe(false);

        act(() => onlineManager.setOnline(true));
        await waitFor(() => expect(result.current.signInCheck).toBe('settled'));
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(result.current.isSignedIn).toBe(signedIn);
        if (signedIn) {
          // 「未サインインが確定」(settled かつ !isSignedIn) の描画が一度も無い。
          expect(renders.filter(([check, isIn]) => check === 'settled' && !isIn)).toEqual([]);
        }
      },
    );

    it('取り直しが 503: signInCheck は failed (cache があっても)・signInLastKnown は settled のまま', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse(false, { ok: false, error: 'session_storage_unavailable' }, 503),
      );
      const { result } = render({ address: null });
      await waitFor(() => expect(result.current.signInCheck).toBe('failed'));
      expect(result.current.signInLastKnown).toBe('settled');
      expect(result.current.isSignedIn).toBe(false);
    });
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
    expect(result.current.signInLastKnown).toBe('failed');
    expect(result.current.isSignedIn).toBe(false);
  });
});
