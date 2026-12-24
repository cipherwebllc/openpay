import { createHash } from 'node:crypto';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { X402DiscoveryView } from '@/components/X402DiscoveryView';
import { renderWithIntl } from '../_helpers/i18n';

// R10a (X402DiscoveryView の機械的分割) の網。分割前の component で全 test が通ることを確認してから
// 分割する: 全 DOM の hash (サインイン前後・節の並び・編集中)・コピー済み表示と展開状態の共有・
// 認証/アカウント切替を跨ぐ下書きと進行中の mutation・owned/公開カタログ両方の invalidate を固定する。
// B-R10c: 下書きの破棄と古い mutation の UI 反映抑止・送信元だけの owned 無効化は意図して変更。
// R10b: owner 一覧・フォームは findBy で dynamic 読み込み後の描画を待ち、DOM hash は R10a の値を保つ。
// 2026-10-21: AI ストアの磨き上げ (カードを 5 要素に・双子を 1 枚に・出品者の状態・節の並び) で DOM が変わったため、全 hash を意図して採り直し。
// 同日、ページ幅を広げたのに合わせ出品フォームの入力欄を max-w-2xl に抑えたので、出品節の hash だけ再採取。
// 同日、Codex の指摘で価格の両通貨の注記 (JPYC の内訳・USDC の上乗せなし) を常に組で出すようにしたので、カタログと登録一覧の hash を再採取。
// 2026-10-22: SDK / MCP の動作条件を Node 22 以上にし、試し方の案内 (tryIntro) を「Node.js 22+」にしたので、エージェントから使う節の hash だけ再採取。
// 2026-09-26: 「2円で試す」節の SDK 例を鍵の入力方式 (read -s・コマンド行に鍵を書かない) に変更したため、当該節と all の hash を意図して更新。

const auth = vi.hoisted(() => ({
  address: undefined as string | undefined,
  connected: false,
  signedIn: false,
  signingIn: false,
  signIn: vi.fn(async (_statement: string) => {}),
}));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: auth.address, isConnected: auth.connected }),
}));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: auth.signedIn, isSigningIn: auth.signingIn, signIn: auth.signIn,
  }),
}));
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <button type="button">Connect fixture</button>,
}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, enableX402DualRailUi: true } };
});

const ADDRESS_A = '0x1111111111111111111111111111111111111111';
const ADDRESS_B = '0x2222222222222222222222222222222222222222';
const ITEM = {
  title: 'Catalog fixture', resource: 'https://example.com/api/paid/fixture',
  description: 'Catalog description', trigger: 'Buy when needed', category: 'data',
  priceJpyc: '101', docsUrl: 'https://example.com/docs', license: 'Catalog license',
  updatedAt: '2026-09-22T23:30:00Z', verifiedAt: '2026-09-23T00:00:00Z', official: true,
  usdc: { priceUsd: '0.02', serviceName: 'Fixture' },
  accepts: [{ extra: { openpay: { feeValue: '1010000000000000000' } } }],
};
const OWNED = {
  id: 'owned-a', title: 'Owned fixture', url: 'https://example.com/owned',
  description: 'Owned description', priceJpyc: '101', category: 'api', payTo: ADDRESS_A,
  docsUrl: 'https://example.com/docs', license: 'Owned license',
  hidden: true, paywallSnippet: 'fixture gate\nsecond line',
  usdc: { priceUsd: '0.02', payTo: ADDRESS_A, serviceName: 'Fixture' },
};
const OTHER = { ...OWNED, id: 'owned-b', title: 'Other account fixture', url: 'https://example.com/other', payTo: ADDRESS_B };
const USDC = [{ title: 'USDC fixture', resource: 'https://example.com/usdc', description: 'USDC description', category: 'data' as const, priceUsd: '0.01' }];
const URL_PLACEHOLDER = 'https://api.example.jp/paid/weather';
const reply = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function owner(address = ADDRESS_A) {
  auth.connected = true;
  auth.signedIn = true;
  auth.address = address;
}
function mount(locale: 'ja' | 'en' = 'ja', overrides: Partial<ComponentProps<typeof X402DiscoveryView>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={qc}>
      <X402DiscoveryView
        maxResourcesPerMerchant={100}
        featured={<h2>Featured fixture</h2>}
        usdcItems={USDC}
        usdcArc
        freshnessByPath={{ '/api/paid/fixture': { latestEventDate: '2026-09-23', totalEvents: 42 } }}
        {...overrides}
      />
    </QueryClientProvider>
  );
  const view = renderWithIntl(tree(), { locale });
  return { ...view, qc, refresh: () => view.rerender(tree()) };
}
async function ownerReady(title = 'Owned fixture') {
  // 一覧とフォームは別 chunk なので、片方の到着だけでは DOM pin / 操作を始めない。
  await Promise.all([screen.findByText(title), screen.findByPlaceholderText(URL_PLACEHOLDER)]);
}
// URL のコピーチップの名前は可視テキスト (scheme を外した短い URL) から導かれる。
const COPY_CATALOG = /^コピー example\.com\/…\/fixture/;
const COPIED_CATALOG = /^コピーしました example\.com\/…\/fixture/;
function catalogCard() {
  return screen.getByText('Catalog fixture').closest('li')!;
}
// 出品フォームの節 (サインイン前後・畳み込みの有無を問わず registerSubtitle は節の中にある)。
function registrationSection() {
  return screen.getByText('402 ゲートを置くだけ。エージェントが見つけて JPYC で支払い、受取は直接着金。').closest('section')!;
}
function detailsOf(summaryText: string) {
  return screen.getByText(summaryText).closest('details')!;
}
// この画面の <svg> はすべて lucide-react の icon。版更新で path data や既定の描画属性 (viewBox/stroke 等)、
// icon 名の改名で lucide が付ける class (lucide / lucide-*) が変わり、自前の code と無関係に hash が落ちる。
// そこで複製した tree の各 <svg> の子を空にし、属性は配置と a11y に効く class/width/height/role/aria-* だけ
// 残し、class からも lucide / lucide-* を外す (<svg> 自体と位置・自前の utility class は残す。R11b の QR の網と
// 同じ規則)。<svg> の外の DOM は bytes のまま (実 DOM は触らない)。
const SVG_KEPT_ATTR = /^(class|width|height|role|aria-.+)$/;
function withoutSvgInternals(root: HTMLElement) {
  const copy = root.cloneNode(true) as HTMLElement;
  for (const svg of copy.querySelectorAll('svg')) {
    svg.replaceChildren();
    for (const { name } of [...svg.attributes]) if (!SVG_KEPT_ATTR.test(name)) svg.removeAttribute(name);
    const cls = svg.getAttribute('class');
    if (cls !== null) {
      svg.setAttribute('class', cls.split(/\s+/).filter((c) => c && c !== 'lucide' && !c.startsWith('lucide-')).join(' '));
    }
  }
  return copy;
}
function hashDom(container: HTMLElement) {
  // 基準値は分割前 (origin/main との merge-base) の component で採取した。<svg> の中身以外は正規化しない。
  // 基準値を意図して採り直すときは、基準にする code (分割の網なら分割前) で `npx vitest run -u <この file>` を
  // 実行して inline snapshot を更新し、同じ file が比較先の code でも書き換えなしで通ることを確かめる。
  // all = 全 DOM の sha256 (網の本体)。parts = 最上位の節ごとの短い hash と冒頭の文字で、落ちたときに
  // どの節が変わったかを snapshot の diff に出す補助 (all は弱めない)。行単位の差分が要るときは、ここで
  // 一時的に withoutSvgInternals(container).innerHTML を分割前後の両 tree で書き出して diff する。
  const sha256 = (html: string) => createHash('sha256').update(html).digest('hex');
  const dom = withoutSvgInternals(container);
  return {
    all: sha256(dom.innerHTML),
    parts: [...dom.firstElementChild!.children].map((el) => (
      `${el.tagName.toLowerCase()} ${sha256(el.outerHTML).slice(0, 12)} ${el.textContent!.slice(0, 16)}`
    )),
  };
}

beforeEach(() => {
  Object.assign(auth, { address: undefined, connected: false, signedIn: false, signingIn: false });
  auth.signIn.mockClear();
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-24T12:00:00Z'));
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => reply(
    url === '/api/discovery' ? { items: [ITEM] } : { resources: [OWNED] },
  )));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => {}) } });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('R10a pre-extraction pinning', () => {
  async function captureDom(locale: 'ja' | 'en') {
    const view = mount(locale);
    const cold = hashDom(view.container);
    expect(screen.getByRole('button', { name: 'Connect fixture' })).toBeInTheDocument();
    await screen.findByText('Catalog fixture');
    const disconnected = hashDom(view.container);
    auth.connected = true;
    auth.address = ADDRESS_A;
    view.refresh();
    const connected = hashDom(view.container);
    owner();
    view.refresh();
    await ownerReady();
    const registration = (await screen.findByPlaceholderText(URL_PLACEHOLDER)).closest('section')!;
    await waitFor(() => expect(registration.querySelector('details')).not.toHaveAttribute('open'));
    const signedIn = hashDom(view.container);
    fireEvent.click(within(screen.getByText('Owned fixture').closest('li')!).getByRole('button', { name: locale === 'ja' ? '編集' : 'Edit' }));
    await waitFor(() => expect(registration.querySelector('details')).toHaveAttribute('open'));
    const editing = hashDom(view.container);
    return { cold, disconnected, connected, signedIn, editing };
  }

  it('pins complete ja DOM through cold render, auth and editing', async () => {
    expect(await captureDom('ja')).toMatchInlineSnapshot(`
      {
        "cold": {
          "all": "3be0fa2f2b6a64a5d8d62bdd4fa573c9c9616a5b20796a0e3502a9009031d15f",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 450e0ebd864f カタログ",
            "section b95b8297850d エージェントから使う発見: /a",
            "section 894a12bf6e73 API を出品する402 ゲート",
          ],
        },
        "connected": {
          "all": "03bbfe3651212baec50f001375b11908746d0c6ef4de29fbdd6a5ad9285e47c1",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 8969272b516b カタログ2カタログ検索すべて2J",
            "section b95b8297850d エージェントから使う発見: /a",
            "section 736596090ae5 API を出品する402 ゲート",
          ],
        },
        "disconnected": {
          "all": "4dabf2bb940aaefb33a96bb7cd6ef937723b5595a377ac394b811fa777ad748b",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 8969272b516b カタログ2カタログ検索すべて2J",
            "section b95b8297850d エージェントから使う発見: /a",
            "section 894a12bf6e73 API を出品する402 ゲート",
          ],
        },
        "editing": {
          "all": "67a5b5a53ac42ccfec5c706d12716859d1d9a022b92c0c7535eac470a9c127eb",
          "parts": [
            "section a20522adf6e7 あなたの登録公開中 0非表示 1",
            "section 1aa36b0c313f 掲載を編集402 ゲートを置くだ",
            "section 8969272b516b カタログ2カタログ検索すべて2J",
            "section b95b8297850d エージェントから使う発見: /a",
          ],
        },
        "signedIn": {
          "all": "2751eb55672cacfff507496646286c927155eca22dacae1fcc370b1a6020df17",
          "parts": [
            "section a20522adf6e7 あなたの登録公開中 0非表示 1",
            "section d09b3fb6dadc 新しい API を出品する402",
            "section 8969272b516b カタログ2カタログ検索すべて2J",
            "section b95b8297850d エージェントから使う発見: /a",
          ],
        },
      }
    `);
  });

  it('pins complete en DOM through cold render, auth and editing', async () => {
    expect(await captureDom('en')).toMatchInlineSnapshot(`
      {
        "cold": {
          "all": "07a57fbb270c1fe7e3fb326829955ec532a53de78cac2f293e009f1604f8326d",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section c2deb3c3a026 Catalog",
            "section 573668e8f979 Use from your ag",
            "section fc5d4ee7b2fa List your APIPut",
          ],
        },
        "connected": {
          "all": "84a7e35941c90827b00aef4c525cc2c8fb3eb6c10817f681de42eff1717c9155",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 3dbddc53c707 Catalog2Catalog ",
            "section 573668e8f979 Use from your ag",
            "section 97edfb049437 List your APIPut",
          ],
        },
        "disconnected": {
          "all": "bc9740c1eb7a19916368ad9db1424e9b8637b92759736c5d02c68991ecd943c2",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 3dbddc53c707 Catalog2Catalog ",
            "section 573668e8f979 Use from your ag",
            "section fc5d4ee7b2fa List your APIPut",
          ],
        },
        "editing": {
          "all": "db85e7b72a523d3abbdce41de8badad5e048857df4be23ba2b0b0e277daa7a8f",
          "parts": [
            "section a01ebd03f79a Your registratio",
            "section 0a10646578fa Edit listingPut ",
            "section 3dbddc53c707 Catalog2Catalog ",
            "section 573668e8f979 Use from your ag",
          ],
        },
        "signedIn": {
          "all": "001768facf5eb2fa005435f616a67653a130882f73efbed809617cb2c7588cec",
          "parts": [
            "section a01ebd03f79a Your registratio",
            "section f8143a6fed07 List a new APIPu",
            "section 3dbddc53c707 Catalog2Catalog ",
            "section 573668e8f979 Use from your ag",
          ],
        },
      }
    `);
  });

  it('keeps connect/sign-in entry points, catalog filters, expansion and in-flight copy across auth transitions', async () => {
    const clipboard = deferred<void>();
    vi.mocked(navigator.clipboard.writeText).mockReturnValue(clipboard.promise);
    const view = mount();
    await screen.findByText('Catalog fixture');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Catalog' } });
    fireEvent.click(within(catalogCard()).getByRole('button', { name: '詳しく' }));
    fireEvent.click(within(catalogCard()).getByRole('button', { name: COPY_CATALOG }));
    auth.connected = true;
    auth.address = ADDRESS_A;
    view.refresh();
    fireEvent.click(screen.getByRole('button', { name: 'ウォレットでサインイン' }));
    expect(auth.signIn).toHaveBeenCalledOnce();
    expect(auth.signIn).toHaveBeenCalledWith('OpenPay x402 ファシリテーターにサインインします。');
    auth.signingIn = true;
    view.refresh();
    expect(screen.getByRole('button', { name: 'サインイン中…' })).toBeDisabled();
    auth.signingIn = false;
    owner();
    view.refresh();
    await ownerReady();
    await act(async () => clipboard.resolve());
    expect(screen.getByRole('searchbox')).toHaveValue('Catalog');
    expect(within(catalogCard()).getByRole('button', { name: '閉じる' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(catalogCard()).getByRole('button', { name: COPIED_CATALOG })).toBeInTheDocument();
    expect(within(catalogCard()).getByText('利用条件: Catalog license')).toBeInTheDocument();
    // コピー済み表示は owner カードと公開カタログで 1 つを共有する (別カードのコピーで前の表示が消える)。
    vi.mocked(navigator.clipboard.writeText).mockResolvedValue();
    fireEvent.click(within(screen.getByText('Owned fixture').closest('li')!).getByRole('button', { name: /^コピー example\.com\/owned/ }));
    await waitFor(() => expect(within(catalogCard()).getByRole('button', { name: COPY_CATALOG })).toBeInTheDocument());
    auth.signedIn = false;
    view.refresh();
    expect(screen.queryByText('Owned fixture')).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toHaveValue('Catalog');
    expect(within(catalogCard()).getByRole('button', { name: '閉じる' })).toHaveAttribute('aria-expanded', 'true');
  });

  it.each(['wallet switch', 'sign-out'] as const)('clears edit drafts and editId on %s (B-R10c)', async (transition) => {
    owner();
    const pendingB = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/discovery') return reply({ items: [ITEM] });
      return auth.address === ADDRESS_B ? pendingB.promise : reply({ resources: [OWNED] });
    }));
    const view = mount();
    await screen.findByPlaceholderText(URL_PLACEHOLDER);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/draft' } });
    fireEvent.click(within(screen.getByText('Owned fixture').closest('li')!).getByRole('button', { name: '詳しく' }));
    if (transition === 'wallet switch') {
      owner(ADDRESS_B);
      view.refresh();
      await waitFor(() => expect(view.qc.isFetching({ queryKey: ['x402', 'owned', ADDRESS_B] })).toBe(1));
      expect(screen.queryByText('Owned fixture')).not.toBeInTheDocument();
      expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('');
      await act(async () => pendingB.resolve(reply({ resources: [OTHER] })));
      await screen.findByText('Other account fixture');
    } else {
      auth.signedIn = false;
      view.refresh();
      expect(screen.queryByPlaceholderText(URL_PLACEHOLDER)).not.toBeInTheDocument();
      expect(screen.queryByText('掲載を編集')).not.toBeInTheDocument();
    }
    owner();
    view.refresh();
    await ownerReady();
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('');
    expect(screen.queryByRole('button', { name: '更新する' })).not.toBeInTheDocument();
    for (const input of registrationSection().querySelectorAll('input:not([type="checkbox"])')) {
      expect(input).toHaveValue('');
    }
    expect(screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' })).not.toBeChecked();
    expect(within(screen.getByText('Owned fixture').closest('li')!).getByRole('button', { name: '閉じる' })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: '編集' }));
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('');
    expect(screen.queryByRole('button', { name: '更新する' })).not.toBeInTheDocument();
  });

  it('does not display a late owned response for the previous wallet', async () => {
    owner();
    const pendingA = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/discovery') return reply({ items: [ITEM] });
      return auth.address === ADDRESS_A ? pendingA.promise : reply({ resources: [OTHER] });
    }));
    const view = mount();
    await screen.findByText('Catalog fixture');
    owner(ADDRESS_B);
    view.refresh();
    await screen.findByText('Other account fixture');
    await act(async () => pendingA.resolve(reply({ resources: [OWNED] })));
    expect(screen.queryByText('Owned fixture')).not.toBeInTheDocument();
    expect(view.qc.getQueryData(['x402', 'owned', ADDRESS_A])).toEqual([OWNED]);
    expect(view.qc.getQueryData(['x402', 'owned', ADDRESS_B])).toEqual([OTHER]);
  });

  it.each(['POST', 'PATCH', 'DELETE'] as const)('pins in-flight %s wire bytes, feedback and invalidation for the submitting wallet', async (method) => {
    owner();
    const pendingMutation = deferred<Response>();
    const pendingCatalog = deferred<Response>();
    const pendingOwned = deferred<Response>();
    let completing = false;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return pendingMutation.promise;
      if (url === '/api/discovery') return completing ? pendingCatalog.promise : reply({ items: [ITEM] });
      return completing ? pendingOwned.promise : reply({ resources: [OWNED] });
    });
    vi.stubGlobal('fetch', fetchFn);
    const view = mount();
    await ownerReady();
    if (method === 'POST') {
      fireEvent.click(screen.getByText('新しい API を出品する'));
      fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/new' } });
      fireEvent.click(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' }));
      fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    } else if (method === 'PATCH') {
      fireEvent.click(screen.getByRole('button', { name: '編集' }));
      fireEvent.click(screen.getByRole('button', { name: '更新する' }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: '削除' }));
      fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    }
    await waitFor(() => expect(fetchFn.mock.calls.some(([, init]) => init?.method === method)).toBe(true));
    const mutationCall = fetchFn.mock.calls.find(([, init]) => init?.method === method);
    expect(mutationCall).toEqual(method === 'DELETE'
      ? ['/api/facilitator/resources/owned-a', { method: 'DELETE' }]
      : [method === 'POST' ? '/api/facilitator/resources' : '/api/facilitator/resources/owned-a', {
          method,
          // 新しく登録するときだけ画面の本人を添える (編集・削除は掲載の持ち主を server が確かめる)。
          headers: { 'content-type': 'application/json', ...(method === 'POST' ? { 'x-openpay-wallet': ADDRESS_A } : {}) },
          body: method === 'POST'
            ? '{"url":"https://example.com/new","description":"","priceJpyc":"","category":"","attested":true}'
            : '{"url":"https://example.com/owned","description":"Owned description","priceJpyc":"101","category":"api","payTo":"0x1111111111111111111111111111111111111111","title":"Owned fixture","docsUrl":"https://example.com/docs","license":"Owned license","usdc":{"priceUsd":"0.02","payTo":"0x1111111111111111111111111111111111111111","serviceName":"Fixture"}}',
        }]);
    if (method !== 'DELETE') expect(screen.getByRole('button', { name: method === 'POST' ? '登録中…' : '更新中…' })).toBeDisabled();
    const invalidate = vi.spyOn(view.qc, 'invalidateQueries');
    completing = true;
    await act(async () => pendingMutation.resolve(reply({ resource: OWNED, paywallSnippet: 'created gate' })));
    await waitFor(() => expect(invalidate.mock.calls).toEqual([
      [{ queryKey: ['x402', 'discovery'] }], [{ queryKey: ['x402', 'owned', ADDRESS_A] }],
    ]));
    expect(view.qc.getQueryState(['x402', 'owned', ADDRESS_A])?.isInvalidated).toBe(true);
    expect(screen.queryByText('Catalog fixture')).not.toBeInTheDocument();
    // 再取得中はカードの形の骨組み (4 枚・各 1 つのアイコン枠 = rounded-xl の pulse)。
    expect(view.container.querySelectorAll('.animate-pulse.rounded-xl')).toHaveLength(4);
    await act(async () => {
      pendingCatalog.resolve(reply({ items: [{ ...ITEM, title: 'Refetched catalog' }] }));
      pendingOwned.resolve(reply({ resources: [OWNED] }));
    });
    await screen.findByText('Refetched catalog');
    expect(screen.getByText(method === 'POST' ? '登録しました。' : method === 'PATCH' ? '更新しました。' : '削除しました。')).toBeInTheDocument();
    if (method !== 'DELETE') expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('');
    expect(fetchFn.mock.calls.filter(([, init]) => init?.method)).toHaveLength(1);
  });

  it('pins DOM across catalog paging/filters and the owner register → gate error → created → owned flow', async () => {
    const catalogItems = [
      ITEM,
      ...Array.from({ length: 9 }, (_, i) => ({
        resource: i === 0 ? 'http://insecure.example/api' : `https://example.com/api/${i}`,
        description: i === 1 ? 'Long extra description. '.repeat(8).trim() : `Extra item ${i}`,
        category: ['api', 'mcp', 'content'][i % 3],
        priceJpyc: String(10 + i),
        accepts: i % 2 === 0 ? [{ extra: { openpay: { feeValue: '100000000000000000' } } }] : [],
        ...(i === 2 ? { usdc: { priceUsd: '0.5' } } : {}),
      })),
    ];
    let ownedList: unknown[] = [];
    const mutationReplies = [
      { ok: false, body: { error: 'gate_not_openpay', paywallSnippet: 'gate fixture snippet' } },
      { ok: true, body: { resource: { url: 'https://example.com/new' }, paywallSnippet: 'created fixture snippet' } },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const next = mutationReplies.shift()!;
        if (next.ok) {
          ownedList = [{
            ...OWNED, id: 'owned-new', title: 'Registered fixture', hidden: false,
            docsUrl: 'http://insecure.example/docs', license: undefined, usdc: undefined,
          }];
        }
        return reply(next.body, next.ok);
      }
      if (url === '/api/discovery') return reply({ items: catalogItems });
      return reply({ resources: ownedList });
    }));
    const view = mount('ja', { usdcArc: false, maxResourcesPerMerchant: 5, freshnessByPath: undefined });
    await screen.findByText('Catalog fixture');
    const dom: Record<string, ReturnType<typeof hashDom>> = { catalog: hashDom(view.container) };
    fireEvent.click(screen.getByRole('button', { name: 'さらに 3 件を表示' }));
    dom.shownMore = hashDom(view.container);
    fireEvent.click(screen.getByRole('button', { name: /^USDC\s*3$/ }));
    dom.usdcFilter = hashDom(view.container);
    fireEvent.click(screen.getByRole('button', { name: /^すべて\s*\d+$/ }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Extra item' } });
    dom.search = hashDom(view.container);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz-no-match' } });
    dom.noResults = hashDom(view.container);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });

    owner();
    view.refresh();
    await waitFor(() => expect(view.qc.getQueryState(['x402', 'owned', ADDRESS_A])?.status).toBe('success'));
    await screen.findByPlaceholderText(URL_PLACEHOLDER);
    dom.ownerEmpty = hashDom(view.container);
    fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/new' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' }));
    fireEvent.change(screen.getByPlaceholderText('0.005'), { target: { value: '0.01' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' }));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    const gateSnippet = (await screen.findByText('gate fixture snippet')).parentElement!;
    dom.gateError = hashDom(view.container);
    fireEvent.click(within(gateSnippet).getByRole('button', { name: 'コピー' }));
    await within(gateSnippet).findByRole('button', { name: 'コピーしました' });
    dom.gateErrorCopied = hashDom(view.container);
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    await screen.findByText('Registered fixture');
    await waitFor(() => expect(view.qc.isFetching()).toBe(0));
    expect(screen.getByText('登録しました。')).toBeInTheDocument();
    dom.created = hashDom(view.container);
    const card = screen.getByText('Registered fixture').closest('li')!;
    fireEvent.click(within(card).getByRole('button', { name: 'スニペット' }));
    dom.snippetOpen = hashDom(view.container);
    fireEvent.click(within(card).getByRole('button', { name: '削除' }));
    dom.confirmDelete = hashDom(view.container);
    expect(dom).toMatchInlineSnapshot(`
      {
        "catalog": {
          "all": "f3a42c86cd2dfc6071bff1dfe9d7c9349b1e6333607c9e1bcba3a86d6a4e5562",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 566d020c268d カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
            "section 894a12bf6e73 API を出品する402 ゲート",
          ],
        },
        "confirmDelete": {
          "all": "99055bf389913aae073a398c1ca69a51c83f3152e686711aadda1b247bacf3fd",
          "parts": [
            "section 830bfebf3f3b あなたの登録公開中 1Regis",
            "section 55ae88181aba 新しい API を出品する402",
            "section 6721adf76859 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
          ],
        },
        "created": {
          "all": "568d92670753eabc05cbf15d456cae3e9ed1e24d2c0a23c2e15effa6d578358a",
          "parts": [
            "section 58b2c4f95c80 あなたの登録公開中 1Regis",
            "section 55ae88181aba 新しい API を出品する402",
            "section 6721adf76859 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
          ],
        },
        "gateError": {
          "all": "5cef5423fd2fcfce126d4fc4f1cd59c0ccd746f8ef942bd72542b538c4b6cd28",
          "parts": [
            "section 31fc62e36612 API を出品する402 ゲート",
            "section 6721adf76859 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
          ],
        },
        "gateErrorCopied": {
          "all": "cbb549ac40cf8c182818de30694789df8804b1335b98199c12b37eda8ca22cb4",
          "parts": [
            "section b2185b53af75 API を出品する402 ゲート",
            "section 6721adf76859 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
          ],
        },
        "noResults": {
          "all": "bdc997fba938b5432409f798b9a6dfb63e073155e18011668dca9f610323f209",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 8473d0e6cbb3 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
            "section 894a12bf6e73 API を出品する402 ゲート",
          ],
        },
        "ownerEmpty": {
          "all": "e1b4840e6466ed12dc1781d37172c3ed0bc9d679d6bd60d8006781a57cfeaef7",
          "parts": [
            "section a5e13d472e75 API を出品する402 ゲート",
            "section 6721adf76859 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
          ],
        },
        "search": {
          "all": "a0d38d4cb1301dd40a12af8d1270991d9277df0e8cad5b3d89915175ce9bc68c",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 3a8406251d96 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
            "section 894a12bf6e73 API を出品する402 ゲート",
          ],
        },
        "shownMore": {
          "all": "5193c760608cd3de97822c43673081c347e7dc0ecc92445f3956c30c9d79a346",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section 6721adf76859 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
            "section 894a12bf6e73 API を出品する402 ゲート",
          ],
        },
        "snippetOpen": {
          "all": "84f049da49bf5cb8921660d279e3fcc65634dfc0271d76115113953a5be7ea89",
          "parts": [
            "section f1e217ce6a84 あなたの登録公開中 1Regis",
            "section 55ae88181aba 新しい API を出品する402",
            "section 6721adf76859 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
          ],
        },
        "usdcFilter": {
          "all": "b3f7de54becf535efb86f53d2e2c528658e414944f82fb353c5b91f9b7cf831b",
          "parts": [
            "h2 3282793f6040 Featured fixture",
            "section a40398d40f55 カタログ11カタログ検索すべて1",
            "section b95b8297850d エージェントから使う発見: /a",
            "section 894a12bf6e73 API を出品する402 ゲート",
          ],
        },
      }
    `);
  });

  // 並び替えは型の異なる要素を同じ位置に置くので、サインイン/サインアウトのたびに featured (閲覧者のみ)・公開カタログ・
  // 出品フォームの節は作り直され、非制御の <details> 開閉と focus を失う。「エージェントから使う」節 (DiscoveryExamples) は
  // 閲覧者・出品者どちらの並びでも同じ位置 (2 番目の子) なので同じ node のまま、中の「試す」「MCP」の開閉も保つ。
  // 2026-10-21: 出品フォームの節は閲覧者では末尾 (#sell)・出品者ではカタログの前に動く。購入ガードは常時 1 行になり
  // <details> ではなくなった (中身は MCP の節の中)。現在の挙動を固定する: panel に key を足す・並べ方や要素の型を変えると落ちる。
  it('pins which sections remount (losing uncontrolled <details> state and focus) at sign-in and sign-out', async () => {
    const view = mount();
    await screen.findByText('Catalog fixture');
    const nodes = () => ({
      featured: screen.queryByText('Featured fixture'),
      catalog: screen.getByRole('searchbox').closest('section')!,
      registration: registrationSection(),
      search: screen.getByRole('searchbox'),
      agent: document.getElementById('agent')!,
      tryIt: detailsOf('2円で試す'),
      mcp: detailsOf('MCP で使う'),
    });
    type Nodes = ReturnType<typeof nodes>;
    const openAndFocus = (n: Nodes) => {
      n.tryIt.open = true;
      n.mcp.open = true;
      n.search.focus();
      expect(document.activeElement).toBe(n.search);
    };
    const expectRemountedAround = (before: Nodes, after: Nodes) => {
      for (const key of ['catalog', 'registration', 'search'] as const) {
        expect(after[key], key).not.toBe(before[key]);
        expect(before[key].isConnected, key).toBe(false);
      }
      // 注目バナーは閲覧者にだけある: あった側の node は外れる。
      if (before.featured) expect(before.featured.isConnected).toBe(false);
      expect(document.activeElement).toBe(document.body);
      expect(after.agent).toBe(before.agent);
      expect(after.tryIt).toBe(before.tryIt);
      expect(after.mcp).toBe(before.mcp);
      expect(after.tryIt.open).toBe(true);
      expect(after.mcp.open).toBe(true);
    };
    const signedOut = nodes();
    expect(signedOut.featured).not.toBeNull();
    openAndFocus(signedOut);
    owner();
    view.refresh();
    await ownerReady();
    const signedIn = nodes();
    expect(signedIn.featured).toBeNull();
    expectRemountedAround(signedOut, signedIn);
    openAndFocus(signedIn);
    auth.signedIn = false;
    view.refresh();
    expect(screen.queryByText('Owned fixture')).not.toBeInTheDocument();
    const signedOutAgain = nodes();
    expect(signedOutAgain.featured).not.toBeNull();
    expectRemountedAround(signedIn, signedOutAgain);
  });

  // owned が 0 → 1 件になると出品フォームは <details> に畳まれ、中身 (入力欄) は作り直される (節自体は残る)。
  it('pins that the registration form content remounts when it folds into <details> (owned 0 → 1)', async () => {
    owner();
    const pendingOwned = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (
      url === '/api/discovery' ? reply({ items: [ITEM] }) : pendingOwned.promise
    )));
    mount();
    await screen.findByText('Catalog fixture');
    const section = registrationSection();
    const urlInput = await screen.findByPlaceholderText(URL_PLACEHOLDER);
    expect(urlInput.closest('details')).toBeNull();
    urlInput.focus();
    await act(async () => pendingOwned.resolve(reply({ resources: [OWNED] })));
    await ownerReady();
    expect(registrationSection()).toBe(section);
    const folded = screen.getByPlaceholderText(URL_PLACEHOLDER);
    expect(folded).not.toBe(urlInput);
    expect(folded.closest('details')).not.toHaveAttribute('open');
    expect(document.activeElement).toBe(document.body);
  });

  // コピー済み表示は examples (試す / MCP) と公開カタログで 1 つを共有する: 別の場所をコピーすると前の表示は消える。
  it('shares one copied indicator between the examples (try / MCP) and the catalog cards', async () => {
    mount();
    await screen.findByText('Catalog fixture');
    const tryIt = detailsOf('2円で試す');
    const mcp = detailsOf('MCP で使う');
    fireEvent.click(within(mcp).getByRole('button', { name: 'コピー' }));
    await within(mcp).findByRole('button', { name: 'コピーしました' });
    expect(within(catalogCard()).getByRole('button', { name: COPY_CATALOG })).toBeInTheDocument();
    fireEvent.click(within(catalogCard()).getByRole('button', { name: COPY_CATALOG }));
    await within(catalogCard()).findByRole('button', { name: COPIED_CATALOG });
    expect(within(mcp).getByRole('button', { name: 'コピー' })).toBeInTheDocument();
    fireEvent.click(within(tryIt).getAllByRole('button', { name: 'コピー' })[0]);
    await within(tryIt).findByRole('button', { name: 'コピーしました' });
    expect(within(catalogCard()).getByRole('button', { name: COPY_CATALOG })).toBeInTheDocument();
    expect(within(mcp).getByRole('button', { name: 'コピー' })).toBeInTheDocument();
    expect(vi.mocked(navigator.clipboard.writeText).mock.calls.map(([text]) => text.split('\n')[0])).toEqual([
      '{', 'https://example.com/api/paid/fixture', 'curl -i https://open-pay.jp/api/paid/demo',
    ]);
  });

  // hook の順序 = 公開カタログの query を owned の query より先に登録する (サインイン済みの初回 mount で固定)。
  it('registers and fetches the public catalog query before the owned query on a signed-in cold mount', async () => {
    owner();
    const view = mount();
    await ownerReady();
    expect(view.qc.getQueryCache().getAll().map((query) => query.queryKey)).toEqual([
      ['x402', 'discovery'], ['x402', 'owned', ADDRESS_A],
    ]);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      '/api/discovery', '/api/facilitator/resources',
    ]);
  });

  it('pins the empty-catalog DOM', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({ items: [] })));
    const view = mount('ja', { usdcItems: [] });
    await waitFor(() => expect(view.qc.isFetching()).toBe(0));
    expect(screen.getByText('まだ登録されたリソースはありません。')).toBeInTheDocument();
    expect(hashDom(view.container)).toMatchInlineSnapshot(`
      {
        "all": "db0d21a919b53f5f9759b34af80430406078a804d42c365c5df0885a151f6a32",
        "parts": [
          "h2 3282793f6040 Featured fixture",
          "section bc24fd3f229f カタログまだ登録されたリソースは",
          "section 86d3354dcdd9 エージェントから使う発見: /a",
          "section 894a12bf6e73 API を出品する402 ゲート",
        ],
      }
    `);
  });
});

// B-R10c: 送信後の React 再描画を挟み、最新の hook options に置き換わっても送信時の文脈を保つ。
describe('B-R10c owner mutation regressions', () => {
  function startMutation(method: 'POST' | 'PATCH' | 'DELETE', usdc = false) {
    if (method === 'POST') {
      fireEvent.click(screen.getByText('新しい API を出品する'));
      fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/new' } });
      if (usdc) {
        fireEvent.click(screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' }));
        fireEvent.change(screen.getByPlaceholderText('0.005'), { target: { value: '0.02' } });
      }
      fireEvent.click(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' }));
      fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    } else if (method === 'PATCH') {
      fireEvent.click(screen.getByRole('button', { name: '編集' }));
      fireEvent.click(screen.getByRole('button', { name: '更新する' }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: '削除' }));
      fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    }
  }

  it.each([
    ['未接続', () => { auth.connected = false; auth.address = undefined; auth.signedIn = false; }],
    ['別のウォレット', () => owner(ADDRESS_B)],
  ] as const)('新規登録の送信を待つ間に%sになっても、押したときの本人と入力を送る', async (_name, change) => {
    owner();
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return reply({ resource: OWNED, paywallSnippet: '' });
      return reply(url === '/api/discovery' ? { items: [ITEM] } : { resources: [OWNED] });
    });
    vi.stubGlobal('fetch', fetchFn);
    const view = mount();
    await ownerReady();
    try {
      onlineManager.setOnline(false);
      startMutation('POST');
      await waitFor(() => expect(view.qc.isMutating()).toBe(1));
      change();
      view.refresh();
      expect(fetchFn.mock.calls.some(([, init]) => init?.method)).toBe(false);
    } finally {
      await act(async () => onlineManager.setOnline(true));
    }
    await waitFor(() => expect(fetchFn.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const [, init] = fetchFn.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(init!.headers).toMatchObject({ 'x-openpay-wallet': ADDRESS_A });
    expect(JSON.parse(String(init!.body))).toMatchObject({ url: 'https://example.com/new', attested: true });
  });

  it('登録した後の次の登録が 401 なら、前の「登録しました」を残さない', async () => {
    owner();
    let posts = 0;
    const first = deferred<Response>();
    const second = deferred<Response>();
    // details の toggle は後から届くので、開閉が落ち着くのを待つ。
    const settleToggle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) {
        posts += 1;
        return posts === 1
          ? first.promise
          : second.promise;
      }
      return reply(url === '/api/discovery' ? { items: [ITEM] } : { resources: [OWNED] });
    });
    vi.stubGlobal('fetch', fetchFn);
    mount();
    await ownerReady();
    startMutation('POST');
    await settleToggle();
    await act(async () => first.resolve(reply({ resource: OWNED, paywallSnippet: 'first snippet' })));
    await screen.findByText(/first snippet/);
    // フォームは開いたまま (見出しは押さない)。
    fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/second' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' }));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    await settleToggle();
    await act(async () => second.resolve(reply({ ok: false, error: 'session_mismatch' }, false)));
    // 掲載が既にあってもフォームは開いたままで、失敗の理由が見える。
    await waitFor(() => expect(screen.getByText(/session_mismatch/)).toBeVisible());
    expect(screen.queryByText(/first snippet/)).toBeNull();
  });

  it.each(['POST', 'PATCH'] as const)('%s の送信中は入力も別の編集も始められず、終わったら空のフォームに戻る', async (method) => {
    owner();
    const pending = deferred<Response>();
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return pending.promise;
      return reply(url === '/api/discovery' ? { items: [ITEM] } : { resources: [OWNED] });
    });
    vi.stubGlobal('fetch', fetchFn);
    const view = mount();
    await ownerReady();
    expect(screen.getByRole('button', { name: '編集' })).toBeEnabled();
    startMutation(method);
    // 押した直後から止まる (待たずに見る)。
    expect(screen.getByRole('button', { name: '編集' })).toBeDisabled();
    expect(view.qc.isMutating()).toBe(1);
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toBeDisabled();
    if (method === 'POST') expect(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' })).toBeDisabled();
    await act(async () => pending.resolve(reply({ resource: OWNED, paywallSnippet: 'snippet' })));
    await waitFor(() => expect(screen.getByRole('button', { name: '編集' })).toBeEnabled());
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('');
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toBeEnabled();
    // 次の出品に、前の出品の表明を持ち越さない。
    expect(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' })).not.toBeChecked();
  });

  it('同じ画面での 2 回目の更新も、押した直後の次の操作より前に止まる', async () => {
    owner();
    // USDC の無い掲載: 送信で変わる表示がほかに無く、止める記録だけが再描画を起こす。
    const plain = { ...OWNED, usdc: undefined };
    const pending = [deferred<Response>(), deferred<Response>()];
    let sends = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return pending[sends++].promise;
      return reply(url === '/api/discovery' ? { items: [ITEM] } : { resources: [plain] });
    }));
    const view = mount();
    await ownerReady();
    for (const answer of pending) {
      fireEvent.click(screen.getByRole('button', { name: '編集' }));
      // 編集を始めたときの再描画が落ち着いてから押す。
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      const edit = screen.getByRole('button', { name: '編集' });
      const send = screen.getByRole('button', { name: '更新する' });
      // fireEvent は act が再描画まで済ませて隙間を隠すので、素の click と、先に予約した次の task (= 次の操作) で見る。
      const lockedAtNextTask = await new Promise<boolean>((resolve) => {
        setTimeout(() => send.click(), 0);
        setTimeout(() => resolve(edit.matches(':disabled')), 0);
      });
      expect(lockedAtNextTask).toBe(true);
      await act(async () => answer.resolve(reply({ resource: plain, paywallSnippet: '' })));
      await waitFor(() => expect(view.qc.isMutating()).toBe(0));
      await waitFor(() => expect(screen.getByRole('button', { name: '編集' })).toBeEnabled());
    }
    expect(sends).toBe(2);
  });

  describe.each(['POST', 'PATCH', 'DELETE'] as const)('%s', (method) => {
    it.each([
      ['wallet switch', true], ['wallet switch', false],
      ['re-sign-in', true], ['re-sign-in', false],
    ] as const)('ignores stale UI completion after %s (ok=%s), but refreshes successful writes', async (transition, ok) => {
      owner();
      const pending = deferred<Response>();
      const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method) return pending.promise;
        if (url === '/api/discovery') return reply({ items: [ITEM] });
        return reply({ resources: auth.address === ADDRESS_A ? [OWNED] : [OTHER] });
      });
      vi.stubGlobal('fetch', fetchFn);
      const view = mount();
      await ownerReady();
      startMutation(method);
      await waitFor(() => expect(fetchFn.mock.calls.some(([, init]) => init?.method === method)).toBe(true));
      if (transition === 'wallet switch') owner(ADDRESS_B);
      else auth.signedIn = false;
      view.refresh();
      if (transition === 're-sign-in') {
        // 完了前に再ログインする。完了後だと clearing effect が古い error を消し、guard 欠落を見逃す。
        owner();
        view.refresh();
      }
      await ownerReady(transition === 'wallet switch' ? 'Other account fixture' : 'Owned fixture');
      await waitFor(() => expect(view.qc.isFetching()).toBe(0));
      // 一覧は、今の画面の本人の名前で読む。
      expect(fetchFn.mock.calls.filter(([url, init]) => url === '/api/facilitator/resources' && !init?.method).at(-1)![1]!.headers)
        .toEqual({ 'x-openpay-wallet': auth.address });
      fireEvent.click(screen.getByRole('button', { name: '編集' }));
      // 前の本人の送信中でも、今の本人は入力できる (fireEvent.change は無効な欄も変えるので、先に確かめる)。
      expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toBeEnabled();
      fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/current-draft' } });
      const invalidate = vi.spyOn(view.qc, 'invalidateQueries');
      const callsBeforeCompletion = fetchFn.mock.calls.length;
      await act(async () => pending.resolve(reply(ok
        ? { resource: OWNED, paywallSnippet: 'old wallet success snippet' }
        : { error: 'gate_not_openpay', paywallSnippet: 'old wallet error snippet' }, ok)));
      await waitFor(() => expect(view.qc.isMutating()).toBe(0));
      await waitFor(() => expect(view.qc.isFetching()).toBe(0));
      expect(invalidate.mock.calls).toEqual(ok ? [
        [{ queryKey: ['x402', 'discovery'] }], [{ queryKey: ['x402', 'owned', ADDRESS_A] }],
      ] : []);
      // B の active owned は再取得しない。A に戻っていれば catalog と A の owned の両方を再取得する。
      expect(fetchFn.mock.calls.slice(callsBeforeCompletion).map(([url]) => url)).toEqual(
        !ok ? [] : transition === 'wallet switch' ? ['/api/discovery'] : ['/api/discovery', '/api/facilitator/resources'],
      );
      if (transition === 'wallet switch') {
        expect(view.qc.getQueryState(['x402', 'owned', ADDRESS_A])?.isInvalidated).toBe(ok);
        expect(view.qc.getQueryState(['x402', 'owned', ADDRESS_B])?.isInvalidated).toBe(false);
      }
      expect(screen.queryByText(/^(登録しました。|更新しました。|削除しました。)$/)).not.toBeInTheDocument();
      expect(screen.queryByText(/操作に失敗しました/)).not.toBeInTheDocument();
      expect(screen.queryByText('old wallet success snippet')).not.toBeInTheDocument();
      expect(screen.queryByText('old wallet error snippet')).not.toBeInTheDocument();
      expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('https://example.com/current-draft');
      expect(screen.getByRole('button', { name: '更新する' })).toBeEnabled();
    });
  });

  it('shows the existing error UI for a rejected DELETE fetch and permits retry', async () => {
    owner();
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        if (++attempts === 1) throw new TypeError('Failed to fetch');
        return reply({ ok: true });
      }
      return reply(url === '/api/discovery' ? { items: [ITEM] } : { resources: [OWNED] });
    }));
    const view = mount();
    await ownerReady();
    const invalidate = vi.spyOn(view.qc, 'invalidateQueries');
    startMutation('DELETE');
    expect(await screen.findByText('操作に失敗しました (error)。')).toBeVisible();
    expect(invalidate).not.toHaveBeenCalled();
    expect(screen.queryByText('削除しました。')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    await screen.findByText('削除しました。');
    expect(screen.queryByText('操作に失敗しました (error)。')).not.toBeInTheDocument();
    expect(attempts).toBe(2);
    expect(invalidate.mock.calls).toEqual([
      [{ queryKey: ['x402', 'discovery'] }], [{ queryKey: ['x402', 'owned', ADDRESS_A] }],
    ]);
  });

  describe.each(['POST', 'PATCH', 'DELETE'] as const)('completed %s feedback', (method) => {
    it.each(['wallet switch', 'sign-out'] as const)('clears success, snippet and reminder on %s', async (transition) => {
      owner();
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method) return reply({ resource: OWNED, paywallSnippet: 'completed A gate' });
        if (url === '/api/discovery') return reply({ items: [ITEM] });
        return reply({ resources: auth.address === ADDRESS_A ? [OWNED] : [OTHER] });
      }));
      const view = mount();
      await ownerReady();
      startMutation(method, true);
      const success = method === 'POST' ? '登録しました。' : method === 'PATCH' ? '更新しました。' : '削除しました。';
      expect(await screen.findByText(success)).toBeVisible();
      if (method === 'POST') expect(screen.getByText('completed A gate')).toBeVisible();
      if (method !== 'DELETE') expect(screen.getByText(/^USDC で販売するには、サーバーのゲートを/)).toBeVisible();
      await waitFor(() => expect(view.qc.isFetching()).toBe(0));

      if (transition === 'wallet switch') owner(ADDRESS_B);
      else auth.signedIn = false;
      view.refresh();
      if (transition === 'wallet switch') await screen.findByText('Other account fixture');
      expect(screen.queryByText(success)).not.toBeInTheDocument();
      expect(screen.queryByText('completed A gate')).not.toBeInTheDocument();
      expect(screen.queryByText(/^USDC で販売するには、サーバーのゲートを/)).not.toBeInTheDocument();
      owner();
      view.refresh();
      await ownerReady();
      expect(screen.queryByText(success)).not.toBeInTheDocument();
      expect(screen.queryByText('completed A gate')).not.toBeInTheDocument();
      expect(screen.queryByText(/^USDC で販売するには、サーバーのゲートを/)).not.toBeInTheDocument();
    });
  });

  it.each(['wallet switch', 'sign-out'] as const)('clears attestation, new draft and delete confirmation across %s and return', async (transition) => {
    owner();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => reply(url === '/api/discovery'
      ? { items: [ITEM] } : { resources: auth.address === ADDRESS_A ? [OWNED] : [OTHER] })));
    const view = mount();
    await ownerReady();
    fireEvent.click(screen.getByText('新しい API を出品する'));
    fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/unsubmitted' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' }));
    expect(screen.getByRole('button', { name: '登録する' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '削除' }));
    expect(screen.getByRole('button', { name: '削除する' })).toBeVisible();
    if (transition === 'wallet switch') owner(ADDRESS_B);
    else auth.signedIn = false;
    view.refresh();
    if (transition === 'wallet switch') {
      await screen.findByText('Other account fixture');
      expect(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' })).not.toBeChecked();
    }
    owner();
    view.refresh();
    await ownerReady();
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: '登録する' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '削除する' })).not.toBeInTheDocument();
  });

  it('keeps the edit draft through wallet lock and unlock with the same SIWE session', async () => {
    owner();
    const view = mount();
    await screen.findByPlaceholderText(URL_PLACEHOLDER);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/locked-draft' } });
    Object.assign(auth, { address: undefined, connected: false, signedIn: false });
    view.refresh();
    expect(screen.getByRole('button', { name: 'Connect fixture' })).toBeVisible();
    expect(screen.queryByPlaceholderText(URL_PLACEHOLDER)).not.toBeInTheDocument();
    owner();
    view.refresh();
    await ownerReady();
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('https://example.com/locked-draft');
    expect(screen.getByRole('button', { name: '更新する' })).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' })).toBeChecked();
  });

  it.each([ADDRESS_A, ADDRESS_B])('clears the draft when reconnecting %s without a matching SIWE session', async (address) => {
    owner();
    const view = mount();
    await screen.findByPlaceholderText(URL_PLACEHOLDER);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/signed-out-draft' } });
    Object.assign(auth, { address: undefined, connected: false, signedIn: false });
    view.refresh();
    Object.assign(auth, { address, connected: true, signedIn: false });
    view.refresh();
    expect(screen.queryByText('掲載を編集')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ウォレットでサインイン' })).toBeInTheDocument();
    owner();
    view.refresh();
    await ownerReady();
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('');
    expect(screen.queryByRole('button', { name: '更新する' })).not.toBeInTheDocument();
  });

  it.each([
    ['POST', 'while locked'], ['POST', 'after unlock'],
    ['PATCH', 'while locked'], ['PATCH', 'after unlock'],
  ] as const)('keeps the in-flight %s result completed %s', async (method, completion) => {
    owner();
    const pending = deferred<Response>();
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return pending.promise;
      return reply(url === '/api/discovery' ? { items: [ITEM] } : { resources: [OWNED] });
    });
    vi.stubGlobal('fetch', fetchFn);
    const view = mount();
    await ownerReady();
    startMutation(method, true);
    await waitFor(() => expect(fetchFn.mock.calls.some(([, init]) => init?.method === method)).toBe(true));
    Object.assign(auth, { address: undefined, connected: false, signedIn: false });
    view.refresh();
    expect(screen.queryByPlaceholderText(URL_PLACEHOLDER)).not.toBeInTheDocument();
    if (completion === 'after unlock') {
      owner();
      view.refresh();
    }
    const invalidate = vi.spyOn(view.qc, 'invalidateQueries');
    await act(async () => pending.resolve(reply({ resource: OWNED, paywallSnippet: 'locked gate' })));
    await waitFor(() => expect(view.qc.isMutating()).toBe(0));
    if (completion === 'while locked') {
      owner();
      view.refresh();
    }
    expect(await screen.findByText(method === 'POST' ? '登録しました。' : '更新しました。')).toBeVisible();
    expect(screen.getByText(/^USDC で販売するには、サーバーのゲートを/)).toBeVisible();
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('');
    if (method === 'POST') expect(screen.getByText('locked gate')).toBeVisible();
    expect(invalidate.mock.calls).toEqual([
      [{ queryKey: ['x402', 'discovery'] }], [{ queryKey: ['x402', 'owned', ADDRESS_A] }],
    ]);
  });

  it('refreshes a completed POST after A→B→A without resetting a new draft, and resubmits the listing as PATCH without 409', async () => {
    owner();
    const pending = deferred<Response>();
    const registered = { ...OWNED, id: 'registered-a', title: 'New A listing', url: 'https://example.com/new', hidden: false };
    const resources = [OWNED];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const payload = JSON.parse(String(init.body));
        if (resources.some((resource) => resource.url === payload.url)) {
          return new Response(JSON.stringify({ error: 'url_taken' }), { status: 409 });
        }
        return pending.promise;
      }
      if (init?.method === 'PATCH') return reply({ resource: registered });
      if (url === '/api/discovery') return reply({ items: [ITEM] });
      return reply({ resources: auth.address === ADDRESS_A ? [...resources] : [OTHER] });
    });
    vi.stubGlobal('fetch', fetchFn);
    const view = mount();
    await ownerReady();
    startMutation('POST', true);
    await waitFor(() => expect(fetchFn.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    owner(ADDRESS_B);
    view.refresh();
    await screen.findByText('Other account fixture');
    owner();
    view.refresh();
    await ownerReady();
    await waitFor(() => expect(view.qc.isFetching()).toBe(0));
    fireEvent.click(screen.getByText('新しい API を出品する'));
    fireEvent.change(screen.getByPlaceholderText(URL_PLACEHOLDER), { target: { value: 'https://example.com/next-draft' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' }));
    const invalidate = vi.spyOn(view.qc, 'invalidateQueries');
    resources.push(registered);
    await act(async () => pending.resolve(reply({ resource: registered, paywallSnippet: 'old A result gate' })));
    await waitFor(() => expect(view.qc.isMutating()).toBe(0));
    await screen.findByText('New A listing');
    expect(screen.queryByText('登録しました。')).not.toBeInTheDocument();
    expect(screen.queryByText('old A result gate')).not.toBeInTheDocument();
    expect(screen.queryByText(/^USDC で販売するには、サーバーのゲートを/)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(URL_PLACEHOLDER)).toHaveValue('https://example.com/next-draft');
    expect(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' })).toBeChecked();
    expect(invalidate.mock.calls).toEqual([
      [{ queryKey: ['x402', 'discovery'] }], [{ queryKey: ['x402', 'owned', ADDRESS_A] }],
    ]);
    // owned に反映された掲載を編集できるので、同じ URL を再 POST して url_taken にする必要がない。
    fireEvent.click(within(screen.getByText('New A listing').closest('li')!).getByRole('button', { name: '編集' }));
    fireEvent.click(screen.getByRole('button', { name: '更新する' }));
    await screen.findByText('更新しました。');
    expect(fetchFn.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/facilitator/resources', 'POST'], ['/api/facilitator/resources/registered-a', 'PATCH'],
    ]);
    expect(screen.queryByText(/操作に失敗しました/)).not.toBeInTheDocument();
  });

  it.each([
    ['POST', true], ['POST', false], ['PATCH', true], ['PATCH', false],
  ] as const)('%s: 送った USDC の設定 (%s) に合わせて案内を出し、送信中は切り替えられない', async (method, submittedUsdc) => {
    owner();
    const pending = deferred<Response>();
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return pending.promise;
      return reply(url === '/api/discovery' ? { items: [ITEM] } : { resources: [OWNED] });
    });
    vi.stubGlobal('fetch', fetchFn);
    const view = mount();
    await ownerReady();
    if (method === 'PATCH') fireEvent.click(screen.getByRole('button', { name: '編集' }));
    else {
      fireEvent.click(screen.getByText('新しい API を出品する'));
      fireEvent.click(screen.getByRole('checkbox', { name: '正当な権利と支払い制限を確認しました' }));
    }
    const checkbox = screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' });
    if ((checkbox as HTMLInputElement).checked !== submittedUsdc) fireEvent.click(checkbox);
    if (submittedUsdc) fireEvent.change(screen.getByPlaceholderText('0.005'), { target: { value: '0.02' } });
    fireEvent.click(screen.getByRole('button', { name: method === 'POST' ? '登録する' : '更新する' }));
    await waitFor(() => expect(fetchFn.mock.calls.some(([, init]) => init?.method === method)).toBe(true));
    const body = JSON.parse(String(fetchFn.mock.calls.find(([, init]) => init?.method === method)![1]!.body));
    expect(Boolean(body.usdc)).toBe(submittedUsdc);
    expect(checkbox).toBeDisabled();
    await act(async () => pending.resolve(reply({ resource: OWNED, paywallSnippet: 'gate' })));
    await screen.findByText(method === 'POST' ? '登録しました。' : '更新しました。');
    await waitFor(() => expect(view.qc.isMutating()).toBe(0));
    expect(Boolean(screen.queryByText(/^USDC で販売するには、サーバーのゲートを/))).toBe(submittedUsdc);
  });
});
