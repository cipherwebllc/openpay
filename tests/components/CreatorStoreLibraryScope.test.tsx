// 本物の useStoreCacheScope と一緒に動かす。本人が決まった・替わった直後に、始めたばかりの一覧の取得が cache ごと
// 捨てられて、読み込み中のまま止まらないこと (CreatorStoreLibrary.test.tsx は hook を no-op にしているので分からない)。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import { CreatorStoreLibrary } from '@/components/CreatorStoreLibrary';

const A = '0x1234567890123456789012345678901234567890';
const B = '0x9999999999999999999999999999999999999999';
const state = vi.hoisted(() => ({ wallet: null as string | null, session: null as string | null, resolving: true, license: true }));

vi.mock('@/lib/env', () => ({ env: { enableCreatorStoreUi: true, networkEnv: 'mainnet', get enableLicenseNftUi() { return state.license; } } }));
vi.mock('wagmi', () => ({ useAccount: () => ({ address: state.wallet ?? undefined }) }));
vi.mock('@/components/SignInGate', () => ({ SignInGate: () => null }));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: !!state.session && state.session === state.wallet,
    mismatch: false,
    signInLastKnown: state.resolving ? 'resolving' : 'settled',
    signInCheck: 'settled',
    sessionAddress: state.session,
    refreshSession: vi.fn(),
  }),
}));

const item = (owner: string) => {
  const revision = { title: `商品 ${owner.slice(0, 4)}`, priceJpyc: '1', contentKind: 'url', label: 'pdf', purchasedAt: 1_750_000_000_000, contentRevision: 1 };
  return { ...revision, resourceId: 'h_a', revisions: [revision] };
};

describe.each([true, false])('CreatorStoreLibrary と cache の破棄 (ライセンス=%s)', (license) => {
  const tree = (client: QueryClient) => <QueryClientProvider client={client}><CreatorStoreLibrary /></QueryClientProvider>;
  let client: QueryClient;
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.assign(state, { wallet: null, session: null, resolving: true, license });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const owner = new Headers(init?.headers).get('x-openpay-wallet') ?? '';
      return new Response(JSON.stringify({ ok: true, items: String(url).includes('holders') ? [] : [item(owner)], nextCursor: null }));
    });
  });

  it('直接開いて、後からサインイン済みと分かったとき、一覧が出る', async () => {
    const view = renderWithIntl(tree(client));
    Object.assign(state, { wallet: A, session: A, resolving: false });
    view.rerender(tree(client));
    expect(await screen.findByText('商品 0x12')).toBeInTheDocument();
  });
  it('ウォレットが直接替わっても、離れて戻っても、そのウォレットの一覧が出る', async () => {
    Object.assign(state, { wallet: A, session: A, resolving: false });
    const view = renderWithIntl(tree(client));
    await screen.findByText('商品 0x12');
    Object.assign(state, { wallet: B, session: B });
    view.rerender(tree(client));
    expect(await screen.findByText('商品 0x99')).toBeInTheDocument();
    expect(screen.queryByText('商品 0x12')).toBeNull();
    // 前のウォレットの購入情報は、メモリにも残さない。
    await waitFor(() => expect(client.getQueryState(['store', 'library', A])).toBeUndefined());
    state.wallet = A;
    view.rerender(tree(client));
    state.wallet = B;
    view.rerender(tree(client));
    expect(await screen.findByText('商品 0x99')).toBeInTheDocument();
  });
});
