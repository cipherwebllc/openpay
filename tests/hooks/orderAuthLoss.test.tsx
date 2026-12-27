// サインイン・店員用リンクが切れたら、前回取得した受注と呼び出しを手元から消すこと (本物の取得・再試行・画面の描き直しで確かめる)。
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/env', async (actual) => {
  const m = await actual<typeof import('@/lib/env')>();
  return { ...m, env: { ...m.env, enableOrderCall: true } };
});
import { useOrderCalls } from '@/hooks/useOrderCalls';
import { useOrderFeed } from '@/hooks/useOrderFeed';

afterEach(() => vi.unstubAllGlobals());

const WALLET = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
type Reply = number | Promise<number>;

/** 取得先ごとに、応答の status を順に返す (最後の 1 つは繰り返す)。操作 (POST) は post を返す。 */
function setup(token: string | null) {
  const plan = { feed: [200] as Reply[], calls: [200] as Reply[], post: 200 };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const list = url.includes('calls') ? plan.calls : plan.feed;
    const status = init?.method === 'POST' ? plan.post : await (list.length > 1 ? list.shift()! : list[0]);
    return new Response(JSON.stringify(status === 200 ? { orders: [], calls: [] } : { error: status === 401 ? 'invalid_token' : 'kv_error' }), { status });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 20 } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => {
    const { feed, update } = useOrderFeed(token ? null : WALLET, !token, 1e9, token);
    const { calls, resolve } = useOrderCalls(token ? null : WALLET, !token, 1e9, token);
    // 画面と同じ欄だけを読む (読んでいない欄の変化では描き直されない)。
    return { feed: feed.isRefetchError, calls: calls.isRefetchError, hasFeed: feed.data !== undefined, hasCalls: calls.data !== undefined, update, resolve };
  }, { wrapper });
  const poll = async (feed: Reply[], calls: Reply[]) => {
    Object.assign(plan, { feed, calls });
    await act(async () => { await client.refetchQueries(); });
  };
  const loaded = () => waitFor(() => expect(result.current).toMatchObject({ hasFeed: true, hasCalls: true, feed: false, calls: false }));
  return { result, plan, poll, loaded, client };
}
const kept = { feed: true, calls: true, hasFeed: true, hasCalls: true };
const gone = { feed: false, calls: false, hasFeed: false, hasCalls: false };

it.each([['店員用リンク', 'token-a'], ['店主', null]])('%s: 503 なら前回の一覧を残し、401 なら後で 503 が続いても残さない', async (_, token) => {
  const s = setup(token);
  await s.loaded();
  await s.poll([503], [503]);
  await waitFor(() => expect(s.result.current).toMatchObject(kept));
  await s.poll([401, 503], [503]); // 片方だけが 401 でも、両方を消す
  await waitFor(() => expect(s.result.current).toMatchObject(gone));
  await s.poll([200], [200]);
  await s.loaded();
  await s.poll([503], [401, 503]);
  await waitFor(() => expect(s.result.current).toMatchObject(gone));
  await s.poll([503], [503]);
  expect(s.result.current).toMatchObject(gone);
  await s.poll([200], [200]);
  await s.loaded();
});

it('前回の一覧を出している間に 401 を受けたら、再試行の終わりを待たずに画面から消す', async () => {
  const s = setup('token-b');
  await s.loaded();
  await s.poll([503], [503]);
  await waitFor(() => expect(s.result.current).toMatchObject(kept));
  Object.assign(s.plan, { feed: [401, new Promise<number>(() => {})], calls: [503] });
  act(() => { void s.client.refetchQueries({ queryKey: ['order-feed'] }); });
  await waitFor(() => expect(s.result.current).toMatchObject(gone));
});

it('切れる前に通っていた呼び出しの取得が後から届いても、受注の前回の一覧は戻らない', async () => {
  const s = setup('token-c');
  await s.loaded();
  let arrive!: (status: number) => void;
  Object.assign(s.plan, { feed: [401, 503], calls: [new Promise<number>((r) => { arrive = r; })] });
  let done!: Promise<void>;
  act(() => { done = s.client.refetchQueries(); });
  await waitFor(() => expect(s.result.current.hasFeed).toBe(false));
  await act(async () => { arrive(200); });
  await act(async () => { await done; });
  expect(s.client.getQueryState(['order-feed', 'token-c'])?.error).toMatchObject({ status: 503 }); // 最後の失敗まで見届けた
  expect(s.result.current).toMatchObject({ feed: false, hasFeed: false });
});

it.each(['update', 'resolve'] as const)('操作 (%s) が 401 でも、前回の一覧を消す', async (kind) => {
  const s = setup(`token-${kind}`);
  await s.loaded();
  await s.poll([503], [503]);
  await waitFor(() => expect(s.result.current).toMatchObject(kept));
  s.plan.post = 401;
  act(() => {
    if (kind === 'update') s.result.current.update.mutate({ txHash: '0x1', orderId: 'A1', ts: 1, op: { kind: 'fulfill', value: true } });
    else s.result.current.resolve.mutate('c1');
  });
  await waitFor(() => expect(s.result.current).toMatchObject(gone));
});

it('取得に成功している間の操作が 401 なら、0 件ではなく「取れていない」扱いにする', async () => {
  const s = setup('token-d');
  await s.loaded();
  s.plan.post = 401;
  act(() => s.result.current.update.mutate({ txHash: '0x1', orderId: 'A1', ts: 1, op: { kind: 'fulfill', value: true } }));
  await waitFor(() => expect(s.result.current.hasFeed).toBe(false));
  expect(s.client.getQueryState(['order-feed', 'token-d'])).toMatchObject({ status: 'error', error: { status: 401 } });
});
