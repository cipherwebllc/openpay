// 通信が切れて受注の取得を始められない間の、厨房 / ホール・受け渡しの表示と新着検出 (本物の react-query で確かめる)。
import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { renderWithIntl } from '@/tests/_helpers/i18n';
import type { StoredOrder } from '@/lib/orderRelay';

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, enableOrderToken: true, enablePreorderTime: false, enableOrderPickup: false, enableOrderCall: true, enableOrderFulfillment: true, enableOrderRelay: true } };
});
const tokenHold = vi.hoisted(() => ({ stored: null as string | null }));
vi.mock('@/lib/orderTokenClient', () => ({
  getStoredOrderToken: () => tokenHold.stored,
  setStoredOrderToken: (token: string) => { tokenHold.stored = token; },
  clearStoredOrderToken: () => { tokenHold.stored = null; },
}));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({ isSignedIn: false, sessionAddress: null, signIn: vi.fn(), isSigningIn: false, signInError: null, signInCheck: 'settled', signInLastKnown: 'settled', refreshSession: vi.fn(), recheckSession: vi.fn() }),
}));
const chime = vi.hoisted(() => ({ play: vi.fn() }));
vi.mock('@/lib/successChime', () => ({ playNewOrderChime: chime.play, unlockChimeAudio: vi.fn() }));
vi.mock('@/lib/soundPref', () => ({ isOrderAlertSoundEnabled: () => true, setOrderAlertSoundEnabled: vi.fn() }));

import { OrderFulfillmentBoard } from '@/components/OrderFulfillmentBoard';
import { OrderPickupMonitor } from '@/components/OrderPickupMonitor';

const STORED = 's'.repeat(43);
function order(orderId: string, name: string): StoredOrder {
  return { orderId, items: [{ name, qty: 1, price: '500' }], table: 'T1', amount: '500000000000000000000', txHash: `0x${orderId.toLowerCase().padEnd(64, 'a')}`, chainId: 137, from: '', ts: Date.now(), fulfilled: false };
}
const net = { orders: [] as StoredOrder[], calls: [] as Array<{ id: string; handle: string; table: string; ts: number }> };
beforeEach(() => {
  tokenHold.stored = STORED;
  Object.assign(net, { orders: [order('A1', '牛丼')], calls: [{ id: 'c1', handle: 'coffee', table: '12', ts: Date.now() }] });
  chime.play.mockClear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, orders: net.orders, calls: net.calls }), { status: 200 })));
});
afterEach(() => { vi.unstubAllGlobals(); onlineManager.setOnline(true); });
const wrap = (ui: ReactElement) => renderWithIntl(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

describe('受注の画面を通信が切れたまま開く', () => {
  it('ホール: 0 件と出さずに読み込み中と出し、つながったら一覧を出す。既にあった注文・呼び出しでは鳴らさない', async () => {
    act(() => onlineManager.setOnline(false));
    wrap(<OrderFulfillmentBoard mode="hall" />);
    expect((await screen.findAllByText('読み込み中…')).length).toBe(2); // 受注と呼び出し
    expect(screen.queryByText('未対応の受注はありません。')).toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByRole('button', { name: /牛丼/ })).toBeInTheDocument();
    expect(await screen.findByText('🔔 テーブル 12')).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(chime.play).not.toHaveBeenCalled();
  });

  it('受け渡し: 読み込み中と出し、つながったら番号を出す', async () => {
    act(() => onlineManager.setOnline(false));
    wrap(<OrderPickupMonitor />);
    expect(await screen.findByText('読み込み中…')).toBeInTheDocument();
    expect(screen.queryByText('A1')).toBeNull();
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText('A1')).toBeInTheDocument();
  });

  it('未サインイン・トークンなし (query は無効): 読み込み中で止まらず、サインインの案内を出す', async () => {
    tokenHold.stored = null;
    const board = wrap(<OrderFulfillmentBoard mode="kitchen" />);
    expect(await screen.findByRole('button', { name: /サインイン/ })).toBeInTheDocument();
    expect(screen.queryByText('読み込み中…')).toBeNull();
    board.unmount();
    wrap(<OrderPickupMonitor />);
    expect(await screen.findByRole('button', { name: /サインイン/ })).toBeInTheDocument();
    expect(screen.queryByText('読み込み中…')).toBeNull();
  });
});
