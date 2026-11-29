// 店員用リンクの切り替えの確認を、本物の useOrderFeed (react-query) と fetch の差し替えで通す。
// mock の feed では見えない 2 点を確かめる:
//  - 保存済みのトークンが無効 (401 invalid_token) のとき、react-query の再試行 (既定 3 回・数秒) の
//    終わりを待たずに、最初の 401 で URL のトークンへ切り替わる。
//  - 切り替えた直後に、前のトークンの失敗 (401) を新しいトークンの失敗と取り違えて保存を消さない。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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

// 店員端末 (ウォレット未接続・未サインイン)。
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: false,
    sessionAddress: null,
    signIn: vi.fn(),
    isSigningIn: false,
    signInError: null,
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

// x-order-token ごとの feed の応答。fetchByToken[token] が無いトークンは 401 invalid_token。
let feedByToken: Record<string, StoredOrder[]>;
let feedCalls: string[];

beforeEach(() => {
  tokenHold.stored = null;
  feedByToken = {};
  feedCalls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
      const token = init?.headers?.['x-order-token'] ?? '';
      feedCalls.push(token);
      const orders = feedByToken[token];
      if (!orders) {
        return new Response(JSON.stringify({ ok: false, error: 'invalid_token' }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true, orders }), { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderReal(ui: React.ReactElement, reactStrictMode = false) {
  // 再試行は react-query の既定 (3 回・1 秒から倍々) のまま = 本番の hook と同じ。
  return renderWithIntl(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>, {
    reactStrictMode,
  });
}

describe('店員用リンクの切り替えの確認 (本物の feed)', () => {
  it('ボード: 保存済みが有効 → カード →「切り替える」で URL のお店の受注を読む', async () => {
    tokenHold.stored = STORED;
    feedByToken = { [STORED]: [order('STORE1', '牛丼')], [LINK]: [order('LINK01', 'カレー')] };
    window.history.replaceState(null, '', `/ja/orders/kitchen?t=${LINK}`);
    renderReal(<OrderFulfillmentBoard mode="kitchen" initialToken={LINK} />);

    // 確かめている間は読み込みの表示 → 保存済みが読めたらカード。
    expect(screen.queryByText(PROMPT)).toBeNull();
    expect(await screen.findByText(PROMPT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /牛丼/ })).toBeNull();
    expect(feedCalls).toEqual([STORED]); // 選ぶ前に URL のトークンで読まない
    expect(window.location.search).toBe('');

    fireEvent.click(screen.getByRole('button', { name: '切り替える' }));
    expect(await screen.findByRole('button', { name: /カレー/ })).toBeInTheDocument();
    expect(tokenHold.stored).toBe(LINK);
    expect(screen.queryByText(PROMPT)).toBeNull();
  });

  it('ボード: 保存済みが有効 →「いまのお店のまま使う」で読み直さずにいまのお店の受注を出す', async () => {
    tokenHold.stored = STORED;
    feedByToken = { [STORED]: [order('STORE1', '牛丼')], [LINK]: [order('LINK01', 'カレー')] };
    renderReal(<OrderFulfillmentBoard mode="hall" initialToken={LINK} />);
    await screen.findByText(PROMPT);
    fireEvent.click(screen.getByRole('button', { name: 'いまのお店のまま使う' }));
    expect(screen.getByRole('button', { name: /牛丼/ })).toBeInTheDocument();
    expect(tokenHold.stored).toBe(STORED);
    expect(feedCalls).toEqual([STORED]); // URL のトークンは一度も送らない
  });

  it('ボード: 保存済みが無効 (401) → 再試行を待たず、確認なしで URL のトークンに切り替わる', async () => {
    tokenHold.stored = STORED; // 再発行で無効になった古いリンク
    feedByToken = { [LINK]: [order('LINK01', 'カレー')] };
    renderReal(<OrderFulfillmentBoard mode="kitchen" initialToken={LINK} />);
    // waitFor の既定 (1 秒) の内に切り替わる = 再試行 (最初の待ちが 1 秒・合計 約 7 秒) を待っていない。
    await waitFor(() => expect(tokenHold.stored).toBe(LINK));
    expect(await screen.findByRole('button', { name: /カレー/ })).toBeInTheDocument();
    expect(screen.queryByText(PROMPT)).toBeNull();
    expect(screen.queryByRole('button', { name: 'サインイン' })).toBeNull();
    // 切り替えた後も保存は URL のトークンのまま (前のトークンの 401 で消していない)。
    expect(tokenHold.stored).toBe(LINK);
  });

  it('ボード (StrictMode・effect が 2 回走る): 保存済みなしの初めてのリンクを 1 度で保存して読む', async () => {
    feedByToken = { [LINK]: [order('LINK01', 'カレー')] };
    window.history.replaceState(null, '', `/ja/orders/kitchen?t=${LINK}`);
    renderReal(<OrderFulfillmentBoard mode="kitchen" initialToken={LINK} />, true);
    expect(await screen.findByRole('button', { name: /カレー/ })).toBeInTheDocument();
    expect(tokenHold.stored).toBe(LINK);
    expect(screen.queryByText(PROMPT)).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('ボード (StrictMode): 保存済みが有効 → カード (保存は変わらない)', async () => {
    tokenHold.stored = STORED;
    feedByToken = { [STORED]: [order('STORE1', '牛丼')], [LINK]: [order('LINK01', 'カレー')] };
    renderReal(<OrderFulfillmentBoard mode="kitchen" initialToken={LINK} />, true);
    expect(await screen.findByText(PROMPT)).toBeInTheDocument();
    expect(tokenHold.stored).toBe(STORED);
    expect(new Set(feedCalls)).toEqual(new Set([STORED]));
  });

  it('呼出モニター: 保存済みが無効 (401) → 確認なしで URL のトークンに切り替わる', async () => {
    tokenHold.stored = STORED;
    feedByToken = { [LINK]: [order('LINK01', 'カレー')] };
    renderReal(<OrderPickupMonitor initialToken={LINK} />);
    await waitFor(() => expect(tokenHold.stored).toBe(LINK));
    expect(await screen.findByText('LINK01')).toBeInTheDocument();
    expect(screen.queryByText(PROMPT)).toBeNull();
    expect(tokenHold.stored).toBe(LINK);
  });

  it('呼出モニター: 保存済みが有効 → カードが出て、受付番号は出ない', async () => {
    tokenHold.stored = STORED;
    feedByToken = { [STORED]: [order('STORE1', '牛丼')], [LINK]: [order('LINK01', 'カレー')] };
    renderReal(<OrderPickupMonitor initialToken={LINK} />);
    expect(await screen.findByText(PROMPT)).toBeInTheDocument();
    expect(screen.queryByText('STORE1')).toBeNull();
    expect(screen.queryByText('LINK01')).toBeNull();
    expect(feedCalls).toEqual([STORED]);
  });
});
