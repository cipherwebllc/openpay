// ウォレットを切断してつなぎ直しても、済んだ (または進行中の) 別チェーン払いの結果が残り、もう一度送れないこと。
// 実物の CrossChainHint / useCrossChainPayment を、/pay・/tip の実フォームに載せて確かめる (送金の実行だけ mock)。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useLayoutEffect } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  arbitrumSepolia,
  avalancheFuji,
  baseSepolia,
  optimismSepolia,
  polygonAmoy,
  sepolia,
  unichainSepolia,
} from 'viem/chains';
import { pad, type Address } from 'viem';

const readContractByChain = new Map<number, bigint>();
function setReadContractByChain(map: Record<number, bigint>) {
  readContractByChain.clear();
  for (const [k, v] of Object.entries(map)) {
    readContractByChain.set(Number(k), v);
  }
}

vi.mock('viem', async () => {
  const actual = await vi.importActual<typeof import('viem')>('viem');
  return {
    ...actual,
    createPublicClient: vi.fn((opts: { chain: { id: number } }) => ({
      readContract: vi.fn(async () => {
        const v = readContractByChain.get(opts.chain.id);
        if (v === undefined) {
          throw new Error(
            `test setup missing readContract balance for chainId ${opts.chain.id}`,
          );
        }
        return v;
      }),
    })),
  };
});

vi.mock('wagmi', () => ({
  useWriteContract: vi.fn(() => ({ data: undefined, error: null, isPending: false, writeContract: vi.fn(), reset: vi.fn() })),
  useWaitForTransactionReceipt: vi.fn(() => ({ data: undefined, error: null, isSuccess: false, isError: false, refetch: vi.fn() })),
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useWalletClient: vi.fn(),
  usePublicClient: vi.fn(),
  useSwitchChain: vi.fn(),
  useConnect: vi.fn(() => ({
    connectors: [],
    connect: vi.fn(),
    isPending: false,
    error: null,
  })),
  useDisconnect: vi.fn(() => ({ disconnect: vi.fn() })),
}));

vi.mock('next/navigation', async (actual) => ({
  ...await actual<object>(),
  useSearchParams: () => new URLSearchParams('to=0x2222222222222222222222222222222222222222&token=usdc&chain=base&amount=1'),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/pay',
}));
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

const logPostMock = vi.fn();
vi.mock('@/lib/paymentLog', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/paymentLog')>('@/lib/paymentLog');
  return {
    ...actual,
    logPaymentEvent: (...args: unknown[]) => logPostMock(...args),
  };
});

// TipForm 内部の Pimlico 系 hook は boundary mock (個別 test file で個別検証済)。
vi.mock('@/hooks/useSmartAccount', () => ({ useSmartAccount: vi.fn() }));
vi.mock('@/hooks/useBatchPayment', () => ({ useBatchPayment: vi.fn() }));
vi.mock('@/hooks/useGasQuoteUsdc', () => ({ useGasQuoteUsdc: vi.fn() }));
vi.mock('@/hooks/useGasQuoteJpyc', () => ({ useGasQuoteJpyc: vi.fn() }));
vi.mock('@/lib/pimlico', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/pimlico')>('@/lib/pimlico');
  return {
    ...actual,
    resolvePaymasterMode: vi.fn(actual.resolvePaymasterMode),
  };
});

import {
  useAccount,
  useReadContract,
  usePublicClient,
  useSwitchChain,
  useWalletClient,
} from 'wagmi';
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useBatchPayment } from '@/hooks/useBatchPayment';
import { useGasQuoteUsdc } from '@/hooks/useGasQuoteUsdc';
import { useGasQuoteJpyc } from '@/hooks/useGasQuoteJpyc';
import { resolvePaymasterMode } from '@/lib/pimlico';
// ConnectButton は実物だと jsdom で重い wagmi graph を render 評価し worker OOM
// (memory:paymentform-oom-rootcause)。軽量 stub に差し替え (CrossChainHint は実物のまま統合検証)。
vi.mock('@/components/ConnectButton', async () => ({
  ConnectButton: (await import('../_helpers/connectButtonStub')).ConnectButtonStub,
}));
vi.mock('@/lib/crossChain/execute', async (actual) => ({
  ...await actual<typeof import('@/lib/crossChain/execute')>(),
  executeCctpTransfer: vi.fn(),
}));
import { executeCctpTransfer } from '@/lib/crossChain/execute';
import { saveResumeStateStrict } from '@/lib/crossChain/resumeStore';
import { gatewayAttestation, gatewaySpec } from '../fixtures/gateway';
import { PaymentForm } from '@/components/PaymentForm';
import { TipForm } from '@/components/TipForm';
import type { TipParams } from '@/lib/url';

const CREATOR: Address = '0x2222222222222222222222222222222222222222';
const FAN: Address = '0x1234567890123456789012345678901234567890';

// CROSS_CHAIN_TARGETS は testnet env で 7 chain。全てに balance を設定しないと
// balance.ts の readContract が "test setup missing" を throw する。
const ALL_CHAIN_IDS = [
  baseSepolia.id,
  polygonAmoy.id,
  arbitrumSepolia.id,
  optimismSepolia.id,
  sepolia.id,
  avalancheFuji.id,
  unichainSepolia.id,
];

// execute.ts の ensureWalletChain が switch 後に getChainId() を poll するため、
// wallet を merchant 受取チェーン開始で模し、switchChainAsync が更新する state を読む。
let mockWalletChainId: number = baseSepolia.id;

function makeWalletClient() {
  return {
    chain: { id: baseSepolia.id },
    getChainId: vi.fn(async () => mockWalletChainId),
  };
}

function makePublicClient() {
  return { getBlockNumber: vi.fn(async () => 1000n) };
}

function setupConnected(address: Address = FAN) {
  vi.mocked(useAccount).mockReturnValue({
    address,
    isConnected: true,
    chainId: baseSepolia.id,
  } as never);
  vi.mocked(useWalletClient).mockReturnValue({
    data: makeWalletClient(),
    isLoading: false,
  } as never);
  vi.mocked(usePublicClient).mockReturnValue(makePublicClient() as never);
  vi.mocked(useSwitchChain).mockReturnValue({
    switchChain: vi.fn(),
    switchChainAsync: vi.fn(async ({ chainId }: { chainId: number }) => {
      mockWalletChainId = chainId;
    }),
    isPending: false,
  } as never);
  // useErc20BalanceAndChain が直接呼ぶ wagmi の useReadContract (チェーン上 USDC
  // balance)。CrossChainHint 経路の readContract は viem mock 側で別途設定。
  vi.mocked(useReadContract).mockReturnValue({
    data: 10_000_000n,
    isLoading: false,
    error: null,
  } as never);
  vi.mocked(useSmartAccount).mockReturnValue({
    data: { smartAccountClient: {}, pimlicoClient: {} },
    isLoading: false,
    error: null,
  } as never);
  vi.mocked(useBatchPayment).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
    isSuccess: false,
    isError: false,
    data: undefined,
    error: null,
  } as never);
  const gasState = {
    data: { gasAmount: 100_000n },
    isLoading: false,
    isError: false,
    error: null,
  };
  vi.mocked(useGasQuoteUsdc).mockReturnValue(gasState as never);
  vi.mocked(useGasQuoteJpyc).mockReturnValue(gasState as never);
}

const USDC_PARAMS: TipParams = {
  mode: 'gasless',
  to: CREATOR,
  token: 'usdc',
  chain: 'base',
  presets: ['1', '5', '10'],
};

beforeEach(() => {
  vi.clearAllMocks();
  logPostMock.mockClear();
  readContractByChain.clear();
  mockWalletChainId = baseSepolia.id;
  vi.mocked(resolvePaymasterMode).mockImplementation(() => 'sponsorship');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const DONE = {
  path: 'cctp-v2', sourceChainId: polygonAmoy.id, destChainId: baseSepolia.id,
  burnTxHash: `0x${'aa'.repeat(32)}`, mintTxHash: `0x${'bb'.repeat(32)}`,
};
const OTHER: Address = '0x9999999999999999999999999999999999999999';
const saveBurn = (account: Address) => saveResumeStateStrict({
  account, kind: 'cctp-v2', sourceChainId: polygonAmoy.id, destChainId: baseSepolia.id,
  recipient: CREATOR, valueAtomic: 1_000_000n, feeAtomic: 0n,
}, { burnTxHash: `0x${'aa'.repeat(32)}` });
// 直接の支払い (受取チェーンの USDC) のボタン。つなぎ直した最初の描画の、effect が走る前の状態を記録する。
const directButton = () => screen.queryAllByRole<HTMLButtonElement>('button', { name: /USDC を(支払う|送る)/ });
const directOpen: boolean[] = [];
function Probe() {
  useLayoutEffect(() => { directOpen.push(directButton().some((b) => !b.disabled)); });
  return null;
}
// 走査や親の排他が済んで、押せるようになってから押す。
async function press(name: RegExp | string) {
  await waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled(), { timeout: 5000 });
  fireEvent.click(screen.getByRole('button', { name }));
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 300)); });
const payButton = () => screen.queryByRole('button', { name: /選択したチェーンで支払う/ });

describe.each([
  ['/tip', () => <TipForm params={USDC_PARAMS} />],
  ['/pay', () => <PaymentForm />],
] as const)('%s: ウォレットの切断と再接続', (_name, form) => {
  beforeEach(() => { localStorage.clear(); directOpen.length = 0; });
  function mount() {
    setupConnected();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ balances: [] }), { status: 200 })));
    // 受取チェーンの残高は無く、別チェーン (Polygon Amoy) だけで払える。
    setReadContractByChain(Object.fromEntries(ALL_CHAIN_IDS.map((id) => [id, id === polygonAmoy.id ? 10_000_000n : 0n])));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = () => <QueryClientProvider client={client}>{form()}<Probe /></QueryClientProvider>;
    const view = renderWithIntl(ui());
    return {
      disconnect: async () => {
        vi.mocked(useAccount).mockReturnValue({ address: undefined, isConnected: false } as never);
        view.rerender(ui());
        await settle();
      },
      connect: async (address: Address = FAN) => {
        setupConnected(address);
        view.rerender(ui());
        await settle();
      },
    };
  }

  it('成功した後につなぎ直しても、完了の表示のままで、もう一度送れない', async () => {
    vi.mocked(executeCctpTransfer).mockResolvedValue(DONE as never);
    const wallet = mount();
    await press(/選択したチェーンで支払う/);
    expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
    await wallet.disconnect();
    await wallet.connect();
    expect(screen.getByText(/経由で着金しました/)).toBeInTheDocument();
    expect(payButton()).toBeNull();
    expect(executeCctpTransfer).toHaveBeenCalledOnce();
  });

  it('送金の途中で切断し、その間に完了しても、つなぎ直した後に完了と分かり、もう一度送れない', async () => {
    let finish!: (value: unknown) => void;
    vi.mocked(executeCctpTransfer).mockReturnValue(new Promise((resolve) => { finish = resolve; }) as never);
    const wallet = mount();
    await press(/選択したチェーンで支払う/);
    await settle();
    expect(executeCctpTransfer).toHaveBeenCalledOnce();
    await wallet.disconnect();
    await act(async () => { finish(DONE); });
    await wallet.connect();
    expect(screen.getByText(/経由で着金しました/)).toBeInTheDocument();
    expect(payButton()).toBeNull();
    expect(executeCctpTransfer).toHaveBeenCalledOnce();
  });

  it('子が結果を手放す経路 (Gateway) でも、親が成功を覚えていて、つなぎ直した後に新しい送金を出さない', async () => {
    vi.mocked(executeCctpTransfer).mockResolvedValue({ ...DONE, path: 'gateway', settlement: 'receipt', transferSpecHash: `0x${'cc'.repeat(32)}` } as never);
    const wallet = mount();
    await press(/選択したチェーンで支払う/);
    expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
    await wallet.disconnect();
    directOpen.length = 0;
    await wallet.connect();
    expect(screen.queryByText(/経由で着金しました/)).toBeNull();
    expect(payButton()).toBeNull();
    expect(directOpen.length).toBeGreaterThan(0);
    expect(directOpen).not.toContain(true);
  });

  it('記録が消えていて止めた後は、つなぎ直した直後の描画でも、直接の支払いを開かない', async () => {
    // Gateway の記録だけのロックは、記録が消えると外れる (CCTP のように別の理由で残らない)。
    saveResumeStateStrict({ account: FAN, kind: 'gateway', sourceChainId: polygonAmoy.id, destChainId: baseSepolia.id,
      recipient: CREATOR, valueAtomic: 1_000_000n, feeAtomic: 0n },
    { merchantAttestation: gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(FAN), sourceSigner: pad(FAN), destinationRecipient: pad(CREATOR) }) } as never);
    const wallet = mount();
    await waitFor(() => expect(screen.getByRole('button', { name: '送金状態を再確認' })).toBeEnabled(), { timeout: 5000 });
    localStorage.clear();
    fireEvent.click(screen.getByRole('button', { name: '送金状態を再確認' }));
    expect(await screen.findByText(/別の画面で完了した可能性があります/)).toBeInTheDocument();
    await wallet.disconnect();
    directOpen.length = 0;
    await wallet.connect();
    expect(screen.getByText(/別の画面で完了した可能性があります/)).toBeInTheDocument();
    expect(directOpen.length).toBeGreaterThan(0);
    expect(directOpen).not.toContain(true);
    expect(executeCctpTransfer).not.toHaveBeenCalled();
  });

  it('成功の後に別の口座でつないだら、その口座が前に始めた送金の続きだけを出す', async () => {
    vi.mocked(executeCctpTransfer).mockResolvedValue(DONE as never);
    const wallet = mount();
    await press(/選択したチェーンで支払う/);
    expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
    await wallet.disconnect();
    saveBurn(OTHER);
    // 記録の無い別の送金元 (Arbitrum Sepolia) にも残高がある。
    readContractByChain.set(arbitrumSepolia.id, 10_000_000n);
    await wallet.connect(OTHER);
    expect(await screen.findByRole('button', { name: '続きから支払う' })).toBeEnabled();
    await settle();
    expect(screen.getByText(/支払元チェーンを選ぶ/).parentElement!.querySelectorAll('li')).toHaveLength(1);
    expect(payButton()).toBeNull();
  });

  it('前の口座の未完了の送金のロックを、切断の後につないだ別の口座へ持ち込まない', async () => {
    saveBurn(FAN);
    const wallet = mount();
    vi.mocked(executeCctpTransfer).mockRejectedValue(new Error('mint failed'));
    await press('続きから支払う');
    await settle();
    await wallet.disconnect();
    await wallet.connect(OTHER);
    expect(payButton()).toBeEnabled();
    expect(directButton().some((b) => !b.disabled)).toBe(true);
  });

  it('Gateway の記録があれば、つなぎ直した直後も、走査が終わるまで直接の支払いを開かない', async () => {
    // 同じ宛先への別の額の記録。走査が終われば、この請求とは関係ないと分かって開く。
    saveResumeStateStrict({ account: FAN, kind: 'gateway', sourceChainId: polygonAmoy.id, destChainId: baseSepolia.id,
      recipient: CREATOR, valueAtomic: 5_000_000n, feeAtomic: 0n },
    { merchantAttestation: gatewayAttestation({ ...gatewaySpec, sourceDepositor: pad(FAN), sourceSigner: pad(FAN), destinationRecipient: pad(CREATOR) }) } as never);
    const open = () => directButton().some((b) => !b.disabled);
    const wallet = mount();
    await waitFor(() => expect(open()).toBe(true), { timeout: 5000 });
    await wallet.disconnect();
    directOpen.length = 0;
    await wallet.connect();
    expect(directOpen).toEqual([false]);
    expect(open()).toBe(true);
  });

  it('何も送っていなければ、つなぎ直した後も今までどおり支払える (対照)', async () => {
    vi.mocked(executeCctpTransfer).mockResolvedValue(DONE as never);
    const wallet = mount();
    await screen.findByRole('button', { name: /選択したチェーンで支払う/ }, { timeout: 5000 });
    await wallet.disconnect();
    expect(payButton()).toBeNull();
    await wallet.connect();
    expect(directButton().some((b) => !b.disabled)).toBe(true);
    fireEvent.click(payButton()!);
    expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
    expect(executeCctpTransfer).toHaveBeenCalledOnce();
  });
});
