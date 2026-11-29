// 店員用リンクの切り替えの確認 (厨房 / ホールのボードと呼出モニター) を実描画で検証する。
// 保存済みのトークンと違う店員用リンク (?t=) を開いたとき、上書きの前に確認のカードを出すこと、
// 保存済みのトークンが無効 (401) なら確認なしで切り替えること、ほかの場合は今までどおりであることを見る。
// useOrderFeed は「渡されたトークンごとの結果」を返す mock (どのお店の feed を読んでいるかを区別する)。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';
import type { StoredOrder } from '@/lib/orderRelay';

const envHold = vi.hoisted(() => ({ enableOrderToken: true }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableOrderToken() {
        return envHold.enableOrderToken;
      },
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

const siwe = vi.hoisted(() => ({
  isSignedIn: false,
  sessionAddress: null as string | null,
}));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: siwe.isSignedIn,
    sessionAddress: siwe.sessionAddress,
    signIn: vi.fn(),
    isSigningIn: false,
    signInError: null,
  }),
}));

type FeedState = {
  data?: StoredOrder[];
  isLoading?: boolean;
  isError?: boolean;
  error?: Error | null;
  failureReason?: Error | null;
};
const SIWE_SCOPE = 'siwe';
const feedHold = vi.hoisted(() => ({
  // トークンごとの feed の結果 (SIWE で読むときは 'siwe')。
  byToken: {} as Record<string, FeedState>,
  // 最後に useOrderFeed に渡された token 引数 (null = SIWE で読む)。
  lastToken: undefined as string | null | undefined,
}));
vi.mock('@/hooks/useOrderFeed', () => ({
  useOrderFeed: (_addr: unknown, _signed: unknown, _ms: unknown, token: string | null | undefined) => {
    feedHold.lastToken = token;
    const state = feedHold.byToken[token ?? 'siwe'] ?? {};
    return {
      feed: {
        data: state.data,
        isLoading: state.isLoading ?? false,
        isError: state.isError ?? false,
        error: state.error ?? null,
        failureReason: state.failureReason ?? null,
        refetch: vi.fn(),
      },
      update: { mutate: vi.fn(), isPending: false, isError: false },
    };
  },
}));
vi.mock('@/hooks/useOrderCalls', () => ({
  useOrderCalls: () => ({
    calls: { data: [], isError: false, error: null, failureReason: null, isLoading: false, refetch: vi.fn() },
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

// 保存済み (いまのお店) と、いま開いたリンク (別のお店) のトークン。
const STORED = 's'.repeat(43);
const LINK = 'n'.repeat(43);
const PROMPT = 'この端末には、別の店員用リンクが保存されています。いま開いたリンクのお店に切り替えますか？';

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

// 3 つの画面で同じ筋書きを通す。shown() = そのお店の受注 (ボードは商品・モニターは受付番号) が見えているか。
const itemShown = (o: StoredOrder) =>
  screen.queryByRole('button', { name: new RegExp(o.items[0].name) }) !== null;
const SCREENS = [
  {
    name: '厨房ボード',
    path: '/ja/orders/kitchen',
    element: (initialToken?: string) => (
      <OrderFulfillmentBoard mode="kitchen" initialToken={initialToken} />
    ),
    shown: itemShown,
  },
  {
    name: 'ホールボード',
    path: '/ja/orders/hall',
    element: (initialToken?: string) => (
      <OrderFulfillmentBoard mode="hall" initialToken={initialToken} />
    ),
    shown: itemShown,
  },
  {
    name: '呼出モニター',
    path: '/ja/orders/pickup',
    element: (initialToken?: string) => <OrderPickupMonitor initialToken={initialToken} />,
    shown: (o: StoredOrder) => screen.queryByText(o.orderId) !== null,
  },
];

const STORED_ORDER = order('STORE1', '牛丼');
const LINK_ORDER = order('LINK01', 'カレー');
const OWNER_ORDER = order('OWNER1', 'うどん');

const card = () => screen.queryByText(PROMPT);

beforeEach(() => {
  envHold.enableOrderToken = true;
  tokenHold.stored = null;
  siwe.isSignedIn = false;
  siwe.sessionAddress = null;
  feedHold.byToken = {
    [STORED]: { data: [STORED_ORDER] },
    [LINK]: { data: [LINK_ORDER] },
    [SIWE_SCOPE]: { data: [OWNER_ORDER] },
  };
  feedHold.lastToken = undefined;
});

describe.each(SCREENS)('店員用リンクの切り替えの確認: $name', ({ path, element, shown }) => {
  const render = (initialToken?: string, locale: 'ja' | 'en' = 'ja') =>
    renderWithIntl(element(initialToken), { locale });
  // 別のお店の店員用リンクを開いた直後の URL。
  const openLink = (token: string) => window.history.replaceState(null, '', `${path}?t=${token}`);

  it('保存済みと違うトークン: 確認のカードが出て、一覧は出ない (保存も読む先も変わらない)', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    render(LINK);
    expect(card()).not.toBeNull();
    expect(screen.getByRole('button', { name: '切り替える' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'いまのお店のまま使う' })).toBeInTheDocument();
    // どちらのお店の受注も出さない。
    expect(shown(STORED_ORDER)).toBe(false);
    expect(shown(LINK_ORDER)).toBe(false);
    // 選ぶまでは保存済みのトークンのまま (URL のトークンで feed を読まない)。
    expect(tokenHold.stored).toBe(STORED);
    expect(feedHold.lastToken).toBe(STORED);
    // 確認待ちでも URL からは外す。
    expect(window.location.search).toBe('');
  });

  it('「切り替える」: URL のトークンを保存して、そのお店の受注を出す', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    render(LINK);
    fireEvent.click(screen.getByRole('button', { name: '切り替える' }));
    expect(tokenHold.stored).toBe(LINK);
    expect(feedHold.lastToken).toBe(LINK);
    expect(card()).toBeNull();
    expect(shown(LINK_ORDER)).toBe(true);
    expect(shown(STORED_ORDER)).toBe(false);
    expect(window.location.search).toBe('');
  });

  it('「いまのお店のまま使う」: 保存は変わらず、いまのお店の受注を出す', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    render(LINK);
    fireEvent.click(screen.getByRole('button', { name: 'いまのお店のまま使う' }));
    expect(tokenHold.stored).toBe(STORED);
    expect(feedHold.lastToken).toBe(STORED);
    expect(card()).toBeNull();
    expect(shown(STORED_ORDER)).toBe(true);
    expect(shown(LINK_ORDER)).toBe(false);
    expect(window.location.search).toBe('');
  });

  it('保存済みが無効 (401): 確認なしで URL のトークンに切り替わる', () => {
    tokenHold.stored = STORED;
    feedHold.byToken[STORED] = { isError: true, error: new Error('invalid_token') };
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(LINK);
    expect(feedHold.lastToken).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
    // 無効なトークンを捨ててサインイン要求へ落ちない (URL のトークンで続く)。
    expect(screen.queryByRole('button', { name: 'サインイン' })).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('保存済みが無効 (再試行の途中の最初の 401): 再試行の終わりを待たずに切り替わる', () => {
    tokenHold.stored = STORED;
    // react-query が再試行している間 (isError はまだ false・failureReason に最初の失敗が入る)。
    feedHold.byToken[STORED] = { isLoading: true, failureReason: new Error('invalid_token') };
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('保存済みが有効かを確かめている間: 読み込みの表示だけ (一覧もカードも出さない)', () => {
    tokenHold.stored = STORED;
    feedHold.byToken[STORED] = { isLoading: true };
    openLink(LINK);
    render(LINK);
    expect(screen.getByText('読み込み中…')).toBeInTheDocument();
    expect(card()).toBeNull();
    expect(shown(STORED_ORDER)).toBe(false);
    expect(shown(LINK_ORDER)).toBe(false);
    expect(tokenHold.stored).toBe(STORED);
  });

  it('確かめる読み取りが一時の障害 (401 以外): 取得できない表示のまま、切り替えも確認もしない', () => {
    tokenHold.stored = STORED;
    feedHold.byToken[STORED] = { isError: true, error: new Error('kv_error') };
    openLink(LINK);
    render(LINK);
    expect(
      screen.getByText('受注を取得できませんでした。時間をおいて再試行してください。'),
    ).toBeInTheDocument();
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(STORED); // 無効と決まっていないので保存は変えない
    expect(feedHold.lastToken).toBe(STORED);
  });

  it('確認のあとで保存済みが無効になった (カードの表示中に 401): 確認なしで切り替わる', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    expect(card()).not.toBeNull();
    feedHold.byToken[STORED] = { isError: true, error: new Error('invalid_token') };
    view.rerender(element(LINK));
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('保存済みなし: 今までどおり確認なしで保存する', () => {
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
    expect(window.location.search).toBe('');
  });

  it('保存済みと同じトークン: 今までどおり確認なし', () => {
    tokenHold.stored = LINK;
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
    expect(window.location.search).toBe('');
  });

  // サインイン中に保存すると、サインアウトした後に確認を通らず URL のお店の注文が出る抜け道になる。
  const signIn = () => {
    siwe.isSignedIn = true;
    siwe.sessionAddress = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
  };
  const signOut = () => {
    siwe.isSignedIn = false;
    siwe.sessionAddress = null;
  };

  it('サインイン済み + 保存済みと違うトークン: 確認を出さず SIWE で読み、保存は変えない', () => {
    signIn();
    tokenHold.stored = STORED;
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(feedHold.lastToken).toBeNull(); // token は使わず SIWE で読む
    expect(shown(OWNER_ORDER)).toBe(true);
    expect(tokenHold.stored).toBe(STORED); // 確認なしに URL のトークンを保存しない
    expect(window.location.search).toBe('');
  });

  it('サインイン済み + 保存済みと違うトークン → 同じ画面でサインアウト: 確認のカードが出る', () => {
    signIn();
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    expect(tokenHold.stored).toBe(STORED);

    signOut();
    view.rerender(element(LINK));
    expect(card()).not.toBeNull();
    expect(feedHold.lastToken).toBe(STORED); // 選ぶまでは保存済みのお店のまま
    expect(tokenHold.stored).toBe(STORED);
    expect(shown(STORED_ORDER)).toBe(false);
    expect(shown(LINK_ORDER)).toBe(false);
    expect(shown(OWNER_ORDER)).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '切り替える' }));
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('サインイン済み + 保存済みと違うトークン → サインアウト →「いまのお店のまま使う」: 保存は変わらない', () => {
    signIn();
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    signOut();
    view.rerender(element(LINK));
    fireEvent.click(screen.getByRole('button', { name: 'いまのお店のまま使う' }));
    expect(tokenHold.stored).toBe(STORED);
    expect(shown(STORED_ORDER)).toBe(true);
    expect(shown(LINK_ORDER)).toBe(false);
  });

  it('サインイン済み + 保存済みが無効 → サインイン中は保存を変えず、サインアウトしたら確認なしで切り替わる', () => {
    signIn();
    tokenHold.stored = STORED;
    feedHold.byToken[STORED] = { isError: true, error: new Error('invalid_token') };
    openLink(LINK);
    const view = render(LINK);
    // サインイン中は保存済みのトークンで読まない (無効かどうかを確かめる余分な読み取りをしない)。
    expect(feedHold.lastToken).toBeNull();
    expect(tokenHold.stored).toBe(STORED);

    signOut();
    view.rerender(element(LINK));
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
    expect(screen.queryByRole('button', { name: 'サインイン' })).toBeNull();
  });

  it('サインイン済み + 保存済みなし: 今までどおり URL のトークンを保存する (確認なし)', () => {
    signIn();
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(feedHold.lastToken).toBeNull();
    expect(shown(OWNER_ORDER)).toBe(true);
    expect(tokenHold.stored).toBe(LINK);
    expect(window.location.search).toBe('');
  });

  it('サインイン済み + 保存済みと同じトークン: 今までどおり (確認なし・保存は同じまま)', () => {
    signIn();
    tokenHold.stored = LINK;
    openLink(LINK);
    const view = render(LINK);
    expect(tokenHold.stored).toBe(LINK);
    signOut();
    view.rerender(element(LINK));
    expect(card()).toBeNull();
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('サインイン済みで開いた画面を離れたら保留は消える (開き直すと保存済みのお店のまま・確認なし)', () => {
    signIn();
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    view.unmount();
    // ?t= は URL から外れているので、開き直しは ?t= なし。
    expect(window.location.search).toBe('');
    signOut();
    render();
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(STORED);
    expect(feedHold.lastToken).toBe(STORED);
    expect(shown(STORED_ORDER)).toBe(true);
  });

  it('?t= なしの再訪: 保存済みのトークンで今までどおり読む (確認なし)', () => {
    tokenHold.stored = STORED;
    window.history.replaceState(null, '', path);
    render();
    expect(card()).toBeNull();
    expect(shown(STORED_ORDER)).toBe(true);
    expect(tokenHold.stored).toBe(STORED);
  });

  it('enableOrderToken がオフ: トークンを見ない (確認も保存の変更もなし・サインイン要求)', () => {
    envHold.enableOrderToken = false;
    tokenHold.stored = STORED;
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(STORED);
    expect(screen.getByRole('button', { name: 'サインイン' })).toBeInTheDocument();
  });

  it('主ボタン (brand 色・先頭) は安全側の「いまのお店のまま使う」', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    render(LINK);
    const keep = screen.getByRole('button', { name: 'いまのお店のまま使う' });
    const switchButton = screen.getByRole('button', { name: '切り替える' });
    // DOM の順 = 見た目の順 (縦に積むと上・横に並ぶと左)。
    expect(keep.compareDocumentPosition(switchButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(keep.className).toContain('bg-brand');
    expect(switchButton.className).not.toContain('bg-brand');
  });

  it('en: 同じ確認を英語で出す', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    render(LINK, 'en');
    expect(
      screen.getByText(
        'This device already has a different staff link saved. Switch to the shop of the link you just opened?',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Switch' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep the current shop' })).toBeInTheDocument();
  });
});
