// /me の応援メッセージのカード。取得は受信箱と共通 (hooks/useTipMessages.ts) で、cache と失敗の扱いがそろうことを見る。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
    siwe.isSignedIn = true;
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
    // 続く取り直しが別の失敗でも、前の本文は戻らない。
    fetchSpy.mockImplementation(async () => reply({ ok: false }, 503));
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['tip-messages'] });
      await new Promise((resolve) => setTimeout(resolve, 0)); // 描き直しまで待つ
    });
    expect(client.getQueryState(['tip-messages', OWNER])?.status).toBe('error');
    expect(client.getQueryData(['tip-messages', OWNER])).toBeNull();
    expect(screen.queryAllByText(item.message)).toHaveLength(0);
    expect(deleteButton()).toBeNull();
  });

  it('一覧を出した後の取り直しに失敗したら、見えていない一覧の「すべて削除」を出さない', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply({ items: [item] }));
    const { client } = renderBoth(<TipMessageInbox />);
    await waitFor(() => expect(deleteButton()).toBeEnabled());
    fetchSpy.mockImplementation(async () => reply({ ok: false }, 503));
    await act(() => client.invalidateQueries({ queryKey: ['tip-messages'] }));
    await screen.findByText(ja.TipEmbedGenerator.tipInboxError);
    expect(client.getQueryData(['tip-messages', OWNER])).toEqual([item]);
    expect(deleteButton()).toBeNull();
  });

  it('「すべて削除」が 401 になった後に、先に送った取得が届いても、本文を戻さない', async () => {
    let answerDelete: (response: Response) => void = () => {};
    let answerRead: (response: Response) => void = () => {};
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => init?.method === 'DELETE'
      ? new Promise((resolve) => { answerDelete = resolve; })
      : Promise.resolve(reply({ items: [item] })));
    const { client } = renderBoth(<TipMessageInbox />);
    await waitFor(() => expect(deleteButton()).toBeEnabled());
    await userEvent.click(deleteButton()!);
    fetchSpy.mockImplementationOnce(() => new Promise((resolve) => { answerRead = resolve; }));
    void client.invalidateQueries({ queryKey: ['tip-messages'] });
    await act(async () => answerDelete(reply({ ok: false }, 401)));
    await act(async () => {
      answerRead(reply({ items: [item] }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText(item.message)).toBeNull();
    expect(deleteButton()).toBeNull();
  });

  it('サインインが切れたという結果は使い回さず、カードを開き直したら取り直す', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ ok: false }, 401)).mockImplementation(async () => reply({ items: [item] }));
    const { show } = renderBoth(<TipMessageInbox />);
    await waitFor(() => expect(siwe.refreshSession).toHaveBeenCalled());
    await screen.findByText(ja.TipEmbedGenerator.tipInboxError);
    show(<TipInboxCard />);
    expect(await screen.findByText(ja.MePage.tipInbox.unread.replace('{count}', '1'))).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('受信箱の直後にカードを開いても取り直し、サインインが切れていたら本文を出さない', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ items: [item] })).mockImplementation(async () => reply({ ok: false }, 401));
    const { show } = renderBoth(<TipMessageInbox />);
    await screen.findByText(item.message);
    show(<TipInboxCard />);
    await waitFor(() => expect(siwe.refreshSession).toHaveBeenCalledTimes(1));
    await userEvent.click(await cardButton());
    expect(screen.queryByText(item.message)).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('「すべて削除」が 401 なら、本文も「すべて削除」も出さない', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) =>
      init?.method === 'DELETE' ? reply({ ok: false }, 401) : reply({ items: [item] }));
    renderBoth(<><TipInboxCard /><TipMessageInbox /></>);
    await userEvent.click(await cardButton());
    await userEvent.click(deleteButton()!);
    await waitFor(() => expect(siwe.refreshSession).toHaveBeenCalledTimes(1));
    expect(screen.queryAllByText(item.message)).toHaveLength(0);
    expect(deleteButton()).toBeNull();
  });

  it('通信が切れて取り直しが止まっている間は「すべて削除」を押せない', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply({ items: [item] }));
    const { show } = renderBoth(<TipInboxCard />);
    await userEvent.click(await cardButton());
    await screen.findByText(item.message);
    onlineManager.setOnline(false);
    try {
      show(<TipMessageInbox />);
      expect(await screen.findByText(item.message)).toBeInTheDocument();
      expect(deleteButton()).toBeDisabled();
    } finally {
      await act(async () => onlineManager.setOnline(true));
    }
    await waitFor(() => expect(deleteButton()).toBeEnabled());
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('一覧を出した後に通信が切れたら、「すべて削除」は後で送らず、すぐ失敗にする', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply({ items: [item] }));
    renderBoth(<TipMessageInbox />);
    await waitFor(() => expect(deleteButton()).toBeEnabled());
    onlineManager.setOnline(false);
    fetchSpy.mockRejectedValue(new TypeError('offline'));
    try {
      await userEvent.click(deleteButton()!);
      expect(await screen.findByText(ja.TipEmbedGenerator.tipInboxDeleteError)).toBeInTheDocument();
    } finally {
      await act(async () => onlineManager.setOnline(true));
    }
    expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
  });

  it('サインインが外れている間に届いた一覧は既読にせず、戻っても閉じている', async () => {
    let answer: (response: Response) => void = () => {};
    vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { show } = renderBoth(<TipInboxCard />);
    await userEvent.click(await cardButton());
    siwe.isSignedIn = false;
    show(<TipInboxCard />);
    await act(async () => answer(reply({ items: [item] })));
    siwe.isSignedIn = true;
    show(<TipInboxCard />);
    expect(await screen.findByText(ja.MePage.tipInbox.unread.replace('{count}', '1'))).toBeInTheDocument();
    expect(screen.queryByText(item.message)).toBeNull();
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
