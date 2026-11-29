import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useEffect, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { numberToHex, type Address, type Hex } from 'viem';
import { baseSepolia } from 'viem/chains';
import {
  WagmiProvider,
  createConfig,
  createConnector,
  http,
  type ResolvedRegister,
} from 'wagmi';
import { connect } from 'wagmi/actions';
import { loadStandardIntent } from '@/lib/paymentIntentStorage';
import { standardWalletRequestElsewhere } from '@/lib/standardPaymentOutstanding';

// 通常決済の hook は、同じ描画のうちに、ウォレットへの要求を出す入口 (mutate・retryFee) を 2 回通さない。
//
// 入口の守り (phase・保存された印) は描画のときの値なので、同じ描画のうちの 2 回目の呼び出しには効かない。同じ tick の
// 二度押しでウォレットへの要求が 2 つ出て、両方承認されると送金が 2 本になる。印は「要求を出した描画の番号」で、次の描画で
// 自然に外れる (外す処理が無い) ので、拒否・失敗・receipt の失敗のどれの後も払い直せる。
//
// 兄弟の useStandardPayment.unmount.test.tsx と同じく、wagmi の useWriteContract は本物のまま使う (本物の writeContract・
// TanStack Query の Mutation)。mock は境界だけ: ウォレット (EIP-1193 の request = 承認まで止めておける promise) と receipt の照会。
type MockReceipt = {
  status: 'success' | 'reverted';
  blockNumber: bigint;
  transactionHash: Hex;
  from: Address;
  logs: [];
};
type ReceiptState = {
  data: MockReceipt | undefined;
  error: Error | null;
  isSuccess: boolean;
  isError: boolean;
  refetch: () => void;
};
const NO_RECEIPT: ReceiptState = {
  data: undefined,
  error: null,
  isSuccess: false,
  isError: false,
  refetch: () => {},
};
const receiptByHash = new Map<Hex, ReceiptState>();
const useAccountMock = vi.fn();
const publicClientMock = { getTransactionReceipt: vi.fn() };

vi.mock('wagmi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('wagmi')>();
  return {
    ...actual,
    useAccount: () => useAccountMock(),
    usePublicClient: () => publicClientMock,
    useWaitForTransactionReceipt: ({ hash }: { hash: Hex | undefined }) =>
      (hash !== undefined ? receiptByHash.get(hash) : undefined) ?? NO_RECEIPT,
  };
});

// paymentLog は fire-and-forget で外部 HTTP を打つ (兄弟 test と同じ境界)。
vi.mock('@/lib/paymentLog', () => ({
  logPaymentEvent: vi.fn(),
  buildPaymentLogEvent: (ctx: object, outcome: object) => ({ ...ctx, ...outcome }),
}));

import {
  useStandardPayment,
  type StandardPaymentParams,
} from '@/hooks/useStandardPayment';

const CHAIN_ID = baseSepolia.id;
const TOKEN: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const MERCHANT: Address = '0x1111111111111111111111111111111111111111';
const FEE_RECEIVER: Address = '0xdead000000000000000000000000000000001234';
const CUSTOMER: Address = '0x9999999999999999999999999999999999999999';
const MERCHANT_TX: Hex = `0x${'a'.repeat(64)}`;
const SECOND_MERCHANT_TX: Hex = `0x${'c'.repeat(64)}`;

const PARAMS: StandardPaymentParams = {
  tokenAddress: TOKEN,
  merchant: MERCHANT,
  merchantAmount: 9_950_000n,
  feeReceiver: FEE_RECEIVER,
  feeAmount: 50_000n,
  saleAmount: 10_000_000n,
  chainId: CHAIN_ID,
};
const PARAMS_NO_FEE: StandardPaymentParams = { ...PARAMS, feeAmount: 0n };

// ウォレットに届いた送金の要求 (eth_sendTransaction)。approve・reject・fail を呼ぶまで止まる。
type WalletSend = {
  tx: { to?: string; data?: string; from?: string };
  approve: (hash: Hex) => void;
  // EIP-1193 のユーザーの拒否 (code 4001)。
  reject: () => void;
  // 拒否でない送信の失敗 (RPC の内部 error)。
  fail: () => void;
  settled: boolean;
};
let walletSends: WalletSend[] = [];

function walletRequest({
  method,
  params,
}: {
  method: string;
  params?: unknown;
}): Promise<unknown> {
  if (method === 'eth_chainId') return Promise.resolve(numberToHex(CHAIN_ID));
  if (method === 'eth_sendTransaction') {
    return new Promise<Hex>((resolve, reject) => {
      const send: WalletSend = {
        tx: (params as WalletSend['tx'][])[0],
        approve: (hash) => {
          send.settled = true;
          resolve(hash);
        },
        reject: () => {
          send.settled = true;
          reject(Object.assign(new Error('User rejected the request.'), { code: 4001 }));
        },
        fail: () => {
          send.settled = true;
          reject(Object.assign(new Error('Internal JSON-RPC error.'), { code: -32603 }));
        },
        settled: false,
      };
      walletSends.push(send);
    });
  }
  return Promise.reject(new Error(`unexpected wallet method: ${method}`));
}

const NO_HOOK = {};
const outstandingRequest = () => standardWalletRequestElsewhere(NO_HOOK);

const testWallet = createConnector<{ request: typeof walletRequest }>(() => ({
  id: 'test-wallet',
  name: 'Test Wallet',
  type: 'test-wallet',
  connect: (async () => ({
    accounts: [CUSTOMER],
    chainId: CHAIN_ID,
  })) as never,
  disconnect: async () => {},
  getAccounts: async () => [CUSTOMER],
  getChainId: async () => CHAIN_ID,
  getProvider: async () => ({ request: walletRequest }),
  isAuthorized: async () => true,
  onAccountsChanged: () => {},
  onChainChanged: () => {},
  onDisconnect: () => {},
}));

async function makeTab() {
  const config = createConfig({
    chains: [baseSepolia],
    connectors: [testWallet],
    multiInjectedProviderDiscovery: false,
    storage: null,
    transports: { [baseSepolia.id]: http('http://127.0.0.1:9') },
  });
  await connect(config, { connector: config.connectors[0] });
  const providerConfig = config as unknown as ResolvedRegister['config'];
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <WagmiProvider config={providerConfig} reconnectOnMount={false}>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </WagmiProvider>
    );
  }
  async function mountScreen(options: { reactStrictMode?: boolean } = {}) {
    const view = renderHook(() => useStandardPayment(), {
      wrapper: Wrapper,
      ...options,
    });
    await waitFor(() => expect(view.result.current.isRestoring).toBe(false));
    return view;
  }
  // 作った順の mutation の状態 (ウォレットへ出した要求の数は、作られた mutation の数でも確かめる)。
  const mutationStatuses = () =>
    queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state.status);
  return { mountScreen, mutationStatuses, Wrapper };
}

type Screen = Awaited<ReturnType<Awaited<ReturnType<typeof makeTab>>['mountScreen']>>;

function receipt(hash: Hex, status: 'success' | 'reverted', blockNumber: bigint): ReceiptState {
  return {
    data: { status, blockNumber, transactionHash: hash, from: CUSTOMER, logs: [] },
    error: null,
    isSuccess: true,
    isError: false,
    refetch: () => {},
  };
}

beforeEach(() => {
  window.sessionStorage.clear();
  receiptByHash.clear();
  walletSends = [];
  useAccountMock.mockReturnValue({ address: CUSTOMER });
  publicClientMock.getTransactionReceipt = vi
    .fn()
    .mockRejectedValue(new Error('rpc receipt fetch failed'));
});

// 登録簿 (lib/standardPaymentOutstanding) は module の範囲なので、ウォレットに残った要求を拒否で解決してから次の test へ進む。
afterEach(async () => {
  for (const send of walletSends) {
    if (!send.settled) send.reject();
  }
  await waitFor(() => expect(outstandingRequest()).toBeNull());
});

async function waitForWalletSends(count: number) {
  await waitFor(() => expect(walletSends).toHaveLength(count));
}

// 「2 本目が無い」は待ち時間だけでなく、作られた mutation の数 (= writeContract の回数) でも確かめる。
async function expectNoMoreWalletSends(tab: Awaited<ReturnType<typeof makeTab>>, count: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(walletSends).toHaveLength(count);
  expect(tab.mutationStatuses()).toHaveLength(count);
}

// 同じ描画のうちの二度押し (再描画を挟まない 2 回の呼び出し)。
function mutateTwice(view: Screen, params: StandardPaymentParams) {
  act(() => {
    view.result.current.mutate(params);
    view.result.current.mutate(params);
  });
}

// merchant を送って mine まで進め、自動の利用料の確認をウォレットで拒否して fee-error にする (要求は merchant・fee の 2 つ)。
async function advanceToFeeError(view: Screen) {
  act(() => view.result.current.mutate(PARAMS));
  await waitForWalletSends(1);
  await act(async () => {
    walletSends[0].approve(MERCHANT_TX);
  });
  await waitFor(() => expect(view.result.current.phase).toBe('merchant-mining'));
  receiptByHash.set(MERCHANT_TX, receipt(MERCHANT_TX, 'success', 100n));
  view.rerender();
  await waitForWalletSends(2);
  await act(async () => {
    walletSends[1].reject();
  });
  await waitFor(() => expect(view.result.current.phase).toBe('fee-error'));
}

describe('useStandardPayment: 同じ描画のうちの 2 回目の呼び出しは、ウォレットへの要求にしない', () => {
  it('mutate を同じ tick に 2 回呼んでも、ウォレットへの要求 (writeContract) は 1 回', async () => {
    const tab = await makeTab();
    const view = await tab.mountScreen();
    mutateTwice(view, PARAMS_NO_FEE);
    await waitForWalletSends(1);
    await expectNoMoreWalletSends(tab, 1);
    expect(view.result.current.phase).toBe('merchant-sending');

    // 1 回目の要求は、今までどおり最後まで進む (承認 → 印 → mine → 完了)。
    await act(async () => {
      walletSends[0].approve(MERCHANT_TX);
    });
    await waitFor(() => expect(view.result.current.phase).toBe('merchant-mining'));
    expect(loadStandardIntent()).toMatchObject({ stage: 'merchant', merchantTxHash: MERCHANT_TX });
    receiptByHash.set(MERCHANT_TX, receipt(MERCHANT_TX, 'success', 100n));
    view.rerender();
    await waitFor(() => expect(view.result.current.phase).toBe('success'));
    expect(walletSends).toHaveLength(1);
    view.unmount();
  });

  it('別の引数の 2 回目も送らず、1 回目の内容を書き換えない', async () => {
    const tab = await makeTab();
    const view = await tab.mountScreen();
    const other: StandardPaymentParams = { ...PARAMS_NO_FEE, merchant: FEE_RECEIVER, merchantAmount: 1n };
    act(() => {
      view.result.current.mutate(PARAMS_NO_FEE);
      view.result.current.mutate(other);
    });
    await waitForWalletSends(1);
    await expectNoMoreWalletSends(tab, 1);
    expect(view.result.current.lastSubmittedParams).toEqual(PARAMS_NO_FEE);
    view.unmount();
  });

  it.each([
    ['ウォレットの拒否', (send: WalletSend) => send.reject()],
    ['送信の失敗 (拒否でない)', (send: WalletSend) => send.fail()],
  ])('%s の後は、もう一度払える (二度押しの後でも)', async (_name, settle) => {
    const tab = await makeTab();
    const view = await tab.mountScreen();
    mutateTwice(view, PARAMS_NO_FEE);
    await waitForWalletSends(1);
    await act(async () => {
      settle(walletSends[0]);
    });
    await waitFor(() => expect(view.result.current.phase).toBe('merchant-error'));

    act(() => view.result.current.mutate(PARAMS_NO_FEE));
    await waitForWalletSends(2);
    await act(async () => {
      walletSends[1].approve(SECOND_MERCHANT_TX);
    });
    await waitFor(() => expect(view.result.current.phase).toBe('merchant-mining'));
    expect(loadStandardIntent()).toMatchObject({ stage: 'merchant', merchantTxHash: SECOND_MERCHANT_TX });
    view.unmount();
  });

  it('receipt が revert で確定した後は、もう一度払える', async () => {
    const tab = await makeTab();
    const view = await tab.mountScreen();
    mutateTwice(view, PARAMS_NO_FEE);
    await waitForWalletSends(1);
    await act(async () => {
      walletSends[0].approve(MERCHANT_TX);
    });
    await waitFor(() => expect(view.result.current.phase).toBe('merchant-mining'));
    receiptByHash.set(MERCHANT_TX, receipt(MERCHANT_TX, 'reverted', 100n));
    view.rerender();
    await waitFor(() => expect(view.result.current.phase).toBe('merchant-error'));
    expect(loadStandardIntent()).toBeNull();

    act(() => view.result.current.mutate(PARAMS_NO_FEE));
    await waitForWalletSends(2);
    view.unmount();
  });

  it('retryFee を同じ tick に 2 回呼んでも、利用料の要求は 1 回・拒否の後はまた送り直せる', async () => {
    const tab = await makeTab();
    const view = await tab.mountScreen();
    await advanceToFeeError(view);

    act(() => {
      view.result.current.retryFee();
      view.result.current.retryFee();
    });
    await waitForWalletSends(3);
    await expectNoMoreWalletSends(tab, 3);
    expect(view.result.current.phase).toBe('fee-sending');

    await act(async () => {
      walletSends[2].reject();
    });
    await waitFor(() => expect(view.result.current.phase).toBe('fee-error'));
    act(() => view.result.current.retryFee());
    await waitForWalletSends(4);
    view.unmount();
  });

  it('StrictMode の mount → unmount → mount の後も、1 回目は通り、同じ tick の 2 回目だけ送らず、拒否の後は払い直せる', async () => {
    const tab = await makeTab();
    const effectRuns: string[] = [];
    // wrapper の中の <StrictMode> は効果を二重にしない。renderHook の reactStrictMode を使い、同じ component に置いた
    // 見張りの effect で、mount → unmount → mount が実際に起きたことを確かめる。
    const view = renderHook(
      () => {
        useEffect(() => {
          effectRuns.push('mount');
          return () => {
            effectRuns.push('unmount');
          };
        }, []);
        return useStandardPayment();
      },
      { wrapper: tab.Wrapper, reactStrictMode: true },
    );
    await waitFor(() => expect(view.result.current.isRestoring).toBe(false));
    expect(effectRuns).toEqual(['mount', 'unmount', 'mount']);

    mutateTwice(view, PARAMS_NO_FEE);
    await waitForWalletSends(1);
    await expectNoMoreWalletSends(tab, 1);
    await act(async () => {
      walletSends[0].reject();
    });
    await waitFor(() => expect(view.result.current.phase).toBe('merchant-error'));
    act(() => view.result.current.mutate(PARAMS_NO_FEE));
    await waitForWalletSends(2);
    view.unmount();
  });

  // 止めるのは同じ描画のうちの 2 回目だけ。次の描画からの送り直し (要求が出たままの間の reset → 新しい試み) は、
  // 今までどおり通る (兄弟の unmount・dataSuffix の test が前提にしている動き)。
  it('次の描画からの送り直しは、今までどおり新しい要求になる', async () => {
    const tab = await makeTab();
    const view = await tab.mountScreen();
    act(() => view.result.current.mutate(PARAMS_NO_FEE));
    await waitForWalletSends(1);
    act(() => view.result.current.mutate(PARAMS_NO_FEE));
    await waitForWalletSends(2);
    view.unmount();
  });
});
