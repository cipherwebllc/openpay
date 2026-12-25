// StorefrontPublishPanel を実描画で検証: SIWE 状態 / 所有 handle 取得 / 公開 POST の body /
// 固定URL 表示 / 公開済み表示 / メニュー未充足の無効化。env/useSiweSession/useOrigin/fetch をモック。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import type { StorefrontParts } from '@/lib/mobileOrder';
import type { Address } from 'viem';

const ADDR = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const ADDR2 = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const h = vi.hoisted(() => ({ refreshSession: vi.fn(), isSignedIn: true, enableShopsApi: false, isConnected: true, sessionAddress: undefined as string | undefined }));
vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: h.isConnected, address: h.isConnected ? ADDR : undefined }),
}));
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <button type="button">Connect wallet</button>,
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableHandles() {
        return true;
      },
      get enableShopsApi() {
        return h.enableShopsApi;
      },
    },
  };
});
vi.mock('@/hooks/useOrigin', () => ({ useOrigin: () => 'https://open-pay.jp' }));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: h.isSignedIn,
    // sessionAddress だけ残って isSignedIn=false = 別のウォレットのセッション (ウォレット切替直後) を表せる。
    sessionAddress: h.sessionAddress ?? (h.isSignedIn ? ADDR : null),
    refreshSession: h.refreshSession,
    signIn: vi.fn(),
    isSigningIn: false,
    signInError: null,
    signOut: vi.fn(),
    mismatch: false,
    isLoading: false,
  }),
}));

import { StorefrontPublishPanel } from '@/components/StorefrontPublishPanel';

const STORE: StorefrontParts = {
  chain: 'polygon',
  mode: 'storefront',
  feePayer: 'merchant',
  menu: [{ id: 'a', name: 'ブレンド', price: '500' }],
};
const STORE_WITH_TIME: StorefrontParts = {
  ...STORE,
  openFrom: '09:30',
  lastOrder: '21:30',
  minLeadMinutes: 20,
};
const CFG = { to: ADDR, methods: [{ token: 'jpyc', chain: 'polygon' }] };

function renderPanel(
  props: Partial<{
    storefront: StorefrontParts | null;
    receiver: Address | null;
    onGetHandle: () => void;
    onLoadStorefront: (parts: StorefrontParts, receiver: string) => void;
    canAutoLoad: boolean;
    accepting: boolean;
    onToggleAccepting: () => void;
    blockedReason: string;
    qc: QueryClient;
  }> = {},
) {
  const qc = props.qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // 公開ボタンは帯 (スマホ: 画面下・PC: プレビュー下) に描かれる。テストでは帯の置き場所を 1 つ渡す。
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  const view = renderWithIntl(
    <QueryClientProvider client={qc}>
      <StorefrontPublishPanel
        storefront={props.storefront === undefined ? STORE : props.storefront}
        receiver={props.receiver ?? null}
        onGetHandle={props.onGetHandle}
        onLoadStorefront={props.onLoadStorefront}
        canAutoLoad={props.canAutoLoad}
        accepting={props.accepting}
        onToggleAccepting={props.onToggleAccepting}
        barSlots={[slot]}
        blockedReason={props.blockedReason}
      />
    </QueryClientProvider>,
  );
  return Object.assign(view, { slot });
}

// 公開ボタンは帯に常に出る (読み込み中は押せない)。@handle の読み込みが終わって押せるようになるまで待つ。
async function readyButton(name: string) {
  const btn = await screen.findByRole('button', { name });
  await waitFor(() => expect(btn).toBeEnabled());
  return btn;
}

beforeEach(() => {
  h.isSignedIn = true;
  h.sessionAddress = undefined;
  h.enableShopsApi = false;
  h.isConnected = true;
  vi.unstubAllGlobals();
});

describe('StorefrontPublishPanel', () => {
  it('未サインインはサインインボタンを出す (handle 取得しない)', () => {
    h.isSignedIn = false;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
    expect(screen.getByText('サインインして公開')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled(); // mine query は未サインインで無効
  });

  it('ウォレット未接続では接続導線を出し、サインインボタンは出さない (P2)', () => {
    h.isSignedIn = false;
    h.isConnected = false;
    vi.stubGlobal('fetch', vi.fn());
    renderPanel();
    expect(screen.getByText('接続すると、サインインできます。')).toBeInTheDocument();
    // 未接続はボタン 1 つ (押すとウォレットの一覧を開く)。
    fireEvent.click(screen.getByRole('button', { name: 'ウォレットを接続' }));
    expect(screen.getByRole('button', { name: 'Connect wallet' })).toBeInTheDocument();
    expect(screen.queryByText('サインインして公開')).not.toBeInTheDocument();
  });

  it('handle 0件は @handle 取得導線を出す (onGetHandle 発火)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ handles: [] }) }),
    );
    const onGetHandle = vi.fn();
    renderPanel({ onGetHandle });
    expect(await screen.findByText(/先に @handle/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('プロフィールで @handle を取得'));
    expect(onGetHandle).toHaveBeenCalled();
  });

  it('handle を公開 → 時間系を含む POST 生バイトを送り固定URLを表示', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ ok: true, status: 'updated' }) }
        : { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE_WITH_TIME });
    const btn = await readyButton('公開する');
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());
    // POST body: handle + 既存 config 再送 + storefront。
    const post = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST');
    expect(post).toBeTruthy();
    const rawBody = (post![1] as RequestInit).body as string;
    expect(rawBody).toBe(
      `{"handle":"shop","config":{"to":"${ADDR}","methods":[{"token":"jpyc","chain":"polygon"}]},"storefront":{"chain":"polygon","mode":"storefront","feePayer":"merchant","menu":[{"id":"a","name":"ブレンド","price":"500"}],"openFrom":"09:30","lastOrder":"21:30","minLeadMinutes":20},"expectedUpdatedAt":100}`,
    );
    const body = JSON.parse(rawBody);
    expect(body.handle).toBe('shop');
    expect(body.config).toEqual(CFG);
    expect(body.storefront).toEqual(STORE_WITH_TIME);
    expect(body.expectedUpdatedAt).toBe(100);
    // 固定店舗 URL。
    expect(screen.getByText('https://open-pay.jp/@shop')).toBeInTheDocument();
  });

  it.each([[401, 1], [503, 0]])('公開は画面の本人を付けて送り、失敗 %i でサインインの状態を取り直す回数は %i', async (status, times) => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: false, status, json: async () => ({ ok: false, error: 'x' }) }
        : { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE_WITH_TIME });
    fireEvent.click(await readyButton('公開する'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const [, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(new Headers(init?.headers).get('x-openpay-wallet')).toBe(ADDR);
    await waitFor(() => expect(screen.getAllByText(/公開に失敗しました/).length).toBeGreaterThan(0));
    expect(h.refreshSession).toHaveBeenCalledTimes(times);
  });

  it('公開に失敗したら帯にも 1 行出す (画面下の帯から押した人が気づける)', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: false, status: 500, json: async () => ({ ok: false, error: 'kv' }) }
        : { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
    fireEvent.click(await readyButton('公開する'));
    expect(await screen.findByRole('alert')).toHaveTextContent('公開に失敗しました。時間をおいて再度お試しください。');
  });

  it('公開が 409 (別の端末で更新・削除した) なら「時間をおいて」ではなく再読込を案内し、自動では読み直さない', async () => {
    let reads = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { ok: false, status: 409, json: async () => ({ ok: false, error: 'conflict' }) };
      reads += 1;
      return { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderPanel({ qc });
    fireEvent.click(await readyButton('公開する'));
    // カードと帯の両方。
    await waitFor(() => expect(screen.getAllByText('別の端末で更新されました。再読込してください。')).toHaveLength(2));
    expect(within(view.slot).getByRole('alert')).toHaveTextContent('別の端末で更新されました。再読込してください。');
    expect(screen.queryByText(/時間をおいて再度お試しください/)).toBeNull();
    // 読み直すと、この画面に残った選択や上書きが最新の記録に重なるので、自動では読み直さない。
    await new Promise((r) => setTimeout(r, 0));
    expect(reads).toBe(1);
    // 開き直すまで押せない。通信が戻ったときなどに一覧が読み直されても押せないまま。
    expect(screen.getByRole('button', { name: '公開する' })).toBeDisabled();
    await act(async () => {
      await qc.invalidateQueries();
    });
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByRole('button', { name: '公開する' })).toBeDisabled();
  });

  it('公開に失敗した後に直すところ (値引き) ができたら、帯は前の失敗より先にその理由を出す', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: false, status: 500, json: async () => ({ ok: false, error: 'kv' }) }
        : { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) },
    );
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderPanel({ qc });
    fireEvent.click(await readyButton('公開する'));
    expect(await within(view.slot).findByRole('alert')).toHaveTextContent('公開に失敗しました');
    view.rerender(
      <QueryClientProvider client={qc}>
        <StorefrontPublishPanel
          storefront={STORE}
          receiver={null}
          barSlots={[view.slot]}
          blockedReason="値引きを直すか「なし」にしてください"
        />
      </QueryClientProvider>,
    );
    expect(within(view.slot).getByText('値引きを直すか「なし」にしてください')).toBeInTheDocument();
    expect(within(view.slot).queryByRole('alert')).toBeNull();
    expect(within(view.slot).getByRole('button', { name: '公開する' })).toBeDisabled();
  });

  it('受取先が変わる公開は、帯にも「受取先が変わります」と変更前 → 後を出す', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE, updatedAt: 100 }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { slot } = renderPanel({ receiver: ADDR2 as Address });
    await readyButton('公開を更新');
    expect(within(slot).getByText('受取先が変わります')).toBeInTheDocument();
    expect(within(slot).getByText('0x52d4…cA81 → 0xC02a…6Cc2')).toBeInTheDocument();
  });

  it('注文の受付のスイッチは、サインインして公開先の @handle が決まるまで出さない', () => {
    h.isSignedIn = false;
    renderPanel({ accepting: true, onToggleAccepting: vi.fn() });
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('サインイン後は注文の受付のスイッチを出し、名前に見えている文字を含める (掟 8)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) })));
    renderPanel({ accepting: false, onToggleAccepting: vi.fn() });
    expect(await screen.findByRole('switch', { name: '注文の受付 停止中' })).toHaveAttribute('aria-checked', 'false');
  });

  it('時間系未設定の店は従来の POST 生バイトから不変', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ ok: true, status: 'updated' }) }
        : { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE });
    fireEvent.click(await readyButton('公開する'));
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());

    const post = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect((post![1] as RequestInit).body).toBe(
      `{"handle":"shop","config":{"to":"${ADDR}","methods":[{"token":"jpyc","chain":"polygon"}]},"storefront":{"chain":"polygon","mode":"storefront","feePayer":"merchant","menu":[{"id":"a","name":"ブレンド","price":"500"}]},"expectedUpdatedAt":100}`,
    );
  });

  it('Shops API flag OFF は checkbox 非表示で従来 POST バイトを維持', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ ok: true, status: 'updated' }) }
        : { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE });
    const publishButton = await readyButton('公開する');
    expect(
      screen.queryByRole('checkbox', {
        name: 'AI エージェント検索に掲載する（Shops API）',
      }),
    ).not.toBeInTheDocument();
    fireEvent.click(publishButton);
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());
    const post = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect((post![1] as RequestInit).body).toBe(
      `{"handle":"shop","config":{"to":"${ADDR}","methods":[{"token":"jpyc","chain":"polygon"}]},"storefront":{"chain":"polygon","mode":"storefront","feePayer":"merchant","menu":[{"id":"a","name":"ブレンド","price":"500"}]},"expectedUpdatedAt":100}`,
    );
  });

  it('Shops API flag ON でも checkbox 既定 OFF は従来 POST バイト不変', async () => {
    h.enableShopsApi = true;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ ok: true, status: 'updated' }) }
        : { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE });
    const checkbox = await screen.findByRole('checkbox', {
      name: 'AI エージェント検索に掲載する（Shops API）',
    });
    expect(checkbox).not.toBeChecked();
    expect(
      screen.getByText(
        '掲載すると、店名・紹介文・住所・営業時間・メニュー概要・受付状況が、OpenPay の有料 API を通じて第三者の AI エージェントやアプリに提供されます。電話番号は提供されません。解除はこのチェックを外して公開を更新（反映まで最大 90 秒ほど）。住所が自宅を兼ねる場合は掲載前にご確認ください。',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '公開する' }));
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());
    const post = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect((post![1] as RequestInit).body).toBe(
      `{"handle":"shop","config":{"to":"${ADDR}","methods":[{"token":"jpyc","chain":"polygon"}]},"storefront":{"chain":"polygon","mode":"storefront","feePayer":"merchant","menu":[{"id":"a","name":"ブレンド","price":"500"}]},"expectedUpdatedAt":100}`,
    );
  });

  it('Shops API checkbox を明示 ON にしたときだけ agentListing:true を POST 生バイトへ追加', async () => {
    h.enableShopsApi = true;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ ok: true, status: 'updated' }) }
        : { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE });
    fireEvent.click(
      await screen.findByRole('checkbox', {
        name: 'AI エージェント検索に掲載する（Shops API）',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: '公開する' }));
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());
    const post = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect((post![1] as RequestInit).body).toBe(
      `{"handle":"shop","config":{"to":"${ADDR}","methods":[{"token":"jpyc","chain":"polygon"}]},"storefront":{"chain":"polygon","mode":"storefront","feePayer":"merchant","menu":[{"id":"a","name":"ブレンド","price":"500"}],"agentListing":true},"expectedUpdatedAt":100}`,
    );
  });

  it('ビルダーの受取先が現 config.to と異なる → config.to を新受取先に更新して POST (他 config は保持) + 差分注記', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ ok: true, status: 'updated' }) }
        : {
            ok: true,
            status: 200,
            json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }),
          },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE, receiver: ADDR2 });
    const btn = await readyButton('公開する');
    // 現 config.to (ADDR) と異なるので「X→Y に更新」注記が出る。
    expect(screen.getByText(/更新して公開します/)).toBeInTheDocument();
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());
    const post = fetchMock.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === 'POST',
    );
    const body = JSON.parse((post![1] as RequestInit).body as string);
    expect(body.config.to).toBe(ADDR2); // 受取先が更新される
    expect(body.config.methods).toEqual(CFG.methods); // 他フィールドは保持
    expect(body.storefront).toEqual(STORE);
  });

  it('ビルダーの受取先が現 config.to と同一 → config を変更せず維持 (config.to 温存)', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ ok: true, status: 'updated' }) }
        : {
            ok: true,
            status: 200,
            json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }),
          },
    );
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE, receiver: ADDR }); // = 現 config.to と同一
    const btn = await readyButton('公開する');
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());
    const post = fetchMock.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === 'POST',
    );
    const body = JSON.parse((post![1] as RequestInit).body as string);
    expect(body.config).toEqual(CFG);
  });

  it('公開済み handle は「公開を更新」+ 公開中のチップを出す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE }] }),
      }),
    );
    renderPanel({ storefront: STORE });
    expect(await readyButton('公開を更新')).toBeInTheDocument();
    expect(within(screen.getByTestId('storefront-publish-status')).getByText('公開中')).toBeInTheDocument();
  });

  it('公開済み + 下書き同値 → 公開中チップのみ (正規化後の偽差分なし)', async () => {
    const updatedAt = Date.now() - 2 * 60 * 60 * 1_000;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          handles: [{ handle: 'shop', config: CFG, storefront: STORE, updatedAt }],
        }),
      }),
    );
    renderPanel({ storefront: { ...STORE, tagline: undefined } });
    const status = await screen.findByTestId('storefront-publish-status');
    expect(within(status).getByText('公開中')).toBeInTheDocument();
    expect(within(status).getByText('2 時間前')).toBeInTheDocument();
    expect(within(status).queryByText('未公開の変更があります')).not.toBeInTheDocument();
  });

  it('公開済み + storefront 下書き変更 → 未公開の変更があります', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          handles: [{ handle: 'shop', config: CFG, storefront: STORE, updatedAt: Date.now() }],
        }),
      }),
    );
    renderPanel({
      storefront: { ...STORE, menu: [{ ...STORE.menu[0], price: '550' }] },
    });
    const status = await screen.findByTestId('storefront-publish-status');
    expect(within(status).getByText('公開中')).toBeInTheDocument();
    expect(within(status).getByText('未公開の変更があります')).toBeInTheDocument();
  });

  it('公開済み agentListing の JSON round-trip を復元し、checkbox 差分を未公開変更にする', async () => {
    h.enableShopsApi = true;
    const published = JSON.parse(
      JSON.stringify({ ...STORE, agentListing: true }),
    ) as StorefrontParts;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          handles: [{ handle: 'shop', config: CFG, storefront: published, updatedAt: Date.now() }],
        }),
      }),
    );
    renderPanel({ storefront: STORE });
    const checkbox = await screen.findByRole('checkbox', {
      name: 'AI エージェント検索に掲載する（Shops API）',
    });
    expect(checkbox).toBeChecked();
    const status = screen.getByTestId('storefront-publish-status');
    expect(within(status).queryByText('未公開の変更があります')).not.toBeInTheDocument();
    fireEvent.click(checkbox);
    expect(within(status).getByText('未公開の変更があります')).toBeInTheDocument();
  });

  it('公開済み JSON round-trip から時間系だけ変わると未公開の変更として表示する', async () => {
    const published = JSON.parse(JSON.stringify(STORE_WITH_TIME)) as StorefrontParts;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          handles: [{ handle: 'shop', config: CFG, storefront: published, updatedAt: Date.now() }],
        }),
      }),
    );
    renderPanel({ storefront: { ...STORE_WITH_TIME, minLeadMinutes: 30 } });
    const status = await screen.findByTestId('storefront-publish-status');
    expect(within(status).getByText('公開中')).toBeInTheDocument();
    expect(within(status).getByText('未公開の変更があります')).toBeInTheDocument();
  });

  it('公開済み + 受取先変更 → 既存警告とステータスの両方に未公開差分を出す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          handles: [{ handle: 'shop', config: CFG, storefront: STORE, updatedAt: Date.now() }],
        }),
      }),
    );
    renderPanel({ storefront: STORE, receiver: ADDR2 });
    const status = await screen.findByTestId('storefront-publish-status');
    expect(within(status).getByText('未公開の変更があります')).toBeInTheDocument();
    expect(screen.getByText(/更新して公開します/)).toBeInTheDocument();
  });

  it('storefront 無し → 未公開チップ', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: Date.now() }] }),
      }),
    );
    renderPanel({ storefront: STORE });
    const status = await screen.findByTestId('storefront-publish-status');
    expect(within(status).getByText('未公開')).toBeInTheDocument();
    expect(within(status).queryByText('未公開の変更があります')).not.toBeInTheDocument();
  });

  it('currentParts=null は受取先が異なっても差分判定せず、公開中チップのみ', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          handles: [{ handle: 'shop', config: CFG, storefront: STORE, updatedAt: Date.now() }],
        }),
      }),
    );
    renderPanel({ storefront: null, receiver: ADDR2 });
    const status = await screen.findByTestId('storefront-publish-status');
    expect(within(status).getByText('公開中')).toBeInTheDocument();
    expect(within(status).queryByText('未公開の変更があります')).not.toBeInTheDocument();
  });

  it('公開成功後 → 公開中 · たった今 + 変更なしへ遷移', async () => {
    let published = false;
    const updatedAt = Date.now();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        published = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, status: 'updated', updatedAt }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          handles: [
            {
              handle: 'shop',
              config: CFG,
              storefront: published ? STORE : undefined,
              updatedAt: published ? updatedAt : 100,
            },
          ],
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ storefront: STORE });
    fireEvent.click(await readyButton('公開する'));
    const status = await screen.findByTestId('storefront-publish-status');
    await waitFor(() => expect(within(status).getByText('公開中')).toBeInTheDocument());
    expect(within(status).getByText('たった今')).toBeInTheDocument();
    expect(within(status).queryByText('未公開の変更があります')).not.toBeInTheDocument();
  });

  it('公開済み handle は固定 URL + コピー/開く/QR を再公開せずに提示 (@handle が唯一の共有導線)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE }] }),
      }),
    );
    renderPanel({ storefront: STORE });
    expect(await screen.findByText('https://open-pay.jp/@shop')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'QR を表示' })).toBeInTheDocument();
  });

  it('QR を表示 → プラカードを開き 店名 (config.name fallback) と受取チェーンを描画', async () => {
    // STORE は shopName 未設定 → placard は config.name へ fallback。chain='polygon' → 'Polygon'。
    const cfgNamed = { ...CFG, name: 'ヤマダ珈琲' };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: cfgNamed, storefront: STORE }] }),
      }),
    );
    renderPanel({ storefront: STORE });
    fireEvent.click(await screen.findByRole('button', { name: 'QR を表示' }));
    // プラカード (dialog) が開く。
    const dialog = await screen.findByRole('dialog', { name: '卓上プラカード (印刷用)' });
    expect(dialog).toBeInTheDocument();
    // 店名は storefront.shopName 無 → config.name にフォールバック。
    expect(screen.getByRole('heading', { name: 'ヤマダ珈琲' })).toBeInTheDocument();
    // 対応ネットワークは単一 chain='polygon' → ラベル 'Polygon'。お支払いは JPYC のみを明示。
    expect(screen.getByText('お支払いは JPYC のみ')).toBeInTheDocument();
    expect(screen.getByText('対応ネットワーク：')).toBeInTheDocument();
    expect(screen.getByText('Polygon')).toBeInTheDocument();
  });

  it('メニュー未充足 (storefront=null) は公開ボタンを無効化し注記', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG }] }),
      }),
    );
    renderPanel({ storefront: null });
    // 読み込みが終わってもメニューが無いので押せないまま (理由は帯とカードに出る)。
    expect(await screen.findByText(/公開するには有効な JPYC 商品/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '公開する' })).toBeDisabled();
    expect(screen.getByText('レジで商品を 1 つ追加すると公開できます')).toBeInTheDocument();
  });

  it('下書きに直すところ (値引きが範囲外など) があれば、公開ボタンを無効化して理由を出す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG }] }),
      }),
    );
    renderPanel({ blockedReason: '値引きを直すか「なし」にしてください' });
    expect(await screen.findByText('値引きを直すか「なし」にしてください')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '公開する' })).toBeDisabled();
  });

  it('HandleClaim が先に埋めた {handles,max} 形の共有 cache を読んでも落ちない (キー共有・回帰)', async () => {
    // profile タブで HandleClaimPanel が先に ['handle-mine', addr] を {handles,max} で埋めた状態を再現。
    // 修正前は handles がオブジェクトのまま handles.find が呼ばれてクラッシュしていた。
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['handle-mine', ADDR], { handles: [{ handle: 'shop', config: CFG }], max: 3 });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG }], max: 3 }),
      }),
    );
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    renderWithIntl(
      <QueryClientProvider client={qc}>
        <StorefrontPublishPanel storefront={STORE} receiver={null} barSlots={[slot]} />
      </QueryClientProvider>,
    );
    // クラッシュせず公開ボタンが押せる (handles は配列として読まれる)。
    expect(await readyButton('公開する')).toBeInTheDocument();
  });

  it('handle 読み込みエラー (502) は正直にエラー表示 (0件と偽装しない)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 502, json: async () => ({ error: 'kv_error' }) }),
    );
    renderPanel();
    // カードと帯の両方に出る (0 件と偽装しない)。
    expect((await screen.findAllByText(/読み込みに失敗/)).length).toBeGreaterThan(0);
    expect(screen.queryByText('先に @handle（恒久リンク）を取得してください。')).toBeNull();
  });

  it('下書きが公開中と違うときは「編集（読み込む）」→確認→onLoadStorefront(parts, receiver) を呼ぶ', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE }] }),
      }),
    );
    const onLoadStorefront = vi.fn();
    renderPanel({ storefront: { ...STORE, shopName: '別の端末の下書き' }, onLoadStorefront });
    fireEvent.click(await screen.findByRole('button', { name: '編集（公開中の内容を読み込む）' }));
    // 確認 → 読み込む。
    fireEvent.click(screen.getByRole('button', { name: '読み込む' }));
    expect(onLoadStorefront).toHaveBeenCalledWith(STORE, CFG.to);
  });

  it('下書きが公開中と同じなら「編集（読み込む）」は出さない (戻す必要が無い)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE }] }),
      }),
    );
    renderPanel({ storefront: STORE, onLoadStorefront: vi.fn() });
    expect(await readyButton('公開を更新')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '編集（公開中の内容を読み込む）' })).toBeNull();
  });

  it('この端末が手付かずなら、公開中の店 (1 つ) を確認なしで 1 回だけ読み込む', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE }] }),
      }),
    );
    const onLoadStorefront = vi.fn();
    renderPanel({ storefront: null, onLoadStorefront, canAutoLoad: true });
    await waitFor(() => expect(onLoadStorefront).toHaveBeenCalledWith(STORE, CFG.to));
    expect(onLoadStorefront).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('公開中の内容をこの端末に読み込みました。')).toBeInTheDocument();
  });

  it('読み込みの確認は、下書きに手を入れたら消す (状態カードを公開状態だけに戻す)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE }] }),
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const panel = (storefront: StorefrontParts) => (
      <QueryClientProvider client={qc}>
        <StorefrontPublishPanel storefront={storefront} receiver={null} onLoadStorefront={vi.fn()} canAutoLoad barSlots={[slot]} />
      </QueryClientProvider>
    );
    const view = renderWithIntl(panel(STORE));
    expect(await screen.findByText('公開中の内容をこの端末に読み込みました。')).toBeInTheDocument();
    view.rerender(panel({ ...STORE, menu: [{ id: 'a', name: 'ブレンド', price: '550' }] }));
    await waitFor(() => expect(screen.queryByText('公開中の内容をこの端末に読み込みました。')).toBeNull());
    expect(screen.getAllByText('未公開の変更があります').length).toBeGreaterThan(0);
  });

  it('この端末に手が入っている・公開中の店が 2 つ以上なら、自動では読み込まない', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          handles: [
            { handle: 'shop', config: CFG, storefront: STORE },
            { handle: 'shop2', config: CFG, storefront: STORE },
          ],
        }),
      }),
    );
    const onLoadStorefront = vi.fn();
    const first = renderPanel({ storefront: null, onLoadStorefront, canAutoLoad: true });
    expect(await screen.findByRole('combobox', { name: '公開先の @handle' })).toBeInTheDocument();
    expect(onLoadStorefront).not.toHaveBeenCalled();
    first.unmount();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE }] }),
      }),
    );
    renderPanel({ storefront: null, onLoadStorefront, canAutoLoad: false });
    expect(await screen.findByText('https://open-pay.jp/@shop')).toBeInTheDocument();
    expect(onLoadStorefront).not.toHaveBeenCalled();
  });

  it('別のウォレットのセッション (接続中と一致しない) では、残っている一覧から自動で読み込まない', async () => {
    h.isSignedIn = false;
    h.sessionAddress = ADDR;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['handle-mine', ADDR], { handles: [{ handle: 'shop', config: CFG, storefront: STORE }], max: 3 });
    const onLoadStorefront = vi.fn();
    renderPanel({ storefront: null, onLoadStorefront, canAutoLoad: true, qc });
    await screen.findByRole('button', { name: 'サインインして公開' });
    expect(onLoadStorefront).not.toHaveBeenCalled();
  });

  it('この端末のメニューが空でも、公開中の内容を読み込んで戻せる', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, storefront: STORE }] }),
      }),
    );
    const onLoadStorefront = vi.fn();
    renderPanel({ storefront: null, onLoadStorefront });
    fireEvent.click(await screen.findByRole('button', { name: '編集（公開中の内容を読み込む）' }));
    fireEvent.click(screen.getByRole('button', { name: '読み込む' }));
    expect(onLoadStorefront).toHaveBeenCalledWith(STORE, CFG.to);
  });

  it('未公開 handle は編集（読み込む）ボタンを出さない', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG }] }),
      }),
    );
    renderPanel({ storefront: STORE, onLoadStorefront: vi.fn() });
    await readyButton('公開する');
    expect(
      screen.queryByRole('button', { name: '編集（公開中の内容を読み込む）' }),
    ).not.toBeInTheDocument();
  });

  it('Shops API 同意の法的文言は details 格納でも一字不変で DOM に常在し、既定は折りたたみ', async () => {
    h.enableShopsApi = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }),
      })),
    );
    renderPanel({ storefront: STORE });
    await screen.findByRole('checkbox', {
      name: 'AI エージェント検索に掲載する（Shops API）',
    });
    // 法的同意文はトグル開閉に依存せず常に DOM に存在する (一字不変フェンス)
    const consent = screen.getByText(
      '掲載すると、店名・紹介文・住所・営業時間・メニュー概要・受付状況が、OpenPay の有料 API を通じて第三者の AI エージェントやアプリに提供されます。電話番号は提供されません。解除はこのチェックを外して公開を更新（反映まで最大 90 秒ほど）。住所が自宅を兼ねる場合は掲載前にご確認ください。',
    );
    const details = consent.closest('details');
    expect(details).not.toBeNull();
    // 既定は折りたたみ (右カラム縦長化の実報告対策)。summary から展開できる。
    expect(details!.open).toBe(false);
    fireEvent.click(screen.getByText('提供項目と解除方法'));
    await waitFor(() => expect(details!.open).toBe(true));
  });
});

// 公開できたが AI エージェント検索に載らなかったとき (運営が外した掲載・掲載数の上限) の 1 文 (外部の監査 M-05)。
// 文言は 2026-11-30 に user 承認 (一字不変で固定する)。
describe('StorefrontPublishPanel: 検索に載らなかったときの 1 文', () => {
  const DELISTED_NOTE =
    'お店は公開しましたが、AI エージェント検索への掲載は運営が止めているため、検索には載りません（お店のページと注文はそのまま使えます）。心当たりがない場合は運営へお問い合わせください。';
  const FULL_NOTE =
    'お店は公開しましたが、AI エージェント検索の掲載数が上限に達しているため、今は検索に載りません（お店のページと注文はそのまま使えます）。しばらくしてから公開を更新すると、空きがあれば載ります。';

  function stubPublish(listing: string | undefined, handles: unknown[] = [{ handle: 'shop', config: CFG, updatedAt: 100 }]) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'POST'
          ? {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, status: 'updated', updatedAt: 200, ...(listing ? { listing } : {}) }),
            }
          : { ok: true, status: 200, json: async () => ({ handles }) },
      ),
    );
  }

  it.each([
    ['delisted', DELISTED_NOTE, FULL_NOTE],
    ['index_full', FULL_NOTE, DELISTED_NOTE],
  ])('listing=%s → 「公開しました」の下にその 1 文だけを出す', async (listing, shown, other) => {
    stubPublish(listing);
    renderPanel({ storefront: STORE });
    fireEvent.click(await readyButton('公開する'));
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());
    expect(screen.getByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(other)).toBeNull();
  });

  it.each([[undefined], ['something_else']])('listing=%s → どちらの 1 文も出さない', async (listing) => {
    stubPublish(listing);
    renderPanel({ storefront: STORE });
    fireEvent.click(await readyButton('公開する'));
    await waitFor(() => expect(screen.getByText('公開しました 🎉')).toBeInTheDocument());
    expect(screen.queryByText(DELISTED_NOTE)).toBeNull();
    expect(screen.queryByText(FULL_NOTE)).toBeNull();
  });

  it('公開した @handle と別の @handle を選ぶと出さない (別のお店の結果を見せない)・戻すとまた出る', async () => {
    stubPublish('delisted', [
      { handle: 'shop', config: CFG, updatedAt: 100 },
      { handle: 'shop2', config: CFG, updatedAt: 100 },
    ]);
    renderPanel({ storefront: STORE });
    fireEvent.click(await readyButton('公開する'));
    await waitFor(() => expect(screen.getByText(DELISTED_NOTE)).toBeInTheDocument());
    const select = screen.getByRole('combobox', { name: '公開先の @handle' });
    fireEvent.change(select, { target: { value: 'shop2' } });
    await waitFor(() => expect(screen.queryByText(DELISTED_NOTE)).toBeNull());
    fireEvent.change(select, { target: { value: 'shop' } });
    expect(await screen.findByText(DELISTED_NOTE)).toBeInTheDocument();
  });

  it('次に公開を押すと、その応答に listing が無ければ消える・失敗したときも消える', async () => {
    const replies = [
      { ok: true, status: 200, body: { ok: true, status: 'updated', updatedAt: 200, listing: 'delisted' } },
      { ok: true, status: 200, body: { ok: true, status: 'updated', updatedAt: 300 } },
      { ok: true, status: 200, body: { ok: true, status: 'updated', updatedAt: 400, listing: 'index_full' } },
      { ok: false, status: 503, body: { ok: false, error: 'kv_error' } },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const next = replies.shift()!;
          return { ok: next.ok, status: next.status, json: async () => next.body };
        }
        return { ok: true, status: 200, json: async () => ({ handles: [{ handle: 'shop', config: CFG, updatedAt: 100 }] }) };
      }),
    );
    renderPanel({ storefront: STORE });
    fireEvent.click(await readyButton('公開する'));
    expect(await screen.findByText(DELISTED_NOTE)).toBeInTheDocument();
    // 送っている間は「公開しました」も 1 文も出ない。2 回目の応答が届いて「公開しました」が出た状態で、どちらの 1 文も無いことを
    // 1 つの waitFor で確かめる (送っている間に消えただけで通らないように)。
    fireEvent.click(await readyButton('公開する'));
    await waitFor(() => {
      expect(screen.getByText('公開しました 🎉')).toBeInTheDocument();
      expect(screen.queryByText(DELISTED_NOTE)).toBeNull();
      expect(screen.queryByText(FULL_NOTE)).toBeNull();
    });
    fireEvent.click(await readyButton('公開する'));
    expect(await screen.findByText(FULL_NOTE)).toBeInTheDocument();
    // 4 回目は失敗: 帯の失敗の表示 (role=alert) が出るまで待ってから、1 文と「公開しました」が無いことを見る。
    fireEvent.click(await readyButton('公開する'));
    expect(await screen.findByRole('alert')).toHaveTextContent('公開に失敗しました');
    expect(screen.queryByText(FULL_NOTE)).toBeNull();
    expect(screen.queryByText(DELISTED_NOTE)).toBeNull();
    expect(screen.queryByText('公開しました 🎉')).toBeNull();
  });

  it.each([
    [
      'delisted',
      'Your shop is published, but OpenPay has stopped listing it in AI agent search, so it will not appear in search results (your shop page and orders still work). If you think this is a mistake, please contact OpenPay.',
    ],
    [
      'index_full',
      'Your shop is published, but AI agent search has reached its listing limit, so it will not appear in search results for now (your shop page and orders still work). Update the published shop again later and it will be listed if there is space.',
    ],
  ])('en: listing=%s の 1 文の英語', async (listing, text) => {
    stubPublish(listing);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    renderWithIntl(
      <QueryClientProvider client={qc}>
        <StorefrontPublishPanel storefront={STORE} receiver={null} barSlots={[slot]} />
      </QueryClientProvider>,
      { locale: 'en' },
    );
    const btn = await screen.findByRole('button', { name: 'Publish' });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});

it('通信が切れて待つ間に別の店を選んでも、押したときの店に、押したときの内容で公開する', async () => {
  const shop = (handle: string, to: string, name: string, updatedAt: number) => ({
    handle,
    config: { ...CFG, to },
    storefront: { ...STORE, menu: [{ id: 'a', name, price: '500' }] },
    updatedAt,
  });
  const posts: unknown[] = [];
  global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ handles: [shop('shop-a', ADDR, 'A の品', 1), shop('shop-b', ADDR2, 'B の品', 2)], max: 5 });
    posts.push({ ...JSON.parse(String(init.body)), wallet: new Headers(init.headers).get('x-openpay-wallet') });
    return Response.json({ ok: true, updatedAt: 9 });
  }) as unknown as typeof fetch;
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  const qc = new QueryClient();
  const ui = (storefront: StorefrontParts, receiver: Address) => (
    <QueryClientProvider client={qc}>
      <StorefrontPublishPanel storefront={storefront} receiver={receiver} barSlots={[slot]} />
    </QueryClientProvider>
  );
  const view = renderWithIntl(ui(STORE, ADDR));
  const button = await readyButton('公開を更新');
  try {
    act(() => onlineManager.setOnline(false));
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    expect(posts).toHaveLength(0);
    // 待つ間に、下書き・受取先・店・サインイン中の本人が替わる。
    h.sessionAddress = ADDR2;
    qc.setQueryData(['handle-mine', ADDR2], { handles: [shop('shop-a', ADDR2, '別の本人の品', 5), shop('shop-b', ADDR2, 'B の品', 2)], max: 5 });
    view.rerender(ui({ ...STORE, menu: [{ id: 'a', name: '後の下書き', price: '900' }] }, ADDR2));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'shop-b' } });
  } finally {
    act(() => onlineManager.setOnline(true));
  }
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toMatchObject({
    handle: 'shop-a',
    config: { to: ADDR },
    storefront: { menu: [{ name: 'ブレンド' }] },
    expectedUpdatedAt: 1,
    wallet: ADDR,
  });
  await waitFor(() => expect(qc.getQueryData(['handle-mine', ADDR])).toMatchObject({ handles: [{ handle: 'shop-a', updatedAt: 9 }, {}] }));
  expect(qc.getQueryData(['handle-mine', ADDR2])).not.toMatchObject({ handles: [{ updatedAt: 9 }, {}] });
  await waitFor(() => expect(button).toBeEnabled());
  // 公開したのは shop-a。選んでいる shop-b の成功としては出さない。
  expect(screen.queryByText('公開しました 🎉')).toBeNull();
});

it('公開した後に未公開の店を選んだら、その店を公開済みとして出さない', async () => {
  global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
    init?.method === 'POST'
      ? Response.json({ ok: true, updatedAt: 9 })
      : Response.json({ handles: [{ handle: 'shop-a', config: CFG, updatedAt: 1 }, { handle: 'shop-b', config: CFG, updatedAt: 2 }], max: 5 }),
  ) as unknown as typeof fetch;
  renderPanel();
  fireEvent.click(await readyButton('公開する'));
  expect(await screen.findByText('公開しました 🎉')).toBeInTheDocument();
  expect(screen.getByText('https://open-pay.jp/@shop-a')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'shop-b' } });
  expect(screen.queryByText('公開しました 🎉')).toBeNull();
  expect(screen.queryByText('https://open-pay.jp/@shop-b')).toBeNull();
});
