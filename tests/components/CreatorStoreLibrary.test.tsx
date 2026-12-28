import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import { CreatorStoreLibrary } from '@/components/CreatorStoreLibrary';

const ADDRESS = '0x1234567890123456789012345678901234567890';
const state = vi.hoisted(() => ({
  refreshSession: vi.fn(),
  sessionAddress: '0x1234567890123456789012345678901234567890' as
    | string
    | null,
  isSignedIn: true,
  licenseEnabled: false,
  deliveryEnabled: false,
  mismatch: false,
  signInLastKnown: 'settled' as 'settled' | 'resolving' | 'failed',
}));

vi.mock('@/lib/env', () => ({
  env: { enableCreatorStoreUi: true, networkEnv: 'mainnet', get enableStoreDeliveryTicketUi() { return state.deliveryEnabled; }, get enableLicenseNftUi() { return state.licenseEnabled; } },
}));

vi.mock('@/hooks/useStoreCacheScope', () => ({
  // scope hook は wagmi/QueryClient に依存するため component テストでは no-op (専用テストで検証)
  useStoreCacheScope: () => {},
}));

vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: state.isSignedIn,
    mismatch: state.mismatch,
    signInLastKnown: state.signInLastKnown,
    signInCheck: state.signInLastKnown,
    sessionAddress: state.sessionAddress,
    refreshSession: state.refreshSession,
  }),
}));

// 接続 → 署名の中身は SignInGate.test.tsx が見る。ここでは渡す文だけを見る。
vi.mock('@/components/SignInGate', () => ({
  SignInGate: ({ statement, cta, prompt, errorText }: { statement: string; cta: string; prompt?: string; errorText?: string }) => (
    <div data-testid="gate" data-statement={statement} data-error={errorText}><p>{prompt}</p><button type="button">{cta}</button></div>
  ),
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 行のボタン (名前は「開く 題」の形)。 */
const rowButton = (action: '開く' | '閉じる' | '詳細', title: string) => screen.getByRole('button', { name: `${action} ${title}` });

function renderLibrary(queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
}), source: 'purchases' | 'holders' = 'purchases') {
  return {
    queryClient,
    ...renderWithIntl(
      <QueryClientProvider client={queryClient}>
        <CreatorStoreLibrary source={source} />
      </QueryClientProvider>,
    ),
  };
}

describe('CreatorStoreLibrary', () => {
  beforeEach(() => {
    state.sessionAddress = ADDRESS;
    state.licenseEnabled = false;
    state.isSignedIn = true;
    vi.restoreAllMocks();
  });

  it('sessionAddress を含む query で一覧を読み、content API の ready 内容を表示する', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url === '/api/store/library') {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            items: [
              {
                resourceId: 'h_product-a',
                title: '購入済みプロンプト',
                desc: '説明',
                emoji: '🧭',
                priceJpyc: '300',
                contentKind: 'text',
                label: 'prompt',
                purchasedAt: 1_750_000_000_000,
                contentRevision: 2,
                payment: {
                  version: 1,
                  rail: 'usdc',
                  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
                  assetSymbol: 'USDC',
                  chainId: 8453,
                  paidAtomic: '2000000',
                  priceJpyc: '300',
                  quote: {
                    rateScaled: '150000000',
                    rateFetchedAt: 1_749_999_900_000,
                    fxQuoteExpiresAt: 1_750_000_080_000,
                    rounding: 'ceil',
                  },
                },
                revisions: [
                  {
                    title: '購入済みプロンプト',
                    desc: '説明',
                    emoji: '🧭',
                    priceJpyc: '300',
                    contentKind: 'text',
                    label: 'prompt',
                    purchasedAt: 1_750_000_000_000,
                    contentRevision: 2,
                    payment: {
                      version: 1,
                      rail: 'usdc',
                      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
                      assetSymbol: 'USDC',
                      chainId: 8453,
                      paidAtomic: '2000000',
                      priceJpyc: '300',
                      quote: {
                        rateScaled: '150000000',
                        rateFetchedAt: 1_749_999_900_000,
                        fxQuoteExpiresAt: 1_750_000_080_000,
                        rounding: 'ceil',
                      },
                    },
                  },
                  {
                    title: '購入済みプロンプト旧版',
                    priceJpyc: '250',
                    contentKind: 'text',
                    label: 'prompt',
                    purchasedAt: 1_740_000_000_000,
                    contentRevision: 1,
                  },
                ],
              },
            ],
            nextCursor: null,
          }),
        );
      }
      if (url === '/api/store/content/h_product-a?revision=1') {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            state: 'ready',
            resourceId: 'h_product-a',
            title: '購入済みプロンプト旧版',
            contentRevision: 1,
            intentSalt: `0x${'a'.repeat(64)}`,
            purchasedAt: 1_700_000_000_000,
            txHash: `0x${'ab'.repeat(32)}`,
            kind: 'text',
            value: '購入時 revision の本文',
          }),
        );
      }
      return Promise.resolve(jsonResponse({ ok: false, error: 'not_found' }, 404));
    });
    const { queryClient } = renderLibrary();

    expect(await screen.findByText('購入済みプロンプト')).toBeInTheDocument();
    expect(
      queryClient.getQueryState(['store', 'library', ADDRESS]),
    ).toBeDefined();
    // 閉じている行は題・種別・購入日だけ。版の切り替えも支払いの記録も出さない。
    expect(screen.queryByText(/USDC/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'バージョン 1' })).toBeNull();

    fireEvent.click(rowButton('開く', '購入済みプロンプト'));
    expect(rowButton('閉じる', '購入済みプロンプト')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'バージョン 2' })).toHaveAttribute('aria-pressed', 'true');
    // USDC の支払いの記録 (価格・支払額・支払い方法・レート・期限・端数処理) は、畳んだ「購入の詳細」に残る。
    const details = screen.getByText('購入の詳細').closest('details')!;
    expect(details).not.toHaveAttribute('open');
    for (const value of ['300 JPYC', '2 USDC', 'USDC · Base (8453)', '1 USDC = 150 JPYC', 'USDC 最小単位で切り上げ']) expect(within(details).getByText(value)).toBeInTheDocument();
    for (const label of ['購入日時', 'レート取得', '見積もり期限']) expect(within(details).getByText(label)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'バージョン 1' }));
    expect(await screen.findByText('購入時 revision の本文')).toBeInTheDocument();
    // 記録も選んだ版のものに替わる。
    expect(within(details).getByText('250 JPYC')).toBeInTheDocument();
    expect(within(details).queryByText('2 USDC')).toBeNull();
    // 来歴の明示 (2026-08-01 裁定): 誰宛の提供かをウォレット短縮表示で示す。
    expect(
      screen.getByText('ウォレット 0x1234…7890 宛に提供'),
    ).toBeInTheDocument();
    // 来歴は折りたたみの外 (2026-08-01 裁定)。
    expect(screen.getByText(/購入ID 0xaaaaaaaa/).closest('details')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/store/content/h_product-a?revision=1',
      {
        cache: 'no-store',
        headers: { 'x-openpay-wallet': ADDRESS },
        signal: expect.any(AbortSignal),
      },
    );
    expect(
      queryClient.getQueryState([
        'store',
        'content',
        ADDRESS,
        'h_product-a',
        1,
        2,
      ]),
    ).toBeDefined();
  });

  it('安定 cursor をそのまま次ページへ渡し、提供終了 state を明示する', async () => {
    const cursor = '1750000000000:h_product-a';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url === '/api/store/library') {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            items: [
              {
                resourceId: 'h_product-a',
                title: '商品 A',
                priceJpyc: '100',
                contentKind: 'url',
                label: 'download',
                purchasedAt: 1_750_000_000_000,
                contentRevision: 1,
                revisions: [
                  {
                    title: '商品 A',
                    priceJpyc: '100',
                    contentKind: 'url',
                    label: 'download',
                    purchasedAt: 1_750_000_000_000,
                    contentRevision: 1,
                  },
                ],
              },
            ],
            nextCursor: cursor,
          }),
        );
      }
      if (
        url ===
        `/api/store/library?cursor=${encodeURIComponent(cursor)}`
      ) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            items: [
              {
                resourceId: 'h_product-b',
                title: '商品 B',
                priceJpyc: '200',
                contentKind: 'text',
                label: 'pdf',
                purchasedAt: 1_740_000_000_000,
                contentRevision: 3,
                revisions: [
                  {
                    title: '商品 B',
                    priceJpyc: '200',
                    contentKind: 'text',
                    label: 'pdf',
                    purchasedAt: 1_740_000_000_000,
                    contentRevision: 3,
                  },
                ],
              },
            ],
            nextCursor: null,
          }),
        );
      }
      if (url === '/api/store/content/h_product-b?revision=3') {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            state: 'provided-ended',
            resourceId: 'h_product-b',
            title: '商品 B',
            contentRevision: 3,
            intentSalt: `0x${'b'.repeat(64)}`,
          }),
        );
      }
      return Promise.resolve(jsonResponse({ ok: false, error: 'not_found' }, 404));
    });
    renderLibrary();

    expect(await screen.findByText('商品 A')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }));
    expect(await screen.findByText('商品 B')).toBeInTheDocument();
    fireEvent.click(rowButton('開く', '商品 B'));
    expect(await screen.findByText('提供終了')).toBeInTheDocument();
    expect(
      screen.getByText('購入の記録は残りますが、内容の提供は終わりました。'),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`/api/store/library?cursor=${encodeURIComponent(cursor)}`, { cache: 'no-store', headers: { 'x-openpay-wallet': ADDRESS } });
  });
});


describe('license library', () => {
  beforeEach(() => { vi.restoreAllMocks(); state.licenseEnabled = true; state.sessionAddress = ADDRESS; state.isSignedIn = true; });
  const revision = { title: 'Purchased license', priceJpyc: '1000', contentKind: 'text', label: 'api', purchasedAt: 1_750_000_000_000, contentRevision: 1 };
  const tx = `0x${'ab'.repeat(32)}`;
  const heldItem = { resourceId: 'h_held', title: 'Incoming license', license: { supply: 10, transferable: true, termsUrl: 'https://example.com/terms', termsVersion: '1', tokenChainId: 80002 }, nft: { status: 'minted', mintTxHash: tx }, entitled: true, basis: 'holder', state: 'ready', contentRevision: 1 };
  it('source=holders で受取セクションを先頭へ表示する', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).includes('source=holders')
      ? jsonResponse({ ok: true, items: [heldItem], nextCursor: null })
      : jsonResponse({ ok: true, items: [{ ...revision, resourceId: 'h_purchase', revisions: [revision] }], nextCursor: null }));
    renderLibrary(undefined, 'holders');
    await screen.findByText('Purchased license');
    const received = await screen.findByText('Incoming license');
    expect(received.compareDocumentPosition(screen.getByText('Purchased license')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it('両方あるときは、購入の欄から受け取りの欄へのリンクを出す', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).includes('source=holders')
      ? jsonResponse({ ok: true, items: [heldItem], nextCursor: null })
      : jsonResponse({ ok: true, items: [{ ...revision, resourceId: 'h_purchase', revisions: [revision] }], nextCursor: null }));
    renderLibrary();
    expect(await screen.findByRole('link', { name: '受け取ったライセンスを見る' })).toHaveAttribute('href', '/ja/store/library?source=holders#creator-store-received-heading');
  });
  it('受け取りだけの人には、購入が無いことを先に言わない', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => jsonResponse({ ok: true, items: String(url).includes('source=holders') ? [heldItem] : [], nextCursor: null }));
    renderLibrary();
    await screen.findByText('Incoming license');
    expect(screen.queryByText('購入した商品はまだありません')).toBeNull();
  });
  it('自分で買って使えるライセンスは、受け取りの欄に二重に出さない。購入の行で使えないなら受け取りに残す', async () => {
    const bought = { ...revision, title: 'Same license', resourceId: 'h_held', revisions: [revision], productKind: 'license', nft: { status: 'minted' }, basis: 'holder' };
    const serve = (entitled: boolean | null) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => jsonResponse({ ok: true, items: String(url).includes('source=holders') ? [heldItem] : [{ ...bought, entitled }], nextCursor: null }));
    serve(true);
    const view = renderLibrary();
    await screen.findByText('Same license');
    await waitFor(() => expect(view.queryClient.getQueryState(['store', 'library-holders', ADDRESS])?.status).toBe('success'));
    expect(screen.queryByText('Incoming license')).toBeNull();
    view.unmount();
    serve(null);
    renderLibrary();
    expect(await screen.findByText('Incoming license')).toBeInTheDocument();
  });
  const licenseItem = (extra: object) => ({ ...revision, resourceId: 'h_purchase', revisions: [revision], productKind: 'license', tokenChainId: 137, ...extra });
  const serveLicense = (extra: object, content: () => Response = () => jsonResponse({ ok: false }, 404)) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const path = String(url);
    if (path.startsWith('/api/store/content/')) return content();
    return jsonResponse({ ok: true, items: path.includes('source=holders') ? [] : [licenseItem(extra)], nextCursor: null });
  });
  it.each([
    ['pending', true, 'purchase', '発行待ち', 'NFT 発行待ち'], ['minted', true, 'purchase', '発行済み', null], ['needs_repair', true, 'purchase', '修復中', 'NFT 修復中'],
    // 譲渡不可は、NFT の状態を読めなくても購入記録で使える。行では不安にさせず、詳細にだけ出す。
    ['unknown', true, 'purchase', '確認できませんでした', null],
    ['minted', false, 'holder', '譲渡済み', '譲渡済み'], ['unknown', null, null, '確認できませんでした', '確認できません'],
  ] as const)('購入したライセンス %s/%s は %s 根拠で表示し、使えないときは内容を読みに行かない', async (status, entitled, basis, label, short) => {
    const fetchMock = serveLicense({ nft: { status, mintTxHash: tx }, entitled, basis });
    renderLibrary();
    await screen.findByText('Purchased license');
    if (short) expect(screen.getByText(short)).toBeInTheDocument();
    else expect(screen.queryByText(/NFT|確認できません/)).toBeNull();
    fireEvent.click(rowButton(entitled === true ? '開く' : '詳細', 'Purchased license'));
    expect(screen.getByText(`NFT 状態: ${label}`)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/store/content/'))).toBe(entitled === true);
    if (entitled === false) expect(screen.getByText(/譲渡または焼却されたため/)).toBeInTheDocument();
    if (entitled === null) {
      expect(screen.queryByText(/権利は購入記録で有効です/)).toBeNull();
      const before = fetchMock.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'もう一度確認' }));
      await waitFor(() => expect(fetchMock.mock.calls.length).toBe(before + 1));
      expect(String(fetchMock.mock.calls.at(-1)![0])).toBe('/api/store/library');
    }
    if (status === 'minted' && entitled === true) expect(screen.getByRole('link', { name: '発行トランザクションを見る' })).toHaveAttribute('href', `https://polygonscan.com/tx/${tx}`);
  });
  it.each([
    // 404 は理由を 1 つに決められないので、譲渡したと言わない。
    [404, 'not_found', 'このライセンスの内容は、いま開けません。'], [503, 'license_rights_unknown', /ライセンスの状態を確認できませんでした/], [503, 'storage_unavailable', /内容を開けませんでした/],
  ] as const)('ライセンスの内容が %s %s のとき、理由に合う文を出す', async (status, error, text) => {
    serveLicense({ nft: { status: 'minted' }, entitled: true, basis: 'holder' }, () => jsonResponse({ ok: false, error }, status));
    renderLibrary();
    await screen.findByText('Purchased license');
    fireEvent.click(rowButton('開く', 'Purchased license'));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/譲渡または焼却/)).toBeNull();
    expect(screen.getByRole('button', { name: '再試行' })).toBeEnabled();
  });
  it('受取は独立の cursor で読み込み、購入履歴を作らず案内を取得する', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = String(url);
      if (path === '/api/store/library?source=holders') return jsonResponse({ ok: true, items: [], nextCursor: 'h_cursor' });
      if (path === '/api/store/library?source=holders&cursor=h_cursor') return jsonResponse({ ok: true, items: [heldItem], nextCursor: null });
      if (path === '/api/store/content/h_held?revision=1') return jsonResponse({ ok: true, state: 'ready', productKind: 'license', basis: 'holder', title: heldItem.title, resourceId: 'h_held', contentRevision: 1, kind: 'text', value: 'Received instructions' });
      return jsonResponse({ ok: true, items: [], nextCursor: null });
    });
    const { queryClient } = renderLibrary();
    // 持っていなくても server は「続き」を返すので、欄は出さず 1 行だけ。
    const search = await screen.findByRole('button', { name: '受け取ったライセンスを探す' });
    expect(screen.queryByRole('heading', { name: '受け取ったライセンス' })).toBeNull();
    fireEvent.click(search);
    await screen.findByText('Incoming license');
    const section = screen.getByRole('heading', { name: '受け取ったライセンス' }).closest('section')!;
    fireEvent.click(rowButton('開く', 'Incoming license'));
    expect(fetchMock).toHaveBeenCalledWith('/api/store/library?source=holders&cursor=h_cursor', { cache: 'no-store', headers: { 'x-openpay-wallet': ADDRESS } });
    expect(within(section).queryByText(/購入日時/)).not.toBeInTheDocument();
    expect(within(section).getByRole('link', { name: '発行トランザクションを見る' })).toHaveAttribute('href', `https://amoy.polygonscan.com/tx/${tx}`);
    expect(queryClient.getQueryData(['store', 'library-holders', ADDRESS])).toBeDefined();
    await screen.findByText('Received instructions');
    expect(screen.getByText(/現在の NFT 保有に基づく提供です。このウォレットの購入記録ではありません。/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/store/content/h_held?revision=1', { cache: 'no-store', headers: { 'x-openpay-wallet': ADDRESS }, signal: expect.any(AbortSignal) });
  });
  it('一覧・受取一覧に画面の本人を添える。401 はやり直さず、画面の本人を取り直す', async () => {
    state.refreshSession.mockClear();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ ok: false, error: 'session_mismatch' }, 401));
    renderLibrary();
    await screen.findByText('受け取ったライセンスを確認できませんでした。', { exact: false });
    // やり直すなら 1 秒後。一覧が失敗の表示になる = やり直しが終わった後に数える。
    await screen.findByText('読み込めませんでした。', undefined, { timeout: 3_000 });
    expect(state.refreshSession).toHaveBeenCalledTimes(2);
    const init = { cache: 'no-store', headers: { 'x-openpay-wallet': ADDRESS } };
    expect(fetchMock.mock.calls).toHaveLength(2);
    expect(fetchMock.mock.calls).toEqual(expect.arrayContaining([
      ['/api/store/library', init],
      ['/api/store/library?source=holders', init],
    ]));
  });
  it('受け取ったライセンスには、購入の記録があるように言わない', async () => {
    let content: () => Response = () => jsonResponse({ ok: true, state: 'provided-ended', title: 'x', contentRevision: 1 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('/api/store/content/') ? content()
      : jsonResponse({ ok: true, items: String(url).includes('source=holders') ? [heldItem, { ...heldItem, resourceId: 'h_ended', title: 'Ended license', state: 'provided-ended' }] : [], nextCursor: null }));
    renderLibrary();
    await screen.findByText('Incoming license');
    fireEvent.click(rowButton('開く', 'Incoming license'));
    expect(await screen.findByText('内容の提供は終わりました。')).toBeInTheDocument();
    expect(screen.queryByText(/購入の記録/)).toBeNull();
    fireEvent.click(rowButton('詳細', 'Ended license'));
    expect(screen.getByText('内容の提供は終わりました。')).toBeInTheDocument();
    expect(screen.queryByText(/購入の記録/)).toBeNull();
    content = () => jsonResponse({ ok: false, error: 'not_found' }, 404);
    fireEvent.click(rowButton('開く', 'Incoming license'));
    expect(await screen.findByText('このライセンスの内容は、いま開けません。')).toBeInTheDocument();
    expect(screen.queryByText(/購入の記録/)).toBeNull();
  });
  it('source=holders でも、購入の一覧が届くまで受け取りの行を出さない (後から消えないように)', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bought = { ...revision, title: 'Same license', resourceId: 'h_held', revisions: [revision], productKind: 'license', nft: { status: 'minted' }, basis: 'holder', entitled: true };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('source=holders')) return jsonResponse({ ok: true, items: [heldItem], nextCursor: null });
      await gate;
      return jsonResponse({ ok: true, items: [bought], nextCursor: null });
    });
    const view = renderLibrary(undefined, 'holders');
    await waitFor(() => expect(view.queryClient.getQueryState(['store', 'library-holders', ADDRESS])?.status).toBe('success'));
    expect(screen.queryByText('Incoming license')).toBeNull();
    release();
    expect(await screen.findByText('Same license')).toBeInTheDocument();
    expect(screen.queryByText('Incoming license')).toBeNull();
  });
  it('続きの購入の一覧に同じライセンスがあれば、開いたまま購入の行へ移す', async () => {
    const bought = { ...revision, title: 'Same license', resourceId: 'h_held', revisions: [revision], productKind: 'license', nft: { status: 'minted' }, basis: 'holder', entitled: true };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = String(url);
      if (path.startsWith('/api/store/content/')) return jsonResponse({ ok: true, state: 'ready', title: 'x', contentRevision: 1, intentSalt: '0x1', kind: 'text', value: '案内' });
      if (path.includes('source=holders')) return jsonResponse({ ok: true, items: [heldItem], nextCursor: null });
      return jsonResponse(path.includes('cursor=') ? { ok: true, items: [bought], nextCursor: null } : { ok: true, items: [{ ...revision, resourceId: 'h_x', revisions: [revision] }], nextCursor: 'c' });
    });
    renderLibrary();
    await screen.findByText('Incoming license');
    fireEvent.click(rowButton('開く', 'Incoming license'));
    await screen.findByText('案内');
    fireEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }));
    await screen.findByText('Same license');
    expect(rowButton('閉じる', 'Same license')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('Incoming license')).toBeNull();
  });
  it('受け取りの初回の失敗をやり直す間も欄を残し、見つかったら focus を欄の見出しへ移す', async () => {
    let resolveHeld: (response: Response) => void = () => {};
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (!String(url).includes('source=holders')) return jsonResponse({ ok: true, items: [{ ...revision, resourceId: 'h_x', revisions: [revision] }], nextCursor: null });
      calls += 1;
      return calls === 1 ? jsonResponse({ ok: false, error: 'x' }, 503) : new Promise<Response>((resolve) => { resolveHeld = resolve; });
    });
    renderLibrary();
    const retry = await screen.findByRole('button', { name: '再試行' });
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByRole('button', { name: '確認中…' })).toBeDisabled();
    expect(screen.getByRole('heading', { name: '受け取ったライセンス' })).toBeInTheDocument();
    await waitFor(() => expect(calls).toBe(2));
    resolveHeld(jsonResponse({ ok: true, items: [heldItem], nextCursor: null }));
    await screen.findByText('Incoming license');
    await waitFor(() => expect(screen.getByRole('heading', { name: '受け取ったライセンス' })).toHaveFocus());
  });
  it('権利の再確認の間は、続きの読み込みを始められない (同じ query で、先の取得が捨てられる)', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('source=holders')) return jsonResponse({ ok: true, items: [], nextCursor: null });
      calls += 1;
      return calls === 1 ? jsonResponse({ ok: true, items: [licenseItem({ nft: { status: 'unknown' }, entitled: null, basis: null })], nextCursor: 'c' }) : new Promise<Response>(() => {});
    });
    renderLibrary();
    await screen.findByText('Purchased license');
    fireEvent.click(rowButton('詳細', 'Purchased license'));
    fireEvent.click(screen.getByRole('button', { name: 'もう一度確認' }));
    expect(await screen.findByRole('button', { name: '確認中…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'さらに読み込む' })).toBeDisabled();
  });
  it('受取 API の不明/障害を空や購入履歴のエラーに変えない', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).includes('source=holders')
      ? jsonResponse({ ok: false, error: 'license_rights_unknown' }, 503)
      : jsonResponse({ ok: true, items: [{ ...revision, resourceId: 'h_purchase', revisions: [revision] }], nextCursor: null }));
    renderLibrary();
    await screen.findByText('Purchased license');
    expect(await screen.findByRole('alert')).toHaveTextContent('受け取ったライセンスを確認できませんでした');
    expect(screen.queryByText('受け取ったライセンスはありません。')).not.toBeInTheDocument();
  });
  it('flag OFF は受取 API を呼ばず、license 表示も追加しない', async () => {
    state.licenseEnabled = false;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true, items: [], nextCursor: null }));
    renderLibrary();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('source=holders'))).toBe(false);
    expect(screen.queryByText('受け取ったライセンス')).not.toBeInTheDocument();
  });
  it('未サインインでは受取 API を呼ばない', () => {
    state.isSignedIn = false; state.sessionAddress = null;
    const fetchMock = vi.spyOn(globalThis, 'fetch'); renderLibrary();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText('受け取ったライセンス')).not.toBeInTheDocument();
  });
});


describe('protected delivery library navigation', () => {
  beforeEach(() => { state.isSignedIn = true; state.sessionAddress = ADDRESS; state.licenseEnabled = true; state.deliveryEnabled = true; vi.restoreAllMocks(); });
  const cases = (['digital', 'license', 'holder'] as const).flatMap((source) => [false, true].flatMap((enabled) => (['ready', 'provided-ended'] as const).map((contentState) => ({ source, enabled, contentState }))));
  it.each(cases)('$source $contentState flag=$enabled: only ready content exposes an ordinary issuance anchor', async ({ source, enabled, contentState }) => {
    state.deliveryEnabled = enabled;
    const href = '/api/store/delivery/h_delivery?revision=1';
    const revision = { title: 'Delivery item', priceJpyc: '1000', contentKind: 'text', label: 'download', purchasedAt: 1, contentRevision: 1 };
    const license = { productKind: 'license', nft: { status: 'minted' }, entitled: true, basis: source === 'holder' ? 'holder' : 'purchase', license: { supply: 1, transferable: true, termsUrl: 'https://example.com/terms', termsVersion: '1' } };
    const item = { ...revision, resourceId: 'h_delivery', revisions: [revision], ...(source !== 'digital' ? license : {}) };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = String(url);
      if (path.startsWith('/api/store/content/')) return jsonResponse({ ok: true, state: contentState, ...item, ...(source === 'holder' ? {} : { intentSalt: '0x1234' }), kind: 'url', value: 'https://example.com/instructions', delivery: { mode: 'ticket', href } });
      if (path.includes('source=holders')) return jsonResponse({ ok: true, items: source === 'holder' ? [{ ...item, state: 'ready' }] : [], nextCursor: null });
      return jsonResponse({ ok: true, items: source !== 'holder' ? [item] : [], nextCursor: null });
    });
    const { queryClient } = renderLibrary(undefined, source === 'holder' ? 'holders' : 'purchases');
    fireEvent.click(await screen.findByRole('button', { name: '開く Delivery item' }));
    if (contentState === 'ready') await screen.findByRole('link', { name: '新しいタブで開く' });
    else await screen.findByText('提供終了', { exact: true });
    const link = screen.queryByRole('link', { name: 'ダウンロード' });
    if (enabled && contentState === 'ready') {
      expect(link?.tagName).toBe('A'); expect(link).toHaveAttribute('href', href);
      expect(link).toHaveAttribute('target', '_blank'); expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(link).not.toHaveAttribute('data-prefetch');
      expect(screen.getByText('リンクは 60 秒で切れます。切れたら、もう一度押してください。')).toBeInTheDocument();
      fireEvent.mouseOver(link!); fireEvent.focus(link!);
    } else {
      expect(link).not.toBeInTheDocument();
      expect(screen.queryByText('リンクは 60 秒で切れます。切れたら、もう一度押してください。')).not.toBeInTheDocument();
    }
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/store/delivery/'))).toBe(false);
    expect(JSON.stringify(queryClient.getQueryCache().getAll().map((q) => q.state.data))).not.toContain('ticket=');
  });
});

// 2026-12 の監査 R2-L-07: 選んだ内容は選んだときのウォレットのもの。ウォレットを替えてサインインし直したら、
// 前のウォレットの選択で content を読みに行かない (新しいウォレットは持っていないので 404 の枠が出る)。
describe('CreatorStoreLibrary: ウォレットを替えたときの選択', () => {
  const OTHER = '0x9999999999999999999999999999999999999999';
  const CONTENT_URL = '/api/store/content/h_product-a?revision=1';
  const item = {
    resourceId: 'h_product-a', title: '購入済みプロンプト', priceJpyc: '300', contentKind: 'text', label: 'prompt',
    purchasedAt: 1_750_000_000_000, contentRevision: 1,
    revisions: [{ title: '購入済みプロンプト', priceJpyc: '300', contentKind: 'text', label: 'prompt', purchasedAt: 1_750_000_000_000, contentRevision: 1 }],
  };
  // 持ち主 (ADDRESS) のセッションのときだけ内容を返す。ほかのウォレットには 404 (本物の route と同じ)。
  function mockFetch() {
    return vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url === '/api/store/library') return Promise.resolve(jsonResponse({ ok: true, items: [item], nextCursor: null }));
      if (url === CONTENT_URL && state.sessionAddress === ADDRESS) {
        return Promise.resolve(jsonResponse({
          ok: true, state: 'ready', resourceId: 'h_product-a', title: '購入済みプロンプト', contentRevision: 1,
          intentSalt: `0x${'a'.repeat(64)}`, purchasedAt: 1_700_000_000_000, txHash: `0x${'ab'.repeat(32)}`, kind: 'text', value: '持ち主の本文',
        }));
      }
      return Promise.resolve(jsonResponse({ ok: false, error: 'not_found' }, 404));
    });
  }
  const contentCalls = (fetchMock: ReturnType<typeof mockFetch>) => fetchMock.mock.calls.filter(([input]) => String(input) === CONTENT_URL).length;
  const tree = (queryClient: QueryClient) => (
    <QueryClientProvider client={queryClient}><CreatorStoreLibrary /></QueryClientProvider>
  );

  beforeEach(() => { vi.restoreAllMocks(); state.sessionAddress = ADDRESS; state.isSignedIn = true; state.licenseEnabled = false; state.deliveryEnabled = false; });

  it('ウォレットを替えてサインインし直すと、前の選択は消え、content を読みに行かず、取得失敗の枠を出さない', async () => {
    const fetchMock = mockFetch();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderWithIntl(tree(queryClient));
    fireEvent.click(await screen.findByRole('button', { name: '開く 購入済みプロンプト' }));
    expect(await screen.findByText('持ち主の本文')).toBeInTheDocument();
    expect(contentCalls(fetchMock)).toBe(1);

    // ウォレットを替えた: いったんサインアウトの欄になり、別のウォレットでサインインする。
    state.isSignedIn = false; state.sessionAddress = null;
    view.rerender(tree(queryClient));
    await waitFor(() => expect(screen.queryByText('持ち主の本文')).toBeNull());
    state.isSignedIn = true; state.sessionAddress = OTHER;
    view.rerender(tree(queryClient));

    expect(await screen.findByText('購入済みプロンプト')).toBeInTheDocument();
    await waitFor(() => expect(queryClient.getQueryState(['store', 'library', OTHER])?.status).toBe('success'));
    expect(contentCalls(fetchMock)).toBe(1); // 新しいウォレットでは読みに行っていない
    expect(screen.queryByText('内容を開けませんでした。')).toBeNull();
    expect(screen.queryByText('持ち主の本文')).toBeNull();

    // 新しいウォレットで選び直せば、そのウォレットで読みに行く (ここでは持っていないので失敗の枠)。
    fireEvent.click(screen.getByRole('button', { name: '開く 購入済みプロンプト' }));
    expect(await screen.findByText('内容を開けませんでした。')).toBeInTheDocument();
    expect(contentCalls(fetchMock)).toBe(2);
  });

  it('サインアウトを挟まずにウォレットが替わっても (セッションの差し替え)、前の選択で読みに行かない', async () => {
    const fetchMock = mockFetch();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderWithIntl(tree(queryClient));
    fireEvent.click(await screen.findByRole('button', { name: '開く 購入済みプロンプト' }));
    expect(await screen.findByText('持ち主の本文')).toBeInTheDocument();

    state.sessionAddress = OTHER;
    view.rerender(tree(queryClient));
    await waitFor(() => expect(queryClient.getQueryState(['store', 'library', OTHER])?.status).toBe('success'));
    expect(screen.queryByText('持ち主の本文')).toBeNull();
    expect(screen.queryByText('内容を開けませんでした。')).toBeNull();
    expect(contentCalls(fetchMock)).toBe(1);

    // 元のウォレットに戻ると、そのウォレットで選んでいた内容に戻る (選択は owner つきで残っている)。
    state.sessionAddress = ADDRESS;
    view.rerender(tree(queryClient));
    expect(await screen.findByText('持ち主の本文')).toBeInTheDocument();
  });

  it('同じウォレットのままなら、選択は残る (描き直しても内容を出したまま)', async () => {
    const fetchMock = mockFetch();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderWithIntl(tree(queryClient));
    fireEvent.click(await screen.findByRole('button', { name: '開く 購入済みプロンプト' }));
    expect(await screen.findByText('持ち主の本文')).toBeInTheDocument();
    view.rerender(tree(queryClient));
    expect(screen.getByText('持ち主の本文')).toBeInTheDocument();
    expect(contentCalls(fetchMock)).toBe(1);
  });
});

describe('CreatorStoreLibrary: サインイン前と一覧の状態', () => {
  const OTHER_ITEM = (id: string, title: string) => {
    const revision = { title, priceJpyc: '100', contentKind: 'url', label: 'pdf', purchasedAt: 1_750_000_000_000, contentRevision: 1 };
    return { ...revision, resourceId: id, revisions: [revision] };
  };
  const tree = (queryClient: QueryClient) => <QueryClientProvider client={queryClient}><CreatorStoreLibrary /></QueryClientProvider>;
  beforeEach(() => {
    vi.restoreAllMocks(); state.refreshSession.mockClear();
    state.sessionAddress = ADDRESS; state.isSignedIn = true; state.licenseEnabled = false; state.deliveryEnabled = false; state.mismatch = false; state.signInLastKnown = 'settled';
  });

  it('決まるまではログインの欄を出さず、出した後は接続の途中 (resolving) でも出したままにする', async () => {
    state.isSignedIn = false; state.sessionAddress = null; state.signInLastKnown = 'resolving';
    const queryClient = new QueryClient();
    const view = renderWithIntl(tree(queryClient));
    expect(screen.queryByTestId('gate')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('ログイン状態を確認しています…');
    state.signInLastKnown = 'settled'; view.rerender(tree(queryClient));
    const gate = await screen.findByTestId('gate');
    expect(gate).toHaveAttribute('data-statement', 'OpenPay で購入済みデジタル商品を確認するために署名します');
    expect(gate).toHaveAttribute('data-error', 'ログインできませんでした。もう一度お試しください。');
    state.signInLastKnown = 'resolving'; view.rerender(tree(queryClient));
    expect(screen.getByTestId('gate')).toBe(gate);
  });
  it('別のウォレットに切り替わったときは、もう一度ログインするよう伝える', async () => {
    state.isSignedIn = false; state.mismatch = true;
    renderLibrary();
    expect(await screen.findByText('ウォレットが切り替わりました。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'もう一度ログイン' })).toBeInTheDocument();
  });
  it('セッションを確認できないときは、やり直せる', () => {
    state.isSignedIn = false; state.sessionAddress = null; state.signInLastKnown = 'failed';
    const queryClient = new QueryClient();
    const view = renderWithIntl(tree(queryClient));
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(state.refreshSession).toHaveBeenCalledTimes(1);
    // やり直しの間も、枠とボタンを消さない。
    state.signInLastKnown = 'resolving'; view.rerender(tree(queryClient));
    expect(screen.getByRole('button', { name: '確認中…' })).toBeDisabled();
  });
  it('0 件なら次の行き先を出す。0 件でも続きがあれば「まだありません」と言わない', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ ok: true, items: [], nextCursor: null }));
    const view = renderLibrary();
    expect(await screen.findByText('購入した商品はまだありません')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'ストアを見る' })).toHaveAttribute('href', '/ja/store');
    view.unmount();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ ok: true, items: [], nextCursor: 'c' }));
    renderLibrary();
    expect(await screen.findByRole('button', { name: 'さらに読み込む' })).toBeInTheDocument();
    expect(screen.queryByText('購入した商品はまだありません')).toBeNull();
  });
  it('続きの読み込みに失敗しても、読めている一覧は残り、続きからやり直せる', async () => {
    let fail = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (!String(url).includes('cursor=')) return jsonResponse({ ok: true, items: [OTHER_ITEM('h_a', '商品 A')], nextCursor: 'c' });
      return fail ? jsonResponse({ ok: false, error: 'storage_unavailable' }, 503) : jsonResponse({ ok: true, items: [OTHER_ITEM('h_b', '商品 B')], nextCursor: null });
    });
    renderLibrary();
    fireEvent.click(await screen.findByRole('button', { name: 'さらに読み込む' }));
    expect(await screen.findByRole('alert', undefined, { timeout: 3_000 })).toHaveTextContent('読み込めませんでした。');
    expect(screen.getByText('商品 A')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(await screen.findByText('商品 B')).toBeInTheDocument();
    expect(screen.getByText('商品 A')).toBeInTheDocument();
  });
  it('開く行は同時に 1 つ。もう一度押すと閉じる', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('/api/store/content/')
      ? jsonResponse({ ok: true, state: 'ready', title: 'x', contentRevision: 1, intentSalt: '0x1', kind: 'url', value: 'https://example.com/f' })
      : jsonResponse({ ok: true, items: [OTHER_ITEM('h_a', '商品 A'), OTHER_ITEM('h_b', '商品 B')], nextCursor: null }));
    renderLibrary();
    await screen.findByText('商品 A');
    fireEvent.click(rowButton('開く', '商品 A'));
    fireEvent.click(rowButton('開く', '商品 B'));
    const link = await screen.findByRole('link', { name: '新しいタブで開く' });
    expect(link).toHaveAttribute('rel', 'noreferrer noopener');
    expect(rowButton('開く', '商品 A')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(rowButton('閉じる', '商品 B'));
    expect(screen.queryByRole('link', { name: '新しいタブで開く' })).toBeNull();
  });
  it('開き直したときは、確かめ終わるまで前の内容を出さない', async () => {
    let resolveSecond: (response: Response) => void = () => {};
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (!String(url).startsWith('/api/store/content/')) return jsonResponse({ ok: true, items: [OTHER_ITEM('h_a', '商品 A')], nextCursor: null });
      calls += 1;
      return calls === 1 ? jsonResponse({ ok: true, state: 'ready', title: 'x', contentRevision: 1, intentSalt: '0x1', kind: 'text', value: '前の本文' }) : new Promise<Response>((resolve) => { resolveSecond = resolve; });
    });
    renderLibrary();
    await screen.findByText('商品 A');
    fireEvent.click(rowButton('開く', '商品 A'));
    await screen.findByText('前の本文');
    fireEvent.click(rowButton('閉じる', '商品 A'));
    fireEvent.click(rowButton('開く', '商品 A'));
    await waitFor(() => expect(calls).toBe(2));
    expect(screen.queryByText('前の本文')).toBeNull();
    resolveSecond(jsonResponse({ ok: false, error: 'not_found' }, 404));
    expect(await screen.findByText('内容を開けませんでした。')).toBeInTheDocument();
    expect(screen.queryByText('前の本文')).toBeNull();
  });
  it('前の版を選ぶと、行の種別と購入日もその版のものになる', async () => {
    const latest = { title: '商品 A', priceJpyc: '1', contentKind: 'url', label: 'zip', purchasedAt: new Date(2026, 10, 20, 12).getTime(), contentRevision: 2 };
    const old = { ...latest, label: 'pdf', purchasedAt: new Date(2026, 8, 1, 12).getTime(), contentRevision: 1 };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('/api/store/content/') ? jsonResponse({ ok: false }, 503)
      : jsonResponse({ ok: true, items: [{ ...latest, resourceId: 'h_a', revisions: [latest, old] }], nextCursor: null }));
    renderLibrary();
    expect(await screen.findByText('ZIP · 2026/11/20')).toBeInTheDocument();
    fireEvent.click(rowButton('開く', '商品 A'));
    fireEvent.click(screen.getByRole('button', { name: 'バージョン 1' }));
    expect(screen.getByText('PDF · 2026/09/01')).toBeInTheDocument();
  });
  it.each([[true, 'コピーしました'], [false, 'コピーできませんでした。選択してコピーしてください。']])('テキストを写せる (成功=%s)', async (ok, message) => {
    const writeText = vi.fn(() => (ok ? Promise.resolve() : Promise.reject(new Error('denied'))));
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('/api/store/content/')
      ? jsonResponse({ ok: true, state: 'ready', title: 'x', contentRevision: 1, intentSalt: '0x1', kind: 'text', value: '本文' })
      : jsonResponse({ ok: true, items: [OTHER_ITEM('h_a', '商品 A')], nextCursor: null }));
    renderLibrary();
    await screen.findByText('商品 A');
    fireEvent.click(rowButton('開く', '商品 A'));
    fireEvent.click(await screen.findByRole('button', { name: 'コピー' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith('本文');
    vi.unstubAllGlobals();
  });
});
