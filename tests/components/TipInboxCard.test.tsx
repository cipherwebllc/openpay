// /me の応援メッセージのカード。取得は受信箱と共通 (hooks/useTipMessages.ts) で、cache と失敗の扱いがそろうことを見る。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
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
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  return renderWithIntl(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe('TipInboxCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    siwe.sessionAddress = OWNER;
    siwe.refreshSession.mockReset();
  });

  it('受信箱ですべて削除したら、カードからも消える (取得は 1 回を分け合う)', async () => {
    let deleted = false;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method === 'DELETE') { deleted = true; return reply({ ok: true }); }
      return reply({ items: deleted ? [] : [item] });
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderBoth(<><TipInboxCard /><TipMessageInbox /></>);
    await userEvent.click(await screen.findByRole('button', { name: ja.TipEmbedGenerator.tipInboxDeleteAll }));
    expect(await screen.findByText(ja.MePage.tipInbox.empty)).toBeInTheDocument();
    expect(fetchSpy.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'DELETE', 'GET']);
  });

  it.each([
    ['401 はサインインの状態を取り直し、再試行しない', () => reply({ ok: false }, 401), 1, 1],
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
