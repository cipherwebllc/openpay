import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import { LICENSE_STANDARD_TERMS } from '@/lib/license/standardTerms';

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
import { productVersion, type ProductSummary } from '@/components/creator-store-seller/shared';

type Product = {
  id: string;
  payTo: string;
  title: string;
  desc?: string;
  emoji?: string;
  imageUrl?: string;
  galleryUrls?: readonly string[];
  priceJpyc: string;
  contentKind: 'url' | 'text';
  label: 'download' | 'pdf' | 'zip' | 'prompt' | 'api' | 'external';
  saleActive: boolean;
  usdcEnabled?: true;
  contentAvailable: boolean;
  handle?: string;
};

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

function renderPanel(handle?: string | null, locale: 'ja' | 'en' = 'ja') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderWithIntl(
    <QueryClientProvider client={queryClient}>
      <CreatorStoreSellerPanel handle={handle} />
    </QueryClientProvider>,
    { locale },
  );
}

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

describe('CreatorStoreSellerPanel', () => {
  it.each([
    ['pdf', 'url'],
    ['prompt', 'text'],
    ['api', 'text'],
  ])('配布形式 %s を保存し、種別の切替でも本文を保持する', async (format, contentKind) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: null });
      if (init?.method === 'POST') return response({ ok: true, product: {} });
      return response({ ok: true, products: [], max: 12 });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
    const select = await screen.findByRole('combobox', { name: '配布形式' });
    expect(select).toHaveValue('download');
    expect(within(select).getAllByRole('option')).toHaveLength(6);
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '商品' } });
    fireEvent.change(screen.getByLabelText('価格 (JPYC)'), { target: { value: '500' } });
    const content = document.getElementById('creator-store-product-content')!;
    fireEvent.change(content, { target: { value: 'https://example.com/content' } });
    fireEvent.change(select, { target: { value: format } });
    expect(document.getElementById('creator-store-product-content')).toHaveValue('https://example.com/content');
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({ contentKind, label: format, content: 'https://example.com/content' });
  });

  it('既存の不一致な組合せはその他として保持し、明示選択でのみ変更する', async () => {
    const product = { id: 'h_other', payTo: ADDRESS, title: '既存商品', priceJpyc: '500', contentKind: 'text', label: 'download', saleActive: false, contentAvailable: true };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: null });
      if (init?.method === 'PATCH') return response({ ok: true, product });
      if (url === '/api/store/products/h_other') return response({ ok: true, product, content: { kind: 'text', value: '既存本文' } });
      return response({ ok: true, products: [product], max: 12 });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    const select = screen.getByRole('combobox', { name: '配布形式' });
    const other = within(select).getByRole('option', { name: 'その他 (現在: テキスト / ダウンロード)' });
    expect(other).toBeEnabled();
    expect(other).toHaveProperty('selected', true);
    fireEvent.change(select, { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '名前だけ変更' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(screen.getByRole('combobox', { name: '配布形式' })).toHaveValue('download'));
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({ contentKind: 'text', label: 'download', content: '既存本文' });
    fireEvent.click(screen.getByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    fireEvent.change(screen.getByRole('combobox', { name: '配布形式' }), { target: { value: 'api' } });
    expect(within(screen.getByRole('combobox', { name: '配布形式' })).queryByRole('option', { name: /その他/ })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '配布形式' })).toHaveValue('api');
    expect(document.getElementById('creator-store-product-content')).toHaveValue('既存本文');
  });

  it('新規商品の見せ方は閉じ、既存商品の編集では開く', async () => {
    const product: Product = {
      id: 'h_' + 'a'.repeat(32),
      payTo: ADDRESS,
      title: '既存商品',
      priceJpyc: '500',
      contentKind: 'url',
      label: 'download',
      saleActive: false,
      contentAvailable: true,
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: null });
      if (url === `/api/store/products/${product.id}`) {
        return response({ ok: true, product, content: { kind: 'url', value: 'https://example.com/download' } });
      }
      return response({ ok: true, products: [product], max: 12 });
    }));

    renderPanel();
    const summary = await screen.findByText('2. 見せ方 (任意)');
    const details = summary.closest('details')!;
    expect(summary.tagName).toBe('SUMMARY');
    expect(details).not.toHaveAttribute('open');
    expect(screen.getByLabelText('画像 URL (任意)')).not.toBeVisible();
    for (const field of details.querySelectorAll('input, select, textarea')) {
      expect(field).not.toBeRequired();
      expect(field.closest('form')).toBe(screen.getByLabelText('商品名').closest('form'));
    }
    // 任意の表示メタ (詳しい説明・仕様・実際に試せる URL・利用条件の 3 つの選択と補足) もこの折りたたみに入る = 第 1 ブロックを伸ばさない
    expect(details.querySelectorAll('input, select, textarea')).toHaveLength(12);
    openEditor();
    fireEvent.click(summary);
    expect(screen.getByLabelText('画像 URL (任意)')).toBeVisible();
    fireEvent.click(summary);
    expect(details).not.toHaveAttribute('open');

    fireEvent.click(screen.getByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    expect(details).toHaveAttribute('open');
    expect(screen.getByRole('textbox', { name: '画像 URL (任意)' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
    expect(details).not.toHaveAttribute('open');
  });

  it('商品のフォームは畳んで置き、「編集」で開き、「編集をやめる」で畳む (畳んでも入力中の値は残る)', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true); // 未保存の入力は捨ててよいと答える
    onTestFinished(() => confirm.mockRestore());
    const product = {
      id: 'h_fold', title: '既存商品', desc: null, emoji: null, imageUrl: null, priceJpyc: 1000,
      contentKind: 'url', label: 'download', saleActive: false, contentAvailable: true, createdAt: 1, updatedAt: 1,
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_fold') return response({ ok: true, product, content: { kind: 'url', value: 'https://example.com/file' } });
      return response({ ok: true, products: [product], max: 12 });
    }));

    renderPanel();
    const heading = await screen.findByRole('heading', { name: '新しい商品' });
    const editor = heading.closest('details')!;
    expect(heading.closest('summary')).not.toBeNull();
    expect(editor).not.toHaveAttribute('open');
    expect(screen.getByLabelText('商品名')).not.toBeVisible();

    // 開いて打ち、畳んで開き直しても値は残る。
    openEditor();
    expect(screen.getByLabelText('商品名')).toBeVisible();
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '書きかけ' } });
    openEditor();
    await waitFor(() => expect(editor).not.toHaveAttribute('open'));
    openEditor();
    await waitFor(() => expect(editor).toHaveAttribute('open'));
    expect(screen.getByLabelText('商品名')).toHaveValue('書きかけ');
    openEditor();
    await waitFor(() => expect(editor).not.toHaveAttribute('open'));

    // 一覧の「編集」で開き、「編集をやめる」で畳む。
    fireEvent.click(screen.getByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    expect(editor).toHaveAttribute('open');
    expect(screen.getByLabelText('商品名')).toHaveValue('既存商品');
    fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
    expect(screen.getByRole('heading', { name: '新しい商品' })).toBeInTheDocument();
    expect(editor).not.toHaveAttribute('open');
  });

  it('編集中の同じ商品の「編集」は読み直さない (畳んだフォームを開き直しても未保存の入力を消さない)', async () => {
    const product = {
      id: 'h_same', title: '既存商品', desc: null, emoji: null, imageUrl: null, priceJpyc: 1000,
      contentKind: 'url', label: 'download', saleActive: false, contentAvailable: true, createdAt: 1, updatedAt: 1,
    };
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_same') return response({ ok: true, product, content: { kind: 'url', value: 'https://example.com/file' } });
      return response({ ok: true, products: [product], max: 12 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const detailCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/store/products/h_same').length;

    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    const heading = await screen.findByRole('heading', { name: '商品を編集' });
    const editor = heading.closest('details')!;
    expect(detailCalls()).toBe(1);
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '書きかけの名前' } });
    // 見出しで畳み、一覧の「編集」で開き直す。
    fireEvent.click(heading);
    await waitFor(() => expect(editor).not.toHaveAttribute('open'));
    fireEvent.click(screen.getByRole('button', { name: '編集' }));
    await waitFor(() => expect(editor).toHaveAttribute('open'));
    expect(detailCalls()).toBe(1);
    expect(screen.getByLabelText('商品名')).toHaveValue('書きかけの名前');
  });

  it('編集中の商品の販売を一覧で止めたら、フォームもその値に合わせる (次の保存でまた販売中に戻さない)', async () => {
    let product = {
      id: 'h_sale', title: '既存商品', desc: null, emoji: null, imageUrl: null, priceJpyc: 1000,
      contentKind: 'url', label: 'download', saleActive: true, contentAvailable: true, createdAt: 1, updatedAt: 1,
    };
    const saves: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_sale' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if ('title' in body) saves.push(body);
        if (typeof body.saleActive === 'boolean') product = { ...product, saleActive: body.saleActive };
        return response({ ok: true, product });
      }
      if (url === '/api/store/products/h_sale') return response({ ok: true, product, content: { kind: 'url', value: 'https://example.com/file' } });
      return response({ ok: true, products: [product], max: 12 });
    }));

    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    const heading = await screen.findByRole('heading', { name: '商品を編集' });
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '書きかけの名前' } });
    fireEvent.click(heading);
    // 一覧で販売を止める。
    const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
    fireEvent.click(within(card).getByRole('checkbox', { name: '販売中' }));
    await within(card).findByRole('checkbox', { name: '販売停止中' });
    // 同じ商品を開き直して保存する (未保存の名前は残り、販売の状態は一覧で決めた値)。
    fireEvent.click(screen.getByRole('button', { name: '編集' }));
    expect(screen.getByLabelText('商品名')).toHaveValue('書きかけの名前');
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toMatchObject({ title: '書きかけの名前', saleActive: false });
  });

  // 一覧の販売の切り替えと編集の保存を並べない (2026-12-12 の外部レビューの B)。並ぶと、フォームに残った前の販売の状態を
  // 保存が送り、サーバは切り替えの後にそれを採る (止めた商品が名前の保存で販売中に戻る・その逆)。
  const saleProduct = (saleActive: boolean) => ({
    id: 'h_sale', title: '既存商品', desc: null, emoji: null, imageUrl: null, priceJpyc: 1000,
    contentKind: 'url', label: 'download', saleActive, contentAvailable: true, createdAt: 1, updatedAt: 1,
  });

  it.each([
    { from: true, list: '販売中', after: '販売停止中' },
    { from: false, list: '販売停止中', after: '販売中' },
  ])('一覧で販売を $list から替えている途中は保存できず、替わった後の保存は確定した値を送る', async ({ from, list, after }) => {
    let product = saleProduct(from);
    const saves: Record<string, unknown>[] = [];
    let answerToggle: () => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_sale' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (typeof body.saleActive === 'boolean') product = { ...product, saleActive: body.saleActive };
        if ('title' in body) {
          saves.push(body);
          product = { ...product, title: String(body.title) };
          return response({ ok: true, product });
        }
        // 切り替えはサーバで保存済み・応答だけ遅れる。
        const snapshot = product;
        return new Promise<Response>((resolve) => { answerToggle = () => resolve(response({ ok: true, product: snapshot })); });
      }
      if (url === '/api/store/products/h_sale') return response({ ok: true, product, content: { kind: 'url', value: 'https://example.com/file' } });
      return response({ ok: true, products: [product], max: 12 });
    }));

    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '書きかけの名前' } });
    const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
    fireEvent.click(within(card).getByRole('checkbox', { name: list }));
    await waitFor(() => expect(product.saleActive).toBe(!from));
    // 応答が届く前: 保存のボタンは押せず、Enter の送信も送らない (送ったら下の saves に載る)。
    await waitFor(() => expect(screen.getByRole('button', { name: '変更を保存' })).toBeDisabled());
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);

    await act(async () => { answerToggle(); });
    await within(card).findByRole('checkbox', { name: after });
    await waitFor(() => expect(screen.getByRole('button', { name: '変更を保存' })).toBeEnabled());
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toMatchObject({ title: '書きかけの名前', saleActive: !from });
    expect(product.saleActive).toBe(!from);
  });

  // 別のタブ・端末の変更を、開いたままの古いフォームで消さない。server は本物の route と同じ式で版を照合する。
  function stubVersionedStore(initial: Record<string, unknown> = {}) {
    const store = {
      product: { ...saleProduct(true), createdAt: 0, ...initial } as ReturnType<typeof saleProduct> & Record<string, unknown>,
      patches: [] as Record<string, unknown>[],
      failList: false,
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_sale' && init?.method === 'PATCH') {
        const { expectedUpdatedAt, ...fields } = JSON.parse(String(init.body)) as Record<string, unknown>;
        store.patches.push({ expectedUpdatedAt, ...fields });
        if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== (store.product.updatedAt ?? store.product.createdAt)) {
          return response({ ok: false, error: 'product_changed' }, 409);
        }
        store.product = { ...store.product, ...fields, updatedAt: (store.product.updatedAt ?? store.product.createdAt) + 1 };
        return response({ ok: true, product: store.product });
      }
      if (url === '/api/store/products/h_sale') return response({ ok: true, product: store.product, content: { kind: 'url', value: 'https://example.com/file' } });
      if (store.failList) return response({ ok: false, error: 'storage_unavailable' }, 503);
      return response({ ok: true, products: [store.product], max: 12 });
    }));
    return store;
  }
  const openSaleEditor = async () => {
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
  };
  const submitTitle = (title: string) => {
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: title } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
  };
  const CHANGED = /編集している間に、この商品の保存内容が変わりました/;
  const RELOAD = '入力を捨てて最新の内容を読み込む';

  it('別の画面で止めた商品は、古いフォームの保存で販売中に戻らない。入力は残り、読み込み直すと保存できる', async () => {
    const store = stubVersionedStore();
    renderPanel();
    await openSaleEditor();
    store.product = { ...store.product, title: '別の画面の名前', saleActive: false, updatedAt: 5 };
    submitTitle('書きかけの名前');
    expect(await screen.findByText(CHANGED)).toBeInTheDocument();
    expect(store.product).toMatchObject({ title: '別の画面の名前', saleActive: false });
    expect(screen.getByLabelText('商品名')).toHaveValue('書きかけの名前');

    fireEvent.click(screen.getByRole('button', { name: RELOAD }));
    await waitFor(() => expect(screen.getByLabelText('商品名')).toHaveValue('別の画面の名前'));
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: RELOAD })).not.toBeInTheDocument();
    expect(screen.queryByText(/product_changed/)).not.toBeInTheDocument();
    submitTitle('直した名前');
    await waitFor(() => expect(store.product).toMatchObject({ title: '直した名前', saleActive: false }));
  });

  it('編集中の商品の販売を一覧で替えた後も保存できる (自分の切り替えとぶつからない)', async () => {
    const store = stubVersionedStore();
    renderPanel();
    await openSaleEditor();
    const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
    fireEvent.click(within(card).getByRole('checkbox', { name: '販売中' }));
    await within(card).findByRole('checkbox', { name: '販売停止中' });
    submitTitle('新しい名前');
    await waitFor(() => expect(store.product).toMatchObject({ title: '新しい名前', saleActive: false }));
    expect(store.patches.map((patch) => patch.expectedUpdatedAt)).toEqual([1, 2]);
  });

  it('別の画面で変わった編集中の商品は、一覧の切り替えも断り、読み込み直せる', async () => {
    const store = stubVersionedStore();
    renderPanel();
    await openSaleEditor();
    store.product = { ...store.product, title: '別の画面の名前', updatedAt: 5 };
    const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
    fireEvent.click(within(card).getByRole('checkbox', { name: '販売中' }));
    expect(await screen.findByText(CHANGED)).toBeInTheDocument();
    // 知らせはフォームの下の 1 か所だけ (一覧には重ねない)。
    expect(screen.queryByText(/切り替えられませんでした|product_changed/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: RELOAD }));
    await waitFor(() => expect(screen.getByLabelText('商品名')).toHaveValue('別の画面の名前'));
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument();
    expect(screen.queryByText(/切り替えられませんでした|product_changed/)).not.toBeInTheDocument();
  });

  it('一度も更新していない商品は、作成の時刻を版として送る', async () => {
    const store = stubVersionedStore({ createdAt: 7, updatedAt: undefined });
    renderPanel();
    await openSaleEditor();
    submitTitle('最初の編集');
    await waitFor(() => expect(store.product).toMatchObject({ title: '最初の編集', updatedAt: 8 }));
    expect(store.patches[0]).toHaveProperty('expectedUpdatedAt', 7);
  });

  it('ライセンス商品も、登録待ちのうちから版を持つ (登録が済んだ後の保存で、別の画面の変更を戻さない)', () => {
    const base = { ...saleProduct(false), productKind: 'license' } as unknown as ProductSummary;
    expect(productVersion({ ...base, registration: { status: 'pending' } })).toBe(1);
    expect(productVersion({ ...base, registration: { status: 'registered' } })).toBe(1);
  });

  it('競合の知らせが出ている間も、ほかの理由の保存の失敗と CAS の競合を画面に出す', async () => {
    const store = stubVersionedStore();
    renderPanel();
    await openSaleEditor();
    const answer = globalThis.fetch;
    let failure = 'edit_conflict';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? response({ ok: false, error: failure }, failure === 'edit_conflict' ? 409 : 503) : answer(url, init)));
    submitTitle('書きかけの名前');
    await screen.findByText(CHANGED);
    expect(screen.queryByText(/edit_conflict/)).not.toBeInTheDocument();
    failure = 'storage_unavailable';
    submitTitle('書きかけの名前');
    expect(await screen.findByText(/storage_unavailable/)).toBeInTheDocument();
    expect(screen.getByText(CHANGED)).toBeInTheDocument();
    expect(store.product.title).toBe('既存商品');
  });

  it('編集していない商品の切り替えの失敗の案内は、その商品の編集を開いても残す', async () => {
    stubVersionedStore({ saleActive: false });
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? response({ ok: false, error: 'usdc_pay_to_contract_wallet' }, 409) : answer(url, init)));
    renderPanel();
    fireEvent.click(await screen.findByRole('checkbox', { name: '販売停止中' }));
    await screen.findByText(/コントラクトウォレット/);
    await openSaleEditor();
    expect(screen.getByText(/コントラクトウォレット/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
    expect(screen.getByText(/コントラクトウォレット/)).toBeInTheDocument();
  });

  it.each(['読み込み直した後', '読み込み直しの途中で編集をやめた後', '読み込み直さずに'])('競合した商品から、%s別の商品の編集へ移れる (待つ間に入力しても開き、前の競合を残さない)', async (how) => {
    const first = { ...saleProduct(true), updatedAt: 5 };
    const second = { ...saleProduct(false), id: 'h_second', title: '次の商品' };
    let hold: Promise<void> | null = null;
    let release: () => void = () => {};
    const holdNext = () => { hold = new Promise((resolve) => { release = resolve; }); };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (init?.method === 'PATCH') return response({ ok: false, error: 'product_changed' }, 409);
      if (url === '/api/store/products') return response({ ok: true, products: [first, second], max: 12 });
      if (hold) await hold;
      return response({ ok: true, product: url.endsWith('h_second') ? second : first, content: { kind: 'url', value: 'https://example.com/file' } });
    }));
    renderPanel();
    const card = async (title: string) => within((await screen.findByText(title, { selector: 'li *' })).closest('li')!);
    fireEvent.click((await card('既存商品')).getByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    fireEvent.click((await card('既存商品')).getByRole('checkbox', { name: '販売中' }));
    await screen.findByText(CHANGED);
    if (how === '読み込み直した後') {
      fireEvent.click(screen.getByRole('button', { name: RELOAD }));
      await waitFor(() => expect(screen.queryByText(CHANGED)).not.toBeInTheDocument());
    } else if (how === '読み込み直しの途中で編集をやめた後') {
      holdNext();
      fireEvent.click(screen.getByRole('button', { name: RELOAD }));
      fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
      await act(async () => { release(); });
    }
    holdNext();
    const edit = (await card('次の商品')).getByRole('button', { name: '編集' });
    await waitFor(() => expect(edit).toBeEnabled());
    fireEvent.click(edit);
    await waitFor(() => expect(edit).toBeDisabled());
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '待つ間の入力' } });
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByLabelText('商品名')).toHaveValue('次の商品'));
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument();
    expect(screen.queryByText(/切り替えられませんでした|product_changed/)).not.toBeInTheDocument();
  });

  it('切り替えの失敗の案内は、その商品を保存できたら消す', async () => {
    const store = stubVersionedStore({ saleActive: false });
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'PATCH' && !String(init.body).includes('title')
        ? response({ ok: false, error: 'usdc_pay_to_contract_wallet' }, 409) : answer(url, init)));
    renderPanel();
    fireEvent.click(await screen.findByRole('checkbox', { name: '販売停止中' }));
    await screen.findByText(/コントラクトウォレット/);
    await openSaleEditor();
    submitTitle('直した商品');
    await screen.findByText('商品を保存しました。');
    expect(store.product.title).toBe('直した商品');
    expect(screen.queryByText(/コントラクトウォレット/)).not.toBeInTheDocument();
  });

  it('一覧の切り替えを断られるたびに、知らせを画面に持って来る', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      const store = stubVersionedStore();
      renderPanel();
      await openSaleEditor();
      store.product = { ...store.product, updatedAt: 5 };
      const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
      const centered = () => scroll.mock.calls.filter(([options]) => options?.block === 'center').length;
      for (const times of [1, 2]) {
        await waitFor(() => expect(within(card).getByRole('checkbox', { name: '販売中' })).toBeEnabled());
        fireEvent.click(within(card).getByRole('checkbox', { name: '販売中' }));
        await waitFor(() => expect(centered()).toBe(times));
      }
    } finally {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('切り替えの送信を待つ間に編集をやめても、押した時点の版を送る', async () => {
    const store = stubVersionedStore({ saleActive: false, updatedAt: 2 });
    renderPanel();
    await openSaleEditor();
    onlineManager.setOnline(false);
    try {
      const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
      fireEvent.click(within(card).getByRole('checkbox', { name: '販売停止中' }));
      fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
      store.product = { ...store.product, title: '別の画面の名前', updatedAt: 5 };
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
    await waitFor(() => expect(store.patches).toEqual([{ expectedUpdatedAt: 2, saleActive: true }]));
    expect(store.product.saleActive).toBe(false);
    expect(await screen.findByText(/切り替えられませんでした/)).toBeInTheDocument();
  });

  it('読み込み直している間に入力したら、その入力を消さず、もう一度読み込める', async () => {
    const store = stubVersionedStore();
    renderPanel();
    await openSaleEditor();
    store.product = { ...store.product, title: '別の画面の名前', updatedAt: 5 };
    submitTitle('書きかけの名前');
    await screen.findByText(CHANGED);
    const answer = globalThis.fetch;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/products/h_sale') await held;
      return answer(url, init);
    }));
    // 押した直後 (読み込み中の表示に替わる前) の入力も守る。
    act(() => {
      screen.getByRole('button', { name: RELOAD }).click();
      fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '待つ間の入力' } });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: RELOAD })).toBeDisabled());
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByRole('button', { name: RELOAD })).toBeEnabled());
    expect(screen.getByLabelText('商品名')).toHaveValue('待つ間の入力');
    fireEvent.click(screen.getByRole('button', { name: RELOAD }));
    await waitFor(() => expect(screen.getByLabelText('商品名')).toHaveValue('別の画面の名前'));
  });

  it('編集をやめると、その商品の切り替えを断った知らせを残さない', async () => {
    const store = stubVersionedStore();
    renderPanel();
    await openSaleEditor();
    store.product = { ...store.product, updatedAt: 5 };
    const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
    fireEvent.click(within(card).getByRole('checkbox', { name: '販売中' }));
    await screen.findByText(CHANGED);
    fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument();
    expect(screen.queryByText(/切り替えられませんでした|product_changed/)).not.toBeInTheDocument();
  });

  it('保存できた後に一覧の読み直しが失敗したら、USDC の設定も保存した値を元に続ける', async () => {
    const store = stubVersionedStore({ saleActive: false });
    renderPanel();
    await openSaleEditor();
    const selling = () => screen.getByRole('checkbox', { name: '保存後すぐ販売を開始する' });
    const usdc = () => screen.getByRole('checkbox', { name: 'USDC での購入も許可する' });
    fireEvent.click(selling());
    fireEvent.click(usdc());
    store.failList = true;
    submitTitle('再公開');
    await screen.findByText('商品情報を読み込めませんでした。');
    expect(store.product).toMatchObject({ saleActive: true, usdcEnabled: true });
    store.failList = false;
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    // 販売だけを止める。USDC は保存した値 (有効) のまま。
    fireEvent.click(selling());
    expect(usdc()).toBeChecked();
  });

  it('編集していない商品の切り替えは版を送らない', async () => {
    const store = stubVersionedStore();
    renderPanel();
    fireEvent.click(await screen.findByRole('checkbox', { name: '販売中' }));
    await screen.findByRole('checkbox', { name: '販売停止中' });
    expect(store.patches).toEqual([{ expectedUpdatedAt: undefined, saleActive: false }]);
  });

  it('保存できた後に一覧の読み直しが失敗しても、保存し直しは自分の保存とぶつからない', async () => {
    const store = stubVersionedStore();
    renderPanel();
    await openSaleEditor();
    store.failList = true;
    submitTitle('1 回目');
    await screen.findByText('商品情報を読み込めませんでした。');
    store.failList = false;
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    submitTitle('2 回目');
    await waitFor(() => expect(store.product.title).toBe('2 回目'));
    expect(store.patches.map((patch) => patch.expectedUpdatedAt)).toEqual([1, 2]);
  });

  it('編集の保存の途中は、一覧で販売を切り替えられない', async () => {
    let product = saleProduct(true);
    let answerSave: () => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_sale' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        product = { ...product, title: String(body.title) };
        return new Promise<Response>((resolve) => { answerSave = () => resolve(response({ ok: true, product })); });
      }
      if (url === '/api/store/products/h_sale') return response({ ok: true, product, content: { kind: 'url', value: 'https://example.com/file' } });
      return response({ ok: true, products: [product], max: 12 });
    }));

    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '新しい名前' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
    await waitFor(() => expect(within(card).getByRole('checkbox', { name: '販売中' })).toBeDisabled());
    await act(async () => { answerSave(); });
    await waitFor(() => expect(within(card).getByRole('checkbox', { name: '販売中' })).toBeEnabled());
  });

  // 切り替えは一覧で 1 つずつ。2 つ並ぶと isPending は後の 1 つしか見ないので、先の切り替えの途中に保存できてしまう。
  it('一覧で 1 つの商品の販売を切り替えている途中は、ほかの商品の切り替えとどの編集も押せない', async () => {
    let first = saleProduct(true);
    const other = { ...saleProduct(true), id: 'h_other', title: '別の商品' };
    let answerToggle: () => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_sale' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { saleActive: boolean };
        first = { ...first, saleActive: body.saleActive };
        const snapshot = first;
        return new Promise<Response>((resolve) => { answerToggle = () => resolve(response({ ok: true, product: snapshot })); });
      }
      return response({ ok: true, products: [first, other], max: 12 });
    }));

    renderPanel();
    const firstCard = (await screen.findByText('既存商品')).closest('li')!;
    const otherCard = screen.getByText('別の商品').closest('li')!;
    fireEvent.click(within(firstCard).getByRole('checkbox', { name: '販売中' }));
    await waitFor(() => expect(within(otherCard).getByRole('checkbox', { name: '販売中' })).toBeDisabled());
    expect(within(firstCard).getByRole('button', { name: '編集' })).toBeDisabled();
    expect(within(otherCard).getByRole('button', { name: '編集' })).toBeDisabled();
    await act(async () => { answerToggle(); });
    await waitFor(() => expect(within(otherCard).getByRole('checkbox', { name: '販売中' })).toBeEnabled());
    expect(within(otherCard).getByRole('button', { name: '編集' })).toBeEnabled();
  });

  // 読み込みの途中に「編集をやめる」と一覧の切り替えが押せるようになる。やめた読み込みの結果 (止める前の値) で編集を
  // 開かない (開くと、次の保存で止めた販売が戻る)。
  it('編集の読み込みの途中に「編集をやめる」と、遅れて届いた読み込みで編集を開かない', async () => {
    const first = { ...saleProduct(false), id: 'h_first', title: '商品A' };
    let second = { ...saleProduct(true), id: 'h_second', title: '商品B' };
    const writes: Record<string, unknown>[] = [];
    let answerLoad: () => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_second' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        writes.push(body);
        if (typeof body.saleActive === 'boolean') second = { ...second, saleActive: body.saleActive };
        return response({ ok: true, product: second });
      }
      if (url === '/api/store/products/h_second') {
        // サーバは止める前に読んだ。応答だけ遅れる。
        const snapshot = second;
        return new Promise<Response>((resolve) => {
          answerLoad = () => resolve(response({ ok: true, product: snapshot, content: { kind: 'url', value: 'https://example.com/b' } }));
        });
      }
      if (url === '/api/store/products/h_first') return response({ ok: true, product: first, content: { kind: 'url', value: 'https://example.com/a' } });
      return response({ ok: true, products: [first, second], max: 12 });
    }));

    renderPanel();
    const firstCard = (await screen.findByText('商品A')).closest('li')!;
    const secondCard = screen.getByText('商品B').closest('li')!;
    fireEvent.click(within(firstCard).getByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    fireEvent.click(within(secondCard).getByRole('button', { name: '編集' }));
    await waitFor(() => expect(within(secondCard).getByRole('checkbox', { name: '販売中' })).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
    await waitFor(() => expect(within(secondCard).getByRole('checkbox', { name: '販売中' })).toBeEnabled());
    fireEvent.click(within(secondCard).getByRole('checkbox', { name: '販売中' }));
    await within(secondCard).findByRole('checkbox', { name: '販売停止中' });
    expect(second.saleActive).toBe(false);

    await act(async () => { answerLoad(); });
    await waitFor(() => expect(within(secondCard).getByRole('checkbox', { name: '販売停止中' })).toBeEnabled());
    expect(screen.queryByRole('heading', { name: '商品を編集' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('商品名')).toHaveValue('');
    expect(writes).toEqual([{ saleActive: false }]);
    expect(second.saleActive).toBe(false);
  });

  // 読み込みの途中に止めると、遅れて届いた読み込み (止める前の値) がフォームに入り、次の保存で販売中に戻る。
  it('編集の読み込みの途中は、一覧で販売を切り替えられない', async () => {
    const product = saleProduct(true);
    let answerLoad: () => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_sale' && init?.method !== 'PATCH') {
        return new Promise<Response>((resolve) => {
          answerLoad = () => resolve(response({ ok: true, product, content: { kind: 'url', value: 'https://example.com/file' } }));
        });
      }
      return response({ ok: true, products: [product], max: 12 });
    }));

    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    const card = screen.getByRole('button', { name: '編集' }).closest('li')!;
    await waitFor(() => expect(within(card).getByRole('checkbox', { name: '販売中' })).toBeDisabled());
    await act(async () => { answerLoad(); });
    await screen.findByRole('heading', { name: '商品を編集' });
    await waitFor(() => expect(within(card).getByRole('checkbox', { name: '販売中' })).toBeEnabled());
  });

  it('ほかの商品を読み込んでいる間は保存できない・同じ商品の「編集」は前の読み込みの失敗を消す', async () => {
    const base = {
      desc: null, emoji: null, imageUrl: null, priceJpyc: 1000,
      contentKind: 'url', label: 'download', saleActive: false, contentAvailable: true, createdAt: 1, updatedAt: 1,
    };
    const a = { ...base, id: 'h_a', title: '商品 A' };
    const b = { ...base, id: 'h_b', title: '商品 B' };
    let finishB: (value: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products/h_a' && !init?.method) return response({ ok: true, product: a, content: { kind: 'url', value: 'https://example.com/a' } });
      if (url === '/api/store/products/h_b' && !init?.method) return new Promise<Response>((resolve) => { finishB = resolve; });
      return response({ ok: true, products: [a, b], max: 12 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const editOf = (title: string) => within(screen.getByText(title).closest('li')!).getByRole('button', { name: '編集' });

    renderPanel();
    await screen.findByText('商品 A');
    fireEvent.click(editOf('商品 A'));
    await screen.findByRole('heading', { name: '商品を編集' });
    const save = screen.getByRole('button', { name: '変更を保存' });
    expect(save).toBeEnabled();
    // B を読み込んでいる間は、A の保存を押せない (Enter での送信も止まる)。
    fireEvent.click(editOf('商品 B'));
    await waitFor(() => expect(save).toBeDisabled());
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    // B の読み込みが失敗する。
    await act(async () => { finishB(response({ ok: false, error: 'unavailable' }, 503)); });
    await waitFor(() => expect(save).toBeEnabled());
    const errorCount = () => document.querySelectorAll('p.text-red-600').length;
    expect(errorCount()).toBe(1);
    // 編集中の A の「編集」を押すと、B の失敗の表示は消える (A の入力は残る)。
    fireEvent.click(editOf('商品 A'));
    expect(errorCount()).toBe(0);
    expect(screen.getByLabelText('商品名')).toHaveValue('商品 A');
  });

  it('商品を保存している間は、一覧の「編集」を押せない (保存が終わったときに、後から開いた商品の入力を消さない)', async () => {
    const product = {
      id: 'h_busy', title: '既存商品', desc: null, emoji: null, imageUrl: null, priceJpyc: 1000,
      contentKind: 'url', label: 'download', saleActive: false, contentAvailable: true, createdAt: 1, updatedAt: 1,
    };
    let finishSave: (value: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { finishSave = resolve; });
      return response({ ok: true, products: [product], max: 12 });
    }));

    renderPanel();
    const edit = await screen.findByRole('button', { name: '編集' });
    expect(edit).toBeEnabled();
    openEditor();
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '新商品' } });
    fireEvent.change(screen.getByLabelText('価格 (JPYC)'), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText('提供する URL'), { target: { value: 'https://example.com/new' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(screen.getByRole('button', { name: '編集' })).toBeDisabled());
    await act(async () => { finishSave(response({ ok: true, product })); });
    await waitFor(() => expect(screen.getByRole('button', { name: '編集' })).toBeEnabled());
    expect(screen.getByText('商品を保存しました。')).toBeInTheDocument();
  });

  it('商品が無いときの案内は 1 行で、ガイドへのリンクは見出しの下の 1 つだけ', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      return response({ ok: true, products: [], max: 12 });
    }));
    renderPanel();
    expect(await screen.findByText('商品はまだありません。')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /販売のヒント/ })).toHaveLength(1);
  });

  it('登録済みの販売者情報は名前と登録済みチップを持つ閉じた details になる', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/store/seller'
        ? response({ ok: true, seller: { name: '山田', contact: 'seller@example.com', updatedAt: 1 } })
        : response({ ok: true, products: [], max: 12 }),
    ));
    renderPanel();
    const registered = await screen.findByText('登録済み');
    const summary = registered.closest('summary')!;
    const details = summary.closest('details')!;
    expect(details).not.toHaveAttribute('open');
    expect(summary).toHaveTextContent('販売者情報');
    expect(summary).toHaveTextContent('山田');
    expect(summary.querySelector('h3')).toBeNull();
    expect(screen.getByRole('region', { name: '販売者情報' })).toContainElement(details);
    expect(screen.getByLabelText('氏名・名称')).not.toBeVisible();
    fireEvent.click(summary);
    expect(screen.getByRole('textbox', { name: '氏名・名称' })).toHaveValue('山田');
    expect(screen.getByRole('button', { name: '販売者情報を保存' })).toBeVisible();
  });

  it('「請求があれば開示する」は保存済みの値で開き、切り替えると名前の欄を空にして入れ直させ、選んだときだけ送る', async () => {
    let stored: Record<string, unknown> = {
      name: '活動名', contact: 'seller@example.com', disclosure: '提供時期: 購入後すぐ', identityOnRequest: true, updatedAt: 1,
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') {
        if (init?.method === 'PUT') {
          stored = { ...JSON.parse(String(init.body)), updatedAt: 2 };
          return response({ ok: true, seller: stored });
        }
        return response({ ok: true, seller: stored });
      }
      return response({ ok: true, products: [], max: 12 });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
    fireEvent.click((await screen.findByText('登録済み')).closest('summary')!);
    const box = () => screen.getByRole('checkbox', { name: '氏名・住所・電話番号は表示せず、請求があれば開示する' });
    const disclosure = () => screen.getByRole('textbox', { name: '法定表示の追加事項 (任意)' });
    const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(box()).toBeChecked();
    expect(screen.getByRole('textbox', { name: '表示名（活動名など）' })).toHaveValue('活動名');
    expect(screen.queryByRole('textbox', { name: '氏名・名称' })).toBeNull();
    expect(box()).toHaveAccessibleDescription(expect.stringContaining('OpenPay は請求を取り次ぎません'));
    expect(disclosure()).toHaveAccessibleDescription(expect.not.stringContaining('住所・電話番号'));
    // 選んでいる間は、連絡先と追加事項がそのまま出る注意をいつも出し、checkbox の説明にも入れる。
    expect(box()).toHaveAccessibleDescription(expect.stringContaining('氏名・住所・電話番号は書かないでください'));
    expect(screen.queryByText(/戸籍上の氏名/)).toBeNull();

    // 外す = 名前の欄の意味が「氏名・名称」に変わる: 活動名を残さず空にし、何を入れるかを出す。
    fireEvent.click(box());
    expect(screen.getByRole('textbox', { name: '氏名・名称' })).toHaveValue('');
    expect(box()).toHaveAccessibleDescription(expect.stringContaining('戸籍上の氏名か登記した商号'));
    expect(screen.queryByText(/氏名・住所・電話番号は書かないでください/)).toBeNull();
    expect(disclosure()).toHaveAccessibleDescription(expect.stringContaining('住所・電話番号'));
    expect(disclosure()).toHaveValue('提供時期: 購入後すぐ');
    // 保存済みの形に戻すと、保存済みの表示名に戻る。
    fireEvent.click(box());
    expect(screen.getByRole('textbox', { name: '表示名（活動名など）' })).toHaveValue('活動名');
    fireEvent.click(box());
    fireEvent.change(screen.getByRole('textbox', { name: '氏名・名称' }), { target: { value: '山田太郎' } });
    fireEvent.click(screen.getByRole('button', { name: '販売者情報を保存' }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(JSON.parse(String(puts()[0]?.[1]?.body))).toEqual({
      name: '山田太郎', contact: 'seller@example.com', disclosure: '提供時期: 購入後すぐ',
    });
    await screen.findByText('販売者情報を保存しました。');
    expect(box()).not.toBeChecked();

    // 選ぶ = 名前の欄が「表示名」に変わる: 実名を残さず空にし、連絡先と追加事項を見直す注意を出す。
    fireEvent.click(box());
    expect(screen.getByRole('textbox', { name: '表示名（活動名など）' })).toHaveValue('');
    expect(box()).toHaveAccessibleDescription(expect.stringContaining('氏名・住所・電話番号は書かないでください'));
    // 注意は置いたままの読み上げ領域の中に出る。
    expect(screen.getByText(/氏名・住所・電話番号は書かないでください/).parentElement).toHaveAttribute('aria-live', 'polite');
    fireEvent.change(screen.getByRole('textbox', { name: '表示名（活動名など）' }), { target: { value: '活動名' } });
    fireEvent.click(screen.getByRole('button', { name: '販売者情報を保存' }));
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(JSON.parse(String(puts()[1]?.[1]?.body))).toEqual({
      name: '活動名', contact: 'seller@example.com', disclosure: '提供時期: 購入後すぐ', identityOnRequest: true,
    });
  });

  it('未登録の販売者が選ぶと、入れかけた名前を空にして表示名を入れ直させ、連絡先と追加事項の注意を出す', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/store/seller' ? response({ ok: true, seller: null }) : response({ ok: true, products: [], max: 12 })));
    renderPanel();
    fireEvent.change(await screen.findByRole('textbox', { name: '氏名・名称' }), { target: { value: '山田太郎' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '氏名・住所・電話番号は表示せず、請求があれば開示する' }));
    expect(screen.getByRole('textbox', { name: '表示名（活動名など）' })).toHaveValue('');
    expect(screen.getByText(/氏名・住所・電話番号は書かないでください/)).toBeInTheDocument();
    expect(screen.queryByText(/戸籍上の氏名/)).toBeNull();
    // 外すと注意は消える (未登録なので外すときの注意も出さない)。
    fireEvent.click(screen.getByRole('checkbox', { name: '氏名・住所・電話番号は表示せず、請求があれば開示する' }));
    expect(screen.queryByText(/氏名・住所・電話番号は書かないでください/)).toBeNull();
    expect(screen.queryByText(/戸籍上の氏名/)).toBeNull();
  });

  it.each([
    [false, '0x52d4901142e2B5680027da5EB47C86CB02a3cA81'],
    [true, undefined],
  ])('未接続またはアドレス未確定では接続導線を表示し、サインインエラーを隠す (%s, %s)', (connected, address) => {
    state.isSignedIn = false;
    state.isConnected = connected;
    state.walletAddress = address;
    state.signInError = 'wallet_not_connected';
    renderPanel();
    expect(screen.getByText('接続すると、サインインできます。')).toBeInTheDocument();
    // 未接続はボタン 1 つ (押すとウォレットの一覧を開く)。
    fireEvent.click(screen.getByRole('button', { name: 'ウォレットを接続' }));
    expect(screen.getByRole('button', { name: 'Connect wallet' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'サインインして管理' })).not.toBeInTheDocument();
    expect(screen.queryByText('サインインできませんでした。ウォレットで署名を承認して、もう一度お試しください。')).not.toBeInTheDocument();
  });

  it('client flag OFF は何も描画せず API にも到達しない', () => {
    state.enabled = false;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { container } = renderPanel();

    expect(container).toBeEmptyDOMElement();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('未サインインは可視 CTA を表示し、owner API を取得しない', () => {
    state.isSignedIn = false;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();
    fireEvent.click(
      screen.getByRole('button', { name: 'サインインして管理' }),
    );

    expect(signIn).toHaveBeenCalledWith(
      'OpenPay でデジタル商品を管理するために署名します',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('販売者未登録では停止中商品の販売開始を無効化し、販売中商品の停止は可能', async () => {
    const products: Product[] = [
      {
        id: 'h_' + '1'.repeat(32),
        payTo: ADDRESS,
        title: 'プロンプト集',
        desc: '毎日の執筆に使えるプロンプト',
        emoji: '✍️',
        priceJpyc: '500',
        contentKind: 'text',
        label: 'prompt',
        saleActive: false,
        contentAvailable: true,
      },
      {
        id: 'h_' + '2'.repeat(32),
        payTo: ADDRESS,
        title: '配布中 PDF',
        priceJpyc: '300',
        contentKind: 'url',
        label: 'pdf',
        saleActive: true,
        contentAvailable: true,
      },
      {
        id: 'h_' + '3'.repeat(32),
        payTo: ADDRESS,
        title: '提供終了商品',
        priceJpyc: '100',
        contentKind: 'text',
        label: 'prompt',
        saleActive: false,
        contentAvailable: false,
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/store/products'
          ? response({ ok: true, products, max: 12 })
          : response({ ok: true, seller: null }),
      ),
    );

    renderPanel();

    expect(await screen.findByText('3 / 12 商品')).toBeInTheDocument();
    expect(
      screen.getByRole('textbox', { name: '氏名・名称' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('textbox', { name: '購入者向け連絡先' }),
    ).toBeInTheDocument();

    const inactiveCard = screen.getByText('プロンプト集').closest('li');
    expect(inactiveCard).not.toBeNull();
    expect(
      within(inactiveCard!).getByRole('checkbox', { name: '販売停止中' }),
    ).toBeDisabled();
    expect(
      within(inactiveCard!).getByText(
        '販売を始める前に、上の販売者情報を登録してください。',
      ),
    ).toBeInTheDocument();

    const activeCard = screen.getByText('配布中 PDF').closest('li');
    expect(activeCard).not.toBeNull();
    expect(
      within(activeCard!).getByRole('checkbox', { name: '販売中' }),
    ).not.toBeDisabled();

    const unavailableCard = screen.getByText('提供終了商品').closest('li');
    expect(unavailableCard).not.toBeNull();
    expect(
      within(unavailableCard!).getByRole('checkbox', {
        name: '販売停止中',
      }),
    ).toBeDisabled();
    expect(
      within(unavailableCard!).getByRole('button', { name: '編集' }),
    ).toBeDisabled();

    expect(
      screen.getByRole('textbox', { name: '商品名' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('textbox', { name: '提供する URL' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText('2. 見せ方 (任意)'));
    // P1 (Store 統合): カテゴリー select (9 種 + 未選択) とタグ入力
    const categorySelect = screen.getByRole('combobox', {
      name: 'カテゴリー (任意)',
    });
    expect(
      within(categorySelect).getAllByRole('option').map((o) => o.textContent),
    ).toEqual([
      '未選択',
      'AI',
      'ドキュメント',
      'ソフトウェア',
      '画像・NFT',
      '動画',
      '音楽',
      'テンプレート',
      '3D・ゲーム素材',
      'その他',
    ]);
    expect(
      screen.getByRole('textbox', {
        name: 'タグ (任意・カンマ区切り・最大 5 個)',
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', {
        name: '保存後すぐ販売を開始する',
      }),
    ).toBeDisabled();
    expect(
      screen.getByRole('checkbox', {
        name: 'USDC での購入も許可する',
      }),
    ).toBeChecked();
    expect(
      screen.getByText(
        'この受取アドレスが Base チェーンで USDC を受け取ります。',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(ADDRESS)).toBeInTheDocument();
    expect(
      screen.getByText(/受取後の USDC の価格変動・保有リスクは販売者が負担/),
    ).toBeInTheDocument();
  });

  it.each([
    [
      'payTo must not be the fee receiver',
      /受け取り先にこのウォレットは使えません/,
    ],
    ['invalid details', /詳しい説明は最大 2,000 字/],
    ['invalid specs', /仕様は最大 8 行/],
    ['invalid demoUrl', /実際に試せる URL は https/],
    ['invalid usage', /利用条件の補足は 200 字以内の 1 行/],
    ['invalid imageUrl', /画像 URL は https:\/\//],
    ['invalid deliveryUrl', /保護配布先は https:\/\//],
    ['too many gallery images', /追加画像は最大 4 枚/],
    ['invalid gallery image', /追加画像 URL は 1 行ごとに https:\/\//],
  ])(
    'invalid_product の detail「%s」を具体的な理由メッセージで表示する',
    async (invalidDetail, expectedMessage) => {
      state.deliveryEnabled = invalidDetail === 'invalid deliveryUrl';
      const fetchMock = vi.fn(
        async (url: string, init?: RequestInit): Promise<Response> => {
          if (url === '/api/store/seller') {
            return response({
              ok: true,
              seller: {
                name: '山田',
                contact: 'seller@example.com',
                updatedAt: 1,
              },
            });
          }
          if (url === '/api/store/products' && init?.method === 'POST') {
            return response(
              {
                ok: false,
                error: 'invalid_product',
                detail: invalidDetail,
              },
              400,
            );
          }
          if (url === '/api/store/products') {
            return response({ ok: true, products: [], max: 12 });
          }
          return response({ ok: false, error: 'not_found' }, 404);
        },
      );
      vi.stubGlobal('fetch', fetchMock);

      renderPanel();
      await screen.findByText(/商品はまだありません/);
      fireEvent.change(screen.getByRole('textbox', { name: '商品名' }), {
        target: { value: 'テスト商品' },
      });
      fireEvent.change(screen.getByRole('textbox', { name: '価格 (JPYC)' }), {
        target: { value: '100' },
      });
      fireEvent.change(
        screen.getByRole('textbox', { name: '提供する URL' }),
        {
          target: { value: 'https://example.com/x' },
        },
      );
      fireEvent.click(screen.getByRole('button', { name: '商品を登録' }));

      // 生 code (invalid_product) ではなく、何を直せばよいか分かる文言を出す。
      await screen.findByText(expectedMessage);
      expect(screen.queryByText(/invalid_product/)).not.toBeInTheDocument();
    },
  );

  it('商品作成は POST 完了後も楽観追加せず、一覧 GET の再取得結果を表示する', async () => {
    let created = false;
    let resolvePost: ((value: Response) => void) | undefined;
    const pendingPost = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    const fetchMock = vi.fn(
      async (url: string, init?: RequestInit): Promise<Response> => {
        if (url === '/api/store/seller') {
          return response({
            ok: true,
            seller: {
              name: '山田',
              contact: 'seller@example.com',
              updatedAt: 1,
            },
          });
        }
        if (url === '/api/store/products' && init?.method === 'POST') {
          const result = await pendingPost;
          created = true;
          return result;
        }
        if (url === '/api/store/products') {
          return response({
            ok: true,
            products: created
              ? [
                  {
                    id: 'h_' + '4'.repeat(32),
                    payTo: ADDRESS,
                    title: '新商品',
                    priceJpyc: '200',
                    contentKind: 'url',
                    label: 'download',
                    saleActive: false,
                    contentAvailable: true,
                  },
                ]
              : [],
            max: 12,
          });
        }
        return response({ ok: false, error: 'not_found' }, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();
    await screen.findByText(/商品はまだありません/);
    fireEvent.change(screen.getByRole('textbox', { name: '商品名' }), {
      target: { value: '新商品' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: '価格 (JPYC)' }), {
      target: { value: '200' },
    });
    fireEvent.click(screen.getByText('2. 見せ方 (任意)'));
    fireEvent.change(
      screen.getByRole('textbox', { name: '画像 URL (任意)' }),
      {
        target: { value: ' https://cdn.example.com/product.png ' },
      },
    );
    fireEvent.change(
      screen.getByRole('textbox', {
        name: '追加画像 URL (任意・最大 4)',
      }),
      {
        target: {
          value:
            ' https://cdn.example.com/angle-a.png \n\nhttps://cdn.example.com/angle-b.png  ',
        },
      },
    );
    fireEvent.change(screen.getByRole('textbox', { name: '提供する URL' }), {
      target: { value: 'https://example.com/download' },
    });
    fireEvent.click(screen.getByRole('button', { name: '商品を登録' }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            url === '/api/store/products' &&
            (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toBe(true);
    });
    const postCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        url === '/api/store/products' &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(
      JSON.parse((postCall?.[1] as RequestInit).body as string),
    ).toMatchObject({
      imageUrl: 'https://cdn.example.com/product.png',
      galleryUrls: [
        'https://cdn.example.com/angle-a.png',
        'https://cdn.example.com/angle-b.png',
      ],
      usdcEnabled: true,
    });
    expect(screen.getByText(/商品はまだありません/)).toBeInTheDocument();
    expect(screen.queryByText('新商品')).not.toBeInTheDocument();

    resolvePost?.(
      response(
        {
          ok: true,
          product: {
            id: 'h_' + '4'.repeat(32),
            payTo: ADDRESS,
            title: '新商品',
          },
        },
        201,
      ),
    );

    expect(await screen.findByText('新商品')).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === '/api/store/products' &&
          (init as RequestInit | undefined)?.method === undefined,
      ),
    ).toHaveLength(2);
  });

  it('既存商品の USDC 現在値を表示し、停止中商品の明示再公開時だけ変更して PATCH する', async () => {
    const id = 'h_' + '9'.repeat(32);
    const product: Product = {
      id,
      payTo: ADDRESS,
      title: 'USDC 対応前の商品',
      priceJpyc: '250',
      contentKind: 'url',
      label: 'download',
      saleActive: false,
      contentAvailable: true,
    };
    const fetchMock = vi.fn(
      async (url: string, init?: RequestInit): Promise<Response> => {
        if (url === '/api/store/seller') {
          return response({
            ok: true,
            seller: {
              name: '山田',
              contact: 'seller@example.com',
              updatedAt: 1,
            },
          });
        }
        if (url === `/api/store/products/${id}` && init?.method === 'PATCH') {
          return response({
            ok: true,
            product: { ...product, saleActive: true, usdcEnabled: true },
          });
        }
        if (url === `/api/store/products/${id}`) {
          return response({
            ok: true,
            product,
            content: { kind: 'url', value: 'https://example.com/download' },
          });
        }
        if (url === '/api/store/products') {
          return response({ ok: true, products: [product], max: 12 });
        }
        return response({ ok: false, error: 'not_found' }, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();
    const card = (await screen.findByText(product.title)).closest('li');
    expect(card).not.toBeNull();
    fireEvent.click(within(card!).getByRole('button', { name: '編集' }));

    await screen.findByRole('heading', { name: '商品を編集' });
    const usdcCheckbox = screen.getByRole('checkbox', {
      name: 'USDC での購入も許可する',
    });
    expect(usdcCheckbox).not.toBeChecked();
    expect(usdcCheckbox).toBeDisabled();
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: '保存後すぐ販売を開始する',
      }),
    );
    expect(usdcCheckbox).not.toBeDisabled();
    fireEvent.click(usdcCheckbox);
    expect(usdcCheckbox).toBeChecked();
    expect(screen.getByText(ADDRESS)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '変更を保存' }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            url === `/api/store/products/${id}` &&
            (init as RequestInit | undefined)?.method === 'PATCH',
        ),
      ).toBe(true);
    });
    const patchCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        url === `/api/store/products/${id}` &&
        (init as RequestInit | undefined)?.method === 'PATCH',
    );
    expect(
      JSON.parse((patchCall?.[1] as RequestInit).body as string),
    ).toMatchObject({
      saleActive: true,
      usdcEnabled: true,
    });
  });

  it('USDC 公開を contract wallet で拒否された場合は人が読める理由を表示する', async () => {
    const fetchMock = vi.fn(
      async (url: string, init?: RequestInit): Promise<Response> => {
        if (url === '/api/store/seller') {
          return response({
            ok: true,
            seller: {
              name: '山田',
              contact: 'seller@example.com',
              updatedAt: 1,
            },
          });
        }
        if (url === '/api/store/products' && init?.method === 'POST') {
          return response(
            { ok: false, error: 'usdc_pay_to_contract_wallet' },
            409,
          );
        }
        if (url === '/api/store/products') {
          return response({ ok: true, products: [], max: 12 });
        }
        return response({ ok: false, error: 'not_found' }, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();
    await screen.findByText(/商品はまだありません/);
    fireEvent.change(screen.getByRole('textbox', { name: '商品名' }), {
      target: { value: 'テスト商品' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: '価格 (JPYC)' }), {
      target: { value: '100' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: '提供する URL' }), {
      target: { value: 'https://example.com/download' },
    });
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: '保存後すぐ販売を開始する',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: '商品を登録' }));

    expect(
      await screen.findByText(
        /Polygon 上のコントラクトウォレットのため、Base で USDC を受け取れることを確認できません/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/usdc_pay_to_contract_wallet/),
    ).not.toBeInTheDocument();
  });

  it('公開 handle があれば販売中商品をコピーし、Clipboard 拒否時は fallback する', async () => {
    const activeId = 'h_' + '5'.repeat(32);
    const products: Product[] = [
      {
        id: activeId,
        payTo: ADDRESS,
        title: '販売中 PDF',
        priceJpyc: '300',
        contentKind: 'url',
        label: 'pdf',
        saleActive: true,
        contentAvailable: true,
      },
      {
        id: 'h_' + '6'.repeat(32),
        payTo: ADDRESS,
        title: '停止中 PDF',
        priceJpyc: '400',
        contentKind: 'url',
        label: 'pdf',
        saleActive: false,
        contentAvailable: true,
      },
      {
        id: 'h_' + '8'.repeat(32),
        payTo: ADDRESS,
        title: '提供終了 PDF',
        priceJpyc: '500',
        contentKind: 'url',
        label: 'pdf',
        saleActive: true,
        contentAvailable: false,
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/store/products'
          ? response({ ok: true, products, max: 12 })
          : response({
              ok: true,
              seller: {
                name: '山田',
                contact: 'seller@example.com',
                updatedAt: 1,
              },
            }),
      ),
    );
    const previousClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      'clipboard',
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const previousExecCommand = Object.getOwnPropertyDescriptor(
      document,
      'execCommand',
    );
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    try {
      renderPanel('alice');

      const copyButton = await screen.findByRole('button', {
        name: 'シェア用リンクをコピー',
      });
      expect(
        screen.getAllByRole('button', {
          name: 'シェア用リンクをコピー',
        }),
      ).toHaveLength(1);

      fireEvent.click(copyButton);

      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          `https://test.local/ja/@alice?product=${activeId}`,
        ),
      );
      expect(
        await screen.findByRole('button', { name: 'コピーしました' }),
      ).toBeInTheDocument();

      writeText.mockRejectedValueOnce(new Error('clipboard_denied'));
      fireEvent.click(
        screen.getByRole('button', { name: 'コピーしました' }),
      );
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'));

      // サイトに貼るカードも販売中・提供中の商品だけに出て、リンク先は共有ボタンと同じ URL。
      expect(screen.getAllByText('サイトに貼るカード')).toHaveLength(1);
      const details = screen.getByText('サイトに貼るカード').closest('details') as HTMLDetailsElement;
      details.open = true;
      fireEvent(details, new Event('toggle'));
      expect(
        details.querySelector('[data-embed-card-preview] a')?.getAttribute('href'),
      ).toBe(`https://test.local/ja/@alice?product=${activeId}`);
    } finally {
      if (previousExecCommand) {
        Object.defineProperty(
          document,
          'execCommand',
          previousExecCommand,
        );
      } else {
        // @ts-expect-error テストで追加した legacy browser API を元へ戻す。
        delete document.execCommand;
      }
      if (previousClipboard) {
        Object.defineProperty(navigator, 'clipboard', previousClipboard);
      } else {
        // @ts-expect-error テストで追加した readonly browser API を元へ戻す。
        delete navigator.clipboard;
      }
    }
  });

  it('公開 handle がなければ販売中の商品にもシェア導線を表示しない', async () => {
    const products: Product[] = [
      {
        id: 'h_' + '7'.repeat(32),
        payTo: ADDRESS,
        title: '販売中 PDF',
        priceJpyc: '300',
        contentKind: 'url',
        label: 'pdf',
        saleActive: true,
        contentAvailable: true,
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/store/products'
          ? response({ ok: true, products, max: 12 })
          : response({
              ok: true,
              seller: {
                name: '山田',
                contact: 'seller@example.com',
                updatedAt: 1,
              },
            }),
      ),
    );

    renderPanel(null);

    expect(await screen.findByText('販売中 PDF')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'シェア用リンクをコピー' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('サイトに貼るカード')).not.toBeInTheDocument();
  });

  it('サイトに貼るカードは USDC 可の商品にだけ USDC の行を出し、掲載先が別の handle の商品には共有もカードも出さない', async () => {
    const usdcId = 'h_' + 'a'.repeat(32);
    const jpycId = 'h_' + 'b'.repeat(32);
    const products: Product[] = [
      { id: usdcId, payTo: ADDRESS, title: 'USDC 可', priceJpyc: '1000', contentKind: 'url', label: 'pdf', saleActive: true, usdcEnabled: true, contentAvailable: true },
      { id: jpycId, payTo: ADDRESS, title: 'JPYC だけ', priceJpyc: '100', contentKind: 'url', label: 'pdf', saleActive: true, contentAvailable: true, handle: 'alice' },
      { id: 'h_' + 'c'.repeat(32), payTo: ADDRESS, title: '別の handle', priceJpyc: '300', contentKind: 'url', label: 'pdf', saleActive: true, contentAvailable: true, handle: 'bob' },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/store/products'
          ? response({ ok: true, products, max: 12 })
          : response({ ok: true, seller: { name: '山田', contact: 'seller@example.com', updatedAt: 1 } }),
      ),
    );

    renderPanel('alice');

    expect(await screen.findByText('別の handle')).toBeInTheDocument();
    expect(screen.getAllByText('サイトに貼るカード')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'シェア用リンクをコピー' })).toHaveLength(2);
    const otherItem = screen.getByText('別の handle').closest('li') as HTMLElement;
    expect(within(otherItem).queryByText('サイトに貼るカード')).not.toBeInTheDocument();
    expect(within(otherItem).queryByRole('button', { name: 'シェア用リンクをコピー' })).not.toBeInTheDocument();

    const openCard = (title: string) => {
      const item = screen.getByText(title).closest('li') as HTMLElement;
      const details = within(item).getByText('サイトに貼るカード').closest('details') as HTMLDetailsElement;
      details.open = true;
      fireEvent(details, new Event('toggle'));
      return item.querySelector('[data-embed-card-preview]') as HTMLElement;
    };
    const usdcPreview = openCard('USDC 可');
    expect(usdcPreview).toHaveTextContent('1,010 JPYC (Polygon)');
    expect(usdcPreview).toHaveTextContent('USDC (Base) でも購入可');
    expect(usdcPreview.querySelector('a')?.getAttribute('href')).toBe(`https://test.local/ja/@alice?product=${usdcId}`);
    const jpycPreview = openCard('JPYC だけ');
    expect(jpycPreview).toHaveTextContent('101 JPYC (Polygon)');
    expect(jpycPreview).not.toHaveTextContent('USDC');
    expect(jpycPreview.querySelector('a')?.getAttribute('href')).toBe(`https://test.local/ja/@alice?product=${jpycId}`);
  });
});


describe('利用ライセンスの出品', () => {
  function setup(registration?: 'pending' | 'registered' | 'failed') {
    state.licenseEnabled = true;
    let products: Record<string, unknown>[] = registration ? [licenseProduct(registration)] : [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (url === '/api/store/products' && init?.method === 'POST') {
        products = [licenseProduct('pending')];
        return response({ ok: true, product: products[0] });
      }
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        products = products.map((p) => ({ ...p, ...body }));
        return response({ ok: true, product: products[0] });
      }
      if (url.startsWith('/api/store/products/')) return response({ ok: true, product: products[0], content: { kind: 'text', value: '案内' } });
      return response({ ok: true, products, max: 24 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  function licenseProduct(registration: string) {
    return { id: 'h_license', payTo: ADDRESS, title: 'API ライセンス', priceJpyc: '1000', contentKind: 'text', label: 'api', contentAvailable: true, saleActive: false, createdAt: 1, updatedAt: 2,
      productKind: 'license', license: { supply: 10, transferable: false, termsUrl: 'https://example.com/terms', termsVersion: '1' }, registration: { status: registration } };
  }
  async function fill(custom = true) {
    fireEvent.click(await screen.findByRole('radio', { name: '利用ライセンス NFT' }));
    expect(screen.queryByLabelText('配布形式')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('ライセンス名'), { target: { value: 'API ライセンス' } });
    fireEvent.change(screen.getByLabelText('販売数（1〜10,000）'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('価格（JPYC・1,000 以上）'), { target: { value: '1000' } });
    if (custom) {
      fireEvent.click(screen.getByRole('radio', { name: '自分の利用条件 URL を指定する' }));
      fireEvent.change(screen.getByLabelText('利用条件 URL（https）'), { target: { value: 'https://example.com/terms' } });
    }
  }
  it.each([false, true])('ライセンス商品の配布形式は表示しない (editing=%s)', async (editing) => {
    setup(editing ? 'registered' : undefined);
    renderPanel();
    if (editing) {
      fireEvent.click(await screen.findByRole('button', { name: '編集' }));
      await screen.findByRole('heading', { name: '商品を編集' });
    } else {
      fireEvent.click(await screen.findByRole('radio', { name: '利用ライセンス NFT' }));
    }
    expect(screen.queryByLabelText('配布形式')).not.toBeInTheDocument();
  });

  it('既定の標準条件は URL/version を送らず、切替後の独自条件も送信しない', async () => {
    const fetchMock = setup(); renderPanel(); await fill(false);
    const group = screen.getByRole('group', { name: '利用条件' });
    const standard = within(group).getByRole('radio', { name: 'OpenPay 標準条件 (standard-v1) を使う' });
    expect(standard).toBeChecked();
    expect(screen.getByRole('link', { name: '標準条件を読む' })).toHaveAttribute('href', LICENSE_STANDARD_TERMS.url);
    expect(screen.queryByLabelText('利用条件 URL（https）')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('利用条件のバージョン (例: v1)')).not.toBeInTheDocument();
    fireEvent.click(within(group).getByRole('radio', { name: '自分の利用条件 URL を指定する' }));
    expect(screen.getByLabelText('利用条件 URL（https）')).toBeRequired();
    expect(screen.getByLabelText('利用条件のバージョン (例: v1)')).toHaveAccessibleDescription('条件を変えるときは新しいバージョン名を付けます');
    fireEvent.change(screen.getByLabelText('利用条件 URL（https）'), { target: { value: 'http://invalid.example' } });
    fireEvent.change(screen.getByLabelText('利用条件のバージョン (例: v1)'), { target: { value: 'custom-v9' } });
    fireEvent.click(standard);
    // license 商品は専用の利用条件を持つので、普通の商品の「利用条件」の欄は出さない。
    expect(screen.queryByRole('group', { name: '利用条件 (任意)' })).not.toBeInTheDocument();
    fireEvent.submit(screen.getByLabelText('ライセンス名').closest('form')!);
    await screen.findByText('登録状態: 登録待ち');
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(request?.[1]?.body)).license).toEqual({ supply: 10, transferable: false, termsPreset: 'standard-v1' });
    expect(JSON.parse(String(request?.[1]?.body))).not.toHaveProperty('usage');
  });
  it('English form shows the same choices, version label and help', async () => {
    setup(); renderPanel(undefined, 'en');
    fireEvent.click(await screen.findByRole('radio', { name: 'Usage license NFT' }));
    expect(screen.getByRole('radio', { name: 'Use OpenPay standard terms (standard-v1)' })).toBeChecked();
    expect(screen.getByRole('link', { name: 'Read the standard terms' })).toHaveAttribute('href', LICENSE_STANDARD_TERMS.url);
    fireEvent.click(screen.getByRole('radio', { name: 'Specify my own terms URL' }));
    expect(screen.getByLabelText('Terms version (e.g. v1)')).toHaveAccessibleDescription('Give a new version name when you change the terms');
  });
  it('出品アカウントとは別の売上受取先を、既存 payTo 入力として指定できる', async () => {
    const fetchMock = setup(); renderPanel(); await fill();
    const payout = `0x${'ab'.repeat(20)}`;
    fireEvent.change(screen.getByLabelText('売上の受取ウォレット'), { target: { value: payout } });
    fireEvent.submit(screen.getByLabelText('ライセンス名').closest('form')!);
    await screen.findByText('登録状態: 登録待ち');
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    const body = JSON.parse(String(request?.[1]?.body));
    expect(body.payTo).toBe(payout);
    expect(body).not.toHaveProperty('owner');
    expect(body).not.toHaveProperty('sellerRole');
  });
  it('作成は未公開・JPYC 限定で独自条件のバージョン/譲渡不可と任意の案内を送る', async () => {
    const fetchMock = setup(); renderPanel(); await fill();
    expect(screen.getByRole('radio', { name: '不可' })).toBeChecked();
    expect(screen.getByLabelText('利用条件のバージョン (例: v1)')).toHaveValue('1');
    expect(screen.getByLabelText('利用開始の案内（テキスト・任意）')).not.toBeRequired();
    expect(screen.getByText('利用ライセンスは JPYC のみです。USDC は利用できません。')).toBeInTheDocument();
    fireEvent.submit(screen.getByLabelText('ライセンス名').closest('form')!);
    await screen.findByText('登録状態: 登録待ち');
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({ productKind: 'license', license: { supply: 10, transferable: false, termsUrl: 'https://example.com/terms', termsVersion: '1' }, priceJpyc: '1000', contentKind: 'text', content: '', saleActive: false, usdcEnabled: false });
    expect(JSON.parse(String(request?.[1]?.body)).license).not.toHaveProperty('termsPreset');
    expect(screen.getByRole('button', { name: '公開する' })).toBeDisabled();
  });
  it.each([
    ['販売数（1〜10,000）', '0'], ['販売数（1〜10,000）', '10001'], ['販売数（1〜10,000）', '1.5'],
    ['価格（JPYC・1,000 以上）', '999'], ['価格（JPYC・1,000 以上）', '1000.5'],
    ['利用条件 URL（https）', 'http://example.com'], ['利用条件 URL（https）', 'https://user:pass@example.com'], ['利用条件のバージョン (例: v1)', '   '],
    ['売上の受取ウォレット', 'invalid'],
  ])('%s = %s は送信しない', async (label, value) => {
    const fetchMock = setup(); renderPanel(); await fill();
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.submit(screen.getByLabelText('ライセンス名').closest('form')!);
    expect(screen.getByRole('alert')).toHaveTextContent('販売数は 1〜10,000');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
  it.each(['pending', 'failed'] as const)('%s の登録中は公開できない', async (status) => {
    setup(status); renderPanel();
    expect(await screen.findByRole('button', { name: '公開する' })).toBeDisabled();
    expect(screen.getByText(`登録状態: ${status === 'pending' ? '登録待ち' : '失敗'}`)).toBeInTheDocument();
  });
  it('登録済みだけ明示的に公開し、経済条件を PATCH へ含めない', async () => {
    const fetchMock = setup('registered'); renderPanel();
    const publish = await screen.findByRole('button', { name: '公開する' });
    expect(publish).toBeEnabled();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    fireEvent.click(publish);
    await screen.findByRole('button', { name: '販売を停止する' });
    expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ saleActive: true });
    fireEvent.click(screen.getByRole('button', { name: /編集/ }));
    await waitFor(() => expect(screen.getByLabelText('ライセンス名')).toHaveValue('API ライセンス'));
    for (const label of ['売上の受取ウォレット', '販売数（1〜10,000）', '価格（JPYC・1,000 以上）', '利用条件 URL（https）', '利用条件のバージョン (例: v1)', '利用開始の案内（テキスト・任意）']) expect(screen.getByLabelText(label)).toHaveAttribute('readonly');
    expect(screen.getByRole('radio', { name: '不可' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: '自分の利用条件 URL を指定する' })).toBeChecked();
    for (const radio of within(screen.getByRole('group', { name: '利用条件' })).getAllByRole('radio')) expect(radio).toBeDisabled();
    fireEvent.change(screen.getByLabelText('ライセンス名'), { target: { value: '更新した名前' } });
    fireEvent.submit(screen.getByLabelText('ライセンス名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(2));
    const body = JSON.parse(String(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')[1][1]?.body));
    expect(body.title).toBe('更新した名前');
    // license 商品は専用の利用条件を持つので、普通の商品の「利用条件」の欄は送らない (server も拒否する)。
    for (const key of ['license', 'priceJpyc', 'contentKind', 'content', 'productKind', 'payTo', 'usage']) expect(body).not.toHaveProperty(key);
    expect(body).toHaveProperty('expectedUpdatedAt', 2);
  });
  it('ライセンス flag OFF はタイプ選択とライセンス商品を表示しない', async () => {
    setup('registered'); state.licenseEnabled = false; renderPanel();
    await screen.findByLabelText('商品名');
    expect(screen.queryByRole('radio', { name: '利用ライセンス NFT' })).not.toBeInTheDocument();
    expect(screen.queryByText('API ライセンス')).not.toBeInTheDocument();
  });
});


describe('protected delivery seller field', () => {
  function setup(kind: 'digital' | 'license', editing: boolean) {
    state.licenseEnabled = true;
    const product = { id: 'h_delivery', payTo: ADDRESS, title: 'Delivery product', priceJpyc: '1000', contentKind: 'text', label: 'download', saleActive: false, contentAvailable: true,
      deliveryUrl: 'https://files.example/gate', ...(kind === 'license' ? { productKind: 'license', license: { supply: 1, transferable: false, termsUrl: 'https://example.com/terms', termsVersion: '1' }, registration: { status: 'registered' } } : {}) };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } });
      if (init?.method === 'POST' || init?.method === 'PATCH') return response({ ok: true, product });
      if (url === '/api/store/products/h_delivery') return response({ ok: true, product, content: { kind: 'text', value: 'Instructions' } });
      return response({ ok: true, products: editing ? [product] : [], max: 12 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  async function openForm(kind: 'digital' | 'license', editing: boolean) {
    if (editing) {
      fireEvent.click(await screen.findByRole('button', { name: '編集' }));
      await screen.findByRole('heading', { name: '商品を編集' });
    } else if (kind === 'license') {
      fireEvent.click(await screen.findByRole('heading', { name: '新しい商品' }));
      fireEvent.click(await screen.findByRole('radio', { name: '利用ライセンス NFT' }));
      fireEvent.change(screen.getByLabelText('ライセンス名'), { target: { value: 'License' } });
      fireEvent.change(screen.getByLabelText('価格（JPYC・1,000 以上）'), { target: { value: '1000' } });
      fireEvent.click(screen.getByRole('radio', { name: '自分の利用条件 URL を指定する' }));
      fireEvent.change(screen.getByLabelText('利用条件 URL（https）'), { target: { value: 'https://example.com/terms' } });
    } else {
      fireEvent.click(await screen.findByRole('heading', { name: '新しい商品' }));
      fireEvent.change(await screen.findByLabelText('商品名'), { target: { value: 'Digital' } });
      fireEvent.change(screen.getByLabelText('価格 (JPYC)'), { target: { value: '1000' } });
      fireEvent.change(screen.getByLabelText('提供する URL'), { target: { value: 'https://example.com/instructions' } });
    }
  }
  const cases = (['digital', 'license'] as const).flatMap((kind) => [false, true].flatMap((editing) => [false, true].map((enabled) => ({ kind, editing, enabled }))));
  it.each(cases)('$kind editing=$editing flag=$enabled: field and JSON follow the flag', async ({ kind, editing, enabled }) => {
    state.deliveryEnabled = enabled;
    const fetchMock = setup(kind, editing);
    renderPanel(); await openForm(kind, editing);
    const field = screen.queryByRole('textbox', { name: '保護配布先URL' });
    if (enabled) {
      expect(field).toBeVisible(); expect(field).not.toBeRequired(); expect(field).not.toHaveAttribute('readonly');
      expect(field).toHaveValue(editing ? 'https://files.example/gate' : '');
      expect(screen.getByRole('link', { name: '設定手順はガイドを参照' })).toHaveAttribute('href', '/ja/guide/store#protected-delivery');
      fireEvent.change(field!, { target: { value: 'https://new.example/gate' } });
    } else expect(field).not.toBeInTheDocument();
    fireEvent.submit(screen.getByLabelText(kind === 'license' ? 'ライセンス名' : '商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === (editing ? 'PATCH' : 'POST'))).toBe(true));
    const body = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === (editing ? 'PATCH' : 'POST'))?.[1]?.body));
    if (enabled) expect(body.deliveryUrl).toBe('https://new.example/gate');
    else expect(body).not.toHaveProperty('deliveryUrl');
    if (kind === 'license' && editing) for (const key of ['license', 'content', 'contentKind', 'priceJpyc', 'payTo']) expect(body).not.toHaveProperty(key);
  });
  // 貼り付けで付いた前後の空白・改行は送る前に除く (server は空白入りの URL を拒否する)。
  it.each(['digital', 'license'] as const)('%s: a pasted destination is sent without surrounding whitespace', async (kind) => {
    state.deliveryEnabled = true;
    const fetchMock = setup(kind, true); renderPanel(); await openForm(kind, true);
    const field = screen.getByRole('textbox', { name: '保護配布先URL' });
    fireEvent.change(field, { target: { value: ' https://gate.example.workers.dev \n' } });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toHaveProperty('deliveryUrl', 'https://gate.example.workers.dev');
  });
  // 出品者の「配布を試す」: 保護配布先を保存済みの商品だけ。押したときだけ same-origin の新しいタブで発行する。
  it.each(['digital', 'license'] as const)('%s: a saved destination shows the seller test link', async (kind) => {
    state.deliveryEnabled = true;
    setup(kind, true); renderPanel();
    const link = await screen.findByRole('link', { name: '配布を試す' });
    expect(link).toHaveAttribute('href', '/api/store/products/h_delivery/delivery-test');
    expect(link).toHaveAttribute('target', '_blank'); expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText(/購入せずに、保護配布先からファイルを受け取れるかを確かめます。/)).toBeVisible();
  });
  it('no test link without a saved destination, for ended content, or with the flag off', async () => {
    state.licenseEnabled = true; state.deliveryEnabled = true;
    const base = { payTo: ADDRESS, priceJpyc: '1000', contentKind: 'text', label: 'download', saleActive: false };
    const products = [
      { ...base, id: 'h_nodest', title: 'No destination', contentAvailable: true },
      { ...base, id: 'h_ended', title: 'Ended', contentAvailable: false, deliveryUrl: 'https://files.example/gate' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/store/seller'
      ? response({ ok: true, seller: { name: 'Seller', contact: 'seller@example.com', updatedAt: 1 } })
      : response({ ok: true, products, max: 12 })));
    renderPanel();
    await screen.findByText('No destination');
    expect(screen.queryByRole('link', { name: '配布を試す' })).not.toBeInTheDocument();
    cleanup(); state.deliveryEnabled = false; setup('digital', true); renderPanel();
    await screen.findByText('Delivery product');
    expect(screen.queryByRole('link', { name: '配布を試す' })).not.toBeInTheDocument();
  });
  it.each(['digital', 'license'] as const)('%s: clearing a saved destination sends an explicit empty string', async (kind) => {
    state.deliveryEnabled = true;
    const fetchMock = setup(kind, true); renderPanel(); await openForm(kind, true);
    const field = screen.getByRole('textbox', { name: '保護配布先URL' });
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toHaveProperty('deliveryUrl', '');
  });
  // 価格が作成後に固定なのはライセンスだけ。新規でも編集でも価格の欄のすぐ下で伝え、普通の商品には出さない。
  const priceCases = (['digital', 'license'] as const).flatMap((kind) => [false, true].map((editing) => ({ kind, editing })));
  it.each(priceCases)('$kind editing=$editing: the fixed-price note follows the product type', async ({ kind, editing }) => {
    setup(kind, editing); renderPanel(); await openForm(kind, editing);
    const note = screen.queryByText('利用ライセンス NFT の価格は、作成後に変更できません。');
    if (kind === 'license') expect(note).toBeVisible();
    else expect(note).not.toBeInTheDocument();
    if (kind === 'license' && editing) expect(screen.getByLabelText('価格（JPYC・1,000 以上）')).toHaveAttribute('readonly');
  });
});


describe('商品詳細フォーム', () => {
  function setup(existing = false) {
    const product = { id: 'h_' + 'b'.repeat(32), payTo: ADDRESS, title: '詳細付き商品', priceJpyc: '5000', contentKind: 'url', label: 'download', saleActive: false, contentAvailable: true,
      details: '内容物\n使い方', specs: [{ label: '形式', value: 'GLB' }, { label: 'サイズ', value: '12 MB' }], demoUrl: 'https://example.com/demo',
      usage: { commercial: 'allowed', modify: 'not_allowed', note: 'クレジット表記をお願いします' },
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: null });
      if (init?.method === 'POST' || init?.method === 'PATCH') return response({ ok: true, product });
      if (url === `/api/store/products/${product.id}`) return response({ ok: true, product, content: { kind: 'url', value: 'https://example.com/download' } });
      return response({ ok: true, products: existing ? [product] : [], max: 12 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, product };
  }

  it.each([false, true])('新規フォームの詳細 payload は空なら null、仕様は最初の半角/全角コロンで分割 (filled=%s)', async (filled) => {
    const { fetchMock } = setup();
    renderPanel();
    await screen.findByText(/商品はまだありません/);
    openEditor();
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '新商品' } });
    fireEvent.change(screen.getByLabelText('価格 (JPYC)'), { target: { value: '5000' } });
    fireEvent.change(screen.getByLabelText('提供する URL'), { target: { value: 'https://example.com/download' } });
    // 3 項目は「2. 見せ方 (任意)」の折りたたみ内 (新規では閉じている)
    expect(screen.getByLabelText('詳しい説明')).not.toBeVisible();
    fireEvent.click(screen.getByText('2. 見せ方 (任意)'));
    expect(screen.getByText('残り 2000 字')).toBeVisible();
    expect(screen.getByLabelText('詳しい説明')).toHaveAttribute('maxLength', '2000');
    if (filled) {
      fireEvent.change(screen.getByLabelText('詳しい説明'), { target: { value: '😀'.repeat(2000) } });
      expect(screen.getByText('残り 0 字')).toBeVisible();
      fireEvent.change(screen.getByLabelText('詳しい説明'), { target: { value: ' 内容物\n使い方 ' } });
      fireEvent.change(screen.getByLabelText('仕様'), { target: { value: ' 形式: GLB\n\n リンク：https://example.com/demo:a ' } });
      fireEvent.change(screen.getByLabelText('実際に試せる URL'), { target: { value: 'https://example.com/demo' } });
    }
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body));
    expect(payload).toMatchObject(filled ? {
      details: '内容物\n使い方', specs: [{ label: '形式', value: 'GLB' }, { label: 'リンク', value: 'https://example.com/demo:a' }], demoUrl: 'https://example.com/demo',
    } : { details: null, specs: null, demoUrl: null });
  });

  it('仕様欄の素の URL 行は誤分割せず value 空で送る (server の 400 で「ラベル: 値」を促す)', async () => {
    const { fetchMock } = setup();
    renderPanel();
    await screen.findByText(/商品はまだありません/);
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '新商品' } });
    fireEvent.change(screen.getByLabelText('価格 (JPYC)'), { target: { value: '5000' } });
    fireEvent.change(screen.getByLabelText('提供する URL'), { target: { value: 'https://example.com/download' } });
    fireEvent.click(screen.getByText('2. 見せ方 (任意)'));
    fireEvent.change(screen.getByLabelText('仕様'), { target: { value: 'https://example.com/demo\n比率: 16:9' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body));
    // 旧実装は {label:'https', value:'//example.com/demo'} として公開されていた。値側のコロンは保持。
    expect(payload.specs).toEqual([
      { label: 'https://example.com/demo', value: '' },
      { label: '比率', value: '16:9' },
    ]);
  });

  it('編集時に詳細を復元し、空にして保存すると null でクリアする', async () => {
    const { fetchMock, product } = setup(true);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    expect(screen.getByLabelText('詳しい説明')).toHaveValue(product.details);
    expect(screen.getByLabelText('仕様')).toHaveValue('形式: GLB\nサイズ: 12 MB');
    expect(screen.getByLabelText('実際に試せる URL')).toHaveValue(product.demoUrl);
    for (const label of ['詳しい説明', '仕様', '実際に試せる URL']) fireEvent.change(screen.getByLabelText(label), { target: { value: '' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body));
    expect(payload).toMatchObject({ details: null, specs: null, demoUrl: null });
  });

  it.each([false, true])('利用条件は「見せ方」の中で選び、選ばなければ null・選んだ項目と補足だけを送る (filled=%s)', async (filled) => {
    const { fetchMock } = setup();
    renderPanel();
    await screen.findByText(/商品はまだありません/);
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: '新商品' } });
    fireEvent.change(screen.getByLabelText('価格 (JPYC)'), { target: { value: '5000' } });
    fireEvent.change(screen.getByLabelText('提供する URL'), { target: { value: 'https://example.com/download' } });
    fireEvent.click(screen.getByText('2. 見せ方 (任意)'));
    const group = screen.getByRole('group', { name: '利用条件 (任意)' });
    expect(group).toHaveAccessibleDescription(/選ばなかった項目は「記載なし」と表示します/);
    for (const label of ['商用利用', '改変', '再配布・再販売']) {
      const select = within(group).getByLabelText(label);
      expect(select).toHaveValue('');
      expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['記載しない', '可', '不可']);
    }
    expect(within(group).getByLabelText(/^補足/)).toHaveAttribute('maxLength', '200');
    if (filled) {
      fireEvent.change(within(group).getByLabelText('商用利用'), { target: { value: 'allowed' } });
      fireEvent.change(within(group).getByLabelText('再配布・再販売'), { target: { value: 'not_allowed' } });
      fireEvent.change(within(group).getByLabelText(/^補足/), { target: { value: ' クレジット表記をお願いします ' } });
    }
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body));
    expect(payload.usage).toEqual(filled ? { commercial: 'allowed', redistribute: 'not_allowed', note: 'クレジット表記をお願いします' } : null);
  });

  it('編集時に利用条件を復元し、全部「記載しない」に戻すと null で消す', async () => {
    const { fetchMock } = setup(true);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    const group = screen.getByRole('group', { name: '利用条件 (任意)' });
    expect(within(group).getByLabelText('商用利用')).toHaveValue('allowed');
    expect(within(group).getByLabelText('改変')).toHaveValue('not_allowed');
    expect(within(group).getByLabelText('再配布・再販売')).toHaveValue('');
    expect(within(group).getByLabelText(/^補足/)).toHaveValue('クレジット表記をお願いします');
    for (const label of ['商用利用', '改変']) fireEvent.change(within(group).getByLabelText(label), { target: { value: '' } });
    fireEvent.change(within(group).getByLabelText(/^補足/), { target: { value: '  ' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body));
    expect(payload.usage).toBeNull();
  });

  it('コロンなし・空ラベル・空値の行を黙って捨てず、server 検証に渡す', async () => {
    const { fetchMock } = setup(true);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    await screen.findByRole('heading', { name: '商品を編集' });
    fireEvent.change(screen.getByLabelText('仕様'), { target: { value: 'コロンなし\n: GLB\n形式：' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body));
    expect(payload.specs).toEqual([{ label: 'コロンなし', value: '' }, { label: '', value: 'GLB' }, { label: '形式', value: '' }]);
  });
});
