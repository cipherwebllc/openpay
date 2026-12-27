// 店主 (SIWE) として読む受注・呼び出しの hook: 画面が見ている本人を付けて呼び、401 ならサインインの状態を取り直す。
// 店員用リンクのトークンで読むときは、どちらもしない (トークンの失効は hooks/useOrderStaffToken が扱う)。実 react-query で通す。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import type { ReactNode } from 'react';

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, enableOrderCall: true } };
});

import { useOrderFeed } from '@/hooks/useOrderFeed';
import { useOrderCalls } from '@/hooks/useOrderCalls';

const OWNER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const OTHER = `0x${'1'.repeat(40)}`;
const TOKEN = 'a'.repeat(43);
const status = { get: 200, post: 200 };
const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
  const code = init?.method === 'POST' ? status.post : status.get;
  const body = code === 200 ? { ok: true, orders: [], calls: [] } : { ok: false, error: code !== 401 ? 'kv_error' : new Headers(init?.headers).has('x-order-token') ? 'invalid_token' : 'session_mismatch' };
  return new Response(JSON.stringify(body), { status: code });
});
const onSessionLost = vi.fn();

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });

function mount(kind: '受注' | '呼び出し', token: string | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 1, gcTime: 0 } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return renderHook(({ owner }: { owner: string }) => {
    const session = owner; // 店員用リンクのときも、cookie に残った本人は渡る (isSignedIn は false)
    const feed = useOrderFeed(session, kind === '受注' && !token, 999_999, kind === '受注' ? token : null, onSessionLost);
    const calls = useOrderCalls(session, kind === '呼び出し' && !token, 999_999, kind === '呼び出し' ? token : null, onSessionLost);
    void [feed.feed.isError, calls.calls.isError]; // 画面と同じく描画の中で読む (読んだ欄の変化だけが描き直しになる)
    return kind === '受注'
      ? { query: feed.feed, failed: feed.update.isError, write: () => feed.update.mutate({ txHash: `0x${'a'.repeat(64)}`, orderId: 'A1', ts: 1, op: { kind: 'fulfill', value: true } }) }
      : { query: calls.calls, failed: calls.resolve.isError, failedId: calls.failedId, sent: calls.resolve.isSuccess, write: () => calls.resolve.mutate('call-1') };
  }, { wrapper, initialProps: { owner: OWNER } });
}

beforeEach(() => {
  status.get = 200;
  status.post = 200;
  fetchSpy.mockClear();
  onSessionLost.mockClear();
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => vi.unstubAllGlobals());

describe.each(['受注', '呼び出し'] as const)('%s', (kind) => {
  it('店主: 取得にも操作にも、画面が見ている本人を付ける', async () => {
    const { result } = mount(kind, null);
    await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
    act(() => result.current.write());
    await waitFor(() => expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    for (const [, init] of fetchSpy.mock.calls) expect(init?.headers).toMatchObject({ 'x-openpay-wallet': OWNER });
    expect(onSessionLost).not.toHaveBeenCalled();
  });

  it('店主: 取得の 401 は、やり直さずにサインインの状態を取り直す', async () => {
    status.get = 401;
    const { result } = mount(kind, null);
    await waitFor(() => expect(result.current.query.isError).toBe(true));
    await settle();
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(onSessionLost).toHaveBeenCalledOnce();
  });

  it('店主: 操作の 401 でも、サインインの状態を取り直す', async () => {
    status.post = 401;
    const { result } = mount(kind, null);
    await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
    act(() => result.current.write());
    await waitFor(() => expect(onSessionLost).toHaveBeenCalledOnce());
  });

  it('店主: 操作の失敗を、替わった後の本人に持ち越さない', async () => {
    status.post = 401;
    const { result, rerender } = mount(kind, null);
    await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
    act(() => result.current.write());
    await waitFor(() => expect(result.current.failed).toBe(true));
    rerender({ owner: OTHER });
    await waitFor(() => expect(result.current.failed).toBe(false));
  });

  it('店主: 通信が切れて待つ間に本人が替わっても、押した本人の操作として送る', async () => {
    const { result, rerender } = mount(kind, null);
    await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
    act(() => onlineManager.setOnline(false));
    try {
      act(() => result.current.write());
      await settle();
      rerender({ owner: OTHER });
      await settle();
      expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    } finally {
      act(() => onlineManager.setOnline(true));
    }
    await waitFor(() => expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const post = fetchSpy.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(post?.[1]?.headers).toMatchObject({ 'x-openpay-wallet': OWNER });
  });

  it('店主: 401 以外の失敗は今までどおり 3 回やり直し、サインインの状態は取り直さない', async () => {
    status.get = 503;
    const { result } = mount(kind, null);
    await waitFor(() => expect(result.current.query.isError).toBe(true));
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(onSessionLost).not.toHaveBeenCalled();
  });

  it('店員用リンク: トークンだけを送り、401 でもサインインの状態を取り直さない', async () => {
    status.get = 401;
    status.post = 401;
    const { result } = mount(kind, TOKEN);
    await waitFor(() => expect(result.current.query.isError).toBe(true));
    expect(fetchSpy).toHaveBeenCalledTimes(4); // やり直しは今までどおり
    act(() => result.current.write());
    await waitFor(() => expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    await settle();
    for (const [, init] of fetchSpy.mock.calls) {
      expect(init?.headers).toMatchObject({ 'x-order-token': TOKEN });
      expect(init?.headers).not.toHaveProperty('x-openpay-wallet');
    }
    expect(onSessionLost).not.toHaveBeenCalled();
  });
});

it('店員用リンク: 「対応した」が 401 なら、次の定期取得を待たずに呼び出しを取り直す (失効は取得の 401 で扱う)', async () => {
  status.post = 401;
  const { result } = mount('呼び出し', TOKEN);
  await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
  status.get = 401;
  act(() => result.current.write());
  await waitFor(() => expect(result.current.failed).toBe(true));
  await waitFor(() => expect(result.current.query.isError).toBe(true));
  await settle();
  expect(result.current.failed).toBe(true);
  expect(result.current.query.error).toMatchObject({ message: 'invalid_token', status: 401 });
  expect(onSessionLost).not.toHaveBeenCalled();
});

it('店員用リンク: 取得の途中で「対応した」が 401 になっても、その取得を中断しない', async () => {
  status.post = 401;
  const { result } = mount('呼び出し', TOKEN);
  await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
  const gets = () => fetchSpy.mock.calls.filter(([, init]) => init?.method !== 'POST').length;
  let finish = (_: Response) => {};
  fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  act(() => { void result.current.query.refetch(); });
  await waitFor(() => expect(gets()).toBe(2));
  act(() => result.current.write());
  await waitFor(() => expect(result.current.failed).toBe(true));
  await settle();
  expect(gets()).toBe(2);
  await act(async () => finish(new Response(JSON.stringify({ ok: true, calls: [] }), { status: 200 })));
});

it('呼び出し: 送れなかった id を出すのは失敗した後だけ (送信中・成功の後は出さない)', async () => {
  status.post = 503;
  const { result } = mount('呼び出し', null);
  await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
  act(() => result.current.write());
  await waitFor(() => expect(result.current).toHaveProperty('failedId', 'call-1'));

  let finish = (_: Response) => {};
  fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  act(() => result.current.write());
  await waitFor(() => expect(result.current).toHaveProperty('failedId', undefined));
  await act(async () => finish(new Response(JSON.stringify({ ok: true }), { status: 200 })));
  await waitFor(() => expect(result.current).toHaveProperty('sent', true));
  expect(result.current).toHaveProperty('failedId', undefined);
});
