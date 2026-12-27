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
  // サインインの判定がどこまで決まったか (resolving = /me の取得やウォレットの復元の途中・failed = /me を取れない)。
  // いまの取得まで含めた判定 (/me の取り直しの間は resolving・取り直しの失敗は failed)。保存の判定に使う。
  signInCheck: 'settled' as 'resolving' | 'failed' | 'settled',
  // 最後に取れた /me (cache) で見た判定。表示に使う。undefined なら signInCheck と同じ (= cache なしの初回)。
  signInLastKnown: undefined as 'resolving' | 'failed' | 'settled' | undefined,
  refreshSession: vi.fn(),
}));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: siwe.isSignedIn,
    sessionAddress: siwe.sessionAddress,
    signInCheck: siwe.signInCheck,
    signInLastKnown: siwe.signInLastKnown ?? siwe.signInCheck,
    refreshSession: siwe.refreshSession,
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
  // これまでに useOrderFeed に渡された token (そのトークンで feed を読もうとしたか)。
  tokens: new Set<string>(),
}));
vi.mock('@/hooks/useOrderFeed', () => ({
  useOrderFeed: (_addr: unknown, _signed: unknown, _ms: unknown, token: string | null | undefined) => {
    feedHold.lastToken = token;
    if (token) feedHold.tokens.add(token);
    const state = feedHold.byToken[token ?? 'siwe'] ?? {};
    return {
      feed: {
        data: state.data,
        isLoading: state.isLoading ?? false, isPending: state.isLoading ?? false,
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

// 保存済み (いまのお店) と、いま開いたリンク (別のお店) のトークン。
const STORED = 's'.repeat(43);
const LINK = 'n'.repeat(43);
// 別のタブ (もう一方の画面) が後から保存したトークン。
const OTHER = 'o'.repeat(43);
// feed の実際の失敗と同じ形 (fetchOrderFeed は message に error・status に HTTP の status を持たせる)。
const feedError = (message: string, status: number) => Object.assign(new Error(message), { status });
const invalidToken = () => feedError('invalid_token', 401);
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
const OTHER_ORDER = order('OTHER1', 'そば');

const card = () => screen.queryByText(PROMPT);

beforeEach(() => {
  envHold.enableOrderToken = true;
  tokenHold.stored = null;
  siwe.isSignedIn = false;
  siwe.sessionAddress = null;
  siwe.signInCheck = 'settled';
  siwe.signInLastKnown = undefined;
  siwe.refreshSession.mockClear();
  feedHold.tokens = new Set();
  feedHold.byToken = {
    [STORED]: { data: [STORED_ORDER] },
    [LINK]: { data: [LINK_ORDER] },
    [OTHER]: { data: [OTHER_ORDER] },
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
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() };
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
    feedHold.byToken[STORED] = { isLoading: true, failureReason: invalidToken() };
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
    feedHold.byToken[STORED] = { isError: true, error: feedError('kv_error', 503) };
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
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() };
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
    siwe.signInCheck = 'settled';
    siwe.signInLastKnown = undefined;
  };
  const signOut = () => {
    siwe.isSignedIn = false;
    siwe.sessionAddress = null;
    siwe.signInCheck = 'settled';
    siwe.signInLastKnown = undefined;
  };
  // 前回の「セッションなし」が cache にある状態で、/me を取り直している / 取り直しが失敗した。
  const refetchingMe = () => {
    siwe.signInLastKnown = 'settled';
    siwe.signInCheck = 'resolving';
  };
  const refetchOfMeFailed = () => {
    siwe.signInLastKnown = 'settled';
    siwe.signInCheck = 'failed';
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
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() };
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

  it('サインイン済み + 保存済みなし: サインイン中は保存せず、同じ画面でサインアウトしたら保存する', () => {
    signIn();
    openLink(LINK);
    const view = render(LINK);
    expect(card()).toBeNull();
    expect(feedHold.lastToken).toBeNull();
    expect(shown(OWNER_ORDER)).toBe(true);
    expect(tokenHold.stored).toBeNull(); // サインイン中は保存しない (保存済みが空でも)
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(window.location.search).toBe('');

    signOut();
    view.rerender(element(LINK));
    expect(card()).toBeNull(); // 保存済みなし = 確認は要らない
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('判定が決まる前 + 保存済みなし: 読み込みの表示で待ち、保存しない → 未サインインが確定したら保存する', () => {
    siwe.signInCheck = 'resolving';
    openLink(LINK);
    const view = render(LINK);
    expect(screen.getByText('読み込み中…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'サインイン' })).toBeNull(); // 待つ間にサインインを促さない
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false); // URL のトークンで読み始めない
    expect(window.location.search).toBe(''); // URL からはすぐ外す

    siwe.signInCheck = 'settled';
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('判定が決まる前 + 保存済みなし → サインイン済みと決まった: 保存しない', () => {
    siwe.signInCheck = 'resolving';
    openLink(LINK);
    const view = render(LINK);
    expect(tokenHold.stored).toBeNull();

    signIn();
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(shown(OWNER_ORDER)).toBe(true);
  });

  it('判定が決まる前に保存済みの 401 が返っても URL のトークンで上書きしない → 未サインインが確定したら切り替わる', () => {
    siwe.signInCheck = 'resolving';
    tokenHold.stored = STORED;
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() };
    openLink(LINK);
    const view = render(LINK);
    expect(tokenHold.stored).not.toBe(LINK); // 判定が決まるまで URL のトークンを保存しない
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(screen.getByText('読み込み中…')).toBeInTheDocument();
    expect(card()).toBeNull();

    siwe.signInCheck = 'settled';
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
    expect(card()).toBeNull();
  });

  it('判定が決まる前に保存済みの 401 が返った → サインイン済みと決まった: URL のトークンは保存しない', () => {
    siwe.signInCheck = 'resolving';
    tokenHold.stored = STORED;
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() };
    openLink(LINK);
    const view = render(LINK);

    signIn();
    view.rerender(element(LINK));
    expect(tokenHold.stored).not.toBe(LINK);
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(shown(OWNER_ORDER)).toBe(true);
  });

  it('判定が決まる前 + 保存済みが有効: 読み込みの表示で待つ (一覧もカードも出さない) → 確定したらカード', () => {
    siwe.signInCheck = 'resolving';
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    expect(screen.getByText('読み込み中…')).toBeInTheDocument();
    expect(card()).toBeNull();
    expect(shown(STORED_ORDER)).toBe(false);
    expect(tokenHold.stored).toBe(STORED);

    siwe.signInCheck = 'settled';
    view.rerender(element(LINK));
    expect(card()).not.toBeNull();
    expect(tokenHold.stored).toBe(STORED);
  });

  it('判定が決まる前でも、リンクなしの再訪は今までどおり保存済みのトークンですぐ読む', () => {
    siwe.signInCheck = 'resolving';
    tokenHold.stored = STORED;
    window.history.replaceState(null, '', path);
    render();
    expect(shown(STORED_ORDER)).toBe(true);
    expect(feedHold.lastToken).toBe(STORED);
  });

  it('/me を取れない (判定できない) + 保存済みなし: 保存せず、今までどおりサインインを促す', () => {
    siwe.signInCheck = 'failed';
    openLink(LINK);
    render(LINK);
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(screen.getByRole('button', { name: 'サインイン' })).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('/me を取れない (判定できない) + 保存済みが有効: 保存済みのお店のまま (カードも保存の変更もなし)', () => {
    siwe.signInCheck = 'failed';
    tokenHold.stored = STORED;
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(STORED);
    expect(shown(STORED_ORDER)).toBe(true);
    expect(feedHold.tokens.has(LINK)).toBe(false);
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

  // /me は取り直されることがある。cache に前回の「セッションなし」があっても、取り直しの間と取り直しの
  // 失敗の後は、その cache を根拠に保存しない (取り直しがサインイン済みを返すかもしれない)。
  it('cache はセッションなし + /me を取り直し中: 保存しない → サインイン済みと決まったら保存しないまま', () => {
    refetchingMe();
    openLink(LINK);
    const view = render(LINK);
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(screen.getByText('読み込み中…')).toBeInTheDocument();
    expect(window.location.search).toBe('');

    signIn(); // 取り直しが、接続中のウォレットのアドレスを返した
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(shown(OWNER_ORDER)).toBe(true);
  });

  it('cache はセッションなし + /me を取り直し中: 保存しない → 取り直しもセッションなしなら保存する', () => {
    refetchingMe();
    openLink(LINK);
    const view = render(LINK);
    expect(tokenHold.stored).toBeNull();

    signOut(); // 取り直しが null を返した (未サインインが確定)
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('cache はセッションなし + /me の取り直しが失敗 (503): 保存せず、サインインを促す', () => {
    refetchingMe();
    openLink(LINK);
    const view = render(LINK);

    refetchOfMeFailed();
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(screen.getByRole('button', { name: 'サインイン' })).toBeInTheDocument();
  });

  it('cache はセッションなし + /me を取り直し中に保存済みの 401: URL のトークンで上書きしない → 確定したら切り替わる', () => {
    refetchingMe();
    tokenHold.stored = STORED;
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() };
    openLink(LINK);
    const view = render(LINK);
    expect(tokenHold.stored).not.toBe(LINK);
    expect(feedHold.tokens.has(LINK)).toBe(false);

    signOut();
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  // 取り直しの間に止まるのは保存だけ。表示中のカード・一覧は消さない (ちらつかせない)。
  it('カードの表示中に /me を取り直し → 取り直しが失敗: カードは出たまま (読み込みの表示に替わらない)', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    expect(card()).not.toBeNull();

    refetchingMe();
    view.rerender(element(LINK));
    expect(card()).not.toBeNull();
    expect(screen.queryByText('読み込み中…')).toBeNull();

    refetchOfMeFailed();
    view.rerender(element(LINK));
    expect(card()).not.toBeNull();
    expect(screen.queryByText('読み込み中…')).toBeNull();
    expect(tokenHold.stored).toBe(STORED);
  });

  it('一覧の表示中に /me を取り直し → 取り直しが失敗: 一覧は出たまま', () => {
    tokenHold.stored = STORED;
    window.history.replaceState(null, '', path);
    const view = render();
    expect(shown(STORED_ORDER)).toBe(true);

    refetchingMe();
    view.rerender(element());
    expect(shown(STORED_ORDER)).toBe(true);
    expect(screen.queryByText('読み込み中…')).toBeNull();

    refetchOfMeFailed();
    view.rerender(element());
    expect(shown(STORED_ORDER)).toBe(true);
    expect(tokenHold.stored).toBe(STORED);
  });

  it('/me の取り直しの間に「切り替える」: その場では保存せず、未サインインが確定したら切り替わる', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    refetchingMe();
    view.rerender(element(LINK));

    fireEvent.click(screen.getByRole('button', { name: '切り替える' }));
    expect(tokenHold.stored).toBe(STORED); // 確定するまで保存しない
    expect(feedHold.tokens.has(LINK)).toBe(false);
    expect(siwe.refreshSession).not.toHaveBeenCalled(); // 取得中は重ねて取り直さない

    signOut();
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
    expect(card()).toBeNull();
  });

  it('/me の取り直しの間に「切り替える」→ サインイン済みと決まった: 保存しない。サインアウト後は確認を出し直す', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    refetchingMe();
    view.rerender(element(LINK));
    fireEvent.click(screen.getByRole('button', { name: '切り替える' }));

    signIn();
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(STORED);
    expect(shown(OWNER_ORDER)).toBe(true);

    signOut();
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(STORED); // 前に押した「切り替える」で黙って切り替えない
    expect(card()).not.toBeNull();
    expect(feedHold.tokens.has(LINK)).toBe(false);
  });

  it('/me の取り直しの間に「切り替える」→「いまのお店のまま使う」: 確定しても切り替えない', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    refetchingMe();
    view.rerender(element(LINK));
    fireEvent.click(screen.getByRole('button', { name: '切り替える' }));
    fireEvent.click(screen.getByRole('button', { name: 'いまのお店のまま使う' }));

    signOut();
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(STORED);
    expect(card()).toBeNull();
    expect(shown(STORED_ORDER)).toBe(true);
  });

  it('/me の取り直しが失敗した後に「切り替える」: 保存せず /me を取り直す → 確定したら切り替わる', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    refetchOfMeFailed();
    view.rerender(element(LINK));

    fireEvent.click(screen.getByRole('button', { name: '切り替える' }));
    expect(tokenHold.stored).toBe(STORED);
    expect(siwe.refreshSession).toHaveBeenCalledOnce();

    signOut();
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('リンクなしの再訪 + 形の合わない保存値: feed に渡さずに破棄し、サインインを促す', () => {
    tokenHold.stored = 'not a token\n';
    window.history.replaceState(null, '', path);
    render();
    expect(feedHold.tokens.size).toBe(0);
    expect(tokenHold.stored).toBeNull();
    expect(screen.getByRole('button', { name: 'サインイン' })).toBeInTheDocument();
  });

  // 厨房 / ホール / 呼出モニターは同じ localStorage を使う。片方が新しいお店を保存した後に、もう片方へ
  // 前のトークンの 401 が届いても、新しい保存値を上書き・削除しない。
  it('別のタブが新しいトークンを保存した後の古い 401 (リンクなし): 保存値を消さず、読み直して使う', () => {
    tokenHold.stored = STORED;
    window.history.replaceState(null, '', path);
    const view = render();
    expect(shown(STORED_ORDER)).toBe(true);

    tokenHold.stored = OTHER; // 別のタブが保存した
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() }; // 前のトークンへの 401
    view.rerender(element());
    expect(tokenHold.stored).toBe(OTHER);
    expect(feedHold.lastToken).toBe(OTHER);
    expect(shown(OTHER_ORDER)).toBe(true);
    expect(screen.queryByRole('button', { name: 'サインイン' })).toBeNull();
  });

  it('別のタブが新しいトークンを保存した後の古い 401 (確認待ち): URL のトークンで上書きせず、確認を続ける', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    expect(card()).not.toBeNull();

    tokenHold.stored = OTHER;
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() };
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(OTHER); // 無効と確かめたのは前のトークンで、いまの保存値ではない
    expect(feedHold.lastToken).toBe(OTHER);
    expect(card()).not.toBeNull(); // いまの保存値 (有効) と URL のトークンの確認に戻る
    expect(shown(LINK_ORDER)).toBe(false);
  });

  it('別のタブが URL と同じトークンを保存した後の古い 401: 確認は要らなくなり、そのまま使う', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    expect(card()).not.toBeNull();

    tokenHold.stored = LINK;
    feedHold.byToken[STORED] = { isError: true, error: invalidToken() };
    view.rerender(element(LINK));
    expect(tokenHold.stored).toBe(LINK);
    expect(card()).toBeNull();
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('t が複数ある URL (トークンは採らない) でも、URL から t を全部外す', () => {
    tokenHold.stored = STORED;
    window.history.replaceState(null, '', path + '?t=' + LINK + '&x=1&t=' + OTHER);
    render(); // page は t が複数だと initialToken を渡さない
    expect(window.location.search).toBe('?x=1');
    expect(tokenHold.stored).toBe(STORED);
    expect(card()).toBeNull();
    expect(shown(STORED_ORDER)).toBe(true);
  });

  it('enableOrderToken がオフでも、URL の t は外す', () => {
    envHold.enableOrderToken = false;
    openLink(LINK);
    render(LINK);
    expect(window.location.search).toBe('');
  });

  it('形の合わない URL のトークン: 保存も保留もしない (URL からは外す・保存済みのお店のまま)', () => {
    tokenHold.stored = STORED;
    openLink('short');
    render('short');
    expect(window.location.search).toBe('');
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(STORED);
    expect(feedHold.tokens.has('short')).toBe(false);
    expect(shown(STORED_ORDER)).toBe(true);
  });

  it('形の合わない URL のトークン + 保存済みなし: 保存せず、サインインを促す', () => {
    openLink('short');
    render('short');
    expect(tokenHold.stored).toBeNull();
    expect(feedHold.tokens.has('short')).toBe(false);
    expect(screen.getByRole('button', { name: 'サインイン' })).toBeInTheDocument();
  });

  it('形の合わない保存値 (前の版が保存) + 正しいリンク: 無効と同じ扱いで、確認なしで切り替わる', () => {
    tokenHold.stored = 'short';
    openLink(LINK);
    render(LINK);
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(LINK);
    expect(shown(LINK_ORDER)).toBe(true);
  });

  it('同じ画面で次のリンク (保存済みと同じトークン) を受けたら、前の保留を消す', () => {
    tokenHold.stored = STORED;
    openLink(LINK);
    const view = render(LINK);
    expect(card()).not.toBeNull();

    view.rerender(element(STORED));
    expect(card()).toBeNull();
    expect(tokenHold.stored).toBe(STORED);
    expect(shown(STORED_ORDER)).toBe(true);
  });

  it.each([
    ['401 だが error が invalid_token でない', feedError('unauthorized', 401)],
    ['invalid_token だが 401 でない', feedError('invalid_token', 400)],
    ['invalid_token だが HTTP の status が無い', new Error('invalid_token')],
  ])('失効の判定は 401 と invalid_token の両方: %s → 切り替えも破棄もしない', (_name, error) => {
    tokenHold.stored = STORED;
    feedHold.byToken[STORED] = { isError: true, error };
    openLink(LINK);
    render(LINK);
    expect(tokenHold.stored).toBe(STORED);
    expect(card()).toBeNull();
    expect(
      screen.getByText('受注を取得できませんでした。時間をおいて再試行してください。'),
    ).toBeInTheDocument();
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
