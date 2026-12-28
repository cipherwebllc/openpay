// やり直し・再確認・通信の切断のときに、読めているものを消さず、古い結果を出さず、focus を落とさないこと。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import { CreatorStoreLibrary } from '@/components/CreatorStoreLibrary';

vi.mock('@/lib/env', () => ({ env: { enableCreatorStoreUi: true, networkEnv: 'mainnet', enableLicenseNftUi: true } }));
vi.mock('@/hooks/useStoreCacheScope', () => ({ useStoreCacheScope: () => {} }));
vi.mock('@/components/SignInGate', () => ({ SignInGate: () => null }));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({ isSignedIn: true, mismatch: false, signInLastKnown: 'settled', signInCheck: 'settled', sessionAddress: '0x1234567890123456789012345678901234567890', refreshSession: vi.fn() }),
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const page = (items: unknown[], nextCursor: string | null = null) => json({ ok: true, items, nextCursor });
const failed = (status = 503, error = 'storage_unavailable') => json({ ok: false, error }, status);
const text = (value: string) => json({ ok: true, state: 'ready', title: 'x', contentRevision: 1, intentSalt: '0x1', kind: 'text', value });
const product = (id: string, title: string, extra: object = {}) => {
  const revision = { title, priceJpyc: '1', contentKind: 'text', label: 'prompt', purchasedAt: 1_750_000_000_000, contentRevision: 1 };
  return { ...revision, resourceId: id, revisions: [revision], ...extra };
};
const license = (entitled: boolean | null) => product('h_l', 'ライセンス L', { productKind: 'license', tokenChainId: 137, nft: { status: 'minted' }, entitled, basis: entitled === null ? null : 'holder' });
const held = { resourceId: 'h_l', title: '受け取り L', license: { supply: 1, transferable: true, termsUrl: 'https://example.com', termsVersion: '1', tokenChainId: 137 }, nft: { status: 'minted' }, entitled: true, basis: 'holder', state: 'ready' };

type Kind = 'purchases' | 'holders' | 'content';
/** 種類ごとに、呼ばれた順の応答を返す (最後の応答は繰り返す)。 */
function serve(answers: Partial<Record<Kind, (() => Response | Promise<Response>)[]>>) {
  const calls: Record<Kind, string[]> = { purchases: [], holders: [], content: [] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    const kind: Kind = url.startsWith('/api/store/content/') ? 'content' : url.includes('source=holders') ? 'holders' : 'purchases';
    const list = answers[kind] ?? [() => page([])];
    calls[kind].push(url);
    return list[Math.min(calls[kind].length, list.length) - 1]();
  });
  return calls;
}
function hold() {
  let release: (response: Response) => void = () => {};
  const promise = new Promise<Response>((resolve) => { release = resolve; });
  return { answer: () => promise, release: (response: Response) => act(async () => { release(response); }) };
}
// 一覧の query は 1 回だけ自動でやり直す。待たずに済むよう、間隔を 0 にする。
const render = (source: 'purchases' | 'holders' = 'purchases') => renderWithIntl(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })}><CreatorStoreLibrary source={source} /></QueryClientProvider>,
);
const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => { button(name).focus(); fireEvent.click(button(name)); };

describe('CreatorStoreLibrary のやり直し', () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { onlineManager.setOnline(true); });

  it('手放したと分かった商品を、取り直していない受け取りの一覧から戻さない', async () => {
    serve({ purchases: [() => page([license(true)]), () => page([license(false)])], holders: [() => page([held])], content: [() => failed(404, 'not_found')] });
    render();
    await screen.findByText('ライセンス L');
    press('開く ライセンス L');
    await screen.findByText('このライセンスの内容は、いま開けません。');
    press('再試行');
    expect(await screen.findByText('譲渡済み')).toBeInTheDocument();
    expect(screen.queryByText('受け取り L')).toBeNull();
    expect(screen.queryByRole('button', { name: /^開く/ })).toBeNull();
    await waitFor(() => expect(button('閉じる ライセンス L')).toHaveFocus());
  });
  it.each([['minted', 'holder', '発行済み'], ['pending', 'purchase', '発行待ち']])('内容の側で権利を確かめられないとき、「購入記録で有効です」と言わない (%s・%s)', async (status, basis, label) => {
    const again = hold();
    serve({ purchases: [() => page([{ ...license(true), nft: { status }, basis }])], content: [() => failed(503, 'license_rights_unknown'), again.answer] });
    render();
    await screen.findByText('ライセンス L');
    press('開く ライセンス L');
    expect(await screen.findByText(/ライセンスの状態を確認できませんでした/)).toBeInTheDocument();
    expect(screen.getByText(`NFT 状態: ${label}`)).toBeInTheDocument();
    expect(screen.queryByText(/購入記録で有効/)).toBeNull();
    press('再試行');
    await screen.findByText('読み込み中…');
    expect(screen.queryByText(/購入記録で有効/)).toBeNull();
  });
  it('内容の初回の失敗をやり直す間は読み込み中と出し、終わったら内容へ focus を移す', async () => {
    const second = hold();
    serve({ purchases: [() => page([product('h_a', '商品 A')])], content: [failed, second.answer] });
    render();
    await screen.findByText('商品 A');
    press('開く 商品 A');
    await screen.findByText('内容を開けませんでした。');
    press('再試行');
    expect(await screen.findByText('読み込み中…')).toBeInTheDocument();
    await second.release(text('本文 A'));
    const body = await screen.findByText('本文 A');
    await waitFor(() => expect(document.activeElement).toContainElement(body));
    expect(document.body).not.toHaveFocus();
  });
  it('確認の途中で閉じて開き直したら、確かめ直す (閉じる前の結果を使わない)', async () => {
    const first = hold();
    const calls = serve({ purchases: [() => page([product('h_a', '商品 A')])], content: [first.answer, () => failed(404, 'not_found')] });
    render();
    await screen.findByText('商品 A');
    press('開く 商品 A');
    await waitFor(() => expect(calls.content).toHaveLength(1));
    press('閉じる 商品 A');
    press('開く 商品 A');
    await waitFor(() => expect(calls.content).toHaveLength(2));
    await first.release(text('閉じる前の本文'));
    expect(await screen.findByText('内容を開けませんでした。')).toBeInTheDocument();
    expect(screen.queryByText('閉じる前の本文')).toBeNull();
  });
  it('続きの購入の一覧に同じ商品が見つかって行が移っても、読んでいる本文を消さず、読み直さない', async () => {
    const calls = serve({ purchases: [() => page([product('h_a', '商品 A')], 'c'), () => page([license(true)])], holders: [() => page([held])], content: [() => text('受け取った案内'), failed] });
    render();
    await screen.findByText('受け取り L');
    press('開く 受け取り L');
    await screen.findByText('受け取った案内');
    press('さらに読み込む');
    await screen.findByText('ライセンス L');
    expect(button('閉じる ライセンス L')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('受け取り L')).toBeNull();
    expect(screen.getByText('受け取った案内')).toBeInTheDocument();
    expect(calls.content).toHaveLength(1);
    // 閉じて開き直したら、確かめ直す。
    press('閉じる ライセンス L');
    press('開く ライセンス L');
    expect(await screen.findByText('内容を開けませんでした。')).toBeInTheDocument();
    expect(calls.content).toHaveLength(2);
  });
  it('受け取りのやり直しの後に「探す」だけが残ったら、そこへ focus を移す', async () => {
    serve({ purchases: [() => page([product('h_a', '商品 A')])], holders: [failed, () => page([], 'c')] });
    render();
    await screen.findByText('受け取ったライセンスを確認できませんでした。');
    press('再試行');
    await waitFor(() => expect(button('受け取ったライセンスを探す')).toHaveFocus());
  });
  it('最後まで探して見つからなければ、結果の文へ focus を移す', async () => {
    serve({ purchases: [() => page([product('h_a', '商品 A')])], holders: [() => page([], 'c'), () => page([])] });
    render();
    await screen.findByText('商品 A');
    await screen.findByRole('button', { name: '受け取ったライセンスを探す' });
    press('受け取ったライセンスを探す');
    await waitFor(() => expect(screen.getByText('受け取ったライセンスはありません。')).toHaveFocus());
  });
  it('一覧が先に戻っても、やり直しで開けた内容へ focus を移す', async () => {
    const again = hold();
    const calls = serve({ purchases: [() => page([product('h_a', '商品 A')])], holders: [() => page([held])], content: [() => failed(404, 'not_found'), again.answer] });
    render();
    await screen.findByText('受け取り L');
    press('開く 受け取り L');
    await screen.findByText('このライセンスの内容は、いま開けません。');
    press('再試行');
    await waitFor(() => expect(calls.holders).toHaveLength(2));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    await again.release(text('受け取った案内'));
    const body = await screen.findByText('受け取った案内');
    await waitFor(() => expect(document.activeElement).toContainElement(body));
    expect(document.body).not.toHaveFocus();
  });
  it('受け取ったライセンスが開けなくなっていたら、やり直しで一覧も取り直す', async () => {
    const calls = serve({ purchases: [() => page([product('h_a', '商品 A')])], holders: [() => page([held]), () => page([])], content: [() => failed(404, 'not_found')] });
    render();
    await screen.findByText('受け取り L');
    press('開く 受け取り L');
    await screen.findByText('このライセンスの内容は、いま開けません。');
    press('再試行');
    await waitFor(() => expect(screen.queryByText('受け取り L')).toBeNull());
    expect(calls.holders).toHaveLength(2);
  });
  it.each(['purchases', 'holders'] as const)('購入の一覧をやり直す間も、開いている受け取りの行を消さない (source=%s)', async (source) => {
    const again = hold();
    const calls = serve({ purchases: [failed, failed, again.answer], holders: [() => page([held])], content: [() => text('受け取った案内')] });
    render(source);
    await screen.findByText('受け取り L');
    press('開く 受け取り L');
    await screen.findByText('受け取った案内');
    press('再試行');
    await waitFor(() => expect(calls.purchases).toHaveLength(3));
    expect(screen.getByText('受け取った案内')).toBeInTheDocument();
    await again.release(page([]));
    await waitFor(() => expect(screen.queryByRole('button', { name: '確認中…' })).toBeNull());
    expect(screen.getByText('受け取った案内')).toBeInTheDocument();
    expect(calls.content).toHaveLength(1);
    await waitFor(() => expect(screen.getByRole('heading', { name: '受け取ったライセンス' })).toHaveFocus());
  });
  it('通信が切れて再確認が待っている間も、続きの読み込みを始められない', async () => {
    const calls = serve({ purchases: [() => page([license(null)], 'c'), () => page([license(true)], 'c')] });
    render();
    await screen.findByText('ライセンス L');
    press('詳細 ライセンス L');
    act(() => onlineManager.setOnline(false));
    press('もう一度確認');
    await waitFor(() => expect(button('さらに読み込む')).toBeDisabled());
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(button('さらに読み込む')).toBeEnabled());
    expect(calls.purchases).toHaveLength(2);
    expect(calls.purchases[1]).not.toContain('cursor=');
  });
  it('最後の続きを読み込んだら、増えた最初の行へ focus を移す (応答が速くても)', async () => {
    serve({ purchases: [() => page([product('h_a', '商品 A')], 'c'), () => page([product('h_b', '商品 B')])] });
    render();
    await screen.findByText('商品 A');
    press('さらに読み込む');
    await screen.findByText('商品 B');
    await waitFor(() => expect(button('開く 商品 B')).toHaveFocus());
  });
  it('表示中の版を押し直しても、読んでいる本文を消さず、読み直さない。別の版は読み直す', async () => {
    const base = product('h_a', '商品 A');
    const calls = serve({ purchases: [() => page([{ ...base, contentRevision: 2, revisions: [{ ...base.revisions[0], contentRevision: 2 }, base.revisions[0]] }])], content: [() => text('本文 2'), failed] });
    render();
    await screen.findByText('商品 A');
    press('開く 商品 A');
    await screen.findByText('本文 2');
    press('バージョン 2');
    expect(screen.getByText('本文 2')).toBeInTheDocument();
    expect(calls.content).toHaveLength(1);
    press('バージョン 1');
    expect(await screen.findByText('内容を開けませんでした。')).toBeInTheDocument();
    expect(calls.content).toHaveLength(2);
    // 失敗の後に通信が戻っても、勝手に読み直さない (401 を繰り返さない)。
    act(() => onlineManager.setOnline(false));
    act(() => onlineManager.setOnline(true));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    expect(calls.content).toHaveLength(2);
  });
  it('コピーを重ねて押したら、最後に押した結果だけを出す', async () => {
    let rejectFirst: () => void = () => {};
    const writeText = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = () => reject(new Error('denied')); }))
      .mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    serve({ purchases: [() => page([product('h_a', '商品 A')])], content: [() => text('本文')] });
    render();
    await screen.findByText('商品 A');
    press('開く 商品 A');
    fireEvent.click(await screen.findByRole('button', { name: 'コピー' }));
    fireEvent.click(button('コピー'));
    await screen.findByText('コピーしました');
    await act(async () => rejectFirst());
    expect(screen.queryByText(/コピーできませんでした/)).toBeNull();
    vi.unstubAllGlobals();
  });
});
