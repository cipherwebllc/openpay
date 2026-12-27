// 受注閲覧トークン発行パネル (オーナー用) を実 react-query で検証。fetch のみ stub。
// 未発行→発行ボタン / 発行済→厨房ホールリンク(?t=)+再発行+取消 / DELETE で取消。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import messages from '../../messages/ja.json';
import { OrderOperatorTokenPanel } from '@/components/OrderOperatorTokenPanel';

const flags = vi.hoisted(() => ({
  enableOrderFulfillment: true,
  enableOrderRelay: true,
  enableOrderPickup: true,
}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableOrderFulfillment() {
        return flags.enableOrderFulfillment;
      },
      get enableOrderRelay() {
        return flags.enableOrderRelay;
      },
      get enableOrderPickup() {
        return flags.enableOrderPickup;
      },
    },
  };
});

const TOKEN = 'a'.repeat(43);
const WALLET = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const onSessionLost = vi.fn();
// getOk/postOk で GET(再表示)/POST(発行) の失敗を注入し、loadError/opError 分岐を実行させる。
const fetchHold: { token: string | null; getOk: boolean; postOk: boolean; failStatus: number } = {
  token: null,
  getOk: true,
  postOk: true,
  failStatus: 503,
};
const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
  const method = init?.method ?? 'GET';
  if (method === 'POST') {
    if (!fetchHold.postOk) return Promise.resolve({ ok: false, status: fetchHold.failStatus, json: async () => ({ ok: false }) } as Response);
    fetchHold.token = 'b'.repeat(43);
    return Promise.resolve({ ok: true, json: async () => ({ ok: true, token: fetchHold.token }) } as Response);
  }
  if (method === 'DELETE') {
    fetchHold.token = null;
    return Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response);
  }
  if (!fetchHold.getOk) return Promise.resolve({ ok: false, status: fetchHold.failStatus, json: async () => ({ ok: false }) } as Response);
  return Promise.resolve({ ok: true, json: async () => ({ ok: true, token: fetchHold.token }) } as Response);
});

function renderPanel(qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 }, mutations: { retry: false } } })) {
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="ja" messages={messages}>
        <OrderOperatorTokenPanel sessionAddress={WALLET} onSessionLost={onSessionLost} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchSpy);
  fetchSpy.mockClear();
  fetchHold.token = null;
  fetchHold.getOk = true;
  fetchHold.postOk = true;
  fetchHold.failStatus = 503;
  flags.enableOrderFulfillment = true;
  flags.enableOrderRelay = true;
  flags.enableOrderPickup = true;
});
afterEach(() => vi.unstubAllGlobals());

describe('OrderOperatorTokenPanel', () => {
  it('未発行: 「リンクを発行」ボタンを出す', async () => {
    renderPanel();
    expect(await screen.findByRole('button', { name: /リンクを発行/ })).toBeInTheDocument();
    expect(screen.queryByText('厨房')).toBeNull();
  });

  it('発行: POST → 厨房/ホール/呼出モニターの ?t= リンクと再発行/取消を表示', async () => {
    renderPanel();
    // 初期 GET 解決前は発行ボタンが disabled(=click が no-op)。enabled を待ってから押す。
    const issueBtn = await screen.findByRole('button', { name: /リンクを発行/ });
    await waitFor(() => expect(issueBtn).not.toBeDisabled());
    fireEvent.click(issueBtn);
    // POST 後の invalidate でリンク UI が出る。
    const kitchenInput = (await screen.findByLabelText('厨房')) as HTMLInputElement;
    expect(kitchenInput.value).toContain('/ja/orders/kitchen?t=' + 'b'.repeat(43));
    expect((screen.getByLabelText('ホール') as HTMLInputElement).value).toContain('/ja/orders/hall?t=');
    expect((screen.getByLabelText('呼出モニター') as HTMLInputElement).value).toContain(
      '/ja/orders/pickup?t=',
    );
    expect(screen.getByText('お客様向けに受付番号の準備中／呼出中を表示します。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /再発行/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /取り消し/ })).toBeInTheDocument();
    const posted = fetchSpy.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST');
    expect(posted).toBeTruthy();
  });

  it.each([['再発行', /再発行/], ['取消', /取り消し/]])('%s したら、前のリンクで取得した受注と呼び出しを手元から消す', async (_, name) => {
    fetchHold.token = TOKEN;
    const qc = new QueryClient();
    for (const scope of [TOKEN, WALLET]) for (const kind of ['order-feed', 'order-calls']) qc.setQueryData([kind, scope], []);
    renderPanel(qc);
    await screen.findByLabelText('厨房');
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(qc.getQueryData(['order-feed', TOKEN])).toBeUndefined());
    expect(qc.getQueryData(['order-calls', TOKEN])).toBeUndefined();
    expect(qc.getQueryData(['order-feed', WALLET])).toEqual([]); // 店主自身の一覧はそのまま
  });

  it.each([[['order-feed', 'order-calls']], [['order-calls']]])('前のリンクを取得できていないまま発行しても、前のリンクの一覧を消す (手元に残るのが %s)', async (kinds) => {
    fetchHold.getOk = false;
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    for (const kind of kinds) qc.setQueryData([kind, TOKEN], []);
    renderPanel(qc);
    const issue = await screen.findByRole('button', { name: /リンクを発行/ });
    await waitFor(() => expect(issue).not.toBeDisabled());
    fireEvent.click(issue);
    await waitFor(() => expect(qc.getQueryData(['order-calls', TOKEN])).toBeUndefined());
    expect(qc.getQueryData(['order-feed', TOKEN])).toBeUndefined();
  });

  it('店員用リンクの操作が 401 なら、押した本人の受注と呼び出しを手元から消す', async () => {
    fetchHold.token = TOKEN;
    Object.assign(fetchHold, { postOk: false, failStatus: 401 });
    const qc = new QueryClient();
    for (const kind of ['order-feed', 'order-calls']) qc.setQueryData([kind, WALLET], []);
    renderPanel(qc);
    await screen.findByLabelText('厨房');
    expect(qc.getQueryData(['order-feed', WALLET])).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /再発行/ }));
    await waitFor(() => expect(qc.getQueryData(['order-feed', WALLET])).toBeUndefined());
    expect(qc.getQueryData(['order-calls', WALLET])).toBeUndefined();
  });

  it('発行済みを再表示: 既存トークンのリンクを出す', async () => {
    fetchHold.token = TOKEN;
    renderPanel();
    const input = (await screen.findByLabelText('厨房')) as HTMLInputElement;
    expect(input.value).toContain(`?t=${TOKEN}`);
  });

  it.each([
    ['fulfillment', false, true, true],
    ['relay', true, false, true],
    ['pickup', true, true, false],
  ] as const)('%s flag が OFF なら呼出モニターリンクを出さない', async (_name, fulfillment, relay, pickup) => {
    flags.enableOrderFulfillment = fulfillment;
    flags.enableOrderRelay = relay;
    flags.enableOrderPickup = pickup;
    fetchHold.token = TOKEN;
    renderPanel();
    await screen.findByLabelText('厨房');
    expect(screen.queryByLabelText('呼出モニター')).toBeNull();
  });

  it('取り消し: DELETE を送る', async () => {
    fetchHold.token = TOKEN;
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /取り消し/ }));
    await waitFor(() =>
      expect(fetchSpy.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === 'DELETE')).toBe(true),
    );
  });

  it('再表示の取得失敗: loadError を表示 (黙殺しない)', async () => {
    fetchHold.getOk = false; // GET /api/order/token が 503
    renderPanel();
    expect(await screen.findByText(messages.OrderToken.loadError)).toBeInTheDocument();
  });

  it('発行失敗: opError を表示 (黙殺しない)', async () => {
    fetchHold.postOk = false; // 発行(POST) が 500
    renderPanel();
    const btn = await screen.findByRole('button', { name: /リンクを発行/ });
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);
    expect(await screen.findByText(messages.OrderToken.opError)).toBeInTheDocument();
  });

  it('表示・発行・取り消しのどれも、画面の本人を付けて送る', async () => {
    renderPanel();
    const btn = await screen.findByRole('button', { name: /リンクを発行/ });
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);
    fireEvent.click(await screen.findByRole('button', { name: /取り消し/ }));
    await waitFor(() => expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toContain('DELETE'));
    expect(new Set(fetchSpy.mock.calls.map(([, init]) => init?.method))).toEqual(new Set(['GET', 'POST', 'DELETE']));
    for (const [, init] of fetchSpy.mock.calls) expect(init?.headers).toEqual({ 'x-openpay-wallet': WALLET });
    expect(onSessionLost).not.toHaveBeenCalled();
  });

  it.each([[401, 1], [503, 0]])('発行の失敗 %i: サインイン中の本人が替わったと親へ知らせる回数は %i', async (status, times) => {
    fetchHold.postOk = false;
    fetchHold.failStatus = status;
    renderPanel();
    const btn = await screen.findByRole('button', { name: /リンクを発行/ });
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);
    expect(await screen.findByText(messages.OrderToken.opError)).toBeInTheDocument();
    expect(onSessionLost).toHaveBeenCalledTimes(times);
  });

  it('表示が 401: リンクを出さず、やり直さずに 1 回だけ親へ知らせる', async () => {
    fetchHold.getOk = false;
    fetchHold.failStatus = 401;
    renderPanel();
    expect(await screen.findByText(messages.OrderToken.loadError)).toBeInTheDocument();
    expect(onSessionLost).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('コピー: clipboard.writeText に厨房リンクを渡す', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fetchHold.token = TOKEN;
    renderPanel();
    await screen.findByLabelText('厨房'); // リンク表示を待つ
    fireEvent.click(screen.getAllByRole('button', { name: messages.OrderToken.copy })[0]); // 厨房をコピー
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining(`?t=${TOKEN}`)));
  });

  it('コピー失敗: clipboard 不可でも throw せず、入力欄から手動コピー可 (graceful)', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fetchHold.token = TOKEN;
    renderPanel();
    const input = (await screen.findByLabelText('厨房')) as HTMLInputElement;
    fireEvent.click(screen.getAllByRole('button', { name: messages.OrderToken.copy })[0]);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    // catch で握り潰すが、リンクは readonly 入力欄に残るので手動コピーで運用継続できる (黙殺の安全性)。
    expect(input.value).toContain(`?t=${TOKEN}`);
  });
});
