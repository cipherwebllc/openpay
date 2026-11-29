import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getAddress, type Address, type Hex } from 'viem';
import type { ReactNode } from 'react';

// relay の hook の入口の守り 2 つ:
//   1. ウォレットのチェーンが画面の支払いのチェーン (deployment) と違うときは、署名を求める前に止める。
//   2. IP 制限 (429) で保持した束縛しない payload は、署名したときの受取先・請求額・チェーンが今の呼び出しと同じときだけ
//      送り直す (違えば送らずに保持を外す)。同じ引数の送り直しは今までどおり送る。
// wagmi は境界モック (兄弟の useJpycEip3009Payment.test.tsx と同じ)。
vi.mock('wagmi', () => ({
  useAccount: vi.fn(),
  usePublicClient: vi.fn(),
  useWalletClient: vi.fn(),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/relay/forwarderConfig', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/relay/forwarderConfig')
  >('@/lib/relay/forwarderConfig');
  return {
    ...actual,
    jpycForwarderFor: vi.fn(() => null),
  };
});
// recover の利用料は境界モック (実 env に依らない決まった値: 2 JPYC と 1% の大きい方)。
const FLOOR_FEE = 2n * 10n ** 18n;
vi.mock('@/lib/relay/recoverFee', () => ({
  recoverFeeValue: (bill: bigint, gasMode: 'customer' | 'merchant') => {
    if (gasMode === 'customer') return FLOOR_FEE;
    const pct = bill / 100n;
    return pct > FLOOR_FEE ? pct : FLOOR_FEE;
  },
  recoverFeeBps: () => 100,
}));

import { useAccount, usePublicClient, useWalletClient } from 'wagmi';
import { jpycForwarderFor } from '@/lib/relay/forwarderConfig';
import { useJpycEip3009Payment } from '@/hooks/useJpycEip3009Payment';
import { defaultDeploymentForSymbol, deploymentsForSymbol, type TokenDeployment } from '@/lib/tokens';
import {
  isFallbackSafeRelayError,
  isRelayIpRateLimitedError,
} from '@/lib/relay/relayResponseError';
import { relayErrorKey } from '@/lib/relay/relayErrorMessage';
import { RELAY_INTENT_PROBE_KEY, RELAY_INTENT_STORAGE_KEY } from '@/lib/paymentIntentStorage';
import { canonicalOrder } from '@/lib/orderBind';
import { mockHook } from '../_helpers/wagmiMock';

const jpycDep = defaultDeploymentForSymbol('jpyc');
// 別のチェーンの JPYC (この画面の支払いとは別のチェーン)。
const otherDep = deploymentsForSymbol('jpyc').find((d) => d.chainId !== jpycDep.chainId) as TokenDeployment;
// checksum に大文字の A–F を含むアドレス (小文字で書いた同じ受取先との比較を確かめるため・数字だけのアドレスは大小文字が無い)。
const MERCHANT: Address = getAddress('0xd8da6bf26964af9d7eed9e03e53415d37aa96045');
const OTHER_MERCHANT: Address = getAddress('0x2222222222222222222222222222222222222222');
const CUSTOMER: Address = getAddress('0x9999999999999999999999999999999999999999');
const FORWARDER: Address = getAddress('0x3333333333333333333333333333333333333333');
const VALUE = 300n * 10n ** 18n;
const SIGNATURE = `0x${'a'.repeat(130)}` as Hex;
const TX = `0x${'b'.repeat(64)}` as Hex;

let signTypedData: ReturnType<typeof vi.fn>;
let fetchSpy: ReturnType<typeof vi.fn>;
let qc: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function relayPosts(): Record<string, unknown>[] {
  return fetchSpy.mock.calls
    .filter(([url]) => url === '/api/relay/jpyc')
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
}

function setWallet(chainId: number | undefined) {
  mockHook(useAccount, { address: CUSTOMER, chainId });
}

async function mountHook(deployment: TokenDeployment = jpycDep) {
  const view = renderHook(({ dep }) => useJpycEip3009Payment(dep), {
    wrapper,
    initialProps: { dep: deployment },
  });
  await waitFor(() => expect(view.result.current.isRestoring).toBe(false));
  return view;
}

// どの mutation も終わる (pending でない) まで待つ。「送っていない」を待ち時間でなく、終わった後の数で確かめる。
async function settled() {
  await waitFor(() =>
    expect(qc.getMutationCache().getAll().every((m) => m.state.status !== 'pending')).toBe(true),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  qc = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
  vi.mocked(jpycForwarderFor).mockReturnValue(null);
  signTypedData = vi.fn().mockResolvedValue(SIGNATURE);
  mockHook(useWalletClient, { data: { signTypedData } });
  mockHook(usePublicClient, { waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: 'success' }) });
  setWallet(jpycDep.chainId);
  fetchSpy = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, txHash: TX }));
  vi.stubGlobal('fetch', fetchSpy);
});

describe('useJpycEip3009Payment — ウォレットのチェーンが画面の支払いのチェーンと違うときは署名を求めない', () => {
  it('前提: 別のチェーンの JPYC の deployment がある (同じ token の address でも chainId が違う)', () => {
    expect(otherDep).toBeDefined();
    expect(otherDep.chainId).not.toBe(jpycDep.chainId);
  });

  it.each([
    ['free (forwarder なし)', null],
    ['recover (forwarder あり)', FORWARDER],
  ])('%s: 署名も POST も保存もせず、unsupported_chain で止まる (送っていないので fallback-safe・汎用の文)', async (_name, forwarder) => {
    vi.mocked(jpycForwarderFor).mockReturnValue(forwarder);
    setWallet(otherDep.chainId);
    const view = await mountHook();

    act(() => view.result.current.mutate({ merchant: MERCHANT, value: VALUE }));
    await waitFor(() => expect(view.result.current.isError).toBe(true));

    expect(view.result.current.error?.message).toBe('unsupported_chain');
    expect(signTypedData).not.toHaveBeenCalled();
    expect(relayPosts()).toHaveLength(0);
    expect(window.sessionStorage.getItem(RELAY_INTENT_STORAGE_KEY)).toBeNull();
    expect(view.result.current.hasActiveIntent).toBe(false);
    expect(isFallbackSafeRelayError(view.result.current.error)).toBe(true);
    expect(relayErrorKey(view.result.current.error as Error)).toBe('errorRelayGeneric');
    view.unmount();
  });

  it('チェーンを合わせた後の押下は、今までどおり署名して送る (止めた試みは何も残さない)', async () => {
    setWallet(otherDep.chainId);
    const view = await mountHook();
    act(() => view.result.current.mutate({ merchant: MERCHANT, value: VALUE }));
    await waitFor(() => expect(view.result.current.isError).toBe(true));

    setWallet(jpycDep.chainId);
    view.rerender({ dep: jpycDep });
    act(() => view.result.current.mutate({ merchant: MERCHANT, value: VALUE }));
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect((signTypedData.mock.calls[0][0] as { domain: { chainId: number } }).domain.chainId).toBe(jpycDep.chainId);
    expect(relayPosts()).toHaveLength(1);
    expect(relayPosts()[0]).toMatchObject({ chainId: jpycDep.chainId, to: MERCHANT });
    view.unmount();
  });

  // チェーンの確かめは、新しい署名の分岐のほかの「送る前の止め」より先に置いた。チェーンが違う入力にほかの止めの条件が
  // 重なると、出る error はチェーンの違いになる (どれも署名も送信もしていない fallback-safe な error・画面の文は汎用)。
  // チェーンが合っていれば、それぞれの error は今までどおり。
  describe('ほかの止めの条件が重なるときの優先順', () => {
    const realSetItem = Storage.prototype.setItem;
    let storageSpy: { mockRestore: () => void } | null = null;
    afterEach(() => {
      storageSpy?.mockRestore();
      storageSpy = null;
    });
    // 復旧の枠も、署名の前の確かめのキーも書けない端末。
    function breakRelayStorage() {
      storageSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
        if (key === RELAY_INTENT_STORAGE_KEY || key === RELAY_INTENT_PROBE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        realSetItem.call(this, key, value);
      });
    }
    type Variables = Parameters<ReturnType<typeof useJpycEip3009Payment>['mutate']>[0];
    const CASES: [string, { forwarder: Address | null; variables: Variables; brokenStorage?: true }][] = [
      // recover で店が利用料を持ち、請求額が利用料以下 (店の受取が 0 以下)。
      ['amount_too_small', { forwarder: FORWARDER, variables: { merchant: MERCHANT, value: FLOOR_FEE, gasMode: 'merchant' } }],
      // forwarder の無いチェーンでのモバイル注文の利用料。
      ['mobile_fee_requires_recover', { forwarder: null, variables: { merchant: MERCHANT, value: VALUE, feeKind: 'storefront' } }],
      // 復旧の枠を書けない端末。
      ['intent_storage_unavailable', { forwarder: null, variables: { merchant: MERCHANT, value: VALUE }, brokenStorage: true }],
    ];

    it.each(CASES)('チェーンが違う + %s の条件 → unsupported_chain が先 (署名も POST もしない)', async (_code, { forwarder, variables, brokenStorage }) => {
      vi.mocked(jpycForwarderFor).mockReturnValue(forwarder);
      setWallet(otherDep.chainId);
      const view = await mountHook();
      if (brokenStorage) breakRelayStorage();

      act(() => view.result.current.mutate(variables));
      await waitFor(() => expect(view.result.current.isError).toBe(true));

      expect(view.result.current.error?.message).toBe('unsupported_chain');
      expect(signTypedData).not.toHaveBeenCalled();
      expect(relayPosts()).toHaveLength(0);
      view.unmount();
    });

    it.each(CASES)('チェーンが合っていれば、%s は今までどおり (署名も POST もしない)', async (code, { forwarder, variables, brokenStorage }) => {
      vi.mocked(jpycForwarderFor).mockReturnValue(forwarder);
      const view = await mountHook();
      if (brokenStorage) breakRelayStorage();

      act(() => view.result.current.mutate(variables));
      await waitFor(() => expect(view.result.current.isError).toBe(true));

      expect(view.result.current.error?.message).toBe(code);
      expect(signTypedData).not.toHaveBeenCalled();
      expect(relayPosts()).toHaveLength(0);
      view.unmount();
    });

    // 束縛した注文: 注文のチェーン (= 画面のチェーン) とウォレットのチェーンが違うと、束縛の不一致とチェーンの不一致の両方が
    // 成り立つ。先に出るのは今までどおり束縛の不一致。
    it('束縛した注文でチェーンが違うときは、今までどおり order_binding_mismatch が先 (署名も POST もしない)', async () => {
      setWallet(otherDep.chainId);
      const view = await mountHook();
      const order = canonicalOrder({
        chainId: jpycDep.chainId,
        tokenAddress: jpycDep.address,
        merchant: MERCHANT,
        handle: 'alice',
        orderId: 'bound-order',
        items: [{ name: 'Tea', qty: 1, price: '300' }],
        statusToken: 's'.repeat(43),
      });
      // 前提: 両方の条件が成り立つ入力。
      expect(order.chainId).not.toBe(otherDep.chainId);
      expect(otherDep.chainId).not.toBe(jpycDep.chainId);

      act(() => view.result.current.mutate({ merchant: MERCHANT, value: VALUE, order }));
      await waitFor(() => expect(view.result.current.isError).toBe(true));

      expect(view.result.current.error?.message).toBe('order_binding_mismatch');
      expect(signTypedData).not.toHaveBeenCalled();
      expect(relayPosts()).toHaveLength(0);
      view.unmount();
    });

    it('ウォレットが未接続なら、チェーンの確かめより先に wallet_not_connected (今までどおり)', async () => {
      mockHook(useAccount, { address: undefined, chainId: undefined });
      const view = await mountHook();
      act(() => view.result.current.mutate({ merchant: MERCHANT, value: VALUE }));
      await waitFor(() => expect(view.result.current.isError).toBe(true));
      expect(view.result.current.error?.message).toBe('wallet_not_connected');
      view.unmount();
    });
  });

  it('保持した payload の送り直しは、ウォレットのチェーンを切り替えた後でも止めない (署名したときのチェーンで送る)', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(429, { ok: false, error: 'ip_rate_limited' }));
    const view = await mountHook();
    act(() => view.result.current.mutate({ merchant: MERCHANT, value: VALUE }));
    await waitFor(() => expect(isRelayIpRateLimitedError(view.result.current.error)).toBe(true));

    setWallet(otherDep.chainId);
    view.rerender({ dep: jpycDep });
    act(() => view.result.current.retryRelay());
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(relayPosts()).toHaveLength(2);
    expect(relayPosts()[1]).toEqual(relayPosts()[0]);
    view.unmount();
  });
});

describe('useJpycEip3009Payment — IP 制限で保持した payload は、署名したときと同じ支払いのときだけ送り直す', () => {
  it('前提: MERCHANT の checksum は大文字を含み、小文字で書いた文字列とは違う', () => {
    expect(MERCHANT).not.toBe(MERCHANT.toLowerCase());
  });

  // IP 制限 (429) で payload を保持した状態にする (署名 1 回・POST 1 本・保存した枠は外れている)。
  async function retainAfterRateLimit(
    variables: Parameters<ReturnType<typeof useJpycEip3009Payment>['mutate']>[0],
  ) {
    fetchSpy.mockResolvedValueOnce(jsonResponse(429, { ok: false, error: 'ip_rate_limited' }));
    const view = await mountHook();
    act(() => view.result.current.mutate(variables));
    await waitFor(() => expect(isRelayIpRateLimitedError(view.result.current.error)).toBe(true));
    expect(view.result.current.hasActiveIntent).toBe(true);
    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(relayPosts()).toHaveLength(1);
    return view;
  }

  it.each([
    ['別の受取先 (別のお店)', { merchant: OTHER_MERCHANT, value: VALUE }],
    ['別の請求額', { merchant: MERCHANT, value: VALUE + 1n }],
  ])('%s の引数で呼ばれたら、保持した payload を送らずに保持を外し、次の押下は新しい署名で今の支払いを送る', async (_name, next) => {
    const view = await retainAfterRateLimit({ merchant: MERCHANT, value: VALUE });

    act(() => view.result.current.mutate(next));
    await waitFor(() => expect(view.result.current.error?.message).toBe('order_binding_mismatch'));
    await settled();
    // 保持した payload (前の支払い) は送っていない・新しい署名も求めていない。
    expect(relayPosts()).toHaveLength(1);
    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(view.result.current.hasActiveIntent).toBe(false);
    expect(isFallbackSafeRelayError(view.result.current.error)).toBe(true);

    act(() => view.result.current.mutate(next));
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));
    expect(signTypedData).toHaveBeenCalledTimes(2);
    expect(relayPosts()).toHaveLength(2);
    expect(relayPosts()[1]).toMatchObject({ to: next.merchant, value: next.value.toString() });
    view.unmount();
  });

  it('画面のチェーン (deployment) が変わった後の retryRelay は、保持した payload を送らない', async () => {
    const view = await retainAfterRateLimit({ merchant: MERCHANT, value: VALUE });

    setWallet(otherDep.chainId);
    view.rerender({ dep: otherDep });
    await waitFor(() => expect(view.result.current.isRestoring).toBe(false));
    act(() => view.result.current.retryRelay());
    await waitFor(() => expect(view.result.current.error?.message).toBe('order_binding_mismatch'));
    await settled();

    expect(relayPosts()).toHaveLength(1);
    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(view.result.current.hasActiveIntent).toBe(false);
    view.unmount();
  });

  it.each([
    ['retryRelay', (relay: ReturnType<typeof useJpycEip3009Payment>) => relay.retryRelay()],
    ['同じ引数の mutate', (relay: ReturnType<typeof useJpycEip3009Payment>) => relay.mutate({ merchant: MERCHANT, value: VALUE })],
    // address の大文字・小文字の違いは同じ受取先 (MERCHANT は checksum に大文字を含む)。
    ['受取先を小文字で書いた同じ引数の mutate', (relay: ReturnType<typeof useJpycEip3009Payment>) =>
      relay.mutate({ merchant: MERCHANT.toLowerCase() as Address, value: VALUE })],
  ])('同じ支払いの送り直し (%s) は、今までどおり同じ payload を送る (署名は 1 回)', async (_name, resend) => {
    const view = await retainAfterRateLimit({ merchant: MERCHANT, value: VALUE });

    act(() => resend(view.result.current));
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(relayPosts()).toHaveLength(2);
    expect(relayPosts()[1]).toEqual(relayPosts()[0]);
    expect(view.result.current.hasActiveIntent).toBe(false);
    view.unmount();
  });

  // recover で店が利用料を持つ (gasMode=merchant) と、署名した intent の merchantValue は請求額から利用料を引いた額になる。
  // 比べるのは請求額どうし (引数の value) で、同じ支払いの送り直しを止めない。
  it('recover (gasMode=merchant): 請求額と intent の受取額が違っても、同じ支払いの retryRelay は送る', async () => {
    vi.mocked(jpycForwarderFor).mockReturnValue(FORWARDER);
    const view = await retainAfterRateLimit({ merchant: MERCHANT, value: VALUE, gasMode: 'merchant' });
    expect(relayPosts()[0]).toMatchObject({ merchantValue: (VALUE - VALUE / 100n).toString(), feeValue: (VALUE / 100n).toString() });

    act(() => view.result.current.retryRelay());
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(relayPosts()).toHaveLength(2);
    expect(relayPosts()[1]).toEqual(relayPosts()[0]);
    view.unmount();
  });
});
