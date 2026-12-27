// 受注閲覧トークン発行パネル (オーナー用) を実 react-query で検証。fetch のみ stub。
// 未発行→発行ボタン / 発行済→厨房ホールリンク(?t=)+再発行+取消 / DELETE で取消。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import messages from '../../messages/ja.json';
import { forgetLastLoaded } from '@/lib/orderOwnerRequest';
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
const fetchHold: { token: string | null; getOk: boolean; postOk: boolean; postBodyLost: boolean; failStatus: number } = {
  token: null,
  getOk: true,
  postOk: true,
  postBodyLost: false,
  failStatus: 503,
};
const respond = (_url: string, init?: RequestInit): Promise<Response> => {
  const method = init?.method ?? 'GET';
  if (method === 'POST') {
    if (!fetchHold.postOk) return Promise.resolve({ ok: false, status: fetchHold.failStatus, json: async () => ({ ok: false }) } as Response);
    // server と同じ: 「発行」(ifNone) は既にあるリンクを替えない。
    if (!_url.endsWith('?ifNone=1') || !fetchHold.token) fetchHold.token = 'b'.repeat(43);
    if (fetchHold.postBodyLost) return Promise.resolve({ ok: true, json: async () => { throw new TypeError('terminated'); } } as unknown as Response);
    return Promise.resolve({ ok: true, json: async () => ({ ok: true, token: fetchHold.token }) } as Response);
  }
  if (method === 'DELETE') {
    fetchHold.token = null;
    return Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response);
  }
  if (!fetchHold.getOk) return Promise.resolve({ ok: false, status: fetchHold.failStatus, json: async () => ({ ok: false }) } as Response);
  return Promise.resolve({ ok: true, json: async () => ({ ok: true, token: fetchHold.token }) } as Response);
};
const fetchSpy = vi.fn(respond);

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
  fetchSpy.mockReset().mockImplementation(respond);
  fetchHold.token = null;
  fetchHold.getOk = true;
  fetchHold.postOk = true;
  fetchHold.postBodyLost = false;
  fetchHold.failStatus = 503;
  flags.enableOrderFulfillment = true;
  flags.enableOrderRelay = true;
  flags.enableOrderPickup = true;
});
afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

describe('OrderOperatorTokenPanel', () => {
  it('未発行: 「リンクを発行」ボタンを出す', async () => {
    renderPanel();
    expect(await screen.findByRole('button', { name: /リンクを発行/ })).toBeInTheDocument();
    expect(screen.queryByText('厨房')).toBeNull();
  });

  it('発行: POST → 厨房/ホール/呼出モニターの ?t= リンクと再発行/取消を表示', async () => {
    renderPanel();
    // 初期 GET で未発行と分かってから発行ボタンが出る。
    const issueBtn = await screen.findByRole('button', { name: /リンクを発行/ });
    await waitFor(() => expect(issueBtn).not.toBeDisabled());
    fireEvent.click(issueBtn);
    // POST の返事のリンクが出る。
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

  it.each([[['order-feed', 'order-calls']], [['order-calls']]])('前のリンクが分からないまま発行しても (別の端末で取り消した後)、前のリンクの一覧を消す (手元に残るのが %s)', async (kinds) => {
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

  it('取得に失敗している間は「発行」を出さず、「再読込」で取り直すと今のリンクを出す', async () => {
    Object.assign(fetchHold, { getOk: false, token: TOKEN });
    renderPanel();
    await screen.findByText(messages.OrderToken.loadError);
    expect(screen.queryByRole('button', { name: /リンクを発行/ })).toBeNull();
    fetchHold.getOk = true;
    fireEvent.click(screen.getByRole('button', { name: messages.OrderToken.reload }));
    expect(((await screen.findByLabelText('厨房')) as HTMLInputElement).value).toContain(`?t=${TOKEN}`);
    expect(screen.queryByText(messages.OrderToken.loadError)).toBeNull();
    expect(fetchHold.token).toBe(TOKEN);
  });

  it('通信が切れていて取得を始められない間も「発行」を出さず案内し、つながったら今のリンクを出す', async () => {
    fetchHold.token = TOKEN;
    onlineManager.setOnline(false);
    renderPanel();
    expect(screen.getByText(messages.OrderToken.loadError)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /リンクを発行/ })).toBeNull();
    act(() => onlineManager.setOnline(true));
    expect(((await screen.findByLabelText('厨房')) as HTMLInputElement).value).toContain(`?t=${TOKEN}`);
    expect(screen.queryByText(messages.OrderToken.loadError)).toBeNull();
  });

  it('取得の途中は「読み込み中」だけを出す', () => {
    fetchSpy.mockImplementationOnce(() => new Promise<Response>(() => {}));
    renderPanel();
    expect(screen.getByText(messages.OrderToken.loading)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /リンクを発行/ })).toBeNull();
    expect(screen.queryByText(messages.OrderToken.loadError)).toBeNull();
  });

  it('未発行の画面を開いている間に別の端末で発行していたら、「発行」はそのリンクを出す (替えない)', async () => {
    renderPanel();
    const btn = await screen.findByRole('button', { name: /リンクを発行/ });
    fetchHold.token = TOKEN;
    fireEvent.click(btn);
    expect(((await screen.findByLabelText('厨房')) as HTMLInputElement).value).toContain(`?t=${TOKEN}`);
    expect(fetchHold.token).toBe(TOKEN);
  });

  it('再発行は、今のリンクを替える', async () => {
    fetchHold.token = TOKEN;
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /再発行/ }));
    await waitFor(() => expect((screen.getByLabelText('厨房') as HTMLInputElement).value).toContain('b'.repeat(43)));
  });

  it('続く取得ができなくても、発行の返事のリンクを出す', async () => {
    renderPanel();
    const btn = await screen.findByRole('button', { name: /リンクを発行/ });
    fetchHold.getOk = false;
    fireEvent.click(btn);
    expect(((await screen.findByLabelText('厨房')) as HTMLInputElement).value).toContain('b'.repeat(43));
  });

  it('再発行の返事の本文が届かなければ、取り直して今のリンクを出し、失敗とは案内しない', async () => {
    Object.assign(fetchHold, { token: TOKEN, postBodyLost: true });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /再発行/ }));
    await waitFor(() => expect((screen.getByLabelText('厨房') as HTMLInputElement).value).toContain('b'.repeat(43)));
    expect(screen.queryByText(messages.OrderToken.opError)).toBeNull();
  });

  it('再発行の返事を待つ間に別の端末で取り消していたら、確かめ直して未発行に戻す', async () => {
    fetchHold.token = TOKEN;
    renderPanel();
    const btn = await screen.findByRole('button', { name: /再発行/ });
    fetchSpy.mockImplementationOnce(() => {
      fetchHold.token = null; // 再発行の後、返事が届く前に取り消された
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, token: 'b'.repeat(43) }) } as Response);
    });
    fireEvent.click(btn);
    expect(await screen.findByRole('button', { name: /リンクを発行/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('厨房')).toBeNull();
  });

  it('再発行の前に送った取得が、画面を閉じた後に届いても、前のリンクに戻さない', async () => {
    fetchHold.token = TOKEN;
    const qc = new QueryClient();
    const view = renderPanel(qc);
    const btn = await screen.findByRole('button', { name: /再発行/ });
    const answers: Array<(token: string) => void> = [];
    const later = () => new Promise<Response>((resolve) => { answers.push((token) => resolve({ ok: true, json: async () => ({ ok: true, token }) } as Response)); });
    fetchSpy.mockImplementationOnce(later).mockImplementationOnce(later);
    void qc.invalidateQueries({ queryKey: ['order-token', WALLET] }); // 途中の取得
    fireEvent.click(btn);
    await waitFor(() => expect(answers).toHaveLength(2));
    view.unmount();
    await act(async () => answers[1]('b'.repeat(43))); // 再発行の返事
    await act(async () => answers[0](TOKEN)); // 前に送った取得の返事
    expect(qc.getQueryData(['order-token', WALLET])).toBe('b'.repeat(43));
  });

  it('再発行の返事の本文が届くのを待たずに、前のリンクの一覧を消す', async () => {
    fetchHold.token = TOKEN;
    const qc = new QueryClient();
    for (const kind of ['order-feed', 'order-calls']) qc.setQueryData([kind, TOKEN], []);
    renderPanel(qc);
    const btn = await screen.findByRole('button', { name: /再発行/ });
    fetchSpy.mockImplementationOnce(() => Promise.resolve({ ok: true, json: () => new Promise(() => {}) } as unknown as Response));
    fireEvent.click(btn);
    await waitFor(() => expect(qc.getQueryData(['order-feed', TOKEN])).toBeUndefined());
    expect(qc.getQueryData(['order-calls', TOKEN])).toBeUndefined();
  });

  it('再発行の返事の本文も取り直しも届かなければ、前のリンクを出さず案内する', async () => {
    Object.assign(fetchHold, { token: TOKEN, postBodyLost: true });
    renderPanel();
    const btn = await screen.findByRole('button', { name: /再発行/ });
    fetchHold.getOk = false;
    fireEvent.click(btn);
    expect(await screen.findByText(messages.OrderToken.loadError)).toBeInTheDocument();
    expect(screen.queryByLabelText('厨房')).toBeNull();
    expect(screen.queryByRole('button', { name: /リンクを発行/ })).toBeNull();
  });

  it.each([true, false])('再発行の返事が、画面を開き直した後の取り消しより遅れて届いても、無効なリンクを出さない (取り直しの成否 %s)', async (getOk) => {
    fetchHold.token = TOKEN;
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const first = renderPanel(qc);
    let answer!: (res: Response) => void;
    const btn = await screen.findByRole('button', { name: /再発行/ });
    fetchSpy.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(btn);
    await waitFor(() => expect(fetchSpy.mock.lastCall?.[1]?.method).toBe('POST'));
    first.unmount();
    renderPanel(qc);
    fireEvent.click(await screen.findByRole('button', { name: /取り消し/ }));
    await screen.findByRole('button', { name: /リンクを発行/ });
    fetchHold.getOk = getOk;
    await act(async () => answer({ ok: true, json: async () => ({ ok: true, token: 'b'.repeat(43) }) } as Response));
    if (getOk) expect(await screen.findByRole('button', { name: /リンクを発行/ })).toBeInTheDocument();
    else expect(await screen.findByText(messages.OrderToken.loadError, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByLabelText('厨房')).toBeNull();
  });

  it('前のリンクの受注の取得が途中でも、再発行の後に届いた一覧を戻さない', async () => {
    fetchHold.token = TOKEN;
    const qc = new QueryClient();
    let answer!: (orders: unknown[]) => void;
    void qc.prefetchQuery({ queryKey: ['order-feed', TOKEN], queryFn: () => new Promise<unknown[]>((resolve) => { answer = resolve; }) });
    renderPanel(qc);
    fireEvent.click(await screen.findByRole('button', { name: /再発行/ }));
    await waitFor(() => expect((screen.getByLabelText('厨房') as HTMLInputElement).value).toContain('b'.repeat(43)));
    await act(async () => answer([]));
    expect(qc.getQueryData(['order-feed', TOKEN])).toBeUndefined();
  });

  it('前回が未発行でも、通信が切れていて確かめ直せない間は「発行」を出さず案内する', async () => {
    const qc = new QueryClient();
    const first = renderPanel(qc);
    await screen.findByRole('button', { name: /リンクを発行/ });
    first.unmount();
    onlineManager.setOnline(false);
    renderPanel(qc);
    expect(await screen.findByText(messages.OrderToken.loadError)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /リンクを発行/ })).toBeNull();
  });

  it('操作が 401 なら、表示していたリンクも出さない', async () => {
    Object.assign(fetchHold, { token: TOKEN, postOk: false, failStatus: 401 });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /再発行/ }));
    await waitFor(() => expect(screen.queryByLabelText('厨房')).toBeNull());
    expect(screen.queryByRole('button', { name: /リンクを発行/ })).toBeNull();
  });

  it('発行の返事を待つ間に 401 で消えていたら、遅れて届いた返事のリンクを出さない', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    renderPanel(qc);
    let answer!: (res: Response) => void;
    const btn = await screen.findByRole('button', { name: /リンクを発行/ });
    fetchSpy.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(btn);
    await waitFor(() => expect(fetchSpy.mock.lastCall?.[1]?.method).toBe('POST'));
    act(() => forgetLastLoaded(qc, WALLET)); // 受注の定期取得が 401 を受けた
    fetchHold.getOk = false;
    await act(async () => answer({ ok: true, json: async () => ({ ok: true, token: 'b'.repeat(43) }) } as Response));
    expect(await screen.findByText(messages.OrderToken.loadError)).toBeInTheDocument();
    expect(screen.queryByLabelText('厨房')).toBeNull();
  });

  it('お客様の注文状況の取得 (同じ形のトークン) は、店員用リンクの操作で止めない', async () => {
    fetchHold.token = TOKEN;
    const qc = new QueryClient();
    let answer!: (status: string) => void;
    void qc.prefetchQuery({ queryKey: ['order-status', TOKEN], queryFn: () => new Promise<string>((resolve) => { answer = resolve; }) });
    renderPanel(qc);
    fireEvent.click(await screen.findByRole('button', { name: /再発行/ }));
    await waitFor(() => expect((screen.getByLabelText('厨房') as HTMLInputElement).value).toContain('b'.repeat(43)));
    await act(async () => answer('ready'));
    expect(qc.getQueryData(['order-status', TOKEN])).toBe('ready');
  });

  it('返事の形が合わなければ未発行と扱わない', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response));
    renderPanel();
    expect(await screen.findByText(messages.OrderToken.loadError)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /リンクを発行/ })).toBeNull();
  });

  it('失敗の案内は、次の別の操作が成功したら消える', async () => {
    Object.assign(fetchHold, { token: TOKEN, postOk: false });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /再発行/ }));
    await screen.findByText(messages.OrderToken.opError);
    fireEvent.click(await screen.findByRole('button', { name: /取り消し/ }));
    await screen.findByRole('button', { name: /リンクを発行/ });
    expect(screen.queryByText(messages.OrderToken.opError)).toBeNull();
  });

  it('再発行が失敗の返事でも server で済んでいれば、取り直して今のリンクを出し、前のリンクの一覧を消す', async () => {
    fetchHold.token = TOKEN;
    const qc = new QueryClient();
    qc.setQueryData(['order-feed', TOKEN], []);
    renderPanel(qc);
    const btn = await screen.findByRole('button', { name: /再発行/ });
    Object.assign(fetchHold, { postOk: false, token: 'c'.repeat(43) });
    fireEvent.click(btn);
    await waitFor(() => expect((screen.getByLabelText('厨房') as HTMLInputElement).value).toContain('c'.repeat(43)));
    expect(qc.getQueryData(['order-feed', TOKEN])).toBeUndefined();
  });

  it.each([['発行', null, /リンクを発行/, 'POST'], ['再発行', TOKEN, /再発行/, 'POST'], ['取消', TOKEN, /取り消し/, 'DELETE']])('通信が切れている間の%sはすぐ失敗にし、つながっても送らない', async (_, token, name, method) => {
    fetchHold.token = token;
    renderPanel();
    const btn = await screen.findByRole('button', { name });
    onlineManager.setOnline(false);
    fetchSpy.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
    fireEvent.click(btn);
    expect(await screen.findByText(messages.OrderToken.opError)).toBeInTheDocument();
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(fetchSpy.mock.lastCall?.[1]?.method).toBe('GET')); // つながった後は確かめ直すだけ
    expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === method)).toHaveLength(1);
    expect(fetchHold.token).toBe(token);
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
