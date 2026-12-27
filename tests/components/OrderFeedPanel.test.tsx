// OrderFeedPanel を実描画で検証: 未サインイン=サインイン導線 / サインイン後=受注描画 (テーブル/
// 明細/実着金額) / 空 / KV エラー / 「対応済み」で POST。useSiweSession と fetch をモック・QueryClient 注入。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';

const ADDR = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const h = vi.hoisted(() => ({
  isSignedIn: true,
  feedOk: true,
  orders: [] as unknown[],
  feedStatus: 200,
  handles: [] as unknown[], // GET /api/handle (営業中の操作 用所有 handle)
  calls: [] as unknown[],
  isConnected: true,
  refreshSession: vi.fn(),
  recheckSession: vi.fn(),
  session: null as string | null, // サインイン中のまま本人が替わる
  otherSession: null as string | null, // cookie の本人が接続中のウォレットと違う
}));

// サインインの入口 (SignInGate) は接続状態で出し分ける: 未接続 = 接続ボタン / 接続済み = サインインボタン。
vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: h.isConnected, address: h.isConnected ? ADDR : undefined }),
}));
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <button type="button">Connect wallet</button>,
}));

vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: h.isSignedIn,
    sessionAddress: h.isSignedIn ? (h.session ?? ADDR) : h.otherSession,
    refreshSession: h.refreshSession,
    recheckSession: h.recheckSession,
    signIn: vi.fn(),
    isSigningIn: false,
    signInError: null,
    signOut: vi.fn(),
    mismatch: false,
    isLoading: false,
  }),
}));

// 受注の導線/営業中の操作は flag 裏。既定 OFF=従来挙動 (既存テスト不変)。
const envHold = vi.hoisted(() => ({
  enableOrderRelay: true, // 受注フィード本体 (既定 ON=既存テストはフィードを描画)
  enableOrderFulfillment: false,
  enableShopLive: false,
  enableHandles: false,
  enableOrderToken: false, // 受注閲覧トークン (ON で店員リンクパネル・厨房/ホール直リンクは抑止)
  enableOrderCall: false,
}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableOrderRelay() {
        return envHold.enableOrderRelay;
      },
      get enableOrderFulfillment() {
        return envHold.enableOrderFulfillment;
      },
      get enableShopLive() {
        return envHold.enableShopLive;
      },
      get enableHandles() {
        return envHold.enableHandles;
      },
      get enableOrderToken() {
        return envHold.enableOrderToken;
      },
      get enableOrderCall() {
        return envHold.enableOrderCall;
      },
    },
  };
});

const recordSpy = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useOrderFeedHistory', () => ({ useOrderFeedHistory: recordSpy }));

import { OrderFeedPanel } from '@/components/OrderFeedPanel';

const postSpy = vi.fn();

function jsonRes(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

beforeEach(() => {
  h.recheckSession.mockClear();
  h.session = null;
  h.otherSession = null;
  recordSpy.mockClear();
  h.isSignedIn = true;
  h.isConnected = true;
  h.feedOk = true;
  h.orders = [];
  h.feedStatus = 200;
  h.handles = [];
  h.calls = [];
  envHold.enableOrderFulfillment = false;
  envHold.enableShopLive = false;
  envHold.enableHandles = false;
  envHold.enableOrderToken = false;
  envHold.enableOrderCall = false;
  postSpy.mockClear();
  global.fetch = vi.fn(async (url: unknown, init?: { method?: string }) => {
    if (init?.method === 'POST') {
      postSpy(init);
      return jsonRes({ ok: true, removed: 1 });
    }
    const u = String(url);
    if (u.includes('/api/handle')) return jsonRes({ ok: true, handles: h.handles, max: 3 });
    if (u.includes('/api/shop/live'))
      return jsonRes({ ok: true, live: { soldOut: [], paused: false, updatedAt: 0 } });
    if (u.includes('/api/order/calls')) return jsonRes({ ok: true, calls: h.calls });
    return jsonRes(
      h.feedOk ? { ok: true, orders: h.orders } : { ok: false, error: 'kv_error' },
      h.feedStatus,
    );
  }) as unknown as typeof fetch;
});

// 店主の取得は自前の retry を持つ (401 以外は 3 回) ので、待ち時間だけを縮める。
function render(qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 1 } } })) {
  return renderWithIntl(
    <QueryClientProvider client={qc}>
      <OrderFeedPanel />
    </QueryClientProvider>,
  );
}

const order = {
  orderId: '7K3Q',
  items: [{ name: '水', qty: 2, price: '100' }],
  table: 'テーブル 3',
  amount: '1000000000000000000', // 1 JPYC
  txHash: `0x${'b'.repeat(64)}`,
  chainId: 137,
  from: ADDR,
  ts: Date.now(),
  fulfilled: false,
};

describe('OrderFeedPanel', () => {
  it('未サインイン → サインイン導線 (受注は取得しない)', () => {
    h.isSignedIn = false;
    render();
    expect(screen.getByRole('button', { name: '受取ウォレットでサインイン' })).toBeInTheDocument();
  });

  it('未接続なら押しても進まないサインインボタンは出さず、先に接続へ誘導する', () => {
    h.isSignedIn = false;
    h.isConnected = false;
    render();
    expect(screen.getByText('接続すると、サインインできます。')).toBeInTheDocument();
    // 未接続はボタン 1 つ (押すとウォレットの一覧を開く)。
    fireEvent.click(screen.getByRole('button', { name: 'ウォレットを接続' }));
    expect(screen.getByRole('button', { name: 'Connect wallet' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '受取ウォレットでサインイン' })).toBeNull();
  });

  it('サインイン後 + 受注あり → テーブル・明細・実着金額を描画', async () => {
    h.orders = [order];
    render();
    expect(await screen.findByText('テーブル 3')).toBeInTheDocument();
    expect(screen.getByText('水 × 2')).toBeInTheDocument();
    // 実着金 1 JPYC (formatUnits)。先頭の要約にも件数「1」が出るので、カードの中で確かめる。
    const card = screen.getByText(/受付番号 #/).closest('li') as HTMLElement;
    expect(within(card).getByText('1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '対応済みにする' })).toBeInTheDocument();
  });

  it('先頭の要約に未対応の件数 (タブのバッジと同じ受注フィード)・顧客申告の注記は一覧に 1 回', async () => {
    h.orders = [order, { ...order, txHash: `0x${'c'.repeat(64)}`, orderId: '8L4R' }, { ...order, txHash: `0x${'d'.repeat(64)}`, orderId: '9M5S', fulfilled: true }];
    render();
    const summary = await screen.findByRole('region', { name: '未対応の注文' });
    await waitFor(() => expect(summary).toHaveTextContent('2 件'));
    expect(screen.getAllByText('商品・テーブルは顧客申告です。金額はオンチェーンで検証済み（実着金額）。')).toHaveLength(1);
  });

  it('受注が無いときはモバイル注文への導線 (親が渡したときだけ)', async () => {
    const onOpenMobileOrder = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 1 } } });
    renderWithIntl(
      <QueryClientProvider client={qc}>
        <OrderFeedPanel onOpenMobileOrder={onOpenMobileOrder} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('まだ受注はありません。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'モバイル注文を開く' }));
    expect(onOpenMobileOrder).toHaveBeenCalledOnce();
  });

  it('呼び出しが無いときは黄色の呼び出し欄を出さない (呼び出しがあれば先頭に出す)', async () => {
    envHold.enableOrderCall = true;
    render();
    await screen.findByText('まだ受注はありません。');
    expect(screen.queryByText('🔔 スタッフ呼び出し')).toBeNull();
  });

  it('実着金額は桁区切りで表示する (表示だけ・1650 → 1,650)', async () => {
    h.orders = [{ ...order, amount: '1650000000000000000000' }];
    render();
    expect(await screen.findByText('1,650')).toBeInTheDocument();
  });

  it('呼び出しを受注一覧の先頭セクションに表示し「対応した」を POST', async () => {
    envHold.enableOrderCall = true;
    h.calls = [{ id: 'call-1', handle: 'coffee', table: '8', ts: Date.now() }];
    render();
    expect(await screen.findByText('🔔 テーブル 8')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '対応した' }));
    await waitFor(() => expect(postSpy).toHaveBeenCalled());
    const call = postSpy.mock.calls.find(([init]) =>
      String((init as { body?: string }).body).includes('call-1'),
    );
    expect(call).toBeTruthy();
  });

  it('「対応した」の送信に失敗しても呼び出しの一覧は残し、失敗した呼び出しだけに案内を出して、もう一度送れる', async () => {
    envHold.enableOrderCall = true;
    h.calls = ['8', '9'].map((table) => ({ id: `call-${table}`, handle: 'coffee', table, ts: Date.now() }));
    const base = global.fetch;
    const sent: unknown[] = [];
    let fail = true;
    global.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return base(url, init);
      sent.push([String(url), JSON.parse(String(init.body))]);
      if (fail) return Promise.resolve(jsonRes({ ok: false, error: 'kv_error' }, 503));
      h.calls = h.calls.slice(0, 1);
      return base(url, init);
    }) as unknown as typeof fetch;
    render();
    const done = () => within(screen.getByText('🔔 テーブル 9').closest('li')!).getByRole('button', { name: '対応した' });
    await screen.findByText('🔔 テーブル 9');
    fireEvent.click(done());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('テーブル 9 操作を反映できませんでした。もう一度お試しください。');
    expect(alert.closest('li')).toHaveTextContent('テーブル 9');
    expect(screen.getByText('🔔 テーブル 8')).toBeInTheDocument();
    expect(screen.queryByText('呼び出しを取得できませんでした。')).toBeNull();
    fail = false;
    fireEvent.click(done());
    await waitFor(() => expect(screen.queryByText('🔔 テーブル 9')).toBeNull());
    expect(sent).toEqual(Array(2).fill(['/api/order/calls', { id: 'call-9', done: true }]));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('🔔 テーブル 8')).toBeInTheDocument();
  });

  it('customerMemo を申告ラベル付き amber 枠の plain text で表示', async () => {
    h.orders = [{ ...order, customerMemo: '<a href="https://evil.test">卵なし</a>' }];
    const { container } = render();
    expect(await screen.findByText('📝 お客様メモ（申告）')).toBeInTheDocument();
    const memo = screen.getByText('<a href="https://evil.test">卵なし</a>');
    expect(memo.closest('div')).toHaveClass('border-amber-200', 'bg-amber-50');
    expect(container.querySelector('a[href="https://evil.test"]')).toBeNull();
  });

  it('未対応の遅延注文は経過バッジと赤いカード面を表示', async () => {
    h.orders = [{ ...order, ts: Date.now() - (25 * 60_000 + 5_000) }];
    render();
    const card = (await screen.findByText('25分経過')).closest('li');
    expect(card).toHaveClass('border-red-400', 'bg-red-50/60');
  });

  it('amountMismatch → 警告バッジと実着金額ラベルを表示', async () => {
    h.orders = [{ ...order, amountMismatch: true }];
    render();
    expect(await screen.findByText('⚠ 金額不一致・要確認')).toBeInTheDocument();
    expect(screen.getByText('実着金額')).toBeInTheDocument();
    expect(screen.getByText('申告合計: 200 JPYC')).toBeInTheDocument();
  });

  it('店舗の値引きのある受注は「値引き −X JPYC」を出す (実着金が明細の合計より少ない理由)', async () => {
    h.orders = [{ ...order, discount: '20000000000000000000' }];
    render();
    expect(await screen.findByText('値引き −20 JPYC')).toBeInTheDocument();
  });

  it('standard 手数料未収の受注に明示バッジを表示', async () => {
    h.orders = [{ ...order, feeUncollected: true }];
    render();
    expect(await screen.findByText('OpenPay 手数料未収')).toHaveClass(
      'bg-amber-100',
      'text-amber-800',
    );
  });

  it('受注ゼロ → 空表示', async () => {
    h.orders = [];
    render();
    expect(await screen.findByText('まだ受注はありません。')).toBeInTheDocument();
  });

  it('KV 障害 (503) → エラー表示 (空と区別)', async () => {
    h.feedOk = false;
    h.feedStatus = 503;
    render();
    expect(
      await screen.findByText('受注を取得できませんでした。時間をおいて再試行してください。'),
    ).toBeInTheDocument();
  });

  // 取得・送信の失敗。fail = 'post' は操作だけ、'all' は取得も失敗させる (status は応答の HTTP status)。
  function failing() {
    const ok = global.fetch;
    const net = { fail: null as 'post' | 'all' | null, status: 503 };
    global.fetch = (async (url: string, init?: RequestInit) =>
      net.fail === 'all' || (net.fail === 'post' && init?.method === 'POST')
        ? jsonRes({ ok: false, error: 'kv_error' }, net.status)
        : ok(url, init)) as typeof fetch;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 1 } } });
    render(qc);
    return { net, poll: () => act(async () => { await qc.refetchQueries(); }) };
  }
  const STALE_ORDERS = '最新の受注を取得できていません。表示は前回取得したときの内容です。自動で取り直します。';
  const STALE_CALLS = '最新の呼び出しを取得できていません。表示は前回取得したときの内容です。自動で取り直します。';

  it('定期取得に失敗しても、前回の受注・呼び出し・件数を残して案内を出し、次に取れたら案内を消す', async () => {
    envHold.enableOrderCall = true;
    h.orders = [order];
    h.calls = [{ id: 'c1', handle: 'coffee', table: '12', ts: Date.now() }];
    const { net, poll } = failing();
    expect(await screen.findByText(/7K3Q/)).toBeInTheDocument();
    expect(await screen.findByText('🔔 テーブル 12')).toBeInTheDocument();
    expect(screen.queryByText(STALE_ORDERS)).toBeNull();
    net.fail = 'all';
    await poll();
    expect(await screen.findByText(STALE_ORDERS)).toBeInTheDocument();
    expect(await screen.findByText(STALE_CALLS)).toBeInTheDocument();
    expect(screen.getByText(/7K3Q/)).toBeInTheDocument();
    expect(screen.getByText('🔔 テーブル 12')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '未対応の注文' }).parentElement).toHaveTextContent('1 件');
    // 前回の一覧は見るだけ。
    expect(screen.getByRole('button', { name: '対応済みにする' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '対応した' })).toBeDisabled();
    expect(screen.queryByText(/取得できませんでした/)).toBeNull();
    net.fail = null;
    await poll();
    await waitFor(() => expect(screen.queryByText(STALE_ORDERS)).toBeNull());
    await waitFor(() => expect(screen.queryByText(STALE_CALLS)).toBeNull());
    expect(screen.getByRole('button', { name: '対応済みにする' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '対応した' })).toBeEnabled();
  });

  it('呼び出しが 0 件でも、取り直しに失敗したことは出す', async () => {
    envHold.enableOrderCall = true;
    const { net, poll } = failing();
    await screen.findByText('まだ受注はありません。');
    net.fail = 'all';
    await poll();
    expect(await screen.findByText(STALE_CALLS)).toBeInTheDocument();
  });

  it('サインインが切れた (401) ときは、前回の一覧を残さない', async () => {
    envHold.enableOrderCall = true;
    h.orders = [order];
    h.calls = [{ id: 'c1', handle: 'coffee', table: '12', ts: Date.now() }];
    const { net, poll } = failing();
    await screen.findByText(/7K3Q/);
    await screen.findByText('🔔 テーブル 12');
    Object.assign(net, { fail: 'all', status: 401 });
    await poll();
    await waitFor(() => expect(screen.queryByText(/7K3Q/)).toBeNull());
    await waitFor(() => expect(screen.queryByText('🔔 テーブル 12')).toBeNull());
    // その後の取得が別の理由で失敗しても、切れた後の一覧は戻さない。取れたら戻す。
    net.status = 503;
    await poll();
    expect(await screen.findByText('受注を取得できませんでした。時間をおいて再試行してください。')).toBeInTheDocument();
    expect(screen.queryByText(/7K3Q/)).toBeNull();
    expect(screen.queryByText('🔔 テーブル 12')).toBeNull();
    expect(screen.queryByText(STALE_ORDERS)).toBeNull();
    net.fail = null;
    await poll();
    expect(await screen.findByText(/7K3Q/)).toBeInTheDocument();
  });

  it('「対応済みにする」を送れなかったら、その注文にだけ案内を出し、送り直せたら消す', async () => {
    h.orders = [order, { ...order, orderId: '8L4R', ts: order.ts + 1 }];
    const { net, poll } = failing();
    await screen.findByText(/7K3Q/);
    const card = () => screen.getByText('受付番号 #7K3Q').closest('li')!;
    net.fail = 'post';
    fireEvent.click(within(card()).getByRole('button', { name: '対応済みにする' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('操作を反映できませんでした。もう一度お試しください。');
    expect(card()).toContainElement(alert);
    // 別の端末の操作で対応済みになったら、失敗の案内は残さない。
    h.orders = [{ ...order, fulfilled: true }, h.orders[1]];
    await poll();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    // その端末が未対応に戻しても、解消した失敗の案内は戻らない。
    h.orders = [order, h.orders[1]];
    await poll();
    await waitFor(() => expect(within(card()).getByRole('button', { name: '対応済みにする' })).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('「未対応に戻す」を送れなかったときも案内を薄くせずに出し、送り直しが通ったら消す', async () => {
    h.orders = [{ ...order, fulfilled: true }];
    const { net } = failing();
    const button = await screen.findByRole('button', { name: '未対応に戻す' });
    expect(button.closest('li')).toHaveClass('opacity-70');
    net.fail = 'post';
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('操作を反映できませんでした。もう一度お試しください。');
    expect(button.closest('li')).not.toHaveClass('opacity-70');
    net.fail = null;
    h.orders = [order];
    fireEvent.click(screen.getByRole('button', { name: '未対応に戻す' }));
    expect(await screen.findByRole('button', { name: '対応済みにする' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('受付番号 (受け渡し照合用) を表示', async () => {
    h.orders = [order];
    render();
    expect(await screen.findByText(/7K3Q/)).toBeInTheDocument();
  });

  it('「対応済みにする」→ POST {txHash, fulfilled:true}', async () => {
    h.orders = [order];
    render();
    fireEvent.click(await screen.findByRole('button', { name: '対応済みにする' }));
    await waitFor(() => expect(postSpy).toHaveBeenCalled());
    const body = JSON.parse((postSpy.mock.calls[0][0] as { body: string }).body);
    // 対象は txHash + 受付番号 + 保存時刻で指す。
    expect(body).toEqual({ txHash: order.txHash, orderId: order.orderId, ts: order.ts, fulfilled: true });
  });

  // 第三者が複数の支払いを 1 つの取引に束ねると、同じ txHash の注文が 2 件届きうる (監査 R2-H-04)。
  it('同じ txHash の注文が 2 件: 2 件とも表示し、「対応済みにする」は押した方の注文を指す', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const older = { ...order, orderId: 'OLD1', ts: order.ts - 2_000 };
      const newer = { ...order, orderId: 'NEW1', ts: order.ts - 1_000 };
      h.orders = [newer, older];
      render();
      const buttons = await screen.findAllByRole('button', { name: '対応済みにする' });
      expect(buttons).toHaveLength(2);
      const olderCard = screen.getByText(/OLD1/).closest('li') as HTMLElement;
      fireEvent.click(within(olderCard).getByRole('button', { name: '対応済みにする' }));
      await waitFor(() => expect(postSpy).toHaveBeenCalled());
      expect(JSON.parse((postSpy.mock.calls[0][0] as { body: string }).body)).toEqual({
        txHash: order.txHash, orderId: 'OLD1', ts: older.ts, fulfilled: true,
      });
      expect(errorSpy.mock.calls.filter((args) => String(args[0]).includes('same key'))).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('対応済みの注文は「対応済み」セクション + 「未対応に戻す」(削除でなく復旧可能)', async () => {
    h.orders = [{ ...order, fulfilled: true }];
    render();
    // 未対応リストは空 → 空表示。対応済みは折りたたみセクションに入り「未対応に戻す」が出る。
    expect(await screen.findByText('まだ受注はありません。')).toBeInTheDocument();
    // 折りたたみ見出しは「対応済み (件数)」。完了ヒント文 (同じく「対応済み」を含む) と区別するため件数で照合。
    expect(screen.getByText(/対応済み \(\d+\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '未対応に戻す' })).toBeInTheDocument();
  });

  it('flag OFF (既定): 厨房/ホール導線も営業中の操作も出さない', async () => {
    render();
    await screen.findByText('まだ受注はありません。');
    expect(screen.queryByRole('link', { name: /厨房モニター/ })).toBeNull();
    expect(screen.queryByText('営業中の操作')).toBeNull();
  });

  it('enableOrderFulfillment ON → 厨房/ホールへの導線リンク', async () => {
    envHold.enableOrderFulfillment = true;
    render();
    const kitchen = await screen.findByRole('link', { name: /厨房モニター/ });
    expect(kitchen.getAttribute('href')).toContain('/orders/kitchen');
    expect(
      screen.getByRole('link', { name: /ホール配膳/ }).getAttribute('href'),
    ).toContain('/orders/hall');
  });

  it('enableOrderToken ON: 厨房/ホール直リンクは出さず店員用リンク (受注閲覧トークン) パネルに集約', async () => {
    envHold.enableOrderFulfillment = true;
    envHold.enableOrderToken = true;
    render();
    await screen.findByText('まだ受注はありません。');
    // 直リンクは出さない (店員はトークンリンクで厨房/ホールへ・オーナーもそこから開く)。
    expect(screen.queryByRole('link', { name: /厨房モニター/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /ホール配膳/ })).toBeNull();
    // 代わりに店員用リンク発行パネルを出す。
    expect(screen.getByText(/店員用リンク/)).toBeInTheDocument();
  });

  it('店員用リンクの取得が 401 なら、サインインの状態を取り直す', async () => {
    envHold.enableOrderToken = true;
    const base = global.fetch;
    global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
      String(url).includes('/api/order/token') ? jsonRes({ ok: false, error: 'session_mismatch' }, 401) : base(url, init)) as unknown as typeof fetch;
    render();
    await waitFor(() => expect(h.refreshSession).toHaveBeenCalledTimes(1));
  });

  it('完了フローのヒント: fulfillment OFF=物販向け / ON=飲食(配膳済み=対応済み)', async () => {
    // OFF (物販): このページで対応済み。
    render();
    expect(await screen.findByText(/お渡ししたら「対応済み」/)).toBeInTheDocument();
    expect(screen.queryByText(/配膳済み.*対応済み/)).toBeNull();
    cleanup();
    // ON (飲食): ホールで配膳済み=対応済み の案内。
    envHold.enableOrderFulfillment = true;
    render();
    expect(await screen.findByText(/「配膳済み」にすると自動で「対応済み」/)).toBeInTheDocument();
  });

  it('enableShopLive ON + 公開店舗 → 営業中の操作 (折りたたみ) を表示', async () => {
    envHold.enableShopLive = true;
    envHold.enableHandles = true;
    h.handles = [
      {
        handle: 'shop',
        config: { to: ADDR, name: 'X' },
        storefront: {
          chain: 'polygon',
          mode: 'storefront',
          feePayer: 'merchant',
          menu: [{ id: 'a', name: '水', price: '100' }],
        },
      },
    ];
    render();
    expect(await screen.findByText('営業中の操作')).toBeInTheDocument();
  });

  it('enableOrderRelay OFF + enableShopLive ON → 受注フィードは出さず営業中の操作のみ (relay 非依存)', async () => {
    envHold.enableOrderRelay = false; // 受注リレー無し (shop-live だけ点灯)
    envHold.enableShopLive = true;
    envHold.enableHandles = true;
    h.handles = [
      {
        handle: 'shop',
        config: { to: ADDR, name: 'X' },
        storefront: {
          chain: 'polygon',
          mode: 'storefront',
          feePayer: 'merchant',
          menu: [{ id: 'a', name: '水', price: '100' }],
        },
      },
    ];
    render();
    expect(await screen.findByText('営業中の操作')).toBeInTheDocument();
    // 受注フィード (見出し/空表示) は出ない。
    expect(screen.queryByText('まだ受注はありません。')).toBeNull();
  });
});

it('A2c missing binding warning is independent of amount and fee badges', async () => {
  envHold.enableOrderRelay = true;
  h.orders = [{ ...order, bindingMissing: true }, { ...order, orderId: 'other', txHash: `0x${'cd'.repeat(32)}` }];
  render();
  expect(await screen.findByRole('alert')).toHaveTextContent('支払いと注文の結びつき未確認 — 受け渡し前に手動確認が必要');
  // 常時の技術的な開示文は出さない (結びつけられない注文には、そのカードにだけ注記が出る)。
  expect(screen.queryByText(/暗号学的/)).toBeNull();
});

it('通常の送金で届いた注文のカードにだけ「品物はお客様と確かめて」を出す (警告ではなく注記)', async () => {
  envHold.enableOrderRelay = true;
  h.orders = [{ ...order, unboundPayment: true }, { ...order, orderId: 'other', txHash: `0x${'cd'.repeat(32)}` }];
  render();
  const note = await screen.findByText('通常の送金で支払われた注文です。品物はお客様と確かめてから渡してください。');
  expect(screen.getAllByText('通常の送金で支払われた注文です。品物はお客様と確かめてから渡してください。')).toHaveLength(1);
  expect(note).not.toHaveAttribute('role', 'alert');
  expect(screen.queryByRole('alert')).toBeNull();
});

describe('サインイン中の本人が、別のタブなどで替わった', () => {
  it('受注・呼び出しの取得と「対応済み」に、画面が見ている本人を付ける', async () => {
    envHold.enableOrderCall = true;
    h.orders = [order];
    render();
    fireEvent.click(await screen.findByRole('button', { name: /対応済み/ }));
    await waitFor(() => expect(postSpy).toHaveBeenCalled());
    const calls = vi.mocked(global.fetch).mock.calls.filter(([url]) => /\/api\/order\/(feed|calls)/.test(String(url)));
    expect(new Set(calls.map(([url]) => String(url)))).toEqual(new Set(['/api/order/feed', '/api/order/calls']));
    for (const [, init] of calls) expect(init?.headers).toMatchObject({ 'x-openpay-wallet': ADDR });
    expect(h.recheckSession).not.toHaveBeenCalled();
  });

  it('取得が 401 なら、サインインの状態を取り直す (やり直しはしない)', async () => {
    h.feedOk = false;
    h.feedStatus = 401;
    render();
    await waitFor(() => expect(h.recheckSession).toHaveBeenCalledOnce());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(h.recheckSession).toHaveBeenCalledOnce();
  });

  it('呼び出しの取得だけが 401 でも、サインインの状態を取り直す', async () => {
    envHold.enableOrderCall = true;
    const base = global.fetch;
    global.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) =>
      String(url).includes('/api/order/calls') ? Promise.resolve(jsonRes({ ok: false, error: 'session_mismatch' }, 401)) : base(url, init),
    ) as unknown as typeof fetch;
    render();
    await waitFor(() => expect(h.recheckSession).toHaveBeenCalledOnce());
  });

  it('通信が切れて受注を取りに行けない間は、0 件と出さずに読み込み中と出す', async () => {
    act(() => onlineManager.setOnline(false));
    try {
      render();
      expect(await screen.findByText('読み込み中…')).toBeInTheDocument();
      expect(screen.queryByText('まだ受注はありません。')).toBeNull();
    } finally {
      act(() => onlineManager.setOnline(true));
    }
    expect(await screen.findByText('まだ受注はありません。')).toBeInTheDocument();
  });

  it('通信が切れて待つ間に本人が替わっても、「対応済み」は押した本人の操作として送る', async () => {
    h.orders = [order];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 1 } } });
    const ui = () => <QueryClientProvider client={qc}><OrderFeedPanel /></QueryClientProvider>;
    const view = renderWithIntl(ui());
    const done = await screen.findByRole('button', { name: /対応済み/ });
    act(() => onlineManager.setOnline(false));
    try {
      fireEvent.click(done);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      h.session = `0x${'1'.repeat(40)}`;
      view.rerender(ui());
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      expect(postSpy).not.toHaveBeenCalled();
    } finally {
      act(() => onlineManager.setOnline(true));
    }
    await waitFor(() => expect(postSpy).toHaveBeenCalledOnce());
    expect(postSpy.mock.calls[0][0].headers).toMatchObject({ 'x-openpay-wallet': ADDR });
  });

  it('「対応済み」が 401 なら、サインインの状態を取り直す', async () => {
    h.orders = [order];
    const base = global.fetch;
    global.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'POST' ? Promise.resolve(jsonRes({ ok: false, error: 'session_mismatch' }, 401)) : base(url, init),
    ) as unknown as typeof fetch;
    render();
    fireEvent.click(await screen.findByRole('button', { name: /対応済み/ }));
    await waitFor(() => expect(h.recheckSession).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByText(/7K3Q/)).toBeNull()); // 前回の一覧も残さない
  });

  it('接続中のウォレットとサインイン中の本人が違う間は、残っている cache を取引履歴に渡さない', async () => {
    const OTHER = `0x${'1'.repeat(40)}`;
    h.isSignedIn = false;
    h.otherSession = OTHER;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 1 } } });
    qc.setQueryData(['order-feed', OTHER], [order]);
    render(qc);
    expect(recordSpy).toHaveBeenLastCalledWith(undefined, OTHER, expect.any(Number));
  });
});

describe('営業中の操作: 押した直後に別の店を選ぶ', () => {
  const shop = (handle: string) => ({
    handle,
    config: { to: ADDR, name: handle },
    storefront: { chain: 'polygon', mode: 'storefront', feePayer: 'merchant', menu: [{ id: 'a', name: '水', price: '100' }] },
  });
  // PATCH は answer するまで返さない。GET は、PATCH が成功した店だけ「停止中」を返す。
  async function pauseShopA(beforePress = () => {}) {
    envHold.enableShopLive = true;
    envHold.enableHandles = true;
    h.handles = [shop('shop-a'), shop('shop-b')];
    const patched: { url: string; body: unknown }[] = [];
    const paused = new Set<string>();
    let answer = (_ok: boolean) => {};
    let answered = new Promise<boolean>((resolve) => { answer = resolve; });
    const base = global.fetch;
    global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes('/api/shop/live')) return base(url, init);
      if (init?.method === 'PATCH') {
        patched.push({ url, body: JSON.parse(String(init.body)) });
        if (!(await answered)) return jsonRes({ ok: false, error: 'kv_error' }, 503);
        paused.add(url);
      }
      return jsonRes({ ok: true, live: { soldOut: [], paused: paused.has(url), updatedAt: 1 } });
    }) as unknown as typeof fetch;
    // アプリと同じく、短い間に戻っても取り直さない (成功の反映は PATCH の応答から)。
    render(new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } }));
    const pause = await button('受付を停止');
    act(beforePress);
    fireEvent.click(pause);
    const settle = (ok: boolean) => act(async () => { answer(ok); await new Promise((resolve) => setTimeout(resolve, 20)); });
    const answerNext = (ok: boolean) => { answered = Promise.resolve(ok); };
    return { patched, settle, answerNext };
  }
  const button = (name: string) => screen.findByRole('button', { name, hidden: true });
  const chooseShop = (handle: string) => fireEvent.change(screen.getByRole('combobox', { hidden: true }), { target: { value: handle } });
  const FAILED = '更新できませんでした。もう一度お試しください。';

  it('応答を待つ間、別の店は操作でき、押した店に戻ると操作できない。結果は押した店に反映する', async () => {
    const { patched, settle } = await pauseShopA();
    await waitFor(() => expect(patched).toHaveLength(1));
    chooseShop('shop-b');
    expect(await button('受付を停止')).toBeEnabled();
    chooseShop('shop-a');
    expect(await button('受付を停止')).toBeDisabled();
    chooseShop('shop-b');
    await settle(true);
    expect(await button('受付を停止')).toBeEnabled();
    chooseShop('shop-a');
    expect(await button('受付を再開')).toBeEnabled();
  });

  it('通信が切れている間、まだ読めていない店を「受付中」と出さない', async () => {
    try {
      await pauseShopA(() => onlineManager.setOnline(false));
      chooseShop('shop-b');
      expect(await screen.findByText('読み込み中…')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '受付を停止', hidden: true })).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('別の店を見ている間に失敗したら、別の店には出さず、押した店に戻ったときに失敗を出す', async () => {
    const { settle, answerNext } = await pauseShopA();
    chooseShop('shop-b');
    await settle(false);
    expect(await button('受付を停止')).toBeEnabled();
    expect(screen.queryByText(FAILED)).toBeNull();
    chooseShop('shop-a');
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(await button('受付を停止')).toBeEnabled();
    // 押し直して成功したら、前の失敗は消える。
    answerNext(true);
    fireEvent.click(await button('受付を停止'));
    expect(await button('受付を再開')).toBeEnabled();
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it('通信が切れて待つ間に切り替えても、押した店に送る', async () => {
    try {
      const { patched, settle } = await pauseShopA(() => onlineManager.setOnline(false));
      expect(patched).toHaveLength(0);
      chooseShop('shop-b');
      act(() => onlineManager.setOnline(true));
      await settle(true);
      expect(patched).toEqual([{ url: '/api/shop/live?h=shop-a', body: { op: 'paused', value: true } }]);
    } finally {
      onlineManager.setOnline(true);
    }
  });
});
