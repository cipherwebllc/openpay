import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '@/tests/_helpers/i18n';

const ADDRESS = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const state = vi.hoisted(() => ({
  isConnected: true,
  walletAddress: '0x52d4901142e2B5680027da5EB47C86CB02a3cA81' as string | undefined,
  signInError: null as string | null,
  enabled: true,
  licenseEnabled: false,
  deliveryEnabled: false,
  isSignedIn: true,
  sessionAddress: '0x52d4901142e2B5680027da5EB47C86CB02a3cA81',
}));
const signIn = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableStoreDeliveryTicketUi() { return state.enabled && state.deliveryEnabled; },
      get enableLicenseNftUi() { return state.enabled && state.licenseEnabled; },
      get enableCreatorStoreUi() {
        return state.enabled;
      },
    },
  };
});

vi.mock('@/hooks/useStoreCacheScope', () => ({
  // scope hook は wagmi/QueryClient に依存するため component テストでは no-op (専用テストで検証)
  useStoreCacheScope: () => {},
}));

vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: state.isConnected, address: state.walletAddress }),
}));
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <button type="button">Connect wallet</button>,
}));

vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: state.isSignedIn,
    sessionAddress: state.isSignedIn ? state.sessionAddress : null,
    signIn,
    isSigningIn: false,
    signInError: state.signInError,
    signOut: vi.fn(),
    mismatch: false,
    isLoading: false,
  }),
}));

import { CreatorStoreSellerPanel } from '@/components/CreatorStoreSellerPanel';

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

/** 「新しい商品」の行を開く (商品のフォームは畳んで置いてある)。 */
function openEditor() {
  fireEvent.click(screen.getByRole('heading', { name: '新しい商品' }));
}

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderWithIntl(
    <QueryClientProvider client={queryClient}>
      <CreatorStoreSellerPanel />
    </QueryClientProvider>,
    { locale: 'ja' },
  );
}

afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
  state.isConnected = true;
  state.walletAddress = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
  state.signInError = null;
  state.enabled = true;
  state.licenseEnabled = false;
  state.deliveryEnabled = false;
  state.isSignedIn = true;
  state.sessionAddress = ADDRESS;
  signIn.mockClear();
  vi.unstubAllGlobals();
});

const CONFIRM = '保存していない入力があります。入力を捨てて、別の商品を編集しますか？';
const product = (id: string, title: string, saleActive = false) => ({
  id, payTo: ADDRESS, title, priceJpyc: '1000', contentKind: 'url', label: 'download', saleActive, contentAvailable: true, createdAt: 1, updatedAt: 1,
});
const title = () => screen.getByLabelText('商品名');
const type = (value: string) => fireEvent.change(title(), { target: { value } });
const edit = (index: number) => fireEvent.click(screen.getAllByRole('button', { name: '編集' })[index]);

/** 商品 A・B のある画面。 */
async function setup({ confirmed = false, missingB = false, listFails = () => false, saving, versionB = 1, toggleBFails = false }: { confirmed?: boolean; missingB?: boolean; listFails?: () => boolean; saving?: Promise<void>; versionB?: number; toggleBFails?: boolean } = {}) {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(confirmed);
  const items = { h_a: product('h_a', '商品A'), h_b: { ...product('h_b', '商品B'), updatedAt: versionB } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'S', contact: 's@example.com', updatedAt: 1 } });
    const id = (['h_a', 'h_b'] as const).find((key) => url.endsWith(key));
    if (init?.method === 'POST') {
      await saving;
      return response({ ok: true, product: product('h_c', '新しい商品A') }, 201);
    }
    if (id === undefined) return listFails() ? response({ ok: false, error: 'x' }, 500) : response({ ok: true, products: Object.values(items), max: 12 });
    if (init?.method === 'PATCH') {
      const { title: nextTitle, saleActive } = JSON.parse(String(init.body)) as { title?: string; saleActive?: boolean };
      if (nextTitle !== undefined) await saving;
      else if (id === 'h_b' && toggleBFails) return response({ ok: false, error: 'toggle_failed' }, 400);
      items[id] = { ...items[id], title: nextTitle ?? items[id].title, saleActive: saleActive ?? items[id].saleActive, updatedAt: 2 };
      return response({ ok: true, product: items[id] });
    }
    if (id === 'h_b' && missingB) return response({ ok: false, error: 'not_found' }, 404);
    return response({ ok: true, product: items[id], content: { kind: 'url', value: 'https://example.com/file' } });
  }));
  renderPanel();
  await screen.findAllByRole('button', { name: '編集' });
  return confirm;
}
const openA = async () => {
  edit(0);
  await waitFor(() => expect(title()).toHaveValue('商品A'));
};

describe('別の商品の「編集」を押したとき、未保存の入力を黙って消さない', () => {
  it.each([['編集中の商品', openA], ['新しい商品の下書き', async () => openEditor()]])('%s: 断れば入力が残る', async (_name, start) => {
    const confirm = await setup();
    await start();
    type('書きかけ');
    edit(1);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(CONFIRM);
    await act(async () => { await Promise.resolve(); });
    expect(fetch).not.toHaveBeenCalledWith('/api/store/products/h_b', expect.anything());
    expect(title()).toHaveValue('書きかけ');
  });

  it('捨ててよいと答えれば、別の商品が開き、次は尋ねない', async () => {
    const confirm = await setup({ confirmed: true });
    openEditor();
    type('書きかけ');
    edit(1);
    await waitFor(() => expect(title()).toHaveValue('商品B'));
    edit(0);
    await waitFor(() => expect(title()).toHaveValue('商品A'));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('一覧で販売を切り替えても、ほかの未保存の入力は残っているので尋ねる', async () => {
    const confirm = await setup();
    await openA();
    type('書きかけ');
    const sale = screen.getAllByRole('checkbox').find((box) => box.closest('li'))!;
    fireEvent.click(sale);
    await waitFor(() => expect(sale).toBeChecked());
    await waitFor(() => expect(screen.getAllByRole('button', { name: '編集' })[1]).toBeEnabled());
    edit(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(title()).toHaveValue('書きかけ');
  });

  it('捨ててよいと答えた後に読み込みが失敗したら、残った入力を次も尋ねる', async () => {
    const confirm = await setup({ confirmed: true, missingB: true });
    openEditor();
    type('書きかけ');
    edit(1);
    await screen.findByText(/編集内容を読み込めませんでした|content_unavailable|not_found/);
    expect(title()).toHaveValue('書きかけ');
    edit(1);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('商品名以外の欄だけを変えていても尋ねる', async () => {
    const confirm = await setup();
    await openA();
    fireEvent.change(screen.getByLabelText('説明 (任意)'), { target: { value: '書きかけの説明' } });
    edit(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('保存を押した同じ tick で別の商品を開いたら、遅れて届いた保存の結果で、その商品を未保存と取り違えない', async () => {
    let failing = false;
    let saved = () => {};
    const confirm = await setup({ listFails: () => failing, saving: new Promise((done) => { saved = done; }) });
    await openA();
    const editB = screen.getAllByRole('button', { name: '編集' })[1];
    title().closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    editB.click();
    await waitFor(() => expect(title()).toHaveValue('商品B'));
    failing = true;
    await act(async () => { saved(); await Promise.resolve(); });
    const retry = await screen.findByText('再試行');
    failing = false;
    fireEvent.click(retry);
    await waitFor(() => expect(title()).toHaveValue('商品B'));
    edit(0);
    await waitFor(() => expect(title()).toHaveValue('商品A'));
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([['編集の保存', openA, 'h_a'], ['新しい商品の登録', async () => { openEditor(); type('新しい商品A'); }, null]] as const)('%s を押した同じ tick で別の商品を開いたら、遅れて届いた保存の成功で、その商品のフォームと版を替えない', async (_name, start, savedId) => {
    let saved = () => {};
    await setup({ confirmed: true, saving: new Promise((done) => { saved = done; }), versionB: 7 });
    await start();
    const editB = screen.getAllByRole('button', { name: '編集' })[1];
    title().closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    editB.click();
    await waitFor(() => expect(title()).toHaveValue('商品B'));
    type('商品Bの書きかけ');
    const lists = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => url === '/api/store/products' && init?.method !== 'POST').length;
    const before = lists();
    await act(async () => { saved(); await Promise.resolve(); });
    await waitFor(() => expect(lists()).toBe(before + 1));
    await waitFor(() => expect(screen.getAllByRole('button', { name: '編集' })[0]).toBeEnabled());
    expect(title()).toHaveValue('商品Bの書きかけ');
    expect(screen.queryByText('商品を保存しました。')).toBeNull();
    fireEvent.submit(title().closest('form')!);
    const sent = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH' || init?.method === 'POST');
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[0][0]).toBe(savedId === null ? '/api/store/products' : `/api/store/products/${savedId}`);
    expect(sent()[1][0]).toBe('/api/store/products/h_b');
    expect(JSON.parse(String(sent()[1][1]?.body))).toMatchObject({ title: '商品Bの書きかけ', expectedUpdatedAt: 7 });
  });

  it.each([
    ['新しい商品の下書き', async () => openEditor()],
    ['開き直した同じ商品', async () => { edit(0); await waitFor(() => expect(title()).toHaveValue('商品A')); }],
  ])('保存を押した同じ tick で編集をやめたら、遅れて届いた保存の成功で、次に書き始めた入力を消さない (%s)', async (_name, next) => {
    let saved = () => {};
    await setup({ saving: new Promise((done) => { saved = done; }) });
    await openA();
    type('保存する名前');
    const cancel = screen.getByRole('button', { name: '編集をやめる' });
    title().closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    cancel.click();
    await waitFor(() => expect(title()).toHaveValue(''));
    await next();
    type('次の入力');
    await act(async () => { saved(); await Promise.resolve(); });
    // 一覧は保存した名前に替わる = 保存の結果は届いている。
    await screen.findByText('保存する名前');
    expect(title()).toHaveValue('次の入力');
    expect(screen.queryByText('商品を保存しました。')).toBeNull();
  });

  it('後から開いた商品の販売の切り替えの失敗は、遅れて届いた前の商品の保存の成功で消えない', async () => {
    let saved = () => {};
    await setup({ saving: new Promise((done) => { saved = done; }), toggleBFails: true });
    const sale = (index: number) => screen.getAllByRole('checkbox').filter((box) => box.closest('li'))[index];
    fireEvent.click(sale(0));
    await waitFor(() => expect(sale(0)).toBeChecked());
    await waitFor(() => expect(screen.getAllByRole('button', { name: '編集' })[0]).toBeEnabled());
    await openA();
    type('保存する名前');
    const editB = screen.getAllByRole('button', { name: '編集' })[1];
    vi.mocked(window.confirm).mockReturnValue(true);
    title().closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    editB.click();
    await waitFor(() => expect(title()).toHaveValue('商品B'));
    await waitFor(() => expect(sale(1)).toBeEnabled());
    fireEvent.click(sale(1));
    await screen.findByText(/toggle_failed/);
    await act(async () => { saved(); await Promise.resolve(); });
    await screen.findByText('保存する名前');
    expect(screen.getByText(/toggle_failed/)).toBeInTheDocument();
  });

  it('保存の途中に足した入力は、一覧の読み直しに失敗して残ったとき、未保存として尋ねる', async () => {
    let failing = false;
    let saved = () => {};
    const confirm = await setup({ listFails: () => failing, saving: new Promise((done) => { saved = done; }) });
    await openA();
    type('保存する名前');
    fireEvent.submit(title().closest('form')!);
    type('途中に足した');
    failing = true;
    await act(async () => { saved(); await Promise.resolve(); });
    const retry = await screen.findByText('再試行');
    failing = false;
    fireEvent.click(retry);
    await waitFor(() => expect(title()).toHaveValue('途中に足した'));
    edit(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('変えていない・元に戻した・一覧で販売を切り替えただけなら尋ねない', async () => {
    const confirm = await setup();
    await openA();
    type('書きかけ');
    type('商品A');
    const sale = screen.getAllByRole('checkbox').find((box) => box.closest('li'))!;
    fireEvent.click(sale);
    await waitFor(() => expect(sale).toBeChecked());
    await waitFor(() => expect(screen.getAllByRole('button', { name: '編集' })[1]).toBeEnabled());
    edit(1);
    await waitFor(() => expect(title()).toHaveValue('商品B'));
    expect(confirm).not.toHaveBeenCalled();
  });

  it('保存できていれば、一覧の読み直しに失敗してフォームが残っていても尋ねない', async () => {
    let failing = false;
    const confirm = await setup({ listFails: () => failing });
    await openA();
    type('新しい名前');
    failing = true;
    fireEvent.submit(title().closest('form')!);
    await screen.findByText('再試行');
    failing = false;
    fireEvent.click(screen.getByText('再試行'));
    await waitFor(() => expect(title()).toHaveValue('新しい名前'));
    edit(1);
    await waitFor(() => expect(title()).toHaveValue('商品B'));
    expect(confirm).not.toHaveBeenCalled();
  });
});
