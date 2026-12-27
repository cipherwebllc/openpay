// 店員用リンクの取り込みを、本物の useSiweSession (react-query の /me) とつないで通す。
// /me の cache に前回の「セッションなし」が残っていても、/me を取り直している間と取り直しが失敗した後は
// URL のトークンを保存しないこと、取り直しの間に表示中のカードが消えないことを確かめる。
// feed は「渡されたトークンごとの結果」を返す mock (どのお店を読んでいるかを区別する)。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import type { StoredOrder } from '@/lib/orderRelay';

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      enableOrderToken: true,
      enablePreorderTime: false,
      enableOrderPickup: false,
      enableOrderCall: false,
    },
  };
});

const tokenHold = vi.hoisted(() => ({ stored: null as string | null }));
vi.mock('@/lib/orderTokenClient', () => ({
  getStoredOrderToken: () => tokenHold.stored,
  setStoredOrderToken: (token: string) => {
    tokenHold.stored = token;
  },
  clearStoredOrderToken: () => {
    tokenHold.stored = null;
  },
}));

// useSiweSession は本物。wagmi の接続の状態だけ差し替える。
const wallet = vi.hoisted(() => ({
  address: undefined as string | undefined,
  status: 'disconnected' as 'connected' | 'connecting' | 'reconnecting' | 'disconnected',
}));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: wallet.address, chainId: 137, status: wallet.status }),
  useSignMessage: () => ({ signMessageAsync: vi.fn() }),
}));

const feedHold = vi.hoisted(() => ({
  byToken: {} as Record<string, StoredOrder[]>,
  tokens: new Set<string>(),
}));
vi.mock('@/hooks/useOrderFeed', () => ({
  useOrderFeed: (_addr: unknown, _signed: unknown, _ms: unknown, token: string | null | undefined) => {
    if (token) feedHold.tokens.add(token);
    return {
      feed: {
        data: feedHold.byToken[token ?? 'siwe'],
        isLoading: false, isPending: false,
        isError: false,
        error: null,
        failureReason: null,
        refetch: vi.fn(),
      },
      update: { mutate: vi.fn(), isPending: false, isError: false },
    };
  },
}));
vi.mock('@/hooks/useOrderCalls', () => ({
  useOrderCalls: () => ({
    calls: { data: [], isError: false, error: null, failureReason: null, isLoading: false, isPending: false, refetch: vi.fn() },
    resolve: { mutate: vi.fn(), isPending: false, isError: false },
  }),
}));
vi.mock('@/lib/successChime', () => ({
  playNewOrderChime: vi.fn(),
  unlockChimeAudio: vi.fn(),
}));
vi.mock('@/lib/soundPref', () => ({
  isOrderAlertSoundEnabled: () => false,
  setOrderAlertSoundEnabled: vi.fn(),
}));

import { OrderFulfillmentBoard } from '@/components/OrderFulfillmentBoard';
import { OrderPickupMonitor } from '@/components/OrderPickupMonitor';

const OWNER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const STORED = 's'.repeat(43);
const LINK = 'n'.repeat(43);
const PROMPT = 'この端末には、別の店員用リンクが保存されています。いま開いたリンクのお店に切り替えますか？';
const ME_KEY = ['siwe', 'me'];

function order(orderId: string, name: string): StoredOrder {
  return {
    orderId,
    items: [{ name, qty: 1, price: '500' }],
    table: 'T1',
    amount: '500000000000000000000',
    txHash: `0x${orderId.toLowerCase().padEnd(64, 'a')}`,
    chainId: 137,
    from: '',
    ts: Date.now(),
    fulfilled: false,
  };
}
const STORED_ORDER = order('STORE1', '牛丼');
const LINK_ORDER = order('LINK01', 'カレー');
const OWNER_ORDER = order('OWNER1', 'うどん');

function jsonResponse(ok: boolean, body: unknown, status: number): Response {
  return { ok, status, json: async () => body } as Response;
}

const itemShown = (o: StoredOrder) =>
  screen.queryByRole('button', { name: new RegExp(o.items[0].name) }) !== null;
const SCREENS = [
  {
    name: '厨房ボード',
    element: (initialToken?: string) => (
      <OrderFulfillmentBoard mode="kitchen" initialToken={initialToken} />
    ),
    shown: itemShown,
  },
  {
    name: '呼出モニター',
    element: (initialToken?: string) => <OrderPickupMonitor initialToken={initialToken} />,
    shown: (o: StoredOrder) => screen.queryByText(o.orderId) !== null,
  },
];

describe.each(SCREENS)('店員用リンクの取り込みと /me の取り直し: $name', ({ element, shown }) => {
  const fetchSpy = vi.fn();
  let client: QueryClient;
  // 取り直しの /me の応答を、テストが決めるまで止めておく。
  let resolveMe: (response: Response) => void;

  beforeEach(() => {
    tokenHold.stored = null;
    wallet.address = undefined;
    wallet.status = 'disconnected';
    feedHold.byToken = { [STORED]: [STORED_ORDER], [LINK]: [LINK_ORDER], siwe: [OWNER_ORDER] };
    feedHold.tokens = new Set();
    resolveMe = () => {};
    fetchSpy.mockReset();
    fetchSpy.mockImplementation(
      () => new Promise<Response>((resolve) => (resolveMe = resolve)),
    );
    vi.stubGlobal('fetch', fetchSpy);
    client = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retryDelay: 0 } } });
    window.history.replaceState(null, '', `/ja/orders/kitchen?t=${LINK}`);
  });

  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
  });

  // 前に取れた「セッションなし」を cache に置く。stale = マウントで取り直される。
  function cacheNoSession(stale: boolean) {
    client.setQueryData(
      ME_KEY,
      { address: null, imageUpload: false, imageUploadSignIn: false, imageUploadOpen: false },
      { updatedAt: stale ? Date.now() - 120_000 : Date.now() },
    );
  }

  function render(initialToken?: string) {
    return renderWithIntl(
      <QueryClientProvider client={client}>{element(initialToken)}</QueryClientProvider>,
    );
  }

  async function answerMe(response: Response) {
    await act(async () => {
      resolveMe(response);
    });
  }

  it('cache はセッションなし・/me を取り直し中: 保存しない → 取り直しがアドレスを返す: 保存しないまま (サインイン済み)', async () => {
    cacheNoSession(true);
    wallet.status = 'connected';
    wallet.address = OWNER; // 接続中のウォレット (cache は古く、いまは別のタブでサインイン済み)
    render(LINK);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(screen.getByText('読み込み中…')).toBeInTheDocument();
    expect(window.location.search).toBe('');

    await answerMe(jsonResponse(true, { ok: true, address: OWNER }, 200));
    await waitFor(() => expect(shown(OWNER_ORDER)).toBe(true));
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
  });

  it('cache はセッションなし・/me を取り直し中: 保存しない → 取り直しも null: 保存する', async () => {
    cacheNoSession(true);
    render(LINK);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);

    await answerMe(jsonResponse(true, { ok: true, address: null }, 200));
    await waitFor(() => expect(tokenHold.stored).toBe(LINK));
    expect(shown(LINK_ORDER)).toBe(true);
  });

  // 通信断の間、/me の取り直しは始まらずに一時停止する (isFetching も isError も false)。その間も、
  // 前回の「セッションなし」の cache を根拠に保存しない。
  it('cache はセッションなし・通信断で /me の取り直しが一時停止: 保存しない → 通信が戻って本人のアドレス: 保存しないまま', async () => {
    cacheNoSession(true);
    wallet.status = 'connected';
    wallet.address = OWNER;
    fetchSpy.mockImplementation(async () => jsonResponse(true, { ok: true, address: OWNER }, 200));
    onlineManager.setOnline(false);
    render(LINK);
    expect(client.getQueryState(ME_KEY)?.fetchStatus).toBe('paused');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(screen.getByText('読み込み中…')).toBeInTheDocument();

    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(shown(OWNER_ORDER)).toBe(true));
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
  });

  it('cache はセッションなし・通信断で /me の取り直しが一時停止: 保存しない → 通信が戻って null: 保存する', async () => {
    cacheNoSession(true);
    fetchSpy.mockImplementation(async () => jsonResponse(true, { ok: true, address: null }, 200));
    onlineManager.setOnline(false);
    render(LINK);
    expect(client.getQueryState(ME_KEY)?.fetchStatus).toBe('paused');
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);

    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(tokenHold.stored).toBe(LINK));
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('cache はセッションなし・/me の取り直しが 503: 保存しない', async () => {
    cacheNoSession(true);
    fetchSpy.mockImplementation(async () =>
      jsonResponse(false, { ok: false, error: 'session_storage_unavailable' }, 503),
    );
    render(LINK);
    await waitFor(() => expect(client.getQueryState(ME_KEY)?.status).toBe('error'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'サインイン' })).toBeInTheDocument(),
    );
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
  });

  it('cache なしの初めての端末: /me の 1 往復だけ待って保存する', async () => {
    render(LINK);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(tokenHold.stored).toBeNull();
    expect(screen.getByText('読み込み中…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'サインイン' })).toBeNull();

    await answerMe(jsonResponse(true, { ok: true, address: null }, 200));
    await waitFor(() => expect(tokenHold.stored).toBe(LINK));
    expect(shown(LINK_ORDER)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('カードの表示中に /me を取り直しても、カードは出たまま (読み込みの表示に替わらない)', async () => {
    cacheNoSession(false); // 新しい cache = マウントでは取り直さない
    tokenHold.stored = STORED;
    render(LINK);
    expect(screen.getByText(PROMPT)).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 取り直しが始まる (invalidate)。応答はまだ返さない。
    act(() => {
      void client.invalidateQueries({ queryKey: ME_KEY });
    });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(client.getQueryState(ME_KEY)?.fetchStatus).toBe('fetching');
    expect(screen.getByText(PROMPT)).toBeInTheDocument();
    expect(screen.queryByText('読み込み中…')).toBeNull();
    expect(tokenHold.stored).toBe(STORED);

    await answerMe(jsonResponse(true, { ok: true, address: null }, 200));
    await waitFor(() => expect(client.getQueryState(ME_KEY)?.fetchStatus).toBe('idle'));
    expect(screen.getByText(PROMPT)).toBeInTheDocument();
    expect(tokenHold.stored).toBe(STORED);
    expect(shown(STORED_ORDER)).toBe(false);
  });

  it('一覧の表示中に /me を取り直しても、一覧は出たまま', async () => {
    cacheNoSession(false);
    tokenHold.stored = STORED;
    window.history.replaceState(null, '', '/ja/orders/kitchen');
    render();
    expect(shown(STORED_ORDER)).toBe(true);

    act(() => {
      void client.invalidateQueries({ queryKey: ME_KEY });
    });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(shown(STORED_ORDER)).toBe(true);
    expect(screen.queryByText('読み込み中…')).toBeNull();

    await answerMe(jsonResponse(true, { ok: true, address: null }, 200));
    expect(shown(STORED_ORDER)).toBe(true);
  });
});
