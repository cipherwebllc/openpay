// /me の応援メッセージのカード。取得は受信箱と共通 (hooks/useTipMessages.ts) で、cache と失敗の扱いがそろうことを見る。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '../_helpers/i18n';
import ja from '@/messages/ja.json';

const OWNER = '0x1111111111111111111111111111111111111111';
const siwe = vi.hoisted(() => ({ isSignedIn: true, sessionAddress: '' as string | null, refreshSession: vi.fn() }));
vi.mock('@/hooks/useSiweSession', () => ({ useSiweSession: () => siwe }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, enableTipMessage: true } };
});

import { TipInboxCard } from '@/components/TipInboxCard';
import { TipMessageInbox } from '@/components/tip-embed-generator/TipMessageInbox';

const item = { from: OWNER, amountWei: (3n * 10n ** 18n).toString(), chainId: 137, txHash: `0x${'a'.repeat(64)}`, message: 'ありがとう', ts: 1_790_000_000_000 };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function renderBoth(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0, staleTime: 10_000 } } });
  const tree = (node: React.ReactNode) => <QueryClientProvider client={client}>{node}</QueryClientProvider>;
  const view = renderWithIntl(tree(ui));
  return { client, show: (node: React.ReactNode) => view.rerender(tree(node)) };
}
const cardButton = () => screen.findByRole('button', { name: new RegExp(ja.MePage.tipInbox.title) });
const deleteButton = () => screen.queryByRole('button', { name: ja.TipEmbedGenerator.tipInboxDeleteAll });

describe('TipInboxCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    siwe.sessionAddress = OWNER;
    siwe.refreshSession.mockReset();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  it.each([['成功', 200], ['失敗', 503]])('受信箱ですべて削除したら、取り直しが%sでも、カードからも本文が消える', async (_name, after) => {
    let deleted = false;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method === 'DELETE') { deleted = true; return reply({ ok: true }); }
      return deleted ? reply({ items: [] }, after) : reply({ items: [item] });
    });
    const { client } = renderBoth(<><TipInboxCard /><TipMessageInbox /></>);
    await userEvent.click(await cardButton());
    expect(await screen.findAllByText(item.message)).toHaveLength(2);
    expect(client.getQueryData(['tip-messages', OWNER])).toEqual([item]);
    await userEvent.click(deleteButton()!);
    await waitFor(() => expect(screen.queryAllByText(item.message)).toHaveLength(0));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryAllByText(item.message)).toHaveLength(0);
    expect(deleteButton()).toBeNull();
    expect(fetchSpy.mock.calls.map(([, init]) => init?.method ?? 'GET').slice(0, 3)).toEqual(['GET', 'DELETE', 'GET']);
  });

  it('カードの直後に受信箱を開いても取り直し、終わるまで「すべて削除」を押せない', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ items: [item] }));
    const { show } = renderBoth(<TipInboxCard />);
    await userEvent.click(await cardButton());
    await screen.findByText(item.message);
    let answer: (response: Response) => void = () => {};
    fetchSpy.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    show(<TipMessageInbox />);
    expect(await screen.findByText(item.message)).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(deleteButton()).toBeDisabled();
    answer(reply({ items: [{ ...item, txHash: `0x${'b'.repeat(64)}`, message: '新着' }, item] }));
    expect(await screen.findByText('新着')).toBeInTheDocument();
    await waitFor(() => expect(deleteButton()).toBeEnabled());
  });

  it('一覧を出した後に 401 なら、サインインの状態を取り直せなくても、本文も「すべて削除」も出さない', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply({ items: [item] }));
    const { client } = renderBoth(<><TipInboxCard /><TipMessageInbox /></>);
    await userEvent.click(await cardButton());
    expect(await screen.findAllByText(item.message)).toHaveLength(2);
    fetchSpy.mockImplementation(async () => reply({ ok: false }, 401));
    await act(() => client.invalidateQueries({ queryKey: ['tip-messages'] }));
    await waitFor(() => expect(screen.queryAllByText(item.message)).toHaveLength(0));
    expect(deleteButton()).toBeNull();
  });

  it('読み込みの前に開いても、一覧が見えたら既読になる・別の本人に替わったら閉じる', async () => {
    let answer: (response: Response) => void = () => {};
    vi.spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }))
      .mockImplementation(async () => reply({ items: [{ ...item, message: '別の人宛て' }] }));
    const { show } = renderBoth(<TipInboxCard />);
    await userEvent.click(await cardButton());
    answer(reply({ items: [item] }));
    expect(await screen.findByText(item.message)).toBeInTheDocument();
    expect(await screen.findByText(ja.MePage.tipInbox.allRead.replace('{count}', '1'))).toBeInTheDocument();
    siwe.sessionAddress = `0x${'2'.repeat(40)}`;
    show(<TipInboxCard />);
    expect(await screen.findByText(ja.MePage.tipInbox.unread.replace('{count}', '1'))).toBeInTheDocument();
    expect(screen.queryByText('別の人宛て')).toBeNull();
  });

  it.each([
    ['401 はサインインの状態を取り直し、再試行しない', () => reply({ ok: false }, 401), 1, 1],
    ['429 は再試行しない', () => reply({ ok: false }, 429), 1, 0],
    ['503 は 1 回だけ再試行する', () => reply({ ok: false }, 503), 2, 0],
    ['一覧の無い応答を空の受信箱と見せない', () => reply({ ok: true }), 2, 0],
  ])('%s', async (_name, answer, calls, refreshes) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
    renderBoth(<TipInboxCard />);
    expect(await screen.findByText(ja.MePage.tipInbox.loadError)).toBeInTheDocument();
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(calls));
    expect(siwe.refreshSession).toHaveBeenCalledTimes(refreshes);
  });
});
