import { gatewayAttestation, encodedSpec } from '../fixtures/gateway';
import { getAddress, keccak256 } from 'viem';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { renderWithIntl as render } from '../_helpers/i18n';
import {
  CIRCLE_ERROR_CASES,
  CIRCLE_ERRORS_EN,
  CIRCLE_ERRORS_JA,
  RAW_ERROR_MESSAGE,
  codedError,
} from '../_helpers/circleErrorCases';
import userEvent from '@testing-library/user-event';
import { baseSepolia, polygonAmoy } from 'viem/chains';
import type { Address } from 'viem';

// 全ての外部依存を境界モック。テスト対象 (PaymentForm) のロジック
// (URL parse / breakdown 計算 / 状態遷移 / 送信ハンドラ) は実コードを実行する。
vi.mock('next/navigation', () => ({
  useSearchParams: vi.fn(),
}));
vi.mock('wagmi', () => ({
  useWalletClient: vi.fn(() => ({ data: undefined })),
  usePublicClient: vi.fn(),
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useSwitchChain: vi.fn(),
  useConnect: vi.fn(() => ({
    connectors: [],
    connect: vi.fn(),
    isPending: false,
    error: null,
  })),
  useDisconnect: vi.fn(() => ({ disconnect: vi.fn() })),
}));
vi.mock('@/hooks/useSmartAccount', () => ({ useSmartAccount: vi.fn() }));
vi.mock('@/hooks/useBatchPayment', () => ({ useBatchPayment: vi.fn() }));
vi.mock('@/hooks/useStandardPayment', () => ({ useStandardPayment: vi.fn() }));
// useJpycEip3009Payment は real だと wagmi useWalletClient + react-query (useMutation) に依存する
// (#131c)。本 test の責務は PaymentForm 本体ロジックなので idle 状態で stub (relay 経路は
// jpycRelay/forwarderRecover の unit + e2e で検証)。useMutation 互換の最小 shape を返す。
vi.mock('@/hooks/useJpycEip3009Payment', () => ({
  useJpycEip3009Payment: vi.fn(() => ({
    data: undefined,
    error: null,
    isPending: false,
    mutate: vi.fn(),
    variables: undefined,
  })),
}));
// relay 経路の発火は env flag (module-load) ではなく resolveJpycGaslessProvider を直接
// 制御する。既定は 'pimlico-7702' (= 従来挙動) で、relay テストのみ 'eip3009-relay' に
// 切替える (CheckoutForm.test と同型)。
vi.mock('@/lib/jpycGaslessProvider', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/jpycGaslessProvider')
  >('@/lib/jpycGaslessProvider');
  return { ...actual, resolveJpycGaslessProvider: vi.fn(() => 'pimlico-7702') };
});
// forwarder 設定は env 依存なので test で決定論的に制御する。既定 null = free モード
// (OpenPay がガス負担・署名安心パネルを出す対象)。recover は jpycForwarderFor をアドレスに。
vi.mock('@/lib/relay/forwarderConfig', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/relay/forwarderConfig')
  >('@/lib/relay/forwarderConfig');
  return {
    ...actual,
    jpycForwarderFor: vi.fn(() => null),
    relayGasFeeValue: vi.fn(() => 2n * 10n ** 18n),
  };
});
vi.mock('@/hooks/useGasQuoteUsdc', () => ({ useGasQuoteUsdc: vi.fn() }));
vi.mock('@/hooks/useGasQuoteJpyc', () => ({ useGasQuoteJpyc: vi.fn() }));
// B1 Layer B: relayer 事前健全性プローブ。既定 non-degraded (= 既存テストに影響しない)。
// preflight banner テストでのみ degraded:true に差し替える。
vi.mock('@/hooks/useRelayHealth', () => ({
  useRelayHealth: vi.fn(() => ({ degraded: false })),
}));
// ガスレスで払えないウォレット (7702 でない contract の口座) の見分け。既定は false (= 既存テストに影響しない)。
// 払えないウォレットのテストでのみ、実物と同じく enabled (relay の経路) のときだけ true を返す形に差し替える。
vi.mock('@/hooks/useGaslessUnsupportedWallet', () => ({
  useGaslessUnsupportedWallet: vi.fn(() => false),
}));
// Circle quote は flag OFF (resolveUsdcGaslessProvider→pimlico) で非 active。useQuery を
// 走らせないよう stub (QueryClientProvider 無しで render する既存 test を壊さない)。
// circle 経路 (usdc-permit 署名安心) テストでのみ setCircleQuote で data を持たせる。
vi.mock('@/hooks/useGasQuoteCircle', () => ({ useGasQuoteCircle: vi.fn() }));
// resolveUsdcGaslessProvider は既定 'pimlico' (= 従来 erc20)。circle テストでのみ
// 'circle' に切替える (TipForm.test と同型)。
vi.mock('@/lib/circlePaymaster', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/circlePaymaster')>(
      '@/lib/circlePaymaster',
    );
  return { ...actual, resolveUsdcGaslessProvider: vi.fn(() => 'pimlico') };
});
// CrossChainHint は wagmi の useWalletClient / usePublicClient + react-query
// に依存するが、本 test file の責務は PaymentForm 本体ロジックのため、Hint は
// 空 component で stub する (Hint 自体の動作は CrossChainHint.test.tsx で検証)。
// 但し、PaymentForm から Hint へ正しい props (token / enabled / requiredAtomic /
// targetChainId / recipient / tokenAddress) が渡るかは本 test で
// crossChainHintSpy 経由で props を capture して検証する (LARP audit C1)。
const crossChainHintSpy = vi.fn();
vi.mock('@/components/CrossChainHint', () => ({
  CrossChainHint: (props: Record<string, unknown>) => {
    crossChainHintSpy(props);
    return null;
  },
}));
// ConnectButton は実物だと jsdom で重い wagmi graph を render 評価し worker OOM (memory:
// paymentform-oom-rootcause)。軽量 stub に差し替え (本 test の対象は PaymentForm ロジック)。
vi.mock('@/components/ConnectButton', async () => ({
  ConnectButton: (await import('../_helpers/connectButtonStub')).ConnectButtonStub,
}));
// resolvePaymasterMode は env 依存なので、testnet/mainnet を切替えられるよう
// テスト個別に注入する。
vi.mock('@/lib/pimlico', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/pimlico')>('@/lib/pimlico');
  return {
    ...actual,
    resolvePaymasterMode: vi.fn(actual.resolvePaymasterMode),
  };
});

import { useSearchParams, type ReadonlyURLSearchParams } from 'next/navigation';
import { useAccount, useReadContract, useSwitchChain } from 'wagmi';
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useBatchPayment } from '@/hooks/useBatchPayment';
import { useStandardPayment } from '@/hooks/useStandardPayment';
import { useGasQuoteUsdc } from '@/hooks/useGasQuoteUsdc';
import { useGasQuoteJpyc } from '@/hooks/useGasQuoteJpyc';
import { useGasQuoteCircle } from '@/hooks/useGasQuoteCircle';
import { resolveUsdcGaslessProvider } from '@/lib/circlePaymaster';
import { useJpycEip3009Payment } from '@/hooks/useJpycEip3009Payment';
import { useRelayHealth } from '@/hooks/useRelayHealth';
import { useGaslessUnsupportedWallet } from '@/hooks/useGaslessUnsupportedWallet';
import { resolvePaymasterMode } from '@/lib/pimlico';
import { resolveJpycGaslessProvider } from '@/lib/jpycGaslessProvider';
import { jpycForwarderFor } from '@/lib/relay/forwarderConfig';
import { PaymentForm } from '@/components/PaymentForm';
import { PaymentStatusPanel } from '@/components/checkout/paymentStatusPanelLazy';
import { PaymentResultPanel } from '@/components/checkout/paymentResultPanelLazy';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { loadHistory } from '@/lib/history';
import { loadPayerReceipts } from '@/lib/payerReceipt';
import { deploymentsForSymbol } from '@/lib/tokens';
import { saveResumeState } from '@/lib/crossChain/resumeStore';
import {
  RelayIpRateLimitedError,
  RelayResponseUnknownError,
} from '@/lib/relay/relayResponseError';
import { mockHook } from '../_helpers/wagmiMock';
import { IncompatibleSmartAccountError } from '@/lib/accountDetection';

const MERCHANT: Address = '0x1111111111111111111111111111111111111111';
const CUSTOMER: Address = '0x9999999999999999999999999999999999999999';

function setURL(query: string) {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as unknown as ReadonlyURLSearchParams,
  );
}

// address の既定は CUSTOMER (他店への支払い = 履歴の行は書かず、控えだけ)。履歴の行の値を確かめるテストは
// address: MERCHANT (受取先 = 自分) でつなぐ (hooks/usePaymentHistory の paidToSelf)。
function setAccount(opts: {
  connected: boolean;
  chainId?: number;
  address?: Address;
}) {
  mockHook(useAccount, {
    address: opts.connected ? (opts.address ?? CUSTOMER) : undefined,
    isConnected: opts.connected,
    chainId: opts.connected ? opts.chainId : undefined,
    chain: opts.connected
      ? opts.chainId === baseSepolia.id
        ? baseSepolia
        : polygonAmoy
      : undefined,
  });
}

function setBalance(value: bigint | undefined) {
  mockHook(useReadContract, {
    data: value,
    isLoading: false,
    error: null,
  });
}

function setSmartAccount(ready: boolean, error?: Error) {
  mockHook(useSmartAccount, {
    data: ready
      ? { smartAccountClient: {}, pimlicoClient: {} }
      : undefined,
    isLoading: !ready && !error,
    error: error ?? null,
  } as Partial<ReturnType<typeof useSmartAccount>>);
}

let mutate: ReturnType<typeof vi.fn>;
let standardMutate: ReturnType<typeof vi.fn>;
let standardRetryFee: ReturnType<typeof vi.fn>;
let standardRetryReceipt: ReturnType<typeof vi.fn>;
let gaslessRetryReceipt: ReturnType<typeof vi.fn>;
function setPayment(
  state:
    | 'idle'
    | 'pending'
    | 'unknown'
    | 'store-unavailable'
    | 'success'
    | 'error',
  err?: Error,
  extra?: Partial<ReturnType<typeof useBatchPayment>>,
) {
  mutate = vi.fn();
  gaslessRetryReceipt = vi.fn();
  mockHook(useBatchPayment, {
    ...extra,
    mutate,
    isPending: state === 'pending',
    isUnknown: state === 'unknown',
    // pending record store が読めない fail-closed 状態 (isUnknown とは別 flag)。
    // 確認中 (unknown) と同時に立つ場合は extra で渡す (送り直しの前に保存できない)。
    pendingStoreUnavailable:
      state === 'store-unavailable' || extra?.pendingStoreUnavailable === true,
    pendingUserOpHash:
      state === 'unknown' ? `0x${'c'.repeat(64)}` : undefined,
    retryReceipt: gaslessRetryReceipt,
    isSuccess: state === 'success',
    isError: state === 'error',
    data:
      state === 'success'
        ? {
            userOpHash: `0x${'a'.repeat(64)}`,
            txHash: `0x${'b'.repeat(64)}`,
            blockNumber: 42n,
            success: true,
          }
        : undefined,
    error:
      state === 'error'
        ? (err ?? new Error('AA21 didn\'t pay prefund'))
        : null,
  } as Partial<ReturnType<typeof useBatchPayment>>);
}

// relay (useJpycEip3009Payment) の状態を制御する helper。CheckoutForm.test と同型。
let relayMutate: ReturnType<typeof vi.fn>;
let relayRetryRelay: ReturnType<typeof vi.fn>;
let relayRetrySamePayload: ReturnType<typeof vi.fn>;
function setRelay(
  state:
    | 'idle'
    | 'pending-flow'
    | 'success'
    | 'broadcast-pending'
    | 'response-unknown'
    | 'ip-rate-limited'
    | 'error',
  opts?: {
    txHash?: `0x${string}`;
    errMsg?: string;
    retryAfterSeconds?: number | null;
    recoveryState?: 'auto' | 'exhausted' | null;
    variables?: {
      merchant: Address;
      value: bigint;
      gasMode?: 'customer' | 'merchant';
      contextKey?: string;
    };
    restoredIntent?: NonNullable<
      ReturnType<typeof useJpycEip3009Payment>['restoredIntent']
    >;
    isRestoring?: boolean;
    hasActiveIntent?: boolean;
    // broadcast-pending を txHash なし (authorization 使用済み・A-01 の revert 後の pending) にする。
    hashless?: boolean;
  },
) {
  relayMutate = vi.fn();
  relayRetryRelay = vi.fn();
  relayRetrySamePayload = vi.fn();
  const txHash = opts?.hashless
    ? null
    : (opts?.txHash ?? (`0x${'e'.repeat(64)}` as `0x${string}`));
  const data =
    state === 'success'
      ? { txHash, success: true }
      : state === 'broadcast-pending'
        ? { txHash, success: false, pending: true }
        : undefined;
  mockHook(useJpycEip3009Payment, {
    mutate: relayMutate,
    isPending: state === 'pending-flow',
    data,
    error:
      state === 'error'
        ? new Error(opts?.errMsg ?? 'rate_limited')
        : state === 'response-unknown'
          ? new RelayResponseUnknownError()
          : state === 'ip-rate-limited'
            ? new RelayIpRateLimitedError(opts?.retryAfterSeconds ?? 45)
            : null,
    retryRelay: relayRetryRelay,
    retrySamePayload: relayRetrySamePayload,
    recoveryState:
      opts?.recoveryState ??
      (state === 'response-unknown' ? 'exhausted' : null),
    variables: opts?.variables,
    restoredIntent: opts?.restoredIntent,
    isRestoring: opts?.isRestoring ?? false,
    hasActiveIntent: opts?.hasActiveIntent ?? false,
  } as Partial<ReturnType<typeof useJpycEip3009Payment>>);
}

// useStandardPayment は phase + 2-tx data shape を持つ。state は phase に直接 1:1
// 対応 (merchant-sending / merchant-mining / fee-sending / fee-mining / success /
// merchant-error / fee-error / idle)。"success-no-fee" は feeAmount=0 の極小額決済
// (feeTxHash=undefined になる) を表現する派生 state。
function setStandardPayment(
  state:
    | 'idle'
    | 'merchant-sending'
    | 'merchant-mining'
    | 'fee-sending'
    | 'fee-mining'
    | 'success'
    | 'success-no-fee'
    | 'merchant-error'
    | 'fee-error'
    | 'merchant-unknown'
    | 'fee-unknown',
  opts?: {
    lastSubmittedParams?: NonNullable<
      ReturnType<typeof useStandardPayment>['lastSubmittedParams']
    >;
    lastSubmittedFrom?: Address;
    hasAttempt?: boolean;
    // 復元の印。省くと、lastSubmittedParams を渡した = 保存された印から復元した (restoredFromStorage) とし、復元した試みの印
    // (restoredAttempt・第 10 回レビュー H-U) も同じ値にする (hook は復元で 2 つを一緒に true にする)。利用料の再送の後
    // (restoredFromStorage だけ false に戻る) は、2 つを別々に渡す。
    restoredFromStorage?: boolean;
    restoredAttempt?: boolean;
  },
) {
  const restoredFromStorage = opts?.restoredFromStorage ?? opts?.lastSubmittedParams !== undefined;
  standardMutate = vi.fn();
  standardRetryFee = vi.fn();
  standardRetryReceipt = vi.fn();
  const phase: ReturnType<typeof useStandardPayment>['phase'] =
    state === 'success-no-fee' ? 'success' : state === 'idle' ? 'idle' : state;
  const isPending =
    state === 'merchant-sending' ||
    state === 'merchant-mining' ||
    state === 'fee-sending' ||
    state === 'fee-mining';
  mockHook(useStandardPayment, {
    mutate: standardMutate,
    retryFee: standardRetryFee,
    retryReceipt: standardRetryReceipt,
    phase,
    isPending,
    isSuccess: state === 'success' || state === 'success-no-fee',
    isError: state === 'merchant-error' || state === 'fee-error',
    isFeeError: state === 'fee-error',
    isMerchantError: state === 'merchant-error',
    isUnknown: state === 'merchant-unknown' || state === 'fee-unknown',
    isMerchantUnknown: state === 'merchant-unknown',
    isFeeUnknown: state === 'fee-unknown',
    data:
      state === 'success'
        ? {
            merchantTxHash: `0x${'c'.repeat(64)}`,
            feeTxHash: `0x${'d'.repeat(64)}`,
            blockNumber: 77n,
          }
        : state === 'success-no-fee'
          ? {
              merchantTxHash: `0x${'c'.repeat(64)}`,
              feeTxHash: undefined,
              blockNumber: 77n,
            }
          : undefined,
    error:
      state === 'merchant-error'
        ? new Error('user rejected request')
        : state === 'fee-error'
          ? new Error('fee tx reverted')
          : state === 'merchant-unknown' || state === 'fee-unknown'
            ? new Error('receipt rpc failed')
          : null,
    merchantTxHash:
      state === 'fee-error' ||
      state === 'merchant-unknown' ||
      state === 'fee-unknown'
        ? `0x${'c'.repeat(64)}`
        : undefined,
    feeTxHash: state === 'fee-unknown' ? `0x${'d'.repeat(64)}` : undefined,
    merchantBlockNumber:
      state === 'fee-error' || state === 'fee-unknown' ? 77n : undefined,
    isRestoring: false,
    hasActiveIntent:
      state === 'merchant-unknown' ||
      state === 'fee-error' ||
      state === 'fee-unknown',
    hasAttempt: opts?.hasAttempt ?? state !== 'idle',
    lastSubmittedParams: opts?.lastSubmittedParams,
    lastSubmittedFrom: opts?.lastSubmittedFrom,
    restoredFromStorage,
    restoredAttempt: opts?.restoredAttempt ?? restoredFromStorage,
  } as Partial<ReturnType<typeof useStandardPayment>>);
}

function setSwitchChain() {
  mockHook(useSwitchChain, {
    switchChain: vi.fn(),
    isPending: false,
  });
}

// Circle quote: 'idle' (非 active・既定) / 'ready' (permitAmount + gasAmount を返す)。
// circle 経路 (usdc-permit 署名安心) テストで data を持たせる (TipForm.test と同型)。
function setCircleQuote(
  state: 'idle' | 'ready',
  opts: { gasAmount?: bigint; permitAmount?: bigint } = {},
) {
  mockHook(useGasQuoteCircle, {
    data:
      state === 'ready'
        ? {
            gasAmount: opts.gasAmount ?? 0n,
            permitAmount: opts.permitAmount ?? 1_000_000n,
          }
        : undefined,
    error: null,
    fetchStatus: 'idle',
  } as Partial<ReturnType<typeof useGasQuoteCircle>>);
}

// useGasQuoteUsdc は ERC20 paymaster mode のみ動く。テストの大半は testnet 環境で
// USDC が sponsorship にフォールバックされるので enabled=false → data=undefined に
// なる。下記の状態を既定にし、ERC20 mode テストだけ data を持たせる。
function setGasQuote(state: 'disabled' | 'pending' | 'ready' | 'error', amount?: bigint) {
  // gas 見積は paymaster mode に応じて 1 つだけ使われる。両方同じ state で mock。
  const mockState = {
    data: state === 'ready' ? { gasAmount: amount ?? 100_000n } : undefined,
    isLoading: state === 'pending',
    isError: state === 'error',
    error: state === 'error' ? new Error('quote failed') : null,
  };
  mockHook(useGasQuoteUsdc, mockState as Partial<ReturnType<typeof useGasQuoteUsdc>>);
  mockHook(useGasQuoteJpyc, mockState as Partial<ReturnType<typeof useGasQuoteJpyc>>);
}

beforeEach(() => {
  vi.clearAllMocks();
  setSwitchChain();
  setBalance(undefined);
  setSmartAccount(false);
  setPayment('idle');
  setStandardPayment('idle');
  setRelay('idle');
  setGasQuote('disabled');
  setCircleQuote('idle');
  setAccount({ connected: false });
  // 既定は testnet 環境の挙動 (USDC/JPYC とも sponsorship)。ERC20 mode を
  // 検証する describe ブロックでだけ override する。
  vi.mocked(resolvePaymasterMode).mockImplementation(() => 'sponsorship');
  // 既定は従来の Pimlico 経路 + free 構成 (forwarder 無し)。relay テストでのみ切替える。
  vi.mocked(resolveJpycGaslessProvider).mockReturnValue('pimlico-7702');
  vi.mocked(jpycForwarderFor).mockReturnValue(null);
  // 既定 USDC は Pimlico erc20。circle テストでのみ 'circle' へ override。
  vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('pimlico');
  // 既定 relayer 健全 (non-degraded)。preflight banner テストでのみ degraded へ override。
  vi.mocked(useRelayHealth).mockReturnValue({ degraded: false });
  // 既定は払えるウォレット。払えないウォレットのテストでのみ override。
  vi.mocked(useGaslessUnsupportedWallet).mockReturnValue(false);
});

describe('PaymentForm — URL parse', () => {
  it('to が無い + 他 param あり → 赤エラー (URL 半壊なので merchant に通知)', () => {
    setURL('token=usdc');
    render(<PaymentForm />);
    expect(screen.getByText(/決済 URL が不正/)).toBeInTheDocument();
    expect(screen.getByText(/to/)).toBeInTheDocument();
  });

  it('bare /pay (query 完全空) → 赤エラーではなく friendly landing', async () => {
    setURL('');
    render(<PaymentForm />);
    // 赤エラーは出さない
    expect(screen.queryByText(/決済 URL が不正/)).not.toBeInTheDocument();
    // landing の見出しが出る (必要なときだけ読み込む)
    expect(
      await screen.findByRole('heading', {
        level: 2,
        name: 'ここは「顧客向け」決済ページです',
      }),
    ).toBeInTheDocument();
    // home / history 導線
    expect(
      screen.getByRole('link', { name: 'OpenPay (店舗向け) を開く' }),
    ).toHaveAttribute('href', '/');
    expect(
      screen.getByRole('link', { name: 'このブラウザの履歴を見る' }),
    ).toHaveAttribute('href', '/history');
  });

  it('token が不正 → エラー表示', () => {
    setURL(`to=${MERCHANT}&token=eth`);
    render(<PaymentForm />);
    expect(screen.getByText(/決済 URL が不正/)).toBeInTheDocument();
  });

  it('旧 fee パラメタは silently ignore (古い QR 互換)', () => {
    setURL(`to=${MERCHANT}&token=usdc&fee=tax-free&amount=10`);
    render(<PaymentForm />);
    // エラー表示が出ず、明細が描画される
    expect(screen.queryByText(/決済 URL が不正/)).not.toBeInTheDocument();
    expect(screen.getByText(/明細/)).toBeInTheDocument();
  });
});

describe('PaymentForm — 金額の表示モード', () => {
  it('amount 指定 URL → 固定金額表示 (ヘッダ + 顧客支払額の 2 箇所)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    render(<PaymentForm />);
    // ヘッダの大きな表示 + 明細「顧客支払額」で 2 件マッチ
    expect(screen.getAllByText('10 USDC').length).toBeGreaterThanOrEqual(2);
  });

  it('amount 無し URL → 入力フォーム表示', () => {
    setURL(`to=${MERCHANT}&token=usdc`);
    render(<PaymentForm />);
    expect(screen.getByPlaceholderText('10.00')).toBeInTheDocument();
  });

  it('JPYC URL → JPYC 用プレースホルダ', () => {
    setURL(`to=${MERCHANT}&token=jpyc`);
    render(<PaymentForm />);
    expect(screen.getByPlaceholderText('1000')).toBeInTheDocument();
  });
});

describe('PaymentForm — 手数料明細 (default = gas=customer)', () => {
  it('USDC 100, gas=0 → merchant=100 / fee=0 / customer=100 (手数料 0%)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    // 手数料 0% (FEE_BPS_GASLESS=0n): merchant 満額・customer=amount。
    // header + merchant受取 + customer支払で「100 USDC」が 3 箇所、旧 fee=1/控除 99 は出ない。
    expect(screen.getAllByText('100 USDC').length).toBe(3);
    expect(screen.queryByText('99 USDC')).not.toBeInTheDocument();
    expect(screen.queryByText('1 USDC')).not.toBeInTheDocument();
  });

  it('USDC 5, gas=0: 手数料 0% → merchant=5, customer=5', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=5`);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    // fee=0: merchant 満額 5。旧 0.05/4.95 は出ない。
    expect(screen.queryByText('0.05 USDC')).not.toBeInTheDocument();
    expect(screen.queryByText('4.95 USDC')).not.toBeInTheDocument();
    expect(screen.getAllByText('5 USDC').length).toBeGreaterThanOrEqual(2);
  });
});

describe('PaymentForm — 接続状態によるボタン', () => {
  it('未接続 → 接続を促すラベル / 送信ボタン disabled', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: false });
    render(<PaymentForm />);
    const btn = screen.getByRole('button', {
      name: /ウォレットを接続/,
    });
    // 押せない行動喚起を塞いだ (#266 同型): タップでウォレット選択へスクロール誘導。
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    expect(scrollSpy).toHaveBeenCalled();
    // 初回向け 3 ステップガイド + 「アプリ/登録不要」を表示
    expect(screen.getByText('署名で完了')).toBeInTheDocument();
    expect(screen.getByText(/アプリのDL・登録は不要/)).toBeInTheDocument();
  });

  it('接続済 + 違うチェーン → ネットワーク切替ボタン表示 / 送信ボタンに切替メッセージ', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: polygonAmoy.id }); // USDC は Base なので不一致
    setBalance(0n);
    render(<PaymentForm />);
    expect(
      screen.getByRole('button', { name: /へ切り替え/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: /ネットワークを切替え/,
      }),
    ).toBeDisabled();
  });

  it('接続済 + 違うチェーン → 初回 mount で switchChain を 1 回自動呼出 (再 render しても再呼出しない)', () => {
    // JPYC URL (Polygon 必須) を Base 接続中に開く想定
    setURL(`to=${MERCHANT}&token=jpyc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(0n);
    const switchChain = vi.fn();
    mockHook(useSwitchChain, { switchChain, isPending: false });

    const { rerender } = render(<PaymentForm />);
    expect(switchChain).toHaveBeenCalledTimes(1);
    expect(switchChain).toHaveBeenCalledWith({ chainId: polygonAmoy.id });

    // 再 render しても同じ requiredChain.id では再呼出しない (popup ループ防止)
    rerender(<PaymentForm />);
    expect(switchChain).toHaveBeenCalledTimes(1);
  });

  it('接続済 + 正しいチェーン → switchChain は呼ばれない (auto-switch 不要)', () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=10`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(0n);
    const switchChain = vi.fn();
    mockHook(useSwitchChain, { switchChain, isPending: false });

    render(<PaymentForm />);
    expect(switchChain).not.toHaveBeenCalled();
  });

  it('接続済 + 正しいチェーン + Smart Account ready + 残高あり → 支払いボタンが活性', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n); // 20 USDC, 必要分 (10.1 USDC) 以上
    setSmartAccount(true);
    setGasQuote('ready', 0n); // sponsorship では quote 0 でも ready
    render(<PaymentForm />);
    const btn = screen.getByRole('button', {
      name: /10 USDC を支払う/,
    });
    expect(btn).not.toBeDisabled();
  });

  it.each(['cctp-v2', 'gateway'] as const)('A-1: 別チェーン払いの中断記録 (%s) があれば、子 (CrossChainHint) の走査報告まで初回の描画から直接払いを閉じる', async (kind) => {
    window.localStorage.clear();
    // 同じ宛先 (Base Sepolia)・受取人・account への記録 (送金元・金額は問わない)。
    saveResumeState({ account: CUSTOMER, kind, sourceChainId: polygonAmoy.id, destChainId: baseSepolia.id,
      recipient: MERCHANT, valueAtomic: 10_000_000n, feeAtomic: 0n }, { burnTxHash: `0x${'bc'.repeat(32)}` });
    try {
      setURL(`to=${MERCHANT}&token=usdc&amount=10`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 0n);
      crossChainHintSpy.mockClear();
      render(<PaymentForm />);
      // 初回の描画: 子は遅延ロード中でまだ何も報告していない。直接払いは閉じている (Arc の走査待ちと同じ表示)。
      expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();
      expect(screen.queryByRole('button', { name: /10 USDC を支払う/ })).not.toBeInTheDocument();
      // 子がロードされても、報告するまでは閉じたまま (stub は報告しない)。
      await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
      expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();
      const { onExecutingChange } = crossChainHintSpy.mock.calls.at(-1)![0] as { onExecutingChange: (v: boolean) => void };
      // 子が committed を報告 → ロックはそのまま (外れない)。
      act(() => onExecutingChange(true));
      expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();
      // 走査の結果この請求の記録ではなかった (別の金額等) と子が報告したら開く。
      act(() => onExecutingChange(false));
      expect(screen.getByRole('button', { name: /10 USDC を支払う/ })).not.toBeDisabled();
    } finally {
      window.localStorage.clear();
    }
  });

  it('別チェーン払いの中断記録があっても、額が無い間は入力欄を閉じず、額が入ったら子の報告まで直接払いを閉じる', async () => {
    window.localStorage.clear();
    saveResumeState({ account: CUSTOMER, kind: 'gateway', sourceChainId: polygonAmoy.id, destChainId: baseSepolia.id,
      recipient: MERCHANT, valueAtomic: 10_000_000n, feeAtomic: 0n }, { burnTxHash: `0x${'bc'.repeat(32)}` });
    try {
      setURL(`to=${MERCHANT}&token=usdc`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 0n);
      render(<PaymentForm />);
      const input = screen.getByPlaceholderText('10.00');
      for (const value of ['0', '0.']) {
        fireEvent.change(input, { target: { value } });
        expect(input).toBeEnabled();
      }
      fireEvent.change(input, { target: { value: '0.5' } });
      expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();
    } finally {
      window.localStorage.clear();
    }
  });

  it('別の額の中断の記録があっても、打った額を調べ終わる前から額の欄を閉じない', () => {
    window.localStorage.clear();
    saveResumeState({ account: CUSTOMER, kind: 'cctp-v2', sourceChainId: polygonAmoy.id, destChainId: baseSepolia.id,
      recipient: MERCHANT, valueAtomic: 9_000_000n, feeAtomic: 0n }, { burnTxHash: `0x${'bc'.repeat(32)}` });
    try {
      setURL(`to=${MERCHANT}&token=usdc`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 0n);
      render(<PaymentForm />);
      const input = screen.getByPlaceholderText('10.00');
      fireEvent.change(input, { target: { value: '2' } });
      expect(input).toBeEnabled();
      expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();
    } finally {
      window.localStorage.clear();
    }
  });

  it('別チェーン払いの記録を調べている間は、支払いだけを止めて額の欄は閉じず、送金が始まったら額の欄も閉じる', async () => {
    window.localStorage.clear();
    setURL(`to=${MERCHANT}&token=usdc`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    crossChainHintSpy.mockClear();
    render(<PaymentForm />);
    const input = screen.getByPlaceholderText('10.00');
    fireEvent.change(input, { target: { value: '2' } });
    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const hint = () => crossChainHintSpy.mock.calls.at(-1)![0] as {
      onExecutingChange: (v: boolean) => void; onRecordScanChange: (v: boolean) => void; onAttemptStart: (amount: bigint) => void };
    act(() => { hint().onExecutingChange(true); hint().onRecordScanChange(true); });
    expect(input).toBeEnabled();
    expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();
    // 送金の証拠が見つかった (送金を始めていなくても閉じる)。
    act(() => { hint().onExecutingChange(true); hint().onRecordScanChange(false); });
    expect(input).toBeDisabled();
    // 額が変わって調べ直す間は開き、送金が始まったら閉じる。
    act(() => { hint().onExecutingChange(true); hint().onRecordScanChange(true); });
    expect(input).toBeEnabled();
    act(() => hint().onAttemptStart(2_000_000n));
    expect(input).toBeDisabled();
    act(() => { hint().onExecutingChange(true); hint().onRecordScanChange(false); });
    expect(input).toBeDisabled();
  });

  it.each([
    ['残高の読み込み中は押せない', true],
    ['残高を読めなかったら押せる', false],
  ])('%s', (_name, isPending) => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    mockHook(useReadContract, { data: undefined, isPending, error: null });
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    const button = screen.getByRole('button', { name: /10 USDC を支払う/ });
    if (isPending) expect(button).toBeDisabled();
    else expect(button).toBeEnabled();
  });

  it('残高不足 → 警告表示 + 送信ボタン disabled', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(1_000_000n); // 1 USDC、必要 10.1 USDC
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    expect(screen.getByText(/残高が不足/)).toBeInTheDocument();
    // 不足額 (あと◯◯必要) を明示
    expect(screen.getByText(/あと.*必要/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /10 USDC を支払う/ }),
    ).toBeDisabled();
  });

  it('残高不足 (USDC) → onramp link が SBI VC トレード で正しい security 属性', async () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(1_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    const onramp = await screen.findByRole('link', {
      name: /SBI VC トレード で USDC を購入/,
    });
    expect(onramp).toHaveAttribute('href', 'https://www.sbivc.co.jp/');
    expect(onramp).toHaveAttribute('target', '_blank');
    expect(onramp).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('残高不足 (JPYC) → onramp link が JPYC EX になる (token prop の wiring 確認)', async () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=100`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(0n); // 0 JPYC、必要 100 JPYC
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    expect(screen.getByText(/残高が不足/)).toBeInTheDocument();
    const onramp = await screen.findByRole('link', {
      name: /JPYC EX で JPYC を購入/,
    });
    expect(onramp).toHaveAttribute('href', 'https://jpyc.co.jp/');
  });

  it('残高十分 → onramp link は出ない (insufficientBalance branch のみで出る)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n); // 20 USDC > 10.1 USDC
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    expect(screen.queryByRole('link', { name: /で USDC を購入/ })).toBeNull();
  });

  it('決済の準備中 → 「初期化中…」ラベル', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(false);
    render(<PaymentForm />);
    expect(
      screen.getByRole('button', { name: /決済の準備中/ }),
    ).toBeDisabled();
  });
});

describe('PaymentForm — 送信フロー', () => {
  it('クリックで mutate に正しい引数が渡る (USDC 100, sponsorship gas=0)', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setPayment('idle');
    setGasQuote('ready', 0n);
    render(<PaymentForm />);

    // 通信が切れてからでは読めないので、完了・確認待ちの部品は押したときに読む。送信は待たない (同期の click の直後に見る)。
    const preloads = [PaymentStatusPanel, PaymentResultPanel].map((part) => vi.spyOn(part, 'preload'));
    fireEvent.click(screen.getByRole('button', { name: /100 USDC を支払う/ }));

    expect(mutate).toHaveBeenCalledOnce();
    for (const preload of preloads) expect(preload).toHaveBeenCalledOnce();
    const call = mutate.mock.calls[0][0];
    expect(call.merchant.toLowerCase()).toBe(MERCHANT.toLowerCase());
    // 手数料 0% (gas=customer): merchant = 100 満額、fee = 0
    expect(call.merchantAmount).toBe(100_000_000n);
    expect(call.feeAmount).toBe(0n);
    expect(call.feeReceiver.toLowerCase()).toBe(
      '0xdead000000000000000000000000000000001234',
    );
    expect(call.tokenAddress.toLowerCase()).toBe(
      '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
    );
  });

  // 第 10 回レビュー A-1 (MUST 2): 「同じ送信内容を再確認」は保存した intent の params で確定するので、
  // 確定したのが画面から最後に送った支払いと別の intent のとき (useBatchPayment の settledOtherIntent)、
  // 完了の overlay に画面の金額 (送信時の snapshot) を出さない。inline の結果 (hash) は出す。
  it.each([
    { settledOtherIntent: false, overlay: true },
    { settledOtherIntent: true, overlay: false },
  ])(
    'gasless の完了: 確定した intent が画面の最後の送信と別 ($settledOtherIntent) なら、overlay に画面の金額を出さない',
    async ({ settledOtherIntent, overlay }) => {
      const user = userEvent.setup();
      setURL(`to=${MERCHANT}&token=usdc&amount=100`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setPayment('idle');
      setGasQuote('ready', 0n);
      const { rerender } = render(<PaymentForm />);
      await user.click(screen.getByRole('button', { name: /100 USDC を支払う/ }));
      expect(mutate).toHaveBeenCalledOnce();

      setPayment('success', undefined, { settledOtherIntent });
      rerender(<PaymentForm />);
      expect((await screen.findAllByText(`0x${'b'.repeat(64)}`)).length).toBeGreaterThan(0);
      // overlay の tx の truncate 表示 (先頭 10 + … + 末尾 6)。overlay は遅延ロードなので、出ない側も待ってから確かめる。
      const truncated = new RegExp(`0xbbbbbbbb…${'b'.repeat(6)}`);
      if (overlay) {
        expect(await screen.findByText(truncated)).toBeInTheDocument();
      } else {
        await expect(screen.findByText(truncated, {}, { timeout: 300 })).rejects.toThrow();
      }
    },
  );

  // 第 10 回レビュー A-1 (Codex 第 2 回 MUST 2): 別の intent の確定を、今の画面の店・明細と組み合わせて履歴・控えに書かない。
  // recoveredIntent (確定した intent 自体の受取先・金額) があればそれだけで書き、無ければ (帰属を確かめられない) 書かない。
  // 履歴の行 (「受取」) を書くかは、その intent の受取先が払った人かで決める (今の画面の受取先では決めない)。
  it.each([
    // 他店宛ての画面で、自分宛ての intent が確定 → 履歴の行も書く。
    { recovered: true, self: 'intent' as const },
    // 自分宛ての画面で、他店への intent が確定 → 履歴の行は書かない (控えは書く)。
    { recovered: true, self: 'screen' as const },
    { recovered: false, self: 'intent' as const },
  ])(
    'gasless: 別の intent の確定 (recoveredIntent あり=$recovered / 自分宛てなのは $self ) は、intent の受取先・金額だけで記録し、画面の店名・商品名・明細を付けない',
    async ({ recovered, self }) => {
      window.localStorage.clear();
      const user = userEvent.setup();
      setURL(`to=${MERCHANT}&token=usdc&amount=100&store=Shop%20B&pname=Coffee`);
      setAccount({ connected: true, chainId: baseSepolia.id, address: self === 'screen' ? MERCHANT : CUSTOMER });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setPayment('idle');
      setGasQuote('ready', 0n);
      const { rerender } = render(<PaymentForm />);
      await user.click(screen.getByRole('button', { name: /100 USDC を支払う/ }));

      // 実際に確定したのは、前に結果が分からなかった店 A への 10 USDC (保存した intent の params)。
      const intentA = {
        tokenAddress: getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e'),
        merchant: self === 'intent' ? CUSTOMER : getAddress('0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'),
        merchantAmount: 10_000_000n,
        feeReceiver: getAddress('0xfee0fee0fee0fee0fee0fee0fee0fee0fee0fee0'),
        feeAmount: 0n,
      };
      setPayment('success', undefined, {
        settledOtherIntent: true,
        recoveredIntent: recovered ? intentA : null,
        variables: intentA,
      });
      rerender(<PaymentForm />);
      // 画面には hash が出る (利用者が自分で確かめられる)。
      expect((await screen.findAllByText(`0x${'b'.repeat(64)}`)).length).toBeGreaterThan(0);

      if (!recovered) {
        await waitFor(() => expect(loadHistory()).toHaveLength(0));
        expect(loadPayerReceipts()).toHaveLength(0);
        return;
      }
      await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
      const [receipt] = loadPayerReceipts();
      expect(receipt.merchantAddress).toBe(intentA.merchant);
      expect(receipt.amount).toBe('10');
      expect(receipt.merchantName).toBeUndefined();
      expect((receipt.lineItems ?? []).map((item) => item.name)).not.toContain('Coffee');
      if (self === 'screen') {
        // 控えを書いた後 (= 記録の effect が走った後) でも、履歴の行は無い。
        expect(loadHistory()).toHaveLength(0);
        return;
      }
      expect(loadHistory()).toHaveLength(1);
      const [history] = loadHistory();
      expect(history.merchant).toBe(intentA.merchant);
      expect(history.merchantAmount).toBe('10000000');
      expect(history.feeReceiver).toBe(intentA.feeReceiver);
      expect(history.storeName).toBe('');
      expect(history.productName ?? null).toBeNull();
      expect(history.lineItems ?? null).toBeNull();
    },
  );

  it('据え置き QR (amount 無し) で顧客が金額入力 → mutate に反映', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setPayment('idle');
    setGasQuote('ready', 0n);
    render(<PaymentForm />);

    await user.type(screen.getByPlaceholderText('10.00'), '50');
    await user.click(screen.getByRole('button', { name: /50 USDC を支払う/ }));

    const call = mutate.mock.calls[0][0];
    // fee=0: merchant = 50 満額
    expect(call.merchantAmount).toBe(50_000_000n);
    expect(call.feeAmount).toBe(0n);
  });

  it('可変額は送信時点で表示・履歴明細を固定し、成功後も live 入力へ追随しない', async () => {
    window.localStorage.clear();
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&pname=Coffee`);
    setAccount({ connected: true, chainId: baseSepolia.id, address: MERCHANT });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setPayment('idle');
    setGasQuote('ready', 0n);
    const { rerender } = render(<PaymentForm />);

    const input = screen.getByPlaceholderText('10.00');
    await user.type(input, '10');
    await user.click(screen.getByRole('button', { name: /10 USDC を支払う/ }));
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({ saleAmount: 10_000_000n }),
    );

    // hook mock は idle のままなので、旧実装で起きた live drift を意図的に再現する。
    // 新実装は click 時の attempt snapshot を成功表示・明細の単一情報源にする。
    await user.clear(input);
    await user.type(input, '20');
    setPayment('success');
    rerender(<PaymentForm />);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('10 USDC')).toBeInTheDocument();
    expect(within(dialog).queryByText('20 USDC')).toBeNull();
    await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
    const [receipt] = loadPayerReceipts();
    expect(receipt.amount).toBe('10');
    expect(receipt.lineItems?.[0]).toEqual(
      expect.objectContaining({
        name: 'Coffee',
        unitPrice: '10',
        amount: '10',
      }),
    );
    const [history] = loadHistory();
    expect(history.saleAmount).toBe('10000000');
    expect(history.lineItems?.[0]).toEqual(
      expect.objectContaining({
        name: 'Coffee',
        unitPrice: '10',
        amount: '10',
      }),
    );
  });

  it('可変額入力は決済 pending と settled-no-retry の間ロックする', () => {
    setURL(`to=${MERCHANT}&token=usdc`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    setPayment('pending');
    const { rerender } = render(<PaymentForm />);

    expect(screen.getByPlaceholderText('10.00')).toBeDisabled();
    setPayment('success');
    rerender(<PaymentForm />);
    expect(screen.getByPlaceholderText('10.00')).toBeDisabled();
  });

  it('送信中 → ボタンが「送信中…」かつ disabled', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setPayment('pending');
    render(<PaymentForm />);
    expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();
  });

  it('Pimlico receipt unknown → main Pay を封鎖し同じ userOpHash だけ再照会する', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setPayment('unknown');
    setGasQuote('ready', 0n);
    render(<PaymentForm />);

    expect(await screen.findByText('送信結果を確認中')).toBeInTheDocument();
    expect(screen.getByText(`0x${'c'.repeat(64)}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();

    await user.click(
      screen.getByRole('button', { name: '同じ送信内容を再確認' }),
    );
    expect(gaslessRetryReceipt).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
  });

  // A3 rescope (2026-09-03): pending record store が読めない fail-closed 状態は
  // 「支払い確認中」と混ぜず専用文言にし、封鎖するのは gasless 経路だけにする。
  it('pending 記録を保存できない端末: gasless は封鎖し専用文言を出す', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setPayment('store-unavailable');
    setGasQuote('ready', 0n);
    render(<PaymentForm />);

    expect(
      screen.getByText('この端末では記録を保存できません'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'この端末では支払い記録を保存できないため、ガスレス送信を止めています。ブラウザの設定 (サイトのデータの保存) を確かめるか、別のブラウザでお試しください。',
      ),
    ).toBeInTheDocument();
    // 「支払い確認中」(broadcast 済かもしれない状態) とは別表示にする。
    expect(screen.queryByText('送信結果を確認中')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /10 USDC を支払う/ }),
    ).toBeDisabled();
  });

  // Circle の経路 (USDC ガスレス) でも同じ欄が出る (localStorage を読めない端末で hook が立てる flag。フォームの判定 =
  // lib/paymentFlowGuards/pay.ts は経路を見ない)。Circle の経路でこの欄を見る test が無かったので足した (第 10 回レビューの
  // 後追い r10-ss)。flag の無い行は、押せないのが flag のせいであること (ほかの準備の不足でない) の対照。
  it.each([
    ['記録を保存できない (flag あり)', 'store-unavailable', true],
    ['対照: flag なし', 'idle', false],
  ] as const)(
    'Circle の経路・%s → 専用の欄 = %s (赤い error の枠は出ない・欄が出ている間は支払うボタンが押せない)',
    async (_label, state, blocked) => {
      const user = userEvent.setup();
      vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
      vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle');
      setURL(`to=${MERCHANT}&token=usdc&amount=10`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setCircleQuote('ready', { gasAmount: 0n, permitAmount: 10_050_000n });
      setPayment(state);
      render(<PaymentForm />);

      // Circle の経路の画面であること (有界 permit の署名の案内が出ている。案内の部品は遅延読み込みなので待つ)。
      expect(await screen.findByText(/利用許可 \(Spending cap\).+署名/)).toBeInTheDocument();

      const title = screen.queryByText('この端末では記録を保存できません');
      const body = screen.queryByText(
        'この端末では支払い記録を保存できないため、ガスレス送信を止めています。ブラウザの設定 (サイトのデータの保存) を確かめるか、別のブラウザでお試しください。',
      );
      // 赤い error の枠 (題「エラー」) と、止めた error の生の message は、どちらの場合も出ない。
      expect(screen.queryByText('エラー')).toBeNull();
      expect(screen.queryByText(/pending-store-unavailable/)).toBeNull();
      expect(screen.queryByText('送信結果を確認中')).toBeNull();

      const payButton = screen.getByRole('button', { name: /10 USDC を支払う/ });
      if (blocked) {
        expect(title).toBeInTheDocument();
        expect(body).toBeInTheDocument();
        expect(payButton).toBeDisabled();
        await user.click(payButton);
        expect(mutate).not.toHaveBeenCalled();
      } else {
        expect(title).toBeNull();
        expect(body).toBeNull();
        expect(payButton).not.toBeDisabled();
        await user.click(payButton);
        expect(mutate).toHaveBeenCalledOnce();
      }
    },
  );

  // 第 10 回レビューの後追い r10-ss: タブの対応 (sessionStorage) を保存できない端末で、新しい支払いの直前で止まった押下は、
  // 場面 (f) の符号つきの error で終わる (hook は flag を立てない・tests/hooks/useBatchPayment.circleUnmount.test.tsx)。
  // フォームは赤い枠に locale の文を出し、**支払うボタンは押せるまま** (上の「記録を保存できません」の欄は出さない)。
  // 押せなくすると、後から復旧できるようになった支払いを、この画面から受け取れない (押すたびに hook の scan が走る)。
  it.each([
    ['ja', CIRCLE_ERRORS_JA.mappingUnavailable],
    ['en', CIRCLE_ERRORS_EN.mappingUnavailable],
  ] as const)(
    'Circle の経路・対応を保存できない端末の error (f)・%s → 赤い枠に CircleErrors の文・欄は出ない・支払うボタンは押せる',
    async (locale, text) => {
      const user = userEvent.setup();
      vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
      vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle');
      setURL(`to=${MERCHANT}&token=usdc&amount=10`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setCircleQuote('ready', { gasAmount: 0n, permitAmount: 10_050_000n });
      // hook が返すのと同じ形: name と場面の符号を持つ error・message は日本語の固定文・flag は立っていない。
      const stopped = Object.assign(codedError('mapping_unavailable', CIRCLE_ERRORS_JA.mappingUnavailable), {
        name: 'CircleAttemptMappingUnavailableError',
      });
      setPayment('error', stopped);
      render(<PaymentForm />, { locale });

      // 赤い枠に、その locale の場面 (f) の文が出る (英語の画面に日本語の message を出さない)。
      expect(await screen.findByText(text)).toBeInTheDocument();
      if (locale === 'en') expect(screen.queryByText(CIRCLE_ERRORS_JA.mappingUnavailable)).toBeNull();
      // 「記録を保存できません」の欄 (押せなくする flag の欄)・「確認中」の欄は出ない。
      expect(screen.queryByText('この端末では記録を保存できません')).toBeNull();
      expect(screen.queryByText(/ガスレス送信を止めています/)).toBeNull();
      expect(screen.queryByText('送信結果を確認中')).toBeNull();

      // 支払うボタンは押せるまま: 押すと、hook の mutate を呼ぶ (hook が scan からやり直す)。
      const payButton = screen.getByRole('button', {
        name: locale === 'ja' ? /10 USDC を支払う/ : /Pay 10 USDC/,
      });
      expect(payButton).not.toBeDisabled();
      await user.click(payButton);
      expect(mutate).toHaveBeenCalledOnce();
    },
  );

  it('pending 記録を保存できなくても standard (通常送信) は使える', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setPayment('store-unavailable');
    render(<PaymentForm />);

    const payButton = screen.getByRole('button', { name: /10 USDC を支払う/ });
    expect(payButton).not.toBeDisabled();
    // gasless 専用の案内は standard では出さない。
    expect(
      screen.queryByText('この端末では記録を保存できません'),
    ).not.toBeInTheDocument();
    await user.click(payButton);
    expect(standardMutate).toHaveBeenCalledOnce();
  });

  // 確認中の支払いを送り直す前に端末へ保存できない (isUnknown と pendingStoreUnavailable が同時)。確認中は通常送信も
  // 閉じているので、「保存できません」の欄は通常送信を案内しない (従うと二重払いを誘う)。題・確認中の欄・再確認はそのまま。
  describe('確認中の支払いを送り直す前に保存できない (gaslessResendBlocked)', () => {
    const TITLE = 'この端末では記録を保存できません';
    const STANDARD_BODY =
      'この端末では支払い記録を保存できないため、ガスレス送信を止めています。ブラウザの設定 (サイトのデータの保存) を確かめるか、別のブラウザでお試しください。';
    const RESEND_BODY =
      'この端末では支払い記録を保存できないため、確認中の支払いを送り直せません。着金通知・受注画面でご確認ください。';

    function renderGasless(
      state: 'unknown' | 'idle',
      pendingStoreUnavailable: boolean,
      query = '',
    ) {
      setURL(`to=${MERCHANT}&token=usdc&amount=10${query}`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setPayment(state, undefined, { pendingStoreUnavailable });
      setGasQuote('ready', 0n);
      render(<PaymentForm />);
    }

    it('確認中 + 保存できない → 本文は「送り直せません」。通常送信を案内しない', async () => {
      const user = userEvent.setup();
      renderGasless('unknown', true);

      expect(await screen.findByText(RESEND_BODY)).toBeInTheDocument();
      expect(screen.getByText(TITLE)).toBeInTheDocument();
      expect(screen.queryByText(STANDARD_BODY)).not.toBeInTheDocument();
      expect(screen.queryByText(/ガスレス送信を止めています/)).not.toBeInTheDocument();
      // 確認中の欄と再確認のボタンはそのまま。
      expect(screen.getByText('送信結果を確認中')).toBeInTheDocument();
      expect(screen.getByText(`0x${'c'.repeat(64)}`)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '同じ送信内容を再確認' }));
      expect(gaslessRetryReceipt).toHaveBeenCalledOnce();
      expect(mutate).not.toHaveBeenCalled();
    });

    it('保存できないだけ → ブラウザの設定か別のブラウザを案内する (通常送信は案内しない)', async () => {
      renderGasless('idle', true);

      expect(await screen.findByText(STANDARD_BODY)).toBeInTheDocument();
      expect(screen.getByText(TITLE)).toBeInTheDocument();
      expect(screen.queryByText(RESEND_BODY)).not.toBeInTheDocument();
      expect(screen.queryByText('送信結果を確認中')).not.toBeInTheDocument();
    });

    it('確認中だけ → 「保存できません」の欄は出ない', async () => {
      renderGasless('unknown', false);

      expect(await screen.findByText('送信結果を確認中')).toBeInTheDocument();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      expect(screen.queryByText(RESEND_BODY)).not.toBeInTheDocument();
      expect(screen.queryByText(STANDARD_BODY)).not.toBeInTheDocument();
    });

    it('通常送信の route では、2 つが立っていても「保存できません」の欄は出ない (今までどおり)', async () => {
      renderGasless('unknown', true, '&mode=standard');

      expect(await screen.findByText('送信結果を確認中')).toBeInTheDocument();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      expect(screen.queryByText(RESEND_BODY)).not.toBeInTheDocument();
    });
  });

  it('送信成功 → tx hash と block 番号が表示される', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setPayment('success');
    render(<PaymentForm />);
    // 成功時は SuccessOverlay (大型 PayPay 風) + 既存 inline ResultPanel が
    // 両方 DOM に存在するため、特定の値が複数箇所に現れる。
    expect(screen.getAllByText(/決済が完了しました|決済完了/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(`0x${'a'.repeat(64)}`).length).toBeGreaterThan(0);
    expect(screen.getAllByText(`0x${'b'.repeat(64)}`).length).toBeGreaterThan(0);
    expect(screen.getAllByText('42').length).toBeGreaterThan(0);
  });

  it('gasless 送信成功後: Pay ボタンが disabled・再クリックで mutate が再呼出されない (二重支払い防止)', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setPayment('success'); // data.success === true
    setGasQuote('ready', 0n);
    render(<PaymentForm />);

    // 成功後も main Pay ボタンは DOM に残るが settledNoRetry で disabled。
    const payBtn = screen.getByRole('button', { name: /10 USDC を支払う/ });
    expect(payBtn).toBeDisabled();
    // 再クリックしても useBatchPayment.mutate は発火しない (2 件目の on-chain 送金を阻止)。
    await user.click(payBtn);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('送信成功 → 顧客向け電子レシート控えを保存し完了画面に埋め込む (/pay)', async () => {
    window.localStorage.clear();
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setPayment('success');
    render(<PaymentForm />);
    // (a) 控えが LocalStorage に保存される (実 usePaymentHistory → appendPayerReceipt 経路)。
    const receipts = loadPayerReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].sourceRoute).toBe('/pay');
    expect(receipts[0].direction).toBe('paid');
    expect(receipts[0].receiptId).toBe(`0x${'b'.repeat(64)}`); // = txHash
    // (b) 完了画面に控え詳細 (PayerReceiptDetail) が描画される。
    //     ctx → usePaymentHistory → appendPayerReceipt → CHANGED_EVENT →
    //     usePayerReceipts → PayerReceiptCompletion → PayerReceiptDetail の全鎖を実証。
    //     PayerReceiptCompletion は next/dynamic で遅延ロードのため findByText で待つ。
    expect(
      await screen.findByText('OpenPay 電子レシート'),
    ).toBeInTheDocument();
    // 完了画面の /scan 導線 (PayerReceiptCompletion 固有文言)。
    const scanLink = screen.getByText(/\/scan で支払い履歴/);
    expect(scanLink.closest('a')).toHaveAttribute('href', '/scan');
  });

  it('GasCongestedError → 生メッセージではなく i18n 案内 (sponsorship)', async () => {
    const { GasCongestedError } = await import('@/lib/gasCeiling');
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    setPayment('error', new GasCongestedError(polygonAmoy.id, 1000n, 1500n));
    render(<PaymentForm />);

    expect(
      screen.getByText(/ネットワークが混雑しています/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/gas_congested/)).toBeNull();
  });

  it('送信失敗 → エラーメッセージ表示', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setPayment('error');
    render(<PaymentForm />);
    expect(screen.getByText(/エラー/)).toBeInTheDocument();
    expect(screen.getByText(/prefund/)).toBeInTheDocument();
  });

  // 第 10 回レビュー PR-39c: Circle の経路 (USDC ガスレス) の error は、message (日本語の固定文) をそのまま出さず、
  // error の場面の符号 (circleCode) から locale の文 (messages の CircleErrors) を出す。
  describe('Circle の経路の error の案内 (CircleErrors)', () => {
    function renderWithGaslessError(error: Error, locale: 'ja' | 'en' = 'ja') {
      setURL(`to=${MERCHANT}&token=usdc&amount=10`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setPayment('error', error);
      render(<PaymentForm />, { locale });
    }

    it.each(CIRCLE_ERROR_CASES)('符号 %s → その場面の文 (CircleErrors.%s) を出し、message は出さない', (code, key) => {
      renderWithGaslessError(codedError(code));
      expect(screen.getByText(CIRCLE_ERRORS_JA[key])).toBeInTheDocument();
      expect(screen.queryByText(new RegExp(RAW_ERROR_MESSAGE))).toBeNull();
    });

    it.each(CIRCLE_ERROR_CASES)('英語の画面・符号 %s: message が日本語でも、英語の文を出す', (code, key) => {
      renderWithGaslessError(codedError(code, CIRCLE_ERRORS_JA[key]), 'en');
      expect(screen.getByText(CIRCLE_ERRORS_EN[key])).toBeInTheDocument();
      expect(screen.queryByText(CIRCLE_ERRORS_JA[key])).toBeNull();
    });

    // 前の支払いがまだ成立しうる間は、別のチェーンからの支払いを始めさせない (後で両方が成立しうる)。
    it.each(CIRCLE_ERROR_CASES)('符号 %s: 別のチェーンからの支払いを始められるか', async (code) => {
      renderWithGaslessError(codedError(code));
      const blocked = ['unconfirmed', 'busy_elsewhere', 'unconfirmed_earlier'].includes(code);
      await waitFor(() => expect(crossChainHintSpy.mock.lastCall?.[0]).toMatchObject({ executionDisabled: blocked }));
    });

    it('結果待ちの請求とレシート番号だけが違う請求は、別のチェーンから支払える', async () => {
      setURL(`to=${MERCHANT}&token=usdc&amount=10&rcpt=R-1`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setPayment('error', codedError('unconfirmed'));
      const view = render(<PaymentForm />);
      await waitFor(() => expect(crossChainHintSpy.mock.lastCall?.[0]).toMatchObject({ executionDisabled: true }));
      setURL(`to=${MERCHANT}&token=usdc&amount=10&rcpt=R-2`);
      view.rerender(<PaymentForm />);
      await waitFor(() => expect(crossChainHintSpy.mock.lastCall?.[0]).toMatchObject({ executionDisabled: false }));
    });

    it('知らない符号・符号の無い error は、今までどおり message をそのまま出す', () => {
      renderWithGaslessError(codedError('something_else'));
      expect(screen.getByText(new RegExp(RAW_ERROR_MESSAGE))).toBeInTheDocument();
    });
  });

  // ウォレットでの取り消しは失敗ではない (Sentry の payment.failed 通知を鳴らさない)。
  it.each([
    ['拒否', false, new Error('User rejected the request.\n\nDetails: User rejected the request.\nVersion: viem@2.56.3')],
    ['拒否以外', true, new Error("AA21 didn't pay prefund")],
  ] as const)('ガスレス送信の%s → payment.failed を記録するか = %s', (_label, logged, err) => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setPayment('error', err);
    render(<PaymentForm />);
    const calls = errorSpy.mock.calls.filter(([msg]) => msg === 'payment.failed');
    expect(calls).toHaveLength(logged ? 1 : 0);
    errorSpy.mockRestore();
  });
});

describe('PaymentForm — split (C1)', () => {
  const B = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const C = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  it('split あり → 受取人ごとの行 + バッチ説明文', () => {
    setURL(
      `to=${MERCHANT}&token=usdc&amount=100&split=${B}:30,${C}:20`,
    );
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    render(<PaymentForm />);

    expect(screen.getByText(/主受取人 \(50%\)/)).toBeInTheDocument();
    expect(
      screen.getAllByText(/受取人 \(\d+%\)/).length,
    ).toBeGreaterThanOrEqual(2);
    // USDC のガスレスはお客様側が USDC でガス代を払う (OpenPay は負担しない)。旧文言の「OpenPay が肩代わり
    // (Pimlico Sponsorship Paymaster)」は実態と合わないので出さない。
    expect(
      screen.getByText(
        'ネットワーク手数料は USDC で支払われ、OpenPay は負担しません。3 件の送金を 1 回の承認でまとめて送ります。',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/OpenPay が肩代わり/)).toBeNull();
  });

  it('split あり → mutate の extraRecipients が正しい (USDC 100, sponsorship gas=0)', async () => {
    const user = userEvent.setup();
    setURL(
      `to=${MERCHANT}&token=usdc&amount=100&split=${B}:30,${C}:20`,
    );
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setPayment('idle');
    setGasQuote('ready', 0n);
    render(<PaymentForm />);

    await user.click(
      screen.getByRole('button', { name: /100 USDC を支払う/ }),
    );

    expect(mutate).toHaveBeenCalledOnce();
    const call = mutate.mock.calls[0][0];
    // distributable = amount - fee = 100 USDC (fee=0), primary (MERCHANT) 50% = 50
    expect(call.merchant.toLowerCase()).toBe(MERCHANT.toLowerCase());
    expect(call.merchantAmount).toBe(50_000_000n);
    expect(call.feeAmount).toBe(0n);
    expect(call.extraRecipients).toHaveLength(2);
    expect(call.extraRecipients[0].to.toLowerCase()).toBe(B.toLowerCase());
    // B = 100 * 30% = 30
    expect(call.extraRecipients[0].amount).toBe(30_000_000n);
    expect(call.extraRecipients[1].to.toLowerCase()).toBe(C.toLowerCase());
    // C = 100 * 20% = 20
    expect(call.extraRecipients[1].amount).toBe(20_000_000n);
  });
});

// 分配 (split) つきの QR を払えない組み合わせ (2026-10-11 user 承認)。お金が動く前 (送信 0 件) に止め、
// 理由を案内する。split の無い QR・USDC の split のガスレス・relay/recover の挙動は変えない (回帰も固定)。
describe('PaymentForm — 分配 (split) つきの QR を払えない組み合わせ', () => {
  const B = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const C = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const FORWARDER = '0x1234567890123456789012345678901234567890';
  const SPLIT_NOTICE_TITLES = [
    'この QR は JPYC では支払えません',
    'この QR は通常決済では支払えません',
    'このウォレットではこの QR を支払えません',
  ];

  function expectNoMoneyMoved() {
    expect(mutate).not.toHaveBeenCalled();
    expect(relayMutate).not.toHaveBeenCalled();
    expect(standardMutate).not.toHaveBeenCalled();
  }

  function expectNoSplitNotice() {
    for (const title of SPLIT_NOTICE_TITLES) {
      expect(screen.queryByText(title)).toBeNull();
    }
  }

  // 明細の合計行 (区切り線の後の行) のラベル。
  function totalRowLabel(): string | null {
    const dts = Array.from(document.querySelectorAll('dl dt'));
    return dts[dts.length - 1]?.textContent ?? null;
  }

  it('JPYC + split (relay recover が使える chain): relay にも sponsorship にも乗せず送信 0 件・案内を出す', () => {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(FORWARDER);
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000&split=${B}:30,${C}:20`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);

    expect(screen.getByText('この QR は JPYC では支払えません')).toBeInTheDocument();
    expect(
      screen.getByText(
        'この QR は分配の設定があるため、JPYC では支払えません。お店に QR を作り直してもらってください。',
      ),
    ).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'この QR では支払えません' });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expectNoMoneyMoved();
  });

  it('JPYC + split: 明細に受取人ごとの内訳は残し、ネットワーク手数料の行と「OpenPay が負担」の注記は出さない', () => {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(FORWARDER);
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000&split=${B}:30`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    render(<PaymentForm />);

    expect(screen.getByText(/主受取人 \(70%\)/)).toBeInTheDocument();
    expect(screen.getByText(/^受取人 \(30%\)/)).toBeInTheDocument();
    expect(screen.queryByText('ネットワーク手数料')).toBeNull();
    expect(screen.queryByText(/無料 \(OpenPay が負担\)/)).toBeNull();
    expect(screen.queryByText(/OpenPay が負担するため/)).toBeNull();
    // 合計のラベルも手数料に触れない既存の「顧客支払額」(customerMerchantGas) にそろえる。
    expect(totalRowLabel()).toBe('顧客支払額');
  });

  it('JPYC + split (en): 合計のラベルは既存の「You pay」', () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000&split=${B}:30`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    render(<PaymentForm />, { locale: 'en' });

    expect(screen.getByText("This QR can't be paid in JPYC")).toBeInTheDocument();
    expect(totalRowLabel()).toBe('You pay');
  });

  it('USDC + split + mode=standard: ネットワーク手数料の行と通常決済の注記を出さない', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100&mode=standard&split=${B}:30`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    render(<PaymentForm />);

    expect(screen.getByText('この QR は通常決済では支払えません')).toBeInTheDocument();
    expect(screen.queryByText('ネットワーク手数料')).toBeNull();
    expect(screen.queryByText('ウォレットで支払い')).toBeNull();
    expect(screen.queryByText(/ウォレットで送金を 1 件承認します/)).toBeNull();
    expect(totalRowLabel()).toBe('顧客支払額');
  });

  it('JPYC + split + 未接続: 「ウォレットを接続」へ誘導せず、押せない', () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000&split=${B}:30`);
    setAccount({ connected: false });
    render(<PaymentForm />);

    expect(screen.getByText('この QR は JPYC では支払えません')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'この QR では支払えません' }),
    ).toBeDisabled();
    expect(screen.queryByRole('button', { name: /ウォレットを接続/ })).toBeNull();
  });

  it('手で作った URL (JPYC + split + mode=standard) も止める: 分配を無視した standard 送信をしない', () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000&mode=standard&split=${B}:30`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    render(<PaymentForm />);

    expect(screen.getByText('この QR は JPYC では支払えません')).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'この QR では支払えません' });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expectNoMoneyMoved();
  });

  it('手で作った URL (USDC + split + mode=standard): 全額を主受取人へ送らず、通常決済不可の案内を出す', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100&mode=standard&split=${B}:30`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    render(<PaymentForm />);

    expect(screen.getByText('この QR は通常決済では支払えません')).toBeInTheDocument();
    expect(
      screen.getByText(
        'この QR は分配の設定があるため、通常決済（ガス代は自分で負担）では支払えません。お店に QR を作り直してもらってください。',
      ),
    ).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'この QR では支払えません' });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expectNoMoneyMoved();
  });

  it.each([
    ['未委任 (pristine)', new IncompatibleSmartAccountError({ delegateAddress: null, i18nKey: 'errorPristineNoBootstrap' })],
    ['未対応の Smart Account', new IncompatibleSmartAccountError({ delegateAddress: B, i18nKey: 'errorIncompatibleSmartAccount' })],
  ])(
    'USDC + split + ガスレス不可のウォレット (%s): 「通常決済に切替」を出さず、ウォレットの案内を出す・送信 0 件',
    (_label, saError) => {
      setURL(`to=${MERCHANT}&token=usdc&amount=100&split=${B}:30`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(false, saError);
      setGasQuote('ready', 0n);
      render(<PaymentForm />);

      expect(screen.queryByRole('button', { name: /通常決済に切替/ })).toBeNull();
      expect(screen.getByText('このウォレットではこの QR を支払えません')).toBeInTheDocument();
      expect(screen.getByText(/通常決済（ガス代は自分で負担）にも切り替えられません/)).toBeInTheDocument();
      // 通常決済 UI に切り替わっていない (分配を無視する standard に倒れない)。
      expect(screen.queryByText('通常決済（ガス代は自分で負担）')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /決済の準備中/ }));
      expectNoMoneyMoved();
    },
  );

  it('ガスレス: A の結果が分からない間に B の口座で押した試みが止まっても、控えの支払者は A のまま', async () => {
    const user = userEvent.setup();
    const B = '0x8888888888888888888888888888888888888888';
    window.localStorage.clear();
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    const payer = vi.mocked(useAccount)().address;
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const view = render(<PaymentForm />);
    const draw = () => view.rerender(<PaymentForm />);
    const pay = () => user.click(screen.getByRole('button', { name: /を支払う/ }));
    await pay();
    setPayment('pending');
    draw();
    setPayment('unknown');
    draw();
    mockHook(useAccount, { address: B, isConnected: true, chainId: baseSepolia.id });
    setPayment('idle');
    draw();
    await pay();
    expect(mutate).toHaveBeenCalledOnce();
    setPayment('pending');
    draw();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setPayment('unknown', undefined, { stoppedAttempt: new Error('wallet_changed') });
    draw();
    // 確定が届く前に B へ替える (今の接続先が支払者になっていないことを見る)。
    mockHook(useAccount, { address: B, isConnected: true, chainId: baseSepolia.id });
    draw();
    setPayment('success');
    draw();
    expect(payer).not.toBe(B);
    expect(loadPayerReceipts()[0]).toMatchObject({ payerAddress: payer });
  });

  describe('ガスレスの試みが保留中に通常決済へ切り替えた後で、その試みが止まった (口座が替わった) とき', () => {
    const incompatible = () =>
      new IncompatibleSmartAccountError({ delegateAddress: null, i18nKey: 'errorPristineNoBootstrap' });
    const stopped = () => setPayment('idle', undefined, { stoppedAttempt: new Error('wallet_changed') });
    const payButton = () => screen.getByRole('button', { name: /100 USDC を支払う/ });
    // 1 回目は署名を拒否、2 回目が保留のまま通常決済へ切り替える。
    async function switchWhilePending() {
      const user = userEvent.setup();
      setURL(`to=${MERCHANT}&token=usdc&amount=100`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 100_000n);
      const view = render(<PaymentForm />);
      const draw = () => view.rerender(<PaymentForm />);
      await user.click(screen.getByRole('button', { name: /を支払う/ }));
      expect(mutate).toHaveBeenCalledOnce();
      setPayment('pending');
      draw();
      setPayment('error', new Error('User rejected the request.'));
      draw();
      await user.click(screen.getByRole('button', { name: /を支払う|再試行|もう一度/ }));
      expect(mutate).toHaveBeenCalledOnce();
      setPayment('pending');
      setSmartAccount(false, incompatible());
      draw();
      await user.click(screen.getByRole('button', { name: /通常決済に切替/ }));
      return { user, draw };
    }

    it('通常決済のまま変わらず、通常決済で払える', async () => {
      const { user, draw } = await switchWhilePending();
      stopped();
      draw();
      draw();
      await user.click(payButton());
      expect(standardMutate).toHaveBeenCalledOnce();
      expect(mutate).not.toHaveBeenCalled();
    });

    it('先に押した通常決済の金額を戻さない (完了の表示に出る)', async () => {
      const { user, draw } = await switchWhilePending();
      await user.click(payButton());
      expect(standardMutate).toHaveBeenCalledOnce();
      setStandardPayment('merchant-sending');
      draw();
      stopped();
      draw();
      setStandardPayment('success-no-fee');
      draw();
      expect((await screen.findAllByText(/100 USDC/)).length).toBeGreaterThan(0);
      expect(await screen.findByRole('dialog')).toHaveTextContent('100 USDC');
    });
  });

  it('回帰: split の無い QR は従来どおり SA fallback から通常決済へ切り替えて主受取人へ送れる', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(
      false,
      new IncompatibleSmartAccountError({ delegateAddress: null, i18nKey: 'errorPristineNoBootstrap' }),
    );
    render(<PaymentForm />);

    await user.click(screen.getByRole('button', { name: /通常決済に切替/ }));
    expectNoSplitNotice();
    await user.click(screen.getByRole('button', { name: /100 USDC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    expect(standardMutate.mock.calls[0][0].merchant).toBe(MERCHANT);
    expect(standardMutate.mock.calls[0][0].merchantAmount).toBe(100_000_000n);
  });

  it('回帰: USDC + split のガスレスは案内を出さず、受取人ごとに 1 回で送る', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=100&split=${B}:30,${C}:20`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);

    expectNoSplitNotice();
    // 払える QR はネットワーク手数料の行と注記を従来どおり出す。
    expect(screen.getByText(/^ネットワーク手数料見積 \(顧客負担\)/)).toBeInTheDocument();
    expect(screen.getByText(/OpenPay は負担しません。3 件の送金/)).toBeInTheDocument();
    expect(totalRowLabel()).toBe('顧客支払額 (請求金額 + ネットワーク手数料見積)');
    await user.click(screen.getByRole('button', { name: /100 USDC を支払う/ }));
    expect(mutate).toHaveBeenCalledOnce();
    const call = mutate.mock.calls[0][0];
    expect(call.merchant).toBe(MERCHANT);
    expect(call.merchantAmount).toBe(50_000_000n);
    expect(call.extraRecipients).toEqual([
      { to: getAddress(B), amount: 30_000_000n },
      { to: getAddress(C), amount: 20_000_000n },
    ]);
    expect(relayMutate).not.toHaveBeenCalled();
    expect(standardMutate).not.toHaveBeenCalled();
  });

  it('回帰: split の無い JPYC は relay (recover) のまま・案内を出さない', async () => {
    const user = userEvent.setup();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(FORWARDER);
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    render(<PaymentForm />);

    expectNoSplitNotice();
    await user.click(screen.getByRole('button', { name: /1000 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    expect(relayMutate.mock.calls[0][0]).toEqual({
      merchant: MERCHANT,
      value: 1000n * 10n ** 18n,
      gasMode: 'merchant',
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(standardMutate).not.toHaveBeenCalled();
  });
});

describe('PaymentForm — 通常決済（ガス代は自分で負担） / mode=standard', () => {
  it('バッジ「通常決済（ガス代は自分で負担）」が表示される', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    render(<PaymentForm />);
    // 「通常決済（ガス代は自分で負担）」はタイトルバッジ + breakdown hint に出るので複数
    expect(
      screen.getAllByText(/通常決済（ガス代は自分で負担）/).length,
    ).toBeGreaterThanOrEqual(1);
    // ETH (USDC のネイティブガス) の案内が出る
    expect(
      screen.getAllByText((text) => /POL|ETH/.test(text)).length,
    ).toBeGreaterThan(0);
  });

  it('legacy alias: mode=direct は standard に正規化されて同じ UI を表示', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=direct`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    render(<PaymentForm />);
    expect(
      screen.getAllByText(/通常決済（ガス代は自分で負担）/).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('明細: 手数料 0%、ネットワーク手数料はウォレットで支払い、顧客支払額は amount のまま', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    render(<PaymentForm />);
    // fee=0: 旧 0.05 fee / 9.95 控除は出ない。merchant は amount 満額。
    expect(screen.queryByText('0.05 USDC')).not.toBeInTheDocument();
    expect(screen.queryByText('9.95 USDC')).not.toBeInTheDocument();
    // ネットワーク手数料はウォレットで支払い (standard 固有・手数料とは独立)
    expect(screen.getByText(/ウォレットで支払い/)).toBeInTheDocument();
    // 顧客支払額・merchant 受取とも 10 USDC (header 含め複数箇所)
    expect(screen.getAllByText('10 USDC').length).toBeGreaterThanOrEqual(2);
  });

  it('Smart Account 待ち状態でもボタンは活性 (standard は SA 不要)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(false);
    render(<PaymentForm />);
    expect(
      screen.getByRole('button', { name: /10 USDC を支払う/ }),
    ).not.toBeDisabled();
  });

  it('クリックで standardMutate が merchant + fee + chainId で呼ばれる (fee=0)', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /10 USDC を支払う/ }));

    expect(standardMutate).toHaveBeenCalledOnce();
    const arg = standardMutate.mock.calls[0][0];
    // fee=0: merchant = amount = 10
    expect(arg.merchantAmount).toBe(10_000_000n);
    expect(arg.feeAmount).toBe(0n);
    expect(arg.saleAmount).toBe(10_000_000n);
    expect(arg.merchant.toLowerCase()).toBe(MERCHANT.toLowerCase());
    expect(arg.tokenAddress.toLowerCase()).toBe(
      '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
    );
    expect(arg.chainId).toBe(baseSepolia.id);
    expect(arg.feeReceiver.toLowerCase()).toBe(
      '0xdead000000000000000000000000000000001234',
    );
    expect(arg.contextKey).toBeUndefined();
  });

  it('可変額 standard でも URL 文脈を intent metadata に追加しない', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    render(<PaymentForm />);

    await user.type(screen.getByPlaceholderText('10.00'), '7');
    await user.click(screen.getByRole('button', { name: /7 USDC を支払う/ }));

    expect(standardMutate.mock.calls[0][0].contextKey).toBeUndefined();
  });

  it('成功時: merchant Tx + fee Tx + ブロック が表示される (UserOp Hash は無い)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('success');
    render(<PaymentForm />);
    expect(screen.getAllByText(/決済が完了しました|決済完了/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(`0x${'c'.repeat(64)}`).length).toBeGreaterThan(0);
    expect(screen.getAllByText(`0x${'d'.repeat(64)}`).length).toBeGreaterThan(0);
    expect(screen.getAllByText('77').length).toBeGreaterThan(0);
    expect(screen.queryByText('UserOp Hash')).toBeNull();
  });

  it('saError は standard モードでは UI に出ない', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    mockHook(useSmartAccount, {
      data: undefined,
      isLoading: false,
      error: new Error('SA init noise'),
    } as Partial<ReturnType<typeof useSmartAccount>>);
    render(<PaymentForm />);
    expect(screen.queryByText(/SA init noise/)).toBeNull();
  });

  it('merchant-error → エラーメッセージ表示 (fee-error retry UI は出ない)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('merchant-error');
    render(<PaymentForm />);
    expect(screen.getByText(/エラー/)).toBeInTheDocument();
    expect(screen.getByText(/user rejected/)).toBeInTheDocument();
    // 「手数料の送信を再試行」 button (= fee-error 状態専用 UI) は出ない。
    // standardBatchHint 本文には同じフレーズが含まれるため role=button で限定する。
    expect(
      screen.queryByRole('button', { name: /手数料の送信を再試行/ }),
    ).toBeNull();
  });

  it('fee-error → 「OpenPay 利用手数料の送信に失敗」+ retry ボタン (merchant は確定済)', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('fee-error');
    render(<PaymentForm />);
    expect(
      screen.getByText(/OpenPay 利用手数料の送信に失敗/),
    ).toBeInTheDocument();
    const retryBtn = screen.getByRole('button', { name: /手数料の送信を再試行/ });
    expect(retryBtn).not.toBeDisabled();
    const preload = vi.spyOn(PaymentResultPanel, 'preload');
    await user.click(retryBtn);
    expect(standardRetryFee).toHaveBeenCalledOnce();
    expect(preload).toHaveBeenCalledOnce();
  });

  it('standard 送信成功後: main Pay ボタンが disabled・再クリックで mutate が再呼出されない (二重支払い防止)', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('success'); // standard.data 定義済 (phase=success)
    render(<PaymentForm />);

    // 成功後も main Pay ボタンは DOM に残るが settledNoRetry で disabled。
    const payBtn = screen.getByRole('button', { name: /10 USDC を支払う/ });
    expect(payBtn).toBeDisabled();
    // 再クリックしても merchant transfer (standard.mutate) は再発火しない。
    await user.click(payBtn);
    expect(standardMutate).not.toHaveBeenCalled();
  });

  it('fee-error (merchant 確定済 / fee 失敗): main Pay ボタンは disabled・retryFee ボタンは有効', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('fee-error'); // merchant transfer 確定済・fee transfer だけ失敗
    render(<PaymentForm />);

    // main Pay ボタンは disabled = merchant transfer の再送 (重複) を阻止。
    const payBtn = screen.getByRole('button', { name: /10 USDC を支払う/ });
    expect(payBtn).toBeDisabled();
    await user.click(payBtn);
    expect(standardMutate).not.toHaveBeenCalled();

    // fee の再送は専用 retryFee ボタンのみで実行可 (merchant は再送しない)。
    const retryBtn = screen.getByRole('button', { name: /手数料の送信を再試行/ });
    expect(retryBtn).not.toBeDisabled();
    const preload = vi.spyOn(PaymentResultPanel, 'preload');
    await user.click(retryBtn);
    expect(standardRetryFee).toHaveBeenCalledOnce();
    expect(preload).toHaveBeenCalledOnce();
  });

  it.each(['merchant-unknown', 'fee-unknown'] as const)(
    '%s: 送信結果の中間表示 + settledNoRetry で main Pay を封鎖し、receipt 再照会のみ許可',
    async (phase) => {
      const user = userEvent.setup();
      setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setStandardPayment(phase);
      render(<PaymentForm />);

      expect(screen.getByText('送信結果を確認中')).toBeInTheDocument();
      expect(screen.getByText(/receipt を取得できず/)).toBeInTheDocument();
      expect(screen.queryByText('receipt rpc failed')).toBeNull();
      const payBtn = screen.getByRole('button', { name: /10 USDC を支払う/ });
      expect(payBtn).toBeDisabled();
      await user.click(payBtn);
      expect(standardMutate).not.toHaveBeenCalled();

      // fee-unknown を含め、手数料の新規再送 UI は出さない。
      expect(
        screen.queryByRole('button', { name: /手数料の送信を再試行/ }),
      ).toBeNull();
      await user.click(screen.getByRole('button', { name: /receipt を再照会/ }));
      expect(standardRetryReceipt).toHaveBeenCalledOnce();
      expect(standardRetryFee).not.toHaveBeenCalled();
    },
  );

  it('reload で復元した standard intent は元 QR が gasless でも standard receipt 照会へ固定する', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('merchant-unknown');

    render(<PaymentForm />);

    expect(screen.getByText('送信結果を確認中')).toBeInTheDocument();
    expect(useSmartAccount).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'usdc' }),
      false,
    );
    expect(
      screen.getByRole('button', { name: /10 USDC を支払う/ }),
    ).toBeDisabled();
  });

  it('reload 復元した standard 成功を同店同額の別商品履歴・控えへ帰属させない', async () => {
    window.localStorage.clear();
    const restoredCustomer =
      '0x8888888888888888888888888888888888888888' as Address;
    setURL(`to=${MERCHANT}&token=usdc&amount=10&pname=別商品`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('success-no-fee', {
      lastSubmittedParams: {
        tokenAddress: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
        merchant: MERCHANT,
        merchantAmount: 10_000_000n,
        feeReceiver: '0xdead000000000000000000000000000000001234',
        feeAmount: 0n,
        chainId: baseSepolia.id,
        saleAmount: 10_000_000n,
      },
      lastSubmittedFrom: restoredCustomer,
    });

    render(<PaymentForm />);

    const txHash = `0x${'c'.repeat(64)}`;
    expect(screen.getAllByText(txHash).length).toBeGreaterThan(0);
    await waitFor(() => expect(loadHistory()).toHaveLength(0));
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  it.each([
    ['merchant-sending' as const, /店舗送金を承認してください/],
    ['merchant-mining' as const, /店舗送金を確定中/],
    ['fee-sending' as const, /手数料の送金を承認してください/],
    ['fee-mining' as const, /手数料の送金を確定中/],
  ])('phaseLabel: phase=%s でボタン label が %s に切替', (phase, expected) => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment(phase);
    render(<PaymentForm />);
    expect(screen.getByRole('button', { name: expected })).toBeDisabled();
  });

  it('success-no-fee (fee=0 極小額): ResultPanel に merchant Tx + block のみ表示、fee Tx 行は出ない', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('success-no-fee');
    render(<PaymentForm />);
    // merchant tx hash は表示される
    expect(screen.getAllByText(`0x${'c'.repeat(64)}`).length).toBeGreaterThan(0);
    // fee tx hash は data に undefined のため一切現れない
    expect(screen.queryByText(`0x${'d'.repeat(64)}`)).toBeNull();
    // 「手数料 Tx Hash」label も出ない
    expect(screen.queryByText('手数料 Tx Hash')).toBeNull();
    // SuccessOverlay も出る (block 77 で確認)
    expect(screen.getAllByText('77').length).toBeGreaterThan(0);
  });

  it('SuccessOverlay (standard): submit snapshot と merchant tx hash の truncate が overlay に出る', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setStandardPayment('idle');
    const { rerender } = render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /10 USDC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    setStandardPayment('success');
    rerender(<PaymentForm />);
    // SuccessOverlay は「決済完了」を表示
    expect((await screen.findAllByText(/決済完了/)).length).toBeGreaterThan(0);
    // merchant tx hash の full は inline panel に 1 度出る
    expect(screen.getAllByText(`0x${'c'.repeat(64)}`).length).toBeGreaterThanOrEqual(1);
    // overlay の truncate 表示 (先頭 10 + … + 末尾 6) も検出
    const c = 'c'.repeat(54);
    expect(
      screen.getByText(new RegExp(`0xcccccccc…${c.slice(0, 6)}`)),
    ).toBeInTheDocument();
  });
});

describe('PaymentForm — ERC20 Paymaster mode (USDC mainnet)', () => {
  beforeEach(() => {
    // mainnet 相当: USDC は erc20 mode、JPYC は sponsorship
    vi.mocked(resolvePaymasterMode).mockImplementation((dep) =>
      dep.symbol === 'usdc' ? 'erc20' : 'sponsorship',
    );
  });

  it('gas 見積取得前: ボタンが「ガス代見積取得中…」で disabled', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('pending');
    render(<PaymentForm />);
    expect(
      screen.getByRole('button', { name: /ガス代見積取得中/ }),
    ).toBeDisabled();
  });

  it('gas 見積あり: 明細に「ネットワーク手数料 (見積)」行が出て、上限値が customer に加算される', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 500_000n); // 0.5 USDC
    render(<PaymentForm />);

    expect(
      Array.from(document.querySelectorAll('dl dt')).some((el) =>
        /ネットワーク手数料/.test(el.textContent ?? ''),
      ),
    ).toBe(true);
    expect(screen.getByText(/最大 0\.5 USDC/)).toBeInTheDocument();
    // customer = amount + gas = 100 + 0.5 = 100.5 (運営手数料は merchant 控除で隠れる)
    expect(screen.getByText('100.5 USDC')).toBeInTheDocument();
  });

  it('gas を含めた残高チェック: gas 込みで足りなければ「残高不足」', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    // 残高 100 USDC、必要 100.5 USDC (= 100 + gas 0.5) → 不足
    setBalance(100_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 500_000n);
    render(<PaymentForm />);
    expect(screen.getByText(/残高が不足/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /100\.5 USDC を支払う/ }),
    ).toBeDisabled();
  });

  it('JPYC sponsorship mode でも gas 行が表示される', () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    setGasQuote('ready', 5n * 10n ** 17n); // 0.5 JPYC gas quote
    render(<PaymentForm />);
    expect(
      Array.from(document.querySelectorAll('dl dt')).some((el) =>
        /ネットワーク手数料/.test(el.textContent ?? ''),
      ),
    ).toBe(true);
  });

  it('gaslessBatchHintUsdc が表示される (USDC paymaster の説明文)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready');
    render(<PaymentForm />);
    expect(
      screen.getByText(/最大表示。実費はこれ以下に収まります \(USDC でお支払い\)/),
    ).toBeInTheDocument();
  });

  it('USDC ERC20 mode の mutate には gas を含めない (paymaster が顧客から直接徴収するため二重徴収を避ける)', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 500_000n);
    setPayment('idle');
    render(<PaymentForm />);

    await user.click(
      screen.getByRole('button', { name: /100\.5 USDC を支払う/ }),
    );

    expect(mutate).toHaveBeenCalledOnce();
    const call = mutate.mock.calls[0][0];
    // fee=0: merchant = amount = 100 (ERC20 paymaster は gas を顧客から直接徴収・二重徴収なし)
    expect(call.merchantAmount).toBe(100_000_000n);
    expect(call.feeAmount).toBe(0n); // ERC20 paymaster: gas は paymaster 経由
    expect(call.extraRecipients).toBeUndefined();
  });

  it('gasQuote.error → エラーメッセージ表示 + ボタン disabled', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('error');
    render(<PaymentForm />);

    expect(screen.getByText(/エラー/)).toBeInTheDocument();
    // 生 RPC メッセージではなく i18n 化された friendly エラーが出る
    expect(screen.queryByText(/quote failed/)).toBeNull();
    expect(
      screen.getByText(/ガス代見積の取得に失敗しました/),
    ).toBeInTheDocument();
    // gas quote が ready していないので button は loading 表示で disabled
    expect(
      screen.getByRole('button', { name: /ガス代見積取得中/ }),
    ).toBeDisabled();
  });

  it('境界: 残高 = 必要額 ちょうど → 支払い可能 (insufficient ではない)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    // customer = 100 + 0.5 = 100.5 USDC ぴったり
    setBalance(100_500_000n);
    setSmartAccount(true);
    setGasQuote('ready', 500_000n);
    render(<PaymentForm />);
    expect(screen.queryByText(/残高が不足/)).toBeNull();
    expect(
      screen.getByRole('button', { name: /100\.5 USDC を支払う/ }),
    ).not.toBeDisabled();
  });

  it('境界: 残高 = 必要額 - 1 wei → insufficient', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(100_500_000n - 1n);
    setSmartAccount(true);
    setGasQuote('ready', 500_000n);
    render(<PaymentForm />);
    expect(screen.getByText(/残高が不足/)).toBeInTheDocument();
  });

  it('standard mode + USDC params: ガス代見積は呼ばれない (paymaster 不使用)、ネットワーク手数料行は「ウォレットで支払い」表示', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    // standard mode では erc20 mode mock 下でも gas を考慮しない
    setGasQuote('disabled');
    render(<PaymentForm />);

    // ネットワーク手数料行は「ウォレットで支払い」表示で出る (見積額は出さない)
    expect(screen.getByText(/ウォレットで支払い/)).toBeInTheDocument();
    // standard モードバッジは出る (タイトル + hint で複数箇所)
    expect(
      screen.getAllByText(/通常決済（ガス代は自分で負担）/).length,
    ).toBeGreaterThanOrEqual(1);
    // useGasQuoteUsdc は enabled=false で呼ばれる (no fetch)。第 1 引数は USDC deployment。
    expect(useGasQuoteUsdc).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'usdc' }),
      false,
    );
  });

  it('ERC20 mode で GasCongestedError → 生メッセージではなく i18n 案内が表示される', async () => {
    const { GasCongestedError } = await import('@/lib/gasCeiling');
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    setPayment('error', new GasCongestedError(baseSepolia.id, 1n, 5n));
    render(<PaymentForm />);

    expect(
      screen.getByText(/ネットワークが混雑しています/),
    ).toBeInTheDocument();
    // 生 message ("gas_congested: chainId=84532...") は出さない
    expect(screen.queryByText(/gas_congested/)).toBeNull();
  });

  it('USDC ERC20 mode + 接続済 → 「ガス代承認の状況を確認」リンクが BaseScan の approvals 画面を指す', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready');
    render(<PaymentForm />);

    const link = screen.getByRole('link', { name: /ガス代承認の状況を確認/ });
    expect(link).toHaveAttribute(
      'href',
      `https://sepolia.basescan.org/tokenapprovalchecker?search=${CUSTOMER}`,
    );
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer noopener');
  });

  it('JPYC sponsorship mode では approval リンクは表示されない (paymaster approve が無いため)', () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    render(<PaymentForm />);
    expect(screen.queryByText(/ガス代承認の状況を確認/)).toBeNull();
  });

  it('未接続では approval リンクは表示されない (アドレス不明)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: false });
    setGasQuote('ready');
    render(<PaymentForm />);
    expect(screen.queryByText(/ガス代承認の状況を確認/)).toBeNull();
  });

  it('split + ERC20 mode: gas を含めた customer total と extraRecipients が両立', async () => {
    const user = userEvent.setup();
    const B = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    setURL(
      `to=${MERCHANT}&token=usdc&amount=100&split=${B}:30`,
    );
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 500_000n); // 0.5 USDC
    setPayment('idle');
    render(<PaymentForm />);

    // customer = amount + gas = 100 + 0.5 = 100.5 USDC (fee=0)
    expect(
      screen.getByRole('button', { name: /100\.5 USDC を支払う/ }),
    ).not.toBeDisabled();

    await user.click(
      screen.getByRole('button', { name: /100\.5 USDC を支払う/ }),
    );
    const call = mutate.mock.calls[0][0];
    // distributable = amount - fee = 100 USDC (fee=0), primary 70% = 70, B 30% = 30
    expect(call.merchantAmount).toBe(70_000_000n);
    expect(call.extraRecipients[0].to.toLowerCase()).toBe(B.toLowerCase());
    expect(call.extraRecipients[0].amount).toBe(30_000_000n);
    expect(call.extraRecipients).toHaveLength(1);
  });
});

describe('PaymentForm — gas=merchant モード (店主が gas を負担)', () => {
  it('表示: customer pays exactly amount, merchant 控除済表示 (sponsorship gas=0)', () => {
    setURL(`to=${MERCHANT}&token=usdc&gas=merchant&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n); // sponsorship: gas 0
    render(<PaymentForm />);

    // 顧客支払額 = 100 (amount のまま)
    const dts = Array.from(document.querySelectorAll('dl dt')) as HTMLElement[];
    const customerDt = dts.find((d) =>
      /顧客支払額/.test(d.textContent ?? ''),
    )!;
    expect(customerDt.parentElement).toHaveTextContent('100 USDC');

    // 店主受取 = 100 (fee=0・gas=0 → 控除なし)。旧 99 (fee 1.0 控除) は出ない。
    expect(screen.queryByText('99 USDC')).not.toBeInTheDocument();
    expect(screen.getAllByText('100 USDC').length).toBeGreaterThanOrEqual(2);
  });

  it('JPYC ガス無料化: gas=merchant でも gas 控除なし (sponsorship JPYC・店主満額)', () => {
    setURL(`to=${MERCHANT}&token=jpyc&gas=merchant&amount=1000`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    setGasQuote('ready', 2n * 10n ** 18n);
    render(<PaymentForm />);

    // customer pays 1000 (内税)
    const dts = Array.from(document.querySelectorAll('dl dt')) as HTMLElement[];
    const customerDt = dts.find((d) =>
      /顧客支払額/.test(d.textContent ?? ''),
    )!;
    expect(customerDt.parentElement).toHaveTextContent('1000 JPYC');

    // JPYC 無料化: OpenPay が gas を全額負担 → 店主受取 = 1000 (満額・gas 控除なし)。
    // 旧モデルの 998 (gas 2 JPYC 控除) は出ない。
    expect(screen.queryByText('998 JPYC')).not.toBeInTheDocument();
    // 顧客支払額・店主受取がともに 1000 JPYC
    expect(screen.getAllByText('1000 JPYC').length).toBeGreaterThanOrEqual(2);
  });

  it('内税の hint テキストが表示される (店主負担)', () => {
    setURL(`to=${MERCHANT}&token=usdc&gas=merchant&amount=100`);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    // i18n updated: "店主がネットワーク手数料を負担"
    expect(
      screen.getByText(/店主が(?: gas|ネットワーク手数料)を負担/),
    ).toBeInTheDocument();
  });

  it('submit: JPYC 無料化で gas=merchant でも徴収なし (merchant 満額・各額 0)', async () => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=jpyc&gas=merchant&amount=1000`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    setGasQuote('ready', 2n * 10n ** 18n);
    setPayment('idle');
    render(<PaymentForm />);

    await user.click(screen.getByRole('button', { name: /1000 JPYC を支払う/ }));

    const call = mutate.mock.calls[0][0];
    // JPYC 無料化: OpenPay が gas を全額負担し一切徴収しない → merchant 満額 1000、
    // fee / networkFeeEquivalent / gasReimbursement はすべて 0 (feeReceiver 送金なし)。
    expect(call.merchantAmount).toBe(1000n * 10n ** 18n);
    expect(call.feeAmount).toBe(0n);
    expect(call.networkFeeEquivalent).toBe(0n);
    expect(call.gasReimbursement).toBe(0n);
  });

  it('境界 underflow: amount < fee + gas → エラー表示 + 送信 disabled', () => {
    setURL(`to=${MERCHANT}&token=usdc&gas=merchant&amount=0.3`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 500_000n); // gas 0.5 USDC
    render(<PaymentForm />);

    // fee=0: amount=0.3 USDC, gas=0.5 → 0.3 - 0 - 0.5 < 0 → underflow
    expect(screen.getByText(/店主受取が 0 になります/)).toBeInTheDocument();
    // underflow (merchantReceives===0) ではボタンが btnEnterAmount に切替 + disabled
    expect(
      screen.getByRole('button', { name: /金額を入力/ }),
    ).toBeDisabled();
  });

  it('境界 ちょうど: gas == amount → merchant=0、underflow とみなす', () => {
    setURL(`to=${MERCHANT}&token=usdc&gas=merchant&amount=0.1`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(<PaymentForm />);
    // fee=0: amount=0.1, gas=0.1 → merchant = 0.1 - 0 - 0.1 = 0 → underflow
    expect(screen.getByText(/店主受取が 0 になります/)).toBeInTheDocument();
  });

  it('default (gas 省略 = customer mode) の挙動: customer = amount + gas', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    // customer = amount + gas = 100 + 0 = 100 (運営手数料は merchant 控除で隠れる)
    expect(
      screen.getByRole('button', { name: /100 USDC を支払う/ }),
    ).not.toBeDisabled();
  });

  it('split + 内税: distributable = amount - fee - gas が % で按分', async () => {
    const user = userEvent.setup();
    const B = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    setURL(
      `to=${MERCHANT}&token=usdc&gas=merchant&amount=100&split=${B}:50`,
    );
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 500_000n); // gas 0.5
    setPayment('idle');
    render(<PaymentForm />);

    await user.click(screen.getByRole('button', { name: /100 USDC を支払う/ }));
    const call = mutate.mock.calls[0][0];
    // distributable = 100 - 0 (fee) - 0.5 (gas) = 99.5, primary 50% = 49.75, B 50% = 49.75
    expect(call.merchantAmount).toBe(49_750_000n);
    expect(call.extraRecipients[0].amount).toBe(49_750_000n);
    // fee=0。gas (0.5) を回収: networkFeeEquivalent=会計記録 / gasReimbursement=実 on-chain 送金額。
    expect(call.feeAmount).toBe(0n);
    expect(call.networkFeeEquivalent).toBe(500_000n);
    expect(call.gasReimbursement).toBe(500_000n);
  });

  it('JPYC + split: 利用料 0 の sponsorship 経路で払わせない (送信 0 件・案内を出す)', async () => {
    // 旧「JPYC ガス無料化: split でも gas 控除なし (受取人満額按分・徴収 0)」の反転 (2026-10-11 user 承認)。
    // JPYC の split は relay を外れて Pimlico の sponsorship (利用料 0・feeReceiver 送金なし) になるため、
    // 送信させずに「お店に QR を作り直してもらう」案内を出す。
    const user = userEvent.setup();
    const B = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    setURL(`to=${MERCHANT}&token=jpyc&gas=merchant&amount=1000&split=${B}:50`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(2000n * 10n ** 18n);
    setSmartAccount(true);
    setGasQuote('ready', 2n * 10n ** 18n);
    setPayment('idle');
    render(<PaymentForm />);

    expect(screen.getByText('この QR は JPYC では支払えません')).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'この QR では支払えません' });
    expect(btn).toBeDisabled();
    await user.click(btn);
    expect(mutate).not.toHaveBeenCalled();
    expect(relayMutate).not.toHaveBeenCalled();
    expect(standardMutate).not.toHaveBeenCalled();
  });
});

describe('PaymentForm → CrossChainHint props 統合 (LARP audit C1)', () => {
  beforeEach(() => {
    crossChainHintSpy.mockClear();
  });

  it('USDC + amount 確定 + 接続済 → Hint が render され props が flow', async () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: 84532 });
    mockHook(useSmartAccount, {
      data: { smartAccountClient: {}, pimlicoClient: {} },
    });
    mockHook(useGasQuoteUsdc, { data: { gasAmount: 0n } });
    mockHook(useGasQuoteJpyc, { data: { gasAmount: 0n } });
    mockHook(useBatchPayment, { isPending: false, error: null });
    mockHook(useStandardPayment, { isPending: false, error: null });
    vi.mocked(useReadContract).mockReturnValue({
      data: 1_000_000_000n, // 1000 USDC 残高
    } as never);

    render(<PaymentForm />);

    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const props = crossChainHintSpy.mock.lastCall?.[0] as Record<string, unknown>;
    expect(props.token).toBe('usdc');
    expect(props.enabled).toBe(true);
    expect(props.targetChainId).toBe(84532); // Base Sepolia (testnet env)
    expect(props.recipient).toBe(MERCHANT);
    expect(props.displayDecimals).toBe(6);
    // requiredAtomic は totalCustomerOutflow。OpenPay 手数料は常に店主負担
    // (顧客不可視、memory project_fee_model) なので、customer outflow は
    // amount + gas (gas=customer 時) = 100 + 0 = 100 USDC = 100_000_000n
    expect(props.requiredAtomic).toBe(100_000_000n);
    // tokenAddress は USDC Base Sepolia
    expect(props.tokenAddress).toBe(
      '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    );
    // 別チェーンからの支払いも、始めたときに結果の部品を読む。
    const preloads = [PaymentStatusPanel, PaymentResultPanel].map((part) => vi.spyOn(part, 'preload'));
    act(() => (props.onAttemptStart as (amount: bigint) => void)(100_000_000n));
    for (const preload of preloads) expect(preload).toHaveBeenCalledOnce();
  });

  it('JPYC では Hint render されない (token guard)', async () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=1000`);
    setAccount({ connected: true, chainId: 80002 });
    mockHook(useSmartAccount, {
      data: { smartAccountClient: {}, pimlicoClient: {} },
    });
    mockHook(useGasQuoteJpyc, { data: { gasAmount: 0n } });
    mockHook(useBatchPayment, { isPending: false, error: null });
    mockHook(useStandardPayment, { isPending: false, error: null });
    vi.mocked(useReadContract).mockReturnValue({
      data: 100_000_000_000_000_000_000_000n, // 100K JPYC
    } as never);

    render(<PaymentForm />);

    // PaymentForm の guard で {params.token === 'usdc' && address && ...} は false
    // → CrossChainHint コンポーネント自体が mount されない
    await waitFor(() => {
      // payment button が render されたことを wait (PaymentForm 自体は描画完了)
      expect(document.querySelectorAll('button').length).toBeGreaterThan(0);
    });
    expect(crossChainHintSpy).not.toHaveBeenCalled();
  });

  it('未接続 (address 無し) で USDC → Hint render されない (address guard)', async () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: false });
    mockHook(useSmartAccount, { data: undefined });
    mockHook(useGasQuoteUsdc, { data: { gasAmount: 0n } });
    mockHook(useGasQuoteJpyc, { data: { gasAmount: 0n } });
    mockHook(useBatchPayment, { isPending: false, error: null });
    mockHook(useStandardPayment, { isPending: false, error: null });
    vi.mocked(useReadContract).mockReturnValue({ data: undefined } as never);

    render(<PaymentForm />);

    await waitFor(() => {
      expect(document.querySelectorAll('button').length).toBeGreaterThan(0);
    });
    expect(crossChainHintSpy).not.toHaveBeenCalled();
  });

  it('URL に crossChain=false → Hint の enabled=false で render', async () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&crossChain=false`);
    setAccount({ connected: true, chainId: 84532 });
    mockHook(useSmartAccount, {
      data: { smartAccountClient: {}, pimlicoClient: {} },
    });
    mockHook(useGasQuoteUsdc, { data: { gasAmount: 0n } });
    mockHook(useGasQuoteJpyc, { data: { gasAmount: 0n } });
    mockHook(useBatchPayment, { isPending: false, error: null });
    mockHook(useStandardPayment, { isPending: false, error: null });
    vi.mocked(useReadContract).mockReturnValue({
      data: 100_000_000n,
    } as never);

    render(<PaymentForm />);

    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const props = crossChainHintSpy.mock.lastCall?.[0] as Record<string, unknown>;
    // store が opt-out した状態は enabled=false で hint へ伝播
    expect(props.enabled).toBe(false);
  });

  it('split つきの QR → Hint の enabled=false (cross-chain は主受取人へ全額を送り分配を無視するため)', async () => {
    const B = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    setURL(`to=${MERCHANT}&token=usdc&amount=10&split=${B}:30`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);

    render(<PaymentForm />);

    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const props = crossChainHintSpy.mock.lastCall?.[0] as Record<string, unknown>;
    expect(props.enabled).toBe(false);
  });

  it.each(['pending', 'success'] as const)(
    '親の通常決済が %s の間は cross-chain execute を無効化',
    async (state) => {
      setURL(`to=${MERCHANT}&token=usdc&amount=10`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 0n);
      setPayment(state);

      render(<PaymentForm />);

      await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
      const props = crossChainHintSpy.mock.lastCall?.[0] as {
        executionDisabled: boolean;
      };
      expect(props.executionDisabled).toBe(true);
    },
  );

  it('cross-chain 実行中は親 Pay を止め、成功を親 panel/overlay に表示する', async () => {
    window.localStorage.clear();
    const mintTxHash = `0x${'f'.repeat(64)}` as const;
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    setPayment('idle');

    render(<PaymentForm />);

    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const props = crossChainHintSpy.mock.lastCall?.[0] as {
      onAttemptStart: (amount: bigint) => void;
      onExecutingChange: (executing: boolean) => void;
      onSuccess: (result: {
        path: 'gateway';
        transferSpecHash: `0x${string}`;
        settlement: 'transaction';
        attestation: `0x${string}`;
        attestationSignature: `0x${string}`;
        mintTxHash: `0x${string}`;
        destChainId: number;
      }) => void;
    };
    const payBtn = screen.getByRole('button', { name: /10 USDC を支払う/ });
    expect(payBtn).toBeEnabled();

    act(() => {
      props.onAttemptStart(10_000_000n);
      props.onExecutingChange(true);
    });
    expect(payBtn).toBeDisabled();

    act(() => props.onExecutingChange(false));
    expect(payBtn).toBeEnabled();

    act(() => {
      props.onAttemptStart(10_000_000n);
      props.onSuccess({
        path: 'gateway',
        settlement: 'transaction',
        transferSpecHash: keccak256(encodedSpec()),
        attestation: gatewayAttestation().attestation,
        attestationSignature: gatewayAttestation().signature,
        mintTxHash,
        destChainId: baseSepolia.id,
      });
    });
    expect(payBtn).toBeDisabled();
    // 成功の表示は遅れて読み込む部品 (next/dynamic) の中なので、出るまで待つ (この行だけを選んで流すと、まだ読み込まれていない)。
    expect(
      (await screen.findAllByText(/決済が完了しました|決済完了/)).length,
    ).toBeGreaterThan(0);
    // hash を出す panel も遅れて読み込む部品なので、同じく出るまで待つ (見出しは overlay だけでも出る)。
    expect((await screen.findAllByText(mintTxHash)).length).toBeGreaterThan(0);
    await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
    expect(loadPayerReceipts()[0]).toEqual(
      expect.objectContaining({
        receiptId: `gateway:${baseSepolia.id}:${keccak256(encodedSpec())}`,
        amount: '10',
        chainId: baseSepolia.id,
        merchantAddress: MERCHANT,
        payerAddress: CUSTOMER,
        paymentMode: 'cross-chain',
        sourceRoute: '/pay',
      }),
    );
    expect(
      await screen.findByText('OpenPay 電子レシート'),
    ).toBeInTheDocument();
  });
});

// PR-15e: cross-chain (CrossChainHint の子) の走査と実行の間は、直接の払いをさせない。判定の式は derivePayGuards
// (tests/lib/paymentFlowGuards.test.ts の真理値表) が見ているが、画面の段 (PaymentForm が持つ lock の state・scope・子へ渡す
// callback → 支払いのボタン) を見ていたのは、CCTP の中断記録の行 (上の A-1) と、すぐ上の行 (実行中は押せない・成功の直後は
// 押せない) だけだった。ここでは残りを固定する: Arc の最初の報告まで・scope (account・受取先・額) が変わってから報告し直す
// まで・onAttemptStart だけ・onSuccess の後 (「送信中」の表示は外れるが、子の報告が届いても払えない)。
// この file の stub は自分では報告しないので、報告は 1 回ずつ手で届ける。
describe('PaymentForm — cross-chain の走査と実行の間は、直接の払いができない (PR-15e)', () => {
  type HintProps = {
    onAttemptStart: (amount: bigint) => void;
    onExecutingChange: (executing: boolean) => void;
    onSuccess: (result: import('@/hooks/useCrossChainPayment').ExecuteResult) => void;
  };
  // 子へ渡した最新の props (callback は scope が変わると作り直されるので、呼ぶたびに取り直す)。
  const hintProps = () => crossChainHintSpy.mock.lastCall![0] as HintProps;
  const sendingButton = () => screen.getByRole('button', { name: /送信中/ });

  beforeEach(() => {
    crossChainHintSpy.mockClear();
  });

  // Arc の走査の lock が効くのは token = usdc・chain = arc・接続済みのとき (derivePayGuards の arcRecoveryScanning)。
  describe('Arc (通常決済): 子が走査の結果を報告するまで', () => {
    const ARC_CHAIN_ID = 5042002;
    const OTHER_MERCHANT: Address = '0x3333333333333333333333333333333333333333';
    const OTHER_CUSTOMER: Address = '0x8888888888888888888888888888888888888888';
    const arcFlag = env as { enableUsdcArc: boolean };
    const arcFlagBefore = env.enableUsdcArc;
    const connectArc = (address: Address) =>
      mockHook(useAccount, { address, isConnected: true, chainId: ARC_CHAIN_ID });

    beforeEach(() => {
      // URL の parser は、flag が ON のときだけ chain=arc を通す (Arc は mode=standard だけ)。
      arcFlag.enableUsdcArc = true;
      connectArc(CUSTOMER);
      setBalance(50_000_000n);
    });
    afterEach(() => {
      arcFlag.enableUsdcArc = arcFlagBefore;
    });

    function expectClosed() {
      expect(sendingButton()).toBeDisabled();
      expect(screen.queryByRole('button', { name: /USDC を支払う/ })).toBeNull();
      fireEvent.click(sendingButton());
      expect(standardMutate).not.toHaveBeenCalled();
      expect(mutate).not.toHaveBeenCalled();
    }
    function expectOpenAndPay(name: string, merchant: Address, merchantAmount: bigint) {
      const pay = screen.getByRole('button', { name });
      expect(pay).toBeEnabled();
      fireEvent.click(pay);
      expect(standardMutate).toHaveBeenCalledOnce();
      expect(standardMutate.mock.calls[0][0]).toMatchObject({ merchant, merchantAmount });
    }

    it('報告が届くまで支払いのボタンは押せず、押しても送信されない。「実行中」(true) の報告でも閉じたままで、「実行中でない」(false) が届くと払える', async () => {
      setURL(`to=${MERCHANT}&token=usdc&chain=arc&mode=standard&amount=10`);
      render(<PaymentForm />);
      await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
      expectClosed();

      act(() => hintProps().onExecutingChange(true));
      expectClosed();

      act(() => hintProps().onExecutingChange(false));
      expectOpenAndPay('10 USDC を支払う', MERCHANT, 10_000_000n);
    });

    // scope = account・chain・受取先・額。どれかが変わると、前の scope への報告では開かない。
    // どの行も、変える前に「10 USDC を払える」(支払いのボタンが enabled) ところから始める。
    const fixedAmountQuery = `to=${MERCHANT}&token=usdc&chain=arc&mode=standard&amount=10`;
    it.each<{
      name: string;
      query: string;
      // 額を打つ QR (URL に amount が無い) だけ: 始める前に打つ額。
      typeFirst?: string;
      change: (view: ReturnType<typeof render>) => void;
      payName: string;
      merchant: Address;
      merchantAmount: bigint;
    }>([
      {
        name: '額',
        query: `to=${MERCHANT}&token=usdc&chain=arc&mode=standard`,
        typeFirst: '10',
        change: () => fireEvent.change(screen.getByPlaceholderText('10.00'), { target: { value: '20' } }),
        payName: '20 USDC を支払う',
        merchant: MERCHANT,
        merchantAmount: 20_000_000n,
      },
      {
        name: '受取先',
        query: fixedAmountQuery,
        change: (view) => {
          setURL(`to=${OTHER_MERCHANT}&token=usdc&chain=arc&mode=standard&amount=10`);
          view.rerender(<PaymentForm />);
        },
        payName: '10 USDC を支払う',
        merchant: OTHER_MERCHANT,
        merchantAmount: 10_000_000n,
      },
      {
        name: 'account',
        query: fixedAmountQuery,
        change: (view) => {
          connectArc(OTHER_CUSTOMER);
          view.rerender(<PaymentForm />);
        },
        payName: '10 USDC を支払う',
        merchant: MERCHANT,
        merchantAmount: 10_000_000n,
      },
    ])('報告の後に $name が変わると、子が報告し直すまで閉じる', async ({ query, typeFirst, change, payName, merchant, merchantAmount }) => {
      setURL(query);
      const view = render(<PaymentForm />);
      await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
      act(() => hintProps().onExecutingChange(false));
      if (typeFirst !== undefined) {
        // 額を打つこと自体が scope を変えるので、打った額への報告を届けてから始める。
        fireEvent.change(screen.getByPlaceholderText('10.00'), { target: { value: typeFirst } });
        act(() => hintProps().onExecutingChange(false));
      }
      expect(screen.getByRole('button', { name: '10 USDC を支払う' })).toBeEnabled();

      change(view);
      expectClosed();

      act(() => hintProps().onExecutingChange(false));
      expectOpenAndPay(payName, merchant, merchantAmount);
    });
  });

  describe('USDC (ガスレス): 子が実行を始めた後', () => {
    beforeEach(() => {
      window.localStorage.clear();
      setURL(`to=${MERCHANT}&token=usdc&amount=10`);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(20_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 0n);
    });

    // すぐ上の「cross-chain 実行中は親 Pay を止め…」は onAttemptStart と onExecutingChange(true) を同じ act で呼ぶので、
    // onAttemptStart の lock を消しても通る。ここは onAttemptStart だけで見る。
    it('onAttemptStart だけで (onExecutingChange(true) が届く前でも) 閉じ、押しても送信されない。「実行中でない」が届くと戻る', async () => {
      render(<PaymentForm />);
      await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
      expect(screen.getByRole('button', { name: '10 USDC を支払う' })).toBeEnabled();

      act(() => hintProps().onAttemptStart(10_000_000n));
      expect(sendingButton()).toBeDisabled();
      expect(screen.queryByRole('button', { name: '10 USDC を支払う' })).toBeNull();
      fireEvent.click(sendingButton());
      expect(mutate).not.toHaveBeenCalled();

      act(() => hintProps().onExecutingChange(false));
      expect(screen.getByRole('button', { name: '10 USDC を支払う' })).toBeEnabled();
    });

    // lock (送信中) は onSuccess で外れるが、cross-chain の結果がある間は「やり直せない」で閉じたまま
    // (もう一度払うと、同じ受取先への 2 件目の送金になる)。すぐ上の行は成功の直後に押せないことだけを見ていて、
    // 「送信中」の表示が外れることと、その後の子の報告でも開かないことは見ていない。
    it('onSuccess の後は「送信中」の表示が外れても、支払いのボタンは押せないまま。子の報告でも開かない', async () => {
      render(<PaymentForm />);
      await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
      expect(screen.getByRole('button', { name: '10 USDC を支払う' })).toBeEnabled();

      act(() => hintProps().onAttemptStart(10_000_000n));
      expect(sendingButton()).toBeDisabled();
      act(() => hintProps().onSuccess({
        path: 'cctp-v2',
        burnTxHash: `0x${'f'.repeat(64)}`,
        mintTxHash: `0x${'e'.repeat(64)}`,
        destChainId: baseSepolia.id,
      }));

      const pay = screen.getByRole('button', { name: '10 USDC を支払う' });
      expect(pay).toBeDisabled();
      expect(screen.queryByRole('button', { name: /送信中/ })).toBeNull();
      fireEvent.click(pay);
      expect(mutate).not.toHaveBeenCalled();

      act(() => hintProps().onExecutingChange(false));
      expect(screen.getByRole('button', { name: '10 USDC を支払う' })).toBeDisabled();
      expect(mutate).not.toHaveBeenCalled();
    });
  });
});

describe('PaymentForm — 動的 QR (FX 換算・有効期限)', () => {
  it('exp 過去: UI 目安超過とサーバ非強制を開示 + 支払いボタンが無効', async () => {
    setURL(
      `to=${MERCHANT}&token=usdc&chain=polygon&amount=6.4&refAmt=1000&fxRate=150&exp=1000`,
    );
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setSmartAccount(true);
    setGasQuote('ready');
    render(<PaymentForm />);

    // UI 上の目安期限超過バナー (effect で now 取得後に確定)
    expect(
      await screen.findByText(/OpenPay 画面上の目安期限を過ぎています/),
    ).toBeInTheDocument();
    expect(screen.getByText(/期限はサーバ強制ではありません/)).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: /画面上の目安期限を超過/ });
    expect(btn).toBeDisabled();
  });

  it('exp 過去: CrossChainHint も enabled=false (代替 cross-chain 経路も封じる)', async () => {
    setURL(
      `to=${MERCHANT}&token=usdc&chain=polygon&amount=6.4&refAmt=1000&fxRate=150&exp=1000`,
    );
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setSmartAccount(true);
    setGasQuote('ready');
    render(<PaymentForm />);

    // 期限切れ確定後 (effect で now 計測) を待ってから props を検査
    await screen.findByText(/OpenPay 画面上の目安期限を過ぎています/);
    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const props = crossChainHintSpy.mock.lastCall?.[0] as Record<string, unknown>;
    expect(props.enabled).toBe(false);
  });

  it('exp 未来: 文脈行 (1000 JPYC ≈ 6.4 USDC) + レート + 残り時間、btnExpired は出ない', async () => {
    const future = Math.floor(Date.now() / 1000) + 600;
    setURL(
      `to=${MERCHANT}&token=usdc&chain=polygon&amount=6.4&refAmt=1000&fxRate=150&exp=${future}`,
    );
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setSmartAccount(true);
    setGasQuote('ready');
    setBalance(100_000_000n); // 100 USDC ≫ 6.5 USDC
    render(<PaymentForm />);

    // anchor 文脈行 (元の円価格 ≈ 請求 USDC 額)
    expect(screen.getByText(/1000 JPYC ≈ 6\.4 USDC/)).toBeInTheDocument();
    // 生成時レート
    expect(screen.getByText(/1 USDC = 150 円/)).toBeInTheDocument();
    // 残り時間カウントダウン (effect 後)
    expect(await screen.findByText(/残り \d+:\d{2}/)).toBeInTheDocument();
    // 期限切れ表示は出ない
    expect(
      screen.queryByText(/OpenPay 画面上の目安期限を過ぎています/),
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: /画面上の目安期限を超過/ }),
    ).toBeNull();
  });

  it('exp 未来→経過: UI の期限目安を適用し submit が無効化される (fake timers)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      const t0 = new Date(2026, 5, 3, 12, 0, 0).getTime();
      vi.setSystemTime(t0);
      const exp = Math.floor(t0 / 1000) + 5; // 5 秒後に失効
      setURL(
        `to=${MERCHANT}&token=usdc&chain=polygon&amount=6.4&refAmt=1000&fxRate=150&exp=${exp}`,
      );
      setAccount({ connected: true, chainId: polygonAmoy.id });
      setSmartAccount(true);
      setGasQuote('ready');
      setBalance(100_000_000n);
      render(<PaymentForm />);

      // 初期: 期限内 (バナー無し)
      expect(
        screen.queryByText(/OpenPay 画面上の目安期限を過ぎています/),
      ).toBeNull();

      // 6 秒経過 → interval が expired を flip
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });

      expect(
        screen.getByText(/OpenPay 画面上の目安期限を過ぎています/),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: /画面上の目安期限を超過/ }),
      ).toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('exp 過去: 期限切れ QR 遭遇を logger.warn(pay.qr_expired) で観測 (Sentry alertable)', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    setURL(
      `to=${MERCHANT}&token=usdc&chain=polygon&amount=6.4&refAmt=1000&fxRate=150&exp=1000`,
    );
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setSmartAccount(true);
    setGasQuote('ready');
    render(<PaymentForm />);
    await screen.findByText(/OpenPay 画面上の目安期限を過ぎています/);
    await waitFor(() =>
      expect(warnSpy).toHaveBeenCalledWith(
        'pay.qr_expired',
        expect.objectContaining({ asset: 'usdc' }),
      ),
    );
    warnSpy.mockRestore();
  });

  it('exp 無し (通常 QR): 期限切れバナーも文脈行も出ない (従来挙動)', async () => {
    setURL(`to=${MERCHANT}&token=usdc&chain=polygon&amount=6.4`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setSmartAccount(true);
    setGasQuote('ready');
    setBalance(100_000_000n);
    render(<PaymentForm />);

    expect(
      screen.queryByText(/OpenPay 画面上の目安期限を過ぎています/),
    ).toBeNull();
    expect(screen.queryByText(/≈/)).toBeNull();
    // 通常の支払いボタンが出る (期限切れラベルではない)
    expect(
      screen.queryByRole('button', { name: /画面上の目安期限を超過/ }),
    ).toBeNull();
  });
});

// 「署名安心 UX」(plans/sign-reassurance-ux.md・P1)。relay free mode (forwarder 未設定)
// でのみ Pay ボタン直上に SignReassurance パネルを出す。
describe('PaymentForm — 署名安心パネル (SignReassurance・relay free)', () => {
  // test env では 'polygon' slug は Amoy に解決される (既存 JPYC テストと同じ)。
  function setupRelayFree() {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null); // free
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
  }

  it('relay free + 金額あり → パネル表示 + 金額一致 (照合表に生の数字)', () => {
    setupRelayFree();
    render(<PaymentForm />);

    // 安心パネルの見出し + バッジ。
    expect(
      screen.getByText(/求められるのは「署名」1回だけ/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Approve \(利用許可\) は求めません/)).toBeInTheDocument();
    // バッジの金額が請求額 (300 JPYC) と一致。
    expect(
      screen.getByText(/動かせるのは 300 JPYC ちょうど/),
    ).toBeInTheDocument();
    // 折りたたみ照合表に署名する生の数字 (300 * 10^18) が出る = mutate に渡す value と同一。
    expect(screen.getByText('300000000000000000000')).toBeInTheDocument();
  });

  it('relay.isPending → 署名待ち文言に切替 (通常バッジは消える)', () => {
    setupRelayFree();
    setRelay('pending-flow');
    render(<PaymentForm />);

    expect(
      screen.getByText(/ウォレットの署名画面をご確認ください/),
    ).toBeInTheDocument();
    // 通常パネルのバッジは置換されて出ない。
    expect(screen.queryByText(/Approve \(利用許可\) は求めません/)).toBeNull();
  });

  it('standard 経路では非表示 (relay でないため)', () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<PaymentForm />);
    expect(screen.queryByText(/求められるのは「署名」1回だけ/)).toBeNull();
  });

  it('USDC (非 relay) では非表示', () => {
    // resolveJpycGaslessProvider は USDC でも 'pimlico-7702' (beforeEach 既定)。
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    expect(screen.queryByText(/求められるのは「署名」1回だけ/)).toBeNull();
  });

  it('forwarder 構成 (recover) → jpyc-relay-recover パネル (確定モデル: merchant 固定・ウォレット表示=表示額)', () => {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    // forwarder をアドレスに差し替える = recover 構成。fee=2 JPYC (relayGasFeeValue mock)。
    vi.mocked(jpycForwarderFor).mockReturnValue(
      '0x1111111111111111111111111111111111111111',
    );
    // URL は gas 既定 customer だが、確定モデル (2026-06-13) で /pay recover は merchant 固定。
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<PaymentForm />);
    // 見出しは free と共通。merchant モードはウォレット表示 = 表示額 300 JPYC ちょうど
    // (手数料は受取から内枠吸収・上乗せ表記は出ない)。
    expect(
      screen.getByText(/求められるのは「署名」1回だけ/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/動かせるのは 300 JPYC ちょうど/),
    ).toBeInTheDocument();
    // customer 内訳 (お支払い + 手数料) は merchant では出ない。
    expect(screen.queryByText(/お支払い 300 \+ 手数料 2/)).toBeNull();
    // 照合表に signedTotal (= merchantValue 298 + feeValue 2 = 300 * 10^18) の生の数字が出る。
    expect(screen.getByText('300000000000000000000')).toBeInTheDocument();
  });

  it('金額未入力 (据え置き QR) では非表示 (amountWei=0)', () => {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null);
    setURL(`to=${MERCHANT}&token=jpyc`); // amount 無し
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<PaymentForm />);
    expect(screen.queryByText(/求められるのは「署名」1回だけ/)).toBeNull();
  });
});

// B1 graceful degradation: relay が API レベルで失敗したとき、ガス代自己負担の「通常決済」へ
// 1 タップ切替する banner を Pay ボタン直上に出す。on-chain revert (data.success===false) は
// 別経路 (revertedNoFeedback) で扱うため、ここでは relay.error (= API 失敗) のみ対象。
describe('PaymentForm — relay 失敗時の通常決済フォールバック (B1)', () => {
  function setupRelayError(errMsg = 'rate_limited') {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null); // free
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    setRelay('error', { errMsg });
  }

  // 2026-10-13 本番: ウォレットで署名を拒否しただけで relay の失敗として Sentry に上がり、画面にも
  // 「完了できませんでした」と通常決済への切替が出ていた。取り消しは失敗ではない。
  it('署名を拒否 → 失敗表示・切替 banner・Sentry 送信を出さず、送信前の画面に戻る', () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    setupRelayError('User rejected the request.\n\nDetails: User rejected the request.\nVersion: viem@2.56.3');
    render(<PaymentForm />);
    expect(screen.queryByText(/ガスレス決済が一時的に利用できません/)).toBeNull();
    expect(screen.queryByText(/完了できませんでした/)).toBeNull();
    expect(screen.queryByText(/User rejected/)).toBeNull();
    expect(screen.getByRole('button', { name: /300 JPYC を支払う/ })).toBeEnabled();
    expect(errorSpy.mock.calls.filter(([msg]) => msg === 'payment.relay.failed')).toHaveLength(0);
    errorSpy.mockRestore();
  });

  it('拒否以外の relay 失敗は従来どおり payment.relay.failed を記録する', () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    setupRelayError('boom');
    render(<PaymentForm />);
    expect(screen.getByText(/ガスレス決済が一時的に利用できません/)).toBeInTheDocument();
    expect(errorSpy.mock.calls.filter(([msg]) => msg === 'payment.relay.failed')).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it('auto recovery→成功で成功描画/控え/履歴を各 1 回だけ確定する', async () => {
    window.localStorage.clear();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null);
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id, address: MERCHANT });
    setBalance(10_000n * 10n ** 18n);
    const value = 300n * 10n ** 18n;
    const variables = { merchant: MERCHANT, value, gasMode: 'merchant' as const };
    const user = userEvent.setup();
    const rendered = render(<PaymentForm />);

    await user.click(screen.getByRole('button', { name: /300 JPYC を支払う/ }));
    setRelay('pending-flow', { recoveryState: 'auto', variables });
    rendered.rerender(<PaymentForm />);
    expect(screen.getByText(/支払い結果を確認しています/)).toBeInTheDocument();

    const txHash = `0x${'e'.repeat(64)}` as `0x${string}`;
    setRelay('success', { txHash, variables });
    rendered.rerender(<PaymentForm />);
    expect(screen.getAllByText(/決済が完了しました|決済完了/).length).toBeGreaterThan(0);
    rendered.rerender(<PaymentForm />);

    expect(loadPayerReceipts().filter((r) => r.receiptId === txHash)).toHaveLength(1);
    expect(loadHistory().filter((e) => e.txHash === txHash)).toHaveLength(1);
  });

  it('reload 復元した relay 成功は保存済み金額・送受信者で履歴と控えを作る', async () => {
    window.localStorage.clear();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null);
    const restoredMerchant =
      '0x3333333333333333333333333333333333333333' as Address;
    const restoredCustomer =
      '0x8888888888888888888888888888888888888888' as Address;
    const value = 777n * 10n ** 18n;
    const txHash = `0x${'7'.repeat(64)}` as `0x${string}`;
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    setRelay('success', {
      txHash,
      variables: {
        merchant: restoredMerchant,
        value,
        gasMode: 'customer',
      },
      restoredIntent: {
        chainId: polygonAmoy.id,
        from: restoredCustomer,
        merchant: restoredMerchant,
        merchantValue: value.toString(),
        feeValue: '0',
        nonce: `0x${'6'.repeat(64)}`,
        validBefore: '9999999999',
        routeKind: 'free',
        issuedAt: 1,
      },
    });

    render(<PaymentForm />);

    expect(screen.getAllByText(txHash).length).toBeGreaterThan(0);
    await waitFor(() => expect(loadHistory()).toHaveLength(0));
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  // 第 8 回レビュー A-01: relay の tx が revert し、authorization が別の tx で使用済み (または revert のブロックに
  // 固定して読めない) とき、server は 202 pending (txHash なし) を返す。画面は「失敗」(errorReverted) でなく確認待ちを
  // 出し、revert した tx への Explorer リンクも出さない。hash なしの pending は履歴と控えを作らない (どの tx か分からない
  // ものを記録しない・現状の仕様)。再読み込み後に status で解決した成功も上のテストのとおり履歴と控えを作らない
  // (誤帰属を避ける) = この経路の支払いは履歴・控えに残らないのが現状の限界 (PR #938 に記載)。
  it('A-01: hash なしの relay pending は確認待ちを出し (失敗表示なし)、履歴と控えを作らない', async () => {
    window.localStorage.clear();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null);
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    const variables = { merchant: MERCHANT, value: 300n * 10n ** 18n, gasMode: 'customer' as const };
    const user = userEvent.setup();
    const rendered = render(<PaymentForm />);

    await user.click(screen.getByRole('button', { name: /300 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    // server の 202 {pending:true, txHash:null} を hook が {txHash:null, success:false, pending:true} にした状態。
    setRelay('broadcast-pending', { hashless: true, hasActiveIntent: true, variables });
    rendered.rerender(<PaymentForm />);

    expect((await screen.findAllByText(/送信済み・確認待ち/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/送金がネットワーク上で失敗しました/)).toBeNull();
    expect(screen.queryByText('Explorer で確認')).toBeNull();
    // 再送 (新しい署名) はできない。
    expect(screen.getByRole('button', { name: /300 JPYC を支払う/ })).toBeDisabled();
    rendered.rerender(<PaymentForm />);
    await waitFor(() => expect(loadHistory()).toHaveLength(0));
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  it('relay error (rate_limited): friendly 文言 + 通常決済へ切替 banner (生コードは非表示)', () => {
    setupRelayError('rate_limited');
    render(<PaymentForm />);
    // friendly 文言は banner 内に 1 度だけ出る (生コードは出さない)。
    expect(screen.getByText(/短時間に決済が集中/)).toBeInTheDocument();
    expect(screen.queryByText('rate_limited')).toBeNull();
    // banner の title + 切替ボタン。
    expect(
      screen.getByText(/ガスレス決済が一時的に利用できません/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeInTheDocument();
  });

  it('friendly 文言は 1 度だけ表示 (赤エラーボックスとの重複なし)', () => {
    setupRelayError('rate_limited');
    render(<PaymentForm />);
    // 文言は banner 内のみ (旧 errorTitle 付き赤ボックスでは重複表示しない)。
    expect(screen.getAllByText(/短時間に決済が集中/)).toHaveLength(1);
    // 汎用エラー見出し (errorTitle) は relay fallback では出さない。
    expect(screen.queryByText('エラー')).toBeNull();
  });

  it('切替ボタンを押すと standard モードへ (banner 消滅 + 通常決済バッジ表示)', async () => {
    const user = userEvent.setup();
    setupRelayError('rate_limited');
    render(<PaymentForm />);

    await user.click(
      screen.getByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    );

    // modeOverride='standard' → isStandard。relay banner は消え通常決済 UI に変わる。
    expect(
      screen.queryByText(/ガスレス決済が一時的に利用できません/),
    ).toBeNull();
    // 通常決済バッジ (standardModeTitle) が出る。
    expect(
      screen.getAllByText(/通常決済（ガス代は自分で負担）/).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it.each([
    ['relay_not_configured', /リレー\) は現在ご利用いただけません/],
    ['insufficient_balance', /JPYC の残高が不足/],
    ['fee_required', /現在停止しています/],
    ['boom', /完了できませんでした/],
  ])(
    'relay error (%s) でも切替 banner を出す (API レベル失敗は通常決済が次手)',
    (errMsg, bodyPattern) => {
      setupRelayError(errMsg);
      render(<PaymentForm />);
      expect(screen.getByText(bodyPattern)).toBeInTheDocument();
      expect(
        screen.getByRole('button', {
          name: /通常支払い（自分でガスを払う）に切り替える/,
        }),
      ).toBeInTheDocument();
    },
  );

  // 第 10 回レビュー H-R・user 裁定 Q7-1: 復旧の枠を書けない端末で hook が送らずに止めた (intent_storage_unavailable)。
  // 通常決済も同じ保存に頼っていて同じ穴があるので、切り替えの banner / ボタンは出さず、汎用の赤いエラー枠に専用の文言を出す
  // (時間をおいても直らないので generic の「時間をおいて再度」も出さない)。ほかの relay の error の切り替えは上の it.each が固定する。
  it('relay error (intent_storage_unavailable): 通常決済への切り替えの banner / ボタンを出さず、専用の文言を赤いエラー枠に出す', () => {
    setupRelayError('intent_storage_unavailable');
    render(<PaymentForm />);

    const message = screen.getByText('この端末では支払い記録を保存できないため、ガスレス決済は使えません (JPYC は動いていません)。ブラウザの設定 (サイトのデータの保存) を確かめるか、別のブラウザでお試しください。');
    // 汎用の error の枠 (見出しの errorTitle つき) に 1 度だけ出る。
    expect(message.closest('.bg-red-50')).not.toBeNull();
    expect(screen.getByText('エラー')).toBeInTheDocument();
    expect(screen.getAllByText(/この端末では支払い記録を保存できないため/)).toHaveLength(1);
    expect(message.textContent).not.toMatch(/通常/);
    // 切り替えの banner (題と切り替えのボタン) は出さない。
    expect(screen.queryByText(/ガスレス決済が一時的に利用できません/)).toBeNull();
    expect(
      screen.queryByRole('button', { name: /通常支払い（自分でガスを払う）に切り替える/ }),
    ).toBeNull();
    expect(screen.queryByText('intent_storage_unavailable')).toBeNull();
    expect(screen.queryByText(/完了できませんでした/)).toBeNull();
  });

  it('response-unknown → standard fallback 非表示・再署名封鎖・中間表示', async () => {
    const user = userEvent.setup();
    setupRelayError();
    setRelay('response-unknown');
    render(<PaymentForm />);

    expect(screen.getByText(/送信済みかを判定できません/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /同じ送信内容を再確認/ }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: /同じ送信内容を再確認/ }),
    );
    expect(relayRetrySamePayload).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeNull();
    const payButton = screen.getByRole('button', { name: /送信中/ });
    expect(payButton).toBeDisabled();
    await user.click(payButton);
    expect(relayMutate).not.toHaveBeenCalled();
    expect(screen.queryByText('エラー')).toBeNull();
  });

  it('unknown 後の 400 系 error でも fallback banner を出さず exhausted を維持', () => {
    setupRelayError();
    setRelay('error', {
      errMsg: 'insufficient_balance',
      recoveryState: 'exhausted',
    });
    render(<PaymentForm />);

    expect(screen.getByText(/送信済みかを判定できません/)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeNull();
    expect(screen.queryByText('エラー')).toBeNull();
  });

  it('ip_rate_limited → fallback 非表示・Pay 封鎖・同一 payload 再試行のみ', async () => {
    const user = userEvent.setup();
    setupRelayError();
    setRelay('ip-rate-limited', { retryAfterSeconds: 45 });
    render(<PaymentForm />);

    expect(
      screen.getByText(/45秒ほど待ってから、同じ内容でもう一度/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: /300 JPYC を支払う/ }),
    ).toBeDisabled();

    await user.click(
      screen.getByRole('button', { name: /同じ内容で再試行/ }),
    );
    expect(relayRetryRelay).toHaveBeenCalledOnce();
    expect(relayMutate).not.toHaveBeenCalled();
    expect(screen.queryByText('エラー')).toBeNull();
  });

  it('relay の on-chain revert (data.success=false・error なし) は banner を出さない (別経路)', () => {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null);
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    // revert は data.success=false かつ error=null。setRelay には reverted 状態が無いため直接 mock。
    mockHook(useJpycEip3009Payment, {
      mutate: vi.fn(),
      isPending: false,
      data: { txHash: `0x${'e'.repeat(64)}`, success: false },
      error: null,
      variables: undefined,
    } as Partial<ReturnType<typeof useJpycEip3009Payment>>);
    render(<PaymentForm />);
    // revert は通常決済フォールバック banner ではなく従来の errorReverted 文言 (再試行が安全)。
    expect(
      screen.queryByText(/ガスレス決済が一時的に利用できません/),
    ).toBeNull();
  });
});

// B1 Layer B (preflight): relayer 健全性プローブ (useRelayHealth) が degraded を返したとき、
// 署名 *前* に同じ「通常決済へ切替」banner を出す。Layer A (relay.error) との優先順位を検証する。
describe('PaymentForm — relayer preflight degraded (B1 Layer B)', () => {
  function setupRelayFree() {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null); // free
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
  }

  it('degraded + error なし + 未 submit → preflight 文言 + 通常決済へ切替 banner', () => {
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({
      degraded: true,
      reason: 'low_balance',
    });
    render(<PaymentForm />);
    // preflight 文言 (新 i18n key) が出る。
    expect(
      screen.getByText(/ガスレス決済が現在混雑\/一時的に利用しづらい可能性があります/),
    ).toBeInTheDocument();
    // banner の title + 切替ボタン。
    expect(
      screen.getByText(/ガスレス決済が一時的に利用できません/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeInTheDocument();
  });

  it('切替ボタンで standard モードへ (banner 消滅)', async () => {
    const user = userEvent.setup();
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    render(<PaymentForm />);
    await user.click(
      screen.getByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    );
    expect(
      screen.queryByText(/ガスレス決済が一時的に利用できません/),
    ).toBeNull();
    expect(
      screen.getAllByText(/通常決済（ガス代は自分で負担）/).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('Layer A 優先: relay.error があれば preflight 文言ではなく per-error 文言を出す (二重表示なし)', () => {
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    setRelay('error', { errMsg: 'rate_limited' });
    render(<PaymentForm />);
    // Layer A の per-error 文言が出る。
    expect(screen.getByText(/短時間に決済が集中/)).toBeInTheDocument();
    // preflight 文言は出さない (両方は出さない)。
    expect(
      screen.queryByText(/ガスレス決済が現在混雑\/一時的に利用しづらい可能性があります/),
    ).toBeNull();
    // banner (title + 切替) は 1 つだけ。
    expect(
      screen.getAllByText(/ガスレス決済が一時的に利用できません/),
    ).toHaveLength(1);
  });

  it('口座が替わって止めた支払いの後は、通常決済へ切り替えられる (止まるまでは切り替えない)', async () => {
    const user = userEvent.setup();
    const switchName = /通常支払い（自分でガスを払う）に切り替える/;
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    const { rerender } = render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /300 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    // 押した後、まだ止まったと分からない間は経路を固定したまま。
    rerender(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: switchName }));
    expect(screen.getByRole('button', { name: switchName })).toBeInTheDocument();

    const idle = vi.mocked(useJpycEip3009Payment).getMockImplementation()!;
    vi.mocked(useJpycEip3009Payment).mockImplementation((...args) => ({
      ...idle(...args),
      stoppedAttempt,
    }));
    const stoppedAttempt = new Error('wallet_changed');
    rerender(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: switchName }));
    expect(screen.queryByRole('button', { name: switchName })).toBeNull();
  });

  it('署名の拒否の後に押し直した支払いが、口座が替わって止まっても、通常決済へ切り替えられる', async () => {
    const user = userEvent.setup();
    const switchName = /通常支払い（自分でガスを払う）に切り替える/;
    const pay = () => user.click(screen.getByRole('button', { name: /300 JPYC を支払う/ }));
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    const { rerender } = render(<PaymentForm />);
    await pay();
    setRelay('pending-flow');
    rerender(<PaymentForm />);
    setRelay('error', { errMsg: 'User rejected the request.' });
    rerender(<PaymentForm />);
    await pay();
    expect(relayMutate).toHaveBeenCalledOnce();
    setRelay('pending-flow');
    rerender(<PaymentForm />);
    setRelay('idle');
    const idle = vi.mocked(useJpycEip3009Payment).getMockImplementation()!;
    const stoppedAttempt = new Error('wallet_changed');
    vi.mocked(useJpycEip3009Payment).mockImplementation((...args) => ({ ...idle(...args), stoppedAttempt }));
    rerender(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: switchName }));
    expect(screen.queryByRole('button', { name: switchName })).toBeNull();
  });

  it('degraded で署名を拒否したあとは、まだ送っていないので preflight 文言を出す', () => {
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    setRelay('error', { errMsg: 'User rejected the request.\n\nDetails: User rejected the request.\nVersion: viem@2.56.3' });
    render(<PaymentForm />);
    expect(
      screen.getByText(/ガスレス決済が現在混雑\/一時的に利用しづらい可能性があります/),
    ).toBeInTheDocument();
  });

  it('degraded でも submit 済 (relay.data あり) なら preflight banner を出さない', () => {
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    // 成功 data がある = 既に決済が進んだ状態。preflight は出さない。
    setRelay('success');
    render(<PaymentForm />);
    expect(
      screen.queryByText(/ガスレス決済が一時的に利用できません/),
    ).toBeNull();
  });

  it('relay.isPending 中は degraded でも standard 切替を表示しない', () => {
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    setRelay('pending-flow');
    render(<PaymentForm />);

    expect(
      screen.queryByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeNull();
  });

  it('standard 経路では degraded でも banner を出さない (relay 経路のみ)', () => {
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    setURL(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<PaymentForm />);
    expect(
      screen.queryByText(/ガスレス決済が一時的に利用できません/),
    ).toBeNull();
  });

  it('preflight degraded + 金額精度エラー: preflight banner と検証エラーを両方出す (Codex P1: additive・抑止しない)', () => {
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    // JPYC(18 桁) を超える 19 桁小数 → amountPrecisionError (pre-submit 検証エラー)。
    setURL(`to=${MERCHANT}&token=jpyc&amount=1.1234567890123456789`);
    render(<PaymentForm />);
    // additive preflight banner が出る。
    expect(
      screen.getByText(/ガスレス決済が現在混雑\/一時的に利用しづらい可能性があります/),
    ).toBeInTheDocument();
    // かつ精度エラーが抑止されず両方見える (旧 relayBannerActive 置換では隠れていた回帰)。
    expect(screen.getByText(/金額の小数点以下は最大/)).toBeInTheDocument();
  });
});

// 7702 でない contract の口座 (ERC-4337 のスマートアカウント・マイナウォレット) は、JPYC のガスレス (EIP-3009・ecrecover だけ) で
// 払えない。つないだ時点で見分けたら署名の前に案内し、署名の後に signature_invalid で断られたときも同じ形にする。
// 案内だけで、支払いボタン (canSubmit) と通常決済への切り替えの条件は変えない (掟 12)。
describe('PaymentForm — ガスレスで払えないウォレット (7702 でない contract の口座)', () => {
  const TITLE = 'このウォレットは、ガス代不要の支払いに対応していません';
  const BODY = '通常支払いに切り替えると払えます。ガス代が要るかどうかは、ウォレットの確認画面に出ます。';
  const SWITCH = { name: '通常支払いに切り替える' };

  function setupRelayFree(query = `to=${MERCHANT}&token=jpyc&amount=300`) {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null); // free
    setURL(query);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
  }
  // 実物の hook と同じく、enabled (relay の経路) のときだけ true を返す。
  function setUnsupported() {
    vi.mocked(useGaslessUnsupportedWallet).mockImplementation((_address, _chainId, enabled) => enabled);
  }
  const lastHookArgs = () => vi.mocked(useGaslessUnsupportedWallet).mock.lastCall;
  // 見分けた口座が通常決済に切り替えた後の文 (user 承認 2026-11-18)。
  const STANDARD_TITLE = '通常決済';
  const STANDARD_BODY = 'ガス代（POL）が要るかどうかは、ウォレットの確認画面に出ます。OpenPay はガス代を肩代わりしません。お支払いは 1 件です。ウォレットで承認してください。';

  it('署名の前: 支払いボタンの上に案内と切り替えのボタンを出し、支払いボタンは押せるまま (押すと今までどおり relay で送る)', async () => {
    const user = userEvent.setup();
    setupRelayFree();
    setUnsupported();
    render(<PaymentForm />);

    expect(lastHookArgs()).toEqual([CUSTOMER, polygonAmoy.id, true, 'pay']);
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    expect(screen.getByText(BODY)).toBeInTheDocument();
    // 「一時的」の題・gasHint・通常決済の題 (自分でガスを払う) は出さない。
    expect(screen.queryByText(/一時的に利用できません/)).toBeNull();
    expect(screen.queryByText(/を保有していれば/)).toBeNull();
    expect(screen.queryByRole('button', { name: /通常支払い（自分でガスを払う）に切り替える/ })).toBeNull();
    const switchButton = screen.getByRole('button', SWITCH);
    const payButton = screen.getByRole('button', { name: /300 JPYC を支払う/ });
    expect(payButton).toBeEnabled();
    expect(switchButton.compareDocumentPosition(payButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(payButton);
    expect(relayMutate).toHaveBeenCalledOnce();
    expect(standardMutate).not.toHaveBeenCalled();
  });

  it('切り替えのボタンで通常決済へ: 案内が消え、通常決済の枠は「ガス代が要るかどうかはウォレットの確認画面に出ます」の文 (見分けは同じ組のまま続ける)', async () => {
    const user = userEvent.setup();
    setupRelayFree();
    setUnsupported();
    render(<PaymentForm />);
    const before = lastHookArgs();

    await user.click(screen.getByRole('button', SWITCH));
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText(STANDARD_TITLE)).toBeInTheDocument();
    expect(screen.getByText(STANDARD_BODY)).toBeInTheDocument();
    expect(screen.queryByText(/通常決済（ガス代は自分で負担）/)).toBeNull();
    expect(screen.queryByText(/ガス代残高が必要/)).toBeNull();
    // 切り替えの前後で hook に渡す組 (アドレス・チェーン・enabled) は同じ = 同じ key で読み直さない。
    expect(lastHookArgs()).toEqual(before);
    expect(before).toEqual([CUSTOMER, polygonAmoy.id, true, 'pay']);
  });

  it('見分けていない (ふつうの) ウォレットが通常決済に切り替えた後は、今の文のまま', async () => {
    const user = userEvent.setup();
    setupRelayFree();
    setRelay('error', { errMsg: 'rate_limited' });
    render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /通常支払い（自分でガスを払う）に切り替える/ }));
    expect(screen.getAllByText(/通常決済（ガス代は自分で負担）/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/のガス代残高が必要です/)).toBeInTheDocument();
    expect(screen.queryByText(STANDARD_BODY)).toBeNull();
  });

  it.each([
    ['送信中 (relay.isPending)', () => setRelay('pending-flow')],
    ['結果不明 (response-unknown)', () => setRelay('response-unknown')],
    ['送信済み・確認待ち (relay.data)', () => setRelay('broadcast-pending')],
    ['完了 (relay.data.success)', () => setRelay('success')],
  ])('%s の間は署名前の案内を出さない', (_, arrange) => {
    setupRelayFree();
    setUnsupported();
    arrange();
    render(<PaymentForm />);
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.queryByRole('button', SWITCH)).toBeNull();
  });

  it('通常決済の QR (mode=standard): 署名前の案内 (切り替えのボタン) は出さず、見分けた口座には通常決済の枠を新しい文で出す', () => {
    setupRelayFree(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    setUnsupported();
    render(<PaymentForm />);
    // 通常決済でなければ relay になる (JPYC・Polygon) ので見分ける。
    expect(lastHookArgs()?.[2]).toBe(true);
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.queryByRole('button', SWITCH)).toBeNull();
    expect(screen.getByText(STANDARD_TITLE)).toBeInTheDocument();
    expect(screen.getByText(STANDARD_BODY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /300 JPYC を支払う/ })).toBeEnabled();
  });

  it('通常決済の QR (mode=standard) で見分けていないウォレットは、今の文のまま', () => {
    setupRelayFree(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    render(<PaymentForm />);
    expect(screen.getByText('通常決済（ガス代は自分で負担）')).toBeInTheDocument();
    expect(screen.getByText(/のガス代残高が必要です/)).toBeInTheDocument();
    expect(screen.queryByText(STANDARD_TITLE)).toBeNull();
  });

  // 明細 (ネットワーク手数料の行・合計・下の注記) の文 (user 承認 2026-11-18)。見分けた口座の通常決済では「ウォレット側で gas を
  // 払う」と言い切らない。見分けていないウォレットの通常決済は、注記の後ろの「Smart Account / Pimlico Paymaster」の文を外しただけ。
  const BREAKDOWN_GAS = 'ウォレットの確認画面に出ます';
  const BREAKDOWN_TOTAL = '顧客支払額';
  const BREAKDOWN_HINT = '通常決済: ウォレットで送金を 1 件承認します。';

  it('切り替えた後の明細: ネットワーク手数料は「ウォレットの確認画面に出ます」・合計は「顧客支払額」・注記は「通常決済: ウォレットで送金を 1 件承認します。」', async () => {
    const user = userEvent.setup();
    setupRelayFree();
    setUnsupported();
    render(<PaymentForm />);
    await user.click(screen.getByRole('button', SWITCH));

    expect(screen.getByText(BREAKDOWN_GAS, { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText(BREAKDOWN_TOTAL, { selector: 'dt' })).toBeInTheDocument();
    expect(screen.getByText(BREAKDOWN_HINT)).toBeInTheDocument();
    expect(screen.queryByText('ウォレットで支払い')).toBeNull();
    expect(screen.queryByText(/ウォレット側 .*gas/)).toBeNull();
    expect(screen.queryByText(/通常決済（ガスあり）: ウォレットで送金/)).toBeNull();
  });

  it('通常決済の QR (mode=standard) で見分けた口座も、明細は同じ新しい文', () => {
    setupRelayFree(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    setUnsupported();
    render(<PaymentForm />);
    expect(screen.getByText(BREAKDOWN_GAS, { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText(BREAKDOWN_TOTAL, { selector: 'dt' })).toBeInTheDocument();
    expect(screen.getByText(BREAKDOWN_HINT)).toBeInTheDocument();
    expect(screen.queryByText(/ウォレット側 .*gas/)).toBeNull();
  });

  it('en: 見分けた口座の通常決済の明細は英訳の新しい文', () => {
    setupRelayFree(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    setUnsupported();
    render(<PaymentForm />, { locale: 'en' });
    expect(screen.getByText("Shown on your wallet's confirmation screen", { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText('You pay', { selector: 'dt' })).toBeInTheDocument();
    expect(screen.getByText('Standard payment: approve a single transfer in your wallet.')).toBeInTheDocument();
    expect(screen.queryByText('Paid separately from your wallet')).toBeNull();
    expect(screen.queryByText(/wallet-side/)).toBeNull();
  });

  it('見分けていないウォレットの通常決済の明細は、今の行と合計のまま・注記は Smart Account / Pimlico Paymaster の文を外した形 (ja)', () => {
    setupRelayFree(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    render(<PaymentForm />);
    expect(screen.getByText('ウォレットで支払い', { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText('顧客支払額 (+ ウォレット側 POL gas)', { selector: 'dt' })).toBeInTheDocument();
    expect(screen.getByText('通常決済（ガスあり）: ウォレットで送金を 1 件承認します。')).toBeInTheDocument();
    expect(screen.queryByText(BREAKDOWN_GAS)).toBeNull();
    expect(screen.queryByText(BREAKDOWN_HINT)).toBeNull();
    expect(screen.queryByText(/Smart Account|Pimlico Paymaster/)).toBeNull();
  });

  it('見分けていないウォレットの通常決済の明細 (en): 今の行と合計のまま・注記は Smart Account / Pimlico Paymaster の文を外した形', () => {
    setupRelayFree(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    render(<PaymentForm />, { locale: 'en' });
    expect(screen.getByText('Paid separately from your wallet', { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText('You pay (+ wallet-side POL gas)', { selector: 'dt' })).toBeInTheDocument();
    expect(screen.getByText('Standard payment: approve a single transfer in your wallet.')).toBeInTheDocument();
    expect(screen.queryByText(/Smart Account|Pimlico Paymaster/)).toBeNull();
  });

  it('USDC は見分けない (hook は enabled=false)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setUnsupported();
    render(<PaymentForm />);
    expect(lastHookArgs()?.[2]).toBe(false);
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it('USDC の通常決済 (mode=standard) も見分けない (hook は enabled=false・今の文)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setUnsupported();
    render(<PaymentForm />);
    expect(lastHookArgs()?.[2]).toBe(false);
    expect(screen.queryByText(STANDARD_TITLE)).toBeNull();
  });

  it('split つきの QR は relay を外すので見分けない (hook は enabled=false・案内なし)', () => {
    setupRelayFree(`to=${MERCHANT}&token=jpyc&amount=1000&split=0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:30`);
    setUnsupported();
    render(<PaymentForm />);
    expect(lastHookArgs()?.[2]).toBe(false);
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it('混雑 (degraded) と同時なら、払えないウォレットの案内を 1 枚だけ出す', () => {
    setupRelayFree();
    setUnsupported();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    render(<PaymentForm />);
    expect(screen.getAllByText(TITLE)).toHaveLength(1);
    expect(screen.queryByText(/ガスレス決済が現在混雑/)).toBeNull();
    expect(screen.queryByText(/一時的に利用できません/)).toBeNull();
    expect(screen.getAllByRole('button', { name: /通常支払い/ })).toHaveLength(1);
  });

  it('見分けていない (払えるウォレット) ときは、混雑の案内は今までどおり', () => {
    setupRelayFree();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    render(<PaymentForm />);
    expect(screen.getByText(/ガスレス決済が現在混雑/)).toBeInTheDocument();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it('署名の後に signature_invalid (前もって見分けられなかった): 「一時的」でなく払えない形の banner を出し、通常決済へ切り替えられる', async () => {
    const user = userEvent.setup();
    setupRelayFree();
    setRelay('error', { errMsg: 'signature_invalid' });
    render(<PaymentForm />);

    expect(screen.getByText(TITLE)).toBeInTheDocument();
    expect(screen.getByText(BODY)).toBeInTheDocument();
    expect(screen.getAllByText(new RegExp(TITLE))).toHaveLength(1);
    expect(screen.queryByText(/一時的に利用できません/)).toBeNull();
    expect(screen.queryByText(/完了できませんでした/)).toBeNull();
    expect(screen.queryByText('signature_invalid')).toBeNull();
    expect(screen.queryByText('エラー')).toBeNull();

    await user.click(screen.getByRole('button', SWITCH));
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getAllByText(/通常決済（ガス代は自分で負担）/).length).toBeGreaterThanOrEqual(1);
  });

  // deploy 済みの contract の口座が 65 byte の署名を返すと、server は送り元を復元でき signature_mismatch になる。前もって
  // 払えないウォレットと見分けていたなら、どの error でも払えない形にする (「一時的」と言わない)。
  it.each(['signature_mismatch', 'rate_limited'])('前もって見分けていたウォレットで署名の後に %s → 払えない形の banner を 1 枚だけ出す', async (errMsg) => {
    const user = userEvent.setup();
    setupRelayFree();
    setUnsupported();
    setRelay('error', { errMsg });
    render(<PaymentForm />);
    expect(screen.getAllByText(TITLE)).toHaveLength(1);
    expect(screen.getByText(BODY)).toBeInTheDocument();
    expect(screen.queryByText(/一時的に利用できません/)).toBeNull();
    expect(screen.queryByText(/完了できませんでした|短時間に決済が集中/)).toBeNull();
    expect(screen.getAllByRole('button', { name: /通常支払い/ })).toHaveLength(1);
    await user.click(screen.getByRole('button', SWITCH));
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText(STANDARD_TITLE)).toBeInTheDocument();
    expect(screen.getByText(STANDARD_BODY)).toBeInTheDocument();
  });

  it('signature_mismatch は今までどおり (「一時的」の題と generic の文・払えない形にしない)', () => {
    setupRelayFree();
    setRelay('error', { errMsg: 'signature_mismatch' });
    render(<PaymentForm />);
    expect(screen.getByText(/ガスレス決済が一時的に利用できません/)).toBeInTheDocument();
    expect(screen.getByText(/完了できませんでした/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /通常支払い（自分でガスを払う）に切り替える/ })).toBeInTheDocument();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it('en: 同じ中身の英訳を出す', () => {
    setupRelayFree();
    setUnsupported();
    render(<PaymentForm />, { locale: 'en' });
    expect(screen.getByText("This wallet doesn't support payment with no gas fee")).toBeInTheDocument();
    expect(
      screen.getByText("You can pay by switching to standard payment. Your wallet's confirmation screen shows whether a gas fee is needed."),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Switch to standard payment' })).toBeInTheDocument();
  });

  it('en: 見分けた口座の通常決済の枠も同じ中身の英訳', () => {
    setupRelayFree(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    setUnsupported();
    render(<PaymentForm />, { locale: 'en' });
    expect(screen.getByText('Standard payment')).toBeInTheDocument();
    expect(
      screen.getByText(
        "Your wallet's confirmation screen shows whether a gas fee (POL) is needed. OpenPay does not sponsor gas. The payment is a single transfer — approve it in your wallet.",
      ),
    ).toBeInTheDocument();
  });
});

// 「署名安心 UX」P2: standard 経路は 1 行ヒント・Circle (USDC gasless) は usdc-permit。
describe('PaymentForm — 署名安心 P2 (standard ヒント / Circle usdc-permit)', () => {
  it('standard 経路: 通常送金の 1 行ヒント (フルパネル/usdc-permit は出さない)', () => {
    setURL(`to=${MERCHANT}&token=jpyc&amount=300&mode=standard`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<PaymentForm />);
    expect(screen.getByText(/通常の送金確認が表示されます/)).toBeInTheDocument();
    // relay-free フルパネルは出さない。
    expect(screen.queryByText(/求められるのは「署名」1回だけ/)).toBeNull();
  });

  it('Circle (USDC gasless): usdc-permit パネル + permitCap (上限) を formatUnits で表示', () => {
    vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
    vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle');
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    // permitAmount=100.5 USDC (= 100_500_000 atomic・6 桁)。cap 表示を formatUnits で検証。
    setCircleQuote('ready', { gasAmount: 0n, permitAmount: 100_500_000n });
    render(<PaymentForm />);

    // 有界 permit 見出し + cap バッジ + この決済にのみ。
    expect(
      screen.getByText(/利用許可 \(Spending cap\).+署名/),
    ).toBeInTheDocument();
    expect(screen.getByText(/上限 100\.5 USDC まで/)).toBeInTheDocument();
    expect(
      screen.getByText(/この許可はこの決済 \(100 USDC\) にのみ使われます/),
    ).toBeInTheDocument();
    // relay-free の「Approve は求めません」は出さない (有界 permit のため・誠実性)。
    expect(screen.queryByText(/Approve \(利用許可\) は求めません/)).toBeNull();
  });

  it('Circle・金額なしの QR: 失敗した支払いの後に金額を打ち替えたら、新しい金額への案内 (見積もりの失敗) を出す', () => {
    vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
    vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle');
    setURL(`to=${MERCHANT}&token=usdc`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    mockHook(useGasQuoteCircle, {
      data: undefined,
      error: new Error('quote failed'),
      fetchStatus: 'idle',
    } as Partial<ReturnType<typeof useGasQuoteCircle>>);
    // 100 USDC の支払いがネットワーク上で失敗した後。
    mockHook(useBatchPayment, {
      mutate,
      isPending: false,
      isUnknown: false,
      isSuccess: true,
      isError: false,
      error: null,
      data: {
        provider: 'circle',
        userOpHash: `0x${'a'.repeat(64)}`,
        txHash: `0x${'b'.repeat(64)}`,
        blockNumber: 42n,
        success: false,
      },
      variables: { saleAmount: 100_000_000n },
    } as unknown as Partial<ReturnType<typeof useBatchPayment>>);
    render(<PaymentForm />);
    const quoteFailed = /ガス代見積の取得に失敗しました/;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '100' } });
    expect(screen.getByText(/送金がネットワーク上で失敗しました/)).toBeInTheDocument();
    expect(screen.queryByText(quoteFailed)).toBeNull();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '50' } });
    expect(screen.getByText(quoteFailed)).toBeInTheDocument();
  });

  it('Circle で split QR: transferCount で「N 件の送金 (分割受取)」を表示', () => {
    vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
    vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle');
    // split=addr:30 → primary + 1 extra = 2 件。
    const SPLIT: Address = '0x3333333333333333333333333333333333333333';
    setURL(`to=${MERCHANT}&token=usdc&amount=100&split=${SPLIT}:30`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setCircleQuote('ready', { gasAmount: 0n, permitAmount: 100_000_000n });
    render(<PaymentForm />);
    expect(
      screen.getByText(/2 件の送金 \(分割受取\) を 1 回の確認で行います/),
    ).toBeInTheDocument();
  });

  it('Circle 経路で permitAmount 未取得: cap なし文言 (上限なし版バッジ)', () => {
    vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
    vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle');
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    // permit 未算定 (idle) でもパネルは出る (cap 省略)。
    setCircleQuote('idle');
    render(<PaymentForm />);
    expect(
      screen.getByText(/この決済額\+ガス代上限のみ/),
    ).toBeInTheDocument();
    // cap 文言 (上限 … まで) は出ない。
    expect(screen.queryByText(/上限 .+ まで/)).toBeNull();
  });

  it('USDC Pimlico erc20 (非 circle・非 standard): どのパネルも出さない (スコープ外)', () => {
    vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
    // resolveUsdcGaslessProvider 既定 'pimlico'。
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<PaymentForm />);
    expect(screen.queryByText(/利用許可 \(Spending cap\)/)).toBeNull();
    expect(screen.queryByText(/通常の送金確認が表示されます/)).toBeNull();
    expect(screen.queryByText(/求められるのは「署名」1回だけ/)).toBeNull();
  });
});

it.each(['notify-pending', 'terminal', 'prepared'] as const)('A2c %s order from an earlier checkout cannot hijack a new PaymentForm mount', async (state) => {
  const { bindingFixture } = await import('../_helpers/orderBinding');
  const { defaultDeploymentForSymbol } = await import('@/lib/tokens');
  const { ORDER_DELIVERY_KEY, resolveOrderDelivery, saveOrderDelivery, terminateOrderDelivery } = await import('@/lib/orderDelivery');
  const { useJpycEip3009Payment: actualHook } = await vi.importActual<typeof import('@/hooks/useJpycEip3009Payment')>('@/hooks/useJpycEip3009Payment');
  sessionStorage.clear();
  const dep = defaultDeploymentForSymbol('jpyc');
  const record = resolveOrderDelivery(bindingFixture('free', { chainId: dep.chainId, tokenAddress: dep.address, merchant: MERCHANT, handle: 'alice', orderId: 'old', items: [{ name: 'Tea', qty: 1, price: '300' }] }).record, `0x${'ab'.repeat(32)}`);
  saveOrderDelivery(record);
  if (state === 'terminal') expect(terminateOrderDelivery(record)).toBe(true);
  if (state === 'prepared') sessionStorage.setItem(ORDER_DELIVERY_KEY, JSON.stringify({ ...record, state: 'prepared', txHash: undefined, notifyBody: undefined }));
  vi.mocked(useJpycEip3009Payment).mockImplementation(actualHook);
  vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
  setAccount({ connected: true, chainId: dep.chainId });
  setBalance(10_000n * 10n ** 18n);
  setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><PaymentForm /></QueryClientProvider>);
  await waitFor(() => expect(screen.getByRole('button', { name: /300 JPYC を支払う/ })).toBeEnabled());
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(vi.mocked(useJpycEip3009Payment).mock.calls.every((args) => args[1]?.restoreOrderDelivery !== true)).toBe(true);
  view.unmount(); client.clear(); fetchSpy.mockRestore(); sessionStorage.clear();
});

// R14 (Phase 6): 内訳行の描画 fixture。行の抽出 (表示部品/row model の共有) の前に移動前の
// コードで捕捉し、ja/en × 負担者 × gas 提供者 × split の section outerHTML を固定する。
// InfoTooltip は閉じた状態では本文を DOM に出さないため、全て開いた状態も併せて固定する
// (popover の id は乱数なので正規化)。
// 2026-10-30 再採取 (全レビュー第 8 回 D-2): InfoTooltip のボタンの aria-label を「{行のラベル} の詳細」/
// 「{label} details」の固定に、class に押せる範囲 (relative・after:absolute・after:-inset-[5px]) を足したので撮り直した。
// 旧 snapshot と新 snapshot をこの 2 属性だけ正規化して比べると全件一致し (他の DOM は不変)、各ボタンの名前は
// 直前の dt のラベル + 接尾辞と一致することを確かめた。
describe('PaymentForm — R14 内訳行 fixture (ja/en)', () => {
  const B = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const C = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  function usdc(query: string) {
    setURL(`to=${MERCHANT}&token=usdc&${query}`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(500_000_000n);
    setSmartAccount(true);
  }
  function jpyc(query: string) {
    setURL(`to=${MERCHANT}&token=jpyc&${query}`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
  }
  const cases: Array<[string, () => void]> = [
    ['usdc sponsorship / customer gas', () => { usdc('amount=100'); setGasQuote('ready', 50_000n); }],
    ['usdc erc20 / customer gas', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); usdc('amount=100'); setGasQuote('ready', 100_000n); }],
    ['usdc erc20 / merchant gas', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); usdc('amount=100&gas=merchant'); setGasQuote('ready', 100_000n); }],
    ['usdc circle / customer gas', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle'); usdc('amount=100'); setCircleQuote('ready', { gasAmount: 60_000n, permitAmount: 100_060_000n }); }],
    ['usdc gas quote pending', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); usdc('amount=100'); setGasQuote('pending'); }],
    ['usdc split / erc20', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); usdc(`amount=100&split=${B}:30,${C}:20`); setGasQuote('ready', 100_000n); }],
    ['usdc split / merchant gas', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); usdc(`amount=100&gas=merchant&split=${B}:50`); setGasQuote('ready', 100_000n); }],
    ['usdc standard', () => { usdc('amount=100&mode=standard'); }],
    ['jpyc sponsorship (non relay)', () => { jpyc('amount=1000'); setGasQuote('ready', 0n); }],
    ['jpyc relay free', () => { vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay'); jpyc('amount=300'); }],
    ['jpyc relay recover', () => { vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay'); vi.mocked(jpycForwarderFor).mockReturnValue('0x1111111111111111111111111111111111111111'); jpyc('amount=300'); }],
    ['jpyc standard', () => { jpyc('amount=300&mode=standard'); }],
  ];
  const titles = { ja: '明細', en: 'Breakdown' } as const;
  describe.each(['ja', 'en'] as const)('%s', (locale) => {
    it.each(cases)('%s', (_name, setup) => {
      setup();
      render(<PaymentForm />, { locale });
      const section = screen.getByText(titles[locale]).closest('section')!;
      expect(section.outerHTML).toMatchSnapshot('closed');
      for (const button of Array.from(section.querySelectorAll('dl button'))) fireEvent.click(button);
      expect(section.outerHTML.replace(/tip-[a-z0-9]+/g, 'tip-ID')).toMatchSnapshot('tooltips open');
    });
  });
});

// R14 (Phase 6): click 時の二重送信。policy の抽出前に移動前のコードで捕捉。1 回目の click を
// hook が受け取った (in-flight に遷移した) 後の再描画で、同じボタンの 2 回目は mutate しない。
describe('PaymentForm — R14 二重送信 (in-flight 後の再 click)', () => {
  it('gasless: 2 回目の click は mutate しない', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    const view = render(<PaymentForm />);
    const button = screen.getByRole('button', { name: /10 USDC を支払う/ });
    fireEvent.click(button);
    const first = mutate;
    expect(first).toHaveBeenCalledOnce();
    setPayment('pending');
    view.rerender(<PaymentForm />);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(first).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('relay: 署名待ちの 2 回目の click は mutate しない', () => {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    const view = render(<PaymentForm />);
    const button = screen.getByRole('button', { name: /300 JPYC を支払う/ });
    fireEvent.click(button);
    const first = relayMutate;
    expect(first).toHaveBeenCalledOnce();
    setRelay('pending-flow');
    view.rerender(<PaymentForm />);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(first).toHaveBeenCalledOnce();
    expect(relayMutate).not.toHaveBeenCalled();
  });

  it('standard: merchant 送信中の 2 回目の click は mutate しない', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10&mode=standard`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    const view = render(<PaymentForm />);
    const button = screen.getByRole('button', { name: /10 USDC を支払う/ });
    fireEvent.click(button);
    const first = standardMutate;
    expect(first).toHaveBeenCalledOnce();
    setStandardPayment('merchant-sending');
    view.rerender(<PaymentForm />);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(first).toHaveBeenCalledOnce();
    expect(standardMutate).not.toHaveBeenCalled();
  });
});

// 決済QR の値引き (plans/discount-common.md PR2)。amount = 支払額・disc = それに含まれる値引き。
// 必須条件: 決済金額 = 電子レシート (合計・小計・値引き) = 取引履歴 (saleAmount・明細の値引き)。
describe('PaymentForm — 決済QR の値引き (disc)', () => {
  it('支払額は amount のまま・控えと履歴は 値引き前の 1 行 + 値引き (小計 10 − 値引き 0.2 = 合計 9.8)', async () => {
    window.localStorage.clear();
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=9.8&disc=0.2&pname=Coffee`);
    setAccount({ connected: true, chainId: baseSepolia.id, address: MERCHANT });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setPayment('idle');
    setGasQuote('ready', 0n);
    const { rerender } = render(<PaymentForm />);

    expect(screen.getByText('10 USDC から 0.2 USDC 値引き')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /9\.8 USDC を支払う/ }));
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({ saleAmount: 9_800_000n }),
    );

    setPayment('success');
    rerender(<PaymentForm />);
    await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
    const [receipt] = loadPayerReceipts();
    expect(receipt).toEqual(
      expect.objectContaining({ totalAmount: '9.8', subtotalAmount: '10', discountAmount: '0.2' }),
    );
    expect(receipt.lineItems?.[0]).toEqual(
      expect.objectContaining({ name: 'Coffee', unitPrice: '10', amount: '10', discount: '0.2' }),
    );
    const [history] = loadHistory();
    expect(history.saleAmount).toBe('9800000');
    expect(history.lineItems?.[0]).toEqual(
      expect.objectContaining({ unitPrice: '10', amount: '10', discount: '0.2' }),
    );
  });

  it('商品名が無くても値引きの明細を組む (店名 → 「お支払い」)', async () => {
    window.localStorage.clear();
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=9.8&disc=0.2`);
    setAccount({ connected: true, chainId: baseSepolia.id, address: MERCHANT });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setPayment('idle');
    setGasQuote('ready', 0n);
    const { rerender } = render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /9\.8 USDC を支払う/ }));
    setPayment('success');
    rerender(<PaymentForm />);
    await waitFor(() => expect(loadHistory()).toHaveLength(1));
    expect(loadHistory()[0].lineItems?.[0]).toEqual(
      expect.objectContaining({ name: 'お支払い', amount: '10', discount: '0.2' }),
    );
  });

  it('cross-chain で払っても、控えは 小計 / 値引き / 合計 と明細の値引きを保つ', async () => {
    window.localStorage.clear();
    const mintTxHash = `0x${'e'.repeat(64)}` as const;
    setURL(`to=${MERCHANT}&token=usdc&amount=9.8&disc=0.2&pname=Coffee`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    setPayment('idle');
    render(<PaymentForm />);

    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const props = crossChainHintSpy.mock.lastCall?.[0] as {
      requiredAtomic: bigint;
      onAttemptStart: (amount: bigint) => void;
      onSuccess: (result: Record<string, unknown>) => void;
    };
    expect(props.requiredAtomic).toBe(9_800_000n);
    act(() => {
      props.onAttemptStart(9_800_000n);
      props.onSuccess({
        path: 'gateway',
        settlement: 'transaction',
        transferSpecHash: keccak256(encodedSpec()),
        attestation: gatewayAttestation().attestation,
        attestationSignature: gatewayAttestation().signature,
        mintTxHash,
        destChainId: baseSepolia.id,
      });
    });
    await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
    const [receipt] = loadPayerReceipts();
    expect(receipt).toEqual(
      expect.objectContaining({
        paymentMode: 'cross-chain',
        totalAmount: '9.8',
        subtotalAmount: '10',
        discountAmount: '0.2',
      }),
    );
    expect(receipt.lineItems?.[0]).toEqual(
      expect.objectContaining({ unitPrice: '10', amount: '10', discount: '0.2' }),
    );
  });

  it('この画面で送っていない決済 (前の画面の確認待ちを再照会して確定) には、この画面の値引き明細を付けない', async () => {
    window.localStorage.clear();
    setURL(`to=${MERCHANT}&token=usdc&amount=9.8&disc=0.2&pname=Coffee`);
    setAccount({ connected: true, chainId: baseSepolia.id, address: MERCHANT });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    // onSubmit を通らずに成功へ (Pimlico の pending record を retryReceipt で確定した状態)。
    setPayment('success');
    render(<PaymentForm />);
    await waitFor(() => expect(loadHistory()).toHaveLength(1));
    expect(loadHistory()[0].lineItems ?? null).toBeNull();
    await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
    expect(loadPayerReceipts()[0].discountAmount).toBeUndefined();
  });

  it('cross-chain の完了までに URL の値引きが変わっても、控えは試みた時点の値引きでそろえる', async () => {
    window.localStorage.clear();
    setURL(`to=${MERCHANT}&token=usdc&amount=9.8&disc=0.2&pname=Coffee`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    setPayment('idle');
    const { rerender } = render(<PaymentForm />);
    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const first = crossChainHintSpy.mock.lastCall?.[0] as { onAttemptStart: (amount: bigint) => void };
    act(() => first.onAttemptStart(9_800_000n));

    setURL(`to=${MERCHANT}&token=usdc&amount=9.8&disc=0.1&pname=Coffee`);
    rerender(<PaymentForm />);
    const latest = crossChainHintSpy.mock.lastCall?.[0] as { onSuccess: (result: Record<string, unknown>) => void };
    act(() =>
      latest.onSuccess({
        path: 'gateway',
        settlement: 'transaction',
        transferSpecHash: keccak256(encodedSpec()),
        attestation: gatewayAttestation().attestation,
        attestationSignature: gatewayAttestation().signature,
        mintTxHash: `0x${'d'.repeat(64)}`,
        destChainId: baseSepolia.id,
      }),
    );
    await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
    expect(loadPayerReceipts()[0]).toEqual(
      expect.objectContaining({ subtotalAmount: '10', discountAmount: '0.2', totalAmount: '9.8' }),
    );
  });

  // 第 7 回レビュー F1: 同じ QR を同一チェーンで払っても cross-chain で払っても、控えの明細と合計欄 (消費税の行) は同じ。
  describe('cross-chain の控えも同一チェーンと同じ組み立て (F1)', () => {
    // 控えのうち組み立て (明細と合計欄) に関わる項目。行の id は店舗側履歴の entry 由来なので比べない。
    function assembly(r: ReturnType<typeof loadPayerReceipts>[number]) {
      return {
        amount: r.amount,
        lineItems: r.lineItems?.map((li) => {
          const { id: _id, ...rest } = li;
          return rest;
        }),
        subtotalAmount: r.subtotalAmount,
        discountAmount: r.discountAmount,
        totalTaxAmount: r.totalTaxAmount,
        totalAmount: r.totalAmount,
      };
    }

    async function sameChainReceipt(query: string) {
      window.localStorage.clear();
      const user = userEvent.setup();
      setURL(query);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setPayment('idle');
      setGasQuote('ready', 0n);
      const { rerender, unmount } = render(<PaymentForm />);
      await user.click(screen.getByRole('button', { name: /11 USDC を支払う/ }));
      setPayment('success');
      rerender(<PaymentForm />);
      await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
      const [receipt] = loadPayerReceipts();
      unmount();
      return receipt;
    }

    async function crossChainReceipt(query: string) {
      window.localStorage.clear();
      crossChainHintSpy.mockClear();
      setURL(query);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(1_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 0n);
      setPayment('idle');
      const { unmount } = render(<PaymentForm />);
      await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
      const props = crossChainHintSpy.mock.lastCall?.[0] as {
        onAttemptStart: (amount: bigint) => void;
        onSuccess: (result: Record<string, unknown>) => void;
      };
      act(() => {
        props.onAttemptStart(11_000_000n);
        props.onSuccess({
          path: 'gateway',
          settlement: 'transaction',
          transferSpecHash: keccak256(encodedSpec()),
          attestation: gatewayAttestation().attestation,
          attestationSignature: gatewayAttestation().signature,
          mintTxHash: `0x${'f'.repeat(64)}`,
          destChainId: baseSepolia.id,
        });
      });
      await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
      const [receipt] = loadPayerReceipts();
      unmount();
      return receipt;
    }

    it('商品名 + 税の QR: cross-chain でも消費税の行 (1 USDC) と明細の税額が出る', async () => {
      const query = `to=${MERCHANT}&token=usdc&amount=11&tax=10&taxcat=taxable_10&pname=Coffee&store=Shop`;
      const same = await sameChainReceipt(query);
      const cross = await crossChainReceipt(query);
      expect(cross.paymentMode).toBe('cross-chain');
      expect(same.totalTaxAmount).toBe('1');
      expect(assembly(cross)).toEqual(assembly(same));
    });

    it('商品名なしで税だけの QR: cross-chain でも店名の 1 行と消費税', async () => {
      const query = `to=${MERCHANT}&token=usdc&amount=11&tax=10&taxcat=taxable_10&store=Shop`;
      const same = await sameChainReceipt(query);
      const cross = await crossChainReceipt(query);
      expect(same.lineItems?.map((li) => [li.name, li.taxAmount])).toEqual([['Shop', '1']]);
      expect(assembly(cross)).toEqual(assembly(same));
    });

    it('値引きのある QR: cross-chain でも 小計 / 値引き / 消費税 / 合計 と明細の税額が同じ', async () => {
      const query = `to=${MERCHANT}&token=usdc&amount=11&disc=0.2&tax=10&taxcat=taxable_10&pname=Coffee`;
      const same = await sameChainReceipt(query);
      const cross = await crossChainReceipt(query);
      expect([same.subtotalAmount, same.discountAmount, same.totalTaxAmount]).toEqual(['11.2', '0.2', '1']);
      expect(assembly(cross)).toEqual(assembly(same));
    });
  });

  it('値引きが正しくない QR は支払わせない (この QR の値引きが正しくありません)', () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=9.8&disc=0.005`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    render(<PaymentForm />);
    expect(screen.getByText(/この QR の値引きが正しくありません/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /USDC を支払う/ })).toBeNull();
  });
});

// 第 9 回レビュー A-4: 履歴と控えの支払者は、確定時に接続しているアドレスでなく送信した時点のアドレス。確定を待つ間に
// 拡張機能で別のウォレット (B) へ切り替えても、履歴と控えに B を残さない (控えは pending → confirmed の昇格しか受けず、
// A に戻しても保存済みの支払者は直らない)。同一チェーンの送金は送信時に固定した directAttemptSnapshotRef の ctx、
// cross-chain は試みた時点で固定した ctx の customer を使う。どちらかを今の address に戻すと該当の it が落ちる。
describe('PaymentForm — 履歴と控えの支払者は送信した時点のアドレス (第 9 回レビュー A-4)', () => {
  const OTHER: Address = '0x8888888888888888888888888888888888888888';
  type HintProps = {
    onAttemptStart: (amount: bigint) => void;
    onSuccess: (result: import('@/hooks/useCrossChainPayment').ExecuteResult) => void;
  };
  const latestHintProps = () => crossChainHintSpy.mock.lastCall![0] as HintProps;
  function switchToOther(chainId: number) {
    mockHook(useAccount, {
      address: OTHER,
      isConnected: true,
      chainId,
      chain: chainId === baseSepolia.id ? baseSepolia : polygonAmoy,
    });
  }

  beforeEach(() => {
    window.localStorage.clear();
  });

  // A = 送った時点のアドレス。他店への支払い (A ≠ 受取先) は控えだけ・受取先 = 自分 (A = 受取先) は履歴の行も書く。
  // どちらも、判定と支払者の欄に使うのは送った A (切り替えた先の B ではない)。
  const PAYERS = [
    ['他店への支払い: 控えの支払者は送った A・履歴の行は書かない', CUSTOMER],
    ['受取先 = 自分: 履歴と控えの支払者は送った A', MERCHANT],
  ] as const;

  it.each(PAYERS)('relay: 送信 → B に切り替え → 成功が届く でも、%s', async (_label, payer) => {
    const user = userEvent.setup();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setURL(`to=${MERCHANT}&token=jpyc&amount=300`);
    setAccount({ connected: true, chainId: polygonAmoy.id, address: payer });
    setBalance(10_000n * 10n ** 18n);
    const { rerender } = render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /300 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    switchToOther(polygonAmoy.id);
    rerender(<PaymentForm />);
    const txHash = `0x${'e'.repeat(64)}` as const;
    setRelay('success', { txHash, variables: { merchant: MERCHANT, value: 300n * 10n ** 18n, gasMode: 'merchant' } });
    rerender(<PaymentForm />);
    expect(loadPayerReceipts().find((r) => r.receiptId === txHash)?.payerAddress).toBe(payer);
    expect(loadHistory().map((x) => [x.txHash, x.customer])).toEqual(payer === MERCHANT ? [[txHash, payer]] : []);
  });

  it.each(PAYERS)('gasless: 送信 → B に切り替え → 成功が届く でも、%s', async (_label, payer) => {
    const user = userEvent.setup();
    setURL(`to=${MERCHANT}&token=usdc&amount=100`);
    setAccount({ connected: true, chainId: baseSepolia.id, address: payer });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    const { rerender } = render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /100 USDC を支払う/ }));
    expect(mutate).toHaveBeenCalledOnce();
    switchToOther(baseSepolia.id);
    rerender(<PaymentForm />);
    setPayment('success');
    rerender(<PaymentForm />);
    const txHash = `0x${'b'.repeat(64)}`;
    expect(loadPayerReceipts().find((r) => r.receiptId === txHash)?.payerAddress).toBe(payer);
    expect(loadHistory().map((x) => [x.txHash, x.customer])).toEqual(payer === MERCHANT ? [[txHash, payer]] : []);
  });

  it('cross-chain (CCTP): 試みる → B に切り替え → 成功が届く でも、控えの支払者は試みた A', async () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    const { rerender } = render(<PaymentForm />);
    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    act(() => latestHintProps().onAttemptStart(10_000_000n));
    switchToOther(baseSepolia.id);
    rerender(<PaymentForm />);
    const mintTxHash = `0x${'f'.repeat(64)}` as const;
    act(() => latestHintProps().onSuccess({
      path: 'cctp-v2',
      burnTxHash: `0x${'a'.repeat(64)}`,
      mintTxHash,
      destChainId: baseSepolia.id,
    }));
    await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
    expect(loadPayerReceipts()[0]).toMatchObject({ receiptId: mintTxHash, paymentMode: 'cross-chain', payerAddress: CUSTOMER });
  });

  it('cross-chain (Gateway の hash の無い控え): 試みる → B に切り替え → 成功が届く でも、控えの支払者は試みた A', async () => {
    setURL(`to=${MERCHANT}&token=usdc&amount=10`);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(20_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    const { rerender } = render(<PaymentForm />);
    await waitFor(() => expect(crossChainHintSpy).toHaveBeenCalled());
    const transferSpecHash = keccak256(encodedSpec());
    act(() => latestHintProps().onAttemptStart(10_000_000n));
    switchToOther(baseSepolia.id);
    rerender(<PaymentForm />);
    act(() => latestHintProps().onSuccess({
      path: 'gateway',
      settlement: 'hashless',
      transferSpecHash,
      attestation: gatewayAttestation().attestation,
      attestationSignature: gatewayAttestation().signature,
      destChainId: baseSepolia.id,
    }));
    await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
    expect(loadPayerReceipts()[0]).toMatchObject({
      receiptId: `gateway:${baseSepolia.id}:${transferSpecHash}`,
      paymentMode: 'cross-chain',
      payerAddress: CUSTOMER,
    });
    expect(loadPayerReceipts()[0].txHash).toBeUndefined();
  });
});

// 第 10 回レビュー H-S・H-U (/pay の分): ブラウザに残る未解決の支払いの記録 (束縛しない relay の枠・通常決済の印・Pimlico の
// 記録) は、どの /pay の mount でも復元される。前の支払い A の確定を、今の画面 B の完了 (「決済が完了しました」) として出さない:
// この画面の支払いでないと証明できたときだけ、結果の欄の題を差し替えて、読み込み直しの案内と「読み込み直す」を出す。
// 比べられない欄は一致 (同じ支払いを読み直しただけの人に「この画面の支払いではありません」と出すと、二重払いを誘う)。
// 額は URL で決まるとき (金額ありの QR) だけ比べる。hook は境界として差し替え、判定 (lib/paymentFlowGuards/restoredSettlement)・
// 画面の形 (lib/paymentFlowGuards/settlementScreen)・usePaymentHistory・履歴・控えは実物。
describe('PaymentForm — 復元した前の支払いの確定を、この画面の完了として出さない (第 10 回レビュー H-S・H-U)', () => {
  const DONE_TITLE = '決済が完了しました';
  const FOREIGN_TITLE = '前に確認中だった支払いが完了しました。この画面の支払いではありません。';
  const FOREIGN_BODY = 'この画面の支払いを続けるには、読み込み直してください。';
  const OTHER_MERCHANT: Address = '0x3333333333333333333333333333333333333333';
  const OTHER_PAYER: Address = '0x7777777777777777777777777777777777777777';
  const FEE_RECEIVER: Address = '0xdead000000000000000000000000000000001234';
  const USDC_BASE_SEPOLIA: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const ANY_KEY = `0x${'7'.repeat(64)}` as const;
  const E18 = 10n ** 18n;
  const realLocation = window.location;
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    reload = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, reload } });
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  });

  // 大きな完了画面 (遅延ロード) が出ないことは、待ってから確かめる。
  const expectNoOverlay = () => expect(screen.findByRole('dialog', {}, { timeout: 300 })).rejects.toThrow();

  /** 今までどおりの結果の欄 (題・hash)。読み込み直しの案内と「読み込み直す」は無い。 */
  async function expectOwnResult(txHash: string) {
    expect((await screen.findAllByText(DONE_TITLE)).length).toBeGreaterThan(0);
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    expect(screen.queryByText(FOREIGN_BODY)).toBeNull();
    expect(screen.queryByRole('button', { name: '読み込み直す' })).toBeNull();
    expect(screen.getAllByText(txHash).length).toBeGreaterThan(0);
  }
  /** この画面の支払いでない確定: 題が替わり、案内と「読み込み直す」が出る。hash は出る。押すと読み込み直す。 */
  async function expectForeignResult(txHash: string) {
    expect(await screen.findByText(FOREIGN_TITLE)).toBeInTheDocument();
    expect(screen.getByText(FOREIGN_BODY)).toBeInTheDocument();
    expect(screen.queryByText(DONE_TITLE)).toBeNull();
    expect(screen.getAllByText(txHash).length).toBeGreaterThan(0);
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '読み込み直す' }));
    expect(reload).toHaveBeenCalledTimes(1);
  }

  // ---- relay (束縛しない枠) ----
  type RelayIntent = NonNullable<ReturnType<typeof useJpycEip3009Payment>['restoredIntent']>;
  const RELAY_TX = `0x${'5c'.repeat(32)}` as const;
  const FIXED_JPYC = `to=${MERCHANT}&token=jpyc&amount=300`;
  const OPEN_JPYC = `to=${MERCHANT}&token=jpyc`;
  // 300 JPYC・MERCHANT を free で払った intent。
  function relayIntent(overrides: Partial<RelayIntent> = {}): RelayIntent {
    return {
      chainId: polygonAmoy.id,
      from: CUSTOMER,
      merchant: MERCHANT,
      merchantValue: (300n * E18).toString(),
      feeValue: '0',
      nonce: `0x${'6d'.repeat(32)}`,
      validBefore: '9999999999',
      routeKind: 'free',
      issuedAt: 1_700_000_000_000,
      ...overrides,
    };
  }
  function readyJpyc(url: string) {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setURL(url);
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * E18);
  }
  // 読み直した画面で、保存された relay の nonce が settled と分かった状態 (hook は restoredIntent を持ったまま成功)。
  function setRestoredRelay(intent: RelayIntent) {
    setRelay('success', {
      txHash: RELAY_TX,
      restoredIntent: intent,
      variables: { merchant: intent.merchant, value: BigInt(intent.merchantValue) + BigInt(intent.feeValue) },
    });
  }

  it.each<[string, Partial<RelayIntent>]>([
    ['同じお店・額 (free)', {}],
    ['支払い者 (from) が今つないでいるウォレットと違う', { from: OTHER_PAYER }],
    ['recover (お店が利用料を負担: 受取 298 + 利用料 2 = 300)', { routeKind: 'recover', merchantValue: (298n * E18).toString(), feeValue: (2n * E18).toString() }],
    ['recover で、払った後に利用料の設定が変わった (保存した利用料 30 JPYC)', { routeKind: 'recover', merchantValue: (270n * E18).toString(), feeValue: (30n * E18).toString() }],
    ['chain が違う (お店・額は同じ)', { chainId: baseSepolia.id }],
  ])('relay・金額ありの QR: %s の復元の確定は、今までどおりの題 (overlay・履歴・控えは今までどおり出さない)', async (_label, overrides) => {
    readyJpyc(FIXED_JPYC);
    setRestoredRelay(relayIntent(overrides));
    render(<PaymentForm />);

    await expectOwnResult(RELAY_TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  it.each<[string, Partial<RelayIntent>]>([
    ['お店が違う', { merchant: OTHER_MERCHANT }],
    ['額が違う (受取も受取 + 利用料も 300 と違う)', { merchantValue: (299n * E18).toString() }],
    ['お客様の上乗せの形 (受取 300・利用料 2 = チップなど。/pay はこの形で送らない)', { routeKind: 'recover', feeValue: (2n * E18).toString() }],
    ['注文リンクの鍵を持つ (付けるのは /checkout だけ・お店と額は同じ)', { orderLinkKey: ANY_KEY }],
  ])('relay・金額ありの QR: %s 復元の確定は「この画面の支払いではありません」と「読み込み直す」(overlay・履歴・控えなし)', async (_label, overrides) => {
    readyJpyc(FIXED_JPYC);
    setRestoredRelay(relayIntent(overrides));
    render(<PaymentForm />);

    await expectForeignResult(RELAY_TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  // 金額なしの QR: 読み込み直すと入力欄は空に戻る。復元した支払いが確定する前に別の額を打っても、額では不一致にしない
  // (入力欄の今の値を額として渡さない)。
  it('relay・金額なしの QR: 確定の前に入力欄へ別の額 (50) を打っていても、同じお店への 300 JPYC の復元の確定は今までどおりの題', async () => {
    const user = userEvent.setup();
    readyJpyc(OPEN_JPYC);
    // 復元した枠の結果がまだ分からない間 (入力欄は使える)。
    setRelay('idle', { restoredIntent: relayIntent() });
    const { rerender } = render(<PaymentForm />);
    await user.type(screen.getByPlaceholderText('1000'), '50');
    expect(screen.getByPlaceholderText('1000')).toHaveValue('50');

    setRestoredRelay(relayIntent());
    rerender(<PaymentForm />);
    await expectOwnResult(RELAY_TX);
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  it.each<[string, Partial<RelayIntent>]>([
    ['お店が違う', { merchant: OTHER_MERCHANT }],
    ['注文リンクの鍵を持つ', { orderLinkKey: ANY_KEY }],
  ])('relay・金額なしの QR: %s 復元の確定は「この画面の支払いではありません」', async (_label, overrides) => {
    readyJpyc(OPEN_JPYC);
    setRestoredRelay(relayIntent(overrides));
    render(<PaymentForm />);
    await expectForeignResult(RELAY_TX);
  });

  it('relay: この mount で送った支払いの成功は、今までどおりの題と大きな完了画面 (判定しない)', async () => {
    const user = userEvent.setup();
    readyJpyc(FIXED_JPYC);
    // 受取先 = 自分 でつなぐ (履歴の行も書く)。
    setAccount({ connected: true, chainId: polygonAmoy.id, address: MERCHANT });
    const { rerender } = render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /300 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    setRelay('success', { txHash: RELAY_TX, variables: { merchant: MERCHANT, value: 300n * E18, gasMode: 'customer' } });
    rerender(<PaymentForm />);

    await expectOwnResult(RELAY_TX);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(loadHistory()).toHaveLength(1);
  });

  // 画面の形 (customerFeeOnTop: false) の前提: /pay が recover で送るのは、お店が利用料を負担する形 (gasMode=merchant =
  // 受取 + 利用料 = 額) だけ。旧 QR が gas=customer を載せていても同じ。ここが変わると、金額ありの QR の同じ支払いが
  // 「受取 = 額・利用料あり」の記録になり、上の「お客様の上乗せの形」と見分けられなくなる。
  it('前提の固定: recover の /pay は、URL が gas=customer でも gasMode=merchant で送る (受取 + 利用料 = 額の形)', async () => {
    const user = userEvent.setup();
    readyJpyc(`${FIXED_JPYC}&gas=customer`);
    vi.mocked(jpycForwarderFor).mockReturnValue('0x1111111111111111111111111111111111111111');
    render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /300 JPYC を支払う/ }));
    expect(relayMutate.mock.calls[0][0]).toEqual({ merchant: MERCHANT, value: 300n * E18, gasMode: 'merchant' });
  });

  // ---- 通常決済 (保存された印) ----
  type StandardRecord = NonNullable<ReturnType<typeof useStandardPayment>['lastSubmittedParams']>;
  const STANDARD_TX = `0x${'c'.repeat(64)}`;
  const FIXED_USDC = `to=${MERCHANT}&token=usdc&amount=10`;
  const OPEN_USDC = `to=${MERCHANT}&token=usdc`;
  // 10 USDC・MERCHANT を /pay の通常決済で払った記録 (/pay は会計の鍵を付けない)。
  function standardRecord(overrides: Partial<StandardRecord> = {}): StandardRecord {
    return {
      tokenAddress: USDC_BASE_SEPOLIA,
      merchant: MERCHANT,
      merchantAmount: 10_000_000n,
      feeReceiver: FEE_RECEIVER,
      feeAmount: 0n,
      chainId: baseSepolia.id,
      saleAmount: 10_000_000n,
      ...overrides,
    };
  }
  function readyUsdc(url: string) {
    setURL(url);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
  }
  const otherUsdc = deploymentsForSymbol('usdc').find((d) => d.address.toLowerCase() !== USDC_BASE_SEPOLIA.toLowerCase())!;
  const jpycAddress = deploymentsForSymbol('jpyc')[0].address;

  it.each<[string, Partial<StandardRecord>]>([
    ['同じお店・token・売上の額', {}],
    ['同じ token の別の chain の address', { tokenAddress: otherUsdc.address, chainId: otherUsdc.chainId }],
    ['売上の額 (saleAmount) を持たない記録', { saleAmount: undefined }],
    ['お店の受取が売上の額と違う (利用料あり) が、売上の額は同じ', { merchantAmount: 9_900_000n, feeAmount: 100_000n }],
  ])('通常決済・金額ありの QR: %s の復元の確定は、今までどおりの題 (履歴・控えは今までどおり書かない)', async (_label, overrides) => {
    readyUsdc(FIXED_USDC);
    setStandardPayment('success-no-fee', { lastSubmittedParams: standardRecord(overrides), lastSubmittedFrom: CUSTOMER });
    render(<PaymentForm />);

    await expectOwnResult(STANDARD_TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  it.each<[string, Partial<StandardRecord>]>([
    ['お店が違う', { merchant: OTHER_MERCHANT }],
    ['売上の額が違う', { merchantAmount: 5_000_000n, saleAmount: 5_000_000n }],
    ['別の token (JPYC の address)', { tokenAddress: jpycAddress }],
    ['会計の鍵を持つ (付けるのは /checkout だけ)', { contextKey: ANY_KEY }],
    ['注文リンクの鍵を持つ', { orderLinkKey: ANY_KEY }],
  ])('通常決済・金額ありの QR: %s 復元の確定は「この画面の支払いではありません」と「読み込み直す」', async (_label, overrides) => {
    readyUsdc(FIXED_USDC);
    setStandardPayment('success-no-fee', { lastSubmittedParams: standardRecord(overrides), lastSubmittedFrom: CUSTOMER });
    render(<PaymentForm />);

    await expectForeignResult(STANDARD_TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  it('通常決済・金額なしの QR: 売上の額がいくらでも、同じお店・token の復元の確定は今までどおりの題。お店が違えば差し替える', async () => {
    readyUsdc(OPEN_USDC);
    setStandardPayment('success-no-fee', { lastSubmittedParams: standardRecord({ merchantAmount: 5_000_000n, saleAmount: 5_000_000n }), lastSubmittedFrom: CUSTOMER });
    const first = render(<PaymentForm />);
    await expectOwnResult(STANDARD_TX);
    first.unmount();

    setStandardPayment('success-no-fee', { lastSubmittedParams: standardRecord({ merchant: OTHER_MERCHANT }), lastSubmittedFrom: CUSTOMER });
    render(<PaymentForm />);
    await expectForeignResult(STANDARD_TX);
  });

  it('通常決済: この mount で送った支払いの成功 (復元の印なし) は、今までどおりの題', async () => {
    readyUsdc(`${FIXED_USDC}&mode=standard`);
    setStandardPayment('success-no-fee');
    render(<PaymentForm />);
    await expectOwnResult(STANDARD_TX);
  });

  // H-U: 別のお店への支払い A (利用料あり) が fee-error で復元された画面 B で「利用料を再送」を押すと、hook は
  // restoredFromStorage を false に戻して成功にする。復元した試みの印 (restoredAttempt) は true のまま。
  describe('H-U: 復元した別の支払いの利用料を再送した後の成功', () => {
    // A = OTHER_MERCHANT への 5 USDC (利用料 0.05)。B = MERCHANT への 10 USDC (Shop B・Coffee)。
    const paymentA = standardRecord({ merchant: OTHER_MERCHANT, merchantAmount: 5_000_000n, feeAmount: 50_000n, saleAmount: 5_000_000n });
    const SCREEN_B = `${FIXED_USDC}&store=Shop%20B&pname=Coffee`;

    it('題は「この画面の支払いではありません」・履歴と控えを、この画面の店・額で書かない', async () => {
      readyUsdc(SCREEN_B);
      setStandardPayment('success', {
        lastSubmittedParams: paymentA,
        lastSubmittedFrom: CUSTOMER,
        restoredFromStorage: false,
        restoredAttempt: true,
      });
      render(<PaymentForm />);

      await expectForeignResult(STANDARD_TX);
      await expectNoOverlay();
      expect(loadHistory()).toHaveLength(0);
      expect(loadPayerReceipts()).toHaveLength(0);
    });

    it('同じ支払い (この画面と同じお店・額) を読み直して利用料を再送した後は、今までどおりの題。履歴と控えは書かない (復元のまま)', async () => {
      readyUsdc(SCREEN_B);
      setStandardPayment('success', {
        lastSubmittedParams: standardRecord({ feeAmount: 100_000n }),
        lastSubmittedFrom: CUSTOMER,
        restoredFromStorage: false,
        restoredAttempt: true,
      });
      render(<PaymentForm />);

      await expectOwnResult(STANDARD_TX);
      await expectNoOverlay();
      expect(loadHistory()).toHaveLength(0);
      expect(loadPayerReceipts()).toHaveLength(0);
    });

    it('対照: 復元の印がどちらも無い成功 (この mount で送った) は、今までどおりの題で、履歴をこの画面の店で書く', async () => {
      readyUsdc(SCREEN_B);
      // 受取先 = 自分 でつなぐ (履歴の行も書く)。
      setAccount({ connected: true, chainId: baseSepolia.id, address: MERCHANT });
      setStandardPayment('success', {
        lastSubmittedParams: standardRecord({ feeAmount: 100_000n }),
        lastSubmittedFrom: MERCHANT,
        restoredFromStorage: false,
        restoredAttempt: false,
      });
      render(<PaymentForm />);

      await expectOwnResult(STANDARD_TX);
      await waitFor(() => expect(loadHistory().length).toBeGreaterThan(0));
      expect(loadHistory().every((entry) => entry.storeName === 'Shop B')).toBe(true);
    });
  });

  // ---- ガスレス (Pimlico): 確定したのが、この画面から最後に送った支払いと別の intent ----
  type GaslessRecord = NonNullable<ReturnType<typeof useBatchPayment>['variables']>;
  const GASLESS_TX = `0x${'b'.repeat(64)}`;
  const FIXED_USDC_100 = `to=${MERCHANT}&token=usdc&amount=100`;
  // 100 USDC・MERCHANT をガスレスで払った intent の保存した params。
  function gaslessRecord(overrides: Partial<GaslessRecord> = {}): GaslessRecord {
    return {
      tokenAddress: USDC_BASE_SEPOLIA,
      merchant: MERCHANT,
      merchantAmount: 100_000_000n,
      feeReceiver: FEE_RECEIVER,
      feeAmount: 0n,
      saleAmount: 100_000_000n,
      ...overrides,
    };
  }
  function readyGasless(url: string) {
    readyUsdc(url);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
  }
  const setSettledOther = (variables: GaslessRecord | undefined) =>
    setPayment('success', undefined, { settledOtherIntent: true, recoveredIntent: null, variables });

  it.each<[string, GaslessRecord | undefined]>([
    ['同じお店・token・売上の額', gaslessRecord()],
    ['保存した params (variables) が無い = 比べられない', undefined],
    ['売上の額 (saleAmount) を持たない記録', gaslessRecord({ saleAmount: undefined })],
    ['gas=merchant でお店の受取が売上の額より少ないが、売上の額は同じ', gaslessRecord({ merchantAmount: 99_000_000n })],
  ])('ガスレス・金額ありの QR: 別の intent の確定で、%s なら今までどおりの題', async (_label, variables) => {
    readyGasless(FIXED_USDC_100);
    setSettledOther(variables);
    render(<PaymentForm />);

    await expectOwnResult(GASLESS_TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  it.each<[string, Partial<GaslessRecord>]>([
    ['お店が違う', { merchant: OTHER_MERCHANT }],
    ['売上の額が違う', { merchantAmount: 10_000_000n, saleAmount: 10_000_000n }],
    ['別の token (JPYC の address)', { tokenAddress: jpycAddress }],
  ])('ガスレス・金額ありの QR: 別の intent の確定で、%s なら「この画面の支払いではありません」と「読み込み直す」', async (_label, overrides) => {
    readyGasless(FIXED_USDC_100);
    setSettledOther(gaslessRecord(overrides));
    render(<PaymentForm />);

    await expectForeignResult(GASLESS_TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  // 金額なしの QR: 読み直した後に入力欄へ 50 を打って送り、その前の 10 USDC の intent (同じお店) が「同じ送信内容を再確認」で
  // 確定した。入力欄の今の値 (50) を額として渡すと不一致になるので、渡さない。
  it('ガスレス・金額なしの QR: 入力欄が 50 のまま、同じお店への 10 USDC の別の intent が確定しても、今までどおりの題', async () => {
    const user = userEvent.setup();
    readyGasless(OPEN_USDC);
    const { rerender } = render(<PaymentForm />);
    await user.type(screen.getByPlaceholderText('10.00'), '50');
    await user.click(screen.getByRole('button', { name: /50 USDC を支払う/ }));
    expect(mutate).toHaveBeenCalledOnce();

    setSettledOther(gaslessRecord({ merchantAmount: 10_000_000n, saleAmount: 10_000_000n }));
    rerender(<PaymentForm />);
    await expectOwnResult(GASLESS_TX);
    expect(screen.getByPlaceholderText('10.00')).toHaveValue('50');
  });

  it('ガスレス・金額なしの QR: 別のお店への intent の確定は「この画面の支払いではありません」', async () => {
    readyGasless(OPEN_USDC);
    setSettledOther(gaslessRecord({ merchant: OTHER_MERCHANT }));
    render(<PaymentForm />);
    await expectForeignResult(GASLESS_TX);
  });

  it('ガスレス: この mount で送った支払いの成功 (別の intent でない) は、今までどおりの題と大きな完了画面', async () => {
    const user = userEvent.setup();
    readyGasless(FIXED_USDC_100);
    const { rerender } = render(<PaymentForm />);
    await user.click(screen.getByRole('button', { name: /100 USDC を支払う/ }));
    setPayment('success', undefined, { settledOtherIntent: false, variables: gaslessRecord() });
    rerender(<PaymentForm />);

    await expectOwnResult(GASLESS_TX);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  // 判定するのは復元した確定だけ。復元の印が無い確定 (この mount で送った) は、hook が持つ記録が画面と違っても題を差し替えない。
  it('通常決済: 復元の印がどちらも無い成功は、記録の受取先が画面と違っても判定しない (今までどおりの題)', async () => {
    readyUsdc(FIXED_USDC);
    setStandardPayment('success-no-fee', {
      lastSubmittedParams: standardRecord({ merchant: OTHER_MERCHANT }),
      lastSubmittedFrom: CUSTOMER,
      restoredFromStorage: false,
      restoredAttempt: false,
    });
    render(<PaymentForm />);
    await expectOwnResult(STANDARD_TX);
  });

  // 前のガスレスの支払いは、通常決済・relay の画面からも「同じ送信内容を再確認」で確かめられる。成功と分かったら、どの経路の
  // 画面でも、ガスレスの画面と同じ完了の欄を出し、「支払う」を閉じる。
  describe.each([
    ['通常決済', () => readyUsdc(`${FIXED_USDC_100}&mode=standard`)],
    ['relay', () => readyJpyc(FIXED_JPYC)],
  ] as const)('%s の画面で確かめた、前のガスレスの支払い', (route, ready) => {
    const own = () => gaslessRecord(route === 'relay'
      ? { tokenAddress: jpycAddress, merchantAmount: 300n * E18, saleAmount: 300n * E18 }
      : {});

    it('確認中は「支払う」を閉じ、成功と分かったら完了を出して閉じたままにする', async () => {
      const user = userEvent.setup();
      ready();
      setPayment('unknown');
      const { rerender } = render(<PaymentForm />);
      const recheck = await screen.findByRole('button', { name: '同じ送信内容を再確認' });
      expect(screen.getByRole('button', { name: /送信中|確認中|支払/ })).toBeDisabled();
      await user.click(recheck);
      expect(gaslessRetryReceipt).toHaveBeenCalledOnce();

      setPayment('success', undefined, { settledOtherIntent: true, recoveredIntent: null, variables: own() });
      rerender(<PaymentForm />);
      await expectOwnResult(GASLESS_TX);
      await expectNoOverlay();
      expect(screen.getByRole('button', { name: /を支払う/ })).toBeDisabled();
    });

    it('別のお店への支払いなら「この画面の支払いではありません」と「読み込み直す」を出す', async () => {
      ready();
      setPayment('success', undefined, { settledOtherIntent: true, recoveredIntent: null, variables: { ...own(), merchant: OTHER_MERCHANT } });
      render(<PaymentForm />);
      await expectForeignResult(GASLESS_TX);
      expect(screen.getByRole('button', { name: /を支払う/ })).toBeDisabled();
    });

    it('この画面で別の経路の支払いを試みた後なら、その額を大きな完了画面に出さない', async () => {
      const user = userEvent.setup();
      ready();
      setPayment('idle');
      const { rerender } = render(<PaymentForm />);
      await user.click(screen.getByRole('button', { name: /を支払う/ }));
      setPayment('success', undefined, { settledOtherIntent: false, variables: own() });
      rerender(<PaymentForm />);
      await expectOwnResult(GASLESS_TX);
      await expectNoOverlay();
    });

    if (route === '通常決済') {
      it('欄に出すのは結果の hash だけ (控えは保存するが、ここには出さない)', async () => {
        ready();
        const intent = { ...own(), merchant: OTHER_MERCHANT, merchantAmount: 7_000_000n, saleAmount: 7_000_000n };
        setPayment('success', undefined, { settledOtherIntent: true, recoveredIntent: intent, variables: intent });
        render(<PaymentForm />);
        await waitFor(() => expect(loadPayerReceipts()).toHaveLength(1));
        expect(loadPayerReceipts()[0]).toMatchObject({ merchantAddress: OTHER_MERCHANT, amount: '7', paymentMode: 'gasless' });
        expect((await screen.findAllByText(GASLESS_TX)).length).toBeGreaterThan(0);
        expect(screen.queryByText('支払い控え')).toBeNull();
      });

      it.each([
        ['成功', () => setStandardPayment('success-no-fee')],
        ['お店への送金は確定・利用料が未送信', () => setStandardPayment('fee-error')],
      ])('この画面の支払いが済んでいれば (%s)、「読み込み直す」を案内しない', async (_label, paid) => {
        ready();
        paid();
        setPayment('success', undefined, { settledOtherIntent: true, recoveredIntent: null, variables: { ...own(), merchant: OTHER_MERCHANT } });
        render(<PaymentForm />);
        expect(await screen.findByText('前に確認中だった支払いが完了しました。この画面の支払いではありません。')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '読み込み直す' })).toBeNull();
      });

      it('新しい別チェーン払いも止める (前に始めた別チェーン払いの続きは止めない)', () => {
        ready();
        setPayment('success', undefined, { settledOtherIntent: true, recoveredIntent: null, variables: own() });
        render(<PaymentForm />);
        const props = () => crossChainHintSpy.mock.lastCall?.[0] as { newTransferBlocked: boolean; executionDisabled: boolean; onExecutingChange: (executing: boolean) => void };
        expect(props()).toMatchObject({ newTransferBlocked: true, executionDisabled: true });
        act(() => props().onExecutingChange(true));
        expect(props()).toMatchObject({ newTransferBlocked: true, executionDisabled: false });
      });
    }

    it('取り消された (revert) と分かったら、もう一度払える', () => {
      ready();
      setPayment('idle', undefined, {});
      const reverted = { ...vi.mocked(useBatchPayment).getMockImplementation()!({} as never), data: { userOpHash: GASLESS_TX, txHash: GASLESS_TX, blockNumber: 42n, success: false } };
      vi.mocked(useBatchPayment).mockReturnValue(reverted as unknown as ReturnType<typeof useBatchPayment>);
      render(<PaymentForm />);
      expect(screen.getByRole('button', { name: /を支払う/ })).toBeEnabled();
    });
  });

  it('ガスレス: 別の intent でない成功は、variables の受取先が画面と違っても判定しない (今までどおりの題)', async () => {
    readyGasless(FIXED_USDC_100);
    setPayment('success', undefined, { settledOtherIntent: false, variables: gaslessRecord({ merchant: OTHER_MERCHANT }) });
    render(<PaymentForm />);
    await expectOwnResult(GASLESS_TX);
  });

  it('en: 題・案内・ボタンは承認済みの英語の文', async () => {
    readyJpyc(FIXED_JPYC);
    setRestoredRelay(relayIntent({ merchant: OTHER_MERCHANT }));
    render(<PaymentForm />, { locale: 'en' });

    expect(await screen.findByText('A previous pending payment has completed. This is not the payment on this screen.')).toBeInTheDocument();
    expect(screen.getByText('To continue with the payment on this screen, reload the page.')).toBeInTheDocument();
    expect(screen.queryByText('Payment complete')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
