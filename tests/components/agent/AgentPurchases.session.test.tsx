// サインインし直した後の読み直しを、実物の useSiweSession と QueryClient につないで見る (mock では /me の途中が見えない)。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { agentPageContentFor } from '@/lib/agentPage';
import en from '@/messages/en.json';

const A = '0x2222222222222222222222222222222222222222';
const B = '0x3333333333333333333333333333333333333333';
const AGENT = '0x1111111111111111111111111111111111111111';
const wallet = vi.hoisted(() => ({ address: '' }));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: wallet.address, chainId: 137, status: 'connected' }),
  useSignMessage: () => ({ signMessageAsync: async () => '0xsig' }),
}));
vi.mock('@/lib/env', () => ({ env: { enableAgentPurchases: true } }));
vi.mock('@vercel/analytics', () => ({ track: vi.fn() }));
vi.mock('@/components/ConnectButton', () => ({ ConnectButton: () => null }));
vi.mock('@/lib/chains', () => ({ txExplorerUrl: () => undefined }));

import { AgentPurchases } from '@/components/agent/AgentPurchases';

const c = agentPageContentFor('en').purchases;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let cookie: string; // server から見た本人
let me: () => Promise<Response>;
let log: string[];

beforeEach(() => {
  wallet.address = A;
  cookie = A;
  log = [];
  me = async () => json({ ok: true, address: cookie });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/auth/siwe/me') { log.push('me'); return me(); }
    if (url === '/api/auth/siwe/nonce') return json({ nonce: 'abcdefgh12345678' });
    if (url === '/api/auth/siwe/verify') { log.push('verify'); cookie = wallet.address; return json({ ok: true }); }
    const screenWallet = new Headers(init?.headers).get('x-openpay-wallet');
    log.push(screenWallet === A ? 'read A' : 'read B');
    if (screenWallet !== cookie) return json({ reason: 'session_mismatch' }, 401);
    return json({ ok: true, since: '2026-09-23', boundAt: '2026-09-23T09:00:00.000Z', items: [], truncated: false });
  }));
});
afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A の画面のまま、cookie だけが B に替わっている。 */
async function mountMismatched() {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  const tree = () => <NextIntlClientProvider locale="en" messages={en}><QueryClientProvider client={client}><AgentPurchases address={AGENT} locale="en" c={c} isConnected /></QueryClientProvider></NextIntlClientProvider>;
  cookie = A;
  me = async () => { cookie = B; return json({ ok: true, address: A }); };
  const view = render(tree());
  const button = await screen.findByRole('button', { name: c.signIn });
  me = async () => json({ ok: true, address: cookie });
  log = [];
  return { button, client, rerender: () => view.rerender(tree()) };
}

describe('AgentPurchases と実物の useSiweSession', () => {
  it('同じ本人で署名し直す: /me は 1 回だけ取り、決まるまで読み直さず、ボタンも押せない', async () => {
    const { button } = await mountMismatched();
    let answer: (response: Response) => void = () => {};
    me = () => new Promise((resolve) => { answer = resolve; });
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(log).toEqual(['verify', 'me']));
    expect(screen.getByRole('button', { name: c.signIn })).toBeDisabled();
    await act(async () => answer(json({ ok: true, address: A })));
    await screen.findByRole('button', { name: c.unbind });
    expect(log).toEqual(['verify', 'me', 'read A']);
  });

  it('別の本人で署名し直す: 前の本人では読まず、新しい本人で読む', async () => {
    const { button, rerender } = await mountMismatched();
    wallet.address = B;
    rerender();
    await act(async () => { fireEvent.click(button); });
    await screen.findByRole('button', { name: c.unbind });
    expect(log).toEqual(['verify', 'me', 'read B']);
  });

  it('署名の直後に通信が切れたら、つながって本人が決まるまで読み直さない', async () => {
    const { button } = await mountMismatched();
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const res = await base(input, init);
      if (String(input).endsWith('/verify')) onlineManager.setOnline(false);
      return res;
    });
    await act(async () => { fireEvent.click(button); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(log).toEqual(['verify']);
    await act(async () => onlineManager.setOnline(true));
    await screen.findByRole('button', { name: c.unbind });
    expect(log).toEqual(['verify', 'me', 'read A']);
  });

  it('長く切れた後につながっても、本人が決まるまでは履歴を取らず、解除のボタンも出さない', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { button } = await mountMismatched();
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const res = await base(input, init);
      if (String(input).endsWith('/verify')) onlineManager.setOnline(false);
      return res;
    });
    let answer: (response: Response) => void = () => {};
    me = () => new Promise((resolve) => { answer = resolve; });
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(log).toEqual(['verify']));
    vi.setSystemTime(Date.now() + 31_000);
    await act(async () => { onlineManager.setOnline(true); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(log).toEqual(['verify', 'me']);
    expect(screen.queryByRole('button', { name: c.unbind })).toBeNull();
    await act(async () => answer(json({ ok: true, address: A })));
    await screen.findByRole('button', { name: c.unbind });
    expect(log).toEqual(['verify', 'me', 'read A']);
  });

  it('別の本人に替わった後、元の本人に戻っても、履歴は 1 回だけ取る', async () => {
    const { button, rerender, client } = await mountMismatched();
    wallet.address = B;
    rerender();
    await act(async () => { fireEvent.click(button); });
    await screen.findByRole('button', { name: c.unbind });
    log = [];
    cookie = A;
    wallet.address = A;
    rerender();
    await act(async () => { await client.invalidateQueries({ queryKey: ['siwe', 'me'] }); });
    await waitFor(() => expect(log).toContain('read A'));
    await screen.findByRole('button', { name: c.unbind });
    expect(log.filter((x) => x === 'read A')).toHaveLength(1);
  });

  it('/me を取れなければ失敗と出し、次は署名せずに /me だけを取り直す', async () => {
    const { button } = await mountMismatched();
    me = async () => json({}, 503);
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(c.error));
    expect(log).toEqual(['verify', 'me', 'me']);
    me = async () => json({ ok: true, address: cookie });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: c.signIn })); });
    await screen.findByRole('button', { name: c.unbind });
    expect(log).toEqual(['verify', 'me', 'me', 'me', 'read A']);
  });
});
