// 店頭呼出モニターを実描画で検証。SIWE / feed / token storage は mock し、
// お客様向け表示の振り分け・順序・完了除外・空表示と、既存ボード同等の token/polling を担保する。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';
import type { StoredOrder } from '@/lib/orderRelay';

const envHold = vi.hoisted(() => ({ enableOrderToken: false }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableOrderToken() {
        return envHold.enableOrderToken;
      },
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
  isSignedIn: true,
  sessionAddress: '0x52d4901142e2B5680027da5EB47C86CB02a3cA81' as string | null,
  signIn: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: siwe.isSignedIn,
    sessionAddress: siwe.sessionAddress,
    recheckSession: refreshSpy,
    signIn: siwe.signIn,
    isSigningIn: false,
    signInError: null,
  }),
}));

const refreshSpy = vi.hoisted(() => vi.fn());
const sessionLostArg = vi.hoisted(() => ({ current: undefined as unknown }));
const feedHold = vi.hoisted(() => ({
  data: [] as StoredOrder[] | undefined,
  isLoading: false, isPending: false,
  isError: false,
  error: null as Error | null,
  interval: 0,
  token: undefined as string | null | undefined,
}));
vi.mock('@/hooks/useOrderFeed', () => ({
  useOrderFeed: (
    _sessionAddress: string | null | undefined,
    _isSignedIn: boolean,
    interval: number,
    token?: string | null,
    onSessionLost?: unknown,
  ) => {
    sessionLostArg.current = onSessionLost;
    feedHold.interval = interval;
    feedHold.token = token;
    return {
      feed: {
        data: feedHold.data,
        isLoading: feedHold.isLoading, isPending: feedHold.isLoading,
        isError: feedHold.isError,
        isRefetchError: feedHold.isError && feedHold.data !== undefined,
        error: feedHold.error,
      },
    };
  },
}));

import { OrderPickupMonitor } from '@/components/OrderPickupMonitor';

function order(orderId: string, over: Partial<StoredOrder> = {}): StoredOrder {
  return {
    orderId,
    items: [{ name: '非公開の商品', qty: 1, price: '500' }],
    table: '非公開テーブル',
    amount: '500000000000000000000',
    txHash: `0x${orderId}`,
    chainId: 137,
    from: '',
    ts: 100,
    fulfilled: false,
    customerMemo: '非公開メモ',
    ...over,
  };
}

beforeEach(() => {
  envHold.enableOrderToken = false;
  tokenHold.stored = null;
  siwe.isSignedIn = true;
  siwe.sessionAddress = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
  siwe.signIn.mockClear();
  feedHold.data = [];
  feedHold.isLoading = false;
  feedHold.isError = false;
  feedHold.error = null;
  feedHold.interval = 0;
  feedHold.token = undefined;
  window.history.replaceState(null, '', '/ja/orders/pickup');
});

describe('OrderPickupMonitor', () => {
  it('受注の 401 で、サインインの状態を取り直す (hook へ渡す)', () => {
    renderWithIntl(<OrderPickupMonitor />);
    expect(sessionLostArg.current).toBe(refreshSpy);
  });

  it('ready 有無で準備中/呼出中へ振り分け、受付順/ready 順に受付番号だけを表示する', () => {
    feedHold.data = [
      order('WAIT02', { ts: 200 }),
      order('CALL02', { ts: 50, ready: true, readyAt: 400 }),
      order('WAIT01', { ts: 100, ready: false }),
      order('CALL01', { ts: 300, ready: true, readyAt: 250 }),
    ];
    renderWithIntl(<OrderPickupMonitor />);

    const preparing = screen.getByRole('region', { name: '準備中' });
    const calling = screen.getByRole('region', { name: '呼出中' });
    expect(within(preparing).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'WAIT01',
      'WAIT02',
    ]);
    expect(within(calling).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'CALL01',
      'CALL02',
    ]);
    expect(screen.queryByText('非公開の商品')).toBeNull();
    expect(screen.queryByText('非公開テーブル')).toBeNull();
    expect(screen.queryByText('非公開メモ')).toBeNull();
  });

  it('配膳済み (fulfilled) は準備中/呼出中のどちらにも表示しない', () => {
    feedHold.data = [
      order('DONE01', { fulfilled: true }),
      order('DONE02', { fulfilled: true, ready: true, readyAt: 200 }),
      order('ACTIVE', { ready: true, readyAt: 300 }),
    ];
    renderWithIntl(<OrderPickupMonitor />);
    expect(screen.queryByText('DONE01')).toBeNull();
    expect(screen.queryByText('DONE02')).toBeNull();
    expect(screen.getByText('ACTIVE')).toBeInTheDocument();
  });

  it('0 件時は準備中/呼出中それぞれの空メッセージを表示する', () => {
    renderWithIntl(<OrderPickupMonitor />);
    expect(screen.getByText('準備中の受付番号はありません。')).toBeInTheDocument();
    expect(screen.getByText('現在呼び出し中の受付番号はありません。')).toBeInTheDocument();
  });

  it('受注閲覧 token を保存して既存ボードと同じ 8 秒 polling で feed に渡す', async () => {
    const token = 'a'.repeat(43);
    envHold.enableOrderToken = true;
    siwe.isSignedIn = false;
    siwe.sessionAddress = null;
    window.history.replaceState(null, '', `/ja/orders/pickup?t=${token}`);
    renderWithIntl(<OrderPickupMonitor initialToken={token} />);

    await waitFor(() => expect(feedHold.token).toBe(token));
    expect(tokenHold.stored).toBe(token);
    expect(feedHold.interval).toBe(8_000);
    expect(window.location.search).toBe('');
    expect(screen.getByRole('heading', { name: '呼出モニター' })).toBeInTheDocument();
  });

  it('未認可時はサインイン要求、feed 障害時は空表示と区別したエラーを表示する', () => {
    siwe.isSignedIn = false;
    siwe.sessionAddress = null;
    const view = renderWithIntl(<OrderPickupMonitor />);
    expect(
      screen.getByText('受取ウォレットでサインインすると受注を進捗管理できます。'),
    ).toBeInTheDocument();

    siwe.isSignedIn = true;
    siwe.sessionAddress = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
    feedHold.data = undefined; // 一度も取れていない
    feedHold.isError = true;
    feedHold.error = new Error('kv_error');
    view.rerender(<OrderPickupMonitor />);
    expect(
      screen.getByText('受注を取得できませんでした。時間をおいて再試行してください。'),
    ).toBeInTheDocument();
  });
});

it('A2c customer pickup display remains number-only for unverified orders', () => {
  feedHold.data = [order('CHECK1', { ready: true, bindingMissing: true, unboundPayment: true })];
  renderWithIntl(<OrderPickupMonitor />);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText(/暗号学的|通常の送金/)).toBeNull();
  expect(screen.getByRole('listitem')).toHaveTextContent(/^CHECK1$/);
  expect(screen.getByText('CHECK1')).toBeInTheDocument();
});

// 第三者が複数の支払いを 1 つの取引に束ねると、同じ txHash の注文が 2 件届きうる (監査 R2-H-04)。
describe('OrderPickupMonitor: 同じ txHash の注文が 2 件あるとき', () => {
  it('準備中・呼出中のどちらでも 2 件とも表示し、React の key の重複の警告を出さない', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const tx = `0x${'e'.repeat(64)}`;
      feedHold.data = [
        order('WAIT01', { txHash: tx, ts: 100 }),
        order('WAIT02', { txHash: tx, ts: 200 }),
        order('CALL01', { txHash: tx, ts: 300, ready: true, readyAt: 400 }),
        order('CALL02', { txHash: tx, ts: 301, ready: true, readyAt: 500 }),
      ];
      renderWithIntl(<OrderPickupMonitor />);
      expect(within(screen.getByRole('region', { name: '準備中' })).getAllByRole('listitem')).toHaveLength(2);
      expect(within(screen.getByRole('region', { name: '呼出中' })).getAllByRole('listitem')).toHaveLength(2);
      expect(errorSpy.mock.calls.filter((args) => String(args[0]).includes('same key'))).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('定期取得に失敗したとき', () => {
  const STALE = '最新の受注を取得できていません。表示は前回取得したときの内容です。自動で取り直します。';

  it('前回の番号を残して案内を出し、前回の取得が無ければ番号も案内も出さない', () => {
    feedHold.data = [order('CALL01', { ready: true, readyAt: 1 })];
    Object.assign(feedHold, { isError: true, error: new Error('kv_error') });
    const { unmount } = renderWithIntl(<OrderPickupMonitor />);
    expect(screen.getByText('CALL01')).toBeInTheDocument();
    expect(screen.getByText(STALE)).toBeInTheDocument();
    unmount();
    feedHold.data = undefined;
    renderWithIntl(<OrderPickupMonitor />);
    expect(screen.queryByText('CALL01')).toBeNull();
    expect(screen.queryByText(STALE)).toBeNull();
  });
});
