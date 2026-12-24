// 押したときと別の口座がつながったら、署名を求めずに止める (lib/walletErrors.ts)。
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const wallet = vi.hoisted(() => ({
  address: '' as string,
  chainId: 0,
  sign: vi.fn(),
  // wagmi の戻り値は render ごとに同じ物を返す。
  client: { data: {} as Record<string, unknown> },
  publicClient: {},
}));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: wallet.address, chainId: wallet.chainId, isConnected: true }),
  usePublicClient: () => wallet.publicClient,
  useWalletClient: () => wallet.client,
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { useJpycEip3009Payment } from '@/hooks/useJpycEip3009Payment';
import { PaymentWalletChangedError } from '@/lib/walletErrors';
import { defaultDeploymentForSymbol } from '@/lib/tokens';

const DEPLOYMENT = defaultDeploymentForSymbol('jpyc');
const A = '0x9999999999999999999999999999999999999999';
const B = '0x8888888888888888888888888888888888888888';
const PARAMS = { merchant: '0x1111111111111111111111111111111111111111', value: 1000n * 10n ** 18n } as const;
const ok = () => new Response(JSON.stringify({ ok: true, txHash: `0x${'b'.repeat(64)}` }), { status: 200 });
const fetchMock = vi.fn(async () => ok());

let client: QueryClient;
function mount() {
  client = new QueryClient();
  return renderHook(() => useJpycEip3009Payment(DEPLOYMENT), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}
type View = ReturnType<typeof mount>;
const ready = (view: View) => waitFor(() => expect(view.result.current.isRestoring).toBe(false));
// 押下が mutation になり、口座の違いで止まった (始まっていないだけの状態では通らない)。
const stopped = async (view: View) => {
  await waitFor(() => {
    const all = client.getMutationCache().getAll();
    expect(all).toHaveLength(1);
    expect(all[0].state.error).toBeInstanceOf(PaymentWalletChangedError);
    expect(view.result.current.stoppedAttempt).toBe(all[0].state.error);
  });
};
const switchTo = (view: View, address: string) => {
  wallet.address = address;
  view.rerender();
};
const signedBy = () => wallet.sign.mock.calls.map(([typed]) => (typed as { account: string }).account);

beforeEach(() => {
  wallet.address = A;
  wallet.chainId = DEPLOYMENT.chainId;
  wallet.sign.mockReset().mockResolvedValue(`0x${'a'.repeat(130)}`);
  wallet.client.data = { signTypedData: wallet.sign };
  fetchMock.mockReset().mockImplementation(async () => ok());
  vi.stubGlobal('fetch', fetchMock);
  window.sessionStorage.clear();
});
afterEach(() => {
  act(() => onlineManager.setOnline(true));
  vi.unstubAllGlobals();
});

describe('useJpycEip3009Payment: 押した後で口座が替わったとき', () => {
  async function pressOffline() {
    const view = mount();
    await ready(view);
    act(() => onlineManager.setOnline(false));
    act(() => view.result.current.mutate(PARAMS));
    await waitFor(() => expect(view.result.current.isPaused).toBe(true));
    return view;
  }

  it('offline で押して口座を替え、online に戻っても、署名を求めず送らず、エラーも出さない。もう一度押せば今の口座で払える', async () => {
    const view = await pressOffline();
    switchTo(view, B);
    act(() => onlineManager.setOnline(true));
    await stopped(view);
    expect(wallet.sign).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(view.result.current).toMatchObject({ error: null, isError: false, hasActiveIntent: false, lastSignedFrom: undefined });

    act(() => view.result.current.mutate(PARAMS));
    await waitFor(() => expect(view.result.current.data?.success).toBe(true));
    expect(signedBy()).toEqual([B]);
  });

  it('同じ口座のまま、または元の口座に戻してから online に戻れば、今までどおり続ける', async () => {
    const view = await pressOffline();
    switchTo(view, B);
    switchTo(view, A);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(view.result.current.data?.success).toBe(true));
    expect(signedBy()).toEqual([A]);
  });

  it('復旧の枠を読む前の押下も、流すときに口座が替わっていれば止める', async () => {
    const view = mount();
    expect(view.result.current.isRestoring).toBe(true);
    act(() => view.result.current.mutate(PARAMS));
    switchTo(view, B);
    await ready(view);
    await stopped(view);
    expect(wallet.sign).not.toHaveBeenCalled();
    expect(view.result.current.error).toBeNull();
  });

  it('替わった後の口座の client がまだ無くても、未接続の失敗にせずに止める', async () => {
    const view = await pressOffline();
    wallet.client.data = undefined as never;
    switchTo(view, B);
    act(() => onlineManager.setOnline(true));
    await stopped(view);
    expect(view.result.current.error).toBeNull();
  });

  it('保留中の mutateAsync は断り、先に押した試みの口座を上書きしない', async () => {
    const view = await pressOffline();
    switchTo(view, B);
    await expect(view.result.current.mutateAsync(PARAMS)).rejects.toThrow('payment_in_progress');
    act(() => onlineManager.setOnline(true));
    await stopped(view);
    expect(wallet.sign).not.toHaveBeenCalled();
  });

  it('口座の表記 (大文字・小文字) が違うだけなら止めない', async () => {
    const mixed = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
    wallet.address = mixed;
    const view = await pressOffline();
    switchTo(view, mixed.toLowerCase());
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(view.result.current.data?.success).toBe(true));
  });

  it('準備を待つ間に口座が替わった後で、押したときの描画の mutate が呼ばれても止める', async () => {
    const view = mount();
    await ready(view);
    const pressed = view.result.current.mutate;
    switchTo(view, B);
    act(() => pressed(PARAMS));
    await stopped(view);
    expect(wallet.sign).not.toHaveBeenCalled();
  });

  it('IP 制限の後の再送は、口座が替わっていても、署名し直さずに同じ payload を送る', async () => {
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: 'ip_rate_limited' }), { status: 429 }));
    const view = mount();
    await ready(view);
    act(() => view.result.current.mutate(PARAMS));
    await waitFor(() => expect(view.result.current.isError).toBe(true));
    // 押したときと動くときで口座が違っても、保持した payload は止めない。
    act(() => onlineManager.setOnline(false));
    act(() => view.result.current.retryRelay());
    await waitFor(() => expect(view.result.current.isPaused).toBe(true));
    switchTo(view, B);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(view.result.current.data?.success).toBe(true));
    expect(signedBy()).toEqual([A]);
    const bodies = (fetchMock.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => init.body);
    expect(bodies[1]).toBe(bodies[0]);
  });
});
