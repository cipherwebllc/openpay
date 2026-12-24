import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import type * as React from 'react';

// wagmi / SIWE を最小モック (実 wallet グラフを描画せず OOM を避ける)。
const state = vi.hoisted(() => ({
  connected: false,
  address: undefined as string | undefined,
  signedIn: false,
}));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: state.address, isConnected: state.connected }),
}));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: state.signedIn,
    signIn: vi.fn(async () => {}),
    isSigningIn: false,
  }),
}));
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <button type="button">ウォレットを接続</button>,
}));
// dual-rail UI flag だけ差し替え可能にする (他の env は実値)。既定 OFF = 従来描画。
const envState = vi.hoisted(() => ({ enableX402DualRailUi: false, enableX402DualRailArcUi: false, enableArcPayoutUi: false }));
vi.mock('@/lib/env', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...mod,
    env: new Proxy(mod.env, {
      get: (t, p) =>
        p === 'enableX402DualRailUi'
          ? envState.enableX402DualRailUi
          : p === 'enableX402DualRailArcUi'
            ? envState.enableX402DualRailArcUi
            : p === 'enableArcPayoutUi'
              ? envState.enableArcPayoutUi
              : (t as Record<string | symbol, unknown>)[p],
    }),
  };
});

import { X402DiscoveryView } from '@/components/X402DiscoveryView';
import { AGENT_MCP_SPEC } from '@/lib/agentSetup';
import { MAX_RESOURCES_PER_MERCHANT } from '@/lib/x402/registry';
import { FIRST_PARTY_SUMMARY_JA } from '@/lib/x402/catalogSummaryJa';

const ITEM = {
  resource: 'https://api.example.jp/paid/translate',
  description: 'JP→EN 翻訳 API です',
  category: 'api',
  priceJpyc: '1000',
  accepts: [{ extra: { openpay: { feeValue: (10n * 10n ** 18n).toString() } } }],
};

// owner 一覧 (GET /api/facilitator/resources)。url/description はカタログの ITEM と被らせない
// (両方描画されるので getByText が一意になるように)。
const OWNED = {
  id: 'res-1',
  url: 'https://api.example.jp/paid/owned',
  description: '自分の有料 API',
  priceJpyc: '1000',
  category: 'api',
  payTo: '0x1111111111111111111111111111111111111111',
};
type OwnedFixture = typeof OWNED & {
  title?: string;
  trigger?: string;
  docsUrl?: string;
  license?: string;
  hidden?: boolean;
  pendingFirstVerification?: boolean;
  paywallSnippet?: string;
  verification?: { authFailures?: number };
};

// URL+method でルーティングする fetch モック (編集/削除の呼び出しを検証)。
function installRoutingFetch(owned: OwnedFixture[]): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    if (u === '/api/discovery') {
      return { ok: true, json: async () => ({ x402Version: 1, items: [ITEM] }) };
    }
    if (u === '/api/facilitator/resources' && method === 'GET') {
      return { ok: true, json: async () => ({ resources: owned }) };
    }
    if (u.startsWith('/api/facilitator/resources/') && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      return { ok: true, json: async () => ({ resource: body }) };
    }
    if (u.startsWith('/api/facilitator/resources/') && method === 'DELETE') {
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (u === '/api/facilitator/resources' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      return { ok: true, json: async () => ({ resource: body, paywallSnippet: 'snippet' }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => {
  state.connected = false;
  state.address = undefined;
  state.signedIn = false;
  envState.enableX402DualRailUi = false;
  envState.enableX402DualRailArcUi = false;
  envState.enableArcPayoutUi = false;
  // onEdit はフォームへ scrollIntoView する (jsdom 未実装)。
  Element.prototype.scrollIntoView = vi.fn();
  global.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ x402Version: 1, items: [ITEM] }),
  })) as unknown as typeof fetch;
});
afterEach(() => {
  vi.restoreAllMocks();
});

// X402DiscoveryView は useQuery/useMutation を使うため QueryClientProvider が要る。
// テスト毎に新しい QueryClient を作りキャッシュを分離する (retry:false で失敗を即時に反映)。
function renderView(
  props: Partial<React.ComponentProps<typeof X402DiscoveryView>> = {},
  locale: 'ja' | 'en' = 'ja',
): ReturnType<typeof renderWithIntl> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithIntl(
    <QueryClientProvider client={qc}>
      <X402DiscoveryView
        maxResourcesPerMerchant={MAX_RESOURCES_PER_MERCHANT}
        featured={<h2>Featured APIs</h2>}
        {...props}
      />
    </QueryClientProvider>,
    { locale },
  );
}

// カードの「詳しく」を開く (トリガー・全 URL・検証日・利用条件は開いたときだけ描画される)。
function openDetails(card: HTMLElement): void {
  fireEvent.click(within(card).getByRole('button', { name: /^(詳しく|Details)$/ }));
}
const catalogSection = () => screen.getByRole('heading', { name: /^カタログ/ }).closest('section')!;
const catalogCards = () => within(catalogSection()).queryAllByRole('listitem');

// owner サインイン状態で描画する共通ヘルパ。
function renderAsOwner(owned: OwnedFixture[] = [OWNED]): ReturnType<typeof vi.fn> {
  state.connected = true;
  state.address = OWNED.payTo;
  state.signedIn = true;
  const fetchFn = installRoutingFetch(owned);
  renderView();
  return fetchFn;
}

describe('X402DiscoveryView', () => {
  it.each([
    ['2026-09-22T23:30:00Z', '2026-09-23'],
    ['2026-12-31T15:00:00Z', '2027-01-01'],
  ])('JST regression: カタログ更新日 %s → %s、datetime は保持', async (updatedAt, expected) => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [{ ...ITEM, updatedAt }] }),
    })) as unknown as typeof fetch;
    renderView();

    openDetails((await screen.findByText('JP→EN 翻訳 API です')).closest('li')!);
    expect(await screen.findByText(`更新: ${expected}`)).toHaveAttribute('datetime', updatedAt);
  });

  it('未接続: connectPrompt を表示し、カタログを /api/discovery から列挙', async () => {
    renderView();
    // カタログ (公開・wallet 不要) が描画される。
    expect(await screen.findByText('JP→EN 翻訳 API です')).toBeInTheDocument();
    // URL は scheme を外した短い形のコピーチップ (全 URL は「詳しく」の中)。
    expect(screen.getByRole('button', { name: /api\.example\.jp\/…\/translate/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: ITEM.resource })).not.toBeInTheDocument();
    // 価格は合計が主役・内訳 (価格 + 手数料) は常時表示。
    expect(screen.getByText('1010 JPYC')).toBeInTheDocument();
    expect(screen.getByText('1000 + 手数料 10')).toBeInTheDocument();
    // 未接続 → 登録には接続を促す。
    expect(screen.getByText('出品するにはウォレットを接続')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ウォレットを接続' })).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith('/api/discovery', { cache: 'no-store' });
  });

  it('未接続: 公開カタログを登録フォームより前に表示', async () => {
    renderView();
    const catalogHeading = await screen.findByRole('heading', { name: 'カタログ' });
    const registrationHeading = screen.getByRole('heading', {
      name: 'API を出品する',
    });
    expect(
      catalogHeading.compareDocumentPosition(registrationHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('接続済み・未サインイン: featured → カタログ → サインイン付き出品カード', async () => {
    state.connected = true;
    state.address = OWNED.payTo;
    renderView();
    const catalogHeading = await screen.findByRole('heading', { name: 'カタログ' });
    const registrationHeading = screen.getByRole('heading', {
      name: 'API を出品する',
    });
    expect(
      catalogHeading.compareDocumentPosition(registrationHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Featured APIs' }).compareDocumentPosition(catalogHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(registrationHeading.closest('section')!).getByRole('button', { name: 'ウォレットでサインイン' })).toBeInTheDocument();
  });

  it('owner: あなたの登録 → 閉じたフォーム → カタログ (注目バナーは出さない)、summary で手動開閉', async () => {
    renderAsOwner();
    const owned = await screen.findByText(OWNED.description);
    await screen.findByPlaceholderText('https://api.example.jp/paid/weather');
    const summary = screen.getByText('新しい API を出品する');
    const details = summary.closest('details')!;
    const catalog = await screen.findByRole('heading', { name: /^カタログ/ });
    expect(screen.queryByRole('heading', { name: 'Featured APIs' })).not.toBeInTheDocument();
    for (const [before, after] of [[owned, summary], [summary, catalog]]) {
      expect(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(details).not.toHaveAttribute('open');
    fireEvent.click(summary);
    await waitFor(() => expect(details).toHaveAttribute('open'));
    fireEvent.click(await screen.findByRole('button', { name: 'データ' }));
    expect(details).toHaveAttribute('open');
    fireEvent.click(summary);
    await waitFor(() => expect(details).not.toHaveAttribute('open'));
  });

  it('節の並び: 閲覧者は カタログ → #agent → #sell、出品者は あなたの登録 → 出品 → カタログ', async () => {
    const view = renderView();
    await screen.findByText('JP→EN 翻訳 API です');
    const order = (root: ParentNode) =>
      [...root.querySelectorAll('section')]
        .map((el) => el.id || el.querySelector('h3')?.textContent)
        .filter((x): x is string => Boolean(x) && ['カタログ', 'agent', 'sell', 'あなたの登録'].some((k) => x === k || x!.startsWith(k)));
    const visitor = order(view.container);
    expect(visitor.map((x) => (x.startsWith('カタログ') ? 'catalog' : x))).toEqual(['catalog', 'agent', 'sell']);
    expect(screen.getByRole('heading', { name: 'Featured APIs' })).toBeInTheDocument();
    view.unmount();

    state.connected = true;
    state.address = OWNED.payTo;
    state.signedIn = true;
    installRoutingFetch([OWNED]);
    const seller = renderView();
    await screen.findByText(OWNED.description);
    await screen.findByPlaceholderText('https://api.example.jp/paid/weather');
    const sellerOrder = order(seller.container).map((x) => (x.startsWith('カタログ') ? 'catalog' : x));
    expect(sellerOrder.indexOf('あなたの登録')).toBeLessThan(sellerOrder.indexOf('sell'));
    expect(sellerOrder.indexOf('sell')).toBeLessThan(sellerOrder.indexOf('catalog'));
    expect(screen.queryByRole('heading', { name: 'Featured APIs' })).not.toBeInTheDocument();
  });

  it('未サインイン (接続済み): サインインの横に「署名 1 回・無料・送金なし」の注記を出す', async () => {
    state.connected = true;
    state.address = OWNED.payTo;
    renderView();
    expect(await screen.findByRole('button', { name: 'ウォレットでサインイン' })).toBeInTheDocument();
    expect(screen.getByText('署名は 1 回だけ。無料で、送金はしません。')).toBeInTheDocument();
  });

  it.each([0, 1, 79, 80])('登録件数 %i: 0 件は非表示、80% 未満は短縮、80% 以上は上限付き', async (count) => {
    renderAsOwner(Array.from({ length: count }, (_, index) => ({
      ...OWNED, id: `res-${index}`, url: `${OWNED.url}/${index}`,
    })));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/facilitator/resources', { cache: 'no-store', headers: { 'x-openpay-wallet': state.address } }));
    if (count === 0) {
      expect(screen.queryByText(/^登録済み \d/)).not.toBeInTheDocument();
      expect((await screen.findByPlaceholderText('https://api.example.jp/paid/weather')).closest('details')).toBeNull();
      expect(screen.getByRole('button', { name: '登録する' })).toBeVisible();
      expect(screen.queryByText('新しい API を出品する')).not.toBeInTheDocument();
    } else {
      const expected = count >= MAX_RESOURCES_PER_MERCHANT * 0.8
        ? `登録済み ${count} / ${MAX_RESOURCES_PER_MERCHANT} 件` : `登録済み ${count} 件`;
      expect(await screen.findByText(expected)).toBeInTheDocument();
    }
  });

  it('登録済み owner: 手動で開いたフォームは送信成功後も結果を表示し、手動で閉じられる', async () => {
    renderAsOwner();
    const summary = await screen.findByText('新しい API を出品する');
    const details = summary.closest('details')!;
    fireEvent.click(summary);
    await waitFor(() => expect(details).toHaveAttribute('open'));
    fireEvent.change(await screen.findByPlaceholderText('https://api.example.jp/paid/weather'), {
      target: { value: 'https://api.example.jp/paid/new' },
    });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    expect(await screen.findByText('登録しました。')).toBeInTheDocument();
    expect(details).toHaveAttribute('open');
    fireEvent.click(summary);
    await waitFor(() => expect(details).not.toHaveAttribute('open'));
  });

  it.each(['constructor', 'toString', '__proto__'])(
    '編集: 継承プロパティ名のカテゴリー (%s) も生の文字列で表示する (訳語表の継承キーに当てない)',
    async (category) => {
      renderAsOwner([{ ...OWNED, category }]);
      fireEvent.click(await screen.findByRole('button', { name: '編集' }));
      expect(screen.getByRole('button', { name: category })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByText(/native code|Facilitator\./)).not.toBeInTheDocument();
    },
  );

  it('編集: 旧カテゴリーを第 4 chip として選択表示し、他カテゴリーへ変更できる', async () => {
    const fetchFn = renderAsOwner([{ ...OWNED, category: 'legacy' }]);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    expect(screen.getByRole('button', { name: 'legacy' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'MCP' }));
    expect(screen.getByRole('button', { name: 'MCP' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'legacy' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: '更新する' }));
    await waitFor(() => expect(fetchFn).toHaveBeenCalledWith(
      `/api/facilitator/resources/${OWNED.id}`,
      expect.objectContaining({ method: 'PATCH', body: expect.stringContaining('"category":"mcp"') }),
    ));
  });

  it('カタログ検索: 名前・URL の部分一致を大小文字を無視して絞り込む', async () => {
    const weather = {
      ...ITEM,
      resource: 'https://data.example.jp/paid/Weather-Forecast',
      description: 'Tokyo Weather Data',
      category: 'data',
    };
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [ITEM, weather] }),
    })) as unknown as typeof fetch;
    renderView();

    const search = await screen.findByPlaceholderText('名前・説明・URL で検索');
    fireEvent.change(search, { target: { value: 'WEATHER data' } });
    expect(screen.getByText(weather.description)).toBeInTheDocument();
    expect(screen.queryByText(ITEM.description)).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'EXAMPLE.JP/PAID/WEATHER' } });
    expect(screen.getByText(weather.description)).toBeInTheDocument();

    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByText(ITEM.description)).toBeInTheDocument();
    expect(screen.getByText(weather.description)).toBeInTheDocument();
  });

  it('通貨の切り替え: すべて / JPYC / USDC の件数を出し、切替で絞り込む (種類の chip は出さない)', async () => {
    const dual = { ...ITEM, resource: 'https://api.example.jp/paid/dual', description: 'Dual API', usdc: { priceUsd: '0.02' } };
    const dataItem = { ...ITEM, resource: 'https://data.example.jp/paid/directory', description: '店舗データ', category: 'data' };
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [ITEM, dual, dataItem] }),
    })) as unknown as typeof fetch;
    renderView({
      usdcItems: [
        { resource: 'https://open-pay.jp/api/paid/usdc/jpyc/supply', title: 'Supply', description: 'live supply', priceUsd: '0.002', category: 'data' },
      ],
    });

    expect(await screen.findByRole('button', { name: 'すべて 4' })).toHaveAttribute('aria-pressed', 'true');
    // JPYC = JPYC 出品 3 件・USDC = USDC 商品 1 + USDC 併売 1。
    expect(screen.getByRole('button', { name: 'JPYC 3' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'USDC 2' })).toBeInTheDocument();
    // 種類 (api / data) の絞り込みは廃止。
    expect(screen.queryByRole('button', { name: /^(api|data|mcp) \d/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'USDC 2' }));
    expect(screen.getByRole('button', { name: 'USDC 2' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Dual API')).toBeInTheDocument();
    expect(screen.getByText('Supply')).toBeInTheDocument();
    expect(screen.queryByText(ITEM.description)).not.toBeInTheDocument();
    expect(screen.queryByText(dataItem.description)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'JPYC 3' }));
    expect(screen.getByText(ITEM.description)).toBeInTheDocument();
    expect(screen.getByText(dataItem.description)).toBeInTheDocument();
    expect(screen.queryByText('Supply')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'すべて 4' }));
    expect(catalogCards()).toHaveLength(4);
  });

  it('通貨チップは USDC 商品が無い (JPYC だけの) ときは出さない', async () => {
    renderView();
    await screen.findByText(ITEM.description);
    expect(screen.queryByRole('button', { name: /^すべて/ })).not.toBeInTheDocument();
  });

  it('検索・カテゴリで 0 件になると該当なしの空状態を表示', async () => {
    renderView();
    fireEvent.change(await screen.findByPlaceholderText('名前・説明・URL で検索'), {
      target: { value: '存在しないリソース' },
    });
    expect(screen.getByText('該当するリソースがありません')).toBeInTheDocument();
    expect(screen.queryByText(ITEM.description)).not.toBeInTheDocument();
  });

  it('filter 後も first-party を先頭にした元の並び順を維持する (公式の 1 JPYC デモは一覧に出さない)', async () => {
    const demo = {
      ...ITEM,
      resource: 'https://open-pay.jp/api/paid/demo',
      description: 'OpenPay demo',
      official: true,
    };
    const firstParty = {
      ...ITEM,
      resource: 'https://open-pay.jp/api/paid/some-official',
      description: 'OpenPay official API',
      official: true,
    };
    const merchant = {
      ...ITEM,
      resource: 'https://merchant.example.jp/paid/api',
      description: 'Merchant API',
    };
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [demo, firstParty, merchant, { ...ITEM, resource: 'https://data.example.jp/paid/dataset', description: 'Dataset', category: 'data' }] }),
    })) as unknown as typeof fetch;
    renderView();

    await screen.findByText(firstParty.description);
    // デモは「2円で試す」に任せて一覧から外す。
    expect(screen.queryByText(demo.description)).not.toBeInTheDocument();
    expect(catalogCards()).toHaveLength(3);
    fireEvent.change(screen.getByPlaceholderText('名前・説明・URL で検索'), { target: { value: 'api' } });
    const firstCard = screen.getByText(firstParty.description).closest('li');
    const merchantCard = screen.getByText(merchant.description).closest('li');
    expect(screen.queryByText('Dataset')).not.toBeInTheDocument();
    expect(firstCard?.nextElementSibling).toBe(merchantCard);
    expect(within(firstCard!).getByText('公式')).toBeInTheDocument();
  });

  it('同じ /api/paid/demo の URL でも official でない第三者の出品は一覧に出す', async () => {
    const thirdParty = {
      ...ITEM,
      resource: 'https://seller.example.jp/api/paid/demo',
      description: 'Third party demo path',
    };
    const forgedOnOfficialHost = {
      ...ITEM,
      resource: 'https://open-pay.jp/api/paid/demo',
      description: 'Not flagged official',
    };
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [thirdParty, forgedOnOfficialHost] }),
    })) as unknown as typeof fetch;
    renderView();
    expect(await screen.findByText(thirdParty.description)).toBeInTheDocument();
    expect(screen.getByText(forgedOnOfficialHost.description)).toBeInTheDocument();
    expect(catalogCards()).toHaveLength(2);
  });

  it('公式バッジは server の official:true だけを信頼し、URL 一致だけでは付けない', async () => {
    const serverOfficial = {
      ...ITEM,
      resource: 'https://open-pay.jp/api/paid/some-official',
      description: 'OpenPay official API',
      official: true,
    };
    const forged = {
      ...ITEM,
      resource: 'https://open-pay.jp/api/paid/stores',
      description: '第三者が登録した偽の公式 API',
    };
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [serverOfficial, forged] }),
    })) as unknown as typeof fetch;
    renderView();

    const officialCard = (await screen.findByText(serverOfficial.description)).closest('li');
    const forgedCard = screen.getByText(forged.description).closest('li');
    expect(within(officialCard!).getByText('公式')).toBeInTheDocument();
    expect(within(forgedCard!).queryByText('公式')).not.toBeInTheDocument();
    // 偽の公式 (official でない) には日本語の要約も差し替えない。
    expect(within(forgedCard!).queryByText(FIRST_PARTY_SUMMARY_JA['/api/paid/stores'])).not.toBeInTheDocument();
  });

  it('リソース URL は https のみ安全な外部リンクにする (全 URL のリンクは「詳しく」の中)', async () => {
    const insecure = {
      ...ITEM,
      resource: 'http://api.example.jp/paid/insecure',
      description: 'HTTP resource',
      category: 'data',
    };
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [ITEM, insecure] }),
    })) as unknown as typeof fetch;
    renderView();

    await screen.findByText(ITEM.description);
    // 閉じている間は全 URL を出さない (短いコピーチップのみ)。
    expect(screen.queryByRole('link', { name: ITEM.resource })).not.toBeInTheDocument();
    expect(screen.queryByText(insecure.resource)).not.toBeInTheDocument();
    for (const button of screen.getAllByRole('button', { name: '詳しく' })) fireEvent.click(button);

    const secureLink = screen.getByRole('link', { name: ITEM.resource });
    expect(secureLink).toHaveAttribute('href', ITEM.resource);
    expect(secureLink).toHaveAttribute('target', '_blank');
    expect(secureLink).toHaveAttribute('rel', 'noreferrer noopener');
    expect(screen.queryByRole('link', { name: insecure.resource })).not.toBeInTheDocument();
    expect(screen.getByText(insecure.resource)).toBeInTheDocument();
  });

  it('URL のコピーチップは scheme を外し host/…/最後の区切りに縮める', async () => {
    renderView();
    const chip = await screen.findByRole('button', { name: /api\.example\.jp\/…\/translate/ });
    expect(chip).toHaveAttribute('title', ITEM.resource);
    expect(chip).toHaveTextContent('api.example.jp/…/translate');
    expect(chip).not.toHaveTextContent('https://');
  });

  it('カタログ比較メタ: 検証日・更新日・license は「詳しく」の中、安全な Docs リンクは常時表示', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-07-14T12:00:00.000Z'));
    const compared = {
      ...ITEM,
      verifiedAt: '2026-07-12T12:00:00.000Z',
      updatedAt: '2026-07-13T01:02:03.000Z',
      license: 'Commercial use with attribution.',
      docsUrl: 'https://docs.example.jp/openapi.json',
    };
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [compared] }),
    })) as unknown as typeof fetch;
    renderView();

    const card = (await screen.findByText(ITEM.description)).closest('li')!;
    const docs = within(card).getByRole('link', { name: 'Docs' });
    expect(docs).toHaveAttribute('href', compared.docsUrl);
    expect(docs).toHaveAttribute('target', '_blank');
    expect(docs).toHaveAttribute('rel', 'noreferrer noopener');
    expect(screen.queryByText('自動確認: 2日前')).not.toBeInTheDocument();
    expect(screen.queryByText('更新: 2026-07-13')).not.toBeInTheDocument();
    expect(screen.queryByText('利用条件: Commercial use with attribution.')).not.toBeInTheDocument();
    openDetails(card);
    expect(screen.getByText('自動確認: 2日前')).toHaveAttribute('datetime', compared.verifiedAt);
    expect(screen.getByText('更新: 2026-07-13')).toHaveAttribute('datetime', compared.updatedAt);
    expect(screen.getByText('利用条件: Commercial use with attribution.')).toBeInTheDocument();
  });

  it('Docs が https でないカタログ出品には Docs リンクを出さない', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [{ ...ITEM, docsUrl: 'http://docs.example.jp/x' }] }),
    })) as unknown as typeof fetch;
    renderView();
    await screen.findByText(ITEM.description);
    expect(screen.queryByRole('link', { name: 'Docs' })).not.toBeInTheDocument();
  });

  it('サインイン済: 登録フォーム (URL/価格 入力) を表示', async () => {
    state.connected = true;
    state.address = '0x1111111111111111111111111111111111111111';
    state.signedIn = true;
    renderView();
    await waitFor(() =>
      expect(
        screen.getByPlaceholderText('https://api.example.jp/paid/weather'),
      ).toBeInTheDocument(),
    );
    expect(screen.getByPlaceholderText('3')).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText('OpenAPI またはドキュメントの HTTPS URL'),
    ).toBeInTheDocument();
    expect(screen.getByPlaceholderText('例: 商用利用可・要帰属')).toBeInTheDocument();
    const policy = screen.getByText(/掲載条件: 実在する 402 ゲート/);
    const attestationDetails = policy.closest('details')!;
    expect(attestationDetails).not.toHaveAttribute('open');
    expect(within(attestationDetails).getByText('詳しく')).toBeInTheDocument();
    expect(screen.getAllByText(/掲載条件: 実在する 402 ゲート/)).toHaveLength(1);
    expect(screen.getByText('サインイン済: 0x1111…1111')).toHaveAttribute(
      'title',
      state.address,
    );
    const orderedFields = [
      screen.getByText('リソース URL'),
      screen.getByText('説明'),
      screen.getByText('価格'),
      screen.getByText('カテゴリー'),
      screen.getByText('受取アドレス'),
      screen.getByText('任意項目（名前・用途・Docs・条件）'),
      screen.getByText('Docs URL（任意）'),
      screen.getByText('利用条件（任意）'),
    ];
    for (let index = 0; index < orderedFields.length - 1; index += 1) {
      expect(
        orderedFields[index].compareDocumentPosition(orderedFields[index + 1]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    const priceAndCategoryRow = orderedFields[2].parentElement?.parentElement;
    expect(priceAndCategoryRow).toBe(orderedFields[3].parentElement?.parentElement);
    expect(priceAndCategoryRow).toHaveClass('grid-cols-2');
    expect(screen.getByRole('button', { name: '登録する' })).toBeInTheDocument();
    expect(screen.queryByText(/^登録済み \d/)).not.toBeInTheDocument();
  });

  it('owner: 自分の登録一覧 (あなたの登録) を編集/削除ボタン付きで表示', async () => {
    renderAsOwner();
    await screen.findByText(OWNED.description);
    await screen.findByPlaceholderText('https://api.example.jp/paid/weather');
    expect(screen.getByText('あなたの登録')).toBeInTheDocument();
    expect(
      screen.getByText('登録済み 1 件'),
    ).toBeInTheDocument();
    expect(screen.getByText('自分の有料 API')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'スニペット' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '編集' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '削除' })).toBeInTheDocument();
  });

  it('owner: 公開中 / 非表示の件数を見出しの横に、各カードに状態チップを出す', async () => {
    renderAsOwner([
      OWNED,
      { ...OWNED, id: 'res-2', url: 'https://api.example.jp/paid/h1', description: '隠れた掲載 1', hidden: true, paywallSnippet: 'snip' },
      { ...OWNED, id: 'res-3', url: 'https://api.example.jp/paid/h2', description: '隠れた掲載 2', hidden: true, paywallSnippet: 'snip' },
    ]);
    const heading = await screen.findByRole('heading', { name: 'あなたの登録' });
    const header = heading.parentElement!;
    expect(within(header).getByText('公開中 1')).toBeInTheDocument();
    expect(within(header).getByText('非表示 2')).toBeInTheDocument();
    const live = screen.getByText(OWNED.description).closest('li')!;
    expect(within(live).getByText('公開中')).toBeInTheDocument();
    expect(within(live).queryByText('非表示')).not.toBeInTheDocument();
    const hidden = screen.getByText('隠れた掲載 1').closest('li')!;
    expect(within(hidden).getByText('非表示')).toBeInTheDocument();
    expect(within(hidden).queryByText('公開中')).not.toBeInTheDocument();
  });

  // PR #954: 登録の probe が判定不能だった新規掲載は hidden + pendingFirstVerification。違反ではないので
  // 「非表示 (要対応)」ではなく「公開待ち」と出し、件数も非表示と分ける。直し方 (要対応の黄色の枠) は出さない。
  it('owner: 最初の自動の確認を待つ掲載は「公開待ち」と案内を出し、非表示とは数えない', async () => {
    renderAsOwner([
      OWNED,
      { ...OWNED, id: 'res-2', url: 'https://api.example.jp/paid/h1', description: '隠れた掲載', hidden: true, paywallSnippet: 'snip' },
      {
        ...OWNED, id: 'res-3', url: 'https://api.example.jp/paid/p1', description: '公開待ちの掲載',
        hidden: true, pendingFirstVerification: true, paywallSnippet: 'snip',
      },
    ]);
    const heading = await screen.findByRole('heading', { name: 'あなたの登録' });
    const header = heading.parentElement!;
    expect(within(header).getByText('公開中 1')).toBeInTheDocument();
    expect(within(header).getByText('非表示 1')).toBeInTheDocument();
    expect(within(header).getByText('公開待ち 1')).toBeInTheDocument();
    const pending = screen.getByText('公開待ちの掲載').closest('li')!;
    expect(within(pending).getByText('公開待ち')).toBeInTheDocument();
    expect(within(pending).queryByText('非表示')).not.toBeInTheDocument();
    expect(within(pending).getByText(
      '最初の自動の確認を待っています。ゲートを置くと、1 時間ごとの自動の確認が OpenPay の 402 を確かめたあと、カタログに載ります。',
    )).toBeInTheDocument();
    expect(within(pending).queryByText(/ゲートを確認できず/)).not.toBeInTheDocument();
    expect(within(pending).queryByText('直し方')).not.toBeInTheDocument();
    // 印のない hidden (モデレーション) は従来どおり。
    const hidden = screen.getByText('隠れた掲載').closest('li')!;
    expect(within(hidden).getByText('非表示')).toBeInTheDocument();
    expect(within(hidden).getByText(/OpenPay の JPYC ゲートを確認できず、一時的に非表示です。/)).toBeInTheDocument();
  });

  it('owner: 公開待ちが無いときは「公開待ち N」の件数を出さない', async () => {
    renderAsOwner([OWNED, { ...OWNED, id: 'res-2', url: 'https://api.example.jp/paid/h1', description: '隠れた掲載', hidden: true }]);
    const heading = await screen.findByRole('heading', { name: 'あなたの登録' });
    expect(within(heading.parentElement!).getByText('非表示 1')).toBeInTheDocument();
    expect(within(heading.parentElement!).queryByText(/^公開待ち/)).not.toBeInTheDocument();
  });

  it('owner: 非表示が無いときは「非表示 N」の件数を出さない', async () => {
    renderAsOwner();
    const heading = await screen.findByRole('heading', { name: 'あなたの登録' });
    expect(within(heading.parentElement!).getByText('公開中 1')).toBeInTheDocument();
    expect(within(heading.parentElement!).queryByText(/^非表示/)).not.toBeInTheDocument();
  });

  it('owner: Docs は常時表示・利用条件は「詳しく」の中、非 HTTPS Docs は出さない', async () => {
    const ownedWithMeta = {
      ...OWNED,
      docsUrl: 'https://docs.example.jp/owned.json',
      license: 'Attribution required.',
    };
    const ownedWithUnsafeDocs = {
      ...OWNED,
      id: 'res-2',
      url: 'https://api.example.jp/paid/unsafe-docs',
      description: '安全でない Docs の掲載',
      docsUrl: 'http://docs.example.jp/unsafe',
    };
    renderAsOwner([ownedWithMeta, ownedWithUnsafeDocs]);

    const description = await screen.findByText(ownedWithMeta.description);
    const card = description.closest('li')!;
    const docs = within(card).getByRole('link', { name: 'Docs' });
    expect(within(card).queryByText('利用条件: Attribution required.')).not.toBeInTheDocument();
    openDetails(card);
    expect(within(card).getByText('利用条件: Attribution required.')).toBeInTheDocument();
    expect(docs).toHaveAttribute('href', ownedWithMeta.docsUrl);
    expect(docs).toHaveAttribute('target', '_blank');
    expect(docs).toHaveAttribute('rel', 'noreferrer noopener');

    const unsafeCard = screen.getByText(ownedWithUnsafeDocs.description).closest('li')!;
    expect(within(unsafeCard).queryByRole('link', { name: 'Docs' })).not.toBeInTheDocument();
  });

  it('owner: hidden の自リソースは理由を 1 文で示し、ゲートのスニペットは「直し方」を開いたときだけ見せる', async () => {
    const repairSnippet = 'export async function GET() { return new Response(null, { status: 402 }); }';
    renderAsOwner([{ ...OWNED, hidden: true, paywallSnippet: repairSnippet }]);

    const reason = await screen.findByText(/OpenPay の JPYC ゲートを確認できず、一時的に非表示です。/);
    const card = reason.closest('li')!;
    expect(within(card).getByText('非表示')).toBeInTheDocument();
    expect(screen.queryByText('要対応')).not.toBeInTheDocument();
    expect(screen.getByText(repairSnippet)).not.toBeVisible();
    fireEvent.click(within(card).getByText('直し方'));
    expect(screen.getByText(repairSnippet)).toBeVisible();
  });

  // N-4: 401/403・別ドメイン転送で締め出されて hidden になった掲載に「JPYC ゲートを確認できな
  // かった」と出すのは誤案内。直し方 (probe を通す) が違うので文面とスニペットの有無を分ける。
  it('owner: 締め出しで hidden になった掲載には再検証拒否の案内を出し、直し方もスニペットも出さない', async () => {
    const repairSnippet = 'export async function GET() { return new Response(null, { status: 402 }); }';
    renderAsOwner([
      {
        ...OWNED,
        hidden: true,
        paywallSnippet: repairSnippet,
        verification: { authFailures: 6 },
      },
    ]);

    expect(
      await screen.findByText(/再検証のアクセスが拒否された（401\/403・別ドメインへの転送）/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/ゲートを確認できず/)).not.toBeInTheDocument();
    expect(screen.queryByText('直し方')).not.toBeInTheDocument();
    expect(screen.queryByText(repairSnippet)).not.toBeInTheDocument();
  });

  it('owner: 閾値未満の authFailures では従来のゲート文面のまま', async () => {
    renderAsOwner([
      {
        ...OWNED,
        hidden: true,
        paywallSnippet: 'snippet',
        verification: { authFailures: 5 },
      },
    ]);

    expect(await screen.findByText(/ゲートを確認できず/)).toBeInTheDocument();
    expect(screen.getByText('直し方')).toBeInTheDocument();
    expect(screen.queryByText(/再検証のアクセスが拒否/)).not.toBeInTheDocument();
  });

  it('登録上限: N/100 を amber 表示し、警告とともに新規登録を事前 disable', async () => {
    const ownedAtLimit = Array.from({ length: MAX_RESOURCES_PER_MERCHANT }, (_, index) => ({
      ...OWNED,
      id: `res-${index}`,
      url: `${OWNED.url}/${index}`,
      description: `${OWNED.description} ${index}`,
    }));
    renderAsOwner(ownedAtLimit);

    const counter = await screen.findByText(
      `登録済み ${MAX_RESOURCES_PER_MERCHANT} / ${MAX_RESOURCES_PER_MERCHANT} 件`,
    );
    expect(counter).toHaveClass('text-amber-700');
    fireEvent.click(screen.getByText('新しい API を出品する'));
    expect(
      screen.getByText(
        '登録上限に達しています。新しく登録するには、不要な登録を削除してください。',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: '登録する' })).toBeDisabled();
  });

  it('編集: 編集ボタンでフォームに値が入り PATCH /resources/:id を呼ぶ', async () => {
    const ownedWithComparison = {
      ...OWNED,
      title: 'Tokyo Weather API',
      trigger: 'When planning a Tokyo trip.',
      docsUrl: 'https://docs.example.jp/owned.json',
      license: 'Attribution required.',
    };
    const fetchFn = renderAsOwner([ownedWithComparison]);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
    // 編集中は summary が「掲載を編集」になり (内側に二重の見出しは出さない)、details は開く。
    expect(screen.getByText('掲載を編集').closest('details')).toHaveAttribute('open');
    expect(screen.queryByText('新しい API を出品する')).not.toBeInTheDocument();
    // フォームが編集モードになり、対象の値が入る。
    await waitFor(() => expect(screen.getByDisplayValue(OWNED.url)).toBeInTheDocument());
    expect(screen.getByDisplayValue(ownedWithComparison.docsUrl)).toBeInTheDocument();
    expect(screen.getByDisplayValue(ownedWithComparison.license)).toBeInTheDocument();
    expect(screen.getByDisplayValue(ownedWithComparison.title)).toBeInTheDocument();
    expect(screen.getByDisplayValue(ownedWithComparison.trigger)).toBeInTheDocument();
    expect(screen.getByText('任意項目（名前・用途・Docs・条件）').closest('details')).toHaveAttribute('open');
    const ownedCard = screen.getByText(ownedWithComparison.title).closest('li')!;
    // 購入トリガーはカードの「詳しく」の中。
    expect(within(ownedCard).queryByText(ownedWithComparison.trigger)).not.toBeInTheDocument();
    openDetails(ownedCard);
    expect(within(ownedCard).getByText(ownedWithComparison.trigger)).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue(ownedWithComparison.title), { target: { value: '' } });
    fireEvent.change(screen.getByDisplayValue(ownedWithComparison.trigger), { target: { value: '' } });
    // 価格を書き換えて更新。
    const price = screen.getByPlaceholderText('3');
    fireEvent.change(price, { target: { value: '4000' } });
    fireEvent.click(screen.getByRole('button', { name: '更新する' }));
    await waitFor(() =>
      expect(fetchFn).toHaveBeenCalledWith(
        `/api/facilitator/resources/${OWNED.id}`,
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );
    const patch = fetchFn.mock.calls.find(([, init]) => init?.method === 'PATCH');
    const sent = JSON.parse(String(patch![1]?.body));
    expect(sent).not.toHaveProperty('title');
    expect(sent).not.toHaveProperty('trigger');
    expect(await screen.findByText('更新しました。')).toBeVisible();
    expect(screen.getByText('新しい API を出品する').closest('details')).toHaveAttribute('open');
  });

  it('編集キャンセル: キャンセルでフォームが登録モードに戻る', async () => {
    renderAsOwner();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    await waitFor(() => expect(screen.getByText('掲載を編集')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    await waitFor(() =>
      expect(screen.getByText('新しい API を出品する').closest('details')).not.toHaveAttribute('open'),
    );
    expect(screen.queryByRole('button', { name: '更新する' })).not.toBeInTheDocument();
  });

  it('削除: 確認 → 削除する で DELETE /resources/:id を呼び「削除しました」', async () => {
    const fetchFn = renderAsOwner();
    fireEvent.click(await screen.findByRole('button', { name: '削除' }));
    expect(await screen.findByText('この掲載を削除しますか？')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '削除する' }));
    await waitFor(() =>
      expect(fetchFn).toHaveBeenCalledWith(
        `/api/facilitator/resources/${OWNED.id}`,
        expect.objectContaining({ method: 'DELETE' }),
      ),
    );
    expect(await screen.findByText('削除しました。')).toBeInTheDocument();
  });

  it('削除キャンセル: やめる で DELETE を呼ばない', async () => {
    const fetchFn = renderAsOwner();
    fireEvent.click(await screen.findByRole('button', { name: '削除' }));
    fireEvent.click(await screen.findByRole('button', { name: 'やめる' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '削除' })).toBeInTheDocument(),
    );
    expect(screen.queryByText('この掲載を削除しますか？')).not.toBeInTheDocument();
    expect(fetchFn).not.toHaveBeenCalledWith(
      expect.stringContaining(`/api/facilitator/resources/${OWNED.id}`),
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('登録: 表明チェック → POST /resources (attested:true + 入力値) → 「登録しました」+ スニペット', async () => {
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    const fetchFn = installRoutingFetch([]); // owned 空 = 登録フォームのみ
    renderView();

    fireEvent.change(await screen.findByPlaceholderText('https://api.example.jp/paid/weather'), {
      target: { value: 'https://api.example.jp/paid/new' },
    });
    fireEvent.change(screen.getByPlaceholderText('東京の 48 時間天気予報 (JSON)'), {
      target: { value: '新しい有料 API' },
    });
    fireEvent.change(screen.getByPlaceholderText('3'), {
      target: { value: '500' },
    });
    fireEvent.change(screen.getByPlaceholderText('Tokyo Weather API'), { target: { value: 'Tokyo Weather API' } });
    fireEvent.change(screen.getByPlaceholderText('When an agent needs hourly Tokyo weather for the next 48 hours.'), { target: { value: 'When planning a Tokyo trip.' } });
    fireEvent.change(
      screen.getByPlaceholderText('OpenAPI またはドキュメントの HTTPS URL'),
      { target: { value: 'https://docs.example.jp/openapi.json' } },
    );
    fireEvent.change(screen.getByPlaceholderText('例: 商用利用可・要帰属'), {
      target: { value: '商用利用可・要帰属' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'データ' }));
    expect(screen.getByRole('button', { name: 'データ' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'API' })).toHaveAttribute('aria-pressed', 'false');

    // 境界: 表明前は登録ボタン disabled・案内文を表示。
    const submit = screen.getByRole('button', { name: '登録する' });
    expect(submit).toBeDisabled();
    expect(screen.getByText('登録には上記の表明への同意が必要です。')).toBeInTheDocument();
    // 表明にチェック → 有効化。
    fireEvent.click(screen.getByRole('checkbox'));
    expect(submit).toBeEnabled();

    fireEvent.click(submit);
    await waitFor(() =>
      expect(fetchFn).toHaveBeenCalledWith(
        '/api/facilitator/resources',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    // 実出力の検査: 送信 body に attested:true + 入力値が乗る。
    const postCall = fetchFn.mock.calls.find(
      ([u, init]) =>
        u === '/api/facilitator/resources' &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    const sentBody = JSON.parse(String((postCall![1] as RequestInit).body));
    expect(sentBody).toMatchObject({
      url: 'https://api.example.jp/paid/new',
      description: '新しい有料 API',
      title: 'Tokyo Weather API',
      trigger: 'When planning a Tokyo trip.',
      priceJpyc: '500',
      category: 'data',
      docsUrl: 'https://docs.example.jp/openapi.json',
      license: '商用利用可・要帰属',
      attested: true,
    });
    // 成功表示 + 402 スニペット。
    expect(await screen.findByText('登録しました。')).toBeInTheDocument();
    expect(screen.getByText('あなたのサーバで 402 を返す例:')).toBeInTheDocument();
  });

  it('正当性表明: 法的文言を details に保持し「詳しく」で展開できる', async () => {
    renderAsOwner([]);
    const legalText =
      '私は、このリソースを提供・課金する正当な権利を有し、支払いで制限 (HTTP 402 等でゲート) していることを表明します。';

    expect(await screen.findByText(legalText)).toBeInTheDocument();
    const detailsLabel = screen.getByText('詳しく');
    const details = detailsLabel.closest('details');
    expect(details).not.toHaveAttribute('open');
    fireEvent.click(detailsLabel);
    expect(details).toHaveAttribute('open');
    expect(within(details!).getByText(legalText)).toBeInTheDocument();
  });

  it.each([
    ['resource_not_gated', /HTTP 402 応答が返らないため登録できません/],
    ['gate_not_openpay', '操作に失敗しました (gate_not_openpay)。'],
    ['attestation_required', /正当な権利があり、支払いゲートを実装している/],
    [
      'too_many_resources',
      `登録上限（${MAX_RESOURCES_PER_MERCHANT} 件）に達しています。不要な登録を削除してから追加してください。`,
    ],
  ])('登録エラー %s → 対応文言を表示', async (errCode, expected) => {
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/api/facilitator/resources' && method === 'POST') {
        return { ok: false, json: async () => ({ error: errCode }) };
      }
      if (u === '/api/facilitator/resources') return { ok: true, json: async () => ({ resources: [] }) };
      return { ok: true, json: async () => ({ items: [] }) };
    }) as unknown as typeof fetch;
    renderView();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    expect(await screen.findByText(expected)).toBeInTheDocument();
    if (errCode === 'gate_not_openpay') {
      expect(screen.queryByText(/下のスニペットをサイトに設置/)).not.toBeInTheDocument();
    }
  });

  it('gate_not_openpay 422 → 専用カードとスニペットを表示し、入力保持のまま再登録できる', async () => {
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    const writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const paywallSnippet =
      "export async function GET() { return Response.json({ accepts: ['OpenPay'] }, { status: 402 }); }";
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/api/facilitator/resources' && method === 'POST') {
        return {
          ok: false,
          status: 422,
          json: async () => ({ error: 'gate_not_openpay', paywallSnippet }),
        };
      }
      if (u === '/api/facilitator/resources') {
        return { ok: true, json: async () => ({ resources: [] }) };
      }
      return { ok: true, json: async () => ({ items: [] }) };
    });
    global.fetch = fetchFn as unknown as typeof fetch;
    renderView();

    const urlInput = await screen.findByPlaceholderText('https://api.example.jp/paid/weather');
    fireEvent.change(urlInput, { target: { value: 'https://api.example.jp/paid/foreign' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));

    expect(
      await screen.findByText(
        'この URL に OpenPay の JPYC ゲート（402 応答）が確認できませんでした。下のスニペットをサイトに設置してから、もう一度登録してください。',
      ),
    ).toBeInTheDocument();
    const snippetCode = screen.getByText(paywallSnippet);
    expect(snippetCode).toBeInTheDocument();
    expect(urlInput).toHaveValue('https://api.example.jp/paid/foreign');
    expect(screen.getByRole('checkbox')).toBeChecked();
    fireEvent.click(within(snippetCode.parentElement!).getByRole('button', { name: 'コピー' }));
    expect(writeText).toHaveBeenCalledWith(paywallSnippet);

    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    await waitFor(() => {
      const posts = fetchFn.mock.calls.filter(
        ([u, init]) =>
          u === '/api/facilitator/resources' &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
      expect(posts).toHaveLength(2);
    });
  });

  // PR #954: OpenPay 方式の 402 だが JPYC の受取先などが登録と違う URL は 422 gate_accept_mismatch (mismatch に項目名)。
  it('gate_accept_mismatch 422 → 専用の文言に不一致の項目名を出す', async () => {
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/api/facilitator/resources' && method === 'POST') {
        return { ok: false, status: 422, json: async () => ({ error: 'gate_accept_mismatch', mismatch: 'payTo' }) };
      }
      if (u === '/api/facilitator/resources') return { ok: true, json: async () => ({ resources: [] }) };
      return { ok: true, json: async () => ({ items: [] }) };
    }) as unknown as typeof fetch;
    renderView();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    expect(
      await screen.findByText(
        'この URL の 402 が示す JPYC の受取先・チェーン・トークン・forwarder が登録内容と一致しません (payTo)。ゲートの設定を確かめてから、もう一度登録してください。',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/操作に失敗しました/)).not.toBeInTheDocument();
  });

  // 監査 R2-H-01: 標準の形でない書き方の URL は 400 url_not_canonical。サーバーが返す「通る書き方」を文言に出す
  // (返らないときは、書き方を確かめる文言)。汎用の「操作に失敗しました」にしない。
  it.each([
    [
      { error: 'url_not_canonical', canonical: 'https://api.example.jp/paid/translate' },
      '同じ URL の重複した登録を防ぐため、URL は次の書き方で入力してください: https://api.example.jp/paid/translate',
    ],
    [{ error: 'url_not_canonical' }, 'この URL の書き方では登録できません。URL を確かめて、入れ直してください (% の文字そのものは %25 と書きます)。'],
    [{ error: 'url_not_canonical', canonical: 42 }, 'この URL の書き方では登録できません。URL を確かめて、入れ直してください (% の文字そのものは %25 と書きます)。'],
  ])('url_not_canonical 400 → 通る書き方を案内する: %j', async (body, expected) => {
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/api/facilitator/resources' && method === 'POST') {
        return { ok: false, status: 400, json: async () => body };
      }
      if (u === '/api/facilitator/resources') return { ok: true, json: async () => ({ resources: [] }) };
      return { ok: true, json: async () => ({ items: [] }) };
    }) as unknown as typeof fetch;
    renderView();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.queryByText(/操作に失敗しました/)).not.toBeInTheDocument();
  });

  // PR #954: 登録の probe が判定不能なら 201 で hidden + pendingFirstVerification。「載った」と読ませない完了文言にする。
  it.each([
    [true, '登録しました。ゲートを置くと、自動の確認が OpenPay の 402 を確かめたあとカタログに載ります。'],
    [false, '登録しました。'],
  ])('登録の完了文言: pendingFirstVerification=%s', async (pendingFirstVerification, expected) => {
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u === '/api/facilitator/resources' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const resource = pendingFirstVerification ? { ...body, hidden: true, pendingFirstVerification: true } : body;
        return { ok: true, status: 201, json: async () => ({ resource, paywallSnippet: 'snippet' }) };
      }
      if (u === '/api/facilitator/resources') return { ok: true, json: async () => ({ resources: [] }) };
      return { ok: true, json: async () => ({ items: [] }) };
    }) as unknown as typeof fetch;
    renderView();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });

  // 第 10 回レビュー B3-3: URL を替える編集で替えた先のゲートを確かめられないと、PATCH は 200 で hidden +
  // pendingFirstVerification を返す (公開中の掲載が一覧から消える)。「更新しました。」だけで済ませない。
  it.each([
    [true, '更新しました。この URL のゲートをまだ確かめられていないため、公開待ちです。自動の確認が通るとカタログに載ります。'],
    [false, '更新しました。'],
  ])('編集の完了文言: pendingFirstVerification=%s', async (pendingFirstVerification, expected) => {
    const fetchFn = renderAsOwner();
    const routed = fetchFn.getMockImplementation() as (url: string, init?: RequestInit) => Promise<unknown>;
    fetchFn.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/facilitator/resources/') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}'));
        const resource = pendingFirstVerification ? { ...body, hidden: true, pendingFirstVerification: true } : body;
        return { ok: true, status: 200, json: async () => ({ resource }) };
      }
      return routed(url, init);
    });
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    fireEvent.click(await screen.findByRole('button', { name: '更新する' }));
    expect(await screen.findByText(expected)).toBeVisible();
    if (pendingFirstVerification) expect(screen.queryByText('更新しました。')).not.toBeInTheDocument();
  });

  // URL を替える編集の 422 gate_accept_mismatch は、編集用の文言 (掲載は変わっていない・ゲートを直してもう一度保存) で出す。
  // 新規登録の文言 (もう一度登録) は出さない: 登録し直すと別の掲載ができるか、URL の claim の衝突になる。フォームは閉じない。
  const EDIT_MISMATCH_JA =
    '替えた先の URL が返す 402 が、この掲載の受取先やチェーンと合いません。掲載は変更されていません。ゲートの設定を直してから、もう一度保存してください。';
  const REGISTER_MISMATCH_JA =
    'この URL の 402 が示す JPYC の受取先・チェーン・トークン・forwarder が登録内容と一致しません (payTo)。ゲートの設定を確かめてから、もう一度登録してください。';
  it('編集: gate_accept_mismatch 422 → 編集用の文言を出し (登録し直しを案内しない)、編集中のまま残す', async () => {
    const fetchFn = renderAsOwner();
    const routed = fetchFn.getMockImplementation() as (url: string, init?: RequestInit) => Promise<unknown>;
    fetchFn.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/facilitator/resources/') && init?.method === 'PATCH') {
        return { ok: false, status: 422, json: async () => ({ error: 'gate_accept_mismatch', mismatch: 'payTo' }) };
      }
      return routed(url, init);
    });
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    fireEvent.click(await screen.findByRole('button', { name: '更新する' }));
    expect(await screen.findByText(EDIT_MISMATCH_JA)).toBeInTheDocument();
    expect(screen.queryByText(REGISTER_MISMATCH_JA)).not.toBeInTheDocument();
    expect(screen.queryByText(/もう一度登録してください/)).not.toBeInTheDocument();
    expect(screen.queryByText(/操作に失敗しました/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^更新しました。/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '更新する' })).toBeInTheDocument();
    expect(screen.getByDisplayValue(OWNED.url)).toBeInTheDocument();
  });

  it('編集: gate_accept_mismatch 422 (en) → 編集用の文言', async () => {
    state.connected = true;
    state.address = OWNED.payTo;
    state.signedIn = true;
    const fetchFn = installRoutingFetch([OWNED]);
    const routed = fetchFn.getMockImplementation() as (url: string, init?: RequestInit) => Promise<unknown>;
    fetchFn.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/facilitator/resources/') && init?.method === 'PATCH') {
        return { ok: false, status: 422, json: async () => ({ error: 'gate_accept_mismatch', mismatch: 'payTo' }) };
      }
      return routed(url, init);
    });
    renderView({}, 'en');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    expect(
      await screen.findByText(
        "The 402 returned by the new URL does not match this listing's recipient or network. The listing was not changed. Fix the gate settings, then save again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/register again/)).not.toBeInTheDocument();
  });

  // 送信中は一覧の「編集」を押せず、登録の 422 には登録の文言を出す。
  it('新規登録の送信中は「編集」を押せず、登録の 422 gate_accept_mismatch には登録の文言を出す', async () => {
    const fetchFn = renderAsOwner();
    const routed = fetchFn.getMockImplementation() as (url: string, init?: RequestInit) => Promise<unknown>;
    let answerPost: (value: unknown) => void = () => {};
    fetchFn.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/facilitator/resources' && init?.method === 'POST') {
        return new Promise((resolve) => { answerPost = resolve; });
      }
      return routed(url, init);
    });
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    await waitFor(() => expect(fetchFn).toHaveBeenCalledWith('/api/facilitator/resources', expect.objectContaining({ method: 'POST' })));
    expect(screen.getByRole('button', { name: '編集' })).toBeDisabled();
    answerPost({ ok: false, status: 422, json: async () => ({ error: 'gate_accept_mismatch', mismatch: 'payTo' }) });
    expect(await screen.findByText(REGISTER_MISMATCH_JA)).toBeInTheDocument();
    expect(screen.queryByText(EDIT_MISMATCH_JA)).not.toBeInTheDocument();
    // 断られたら、直して送り直せる。
    await waitFor(() => expect(screen.getByRole('button', { name: '登録する' })).toBeEnabled());
    expect(screen.getByPlaceholderText('https://api.example.jp/paid/weather')).toBeEnabled();
    expect(screen.getByRole('button', { name: '編集' })).toBeEnabled();
  });

  it.each(['missing', 'rejected', 'pending'] as const)('D2: clipboard %s never reports copied', async (mode) => {
    const rejected = Promise.reject(new Error('clipboard denied'));
    // Observe the test promise too, so the pre-fix run reports the UI assertion, not an unhandled rejection.
    void rejected.catch(() => undefined);
    const writeText = vi.fn(() => mode === 'pending' ? new Promise<void>(() => {}) : rejected);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: mode === 'missing' ? undefined : { writeText },
    });
    renderView();
    await screen.findByText('JP→EN 翻訳 API です');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^コピー api\.example\.jp/ })));
    expect(screen.queryByRole('button', { name: /^コピーしました/ })).not.toBeInTheDocument();
  });

  it('コピー: カタログ URL のコピーチップで clipboard に全 URL を書き込み「コピーしました」に変化', async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    renderView();
    await screen.findByText('JP→EN 翻訳 API です');
    fireEvent.click(screen.getByRole('button', { name: /^コピー api\.example\.jp/ }));
    // 実出力: 表示は短くても clipboard には全 URL が渡る。
    expect(writeText).toHaveBeenCalledWith(ITEM.resource);
    // フィードバック: ラベルが「コピーしました」に変わる。
    expect(await screen.findByRole('button', { name: /^コピーしました api\.example\.jp/ })).toBeInTheDocument();
  });

  it('カタログ: 合計 (価格 1000 + 手数料 10 = 1010 JPYC) を太字で、内訳を常時表示', async () => {
    renderView();
    const total = await screen.findByText('1010 JPYC');
    expect(total).toHaveClass('font-bold');
    expect(screen.getByText('1000 + 手数料 10')).toBeInTheDocument();
    expect(screen.queryByText(/支払い計/)).not.toBeInTheDocument();
  });

  it('2円 demo セクション: curl と buyer script コマンドをコピーできる', async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    renderView();
    fireEvent.click(await screen.findByText('2円で試す'));
    expect(
      screen.getByText(
        'curl・Node.js 22+・npm を使い、下の手順で 402→支払い→解錠を体験できます。',
      ),
    ).toBeInTheDocument();
    const copyButtons = screen.getAllByRole('button', { name: 'コピー' });
    for (const button of copyButtons) fireEvent.click(button);
    const copied = writeText.mock.calls.map((call) => String(call[0]));
    expect(copied.some((text) => text.includes('npm install openpay-x402-sdk viem') && text.includes('read -s BUYER_PRIVATE_KEY') && !text.includes('BUYER_PRIVATE_KEY=0x'))).toBe(true);
  });

  it('MCP セクション: 設定 JSON (openpay-x402-mcp) をコピーできる', async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    renderView();
    const title = await screen.findByText('MCP で使う');
    fireEvent.click(title);
    const copyButtons = screen.getAllByRole('button', { name: 'コピー' });
    for (const button of copyButtons) fireEvent.click(button);
    const copied = writeText.mock.calls.map((call) => String(call[0]));
    const mcpConfig = copied.find((text) => text.includes('mcpServers'))!;
    // 版固定は /agent の生成設定と同値・鍵の変数は設定に戻さない (プレースホルダ鍵で MCP が起動時に落ちる)。
    expect(JSON.parse(mcpConfig).mcpServers['openpay-x402']).toEqual({
      command: 'npx',
      args: ['-y', AGENT_MCP_SPEC],
      env: { SIGNER_MODE: 'keystore' },
    });
    expect(
      within(title.closest('details')!).getByText(/wallet_init を呼んで/),
    ).toBeInTheDocument();
    // 既定ガードは 3 点の箇条書き。金額・支払先の安全フェンスを固定する。
    const details = title.closest('details')!;
    const guardBullets = within(details)
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    // 強制する 5 点 (SDK / MCP) に続けて MCP の既定値 3 点を並べる。
    expect(guardBullets).toEqual([
      '1 回・累計・日次の支払い上限',
      '登録済み商品との金銭条件の照合 (すり替えを拒否)',
      '商品 URL と resource の固定',
      '支払い結果の検証可能な証跡 (receipt とオンチェーン取引)',
      '決済に失敗した場合は商品を解錠しない',
      '1 回の上限 10 JPYC',
      '累計上限 100 JPYC',
      '支払い先はカタログ掲載 URL と open-pay.jp のみ',
    ]);
    expect(
      within(details).getByRole('link', {
        name: '詳しくは npm の openpay-x402-mcp',
      }),
    ).toHaveAttribute('href', 'https://www.npmjs.com/package/openpay-x402-mcp');
    const sdkLink = within(details).getByRole('link', { name: 'openpay-x402-sdk' });
    expect(sdkLink).toHaveAttribute(
      'href',
      'https://www.npmjs.com/package/openpay-x402-sdk',
    );
    expect(sdkLink.parentElement).toHaveTextContent(
      'Node.js から直接使う場合は openpay-x402-sdk (npm) — MCP なしで発見→見積り→ガード付き JPYC 支払いができます。',
    );
  });

  it('カタログ: 端数のある手数料を小数で表示 (整数除算で切り捨てない)', async () => {
    // price 250・手数料 2.5 JPYC (atomic 2.5e18)。整数除算だと "2" と誤表示する。
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        x402Version: 1,
        items: [
          {
            resource: 'https://api.example.jp/paid/frac',
            description: '端数手数料 API',
            category: 'api',
            priceJpyc: '250',
            accepts: [{ extra: { openpay: { feeValue: (2500000000000000000n).toString() } } }],
          },
        ],
      }),
    })) as unknown as typeof fetch;
    renderView();
    expect(await screen.findByText('250 + 手数料 2.5')).toBeInTheDocument();
    expect(screen.getByText('252.5 JPYC')).toBeInTheDocument();
  });

  it('空カタログ: catalogEmpty を表示', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ x402Version: 1, items: [] }),
    })) as unknown as typeof fetch;
    renderView();
    expect(
      await screen.findByText('まだ登録されたリソースはありません。'),
    ).toBeInTheDocument();
  });
});

describe('X402DiscoveryView dual-rail USDC 面 (flag ゲート)', () => {
  const USDC_OWNED = {
    ...OWNED,
    usdc: {
      payTo: '0x3333333333333333333333333333333333333333',
      priceUsd: '0.005',
      serviceName: 'My API',
    },
  };

  it('flag OFF (既定): opt-in は出ない (従来フォームのまま)', async () => {
    renderAsOwner([]);
    expect(await screen.findByRole('button', { name: '登録する' })).toBeInTheDocument();
    expect(
      screen.queryByText('USDC (Base) でも販売する — x402 Bazaar に掲載'),
    ).not.toBeInTheDocument();
  });

  it('flag ON: opt-in → 価格入力 → POST body に usdc が乗る', async () => {
    envState.enableX402DualRailUi = true;
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    const fetchFn = installRoutingFetch([]);
    renderView();

    fireEvent.change(await screen.findByPlaceholderText('https://api.example.jp/paid/weather'), {
      target: { value: 'https://api.example.jp/paid/new' },
    });
    fireEvent.change(screen.getByPlaceholderText('東京の 48 時間天気予報 (JSON)'), {
      target: { value: '新しい有料 API' },
    });
    fireEvent.change(screen.getByPlaceholderText('3'), {
      target: { value: '500' },
    });
    // opt-in を有効化 → USDC 入力欄が現れる。
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' }),
    );
    fireEvent.change(screen.getByPlaceholderText('0.005'), {
      target: { value: '0.01' },
    });
    fireEvent.change(screen.getByPlaceholderText('例: Weather Forecast API'), {
      target: { value: 'New API' },
    });
    // 正当性表明 (既存 checkbox) → 送信。
    fireEvent.click(screen.getByRole('checkbox', { name: /正当な権利/ }));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));

    await waitFor(() =>
      expect(fetchFn).toHaveBeenCalledWith(
        '/api/facilitator/resources',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    const postCall = fetchFn.mock.calls.find(
      ([u, init]) =>
        u === '/api/facilitator/resources' &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    const sentBody = JSON.parse(String((postCall![1] as RequestInit).body));
    expect(sentBody.usdc).toEqual({ priceUsd: '0.01', serviceName: 'New API' });
  });

  async function fillUsdcForm() {
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    const fetchFn = installRoutingFetch([]);
    renderView();
    fireEvent.change(await screen.findByPlaceholderText('https://api.example.jp/paid/weather'), {
      target: { value: 'https://api.example.jp/paid/new' },
    });
    fireEvent.change(screen.getByPlaceholderText('東京の 48 時間天気予報 (JSON)'), {
      target: { value: '新しい有料 API' },
    });
    fireEvent.change(screen.getByPlaceholderText('3'), { target: { value: '500' } });
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' }),
    );
    fireEvent.change(screen.getByPlaceholderText('0.005'), { target: { value: '0.01' } });
    return fetchFn;
  }
  const postedBody = (fetchFn: ReturnType<typeof installRoutingFetch>) => {
    const call = fetchFn.mock.calls.find(
      ([u, init]) =>
        u === '/api/facilitator/resources' && (init as RequestInit | undefined)?.method === 'POST',
    );
    return JSON.parse(String((call![1] as RequestInit).body));
  };

  it('Arc UI flag OFF: USDC 欄が出ていても Arc 欄は出ない', async () => {
    envState.enableX402DualRailUi = true;
    await fillUsdcForm();
    expect(screen.queryByRole('checkbox', { name: 'Arc (Circle Gateway) でも販売する' })).not.toBeInTheDocument();
  });

  it('Arc UI flag ON: Arc 欄が出てチェックすると usdc.arc:true が POST される', async () => {
    envState.enableX402DualRailUi = true;
    envState.enableX402DualRailArcUi = true;
    const fetchOn = await fillUsdcForm();
    const arc = screen.getByRole('checkbox', { name: 'Arc (Circle Gateway) でも販売する' });
    // 説明文: 事前入金・引き出し・EOA・SDK 版は提示しない
    expect(screen.getByText(/Circle Gateway Wallet への事前入金/)).toBeInTheDocument();
    expect(screen.getByText(/EOA（通常のウォレット）/)).toBeInTheDocument();
    expect(screen.getByText(/Circle Gateway Wallet への事前入金/)).toHaveTextContent(/openpay-x402-sdk/);
    fireEvent.click(arc);
    fireEvent.click(screen.getByRole('checkbox', { name: /正当な権利/ }));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    await waitFor(() => expect(fetchOn).toHaveBeenCalledWith('/api/facilitator/resources', expect.objectContaining({ method: 'POST' })));
    expect(postedBody(fetchOn).usdc).toEqual({ priceUsd: '0.01', arc: true });
  });

  it('受け取りページの flag ON: Arc 欄の下と、Arc に同意した出品がある「あなたの登録」に受け取りページへのリンク', async () => {
    envState.enableArcPayoutUi = true;
    renderAsOwner([{ ...USDC_OWNED, usdc: { ...USDC_OWNED.usdc, arc: true } } as typeof USDC_OWNED]);
    const links = await screen.findAllByRole('link', { name: /Arc の売上を受け取る/ });
    expect(links[0]).toHaveAttribute('href', '/ja/discovery/arc-payout');
    fireEvent.click(screen.getByRole('button', { name: '編集' }));
    expect(screen.getAllByRole('link', { name: /Arc の売上を受け取る/ })).toHaveLength(2);
  });

  it('受け取りページの flag ON でも、Arc に同意した出品が無ければ「あなたの登録」にリンクを出さない', async () => {
    envState.enableArcPayoutUi = true;
    renderAsOwner([USDC_OWNED]);
    await screen.findByRole('button', { name: '編集' });
    expect(screen.queryByRole('link', { name: /Arc の売上を受け取る/ })).not.toBeInTheDocument();
  });

  it('受け取りページの flag OFF (既定) ではリンクを出さない', async () => {
    renderAsOwner([{ ...USDC_OWNED, usdc: { ...USDC_OWNED.usdc, arc: true } } as typeof USDC_OWNED]);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    expect(screen.getByRole('checkbox', { name: 'Arc (Circle Gateway) でも販売する' })).toBeChecked();
    expect(screen.queryByRole('link', { name: /Arc の売上を受け取る/ })).not.toBeInTheDocument();
  });

  it('Arc 未チェックなら usdc に arc を含めない', async () => {
    envState.enableX402DualRailUi = true;
    envState.enableX402DualRailArcUi = true;
    const fetchFn = await fillUsdcForm();
    fireEvent.click(screen.getByRole('checkbox', { name: /正当な権利/ }));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    await waitFor(() => expect(fetchFn).toHaveBeenCalledWith('/api/facilitator/resources', expect.objectContaining({ method: 'POST' })));
    expect(postedBody(fetchFn).usdc).toEqual({ priceUsd: '0.01' });
  });

  it('編集時は保存済みの arc を反映し、そのまま PATCH でも arc:true を送る', async () => {
    const fetchFn = renderAsOwner([
      { ...USDC_OWNED, usdc: { ...USDC_OWNED.usdc, arc: true } } as typeof USDC_OWNED,
    ]);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    expect(screen.getByRole('checkbox', { name: 'Arc (Circle Gateway) でも販売する' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '更新する' }));
    await waitFor(() =>
      expect(fetchFn).toHaveBeenCalledWith(
        `/api/facilitator/resources/${USDC_OWNED.id}`,
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );
    const call = fetchFn.mock.calls.find(
      ([u, init]) => String(u).startsWith('/api/facilitator/resources/') && (init as RequestInit | undefined)?.method === 'PATCH',
    );
    expect(JSON.parse(String((call![1] as RequestInit).body)).usdc.arc).toBe(true);
  });

  it('flag OFF でも既存の USDC 面は編集 (PATCH) で黙って消えない (prefill 維持)', async () => {
    const fetchFn = renderAsOwner([USDC_OWNED]);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    // flag OFF でも prefill された面は見える (見えない状態で消させない)。
    expect(
      screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' }),
    ).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '更新する' }));
    await waitFor(() =>
      expect(fetchFn).toHaveBeenCalledWith(
        `/api/facilitator/resources/${USDC_OWNED.id}`,
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );
    const patchCall = fetchFn.mock.calls.find(
      ([u, init]) =>
        String(u).startsWith('/api/facilitator/resources/') &&
        (init as RequestInit | undefined)?.method === 'PATCH',
    );
    const sentBody = JSON.parse(String((patchCall![1] as RequestInit).body));
    expect(sentBody.usdc).toEqual({
      priceUsd: '0.005',
      payTo: '0x3333333333333333333333333333333333333333',
      serviceName: 'My API',
    });
  });

  it('owned カードに USDC 面の価格を併記する', async () => {
    renderAsOwner([USDC_OWNED]);
    expect(await screen.findByText('または 0.005 USDC')).toBeInTheDocument();
  });
});

describe('X402DiscoveryView 公開カタログの dual (USDC 併売) 表示', () => {
  const DUAL_ITEM = {
    ...ITEM,
    resource: 'https://api.example.jp/paid/dual',
    description: 'USDC でも買える API',
    usdc: { priceUsd: '0.02' },
  };

  it('dual 出品カードに「または 0.02 USDC」を併記する (非 dual には付かない)', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [ITEM, DUAL_ITEM] }),
    })) as unknown as typeof fetch;
    renderView();
    const card = (await screen.findByText(DUAL_ITEM.description)).closest('li');
    expect(within(card!).getByText('または 0.02 USDC')).toBeInTheDocument();
    // JPYC の合計が主役のまま。両通貨の注記 (JPYC の内訳・USDC の上乗せなし) は常に組で出る。
    expect(within(card!).getByText('1010 JPYC')).toBeInTheDocument();
    expect(within(card!).getByText('1000 + 手数料 10')).toBeInTheDocument();
    expect(within(card!).getByText('上乗せなし')).toBeInTheDocument();
    const plain = screen.getByText(ITEM.description).closest('li');
    expect(within(plain!).queryByText(/USDC/)).not.toBeInTheDocument();
  });

  it('USDC で絞ると dual 出品の価格は USDC が主役、JPYC の合計は「または」で併記', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [ITEM, DUAL_ITEM] }),
    })) as unknown as typeof fetch;
    renderView();
    await screen.findByText(DUAL_ITEM.description);
    fireEvent.click(screen.getByRole('button', { name: 'USDC 1' }));
    const card = screen.getByText(DUAL_ITEM.description).closest('li')!;
    expect(within(card).getByText('0.02 USDC')).toHaveClass('font-bold');
    expect(within(card).getByText('上乗せなし')).toBeInTheDocument();
    expect(within(card).getByText('または 1010 JPYC')).toBeInTheDocument();
    // USDC が主役でも JPYC の手数料の内訳は消さない (2026-07-31 裁定・Codex P1)。
    expect(within(card).getByText('1000 + 手数料 10')).toBeInTheDocument();
    expect(within(card).queryByText('または 0.02 USDC')).not.toBeInTheDocument();
  });

  it('通貨フィルタ: USDC を選ぶと dual 出品もマッチする (件数にも数える)', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [ITEM, DUAL_ITEM] }),
    })) as unknown as typeof fetch;
    renderView();
    await screen.findByText(DUAL_ITEM.description);
    // usdcItems (公式) が無くても dual があれば通貨チップが出る。USDC 件数 = dual 1 件。
    fireEvent.click(screen.getByRole('button', { name: 'USDC 1' }));
    expect(screen.getByText(DUAL_ITEM.description)).toBeInTheDocument();
    expect(screen.queryByText(ITEM.description)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'JPYC 2' }));
    expect(screen.getByText(ITEM.description)).toBeInTheDocument();
    expect(screen.getByText(DUAL_ITEM.description)).toBeInTheDocument();
  });

  it('USDC 面つきで登録成功 → ゲート貼り替えリマインダーを表示する', async () => {
    envState.enableX402DualRailUi = true;
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    installRoutingFetch([]);
    renderView();
    fireEvent.change(await screen.findByPlaceholderText('https://api.example.jp/paid/weather'), {
      target: { value: 'https://api.example.jp/paid/new' },
    });
    fireEvent.change(screen.getByPlaceholderText('東京の 48 時間天気予報 (JSON)'), {
      target: { value: '新しい有料 API' },
    });
    fireEvent.change(screen.getByPlaceholderText('3'), {
      target: { value: '500' },
    });
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'USDC (Base) でも販売する — x402 Bazaar に掲載' }),
    );
    fireEvent.change(screen.getByPlaceholderText('0.005'), { target: { value: '0.01' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /正当な権利/ }));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    expect(
      await screen.findByText(/dual-rail 版スニペット（x402Gate）に貼り替えて/),
    ).toBeInTheDocument();
  });

  it('USDC 面なしの登録では貼り替えリマインダーを出さない', async () => {
    state.connected = true;
    state.address = '0x2222222222222222222222222222222222222222';
    state.signedIn = true;
    installRoutingFetch([]);
    renderView();
    fireEvent.change(await screen.findByPlaceholderText('https://api.example.jp/paid/weather'), {
      target: { value: 'https://api.example.jp/paid/new' },
    });
    fireEvent.change(screen.getByPlaceholderText('東京の 48 時間天気予報 (JSON)'), {
      target: { value: '新しい有料 API' },
    });
    fireEvent.change(screen.getByPlaceholderText('3'), {
      target: { value: '500' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /正当な権利/ }));
    fireEvent.click(screen.getByRole('button', { name: '登録する' }));
    expect(await screen.findByText('登録しました。')).toBeInTheDocument();
    expect(screen.queryByText(/貼り替えて/)).not.toBeInTheDocument();
  });
});

// 更新型商品の鮮度 (改善提案 #4・2026-09-01): server が渡す freshnessByPath に該当する
// 商品カードにだけ「最終イベント日・全 N 件・週次更新」を出す。
describe('X402DiscoveryView — Monitor の鮮度表示', () => {
  const MONITOR_URL = 'https://open-pay.jp/api/paid/usdc/jpyc/services';
  const OTHER_URL = 'https://open-pay.jp/api/paid/usdc/jpyc/supply';
  const usdcItems = [
    {
      resource: MONITOR_URL,
      title: 'JPYC Service Monitor',
      description: 'weekly change feed',
      priceUsd: '0.01',
      category: 'data' as const,
    },
    {
      resource: OTHER_URL,
      title: 'JPYC Supply by Chain',
      description: 'live supply',
      priceUsd: '0.002',
      category: 'data' as const,
    },
  ];

  function renderWithFreshness(freshnessByPath?: Record<string, { latestEventDate: string; totalEvents: number }>) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return renderWithIntl(
      <QueryClientProvider client={qc}>
        <X402DiscoveryView
          maxResourcesPerMerchant={MAX_RESOURCES_PER_MERCHANT}
          usdcItems={usdcItems}
          freshnessByPath={freshnessByPath}
        />
      </QueryClientProvider>,
    );
  }

  it('該当商品にだけ最終イベント日と件数が出る (他商品・JPYC 出品には出ない)', async () => {
    renderWithFreshness({
      '/api/paid/usdc/jpyc/services': { latestEventDate: '2026-08-27', totalEvents: 11 },
    });
    await waitFor(() => expect(screen.getByText('JPYC Service Monitor')).toBeInTheDocument());
    const line = screen.getByText('週次更新・最新 2026-08-27・11 件');
    expect(line).toBeInTheDocument();
    // 同じ文言が他カードに漏れていない (1 箇所のみ)。
    expect(screen.getAllByText(/週次更新・最新/)).toHaveLength(1);
    expect(line.closest('li')).toHaveTextContent('JPYC Service Monitor');
  });

  it('freshnessByPath 省略時 (flag OFF 等) は何も出ない', async () => {
    renderWithFreshness(undefined);
    await waitFor(() => expect(screen.getByText('JPYC Service Monitor')).toBeInTheDocument());
    expect(screen.queryByText(/週次更新・最新/)).toBeNull();
  });
});

describe('X402DiscoveryView readable cards', () => {
  function catalog(items: unknown[]) {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items }),
    })) as unknown as typeof fetch;
    renderView();
  }

  it('renders title as the heading and description as a separate clamped body', async () => {
    catalog([{ ...ITEM, title: 'Translation API' }]);
    const heading = await screen.findByText('Translation API');
    const body = screen.getByText(ITEM.description);
    expect(heading).toHaveClass('text-[15px]', 'font-bold', 'line-clamp-3');
    expect(body).toHaveClass('text-[13px]', 'text-slate-600', 'line-clamp-2');
    // 見出し行 (名前 + 価格) の直後が本文。
    expect(heading.parentElement!.nextElementSibling).toBe(body);
    expect(screen.getByRole('button', { name: '詳しく' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('expands and collapses trigger and license (in details) independently per card; Docs stays visible', async () => {
    const description = 'Long description '.repeat(10);
    const trigger = 'When you need translated data '.repeat(6);
    catalog([
      { ...ITEM, title: 'Translation API', description, trigger, license: 'Attribution required.', docsUrl: 'https://example.jp/docs' },
      { ...ITEM, resource: `${ITEM.resource}/other`, description: 'Another API', license: 'Other license' },
    ]);
    const card = (await screen.findByText('Translation API')).closest('li')!;
    const more = within(card).getByRole('button', { name: '詳しく' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(within(card).queryByText('利用条件: Attribution required.')).not.toBeInTheDocument();
    expect(within(card).queryByText(trigger.trim())).not.toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Docs' })).toBeInTheDocument();
    expect(within(card).getByText(description.trim())).toHaveClass('line-clamp-2');
    fireEvent.click(more);
    expect(within(card).getByRole('button', { name: '閉じる' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(card).getByText(description.trim())).not.toHaveClass('line-clamp-2');
    expect(within(card).getByText(trigger.trim())).toBeInTheDocument();
    expect(within(card).getByText('利用条件: Attribution required.')).toBeInTheDocument();
    expect(screen.queryByText('利用条件: Other license')).not.toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: '閉じる' }));
    expect(within(card).getByText(description.trim())).toHaveClass('line-clamp-2');
    expect(within(card).queryByText('利用条件: Attribution required.')).not.toBeInTheDocument();
    expect(within(card).queryByText(trigger.trim())).not.toBeInTheDocument();
  });

  it.each([true, false])('avoids duplicate resource key warnings (payTo present: %s)', async (withPayTo) => {
    const errors = vi.spyOn(console, 'error');
    catalog(['Seller one', 'Seller two'].map((title, index) => ({
      ...ITEM,
      title,
      license: title,
      accepts: withPayTo ? [{ ...ITEM.accepts[0], payTo: `0x${String(index + 1).repeat(40)}` }] : [],
    })));
    const first = (await screen.findByText('Seller one')).closest('li')!;
    const second = screen.getByText('Seller two').closest('li')!;
    fireEvent.click(within(first).getByRole('button', { name: '詳しく' }));
    expect(within(first).getByRole('button', { name: '閉じる' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(second).getByRole('button', { name: '詳しく' })).toHaveAttribute('aria-expanded', 'false');
    expect(errors.mock.calls.filter((args) => /same key|unique.*key/i.test(args.join(' ')))).toEqual([]);
  });

  it('keeps a long trigger out of the card face (it lives in details)', async () => {
    const trigger = 'Trigger '.repeat(18).trim();
    catalog([{ ...ITEM, trigger }]);
    const card = (await screen.findByText(ITEM.description)).closest('li')!;
    expect(within(card).queryByText(trigger)).not.toBeInTheDocument();
    openDetails(card);
    expect(within(card).getByText(trigger)).toBeInTheDocument();
  });
});


it.each([['Tokyo Weather API', 60], ['When an agent needs hourly Tokyo weather for the next 48 hours.', 200]])('optional group opens with %s alone', async (placeholder, maxLength) => {
  renderAsOwner([]);
  const input = await screen.findByPlaceholderText(placeholder);
  const details = input.closest('details')!;
  expect(details).not.toHaveAttribute('open');
  expect(input).toHaveAttribute('maxLength', String(maxLength));
  fireEvent.change(input, { target: { value: 'Weather' } });
  expect(details).toHaveAttribute('open');
});

describe('X402DiscoveryView catalog paging', () => {
  function catalog(items: unknown[]) {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items }),
    })) as unknown as typeof fetch;
    renderView();
  }
  const many = Array.from({ length: 10 }, (_, i) => ({
    ...ITEM,
    resource: `${ITEM.resource}/${i}`,
    title: `Item ${i}`,
    category: i < 9 ? 'api' : 'data',
  }));

  it('shows 8 cards first and reveals the rest with the show-more button', async () => {
    catalog(many);
    await screen.findByText('Item 0');
    expect(screen.getByText('Item 7')).toBeInTheDocument();
    expect(screen.queryByText('Item 8')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'さらに 2 件を表示' }));
    expect(screen.getByText('Item 9')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /さらに/ })).not.toBeInTheDocument();
  });

  it('resets the limit when the search changes', async () => {
    catalog(many);
    await screen.findByText('Item 0');
    fireEvent.click(screen.getByRole('button', { name: 'さらに 2 件を表示' }));
    expect(screen.getByText('Item 9')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('名前・説明・URL で検索'), { target: { value: 'item' } });
    expect(screen.getByText('Item 7')).toBeInTheDocument();
    expect(screen.queryByText('Item 8')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'さらに 2 件を表示' })).toBeInTheDocument();
  });
});

describe('X402DiscoveryView 公式商品の双子 (JPYC 面 + USDC 面を 1 枚に)', () => {
  const JPYC_URL = 'https://open-pay.jp/api/paid/stores';
  const USDC_URL = 'https://open-pay.jp/api/paid/usdc/stores';
  const JPYC_TWIN = {
    resource: JPYC_URL,
    title: 'JPYC Stores',
    description: 'Sourced list of venues that accept JPYC.',
    category: 'data',
    priceJpyc: '1',
    official: true,
    accepts: [{ extra: { openpay: { feeValue: (10n ** 18n).toString() } } }],
  };
  const USDC_TWIN = {
    resource: USDC_URL,
    title: 'Stores (USDC edition)',
    description: 'Same list, paid in USDC.',
    priceUsd: '0.002',
    category: 'data' as const,
    jpycTwinPath: '/api/paid/stores',
  };
  const USDC_ONLY = {
    resource: 'https://open-pay.jp/api/paid/usdc/jpyc/supply',
    title: 'JPYC Supply by Chain',
    description: 'live supply',
    priceUsd: '0.002',
    category: 'data' as const,
  };
  function catalogFetch(items: unknown[]) {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ items }) })) as unknown as typeof fetch;
  }
  const writeText = vi.fn();
  beforeEach(() => {
    writeText.mockReset();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  it('同じ公式商品の JPYC 面と USDC 面は 1 枚になり、すべて / JPYC / USDC の件数が重複なく数えられる', async () => {
    catalogFetch([JPYC_TWIN, ITEM]);
    renderView({ usdcItems: [USDC_TWIN, USDC_ONLY] });
    await screen.findByText('JPYC Stores');
    // 双子 1 + 第三者 1 + USDC だけの 1 = 3 枚 (双子の USDC 面は別カードにならない)。
    expect(catalogCards()).toHaveLength(3);
    expect(screen.queryByText('Stores (USDC edition)')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'すべて 3' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'JPYC 2' })).toBeInTheDocument();
    // USDC = 双子 (USDC でも買える) + USDC だけの商品。
    expect(screen.getByRole('button', { name: 'USDC 2' })).toBeInTheDocument();
    const card = screen.getByText('JPYC Stores').closest('li')!;
    expect(within(card).getByText('公式')).toBeInTheDocument();
    expect(within(card).getByText('2 JPYC')).toBeInTheDocument();
    expect(within(card).getByText('1 + 手数料 1')).toBeInTheDocument();
    expect(within(card).getByText('または 0.002 USDC')).toBeInTheDocument();
    expect(within(card).getByText('上乗せなし')).toBeInTheDocument();
  });

  it('USDC の絞り込みにも検索 (USDC 側の名前・path) にも双子が当たり、第三者の JPYC 出品は外れる', async () => {
    catalogFetch([JPYC_TWIN, ITEM]);
    renderView({ usdcItems: [USDC_TWIN, USDC_ONLY] });
    await screen.findByText('JPYC Stores');
    fireEvent.click(screen.getByRole('button', { name: 'USDC 2' }));
    expect(screen.getByText('JPYC Stores')).toBeInTheDocument();
    expect(screen.getByText('JPYC Supply by Chain')).toBeInTheDocument();
    expect(screen.queryByText(ITEM.description)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'すべて 3' }));
    const search = screen.getByPlaceholderText('名前・説明・URL で検索');
    fireEvent.change(search, { target: { value: 'usdc edition' } });
    expect(catalogCards()).toHaveLength(1);
    expect(screen.getByText('JPYC Stores')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '/usdc/stores' } });
    expect(catalogCards()).toHaveLength(1);
    expect(screen.getByText('JPYC Stores')).toBeInTheDocument();
  });

  it('USDC で絞ると価格は USDC が主役・コピーするのも USDC 面の URL', async () => {
    catalogFetch([JPYC_TWIN, ITEM]);
    renderView({ usdcItems: [USDC_TWIN, USDC_ONLY] });
    await screen.findByText('JPYC Stores');
    const jpycCard = screen.getByText('JPYC Stores').closest('li')!;
    fireEvent.click(within(jpycCard).getAllByRole('button', { name: /^コピー open-pay\.jp/ })[0]);
    expect(writeText).toHaveBeenLastCalledWith(JPYC_URL);
    await waitFor(() =>
      expect(within(jpycCard).getAllByRole('button', { name: /^コピーしました/ })).toHaveLength(1),
    );

    fireEvent.click(screen.getByRole('button', { name: 'USDC 2' }));
    const card = screen.getByText('JPYC Stores').closest('li')!;
    // コピー先が USDC 面に変わったら、JPYC 面の「コピーしました」を持ち越さない (Codex P2)。
    expect(within(card).queryByRole('button', { name: /^コピーしました/ })).not.toBeInTheDocument();
    expect(within(card).getByText('0.002 USDC')).toHaveClass('font-bold');
    expect(within(card).getByText('または 2 JPYC')).toBeInTheDocument();
    expect(within(card).getByText('1 + 手数料 1')).toBeInTheDocument();
    fireEvent.click(within(card).getAllByRole('button', { name: /^コピー open-pay\.jp/ })[0]);
    expect(writeText).toHaveBeenLastCalledWith(USDC_URL);
  });

  it('「詳しく」には通貨ごとの URL を別々にコピーできるチップが並ぶ (全 URL のリンクは出さない)', async () => {
    catalogFetch([JPYC_TWIN]);
    renderView({ usdcItems: [USDC_TWIN] });
    const card = (await screen.findByText('JPYC Stores')).closest('li')!;
    openDetails(card);
    const details = within(card).getByRole('list');
    expect(within(details).getByText('JPYC · Polygon')).toBeInTheDocument();
    expect(within(details).getByText('USDC · Base')).toBeInTheDocument();
    expect(within(card).queryByRole('link', { name: JPYC_URL })).not.toBeInTheDocument();
    const chips = within(details).getAllByRole('button');
    expect(chips).toHaveLength(2);
    fireEvent.click(chips[0]);
    expect(writeText).toHaveBeenLastCalledWith(JPYC_URL);
    fireEvent.click(chips[1]);
    expect(writeText).toHaveBeenLastCalledWith(USDC_URL);
  });

  it('JPYC 面が無い (取得できない / 非表示) ときは USDC 面を 1 枚だけ単独で出す', async () => {
    catalogFetch([]);
    renderView({ usdcItems: [USDC_TWIN] });
    expect(await screen.findByText('Stores (USDC edition)')).toBeInTheDocument();
    expect(catalogCards()).toHaveLength(1);
    const card = screen.getByText('Stores (USDC edition)').closest('li')!;
    expect(within(card).getByText('0.002 USDC')).toBeInTheDocument();
    expect(within(card).getByText('上乗せなし')).toBeInTheDocument();
    // JPYC 出品が無いので通貨の切り替えは出ない。
    expect(screen.queryByRole('button', { name: /^すべて/ })).not.toBeInTheDocument();
  });

  it('双子の対応は official な JPYC 面にだけ効く (第三者が同じ path を登録しても畳まない)', async () => {
    catalogFetch([{ ...JPYC_TWIN, official: undefined, title: 'Impostor Stores' }]);
    renderView({ usdcItems: [USDC_TWIN] });
    await screen.findByText('Impostor Stores');
    expect(catalogCards()).toHaveLength(2);
    expect(screen.getByText('Stores (USDC edition)')).toBeInTheDocument();
  });
});

describe('X402DiscoveryView 公式商品の日本語の要約', () => {
  const STORES = {
    ...ITEM,
    resource: 'https://open-pay.jp/api/paid/stores',
    title: 'JPYC Stores',
    description: 'Sourced list of venues that accept JPYC.',
    official: true,
  };
  const SUMMARY = FIRST_PARTY_SUMMARY_JA['/api/paid/stores'];

  it('ja: 公式商品は日本語の要約を出し、原文の description は出さない', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ items: [STORES] }) })) as unknown as typeof fetch;
    renderView();
    expect(await screen.findByText(SUMMARY)).toBeInTheDocument();
    expect(screen.queryByText(STORES.description)).not.toBeInTheDocument();
  });

  it('en: 原文のまま (要約に差し替えない)', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ items: [STORES] }) })) as unknown as typeof fetch;
    renderView({}, 'en');
    expect(await screen.findByText(STORES.description)).toBeInTheDocument();
    expect(screen.queryByText(SUMMARY)).not.toBeInTheDocument();
  });

  it('第三者 (official でない) の出品は同じ path でも差し替えない', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [{ ...STORES, official: undefined, title: 'Other Stores' }] }),
    })) as unknown as typeof fetch;
    renderView();
    expect(await screen.findByText(STORES.description)).toBeInTheDocument();
    expect(screen.queryByText(SUMMARY)).not.toBeInTheDocument();
  });

  it('日本語の要約の語でも検索で見つかる (原文には無い語)', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ items: [STORES, ITEM] }) })) as unknown as typeof fetch;
    renderView();
    await screen.findByText(SUMMARY);
    fireEvent.change(screen.getByPlaceholderText('名前・説明・URL で検索'), { target: { value: '取引所' } });
    expect(screen.getByText(SUMMARY)).toBeInTheDocument();
    expect(screen.queryByText(ITEM.description)).not.toBeInTheDocument();
  });

  it('USDC 単独の公式商品にも日本語の要約を出す', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ items: [] }) })) as unknown as typeof fetch;
    renderView({
      usdcItems: [
        { resource: 'https://open-pay.jp/api/paid/usdc/jpyc/supply', title: 'Supply', description: 'live supply', priceUsd: '0.002', category: 'data' },
      ],
    });
    expect(await screen.findByText(FIRST_PARTY_SUMMARY_JA['/api/paid/usdc/jpyc/supply'])).toBeInTheDocument();
    expect(screen.queryByText('live supply')).not.toBeInTheDocument();
  });
});

describe('X402DiscoveryView 該当なしと「条件をクリア」', () => {
  it('検索語と通貨の絞り込みを 1 回で戻す', async () => {
    const dual = { ...ITEM, resource: 'https://api.example.jp/paid/dual', description: 'Dual API', usdc: { priceUsd: '0.02' } };
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ items: [ITEM, dual] }) })) as unknown as typeof fetch;
    renderView();
    await screen.findByText('Dual API');
    fireEvent.click(screen.getByRole('button', { name: 'USDC 1' }));
    const search = screen.getByPlaceholderText('名前・説明・URL で検索');
    fireEvent.change(search, { target: { value: 'translate' } });
    expect(screen.getByText('該当するリソースがありません')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '条件をクリア' }));
    expect(search).toHaveValue('');
    expect(screen.getByRole('button', { name: 'すべて 2' })).toHaveAttribute('aria-pressed', 'true');
    expect(catalogCards()).toHaveLength(2);
    expect(screen.queryByText('該当するリソースがありません')).not.toBeInTheDocument();
  });
});
