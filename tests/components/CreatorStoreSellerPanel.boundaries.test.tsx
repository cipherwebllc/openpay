import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import { CreatorStoreSellerPanel } from '@/components/CreatorStoreSellerPanel';

const A = '0x00000000000000000000000000000000000000aa';
const B = '0x00000000000000000000000000000000000000bb';
const state = vi.hoisted(() => ({
  wallet: '', session: null as string | null, license: false, delivery: false,
}));

vi.mock('wagmi', () => ({ useAccount: () => ({ isConnected: true, address: state.wallet }) }));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: state.session !== null, sessionAddress: state.session,
    signIn: vi.fn(), isSigningIn: false, signInError: null,
  }),
}));
vi.mock('@/components/ConnectButton', () => ({ ConnectButton: () => <button>Connect</button> }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: {
    ...actual.env, enableCreatorStoreUi: true,
    get enableLicenseNftUi() { return state.license; },
    get enableStoreDeliveryTicketUi() { return state.delivery; },
  } };
});
// Deliberately use the real useStoreCacheScope with a real QueryClient.

function response(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

function product(owner = A) {
  return {
    id: owner === A ? 'h_a' : 'h_b', payTo: owner, title: owner === A ? 'Product A' : 'Product B',
    priceJpyc: '1000', contentKind: 'text', label: 'prompt', saleActive: true,
    contentAvailable: true, usdcEnabled: true,
  };
}

function seller(owner = A) {
  return { name: owner === A ? 'Seller A' : 'Seller B', contact: `${owner}@example.com`, updatedAt: 1 };
}

function ownerResponse(url: string) {
  const owner = state.session ?? A;
  if (url === '/api/store/seller') return response({ ok: true, seller: seller(owner) });
  if (url === '/api/store/products') return response({ ok: true, products: [product(owner)], max: 12 });
  if (url === `/api/store/products/${product(owner).id}`) {
    return response({ ok: true, product: product(owner), content: { kind: 'text', value: `Secret ${owner}` } });
  }
  throw new Error(`Unexpected request: ${url}`);
}

function setup(locale: 'ja' | 'en' = 'ja') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => <QueryClientProvider client={client}><CreatorStoreSellerPanel handle="alice" /></QueryClientProvider>;
  const rendered = renderWithIntl(tree(), { locale });
  return { ...rendered, client, refresh: () => rendered.rerender(tree()) };
}

function content() {
  return document.getElementById('creator-store-product-content')!;
}

function edit(title: string) {
  fireEvent.click(within(screen.getByText(title).closest('li')!).getByRole('button', { name: /編集|Edit/ }));
}

// DOM の pin は container.innerHTML の SHA-256。ただしこの画面の <svg> はすべて lucide-react の icon で、版更新で
// path data や既定の描画属性 (viewBox/stroke 等)、icon 名の改名で lucide が付ける class (lucide / lucide-*) が
// 変わり、自前の code と無関係に hash が落ちる。そこで複製した tree の各 <svg> の子を空にし、属性は配置と a11y に
// 効く class/width/height/role/aria-* だけ残し、class からも lucide / lucide-* を外す (<svg> 自体と位置・自前の
// utility class は残す。R11b の QR の網と同じ規則)。<svg> の外の DOM は bytes のまま (実 DOM は触らない)。
// 基準値を意図して採り直すときは、基準にする code (分割の網なら分割前) で一時的に expect の代わりに domHash の
// 全桁を書き出して下の domHashes に写し (失敗表示の Received は途中で切れる)、同じ file が基準の code と比較先の
// code の両方で書き換えなしで通ることを確かめる。
const SVG_KEPT_ATTR = /^(class|width|height|role|aria-.+)$/;
function domHash(container: HTMLElement) {
  const copy = container.cloneNode(true) as HTMLElement;
  for (const svg of copy.querySelectorAll('svg')) {
    svg.replaceChildren();
    for (const { name } of [...svg.attributes]) if (!SVG_KEPT_ATTR.test(name)) svg.removeAttribute(name);
    const cls = svg.getAttribute('class');
    if (cls !== null) {
      svg.setAttribute('class', cls.split(/\s+/).filter((c) => c && c !== 'lucide' && !c.startsWith('lucide-')).join(' '));
    }
  }
  return createHash('sha256').update(copy.innerHTML).digest('hex');
}

beforeEach(() => {
  state.wallet = A;
  state.session = A;
  state.license = false;
  state.delivery = false;
  vi.unstubAllGlobals();
});

describe('seller private content and session boundaries (rule 15)', () => {
  it.each(['direct', 'sign-out', 'wallet-first'] as const)('late detail cannot replace the new owner editor (%s)', async (transition) => {
    const late = deferred();
    vi.stubGlobal('fetch', vi.fn((url: string) => url === '/api/store/products/h_a' ? late.promise : Promise.resolve(ownerResponse(url))));
    const { client, refresh } = setup();
    await screen.findByText('Product A');
    const privateKey = ['store', A, 'content', 'h_a'];
    client.setQueryData(privateKey, { value: 'Cached secret A' });
    client.setQueryData(['public-catalog'], { value: 'Public' });
    edit('Product A');
    if (transition === 'wallet-first') {
      state.wallet = B;
      refresh();
      expect(client.getQueryData(privateKey)).toBeUndefined();
    }
    if (transition === 'sign-out') {
      state.session = null;
      refresh();
      expect(document.getElementById('creator-store-product-content')).toBeNull();
      expect(client.getQueryData(privateKey)).toBeUndefined();
    }
    state.wallet = B;
    state.session = B;
    refresh();
    await screen.findByText('Product B');
    expect(content()).toHaveValue('');
    edit('Product B');
    await waitFor(() => expect(content()).toHaveValue(`Secret ${B}`));
    fireEvent.change(content(), { target: { value: 'Unsaved B' } });
    await act(async () => { late.resolve(response({ ok: true, product: product(A), content: { kind: 'text', value: 'Late secret A' } })); });
    expect(content()).toHaveValue('Unsaved B');
    expect(screen.getByLabelText('商品名')).toHaveValue('Product B');
    expect(screen.queryByText('Product A')).not.toBeInTheDocument();
    expect(client.getQueryData(privateKey)).toBeUndefined();
    expect(client.getQueryData(['public-catalog'])).toEqual({ value: 'Public' });
    await waitFor(() => expect(client.getMutationCache().getAll().filter((mutation) => mutation.state.variables === 'h_a')).toHaveLength(0));
  });

  it('late initial owner queries cannot repopulate the old scope after switching accounts', async () => {
    const list = deferred();
    const disclosure = deferred();
    vi.stubGlobal('fetch', vi.fn((url: string) => state.session === A
      ? (url === '/api/store/seller' ? disclosure.promise : list.promise)
      : Promise.resolve(ownerResponse(url))));
    const { client, refresh } = setup();
    state.wallet = B;
    state.session = B;
    refresh();
    await screen.findByText('Product B');
    await act(async () => {
      list.resolve(response({ ok: true, products: [product(A)], max: 12 }));
      disclosure.resolve(response({ ok: true, seller: seller(A) }));
    });
    expect(screen.queryByText('Product A')).not.toBeInTheDocument();
    expect(screen.queryByText('Seller A')).not.toBeInTheDocument();
    expect(screen.getByLabelText('氏名・名称')).toHaveValue('Seller B');
    await waitFor(() => expect(client.getQueryCache().findAll({ queryKey: ['creator-store'] }).map((query) => query.queryKey))
      .toEqual([['creator-store', 'products', B], ['creator-store', 'seller', B]]));
  });

  it('loaded private drafts disappear on sign-out and do not return on reauthentication', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ownerResponse(url)));
    const { refresh } = setup();
    await screen.findByText('Product A');
    edit('Product A');
    await waitFor(() => expect(content()).toHaveValue(`Secret ${A}`));
    fireEvent.change(content(), { target: { value: 'Unsaved private draft' } });
    fireEvent.change(screen.getByLabelText('氏名・名称'), { target: { value: 'Unsaved seller' } });
    state.session = null;
    refresh();
    expect(document.getElementById('creator-store-product-content')).toBeNull();
    state.session = A;
    refresh();
    await screen.findByText('Product A');
    expect(content()).toHaveValue('');
    expect(screen.getByLabelText('氏名・名称')).toHaveValue('Seller A');
  });

  it.each((['product', 'seller'] as const).flatMap((target) => ['save', 'refetch'].map((phase) => ({ target, phase }))))('late $target $phase cannot reset the new owner drafts', async ({ target, phase }) => {
    const late = deferred();
    const refreshResponse = deferred();
    let saved = false;
    const endpoint = target === 'product' ? '/api/store/products' : '/api/store/seller';
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method) { saved = true; return late.promise; }
      if (saved && state.session === A && url === endpoint) return refreshResponse.promise;
      return Promise.resolve(ownerResponse(url));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { refresh } = setup();
    await screen.findByText('Product A');
    const field = target === 'product' ? screen.getByLabelText('商品名') : screen.getByLabelText('氏名・名称');
    fireEvent.change(field, { target: { value: 'Draft A' } });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(saved).toBe(true));
    if (phase === 'refetch') {
      await act(async () => { late.resolve(response({ ok: true, product: product(A), seller: seller(A) })); });
      await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url === endpoint && !init?.method)).toHaveLength(2));
    }
    state.wallet = B;
    state.session = B;
    refresh();
    await screen.findByText('Product B');
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: 'Draft B' } });
    fireEvent.change(screen.getByLabelText('氏名・名称'), { target: { value: 'Seller draft B' } });
    await act(async () => {
      late.resolve(response({ ok: true, product: product(A), seller: seller(A) }));
      refreshResponse.resolve(response({ ok: true, products: [product(A)], max: 12, seller: seller(A) }));
    });
    expect(screen.getByLabelText('商品名')).toHaveValue('Draft B');
    expect(screen.getByLabelText('氏名・名称')).toHaveValue('Seller draft B');
    expect(screen.queryByText('商品を保存しました。')).not.toBeInTheDocument();
    expect(screen.queryByText('販売者情報を保存しました。')).not.toBeInTheDocument();
  });

  it('seller resets only after a successful refetch and preserves drafts after a failed refetch', async () => {
    const refreshed = deferred();
    let didSave = false;
    let retry = false;
    const endpoint = '/api/store/seller';
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (init?.method) { didSave = true; return Promise.resolve(response({ ok: true })); }
      if (url === endpoint && didSave && !retry) return refreshed.promise;
      return Promise.resolve(ownerResponse(url));
    }));
    setup();
    await screen.findByText('Product A');
    const label = '氏名・名称';
    const field = screen.getByLabelText(label);
    fireEvent.change(field, { target: { value: 'Keep draft' } });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(didSave).toBe(true));
    expect(field).toHaveValue('Keep draft');
    expect(field.closest('form')!.querySelector('button[type="submit"]')).toBeDisabled();
    await act(async () => { refreshed.resolve(response({ ok: false, error: 'storage_unavailable' }, 503)); });
    const retryButton = await screen.findByRole('button', { name: '再試行' });
    retry = true;
    fireEvent.click(retryButton);
    expect(await screen.findByLabelText(label)).toHaveValue('Keep draft');
    // A second save gets a successful server refetch, so now the local draft resets.
    fireEvent.submit(screen.getByLabelText(label).closest('form')!);
    await waitFor(() => expect(screen.getByLabelText(label)).toHaveValue('Seller A'));
  });

  // 新しい商品はサーバに作れた (201) 時点でフォームを空に戻し、保存できたと出す。一覧の読み直しが失敗したときに新規の
  // フォームを残すと、「再試行」の後にもう一度押した登録が同じ商品をもう 1 つ作る (2026-12-12 の外部レビューの D)。
  // 読み直しの後には出し直さない (その間に書き始めた次の商品の下書きに「保存しました」を並べない)。
  it.each(['fails', 'succeeds'] as const)('product create clears the form on 201 and the refetch that %s neither re-creates it nor marks the next draft saved', async (outcome) => {
    const refreshed = deferred();
    let retry = false;
    const writes: Array<[string, string]> = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (init?.method) {
        writes.push([url, init.method]);
        return Promise.resolve(response({ ok: true, product: { ...product(A), id: 'h_created', title: 'Keep draft' } }, 201));
      }
      if (url === '/api/store/products' && writes.length > 0 && !retry) return refreshed.promise;
      return Promise.resolve(ownerResponse(url));
    }));
    setup();
    await screen.findByText('Product A');
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: 'Keep draft' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(writes).toEqual([['/api/store/products', 'POST']]));
    await waitFor(() => expect(screen.getByLabelText('商品名')).toHaveValue(''));
    expect(screen.getByText('商品を保存しました。')).toBeInTheDocument();
    // 一覧の読み直しの途中に、次の商品を書き始める。
    fireEvent.change(screen.getByLabelText('商品名'), { target: { value: 'Next draft' } });
    expect(screen.queryByText('商品を保存しました。')).not.toBeInTheDocument();
    if (outcome === 'fails') {
      await act(async () => { refreshed.resolve(response({ ok: false, error: 'storage_unavailable' }, 503)); });
      const retryButton = await screen.findByRole('button', { name: '再試行' });
      retry = true;
      fireEvent.click(retryButton);
    } else {
      await act(async () => { refreshed.resolve(ownerResponse('/api/store/products')); });
    }
    await waitFor(() => expect(screen.getAllByText('Product A').length).toBeGreaterThan(0));
    expect(screen.getByLabelText('商品名')).toHaveValue('Next draft');
    expect(screen.queryByText('商品を保存しました。')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '商品を登録' })).toBeInTheDocument();
    expect(writes).toEqual([['/api/store/products', 'POST']]);
  });
});

describe('seller extraction DOM and request pins', () => {
  // domHash (<svg> の中身だけ除く) の基準値。分割前の merge-base 164f49c2 で採取した。要素・属性・class・
  // 文字・順序の bytes を固定する。code の移動では採り直さない (落ちたら DOM か文言が変わっている)。
  // 2026-10 プロフ磨き上げ P5 で採り直した: 外枠 (rounded-3xl p-6 sm:p-8 → rounded-2xl p-5) と見出し
  // (アイコンの四角 + text-lg → 他のカードと同じ text-sm の見出し) だけを他のカードに揃えた差分。
  // 同 P6 で販売者情報の要約の名前に inline-block (名前の途中で折り返さない) を足して採り直した。
  // 2026-10-19 普通の商品の「利用条件」の欄 (見せ方の中の 3 つの選択と補足) を足して採り直した (license の 4 つは不変)。
  // 2026-10-28 説明欄の下に書き方のヒント (#creator-store-product-desc-hint・aria-describedby) を足して採り直した
  // (ヒントの要素と aria-describedby だけを除くと旧値と一致することを確かめてから)。
  // 2026-11-02 入力欄を高さ 44px・スマホ 16px・placeholder AA にそろえて採り直した (shared.ts の inputClass と
  // CreatorStoreLicenseFields の inputClass を旧 class に戻すと旧値と一致することを確かめてから)。
  // 2026-12-04 販売者情報に「氏名・住所・電話番号は表示せず、請求があれば開示する」の選択 (チェックボックスと説明) を足して
  // 採り直した (その選択の要素を除き、英語の氏名の欄の見出しを旧文言に戻すと旧値と一致することを確かめてから)。
  // 2026-12-06 「実際に試せる URL」の説明に「無料サンプルや体験版のリンクにも使えます」の 1 文を足して採り直した
  // (変えたのは messages の demoUrlHint だけ・main の文言では旧値で通る)。
  // 2026-12-06 販売中の商品に「サイトに貼るカード」の折りたたみを足し、商品一覧の grid の base に grid-cols-1 を足して
  // empty 以外を採り直した (その折りたたみの <details> を除き、ul の class を旧 class に戻すと 10 個とも旧値と一致することを
  // 確かめてから)。
  const domHashes: Record<string, string> = {
    'ja/empty': '4b27ce8f06ab58e697421f620a68206ae9f1b30b81803cbe1d92e792a0f8d154',
    'ja/list': 'b1ca125cb932bd775bdec1461be22560443b3944bcd30112fc1645aa818aa1c3',
    'ja/digital-edit': '35f788f8f004776df6087c5f43de9f9d110188c4e7843267e1b58534ce3c04ba',
    'ja/license-new': 'c515f5f38b7830a94060da2990468a205243de2f14019ff5b121eacdaf030e17',
    'ja/license-edit': 'b35a06e52b6f88a1f5b4b91a0b77d10e58180abbe96ed830ec38062979c7dd06',
    'en/empty': 'ec6db945bc74eb9c940357788d866113b335ebf1fb33a9cfce5c7f75e98c0376',
    'en/list': 'd4e8ba3fb604d86095b2c5f955e6642337f127c4f728d09d7c173dd1e2ff182e',
    'en/digital-edit': '2ff0df6d9e12a60cfd2c939f5b03134e7e7302039c024989122173c1d4af7175',
    'en/license-new': 'e1dc51a64edc65f9d9b45279ffb321f4862b8684c32bdff6625bff9b2735cda1',
    'en/license-edit': '3e6e76a2343733dbc1ed4f0546c0cba71a6ec4d0cce32f93a653fe452ea58d99',
  };
  it.each((['ja', 'en'] as const).flatMap((locale) => ['empty', 'list', 'digital-edit', 'license-new', 'license-edit'].map((mode) => ({ locale, mode }))))('$locale $mode DOM bytes', async ({ locale, mode }) => {
    state.license = mode !== 'empty';
    state.delivery = mode !== 'empty';
    const license = { ...product(), id: 'h_license', title: 'License', productKind: 'license', contentKind: 'text', label: 'api', saleActive: false,
      license: { supply: 10, transferable: false, termsUrl: 'https://example.com/terms', termsVersion: '1' }, registration: { status: 'pending' } };
    const products = mode === 'empty' ? [] : [product(), { ...product(B), contentAvailable: false, saleActive: false }, license];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/store/seller') return response({ ok: true, seller: mode === 'empty' ? null : seller() });
      if (url === '/api/store/products') return response({ ok: true, products, max: 3 });
      return response({ ok: true, product: url.endsWith('h_license') ? license : product(), content: { kind: 'text', value: 'Private instructions' } });
    }));
    const { container } = setup(locale);
    await waitFor(() => expect(content()).not.toBeNull());
    if (mode.endsWith('-edit')) {
      edit(mode === 'license-edit' ? 'License' : 'Product A');
      await waitFor(() => expect(content()).toHaveValue('Private instructions'));
    }
    if (mode === 'license-new') fireEvent.click(screen.getByRole('radio', { name: locale === 'ja' ? '利用ライセンス NFT' : 'Usage license NFT' }));
    expect(domHash(container)).toBe(domHashes[`${locale}/${mode}`]);
  });

  it.each([false, true])('digital POST preserves raw JSON order, nulls and delivery omission (delivery=%s)', async (delivery) => {
    state.delivery = delivery;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => init?.method ? response({ ok: true }) : ownerResponse(url));
    vi.stubGlobal('fetch', fetchMock);
    setup();
    fireEvent.change(await screen.findByLabelText('商品名'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('価格 (JPYC)'), { target: { value: '500' } });
    fireEvent.change(content(), { target: { value: 'https://example.com/private' } });
    fireEvent.submit(screen.getByLabelText('商品名').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    expect(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')).toEqual(['/api/store/products', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-openpay-wallet': A },
      body: '{"title":"New","desc":null,"details":null,"specs":null,"demoUrl":null,"usage":null,"emoji":null,"imageUrl":null,'
        + (delivery ? '"deliveryUrl":"",' : '')
        + '"galleryUrls":[],"priceJpyc":"500","contentKind":"url","content":"https://example.com/private","label":"download","category":null,"tags":[],"handle":"alice","featured":false,"saleActive":false,"usdcEnabled":true}',
    }]);
  });

  it('seller PUT preserves whitespace and sends null for blank disclosure', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => init?.method ? response({ ok: true }) : ownerResponse(url));
    vi.stubGlobal('fetch', fetchMock);
    setup();
    fireEvent.change(await screen.findByLabelText('氏名・名称'), { target: { value: ' Seller ' } });
    fireEvent.change(screen.getByLabelText('購入者向け連絡先'), { target: { value: ' seller@example.com ' } });
    fireEvent.submit(screen.getByLabelText('氏名・名称').closest('form')!);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
    expect(fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')).toEqual(['/api/store/seller', {
      method: 'PUT', headers: { 'content-type': 'application/json', 'x-openpay-wallet': A },
      body: '{"name":" Seller ","contact":" seller@example.com ","disclosure":null}',
    }]);
  });
});

describe('seller request pins for update, license and sale toggles', () => {
  // omitted と null / "" の区別・キー順を生の JSON 文字列で固定する (JSON.parse 比較では順序と省略を見落とす)。
  // 画面の本人 (サインイン中のアドレス) を、読み取りにも書き込みにも付ける。
  const OWNER_HEADERS = { 'x-openpay-wallet': A };
  const JSON_HEADERS = { 'content-type': 'application/json', ...OWNER_HEADERS };
  const rich = {
    id: 'h_rich', payTo: A, title: 'Rich', desc: 'Short', emoji: '🎁', imageUrl: 'https://img.example/a.png',
    deliveryUrl: 'https://files.example/gate', galleryUrls: ['https://img.example/b.png', 'https://img.example/c.png'],
    details: 'Long details', specs: [{ label: 'Format', value: 'PDF' }, { label: 'Pages', value: '12' }],
    demoUrl: 'https://demo.example/try', usage: { commercial: 'allowed', redistribute: 'not_allowed', note: 'Credit please' },
    priceJpyc: '1200', contentKind: 'url', label: 'pdf', category: 'documents',
    tags: ['guide', 'pdf'], handle: 'bob', featured: true, saleActive: true, usdcEnabled: true, contentAvailable: true,
  };
  const license = {
    id: 'h_license', payTo: A, title: 'License', priceJpyc: '1000', contentKind: 'text', label: 'api', saleActive: false,
    contentAvailable: true, productKind: 'license', registration: { status: 'registered' },
    license: { supply: 10, transferable: false, termsUrl: 'https://example.com/terms', termsVersion: '1' },
  };

  function stub(products: unknown[]) {
    const details: Record<string, unknown> = {
      '/api/store/products/h_rich': { product: rich, content: { kind: 'url', value: 'https://private.example/file' } },
      '/api/store/products/h_license': { product: license, content: { kind: 'text', value: 'Private instructions' } },
      '/api/store/products/h_a': { product: product(), content: { kind: 'text', value: `Secret ${A}` } },
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return response({ ok: true, product: {} });
      if (url === '/api/store/seller') return response({ ok: true, seller: seller() });
      if (url === '/api/store/products') return response({ ok: true, products, max: 12 });
      return response({ ok: true, ...(details[url] as object) });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function writes(fetchMock: ReturnType<typeof stub>) {
    return fetchMock.mock.calls.filter(([, init]) => init?.method);
  }

  async function submitEditor(fetchMock: ReturnType<typeof stub>, count = 1) {
    fireEvent.submit(content().closest('form')!);
    await waitFor(() => expect(writes(fetchMock)).toHaveLength(count));
  }

  it('owner reads are no-store GETs with no body', async () => {
    const fetchMock = stub([product()]);
    setup();
    await screen.findByText('Product A');
    edit('Product A');
    await waitFor(() => expect(content()).toHaveValue(`Secret ${A}`));
    expect(fetchMock.mock.calls).toEqual([
      ['/api/store/products', { cache: 'no-store', headers: OWNER_HEADERS }],
      ['/api/store/seller', { cache: 'no-store', headers: OWNER_HEADERS }],
      ['/api/store/products/h_a', { cache: 'no-store', headers: OWNER_HEADERS }],
    ]);
  });

  it.each([false, true])('digital PATCH round-trips loaded values in order (delivery=%s)', async (delivery) => {
    state.delivery = delivery;
    const fetchMock = stub([rich]);
    setup();
    await screen.findByText('Rich');
    edit('Rich');
    await waitFor(() => expect(content()).toHaveValue('https://private.example/file'));
    await submitEditor(fetchMock);
    expect(writes(fetchMock)).toEqual([['/api/store/products/h_rich', {
      method: 'PATCH', headers: JSON_HEADERS,
      body: '{"title":"Rich","desc":"Short","details":"Long details","specs":[{"label":"Format","value":"PDF"},{"label":"Pages","value":"12"}],'
        + '"demoUrl":"https://demo.example/try","usage":{"commercial":"allowed","redistribute":"not_allowed","note":"Credit please"},'
        + '"emoji":"🎁","imageUrl":"https://img.example/a.png",'
        + (delivery ? '"deliveryUrl":"https://files.example/gate",' : '')
        + '"galleryUrls":["https://img.example/b.png","https://img.example/c.png"],"priceJpyc":"1200","contentKind":"url",'
        + '"content":"https://private.example/file","label":"pdf","category":"documents","tags":["guide","pdf"],"handle":"bob",'
        + '"featured":true,"saleActive":true,"usdcEnabled":true}',
    }]]);
  });

  it.each([false, true])('digital PATCH clears optional fields to null/[] and deliveryUrl to "" (delivery=%s)', async (delivery) => {
    state.delivery = delivery;
    const fetchMock = stub([rich]);
    setup();
    await screen.findByText('Rich');
    edit('Rich');
    await waitFor(() => expect(content()).toHaveValue('https://private.example/file'));
    const clear: Record<string, string> = {
      '説明 (任意)': '   ', 詳しい説明: '', 仕様: ' ', '実際に試せる URL': '', '絵文字 (任意)': ' ', '画像 URL (任意)': '',
      '追加画像 URL (任意・最大 4)': '\n', 'カテゴリー (任意)': '', 'タグ (任意・カンマ区切り・最大 5 個)': ' , ',
      掲載するプロフィール: '', 商用利用: '', 再配布・再販売: '', '補足 (200 字まで・例: クレジット表記をお願いします)': ' ',
    };
    for (const [label, value] of Object.entries(clear)) fireEvent.change(screen.getByLabelText(label), { target: { value } });
    if (delivery) fireEvent.change(screen.getByLabelText('保護配布先URL'), { target: { value: '' } });
    await submitEditor(fetchMock);
    expect(writes(fetchMock)).toEqual([['/api/store/products/h_rich', {
      method: 'PATCH', headers: JSON_HEADERS,
      body: '{"title":"Rich","desc":null,"details":null,"specs":null,"demoUrl":null,"usage":null,"emoji":null,"imageUrl":null,'
        + (delivery ? '"deliveryUrl":"",' : '')
        + '"galleryUrls":[],"priceJpyc":"1200","contentKind":"url","content":"https://private.example/file","label":"pdf",'
        + '"category":null,"tags":[],"handle":null,"featured":true,"saleActive":true,"usdcEnabled":true}',
    }]]);
  });

  it.each([
    { terms: 'standard', delivery: false },
    { terms: 'custom', delivery: true },
  ] as const)('license POST sends creation-only fields ($terms terms, delivery=$delivery)', async ({ terms, delivery }) => {
    state.license = true;
    state.delivery = delivery;
    const fetchMock = stub([]);
    setup();
    fireEvent.click(await screen.findByRole('radio', { name: '利用ライセンス NFT' }));
    fireEvent.change(screen.getByLabelText('ライセンス名'), { target: { value: 'API License' } });
    fireEvent.change(screen.getByLabelText('販売数（1〜10,000）'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('価格（JPYC・1,000 以上）'), { target: { value: '1000' } });
    if (terms === 'custom') {
      fireEvent.click(screen.getByRole('radio', { name: '自分の利用条件 URL を指定する' }));
      fireEvent.change(screen.getByLabelText('利用条件 URL（https）'), { target: { value: 'https://example.com/terms' } });
    }
    await submitEditor(fetchMock);
    expect(writes(fetchMock)).toEqual([['/api/store/products', {
      method: 'POST', headers: JSON_HEADERS,
      body: '{"title":"API License","desc":null,"details":null,"specs":null,"demoUrl":null,"emoji":null,"imageUrl":null,'
        + (delivery ? '"deliveryUrl":"",' : '')
        + '"galleryUrls":[],"priceJpyc":"1000","contentKind":"text","content":"","productKind":"license",'
        + `"payTo":"${A}","license":`
        + (terms === 'standard'
          ? '{"supply":10,"transferable":false,"termsPreset":"standard-v1"}'
          : '{"supply":10,"transferable":false,"termsUrl":"https://example.com/terms","termsVersion":"1"}')
        + ',"label":"api","category":null,"tags":[],"handle":"alice","featured":false,"saleActive":false,"usdcEnabled":false}',
    }]]);
  });

  it.each([false, true])('license PATCH omits immutable fields and saleActive (delivery=%s)', async (delivery) => {
    state.license = true;
    state.delivery = delivery;
    const fetchMock = stub([license]);
    setup();
    await screen.findByText('License');
    edit('License');
    await waitFor(() => expect(content()).toHaveValue('Private instructions'));
    await submitEditor(fetchMock);
    expect(writes(fetchMock)).toEqual([['/api/store/products/h_license', {
      method: 'PATCH', headers: JSON_HEADERS,
      body: '{"title":"License","desc":null,"details":null,"specs":null,"demoUrl":null,"emoji":null,"imageUrl":null,'
        + (delivery ? '"deliveryUrl":"",' : '')
        + '"galleryUrls":[],"label":"api","category":null,"tags":[],"handle":null,"featured":false,"usdcEnabled":false}',
    }]]);
  });

  it('sale toggles PATCH only saleActive for digital and license rows', async () => {
    state.license = true;
    const fetchMock = stub([product(), license]);
    setup();
    await screen.findByText('Product A');
    fireEvent.click(within(screen.getByText('Product A').closest('li')!).getByRole('checkbox'));
    await waitFor(() => expect(writes(fetchMock)).toHaveLength(1));
    fireEvent.click(within(screen.getByText('License').closest('li')!).getByRole('button', { name: '公開する' }));
    await waitFor(() => expect(writes(fetchMock)).toHaveLength(2));
    expect(writes(fetchMock)).toEqual([
      ['/api/store/products/h_a', { method: 'PATCH', headers: JSON_HEADERS, body: '{"saleActive":false}' }],
      ['/api/store/products/h_license', { method: 'PATCH', headers: JSON_HEADERS, body: '{"saleActive":true}' }],
    ]);
  });
});

describe('seller extraction DOM pins for error states', () => {
  // domHash (<svg> の中身だけ除く) の基準値。分割前の merge-base 164f49c2 で採取した。
  // code の移動では採り直さない (落ちたら DOM か文言が変わっている)。2026-10 P5 で外枠と見出しの class だけ採り直し。
  // 同 P6 で販売者情報の要約の名前に inline-block を足して採り直し。2026-10-19 利用条件の欄を足して errors の 2 つを採り直し。
  // 2026-10-28 説明欄のヒントを足して 4 つとも採り直し (ヒントと aria-describedby を除くと旧値と一致を確認済み)。
  // 2026-11-02 入力欄の class (高さ 44px・スマホ 16px・placeholder AA) で 4 つとも採り直し (旧 class に戻すと旧値と一致を確認済み)。
  // 2026-12-04 販売者情報の「請求があれば開示する」の選択を足して 4 つとも採り直し (その要素を除き、英語の氏名の欄の見出しを
  // 旧文言に戻すと旧値と一致を確認済み)。
  // 2026-12-06 「実際に試せる URL」の説明の 1 文 (demoUrlHint) で 4 つとも採り直し (main の文言では旧値で通る)。
  // 2026-12-06 「サイトに貼るカード」の折りたたみと商品一覧の grid-cols-1 で 4 つとも採り直し (その <details> を除き、ul の
  // class を旧 class に戻すと旧値と一致を確認済み)。
  const domHashes: Record<string, string> = {
    'ja/errors': 'dd3eda33534f90cdf9ec9a1a337ff94b8cf57990da0014aa3e07bc616df1436b',
    'ja/license-invalid': '2ed0db97386481112e9caa61d594cba88ecb54a66b07b1581e3bea21a63dfb4c',
    'en/errors': '7a32415d76bad6e7fb6b3c49ee67576a5e1e93b6bd6d027b15e22887bd5ef30a',
    'en/license-invalid': '4f31190420f3edfa1b1cf246bbf49546067f7cd48fa55adbb930719b60852a2b',
  };
  it.each((['ja', 'en'] as const).flatMap((locale) => ['errors', 'license-invalid'].map((mode) => ({ locale, mode }))))('$locale $mode DOM bytes', async ({ locale, mode }) => {
    state.license = true;
    state.delivery = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return response({ ok: false, error: 'invalid_seller', detail: 'invalid name' }, 400);
      if (init?.method === 'PATCH') return response({ ok: false, error: 'usdc_pay_to_contract_wallet' }, 409);
      if (url === '/api/store/seller') return response({ ok: true, seller: seller() });
      if (url === '/api/store/products') return response({ ok: true, products: [product()], max: 12 });
      return response({ ok: true, product: product(), content: null });
    }));
    const { container } = setup(locale);
    await screen.findByText('Product A');
    if (mode === 'errors') {
      fireEvent.submit(document.getElementById('creator-store-seller-name')!.closest('form')!);
      fireEvent.click(within(screen.getByText('Product A').closest('li')!).getByRole('checkbox'));
      edit('Product A');
      // 販売者保存・販売切替・本文読込の 3 つのエラー表示が出揃うまで待つ (各 mutation の settle 後にだけ出る)。
      await waitFor(() => expect(container.querySelectorAll('p.text-red-600')).toHaveLength(3));
    } else {
      fireEvent.click(screen.getByRole('radio', { name: locale === 'ja' ? '利用ライセンス NFT' : 'Usage license NFT' }));
      fireEvent.submit(content().closest('form')!);
      await screen.findByRole('alert');
    }
    expect(domHash(container)).toBe(domHashes[`${locale}/${mode}`]);
  });
});

// R11a で唯一 verbatim でない継ぎ目 (editor の inline onSubmit → 親から渡す prop)。jsdom の submit は
// 遷移しないため、preventDefault が抜けても他の test では見えない (実ブラウザでは /create が再読込され下書きが消える)。
describe('seller form submit seam', () => {
  it.each(['seller', 'product', 'license-invalid'] as const)('%s submit is default-prevented', async (target) => {
    state.license = target === 'license-invalid';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => init?.method ? response({ ok: true }) : ownerResponse(url)));
    setup();
    await screen.findByText('Product A');
    if (target === 'license-invalid') fireEvent.click(screen.getByRole('radio', { name: '利用ライセンス NFT' }));
    const form = (target === 'seller' ? screen.getByLabelText('氏名・名称') : content()).closest('form')!;
    const event = createEvent.submit(form);
    fireEvent(form, event);
    expect(event.defaultPrevented).toBe(true);
  });
});
