import { logger } from '@/lib/logger';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { bindingFixture } from '../_helpers/orderBinding';
import { resolveOrderDelivery, saveOrderDelivery } from '@/lib/orderDelivery';
import { latestOrderDelivery } from '../_helpers/orderDeliveryView';
import type { OrderDelivery } from '@/lib/orderDelivery';
import { useEffect, useLayoutEffect, useState, type ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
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
import type { Address, Hex } from 'viem';
import { isOrderTokenLike } from '@/lib/orderToken';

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
  // 遠隔の注文の完了画面の「お店に知らせる / 注文を送る」が、払ったウォレットで確認の署名をする。
  useSignMessage: vi.fn(() => ({ signMessageAsync: vi.fn(), isPending: false })),
}));
vi.mock('@/hooks/useSmartAccount', () => ({ useSmartAccount: vi.fn() }));
vi.mock('@/hooks/useBatchPayment', () => ({ useBatchPayment: vi.fn() }));
vi.mock('@/hooks/useStandardPayment', () => ({ useStandardPayment: vi.fn() }));
vi.mock('@/hooks/useGasQuoteUsdc', () => ({ useGasQuoteUsdc: vi.fn() }));
vi.mock('@/hooks/useGasQuoteJpyc', () => ({ useGasQuoteJpyc: vi.fn() }));
const loggerWarn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: loggerWarn,
    error: vi.fn(),
  },
}));
// B1 Layer B: relayer 事前健全性プローブ。既定 non-degraded (= 既存テストに影響しない)。
// preflight banner テストでのみ degraded:true に差し替える。
vi.mock('@/hooks/useRelayHealth', () => ({
  useRelayHealth: vi.fn(() => ({ degraded: false })),
}));
// ガスレスで払えないウォレット (7702 でない contract の口座) の見分け。既定は false (= 既存テストに影響しない)。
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
// useJpycEip3009Payment は real だと wagmi useWalletClient + react-query (useMutation) に依存し、
// 本 test は QueryClientProvider 無しで render するため mock 必須 (PaymentForm.test と同方針)。
vi.mock('@/hooks/useJpycEip3009Payment', () => ({
  useJpycEip3009Payment: vi.fn(),
}));
// relay 経路の発火は env flag (module-load) ではなく resolveJpycGaslessProvider を直接制御する。
// 既定は 'pimlico-7702' (= 従来挙動) で、relay テストのみ 'eip3009-relay' に切替える。
vi.mock('@/lib/jpycGaslessProvider', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/jpycGaslessProvider')
  >('@/lib/jpycGaslessProvider');
  return { ...actual, resolveJpycGaslessProvider: vi.fn(() => 'pimlico-7702') };
});
// forwarder 設定は env 依存なので test で決定論的に制御する。既定 null = free モード
// (OpenPay がガス負担)。recover モードは jpycForwarderFor をアドレスに差し替える。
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
vi.mock('next/navigation', () => ({
  useRouter: vi.fn(() => ({ push: vi.fn(), replace: vi.fn() })),
}));
vi.mock('@/lib/pimlico', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/pimlico')>('@/lib/pimlico');
  return {
    ...actual,
    resolvePaymasterMode: vi.fn(actual.resolvePaymasterMode),
  };
});
// ConnectButton は実物だと jsdom で重い wagmi graph を render 評価し worker OOM
// (memory:paymentform-oom-rootcause)。軽量 stub に差し替え。
vi.mock('@/components/ConnectButton', async () => ({
  ConnectButton: (await import('../_helpers/connectButtonStub')).ConnectButtonStub,
}));
// モバイル注文 利用料 flag を切替可能に (既定 OFF = 既存テストの挙動不変・完全 inert)。
const feeFlags = vi.hoisted(() => ({
  enableMobileOrderFee: false,
  enableOrderPickup: false,
}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      // hermetic: ambient NEXT_PUBLIC_RECOVER_FEE_BPS に依存させず 0 に固定する。recover floor 系テストは
      // bps=0 (フロアのみ) を前提とする (shell/CI で本変数が非ゼロだと予期せず fee が変わる・Codex P3)。
      recoverFeeBps: 0,
      get enableMobileOrderFee() {
        return feeFlags.enableMobileOrderFee;
      },
      get enableOrderPickup() {
        return feeFlags.enableOrderPickup;
      },
    },
  };
});

// 復元した支払いの確定の判定 (lib/paymentFlowGuards/restoredSettlement)。既定は実物そのまま。G-1 の構造の守り (判定が
// 不一致を返しても、この注文リンクの会計と一致した記録は W1 にしない) を確かめるテストだけが、不一致を強制する。
const settlementForce = vi.hoisted(() => ({ foreign: false }));
vi.mock('@/lib/paymentFlowGuards/restoredSettlement', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/paymentFlowGuards/restoredSettlement')>();
  return {
    ...actual,
    isForeignSettlement: (...args: Parameters<typeof actual.isForeignSettlement>) =>
      settlementForce.foreign || actual.isForeignSettlement(...args),
  };
});

import { useAccount, usePublicClient, useReadContract, useSwitchChain, useWalletClient } from 'wagmi';
import { checkoutFormKey } from '@/lib/checkoutFormKey';
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useBatchPayment } from '@/hooks/useBatchPayment';
import { useStandardPayment } from '@/hooks/useStandardPayment';
import { useJpycEip3009Payment } from '@/hooks/useJpycEip3009Payment';
import { useGasQuoteUsdc } from '@/hooks/useGasQuoteUsdc';
import { useGasQuoteJpyc } from '@/hooks/useGasQuoteJpyc';
import { useGasQuoteCircle } from '@/hooks/useGasQuoteCircle';
import { resolveUsdcGaslessProvider } from '@/lib/circlePaymaster';
import { resolvePaymasterMode } from '@/lib/pimlico';
import { resolveJpycGaslessProvider } from '@/lib/jpycGaslessProvider';
import { jpycForwarderFor, relayGasFeeValue } from '@/lib/relay/forwarderConfig';
import { useRelayHealth } from '@/hooks/useRelayHealth';
import { useGaslessUnsupportedWallet } from '@/hooks/useGaslessUnsupportedWallet';
import { useRouter } from 'next/navigation';
import { CheckoutForm } from '@/components/CheckoutForm';
import { PaymentStatusPanel } from '@/components/checkout/paymentStatusPanelLazy';
import { MobileOrderCallButton } from '@/components/MobileOrderCallButton';
import type { CheckoutParams } from '@/lib/url';
import { deploymentForSlug } from '@/lib/tokens';
import { env } from '@/lib/env';
import { loadHistory } from '@/lib/history';
import { loadPayerReceipts } from '@/lib/payerReceipt';
import { checkoutIntentContextFingerprint, orderLinkContextFingerprint } from '@/lib/checkoutIntentContext';
import { rememberedOrderPayment, rememberOrderPayment, storeConfirmationSignature } from '@/lib/orderConfirmation';
import { orderPaymentContextKey } from '@/lib/orderPaidLookup';
import type { ChainSlug } from '@/lib/chains';
import {
  RelayIpRateLimitedError,
  RelayResponseUnknownError,
} from '@/lib/relay/relayResponseError';
import { mockHook } from '../_helpers/wagmiMock';

const MERCHANT: Address = '0x2222222222222222222222222222222222222222';
const CUSTOMER: Address = '0x9999999999999999999999999999999999999999';

// address の既定は CUSTOMER (他店への支払い = 履歴の行は書かず、控えだけ)。履歴の行の値を確かめるテストは
// address: MERCHANT (受取先 = 自分) でつなぐ (hooks/usePaymentHistory の paidToSelf)。
function setAccount(opts: { connected: boolean; chainId?: number; address?: Address }) {
  mockHook(useAccount, {
    address: opts.connected ? (opts.address ?? CUSTOMER) : undefined,
    isConnected: opts.connected,
    chainId: opts.connected ? opts.chainId : undefined,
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
    data: ready ? { smartAccountClient: {}, pimlicoClient: {} } : undefined,
    isLoading: !ready && !error,
    error: error ?? null,
  } as Partial<ReturnType<typeof useSmartAccount>>);
}

let mutate: ReturnType<typeof vi.fn>;
let gaslessRetryReceipt: ReturnType<typeof vi.fn>;
function setBatchPayment(
  state: 'idle' | 'pending' | 'unknown' | 'success' | 'error',
  errMsg?: string,
  extra?: Partial<ReturnType<typeof useBatchPayment>>,
  payer?: Address,
) {
  mutate = vi.fn();
  gaslessRetryReceipt = vi.fn();
  mockHook(useBatchPayment, {
    ...extra,
    mutate,
    isPending: state === 'pending',
    isUnknown: state === 'unknown',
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
            blockNumber: 99n,
            success: true,
            payer,
          }
        : undefined,
    error: state === 'error' ? new Error(errMsg ?? 'AA21 fail') : null,
  } as Partial<ReturnType<typeof useBatchPayment>>);
}

let relayMutate: ReturnType<typeof vi.fn>;
let relayRetryRelay: ReturnType<typeof vi.fn>;
let relayRetrySamePayload: ReturnType<typeof vi.fn>;
function setRelayPayment(
  state:
    | 'idle'
    | 'pending-flow'
    | 'success'
    | 'reverted'
    | 'broadcast-pending'
    | 'response-unknown'
    | 'ip-rate-limited'
    | 'error',
  opts?: {
    txHash?: `0x${string}`;
    errMsg?: string;
    retryAfterSeconds?: number | null;
    recoveryState?: 'auto' | 'exhausted' | null;
    variables?: NonNullable<
      ReturnType<typeof useJpycEip3009Payment>['variables']
    >;
    orderDelivery?: OrderDelivery;
    restoredIntent?: ReturnType<
      typeof useJpycEip3009Payment
    >['restoredIntent'];
    // hook が署名に使った from (第 9 回レビュー A-4)。省略時は undefined (送信時の接続先へ倒れる)。
    lastSignedFrom?: Address;
  },
) {
  relayMutate = vi.fn();
  relayRetryRelay = vi.fn();
  relayRetrySamePayload = vi.fn();
  const txHash = opts?.txHash ?? (`0x${'e'.repeat(64)}` as `0x${string}`);
  const data =
    state === 'success'
      ? { txHash, success: true }
      : state === 'reverted'
        ? { txHash, success: false }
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
    lastSignedFrom: opts?.lastSignedFrom,
    restoredIntent: opts?.restoredIntent ?? null,
    orderDelivery: opts?.orderDelivery ?? null,
  } as Partial<ReturnType<typeof useJpycEip3009Payment>>);
}

function setSwitchChain() {
  mockHook(useSwitchChain, {
    switchChain: vi.fn(),
    isPending: false,
  });
}

function setGasQuote(state: 'disabled' | 'pending' | 'ready' | 'error', amount?: bigint) {
  const mockState = {
    data: state === 'ready' ? { gasAmount: amount ?? 100_000n } : undefined,
    isLoading: state === 'pending',
    isError: state === 'error',
    error: state === 'error' ? new Error('quote failed') : null,
  };
  mockHook(useGasQuoteUsdc, mockState as Partial<ReturnType<typeof useGasQuoteUsdc>>);
  mockHook(useGasQuoteJpyc, mockState as Partial<ReturnType<typeof useGasQuoteJpyc>>);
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

let standardMutate: ReturnType<typeof vi.fn>;
let standardRetryFee: ReturnType<typeof vi.fn>;
let standardRetryReceipt: ReturnType<typeof vi.fn>;
function setStandardPaymentDefault() {
  // CheckoutForm は useStandardPayment を必ず call する (条件付きフック禁止)。
  // gasless 系テストは standard side が idle のままで動くため、共通 default を提供。
  standardMutate = vi.fn();
  standardRetryFee = vi.fn();
  standardRetryReceipt = vi.fn();
  mockHook(useStandardPayment, {
    mutate: standardMutate,
    retryFee: standardRetryFee,
    retryReceipt: standardRetryReceipt,
    phase: 'idle',
    isPending: false,
    isSuccess: false,
    isError: false,
    isFeeError: false,
    isMerchantError: false,
    isUnknown: false,
    isMerchantUnknown: false,
    isFeeUnknown: false,
    data: undefined,
    error: null,
    merchantTxHash: undefined,
    feeTxHash: undefined,
    merchantBlockNumber: undefined,
    isRestoring: false,
    hasActiveIntent: false,
    hasAttempt: false,
  } as Partial<ReturnType<typeof useStandardPayment>>);
}

// standard mode 用の state helper (PaymentForm の同名 helper と同じ shape)。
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
  opts: {
    lastSubmittedParams?: NonNullable<
      ReturnType<typeof useStandardPayment>['lastSubmittedParams']
    >;
    lastSubmittedFrom?: Address;
    restoredFromStorage?: boolean;
    // 復元した試みの印 (第 10 回レビュー H-U)。hook は復元で restoredFromStorage と一緒に true にし、利用料の再送
    // (retryFee) では restoredFromStorage だけを false に戻す。省略時は restoredFromStorage と同じ値。
    restoredAttempt?: boolean;
  } = {},
) {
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
            blockNumber: 123n,
          }
        : state === 'success-no-fee'
          ? {
              merchantTxHash: `0x${'c'.repeat(64)}`,
              feeTxHash: undefined,
              blockNumber: 123n,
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
      state === 'fee-sending' ||
      state === 'fee-mining' ||
      state === 'fee-error' ||
      state === 'merchant-unknown' ||
      state === 'fee-unknown' ||
      state === 'success'
        ? `0x${'c'.repeat(64)}`
        : undefined,
    feeTxHash: state === 'fee-unknown' ? `0x${'d'.repeat(64)}` : undefined,
    merchantBlockNumber:
      state === 'fee-sending' ||
      state === 'fee-mining' ||
      state === 'fee-error' ||
      state === 'fee-unknown' ||
      state === 'success'
        ? 123n
        : undefined,
    isRestoring: false,
    hasActiveIntent:
      state === 'merchant-unknown' ||
      state === 'fee-error' ||
      state === 'fee-unknown',
    hasAttempt: state !== 'idle',
    lastSubmittedParams: opts.lastSubmittedParams,
    lastSubmittedFrom: opts.lastSubmittedFrom,
    restoredFromStorage: opts.restoredFromStorage ?? false,
    restoredAttempt: opts.restoredAttempt ?? opts.restoredFromStorage ?? false,
  } as Partial<ReturnType<typeof useStandardPayment>>);
}

// 受注 notify (/api/order/notify) が注文を保存できたときの応答。server は 200 のとき必ず JSON の { ok: true, … } を返す。
// 完了の通知は r10-notify から本文を読み、{ ok: true } でない 2xx を「届いていない」として 2 秒後・17 秒後に送り直すので、
// 届いた場合の test はこの形を返す (届いていない形のままだと、送り直しの timer が後の test の fetch の spy に入る)。
// 本文は 1 回しか読めないので、呼ばれるたびに新しい Response を作る。
const notifyDelivered = async () => Response.json({ ok: true });

// 第三者 webhook (2026-10 user 裁定 R1) は退役: 外部 origin への fetch が 1 件も無いことを確かめる。
// 相対 URL (/api/log/payment 等) と同一 origin の受注 notify は対象外。
function externalFetchUrls(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map(([url]) => String(url))
    .filter((url) => /^https?:\/\//.test(url) && !url.startsWith(window.location.origin));
}

// 受注 notify / redirect は submit 時点の snapshot を真実とするため、成功 data を mock するだけでは
// 発火しない (submit を経て snapshot ref が固定される必要がある)。これらの helper は idle→submit→
// success を 1 component インスタンスで踏み、snapshot を正しく固定したうえで成功描画させる。
// (success data を直接 mock するのは「submit 無しで mutation data が存在する」= 本番では起こらない
// 状態なので、実際の submit を経由するこの helper で置き換える。)
//
// rerender には毎回 fresh な element を渡す (makeUi() で生成)。同一 element 参照を渡すと React が
// root で bailout して再 render が走らず、success mock が反映されないため。
type MakeUi = () => ReactElement;

// gasless (useBatchPayment) 成功までを踏む。data は setBatchPayment('success') と同形。
async function submitGaslessThenSucceed(
  user: ReturnType<typeof userEvent.setup>,
  rerender: (ui: ReactElement) => void,
  makeUi: MakeUi,
) {
  // 通信が切れてからでは読めないので、完了・確認待ちの部品は押したときに読む (待たずに送信する)。
  const preload = vi.spyOn(PaymentStatusPanel, 'preload');
  await user.click(screen.getByRole('button', { name: /を支払う/ }));
  expect(mutate).toHaveBeenCalledOnce();
  expect(preload).toHaveBeenCalledOnce();
  setBatchPayment('success');
  rerender(makeUi());
}

// standard 成功までを踏む。
async function submitStandardThenSucceed(
  user: ReturnType<typeof userEvent.setup>,
  rerender: (ui: ReactElement) => void,
  makeUi: MakeUi,
) {
  await user.click(screen.getByRole('button', { name: /を支払う/ }));
  expect(standardMutate).toHaveBeenCalledOnce();
  setStandardPayment('success');
  rerender(makeUi());
}

// fake timers 下では userEvent が使えないため fireEvent で同期 submit する版。
// gasless 経路の支払いボタンを click → snapshot 固定 → success に遷移 → rerender。
function submitGaslessThenSucceedSync(
  rerender: (ui: ReactElement) => void,
  makeUi: MakeUi,
) {
  fireEvent.click(screen.getByRole('button', { name: /を支払う/ }));
  expect(mutate).toHaveBeenCalledOnce();
  setBatchPayment('success');
  rerender(makeUi());
}

// relay (useJpycEip3009Payment) 成功までを踏む。
async function submitRelayThenSucceed(
  user: ReturnType<typeof userEvent.setup>,
  rerender: (ui: ReactElement) => void,
  makeUi: MakeUi,
  opts: {
    txHash: `0x${string}`;
    variables: { merchant: Address; value: bigint; gasMode?: 'customer' | 'merchant' };
  },
) {
  await user.click(screen.getByRole('button', { name: /を支払う/ }));
  // 同一オリジンの通知先では、署名までに注文の束縛 (lib/orderBind) を非同期で読む。並列実行の負荷で遅れても
  // 落ちないよう、呼ばれるまで待つ (読み込みを 50ms 遅らせると、待たない書き方は 0 回で落ちることを確かめた)。
  await waitFor(() => expect(relayMutate).toHaveBeenCalledOnce());
  const order = relayMutate.mock.calls[0][0].order;
  const record = order ? resolveOrderDelivery(bindingFixture('free', order, opts.variables.value).record, opts.txHash) : undefined;
  if (record) saveOrderDelivery(record);
  setRelayPayment('success', { ...opts, orderDelivery: record });
  rerender(makeUi());
}

beforeEach(() => {
  vi.clearAllMocks();
  setSwitchChain();
  setBalance(undefined);
  setSmartAccount(false);
  setBatchPayment('idle');
  setStandardPaymentDefault();
  setRelayPayment('idle');
  setGasQuote('disabled');
  setCircleQuote('idle');
  setAccount({ connected: false });
  vi.mocked(resolvePaymasterMode).mockImplementation(() => 'sponsorship');
  // 既定は従来の Pimlico 経路。relay テストのみ 'eip3009-relay' に切替える。
  // (clearAllMocks は mockReturnValue を消さないので beforeEach で明示リセットが必要。)
  vi.mocked(resolveJpycGaslessProvider).mockReturnValue('pimlico-7702');
  vi.mocked(jpycForwarderFor).mockReturnValue(null);
  // 既定 USDC は Pimlico erc20。circle テストでのみ 'circle' へ override。
  vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('pimlico');
  // 既定 relayer 健全 (non-degraded)。preflight banner テストでのみ degraded へ override。
  vi.mocked(useRelayHealth).mockReturnValue({ degraded: false });
  // 既定は払えるウォレット。払えないウォレットのテストでのみ override。
  vi.mocked(useGaslessUnsupportedWallet).mockReturnValue(false);
  // fee flag / rate は毎テスト OFF・実物起点 (fee テストが個別に立てる)。
  feeFlags.enableMobileOrderFee = false;
  feeFlags.enableOrderPickup = false;
  settlementForce.foreign = false;
  window.sessionStorage.clear();
});

const USDC_PARAMS: CheckoutParams = {
  to: MERCHANT,
  token: 'usdc',
  chain: 'base',
  gas: 'customer',
  items: [
    { name: 'Tシャツ', qty: 1, price: '25.00' },
    { name: 'マグ', qty: 2, price: '15.00' },
  ],
  orderId: 'ord-42',
  description: 'Summer sale',
};

const JPYC_PARAMS: CheckoutParams = {
  to: MERCHANT,
  token: 'jpyc',
  chain: 'polygon',
  gas: 'customer',
  items: [{ name: 'チケット', qty: 1, price: '3000' }],
};

// 完了の欄の題と本文。FOREIGN_* は、復元した前の支払いの確定で、この会計の支払いでないと証明できたとき (第 10 回レビュー H-S)。
const DONE_TITLE = 'お支払いが完了しました';
const DONE_THANKS = 'ご注文ありがとうございます。決済はオンチェーンで確定しました。';
const FOREIGN_TITLE = '前に確認中だった支払いが完了しました。この画面の支払いではありません。';
const FOREIGN_BODY = 'この画面の支払いを続けるには、読み込み直してください。';

describe('CheckoutForm — レンダリング', () => {
  it('order_id / description / items / 合計が表示される', () => {
    setAccount({ connected: false });
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(screen.getByText(/受付番号 #ord-42/)).toBeInTheDocument();
    expect(screen.getByText('Summer sale')).toBeInTheDocument();
    expect(screen.getByText('Tシャツ')).toBeInTheDocument();
    expect(screen.getByText('マグ')).toBeInTheDocument();
    // line totals: T 25 USDC, マグ 30 USDC, subtotal 55 USDC が画面のどこかに存在する
    // (subtotal もボタン文言にも出るため複数 match の可能性あり、getAllByText で確認)
    expect(screen.getByText('25 USDC')).toBeInTheDocument();
    expect(screen.getByText('30 USDC')).toBeInTheDocument();
    expect(screen.getAllByText(/55 USDC/).length).toBeGreaterThan(0);
  });

  it('店名 (store) があれば頭に出し、受取先のアドレスも残す。無ければ出さない', () => {
    setAccount({ connected: false });
    const { unmount } = render(<CheckoutForm params={{ ...JPYC_PARAMS, storeName: 'OpenPay 工房' }} />);
    expect(screen.getByText('OpenPay 工房')).toBeInTheDocument();
    expect(screen.getByText(/支払先 0x/)).toBeInTheDocument();
    unmount();
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.queryByText('OpenPay 工房')).toBeNull();
  });

  // 第 9 回レビュー D-1: 店名は誰でも好きに付けられる URL の値なので、確かめていない名前だと店名のすぐ下に添える。
  it('店名があるときだけ、その下に「確かめられていません」の注記を出す', () => {
    setAccount({ connected: false });
    const NOTE = '店名はリンクを作った人が入力したもので、確かめられていません。';
    const { unmount } = render(<CheckoutForm params={{ ...JPYC_PARAMS, storeName: 'OpenPay 工房' }} />);
    const note = screen.getByText(NOTE);
    // 店名の直後に置く (離れた場所に出しても店名の注記と読めない)
    expect(screen.getByText('OpenPay 工房').nextElementSibling).toBe(note);
    unmount();
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('何度でも使える注文リンク (ship=ask) は、払う前にこの後お名前とお届け先を送ることと送り先を伝える', () => {
    setAccount({ connected: false });
    const { unmount } = render(
      <CheckoutForm params={{ ...JPYC_PARAMS, ship: 'ask', contact: { kind: 'line', id: '@openpay' } }} />,
    );
    expect(screen.getByText(/「注文を送る」から、お名前とお届け先をお店 \(LINE @openpay\) へ送ります/)).toBeInTheDocument();
    unmount();
    // 店頭のモバイル注文 (@handle) には出さない
    render(<CheckoutForm params={{ ...JPYC_PARAMS, ship: 'ask', storeHandle: 'cafe' }} />);
    expect(screen.queryByText(/「注文を送る」から/)).toBeNull();
  });

  it('読み直した画面では、この会計をこのタブで払った記録があれば「注文を送る」を出す (別の会計の記録は使わない)', async () => {
    setAccount({ connected: false });
    const params: CheckoutParams = { ...JPYC_PARAMS, ship: 'ask' };
    const deployment = deploymentForSlug('jpyc', 'polygon');
    const key = checkoutIntentContextFingerprint({
      params,
      chainId: deployment.chainId,
      tokenAddress: deployment.address,
      totalAtomic: (3000n * 10n ** BigInt(deployment.decimals)).toString(),
    });
    const tx = `0x${'ab'.repeat(32)}`;
    window.sessionStorage.setItem(`openpay:order-paid:v1:${key}`, JSON.stringify({ txHash: tx, paidAt: Date.now() }));
    const { unmount } = render(<CheckoutForm params={params} />);
    expect(await screen.findByText('このタブでのお支払いは済んでいます')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '注文を送る' })).toBeInTheDocument();
    // 払うボタンを止めた理由を出す。何度でも使えるリンクは「新しい注文として払う」で別の注文として払える
    expect(screen.getByText('このタブでお支払い済みです。上の欄からお店に知らせてください。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '新しい注文として払う' }));
    expect(screen.queryByText('このタブでお支払い済みです。上の欄からお店に知らせてください。')).toBeNull();
    unmount();
    // 明細の違う会計 (別の注文) では出さない
    render(<CheckoutForm params={{ ...params, items: [{ name: 'チケット', qty: 2, price: '3000' }] }} />);
    await waitFor(() => expect(screen.queryByText('このタブでのお支払いは済んでいます')).toBeNull());
    window.sessionStorage.clear();
  });

  // 第 9 回レビュー D-2: 払うボタンを止めた理由は上の欄を指すだけで、ボタンの名前を書かない。上の欄のボタンの名前は
  // 状態で変わる (署名の前は「お店に知らせる」/「注文を送る」・署名の後・署名せずに進んだ後・JPYC 以外は「文をコピー」等)。
  // どの状態でも同じ文が出ることを、その状態で実際に出ているボタンと一緒に確かめる。
  it.each<[string, CheckoutParams, ChainSlug, 'signed' | 'otherWallet' | null, string]>([
    ['番号つきの注文 (JPYC・署名の前)', { ...JPYC_PARAMS, orderId: 'ORD-77' }, 'polygon', null, 'お店に知らせる'],
    ['何度でも使えるリンク (JPYC・署名の前)', { ...JPYC_PARAMS, ship: 'ask' }, 'polygon', null, '注文を送る'],
    ['JPYC 以外 (署名を求めない)', USDC_PARAMS, 'base', null, '文をコピー'],
    ['署名を済ませた後の読み直し', { ...JPYC_PARAMS, orderId: 'ORD-78' }, 'polygon', 'signed', '文をコピー'],
    ['署名せずに進んだ後', { ...JPYC_PARAMS, orderId: 'ORD-79' }, 'polygon', 'otherWallet', '文をコピー'],
  ])('このタブで払った記録があれば、%s でも払うボタンを止めた理由は同じ文 (ボタンの名前を書かない)', async (_label, params, chain, state, button) => {
    const tx: Hex = `0x${'cd'.repeat(31)}${(params.orderId ?? 'ff').slice(-2).padStart(2, '0')}`;
    const otherPayer: Address = '0x7777777777777777777777777777777777777777';
    if (state === 'otherWallet') {
      // 払ったウォレット (otherPayer) と今つないでいるウォレット (CUSTOMER) が違う: 署名させずに「署名せずに送る」を出す
      setAccount({ connected: true, chainId: polygonAmoy.id });
      setBalance(10_000n * 10n ** 18n);
    }
    rememberOrderPayment(orderPaymentContextKey(params, chain), {
      txHash: tx,
      ...(state === 'otherWallet' ? { payer: otherPayer } : {}),
      paidAt: Date.now(),
    });
    if (state === 'signed') storeConfirmationSignature({ chain, shop: params.to, txHash: tx }, `0x${'12'.repeat(65)}`);
    render(<CheckoutForm params={params} />);
    expect(await screen.findByText('このタブでのお支払いは済んでいます')).toBeInTheDocument();
    if (state === 'otherWallet') fireEvent.click(screen.getByRole('button', { name: '署名せずに送る' }));
    expect(screen.getByRole('button', { name: button })).toBeInTheDocument();
    expect(screen.getByText('このタブでお支払い済みです。上の欄からお店に知らせてください。')).toBeInTheDocument();
  });

  it('受け付けるチェーンが複数のリンクは、払う前なら「別のチェーンで払う」でチェーンを選ぶ画面へ戻れる', () => {
    setAccount({ connected: false });
    const replace = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push: vi.fn(), replace } as unknown as ReturnType<typeof useRouter>);
    window.history.replaceState({}, '', '/ja/checkout?to=0x1&token=jpyc&chains=polygon%2Ckaia&chain=kaia');
    const { unmount } = render(<CheckoutForm params={{ ...JPYC_PARAMS, chains: ['polygon', 'kaia'], ship: 'ask' }} />);
    fireEvent.click(screen.getByRole('button', { name: '別のチェーンで払う' }));
    const search = new URLSearchParams(String(replace.mock.calls[0][0]).replace(/^\?/, ''));
    expect(search.has('chain')).toBe(false);
    expect(search.get('chains')).toBe('polygon,kaia');
    unmount();
    // 1 つのチェーンのリンクには出さない
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.queryByRole('button', { name: '別のチェーンで払う' })).toBeNull();
    window.history.replaceState({}, '', '/');
  });

  it('order_id 未指定時は generic タイトル', () => {
    const { container } = render(
      <CheckoutForm
        params={{ ...USDC_PARAMS, orderId: undefined, description: undefined }}
      />,
    );
    expect(container.textContent).toContain('OpenPay Checkout');
  });

  it('JPYC params: chain Polygon と通貨表示', () => {
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.getByText(/Polygon/)).toBeInTheDocument();
    // JPYC は header と price 行で複数 match。少なくとも 1 つあれば OK。
    expect(screen.getAllByText(/JPYC/).length).toBeGreaterThan(0);
  });
});

describe('CheckoutForm — 接続フロー', () => {
  it('未接続: 「ウォレットを接続」ボタンは押せて、ウォレット選択へスクロール誘導する', () => {
    // jsdom は scrollIntoView 未実装なので spy を差し込んで呼び出しを検証。
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    render(<CheckoutForm params={USDC_PARAMS} />);
    const cta = screen.getByRole('button', { name: /ウォレットを接続/ });
    // ラベルが行動喚起なのに disabled で反応しない矛盾を塞ぐ (押せる)。
    expect(cta).toBeEnabled();
    fireEvent.click(cta);
    expect(scrollSpy).toHaveBeenCalled();
  });

  it('wrong chain: switch ボタン表示', () => {
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(0n);
    setSmartAccount(false);
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(screen.getByRole('button', { name: /へ切り替え/ })).toBeInTheDocument();
  });

  it('SA 初期化中: ボタン disabled で初期化中文言', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(false);
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(
      screen.getByRole('button', { name: /決済の準備中/ }),
    ).toBeDisabled();
  });

  it('gas quote pending: ボタン disabled で見積中', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('pending');
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(
      screen.getByRole('button', { name: /ガス代見積取得中/ }),
    ).toBeDisabled();
  });

  it('準備完了: 支払いボタン enabled で合計が表示される', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n); // 0.1 USDC
    render(<CheckoutForm params={USDC_PARAMS} />);
    // 55 + 0.1 = 55.1 USDC
    expect(
      screen.getByRole('button', { name: /55\.1 USDC を支払う/ }),
    ).toBeEnabled();
  });

  it.each([
    ['残高の読み込み中は押せない', true],
    ['残高を読めなかったら押せる', false],
  ])('%s', (_name, isPending) => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    mockHook(useReadContract, { data: undefined, isPending, error: null });
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<CheckoutForm params={USDC_PARAMS} />);
    const button = screen.getByRole('button', { name: /55(\.1)? USDC を支払う/ });
    if (isPending) expect(button).toBeDisabled();
    else expect(button).toBeEnabled();
  });

  it('残高不足: ボタン disabled + 警告', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(10_000_000n); // 10 USDC < 55 USDC
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(screen.getByText(/残高が不足/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /55\.1 USDC を支払う/ }),
    ).toBeDisabled();
  });

  it('残高不足 (USDC) → onramp link が SBI VC トレード で正しい security 属性', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(10_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={USDC_PARAMS} />);
    const onramp = screen.getByRole('link', {
      name: /SBI VC トレード で USDC を購入/,
    });
    expect(onramp).toHaveAttribute('href', 'https://www.sbivc.co.jp/');
    expect(onramp).toHaveAttribute('target', '_blank');
    expect(onramp).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('残高不足 (JPYC) → onramp link が JPYC EX (token prop の wiring 確認)', () => {
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(0n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.getByText(/残高が不足/)).toBeInTheDocument();
    const onramp = screen.getByRole('link', {
      name: /JPYC EX で JPYC を購入/,
    });
    expect(onramp).toHaveAttribute('href', 'https://jpyc.co.jp/');
  });
});

describe('CheckoutForm — 送信', () => {
  it('支払いボタン → useBatchPayment.mutate に正しい breakdown', async () => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={USDC_PARAMS} />);

    await user.click(
      screen.getByRole('button', { name: /55\.1 USDC を支払う/ }),
    );

    expect(mutate).toHaveBeenCalledOnce();
    const call = mutate.mock.calls[0][0];
    // total 55 USDC, fee=0 → merchant = 55 満額。gas (0.1) を回収: networkFeeEquivalent=会計記録、
    // gasReimbursement=useBatchPayment が実 on-chain で feeReceiver へ加算送金する額。
    expect(call.merchantAmount).toBe(55_000_000n);
    expect(call.feeAmount).toBe(0n);
    expect(call.networkFeeEquivalent).toBe(100_000n);
    expect(call.gasReimbursement).toBe(100_000n);
  });

  it('Pimlico receipt unknown → Pay を封鎖し同じ userOpHash だけ再照会する', async () => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    setBatchPayment('unknown');
    render(<CheckoutForm params={USDC_PARAMS} />);

    expect(await screen.findByText('送信結果を確認中')).toBeInTheDocument();
    expect(screen.getByText(`0x${'c'.repeat(64)}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /送信中/ })).toBeDisabled();

    await user.click(
      screen.getByRole('button', { name: '同じ送信内容を再確認' }),
    );
    expect(gaslessRetryReceipt).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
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
      params: CheckoutParams = USDC_PARAMS,
    ) {
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 100_000n);
      setBatchPayment(state, undefined, { pendingStoreUnavailable });
      render(<CheckoutForm params={params} />);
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
      renderGasless('unknown', true, { ...USDC_PARAMS, mode: 'standard' });

      expect(await screen.findByText('送信結果を確認中')).toBeInTheDocument();
      expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
      expect(screen.queryByText(RESEND_BODY)).not.toBeInTheDocument();
    });
  });

  it('@handle モバイル注文は最新 admission の拒否時に wallet 署名へ進まない', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ ok: false, error: 'pickup_slots_unavailable' }),
        {
          status: 409,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          storeHandle: 'coffee_shop',
          feeKind: 'preorder',
          pickupAt: 1_800_000_000_000,
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /を支払う/ }));

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1].body))).toEqual({
      handle: 'coffee_shop',
      merchant: MERCHANT,
      mode: 'preorder',
      pickupAt: 1_800_000_000_000,
      // 明細 (店舗の値引きの照合に使う・plans/discount-common.md)。
      items: USDC_PARAMS.items.map(({ name, qty, price }) => ({ name, qty, price })),
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(
      await screen.findByText('ただいま注文を受け付けていません'),
    ).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('@handle モバイル注文は admission の 200 ok 後だけ payment mutation を開始する', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          storeHandle: 'coffee_shop',
          feeKind: 'preorder',
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /を支払う/ }));

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(mutate).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('A4: URL の feePayer を admission body に載せる (負担者ドリフトを署名前に検出)', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          storeHandle: 'coffee_shop',
          feeKind: 'preorder',
          feePayer: 'customer',
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /を支払う/ }));

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1].body))).toEqual({
      handle: 'coffee_shop',
      merchant: MERCHANT,
      mode: 'preorder',
      feePayer: 'customer',
      items: USDC_PARAMS.items.map(({ name, qty, price }) => ({ name, qty, price })),
    });
    vi.unstubAllGlobals();
  });

  it('店舗の値引き: URL の値引きを明細と一緒に admission body に載せる (公開設定と署名前に照合)', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{ ...USDC_PARAMS, storeHandle: 'coffee_shop', feeKind: 'storefront', discount: '5.5' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /を支払う/ }));

    expect(JSON.parse(String(fetchSpy.mock.calls[0][1].body))).toEqual({
      handle: 'coffee_shop',
      merchant: MERCHANT,
      mode: 'storefront',
      items: USDC_PARAMS.items.map(({ name, qty, price }) => ({ name, qty, price })),
      discount: '5.5',
    });
    vi.unstubAllGlobals();
  });

  it('ERC20 mode (USDC mainnet 相当): feeAmount に gas を含めない', async () => {
    vi.mocked(resolvePaymasterMode).mockImplementation((dep) =>
      dep.symbol === 'usdc' ? 'erc20' : 'sponsorship',
    );
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={USDC_PARAMS} />);

    await user.click(
      screen.getByRole('button', { name: /55\.1 USDC を支払う/ }),
    );

    const call = mutate.mock.calls[0][0];
    expect(call.merchantAmount).toBe(55_000_000n);
    // fee=0。erc20 paymaster は gas を顧客から直接徴収するので feeAmount=0。
    expect(call.feeAmount).toBe(0n);
  });

  it('gas=merchant: customer は subtotal だけ払い、gas は merchant から控除', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm params={{ ...USDC_PARAMS, gas: 'merchant' }} />,
    );
    // customer = subtotal = 55 USDC (gas は乗らない)
    expect(
      screen.getByRole('button', { name: /^55 USDC を支払う$/ }),
    ).toBeEnabled();
  });

  it('gas=merchant で amount < gas の merchant underflow → 送信 block + エラー文言', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(1_000_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    // 1% プロポーショナル単独では fee = amount × 1% ≤ amount のため必ず
    // merchant > 0 (underflow 不発火)。gas=merchant モードで amount (0.04)
    // < gas (0.1) のとき merchant = 0 になる。
    render(
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          gas: 'merchant',
          items: [{ name: 'Cheap', qty: 1, price: '0.04' }],
        }}
      />,
    );
    // fee=0 なので underflow は gas が原因 → メッセージは「gas を引くと店主受取が 0」
    expect(screen.getByText(/店主受取が 0/)).toBeInTheDocument();
  });
});

describe('CheckoutForm — 成功時の挙動', () => {
  it('成功 panel に txHash / userOpHash / orderId 表示', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setBatchPayment('success');
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(screen.getByText(/お支払いが完了しました/)).toBeInTheDocument();
    expect(screen.getByText(`0x${'a'.repeat(64)}`)).toBeInTheDocument();
    // この test の対象は ResultRow の txHash 表示 (受領控えの全文表示と併せ複数箇所に出る)。
    // 受領控えの埋め込み自体は次の専用 test で実検証する。
    expect(screen.getAllByText(`0x${'b'.repeat(64)}`).length).toBeGreaterThan(0);
    // orderId
    expect(screen.getByText('ord-42')).toBeInTheDocument();
  });

  it('orderId あり・receiptNo なしの checkout 成功 → 控えからスタッフ呼び出しボタンまで到達', async () => {
    window.localStorage.clear();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setBatchPayment('success');
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={USDC_PARAMS} />);
    // (a) 控えが保存される (sourceRoute=/checkout・明細あり)。
    const receipts = loadPayerReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].sourceRoute).toBe('/checkout');
    expect(receipts[0].receiptId).toBe(`0x${'b'.repeat(64)}`); // = txHash
    expect(receipts[0].orderId).toBe('ord-42');
    expect(receipts[0].receiptNo).toBeUndefined();
    expect(receipts[0].lineItems?.map((li) => li.name)).toEqual(['Tシャツ', 'マグ']);
    // (b) 完了画面に控え詳細 (PayerReceiptDetail) + 明細 + /scan 導線が描画される (控えの部品は遅延の読み込み)。
    expect(await screen.findByText('OpenPay 電子レシート')).toBeInTheDocument();
    expect(screen.getByText(/\/scan で支払い履歴/).closest('a')).toHaveAttribute(
      'href',
      '/scan',
    );
    // 手書き控えではなく CheckoutForm → usePaymentHistory の実生成データで gating を通す。
    render(<MobileOrderCallButton handle="coffee" table="12" merchant={MERCHANT} />);
    expect(screen.getByRole('button', { name: '🔔 スタッフを呼ぶ' })).toBeInTheDocument();
  });

  it('success_url 指定時: 「今すぐ確認ページへ」ボタンが表示される', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setBatchPayment('success');
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{ ...USDC_PARAMS, successUrl: 'https://shop.example.com/thanks' }}
      />,
    );
    expect(
      screen.getByRole('button', { name: /今すぐ確認ページへ/ }),
    ).toBeInTheDocument();
  });

  it('success_url 未指定時: ホームに戻るボタン', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setBatchPayment('success');
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={{ ...USDC_PARAMS, successUrl: undefined }} />);
    expect(
      screen.getByRole('button', { name: /OpenPay ホームへ戻る/ }),
    ).toBeInTheDocument();
  });

  it('success_url 指定 + 「今すぐ」クリック → window.location.assign に query 付き URL', async () => {
    const user = userEvent.setup();
    const assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setBatchPayment('success');
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{ ...USDC_PARAMS, successUrl: 'https://shop.example.com/thanks' }}
      />,
    );
    await user.click(
      screen.getByRole('button', { name: /今すぐ確認ページへ/ }),
    );
    expect(assignSpy).toHaveBeenCalledOnce();
    const url = new URL(assignSpy.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe(
      'https://shop.example.com/thanks',
    );
    expect(url.searchParams.get('tx_hash')).toBe(`0x${'b'.repeat(64)}`);
    expect(url.searchParams.get('user_op_hash')).toBe(`0x${'a'.repeat(64)}`);
    expect(url.searchParams.get('order_id')).toBe('ord-42');
    expect(url.searchParams.get('chain')).toBe('base');
    expect(url.searchParams.get('token')).toBe('usdc');
  });

  it('同一 origin の受注 notify 指定 → POST が発火 (items・customerEmail は不在)', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          // customerEmail を URL に持つ状態でも payload には載らないことを確認する。
          customerEmail: 'alice@example.com',
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );
    const { rerender } = render(makeUi());
    // submit を経て snapshot を固定 → 成功描画で受注 notify 発火。
    await submitGaslessThenSucceed(user, rerender, makeUi);

    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toBe(`${window.location.origin}/api/order/notify?h=alice`);
    expect(opts.method).toBe('POST');
    const payload = JSON.parse(opts.body);
    expect(payload.type).toBe('openpay.checkout.success');
    expect(payload.merchant).toBe(MERCHANT);
    expect(payload.token).toBe('usdc');
    expect(payload.chain).toBe('base');
    expect(payload.items).toEqual(USDC_PARAMS.items);
    // 値引きの無い会計の payload に discount は出ない (追加のみ・従来の形のまま)。
    expect('discount' in payload).toBe(false);
    expect(payload.orderId).toBe('ord-42');
    expect(payload.txHash).toBe(`0x${'b'.repeat(64)}`);
    // URL 仕様で customerEmail は prefill 専用・クライアントから送信しない → payload に不在。
    expect('customerEmail' in payload).toBe(false);
    // お渡し準備完了 flag OFF (既定) → statusToken は payload に不在 (完全 inert)。
    expect('statusToken' in payload).toBe(false);
    vi.unstubAllGlobals();
  });

  // 第 10 回レビュー A-1: 「同じ送信内容を再確認」は保存した Pimlico の intent の params で確定するので、確定したのが
  // この画面から最後に送った支払いと別の intent (useBatchPayment の settledOtherIntent) なら、今の注文の受注通知・
  // 完了画面・「このタブで払った記録」(お店に知らせる) に流さない (復元した支払いと同じ扱い)。
  it.each([
    { settledOtherIntent: false, attributed: true },
    { settledOtherIntent: true, attributed: false },
  ])(
    'gasless: 確定した intent が画面の最後の送信と別 ($settledOtherIntent) なら、今の注文の受注通知・完了・払った記録にしない',
    async ({ settledOtherIntent, attributed }) => {
      const user = userEvent.setup();
      window.sessionStorage.clear();
      const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
      vi.stubGlobal('fetch', fetchSpy);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 100_000n);
      const makeUi = () => (
        <CheckoutForm
          params={{ ...USDC_PARAMS, webhook: `${window.location.origin}/api/order/notify?h=alice` }}
        />
      );
      const { rerender } = render(makeUi());
      await user.click(screen.getByRole('button', { name: /を支払う/ }));
      expect(mutate).toHaveBeenCalledOnce();
      setBatchPayment('success', undefined, { settledOtherIntent });
      rerender(makeUi());

      // 完了の欄の hash はどちらも出る。
      expect((await screen.findAllByText(`0x${'b'.repeat(64)}`)).length).toBeGreaterThan(0);
      // 保存した params (variables) の無い確定は比べられない = 題は今までどおり (第 10 回レビュー H-S)。
      expect(screen.getAllByText(DONE_TITLE).length).toBeGreaterThan(0);
      expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
      const paidRecords = () =>
        Array.from({ length: window.sessionStorage.length }, (_, i) => window.sessionStorage.key(i))
          .filter((key) => key?.startsWith('openpay:order-paid:v1:'));
      const truncated = new RegExp(`0xbbbbbbbb…${'b'.repeat(6)}`);
      if (attributed) {
        await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
        await waitFor(() => expect(paidRecords()).toHaveLength(1));
        expect(await screen.findByText(truncated)).toBeInTheDocument();
      } else {
        // overlay は遅延ロード・通知と記録は effect なので、出ない側も待ってから確かめる。
        await expect(screen.findByText(truncated, {}, { timeout: 300 })).rejects.toThrow();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(paidRecords()).toHaveLength(0);
      }
      vi.unstubAllGlobals();
    },
  );

  // 第 10 回レビュー A-1 (Codex 第 2 回 MUST 2): 別の intent の確定は、その intent 自体の受取先・金額 (recoveredIntent) だけで
  // 履歴・支払い者の控え (端末の localStorage) に書き、今の注文 (番号・明細・店名) を付けない。サーバーへ送るもの (受注通知 =
  // /api/order/notify) と success_url への移動・「このタブで払った記録」は、今の注文の完了としては出さない。
  it('gasless: 別の intent の確定 (recoveredIntent あり) → 履歴・控えは intent の受取先・金額だけ。受注通知・success_url・払った記録は出さない', async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    window.sessionStorage.clear();
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          storeName: 'Shop B',
          successUrl: 'https://shop.example.com/thanks',
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    expect(mutate).toHaveBeenCalledOnce();
    // 実際に確定したのは、前に結果が分からなかった店 A への 10 USDC (保存した intent の params)。
    // 店 A の受取先 = 払った人 (自分宛て)。履歴の行を書くかは intent の受取先で決まる (今の画面の受取先 MERCHANT ではない)。
    const intentA = {
      tokenAddress: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address,
      merchant: CUSTOMER,
      merchantAmount: 10_000_000n,
      feeReceiver: '0xfee0fee0fee0fee0fee0fee0fee0fee0fee0fee0' as Address,
      feeAmount: 0n,
    };
    setBatchPayment('success', undefined, {
      settledOtherIntent: true,
      recoveredIntent: intentA,
      variables: intentA,
    });
    rerender(makeUi());

    // 画面には hash が出る (利用者が自分で確かめられる)。
    expect((await screen.findAllByText(`0x${'b'.repeat(64)}`)).length).toBeGreaterThan(0);
    // 別の店への支払いの確定 = この会計の支払いでないと証明できる → 題と本文を差し替え、お礼を出さない (第 10 回レビュー H-S)。
    expect(screen.getByText(FOREIGN_TITLE)).toBeInTheDocument();
    expect(screen.getByText(FOREIGN_BODY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '読み込み直す' })).toBeInTheDocument();
    expect(screen.queryByText(DONE_TITLE)).toBeNull();
    expect(screen.queryByText(DONE_THANKS)).toBeNull();
    await waitFor(() => expect(loadHistory()).toHaveLength(1));
    const [history] = loadHistory();
    expect(history.merchant).toBe(intentA.merchant);
    expect(history.merchantAmount).toBe('10000000');
    expect(history.storeName).toBe('');
    expect(history.lineItems ?? null).toBeNull();
    expect(history.productName ?? null).toBeNull();
    const [receipt] = loadPayerReceipts();
    expect(receipt.merchantAddress).toBe(intentA.merchant);
    expect(receipt.orderId).toBeUndefined();
    expect(receipt.merchantName).toBeUndefined();
    expect((receipt.lineItems ?? []).map((item) => item.name)).not.toContain('Tシャツ');

    // 今の注文の完了として扱わない: success_url の案内は出さず、受注通知も払った記録も無い (effect を待ってから確かめる)。
    expect(screen.queryByRole('button', { name: /今すぐ確認ページへ/ })).toBeNull();
    expect(screen.getByRole('button', { name: /OpenPay ホームへ戻る/ })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchSpy).not.toHaveBeenCalled();
    const paidRecords = Array.from({ length: window.sessionStorage.length }, (_, i) =>
      window.sessionStorage.key(i),
    ).filter((key) => key?.startsWith('openpay:order-paid:v1:'));
    expect(paidRecords).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('レジの値引き: 受注 notify payload に discount を足す (items の合計 − discount = amount)', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{ ...USDC_PARAMS, orderId: undefined, discount: '5', webhook: `${window.location.origin}/api/order/notify?h=alice` }}
      />
    );
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const payload = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(payload.discount).toBe('5');
    expect(payload.items).toEqual(USDC_PARAMS.items);
    expect(Number(payload.amount)).toBe(
      USDC_PARAMS.items.reduce((a, it) => a + Number(it.price) * it.qty, 0) - 5,
    );
    vi.unstubAllGlobals();
  });

  it('注文メモ不在時は notify webhook payload が byte-for-byte 既存値のまま', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());

    const expectedPayload = [
      '{"type":"openpay.checkout.success","mode":"gasless",',
      '"merchant":"0x2222222222222222222222222222222222222222",',
      '"from":"0x9999999999999999999999999999999999999999",',
      '"token":"usdc","chain":"base","chainId":84532,"amount":"55",',
      '"items":[{"name":"Tシャツ","qty":1,"price":"25.00"},',
      '{"name":"マグ","qty":2,"price":"15.00"}],',
      '"merchantAmount":"55000000","feeAmount":"0","customerPays":"55100000",',
      '"orderId":"ord-42","description":"Summer sale",',
      '"txHash":"0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",',
      '"userOpHash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",',
      '"blockNumber":"99","ts":1700000000000}',
    ].join('');
    expect(fetchSpy.mock.calls[0][1].body).toBe(expectedPayload);
    nowSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('注文メモあり時は同一 origin notify payload に含め、送信後 sessionStorage から削除', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    window.sessionStorage.setItem('openpay:order-memo:ord-42', '卵なし');
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());

    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).customerMemo).toBe('卵なし');
    expect(window.sessionStorage.getItem('openpay:order-memo:ord-42')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('第三者 webhook (退役・R1) へは送らず、sessionStorage の注文メモも削除しない', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchSpy);
    window.sessionStorage.setItem('openpay:order-memo:ord-42', '卵なし');
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{ ...USDC_PARAMS, webhook: 'https://shop.example.com/hook' }}
      />
    );
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);
    expect(await screen.findByText(/お支払いが完了しました/)).toBeInTheDocument();
    await act(async () => Promise.resolve());

    expect(externalFetchUrls(fetchSpy)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('openpay:order-memo:ord-42')).toBe('卵なし');
    vi.unstubAllGlobals();
  });

  it('お渡し準備完了通知 ON → payload に statusToken 同梱 + 完了画面に「注文状況を見る」リンク', async () => {
    feeFlags.enableOrderPickup = true;
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    // webhook が同一 origin の OpenPay 受注 notify (= モバイル注文) のときだけ statusToken を生成 (Codex)。
    // MobileOrderView と同様 window.location.origin 由来 (テスト環境の origin) で組み立てる。
    const makeUi = () => (
      <CheckoutForm
        params={{ ...USDC_PARAMS, webhook: `${window.location.origin}/api/order/notify?h=alice` }}
      />
    );
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);

    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const payload = JSON.parse(fetchSpy.mock.calls[0][1].body);
    // payload に 43字 base64url の statusToken が同梱される (notify がポインタ保存に使う)。
    expect(isOrderTokenLike(payload.statusToken)).toBe(true);
    // 完了画面に「注文状況を見る」リンク。href = /{locale}/order/status?t=<同じ token>。
    const link = screen.getByRole('link', { name: '注文状況を見る' });
    expect(link).toHaveAttribute('href', `/ja/order/status?t=${payload.statusToken}`);
    vi.unstubAllGlobals();
  });

  it('お渡し準備完了 ON + 第三者 webhook (退役) → 送らず statusToken も作らない・リンク無し (Codex #1)', async () => {
    feeFlags.enableOrderPickup = true;
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    // 第三者 webhook (= 通常 checkout)。OpenPay 受注 notify ではないので送らず、statusToken も生成しない。
    const makeUi = () => (
      <CheckoutForm params={{ ...USDC_PARAMS, webhook: 'https://shop.example.com/hook' }} />
    );
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);
    expect(await screen.findByText(/お支払いが完了しました/)).toBeInTheDocument();
    await act(async () => Promise.resolve());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: '注文状況を見る' })).toBeNull();
    vi.unstubAllGlobals();
  });

  it('お渡し準備完了 ON + 別 origin で substring を含む webhook → 送らず statusToken 無し (URL 厳密判定・Codex)', async () => {
    feeFlags.enableOrderPickup = true;
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    // 第三者 origin が path/query に '/api/order/notify' を仕込んでも same-origin でないので
    // 送らず (退役した第三者 webhook)、token も出さない。
    const makeUi = () => (
      <CheckoutForm
        params={{ ...USDC_PARAMS, webhook: 'https://shop.example.com/hook?next=/api/order/notify' }}
      />
    );
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);
    expect(await screen.findByText(/お支払いが完了しました/)).toBeInTheDocument();
    await act(async () => Promise.resolve());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: '注文状況を見る' })).toBeNull();
    vi.unstubAllGlobals();
  });

  it('[regression] 異なる userOpHash (新規送金) では受注 notify が再発火する (ref が永久 lock しない)', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );

    // 1 回目の送信 → 成功 (userOpHash = aaaa...・setBatchPayment('success') の既定 data)。
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const firstPayload = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(firstPayload.userOpHash).toBe(`0x${'a'.repeat(64)}`);

    // 同一 component で 2 回目の送信 (= 新規 mutate)。idle に戻すと支払いボタンが再表示され、
    // click で snapshot が再固定される。異なる userOpHash の成功 → webhook が再発火する。
    const secondHash = `0x${'c'.repeat(64)}`;
    setBatchPayment('idle');
    rerender(makeUi());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    mockHook(useBatchPayment, {
      mutate: vi.fn(),
      isPending: false,
      isSuccess: true,
      isError: false,
      data: {
        userOpHash: secondHash,
        txHash: `0x${'d'.repeat(64)}`,
        blockNumber: 100n,
        success: true,
        actualGasCost: 0n,
        provider: 'pimlico' as const,
      },
      error: null,
    } as Partial<ReturnType<typeof useBatchPayment>>);
    rerender(makeUi());

    // 新しい userOpHash で webhook が再発火する (ref が永久 lock していない)
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const secondPayload = JSON.parse(fetchSpy.mock.calls[1][1].body);
    expect(secondPayload.userOpHash).toBe(secondHash);
    vi.unstubAllGlobals();
  });

  it('[regression] 同一 userOpHash で再 render が起きても受注 notify は 1 回しか POST されない (gasQuote refetch 耐性)', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    // 初回 gasAmount = 100_000n
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );
    const { rerender } = render(makeUi());
    // submit 時点の gas = 100_000n で snapshot を固定 → 成功描画で webhook 発火。
    await submitGaslessThenSucceed(user, rerender, makeUi);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    // gasQuote の refetchInterval を模擬: gasAmount を 200_000n に変えて再 render。
    // breakdown が変わるが webhook は再発火してはならない (同一 userOpHash)。
    setGasQuote('ready', 200_000n);
    rerender(makeUi());
    setGasQuote('ready', 300_000n);
    rerender(makeUi());

    // breakdown が 2 回変わっても webhook fetch は最初の 1 回のみ
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('[regression] 受注 notify payload の amount/customerPays は submit 時点の値 (成功後の gas quote 変動を反映しない)', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    // submit 時点の gasAmount = 100_000n。gas=customer なので customerPays = 55 + 0.1 = 55.1 USDC。
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );
    const { rerender } = render(makeUi());
    await submitGaslessThenSucceed(user, rerender, makeUi);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    // 成功描画後に gas quote が跳ねる (refetch)。live breakdown では customerPays が
    // 55.3 USDC に動くが、webhook は submit snapshot を報告するため変わってはならない。
    setGasQuote('ready', 300_000n);
    rerender(makeUi());

    const payload = JSON.parse(fetchSpy.mock.calls[0][1].body);
    // amount = 税込注文小計 (gas を含まない) = 55 USDC。
    expect(payload.amount).toBe('55');
    // customerPays = submit 時点の 55.1 USDC (= 55_100_000)。live の 55.3 ではない。
    expect(payload.customerPays).toBe('55100000');
    // merchant 着金は満額 55 USDC (customer モードなので gas は merchant 控除に乗らない)。
    expect(payload.merchantAmount).toBe('55000000');
    expect(payload.feeAmount).toBe('0');
    vi.unstubAllGlobals();
  });

  it('[regression] 同一 userOpHash で再 render が起きても redirect カウントダウンは再起動しない', async () => {
    vi.useFakeTimers();
    const assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          successUrl: 'https://shop.example.com/thanks',
        }}
      />
    );
    const { rerender } = render(makeUi());
    // submit を経て成功 → カウントダウン start (snapshot 必須なので click が前提)。
    submitGaslessThenSucceedSync(rerender, makeUi);
    expect(screen.getByText(/3 秒後に確認ページへ移動します/)).toBeInTheDocument();
    // 1 秒進める → 2 秒 (act + 1 tick)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // gasQuote refetch を模擬し再 render — 同一 userOpHash なのでカウントダウンは継続のはず
    setGasQuote('ready', 200_000n);
    rerender(makeUi());

    // 残り 2 秒進めて assign 発火を観測 (もしカウントダウンが 3 にリセットされていたら +1 秒不足で発火しない)
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    }
    expect(assignSpy).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  // 完了の通知 (r10-notify): 待てば通る失敗 (通信の失敗・5xx) は 2 秒後・17 秒後に送り直す。
  // 記録は、最初の失敗が今までと同じ時点・同じ event・同じ欄で 1 件。送り直しを使い切って届かなければ
  // `checkout.webhook.undelivered` が 1 件で、そのときに「自動登録できませんでした」の案内と「注文登録を再試行」が出る。
  async function runNotifyRetriesOut() {
    for (let i = 0; i < 18; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    }
  }
  const warnsOf = (name: string) => loggerWarn.mock.calls.filter(([event]) => event === name);

  it('受注 notify 失敗 (network) → 記録は今までどおりすぐ 1 件 (URL は origin + hash)。2 回送り直しても届かなければ、案内と再試行を出す', async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi
        .fn()
        .mockRejectedValue(new Error('network down'));
      vi.stubGlobal('fetch', fetchSpy);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 100_000n);
      const secret = 'Bearer-checkout-failed-secret';
      const webhook = `${window.location.origin}/api/order/notify?h=alice&token=${secret}`;
      const makeUi = () => (
        <CheckoutForm
          params={{
            ...USDC_PARAMS,
            webhook,
          }}
        />
      );
      const { rerender } = render(makeUi());
      submitGaslessThenSucceedSync(rerender, makeUi);
      // 1 回目の失敗の記録は、送り直しを待たずに出る (今までと同じ event・同じ欄)。案内はまだ出ない。
      await vi.waitFor(() => expect(warnsOf('checkout.webhook.failed')).toHaveLength(1));
      const fields = warnsOf('checkout.webhook.failed')[0][1];
      expect(fields).toEqual({
        error: expect.any(Error),
        webhookOrigin: window.location.origin,
        webhookHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      });
      expect(JSON.stringify(fields)).not.toContain(secret);
      expect(fields).not.toHaveProperty('url');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/再度支払わず/)).toBeNull();

      await runNotifyRetriesOut();
      await vi.waitFor(() => expect(warnsOf('checkout.webhook.undelivered')).toHaveLength(1));
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      const stopped = warnsOf('checkout.webhook.undelivered')[0][1];
      expect(stopped).toEqual({
        error: expect.any(Error),
        attempts: 3,
        noticeShown: true,
        webhookOrigin: window.location.origin,
        webhookHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      });
      expect(JSON.stringify(stopped)).not.toContain(secret);
      // 送り直しの途中の失敗は warn に出さない (最初の 1 件のまま)。
      expect(warnsOf('checkout.webhook.failed')).toHaveLength(1);
      // 完了の欄は残る (支払いは成立済み)。届かなかった案内と再試行が出る。
      expect(screen.getByText(/お支払いが完了しました/)).toBeInTheDocument();
      expect(screen.getByText(/再度支払わず/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '注文登録を再試行' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('受注 notify non-OK (500) → 今までどおり origin + hash のみ記録し query の秘密を残さない。2 回送り直しても届かなければ undelivered を 1 件', async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi.fn(async () => new Response('failed', { status: 500 }));
      vi.stubGlobal('fetch', fetchSpy);
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 100_000n);
      const secret = 'Bearer-checkout-non-ok-secret';
      const webhook = `${window.location.origin}/api/order/notify?h=alice&token=${secret}`;
      const makeUi = () => (
        <CheckoutForm params={{ ...USDC_PARAMS, webhook }} />
      );
      const { rerender } = render(makeUi());
      submitGaslessThenSucceedSync(rerender, makeUi);

      await vi.waitFor(() => expect(warnsOf('checkout.webhook.non_ok')).toHaveLength(1));
      const fields = warnsOf('checkout.webhook.non_ok')[0][1];
      // 今までと同じ欄 (足していない)。
      expect(fields).toEqual({
        status: 500,
        statusText: '',
        webhookOrigin: window.location.origin,
        webhookHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      });
      expect(JSON.stringify(fields)).not.toContain(secret);
      expect(fields).not.toHaveProperty('url');

      await runNotifyRetriesOut();
      await vi.waitFor(() => expect(warnsOf('checkout.webhook.undelivered')).toHaveLength(1));
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      const stopped = warnsOf('checkout.webhook.undelivered')[0][1];
      // 本文が JSON でない応答からは、server の error の語を載せない。
      expect(stopped).toEqual({
        status: 500,
        attempts: 3,
        noticeShown: true,
        webhookOrigin: window.location.origin,
        webhookHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      });
      expect(JSON.stringify(stopped)).not.toContain(secret);
      expect(warnsOf('checkout.webhook.non_ok')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('cancel_url 指定 → 「中止して戻る」リンクを描画', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          cancelUrl: 'https://shop.example.com/cart',
        }}
      />,
    );
    const link = screen.getByRole('link', { name: /注文を中止して戻る/ });
    expect(link).toHaveAttribute('href', 'https://shop.example.com/cart');
  });

  it('cancel_url なし → リンクは描画しない', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={{ ...USDC_PARAMS, cancelUrl: undefined }} />);
    expect(screen.queryByText(/注文を中止して戻る/)).toBeNull();
  });

  it('customer_email 指定 → ヒント表示', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{ ...USDC_PARAMS, customerEmail: 'alice@example.com' }}
      />,
    );
    expect(screen.getByText(/alice@example.com/)).toBeInTheDocument();
  });
});

describe('CheckoutForm — チェーン切替 状態 + isSwitching', () => {
  it('isSwitching=true の間は「チェーン切替中…」表示でボタン disabled', () => {
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(0n);
    setSmartAccount(false);
    mockHook(useSwitchChain, {
      switchChain: vi.fn(),
      isPending: true,
    });
    render(<CheckoutForm params={USDC_PARAMS} />);
    const btn = screen.getByRole('button', { name: /チェーン切替中…/ });
    expect(btn).toBeDisabled();
  });

  it('switch ボタン click で switchChain({ chainId: requiredChain.id }) が呼ばれる', async () => {
    const user = userEvent.setup();
    const switchChain = vi.fn();
    mockHook(useSwitchChain, { switchChain, isPending: false });
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(0n);
    setSmartAccount(false);
    render(<CheckoutForm params={USDC_PARAMS} />);
    await user.click(screen.getByRole('button', { name: /へ切り替え/ }));
    expect(switchChain).toHaveBeenCalledWith({ chainId: baseSepolia.id });
  });
});

describe('CheckoutForm — 自動 redirect カウントダウン (fake timers)', () => {
  let assignSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });
  });

  it('成功 → 3 秒タイマーで countdown → 0 で window.location.assign 発火', async () => {
    vi.useFakeTimers();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          successUrl: 'https://shop.example.com/thanks',
        }}
      />
    );
    const { rerender } = render(makeUi());
    // submit を経て成功 → カウントダウン start (snapshot 必須)。
    submitGaslessThenSucceedSync(rerender, makeUi);
    // 成功 panel が出ている (success_url 指定あり → カウントダウン start)
    expect(screen.getByText(/お支払いが完了しました/)).toBeInTheDocument();
    expect(screen.getByText(/3 秒後に確認ページへ移動します/)).toBeInTheDocument();

    // タイマーを 1 秒ずつ刻んで進める。各 tick で setRedirectIn が状態更新 →
    // 再 render → 次の setTimeout がスケジュールされる連鎖を実行する。
    // 一括で 4 秒進めると React の state 更新と timer の interleaving が
    // バンドラ依存になるため、明示的に 1 秒刻みで act + 進める。
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    }

    expect(assignSpy).toHaveBeenCalledOnce();
    const url = new URL(assignSpy.mock.calls[0][0]);
    expect(url.searchParams.get('tx_hash')).toBe(`0x${'b'.repeat(64)}`);
    vi.useRealTimers();
  });

  it('success_url 未指定時はカウントダウン state が走らない (タイマーが空回りしない)', async () => {
    vi.useFakeTimers();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setBatchPayment('success');
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm params={{ ...USDC_PARAMS, successUrl: undefined }} />,
    );
    // カウントダウンメッセージは出ない
    expect(screen.queryByText(/秒後に確認ページへ移動します/)).toBeNull();
    // タイマー進めても assign は呼ばれない
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(assignSpy).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('成功前 (gasless.data なし) はカウントダウン未起動', async () => {
    vi.useFakeTimers();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setBatchPayment('idle'); // 未送信
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          successUrl: 'https://shop.example.com/thanks',
        }}
      />,
    );
    expect(screen.queryByText(/秒後に確認ページへ移動します/)).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(assignSpy).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('CheckoutForm — エラー表示', () => {
  it('GasCongestedError → i18n された案内文', async () => {
    const { GasCongestedError } = await import('@/lib/gasCeiling');
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    mockHook(useBatchPayment, {
      mutate: vi.fn(),
      isPending: false,
      isSuccess: false,
      isError: true,
      data: undefined,
      error: new GasCongestedError(baseSepolia.id, 1n, 5n),
    } as Partial<ReturnType<typeof useBatchPayment>>);
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(screen.getByText(/ネットワークが混雑/)).toBeInTheDocument();
    expect(screen.queryByText(/gas_congested/)).toBeNull();
  });

  // 第 10 回レビュー PR-39c: Circle の経路 (USDC ガスレス) の error は、message (日本語の固定文) をそのまま出さず、
  // error の場面の符号 (circleCode) から locale の文 (messages の CircleErrors) を出す。
  describe('Circle の経路の error の案内 (CircleErrors)', () => {
    function renderWithGaslessError(error: Error, locale: 'ja' | 'en' = 'ja') {
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setSmartAccount(true);
      setGasQuote('ready', 100_000n);
      mockHook(useBatchPayment, {
        mutate: vi.fn(),
        isPending: false,
        isSuccess: false,
        isError: true,
        data: undefined,
        error,
      } as Partial<ReturnType<typeof useBatchPayment>>);
      render(<CheckoutForm params={USDC_PARAMS} />, { locale });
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

    it('知らない符号・符号の無い error は、今までどおり message をそのまま出す', () => {
      renderWithGaslessError(codedError('something_else'));
      expect(screen.getByText(new RegExp(RAW_ERROR_MESSAGE))).toBeInTheDocument();
    });
  });

  it('gasQuote.error → friendly メッセージ + ボタン disabled', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('error');
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(
      screen.getByText(/ガス代見積の取得に失敗しました/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /ガス代見積取得中/ }),
    ).toBeDisabled();
  });

  it('useSmartAccount.error → メッセージそのまま (技術詳細だが UI 上にも出す)', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(false, new Error('SA init failed'));
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(screen.getByText('SA init failed')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// 通常決済（ガス代は自分で負担） / mode=standard の統合テスト
// ---------------------------------------------------------------------------

const STANDARD_USDC_PARAMS: CheckoutParams = {
  ...USDC_PARAMS,
  mode: 'standard',
};

describe('CheckoutForm — mode=standard 統合', () => {
  it('明細: mode=standard では gas 見積行が「ウォレットで支払い」になり、SA 初期化は走らない', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    render(<CheckoutForm params={STANDARD_USDC_PARAMS} />);
    expect(screen.getByText(/ウォレットで支払い/)).toBeInTheDocument();
    // 「通常決済（ガス代は自分で負担）」バッジ + standardHint で複数箇所
    expect(
      screen.getAllByText(/通常決済（ガス代は自分で負担）/).length,
    ).toBeGreaterThanOrEqual(1);
    // useSmartAccount は enabled=false で呼ばれる
    expect(useSmartAccount).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'usdc' }),
      false,
    );
  });

  it('mode=standard で 「支払う」 クリック → standardMutate に正しい引数が渡る (fee=0)', async () => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(false);
    render(<CheckoutForm params={STANDARD_USDC_PARAMS} />);
    // USDC_PARAMS の items は subtotal 55 USDC (25 + 15*2)
    await user.click(screen.getByRole('button', { name: /55 USDC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    const call = standardMutate.mock.calls[0][0];
    // fee=0 → merchant = 55 満額
    expect(call.feeAmount).toBe(0n);
    expect(call.merchantAmount).toBe(55_000_000n);
    expect(call.chainId).toBe(baseSepolia.id);
  });

  it('mode=standard 成功時の受注 notify payload に mode/merchantTxHash/feeTxHash が含まれる (customerEmail は不在)', async () => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(notifyDelivered);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...STANDARD_USDC_PARAMS,
          customerEmail: 'alice@example.com',
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );
    const { rerender } = render(makeUi());
    // submit を経て snapshot を固定 → 成功描画で受注 notify 発火。
    await submitStandardThenSucceed(user, rerender, makeUi);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(`${window.location.origin}/api/order/notify?h=alice`);
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.type).toBe('openpay.checkout.success');
    expect(body.mode).toBe('standard');
    expect(body.merchantTxHash).toBe(`0x${'c'.repeat(64)}`);
    expect(body.feeTxHash).toBe(`0x${'d'.repeat(64)}`);
    // gasless の userOpHash は出ない (mode=standard の payload では別 schema)
    expect(body.userOpHash).toBeUndefined();
    expect(body.txHash).toBeUndefined();
    // amount = 税込注文小計 (55 USDC)・merchant 着金は満額 (fee=0)。submit snapshot 由来。
    expect(body.amount).toBe('55');
    expect(body.merchantAmount).toBe('55000000');
    expect(body.feeAmount).toBe('0');
    // customerEmail は payload に載らない (URL 仕様: prefill 専用)。
    expect('customerEmail' in body).toBe(false);
    fetchSpy.mockRestore();
  });

  it('mode=standard 成功時の受注 notify が同一 merchantTxHash で再 render しても 1 回しか発火しない (dedup)', async () => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(notifyDelivered);
    const makeUi = () => (
      <CheckoutForm
        params={{
          ...STANDARD_USDC_PARAMS,
          webhook: `${window.location.origin}/api/order/notify?h=alice`,
        }}
      />
    );
    const { rerender } = render(makeUi());
    await submitStandardThenSucceed(user, rerender, makeUi);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    // 連続 rerender しても dedup されて発火されない
    rerender(makeUi());
    rerender(makeUi());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('mode=standard 成功 + success_url → 「今すぐ確認ページへ」 click で query に tx_hash/fee_tx_hash/mode=standard 付与', async () => {
    const user = userEvent.setup();
    const assignSpy = vi
      .spyOn(window.location, 'assign')
      .mockImplementation(() => {});
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setStandardPayment('success');
    render(
      <CheckoutForm
        params={{
          ...STANDARD_USDC_PARAMS,
          successUrl: 'https://shop.example.com/thanks',
        }}
      />,
    );
    await user.click(screen.getByRole('button', { name: /今すぐ確認ページへ/ }));
    expect(assignSpy).toHaveBeenCalledOnce();
    const url = new URL(assignSpy.mock.calls[0][0] as string);
    expect(url.searchParams.get('tx_hash')).toBe(`0x${'c'.repeat(64)}`);
    expect(url.searchParams.get('fee_tx_hash')).toBe(`0x${'d'.repeat(64)}`);
    expect(url.searchParams.get('mode')).toBe('standard');
    expect(url.searchParams.get('block')).toBe('123');
    expect(url.searchParams.get('order_id')).toBe('ord-42');
    // gasless の user_op_hash は付かない
    expect(url.searchParams.get('user_op_hash')).toBeNull();
    assignSpy.mockRestore();
  });

  it('mode=standard 成功 (fee=0): query に fee_tx_hash が含まれない', async () => {
    const user = userEvent.setup();
    const assignSpy = vi
      .spyOn(window.location, 'assign')
      .mockImplementation(() => {});
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setStandardPayment('success-no-fee');
    render(
      <CheckoutForm
        params={{
          ...STANDARD_USDC_PARAMS,
          successUrl: 'https://shop.example.com/thanks',
        }}
      />,
    );
    await user.click(screen.getByRole('button', { name: /今すぐ確認ページへ/ }));
    const url = new URL(assignSpy.mock.calls[0][0] as string);
    expect(url.searchParams.get('tx_hash')).toBe(`0x${'c'.repeat(64)}`);
    expect(url.searchParams.get('fee_tx_hash')).toBeNull();
    assignSpy.mockRestore();
  });

  it('mode=standard fee-error: 「OpenPay 利用手数料の送信に失敗」+ retry ボタン → retryFee 発火', async () => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setStandardPayment('fee-error');
    render(<CheckoutForm params={STANDARD_USDC_PARAMS} />);
    expect(
      screen.getByText(/OpenPay 利用手数料の送信に失敗/),
    ).toBeInTheDocument();
    const preload = vi.spyOn(PaymentStatusPanel, 'preload');
    await user.click(
      screen.getByRole('button', { name: /手数料の送信を再試行/ }),
    );
    expect(standardRetryFee).toHaveBeenCalledOnce();
    expect(preload).toHaveBeenCalledOnce();
  });

  it.each(['merchant-unknown', 'fee-unknown'] as const)(
    'mode=standard %s: 送信結果の中間表示 + settledNoRetry で main Pay を封鎖し、receipt 再照会のみ許可',
    async (phase) => {
      const user = userEvent.setup();
      setAccount({ connected: true, chainId: baseSepolia.id });
      setBalance(200_000_000n);
      setStandardPayment(phase);
      render(<CheckoutForm params={STANDARD_USDC_PARAMS} />);

      expect(screen.getByText('送信結果を確認中')).toBeInTheDocument();
      expect(screen.getByText(/receipt を取得できず/)).toBeInTheDocument();
      expect(screen.queryByText('receipt rpc failed')).toBeNull();
      const payBtn = screen.getByRole('button', { name: /55 USDC を支払う/ });
      expect(payBtn).toBeDisabled();
      await user.click(payBtn);
      expect(standardMutate).not.toHaveBeenCalled();

      expect(
        screen.queryByRole('button', { name: /手数料の送信を再試行/ }),
      ).toBeNull();
      await user.click(screen.getByRole('button', { name: /receipt を再照会/ }));
      expect(standardRetryReceipt).toHaveBeenCalledOnce();
      expect(standardRetryFee).not.toHaveBeenCalled();
    },
  );

  it('reload で復元した standard intent は元 checkout が gasless でも standard receipt 照会へ固定する', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setStandardPayment('merchant-unknown');

    render(<CheckoutForm params={USDC_PARAMS} />);

    expect(screen.getByText('送信結果を確認中')).toBeInTheDocument();
    expect(useSmartAccount).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'usdc' }),
      false,
    );
    expect(
      screen.getByRole('button', { name: /55 USDC を支払う/ }),
    ).toBeDisabled();
  });

  it.each([
    ['merchant-sending' as const, /店舗送金を承認してください/],
    ['merchant-mining' as const, /店舗送金を確定中/],
    ['fee-sending' as const, /手数料の送金を承認してください/],
    ['fee-mining' as const, /手数料の送金を確定中/],
  ])('checkoutPhaseLabel: phase=%s でボタン label が %s', (phase, expected) => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setStandardPayment(phase);
    render(<CheckoutForm params={STANDARD_USDC_PARAMS} />);
    expect(screen.getByRole('button', { name: expected })).toBeDisabled();
  });

  it('mode=standard success-no-fee: ResultPanel に fee Tx Hash 行が出ない', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setStandardPayment('success-no-fee');
    render(<CheckoutForm params={STANDARD_USDC_PARAMS} />);
    expect(screen.getAllByText(`0x${'c'.repeat(64)}`).length).toBeGreaterThan(0);
    expect(screen.queryByText(`0x${'d'.repeat(64)}`)).toBeNull();
    expect(screen.queryByText('手数料 Tx Hash')).toBeNull();
  });

  it('mode=standard SuccessOverlay: merchant tx hash (truncate 形式) を txHash として描画', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setStandardPayment('success');
    render(<CheckoutForm params={STANDARD_USDC_PARAMS} />);
    expect(screen.getAllByText(/決済完了/).length).toBeGreaterThan(0);
    // merchant tx の full hash が inline panel に 1 度出る
    expect(
      screen.getAllByText(`0x${'c'.repeat(64)}`).length,
    ).toBeGreaterThanOrEqual(1);
    // overlay の truncate (先頭 10 + … + 末尾 6) も検出
    expect(
      screen.getByText(/0xcccccccc…cccccc/),
    ).toBeInTheDocument();
  });
});

describe('CheckoutForm — 複数商品の履歴保存 (統合: usePaymentHistory→buildHistoryEntry→LocalStorage)', () => {
  // usePaymentHistory / buildHistoryEntry / appendHistory / loadHistory は実物。決済 hook と
  // wagmi のみ境界で mock し、gasless 成功で売上明細が LocalStorage に保存される実コードパスを検証。
  it('gasless 成功 → lineItems (per-item 税/通貨/管理番号) が履歴に保存される', async () => {
    window.localStorage.clear();
    setAccount({ connected: true, chainId: baseSepolia.id, address: MERCHANT });
    setBalance(200_000_000n);
    setGasQuote('ready');
    setBatchPayment('success');
    const params: CheckoutParams = {
      to: MERCHANT,
      token: 'usdc',
      chain: 'base',
      gas: 'customer',
      items: [
        { name: 'Tシャツ', qty: 1, price: '25', taxRate: 10, taxCategory: 'taxable_10' },
        { name: '寄付', qty: 1, price: '5', taxRate: 0, taxCategory: 'out_of_scope' },
      ],
      receiptNo: 'R-1',
    };
    render(<CheckoutForm params={params} />);

    await waitFor(() => expect(loadHistory().length).toBeGreaterThan(0));
    const e = loadHistory().find((x) => x.txHash === `0x${'b'.repeat(64)}`);
    expect(e).toBeDefined();
    expect(e?.lineItems).toHaveLength(2);

    const shirt = e?.lineItems?.find((l) => l.name === 'Tシャツ');
    expect(shirt).toMatchObject({
      quantity: 1,
      unitPrice: '25',
      currency: 'usdc',
      taxRate: 10,
      taxCategory: 'taxable_10',
    });
    expect(shirt?.taxAmount).toBe('2.27'); // 25 税込@10% (USDC 2桁) 内税

    const donation = e?.lineItems?.find((l) => l.name === '寄付');
    expect(donation).toMatchObject({ taxRate: 0, taxCategory: 'out_of_scope', taxAmount: '0' });

    expect(e?.receiptNo).toBe('R-1');
    expect(e?.productName).toBe('Tシャツ, 寄付'); // 代表名 = 明細名の連結
  });
});

// ---------------------------------------------------------------------------
// JPYC EIP-3009 relay 経路 (/checkout・簡易レジ): resolveJpycGaslessProvider が
// 'eip3009-relay' を返すとき、useBatchPayment (Pimlico) ではなく useJpycEip3009Payment へ。
// ---------------------------------------------------------------------------
describe('CheckoutForm — JPYC EIP-3009 relay 経路', () => {
  const JPYC_TOTAL = 3000n * 10n ** 18n; // 3000 JPYC (18 decimals)

  function setupRelayReady(address: Address = CUSTOMER) {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    // test env では 'polygon' slug は Amoy に解決される (既存 JPYC テストと同じ)。
    setAccount({ connected: true, chainId: polygonAmoy.id, address });
    setBalance(10_000n * 10n ** 18n); // 潤沢な JPYC 残高
  }

  it('flag ON + JPYC + Polygon: submit が relay.mutate を呼び gasless/standard は呼ばない (free)', async () => {
    const user = userEvent.setup();
    setupRelayReady();
    setSmartAccount(false); // SA 未構築でも relay は submit 可能
    render(<CheckoutForm params={JPYC_PARAMS} />);

    // relay 経路では Smart Account / gas quote を skip (enabled=false)。
    expect(useSmartAccount).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'jpyc' }),
      false,
    );
    // free モードの gas 行は「無料」表示。
    expect(screen.getByText('無料 (OpenPay が負担)')).toBeInTheDocument();

    const btn = screen.getByRole('button', { name: /3000 JPYC を支払う/ });
    expect(btn).toBeEnabled();
    await user.click(btn);

    expect(relayMutate).toHaveBeenCalledOnce();
    expect(relayMutate).toHaveBeenCalledWith({
      merchant: MERCHANT,
      value: JPYC_TOTAL,
      gasMode: 'customer',
    });
    expect(mutate).not.toHaveBeenCalled(); // useBatchPayment.mutate (Pimlico)
    expect(standardMutate).not.toHaveBeenCalled();
  });

  it('レジの値引き: 小計 → 値引き の行を出し、relay へ渡す額は値引き後 (3000 − 300 = 2700)', async () => {
    const user = userEvent.setup();
    setupRelayReady();
    setSmartAccount(false);
    render(<CheckoutForm params={{ ...JPYC_PARAMS, discount: '300' }} />);
    expect(screen.getByText('値引き')).toBeInTheDocument();
    expect(screen.getByText(/−300/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /2700 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledWith({ merchant: MERCHANT, value: 2700n * 10n ** 18n, gasMode: 'customer' });
  });

  it('レジの値引き: 成功した支払いの履歴は 支払額 = 値引き後・明細に値引きを固定', () => {
    window.localStorage.clear();
    setupRelayReady(MERCHANT); // 受取先 = 自分 (履歴の行も書く)
    const paid = 2700n * 10n ** 18n;
    setRelayPayment('success', {
      txHash: `0x${'9'.repeat(64)}`,
      variables: { merchant: MERCHANT, value: paid, gasMode: 'customer' },
    });
    render(<CheckoutForm params={{ ...JPYC_PARAMS, discount: '300' }} />);
    const e = loadHistory().find((x) => x.txHash === `0x${'9'.repeat(64)}`);
    expect(e?.saleAmount).toBe(paid.toString());
    expect(e?.lineItems?.[0]).toMatchObject({ amount: '3000', discount: '300' });
    const receipt = loadPayerReceipts()[0];
    expect(receipt).toMatchObject({ subtotalAmount: '3000', discountAmount: '300', totalAmount: '2700' });
  });

  it('relay 成功: txHash パネル + 顧客向け控え埋込 (/checkout) + 履歴保存', async () => {
    window.localStorage.clear();
    setupRelayReady(MERCHANT); // 受取先 = 自分 (履歴の行も書く)
    setRelayPayment('success', {
      txHash: `0x${'e'.repeat(64)}`,
      variables: { merchant: MERCHANT, value: JPYC_TOTAL, gasMode: 'customer' },
    });
    render(<CheckoutForm params={JPYC_PARAMS} />);

    expect(screen.getByText(/お支払いが完了しました/)).toBeInTheDocument();
    // txHash は成功パネル + 控え + overlay の複数箇所に出る。
    expect(screen.getAllByText(`0x${'e'.repeat(64)}`).length).toBeGreaterThan(0);

    // 控えが保存される (sourceRoute=/checkout・receiptId=txHash)。
    const receipts = loadPayerReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].sourceRoute).toBe('/checkout');
    expect(receipts[0].receiptId).toBe(`0x${'e'.repeat(64)}`);
    // 完了画面に控え詳細が埋め込まれる。
    expect(await screen.findByText('OpenPay 電子レシート')).toBeInTheDocument();

    // 履歴: relay は gasless variant・gross=saleAmount=3000・merchant=3000 (free/customer)。
    const e = loadHistory().find((x) => x.txHash === `0x${'e'.repeat(64)}`);
    expect(e).toBeDefined();
    expect(e?.payMode).toBe('gasless');
    // HistoryEntry は atomic 額を decimal 文字列で保持する。
    expect(e?.saleAmount).toBe(JPYC_TOTAL.toString());
    expect(e?.merchantAmount).toBe(JPYC_TOTAL.toString());
    expect(e?.userOpHash).toBeNull();
    expect(e?.blockNumber).toBeNull();
  });

  it('auto recovery→成功で成功描画/控え/履歴を各 1 回だけ確定し、第三者 webhook (退役) へは送らない', async () => {
    window.localStorage.clear();
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchSpy);
    setupRelayReady(MERCHANT); // 受取先 = 自分 (履歴の行も書く)
    const txHash = `0x${'7'.repeat(64)}` as `0x${string}`;
    const variables = {
      merchant: MERCHANT,
      value: JPYC_TOTAL,
      gasMode: 'customer' as const,
    };
    const params = { ...JPYC_PARAMS, webhook: 'https://shop.example/hook' };
    const user = userEvent.setup();
    const rendered = render(<CheckoutForm params={params} />);

    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    setRelayPayment('pending-flow', { recoveryState: 'auto', variables });
    rendered.rerender(<CheckoutForm params={params} />);
    expect(screen.getByText(/支払い結果を確認しています/)).toBeInTheDocument();

    setRelayPayment('success', { txHash, variables });
    rendered.rerender(<CheckoutForm params={params} />);
    const successLogs = () =>
      vi.mocked(logger.info).mock.calls.filter(([event]) => event === 'checkout.success');
    await waitFor(() => expect(successLogs()).toHaveLength(1));
    expect(screen.getByText(/お支払いが完了しました/)).toBeInTheDocument();
    rendered.rerender(<CheckoutForm params={params} />);

    expect(successLogs()).toHaveLength(1);
    expect(externalFetchUrls(fetchSpy)).toEqual([]);
    expect(loadPayerReceipts().filter((r) => r.receiptId === txHash)).toHaveLength(1);
    expect(loadHistory().filter((e) => e.txHash === txHash)).toHaveLength(1);
  });

  it('relay recover (forwarder 設定 + gas=merchant): gas 行に回収額 + 履歴 merchantAmount=value−fee', () => {
    window.localStorage.clear();
    vi.mocked(jpycForwarderFor).mockReturnValue(
      '0x1111111111111111111111111111111111111111',
    );
    setupRelayReady(MERCHANT); // 受取先 = 自分 (履歴の行も書く)
    setRelayPayment('success', {
      txHash: `0x${'e'.repeat(64)}`,
      variables: { merchant: MERCHANT, value: JPYC_TOTAL, gasMode: 'merchant' },
    });
    render(<CheckoutForm params={{ ...JPYC_PARAMS, gas: 'merchant' }} />);

    // recover は固定回収額 (2 JPYC) を gas 行に表示。
    expect(screen.getByText('2 JPYC')).toBeInTheDocument();

    const e = loadHistory().find((x) => x.txHash === `0x${'e'.repeat(64)}`);
    expect(e).toBeDefined();
    // recover + merchant 吸収: merchantAmount = value − fee(2 JPYC)、saleAmount = value。
    // (HistoryEntry は atomic 額を decimal 文字列で保持する。)
    expect(e?.merchantAmount).toBe(((3000n - 2n) * 10n ** 18n).toString());
    expect(e?.saleAmount).toBe(JPYC_TOTAL.toString());
    expect(e?.networkFeeEquivalent).toBe((2n * 10n ** 18n).toString());
  });

  it('relay error code (rate_limited) → friendly i18n 文言に変換 (生コード非表示) + 通常決済へ切替 banner', () => {
    setupRelayReady();
    setRelayPayment('error', { errMsg: 'rate_limited' });
    render(<CheckoutForm params={JPYC_PARAMS} />);
    // friendly 文言は (banner 内に) 1 度だけ出る。生コードは出さない。
    expect(screen.getByText(/短時間に決済が集中/)).toBeInTheDocument();
    expect(screen.queryByText('rate_limited')).toBeNull();
    // B1 graceful degradation: 通常決済へ切り替える banner (title + switch button) が出る。
    expect(
      screen.getByText(/ガスレス決済が一時的に利用できません/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /通常支払い（自分でガスを払う）に切り替える/ }),
    ).toBeInTheDocument();
  });

  // 2026-10-13 本番: ウォレットで署名を拒否しただけで relay の失敗として Sentry に上がり、画面にも
  // 「完了できませんでした」と通常決済への切替が出ていた。取り消しは失敗ではない。
  it('署名を拒否 → 失敗表示・切替 banner・Sentry 送信を出さず、送信前の画面に戻る', () => {
    setupRelayReady();
    setRelayPayment('error', { errMsg: 'User rejected the request.\n\nDetails: User rejected the request.\nVersion: viem@2.56.3' });
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.queryByText(/ガスレス決済が一時的に利用できません/)).toBeNull();
    expect(screen.queryByText(/完了できませんでした/)).toBeNull();
    expect(screen.queryByText(/User rejected/)).toBeNull();
    expect(screen.getByRole('button', { name: /を支払う/ })).toBeEnabled();
    expect(
      vi.mocked(logger.error).mock.calls.filter(([event]) => event === 'checkout.relay.failed'),
    ).toHaveLength(0);
  });

  it('拒否以外の relay 失敗は従来どおり checkout.relay.failed を記録する', () => {
    setupRelayReady();
    setRelayPayment('error', { errMsg: 'boom' });
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(
      vi.mocked(logger.error).mock.calls.filter(([event]) => event === 'checkout.relay.failed'),
    ).toHaveLength(1);
  });

  it('relay error: 切替ボタンを押すと standard モードへ (banner 消滅 + 通常決済バッジ表示)', async () => {
    const user = userEvent.setup();
    setupRelayReady();
    setRelayPayment('error', { errMsg: 'rate_limited' });
    render(<CheckoutForm params={JPYC_PARAMS} />);

    const switchBtn = screen.getByRole('button', {
      name: /通常支払い（自分でガスを払う）に切り替える/,
    });
    await user.click(switchBtn);

    // 切替後は modeOverride='standard' → isStandard。relay banner は消え、通常決済 UI に変わる。
    expect(
      screen.queryByText(/ガスレス決済が一時的に利用できません/),
    ).toBeNull();
    // standard モードのバッジ (header の modeBadgeStandard) が出る。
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
      setupRelayReady();
      setRelayPayment('error', { errMsg });
      render(<CheckoutForm params={JPYC_PARAMS} />);
      // 各 error code の friendly 文言が banner 本文に出る。
      expect(screen.getByText(bodyPattern)).toBeInTheDocument();
      // どの API 失敗でも切替ボタンを出す (SA fallback と同じ「常に切替を提示」方針)。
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
    setupRelayReady();
    setRelayPayment('error', { errMsg: 'intent_storage_unavailable' });
    render(<CheckoutForm params={JPYC_PARAMS} />);

    const message = screen.getByText('この端末では支払い記録を保存できないため、ガスレス決済は使えません (JPYC は動いていません)。ブラウザの設定 (サイトのデータの保存) を確かめるか、別のブラウザでお試しください。');
    // 汎用の error の枠 (見出しの errorTitle つき) に 1 度だけ出る。束縛した注文の案内 (orderBindingStorageUnavailable) は別の code。
    expect(message.closest('.bg-red-50')).not.toBeNull();
    expect(screen.getByText('エラー')).toBeInTheDocument();
    expect(screen.getAllByText(/この端末では支払い記録を保存できないため/)).toHaveLength(1);
    expect(screen.queryByText(/注文の復元情報をこのブラウザに保存できない/)).toBeNull();
    expect(message.textContent).not.toMatch(/通常/);
    // 切り替えの banner (題と切り替えのボタン) は出さない。
    expect(screen.queryByText(/ガスレス決済が一時的に利用できません/)).toBeNull();
    expect(
      screen.queryByRole('button', { name: /通常支払い（自分でガスを払う）に切り替える/ }),
    ).toBeNull();
    expect(screen.queryByText('intent_storage_unavailable')).toBeNull();
    expect(screen.queryByText(/完了できませんでした/)).toBeNull();
  });

  // 第 10 回レビュー H-R・user 裁定 Q8 = A: 束縛した注文の slot を保存できない端末で hook が送らずに止めた
  // (order_binding_storage_unavailable)。Q7-1 と同じ理由で通常決済へ案内しない: 切り替えの banner / ボタンも、汎用の文
  // (「通常モードをご利用ください」を含む) も出さず、専用の黄色の枠だけを出す (文言は今までのまま)。
  it('relay error (order_binding_storage_unavailable): 通常決済への切り替えの banner / ボタンも汎用の文も出さず、黄色の枠だけを出す', () => {
    setupRelayReady();
    setRelayPayment('error', { errMsg: 'order_binding_storage_unavailable' });
    render(<CheckoutForm params={JPYC_PARAMS} />);

    const notice = screen.getByText('注文の復元情報をこのブラウザに保存できないため、支払いを開始できません。ブラウザの保存設定を確認してください。');
    expect(notice.closest('.bg-amber-50')).not.toBeNull();
    expect(screen.getAllByText(/注文の復元情報をこのブラウザに保存できない/)).toHaveLength(1);
    // 切り替えの banner (題と切り替えのボタン) は出さない。
    expect(screen.queryByText(/ガスレス決済が一時的に利用できません/)).toBeNull();
    expect(
      screen.queryByRole('button', { name: /通常支払い（自分でガスを払う）に切り替える/ }),
    ).toBeNull();
    // 汎用の赤い枠 (見出し「エラー」・「…通常モードをご利用ください」) も出さない。
    expect(screen.queryByText('エラー')).toBeNull();
    expect(screen.queryByText(/完了できませんでした/)).toBeNull();
    expect(screen.queryByText(/通常モード/)).toBeNull();
    expect(screen.queryByText('order_binding_storage_unavailable')).toBeNull();
  });

  // 文脈が変わって止めた error (order_binding_mismatch) は保存できない端末の話ではない (次の押下は新しい署名から払える) ので、
  // 今までどおり切り替えの banner を出す (Q8 の対象の外)。
  it('relay error (order_binding_mismatch): 今までどおり切り替えの banner を出す', () => {
    setupRelayReady();
    setRelayPayment('error', { errMsg: 'order_binding_mismatch' });
    render(<CheckoutForm params={JPYC_PARAMS} />);

    expect(screen.getByText(/ガスレス決済が一時的に利用できません/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /通常支払い（自分でガスを払う）に切り替える/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/注文の復元情報をこのブラウザに保存できない/)).toBeNull();
  });

  it('response-unknown → standard fallback 非表示・Pay 封鎖・中間表示', async () => {
    const user = userEvent.setup();
    setupRelayReady();
    setRelayPayment('response-unknown');
    render(<CheckoutForm params={JPYC_PARAMS} />);

    expect(screen.getByText(/送信済みかを判定できません/)).toBeInTheDocument();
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
    setupRelayReady();
    setRelayPayment('error', {
      errMsg: 'relay_not_configured',
      recoveryState: 'exhausted',
    });
    render(<CheckoutForm params={JPYC_PARAMS} />);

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
    setupRelayReady();
    setRelayPayment('ip-rate-limited', { retryAfterSeconds: 45 });
    render(<CheckoutForm params={JPYC_PARAMS} />);

    expect(
      screen.getByText(/45秒ほど待ってから、同じ内容でもう一度/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: /3000 JPYC を支払う/ }),
    ).toBeDisabled();

    await user.click(
      screen.getByRole('button', { name: /同じ内容で再試行/ }),
    );
    expect(relayRetryRelay).toHaveBeenCalledOnce();
    expect(relayMutate).not.toHaveBeenCalled();
    expect(screen.queryByText('エラー')).toBeNull();
  });

  // --- B1 Layer B: relayer preflight degraded (署名前の先回り banner) ---
  it('preflight degraded + error なし + 未 submit → preflight 文言 + 通常決済へ切替 banner', () => {
    setupRelayReady();
    vi.mocked(useRelayHealth).mockReturnValue({
      degraded: true,
      reason: 'low_balance',
    });
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(
      screen.getByText(/ガスレス決済が現在混雑\/一時的に利用しづらい可能性があります/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/ガスレス決済が一時的に利用できません/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeInTheDocument();
  });

  it('Layer A 優先: relay.error があれば preflight ではなく per-error 文言 (banner は 1 つ)', () => {
    setupRelayReady();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    setRelayPayment('error', { errMsg: 'rate_limited' });
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.getByText(/短時間に決済が集中/)).toBeInTheDocument();
    expect(
      screen.queryByText(/ガスレス決済が現在混雑\/一時的に利用しづらい可能性があります/),
    ).toBeNull();
    expect(
      screen.getAllByText(/ガスレス決済が一時的に利用できません/),
    ).toHaveLength(1);
  });

  it('preflight 切替ボタンで standard モードへ (banner 消滅)', async () => {
    const user = userEvent.setup();
    setupRelayReady();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    render(<CheckoutForm params={JPYC_PARAMS} />);
    await user.click(
      screen.getByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    );
    expect(
      screen.queryByText(/ガスレス決済が一時的に利用できません/),
    ).toBeNull();
  });

  it('degraded でも submit 済 (relay.data あり) なら preflight banner を出さない', () => {
    setupRelayReady();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    setRelayPayment('success');
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(
      screen.queryByText(/ガスレス決済が現在混雑\/一時的に利用しづらい可能性があります/),
    ).toBeNull();
  });

  it('relay.isPending 中は degraded でも standard 切替を表示しない', () => {
    setupRelayReady();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    setRelayPayment('pending-flow');
    render(<CheckoutForm params={JPYC_PARAMS} />);

    expect(
      screen.queryByRole('button', {
        name: /通常支払い（自分でガスを払う）に切り替える/,
      }),
    ).toBeNull();
  });

  it('preflight degraded + merchantUnderflow(recover): preflight banner と underflow エラーを両方出す (Codex P1: additive)', () => {
    vi.mocked(jpycForwarderFor).mockReturnValue(
      '0x1111111111111111111111111111111111111111',
    ); // recover (固定回収 2 JPYC)
    setupRelayReady();
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
    // 注文小計 1 JPYC < 回収手数料 2 JPYC → 店主受取 0 → merchantUnderflow (pre-submit 検証エラー)。
    render(
      <CheckoutForm
        params={{
          ...JPYC_PARAMS,
          gas: 'merchant',
          items: [{ name: 'x', qty: 1, price: '1' }],
        }}
      />,
    );
    // additive preflight banner が出る。
    expect(
      screen.getByText(/ガスレス決済が現在混雑\/一時的に利用しづらい可能性があります/),
    ).toBeInTheDocument();
    // かつ underflow 検証エラーが抑止されず両方見える (旧 relayBannerActive 置換では隠れていた回帰)。
    expect(screen.getByText(/店主受取が 0/)).toBeInTheDocument();
  });

  // --- 7702 でない contract の口座 (ERC-4337 のスマートアカウント・マイナウォレット): ガスレスで払えない ---
  // 案内だけで、支払いボタン (canSubmit) と通常決済への切り替えの条件は変えない (掟 12)。
  describe('ガスレスで払えないウォレット', () => {
    const TITLE = 'このウォレットは、ガス代不要の支払いに対応していません';
    const BODY = '通常支払いに切り替えると払えます。ガス代が要るかどうかは、ウォレットの確認画面に出ます。';
    const SWITCH = { name: '通常支払いに切り替える' };
    // 実物の hook と同じく、enabled (relay の経路) のときだけ true を返す。
    function setUnsupported() {
      vi.mocked(useGaslessUnsupportedWallet).mockImplementation((_address, _chainId, enabled) => enabled);
    }
    const lastHookArgs = () => vi.mocked(useGaslessUnsupportedWallet).mock.lastCall;
    // 見分けた口座が通常決済に切り替えた後の文 (user 承認 2026-11-18)。見出し (CheckoutHeader の印) と内訳の下の説明。
    // 印は「支払先 … · チェーン · トークン · 印」の 1 行の末尾に出る。
    const STANDARD_BADGE = /· 通常決済$/;
    const STANDARD_BODY = 'ガス代（POL）が要るかどうかは、ウォレットの確認画面に出ます。OpenPay はガス代を肩代わりしません。お支払いは 1 件です。ウォレットで承認してください。';

    it('署名の前: 支払いボタンの上に案内と切り替えのボタンを出し、支払いボタンは押せるまま (押すと relay で送る)', async () => {
      const user = userEvent.setup();
      setupRelayReady();
      setUnsupported();
      render(<CheckoutForm params={JPYC_PARAMS} />);

      expect(lastHookArgs()).toEqual([CUSTOMER, polygonAmoy.id, true, 'checkout']);
      expect(screen.getByText(TITLE)).toBeInTheDocument();
      expect(screen.getByText(BODY)).toBeInTheDocument();
      expect(screen.queryByText(/一時的に利用できません/)).toBeNull();
      const payButton = screen.getByRole('button', { name: /3000 JPYC を支払う/ });
      expect(payButton).toBeEnabled();
      expect(
        screen.getByRole('button', SWITCH).compareDocumentPosition(payButton) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      await user.click(payButton);
      expect(relayMutate).toHaveBeenCalledOnce();
    });

    it('切り替えのボタンで通常決済へ: 案内が消え、見出しは「通常決済」・説明は「ガス代が要るかどうかはウォレットの確認画面に出ます」(見分けは同じ組のまま)', async () => {
      const user = userEvent.setup();
      setupRelayReady();
      setUnsupported();
      render(<CheckoutForm params={JPYC_PARAMS} />);
      const before = lastHookArgs();
      await user.click(screen.getByRole('button', SWITCH));
      expect(screen.queryByText(TITLE)).toBeNull();
      expect(screen.getByText(STANDARD_BADGE)).toBeInTheDocument();
      expect(screen.getByText(STANDARD_BODY)).toBeInTheDocument();
      expect(screen.queryByText(/通常決済（ガス代は自分で負担）/)).toBeNull();
      expect(screen.queryByText(/ウォレット側で別途請求されます/)).toBeNull();
      // 切り替えの前後で hook に渡す組は同じ = 同じ key で読み直さない。
      expect(lastHookArgs()).toEqual(before);
      expect(before).toEqual([CUSTOMER, polygonAmoy.id, true, 'checkout']);
    });

    it('見分けていない (ふつうの) ウォレットの通常決済は、今の見出しと説明のまま', () => {
      setupRelayReady();
      render(<CheckoutForm params={{ ...JPYC_PARAMS, mode: 'standard' }} />);
      expect(screen.getByText(/· 通常決済（ガス代は自分で負担）$/)).toBeInTheDocument();
      expect(screen.getByText(/ウォレット側で別途請求されます/)).toBeInTheDocument();
      expect(screen.queryByText(STANDARD_BODY)).toBeNull();
    });

    // 明細 (ネットワーク手数料の行・合計) の文 (user 承認 2026-11-18)。見分けた口座の通常決済では「ウォレット側で gas を払う」と
    // 言い切らない。明細の下の説明は STANDARD_BODY (前の変更のまま)。
    const BREAKDOWN_GAS = 'ウォレットの確認画面に出ます';
    const BREAKDOWN_TOTAL = 'お支払い額';

    it('切り替えた後の明細: ネットワーク手数料は「ウォレットの確認画面に出ます」・合計は「お支払い額」', async () => {
      const user = userEvent.setup();
      setupRelayReady();
      setUnsupported();
      render(<CheckoutForm params={JPYC_PARAMS} />);
      await user.click(screen.getByRole('button', SWITCH));
      expect(screen.getByText(BREAKDOWN_GAS, { selector: 'dd' })).toBeInTheDocument();
      expect(screen.getByText(BREAKDOWN_TOTAL, { selector: 'dt' })).toBeInTheDocument();
      expect(screen.getByText(STANDARD_BODY)).toBeInTheDocument();
      expect(screen.queryByText('ウォレットで支払い')).toBeNull();
      expect(screen.queryByText(/ウォレット側 .*gas/)).toBeNull();
    });

    it('通常決済のリンク (mode=standard) で見分けた口座も、明細は同じ新しい文', () => {
      setupRelayReady();
      setUnsupported();
      render(<CheckoutForm params={{ ...JPYC_PARAMS, mode: 'standard' }} />);
      expect(screen.getByText(BREAKDOWN_GAS, { selector: 'dd' })).toBeInTheDocument();
      expect(screen.getByText(BREAKDOWN_TOTAL, { selector: 'dt' })).toBeInTheDocument();
      expect(screen.queryByText(/ウォレット側 .*gas/)).toBeNull();
    });

    it('en: 見分けた口座の通常決済の明細は英訳の新しい文', () => {
      setupRelayReady();
      setUnsupported();
      render(<CheckoutForm params={{ ...JPYC_PARAMS, mode: 'standard' }} />, { locale: 'en' });
      expect(screen.getByText("Shown on your wallet's confirmation screen", { selector: 'dd' })).toBeInTheDocument();
      expect(screen.getByText('You pay', { selector: 'dt' })).toBeInTheDocument();
      expect(screen.queryByText('Paid separately from your wallet')).toBeNull();
      expect(screen.queryByText(/wallet-side/)).toBeNull();
    });

    it('見分けていないウォレットの通常決済の明細は、今の行と合計のまま', () => {
      setupRelayReady();
      render(<CheckoutForm params={{ ...JPYC_PARAMS, mode: 'standard' }} />);
      expect(screen.getByText('ウォレットで支払い', { selector: 'dd' })).toBeInTheDocument();
      expect(screen.getByText('お支払い額 (+ ウォレット側 POL gas)', { selector: 'dt' })).toBeInTheDocument();
      expect(screen.queryByText(BREAKDOWN_GAS)).toBeNull();
    });

    it.each([
      ['送信中 (relay.isPending)', () => setRelayPayment('pending-flow')],
      ['結果不明 (response-unknown)', () => setRelayPayment('response-unknown')],
      ['送信済み・確認待ち (relay.data)', () => setRelayPayment('broadcast-pending')],
      ['完了 (completed)', () => setRelayPayment('success')],
    ])('%s の間は署名前の案内を出さない', (_, arrange) => {
      setupRelayReady();
      setUnsupported();
      arrange();
      render(<CheckoutForm params={JPYC_PARAMS} />);
      expect(screen.queryByText(TITLE)).toBeNull();
      expect(screen.queryByRole('button', SWITCH)).toBeNull();
    });

    it('通常決済のリンク (mode=standard): 署名前の案内は出さず、見分けた口座には新しい見出しと説明を出す', () => {
      setupRelayReady();
      setUnsupported();
      render(<CheckoutForm params={{ ...JPYC_PARAMS, mode: 'standard' }} />);
      // 通常決済でなければ relay になる (JPYC・Polygon) ので見分ける。
      expect(lastHookArgs()?.[2]).toBe(true);
      expect(screen.queryByText(TITLE)).toBeNull();
      expect(screen.queryByRole('button', SWITCH)).toBeNull();
      expect(screen.getByText(STANDARD_BADGE)).toBeInTheDocument();
      expect(screen.getByText(STANDARD_BODY)).toBeInTheDocument();
    });

    it('USDC は見分けない (hook は enabled=false)', () => {
      setAccount({ connected: true, chainId: baseSepolia.id });
      setUnsupported();
      render(<CheckoutForm params={USDC_PARAMS} />);
      expect(lastHookArgs()?.[2]).toBe(false);
      expect(screen.queryByText(TITLE)).toBeNull();
      expect(screen.queryByText(STANDARD_BODY)).toBeNull();
    });

    it('混雑 (degraded) と同時なら、払えないウォレットの案内を 1 枚だけ出す', () => {
      setupRelayReady();
      setUnsupported();
      vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
      render(<CheckoutForm params={JPYC_PARAMS} />);
      expect(screen.getAllByText(TITLE)).toHaveLength(1);
      expect(screen.queryByText(/ガスレス決済が現在混雑/)).toBeNull();
      expect(screen.queryByText(/一時的に利用できません/)).toBeNull();
      expect(screen.getAllByRole('button', { name: /通常支払い/ })).toHaveLength(1);
    });

    it('署名の後に signature_invalid: 「一時的」でなく払えない形の banner を出し、通常決済へ切り替えられる', async () => {
      const user = userEvent.setup();
      setupRelayReady();
      setRelayPayment('error', { errMsg: 'signature_invalid' });
      render(<CheckoutForm params={JPYC_PARAMS} />);
      expect(screen.getByText(TITLE)).toBeInTheDocument();
      expect(screen.getByText(BODY)).toBeInTheDocument();
      expect(screen.queryByText(/一時的に利用できません/)).toBeNull();
      expect(screen.queryByText(/完了できませんでした/)).toBeNull();
      expect(screen.queryByText('エラー')).toBeNull();
      await user.click(screen.getByRole('button', SWITCH));
      expect(screen.queryByText(TITLE)).toBeNull();
    });

    // deploy 済みの contract の口座が 65 byte の署名を返すと signature_mismatch になる。前もって見分けていたなら払えない形。
    it.each(['signature_mismatch', 'rate_limited'])('前もって見分けていたウォレットで署名の後に %s → 払えない形の banner を 1 枚だけ出す', async (errMsg) => {
      const user = userEvent.setup();
      setupRelayReady();
      setUnsupported();
      setRelayPayment('error', { errMsg });
      render(<CheckoutForm params={JPYC_PARAMS} />);
      expect(screen.getAllByText(TITLE)).toHaveLength(1);
      expect(screen.getByText(BODY)).toBeInTheDocument();
      expect(screen.queryByText(/一時的に利用できません/)).toBeNull();
      expect(screen.queryByText(/完了できませんでした|短時間に決済が集中/)).toBeNull();
      expect(screen.getAllByRole('button', { name: /通常支払い/ })).toHaveLength(1);
      await user.click(screen.getByRole('button', SWITCH));
      expect(screen.queryByText(TITLE)).toBeNull();
    });

    it('signature_mismatch は今までどおり (「一時的」の題と generic の文)', () => {
      setupRelayReady();
      setRelayPayment('error', { errMsg: 'signature_mismatch' });
      render(<CheckoutForm params={JPYC_PARAMS} />);
      expect(screen.getByText(/ガスレス決済が一時的に利用できません/)).toBeInTheDocument();
      expect(screen.getByText(/完了できませんでした/)).toBeInTheDocument();
      expect(screen.queryByText(TITLE)).toBeNull();
    });
  });

  // --- F1: recover モードの手数料開示 (共有 RecoverFeeNotice) ---
  // 確定モデル (2026-06-13): /checkout recover は URL gas=customer を無視し merchant 固定。
  it('recover (forwarder 設定): URL gas=customer は無視され merchant 分担行 (店舗負担) を表示', () => {
    vi.mocked(jpycForwarderFor).mockReturnValue(
      '0x1111111111111111111111111111111111111111',
    );
    setupRelayReady();
    // JPYC_PARAMS は gas=customer だが、recover では merchant に倒れる。
    render(<CheckoutForm params={JPYC_PARAMS} />);
    // bps=0 (既定) → ガス相当の固定手数料を開示 + 店舗負担の分担行。
    // L6: 数字の前後を境界で締める (`:\s*` 直後 + 後続 `（`) — 「12 JPYC（」等の部分一致を排除。
    expect(
      screen.getByText(/決済手数料:\s*2 JPYC（ガス相当）/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/決済手数料:\s*12 JPYC/)).toBeNull();
    expect(screen.getByText(/手数料は店舗負担/)).toBeInTheDocument();
    expect(screen.queryByText(/手数料はお客様負担/)).toBeNull();
  });

  it('recover (gas=merchant): 分担行に店舗負担を表示 (3000 JPYC は手数料超なので tooSmall 警告なし)', () => {
    vi.mocked(jpycForwarderFor).mockReturnValue(
      '0x1111111111111111111111111111111111111111',
    );
    setupRelayReady();
    render(<CheckoutForm params={{ ...JPYC_PARAMS, gas: 'merchant' }} />);
    expect(screen.getByText(/手数料は店舗負担/)).toBeInTheDocument();
    expect(screen.queryByText(/受け付けられません/)).toBeNull();
  });

  it('FREE モード (forwarder null): 手数料開示は出さない', () => {
    // setupRelayReady は forwarder null (free) のまま。relay 経路だが開示パネルは非表示。
    setupRelayReady();
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.queryByText(/決済手数料/)).toBeNull();
  });

  it('relay pending (broadcast 済・未確定): pending パネル + 再送ブロック (二重支払い防止)', async () => {
    const user = userEvent.setup();
    setupRelayReady();
    setRelayPayment('broadcast-pending', { txHash: `0x${'e'.repeat(64)}` });
    render(<CheckoutForm params={JPYC_PARAMS} />);

    // pending パネルが出る (success パネルは出さない)。
    expect(screen.getByText(/送信済み・確認待ち/)).toBeInTheDocument();
    expect(screen.queryByText(/お支払いが完了しました/)).toBeNull();
    // 再送ブロック: 支払いボタンは disabled (settledNoRetry)。broadcast 済 tx が確定すると
    // 再送分は 2 件目の on-chain 送金 = 二重支払いになるため。
    const payBtn = screen.getByRole('button', { name: /を支払う/ });
    expect(payBtn).toBeDisabled();
    // 再クリックしても relay.mutate は発火しない。
    await user.click(payBtn);
    expect(relayMutate).not.toHaveBeenCalled();
    // pending は error ではないので error パネルは出ない。
    expect(screen.queryByText(/エラー/)).toBeNull();
  });

  it('resolve=pimlico-7702 (relay 非選択): JPYC でも従来の Pimlico 経路 (gasless.mutate)', async () => {
    const user = userEvent.setup();
    // resolveJpycGaslessProvider は beforeEach で 'pimlico-7702'。
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<CheckoutForm params={JPYC_PARAMS} />);

    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(mutate).toHaveBeenCalledOnce(); // useBatchPayment (Pimlico)
    expect(relayMutate).not.toHaveBeenCalled();
  });

  it('relay 成功 + 第三者 webhook (退役): 外部へ送らず完了表示と checkout.success は通常どおり', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchSpy);
    setupRelayReady();
    setRelayPayment('idle');
    const makeUi = () => (
      <CheckoutForm
        params={{ ...JPYC_PARAMS, webhook: 'https://shop.example.com/hook' }}
      />
    );
    const { rerender } = render(makeUi());
    await submitRelayThenSucceed(user, rerender, makeUi, {
      txHash: `0x${'e'.repeat(64)}`,
      variables: { merchant: MERCHANT, value: JPYC_TOTAL, gasMode: 'customer' },
    });
    await waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith(
        'checkout.success',
        expect.objectContaining({ mode: 'gasless', txHash: `0x${'e'.repeat(64)}` }),
      ),
    );
    expect(screen.getByText('お支払いが完了しました')).toBeInTheDocument();
    await act(async () => Promise.resolve());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      loggerWarn.mock.calls.filter(([event]) => String(event).startsWith('checkout.webhook')),
    ).toEqual([]);
    vi.unstubAllGlobals();
  });

  it.each([true, false])('A2 freshness: relay notify tx_too_old shows staff recovery only for own notify (same origin=%s)', async (sameOrigin) => {
    const user = userEvent.setup();
    feeFlags.enableOrderPickup = true;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: false, error: 'tx_too_old' }, { status: 422 }),
    );
    setupRelayReady();
    const makeUi = () => (
      <CheckoutForm params={{
        ...JPYC_PARAMS,
        webhook: `${sameOrigin ? window.location.origin : 'https://shop.example.com'}/api/order/notify?h=alice`,
        ...(sameOrigin ? { successUrl: 'https://shop.example.com/thanks' } : {}),
      }} />
    );
    const { rerender } = render(makeUi());
    await submitRelayThenSucceed(user, rerender, makeUi, {
      txHash: `0x${'e'.repeat(64)}`,
      variables: { merchant: MERCHANT, value: JPYC_TOTAL, gasMode: 'customer' },
    });
    if (sameOrigin) {
      expect(await screen.findByText(/再度支払わず、支払い履歴またはトランザクションをお店のスタッフに提示してください/)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: '注文状況を見る' })).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('button', { name: '今すぐ確認ページへ' })).toBeNull();
    } else {
      // 第三者 origin の「/api/order/notify」は自社 notify ではない (退役した第三者 webhook) → 送らない。
      expect(await screen.findByText('お支払いが完了しました')).toBeInTheDocument();
      await act(async () => Promise.resolve());
      expect(loggerWarn).not.toHaveBeenCalledWith('checkout.webhook.non_ok', expect.anything());
      expect(screen.queryByText(/支払い履歴またはトランザクションをお店のスタッフに提示/)).toBeNull();
    }
    expect(screen.getByText('お支払いが完了しました')).toBeInTheDocument();
    expect(relayMutate).not.toHaveBeenCalled(); // success 後の新しい mutate は呼ばない
    expect(fetchSpy).toHaveBeenCalledTimes(sameOrigin ? 1 : 0);
    fetchSpy.mockRestore();
  });

  it('A2 freshness: relay notify with a non-JSON 422 preserves HTTP telemetry and payment success', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>upstream error</html>', { status: 422 }),
    );
    setupRelayReady();
    const makeUi = () => <CheckoutForm params={{
      ...JPYC_PARAMS,
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    }} />;
    const { rerender } = render(makeUi());
    await submitRelayThenSucceed(user, rerender, makeUi, {
      txHash: `0x${'e'.repeat(64)}`,
      variables: { merchant: MERCHANT, value: JPYC_TOTAL, gasMode: 'customer' },
    });
    await waitFor(() => expect(loggerWarn).toHaveBeenCalledWith(
      'checkout.webhook.non_ok', expect.objectContaining({ status: 422 }),
    ));
    expect(loggerWarn).not.toHaveBeenCalledWith('checkout.webhook.failed', expect.anything());
    expect(screen.getByText('お支払いが完了しました')).toBeInTheDocument();
    expect(screen.getByText(/支払い履歴またはトランザクションをお店のスタッフに提示/)).toBeInTheDocument();
    expect(relayMutate).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('relay 成功 + success_url: redirect query は tx_hash のみ (block / user_op_hash なし)', async () => {
    const user = userEvent.setup();
    const assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });
    setupRelayReady();
    setRelayPayment('success', {
      txHash: `0x${'e'.repeat(64)}`,
      variables: { merchant: MERCHANT, value: JPYC_TOTAL, gasMode: 'customer' },
    });
    render(
      <CheckoutForm
        params={{ ...JPYC_PARAMS, successUrl: 'https://shop.example.com/thanks' }}
      />,
    );
    await user.click(screen.getByRole('button', { name: /今すぐ確認ページへ/ }));
    expect(assignSpy).toHaveBeenCalledOnce();
    const url = new URL(assignSpy.mock.calls[0][0]);
    expect(url.searchParams.get('tx_hash')).toBe(`0x${'e'.repeat(64)}`);
    expect(url.searchParams.get('block')).toBeNull();
    expect(url.searchParams.get('user_op_hash')).toBeNull();
  });

  it('relay pending: 通知も redirect も発火しない (未確定 = completion なし)', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchSpy);
    const assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });
    setupRelayReady();
    setRelayPayment('broadcast-pending', { txHash: `0x${'e'.repeat(64)}` });
    render(
      <CheckoutForm
        params={{
          ...JPYC_PARAMS,
          webhook: 'https://shop.example.com/hook',
          successUrl: 'https://shop.example.com/thanks',
        }}
      />,
    );
    expect(screen.getByText(/送信済み・確認待ち/)).toBeInTheDocument();
    await Promise.resolve(); // microtask flush
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/確認ページへ移動します/)).toBeNull();
    vi.unstubAllGlobals();
  });

  it('relay in-flight (isPending): 送信中表示でボタン disabled (再送防止)', () => {
    setupRelayReady();
    setRelayPayment('pending-flow');
    render(<CheckoutForm params={JPYC_PARAMS} />);
    expect(screen.getByRole('button', { name: /送信中…/ })).toBeDisabled();
  });

  it('relay pending かつ txHash なし (authorizationState 既使用): tx 行なしの pending パネル + completion なし', () => {
    const assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    mockHook(useJpycEip3009Payment, {
      mutate: vi.fn(),
      isPending: false,
      data: { txHash: null, success: false, pending: true },
      error: null,
      variables: undefined,
    } as Partial<ReturnType<typeof useJpycEip3009Payment>>);
    render(
      <CheckoutForm
        params={{ ...JPYC_PARAMS, successUrl: 'https://shop.example.com/thanks' }}
      />,
    );
    // pending パネルは出るが txHash 行は無い (txHash=null)。
    expect(screen.getByText(/送信済み・確認待ち/)).toBeInTheDocument();
    expect(screen.queryByText(/Explorer で確認/)).toBeNull();
    // 成功扱いしない → 完了パネルも redirect も無い。
    expect(screen.queryByText(/お支払いが完了しました/)).toBeNull();
    expect(screen.queryByText(/確認ページへ移動します/)).toBeNull();
    expect(assignSpy).not.toHaveBeenCalled();
  });
});

// 「署名安心 UX」P2: relay free でフルパネル・Circle で usdc-permit・standard でヒント。
describe('CheckoutForm — 署名安心パネル (SignReassurance・P2)', () => {
  it('relay free + JPYC: jpyc-relay-free フルパネル (preview は totalWei と同一ソース)', () => {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(null); // free
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<CheckoutForm params={JPYC_PARAMS} />);

    // フルパネルの見出し + バッジ。
    expect(
      screen.getByText(/求められるのは「署名」1回だけ/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Approve \(利用許可\) は求めません/),
    ).toBeInTheDocument();
    // 照合表に署名する生の数字 (3000 * 10^18 = totalWei) が出る。
    expect(screen.getByText('3000000000000000000000')).toBeInTheDocument();
  });

  it('relay recover (forwarder 設定 + merchant): jpyc-relay-recover フルパネル (ウォレット表示 = 表示価格)', () => {
    // P4: recover でも安心パネルを出す。merchant 吸収はウォレット表示 = 表示価格 (3000)。
    // 内訳 (お支払い + 手数料) は出さない (手数料は受取から内枠吸収のため)。
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(
      '0x1111111111111111111111111111111111111111',
    );
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<CheckoutForm params={{ ...JPYC_PARAMS, gas: 'merchant' }} />);
    expect(
      screen.getByText(/求められるのは「署名」1回だけ/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/動かせるのは 3000 JPYC ちょうど/),
    ).toBeInTheDocument();
    // merchant モードは内訳バッジを出さない。
    expect(screen.queryByText(/お支払い 3000 \+ 手数料/)).toBeNull();
    // 照合表に signedTotal (= value = 3000) の生の数字が出る。
    expect(screen.getByText('3000000000000000000000')).toBeInTheDocument();
  });

  it('relay recover: URL gas=customer は無視され merchant 固定 (ウォレット表示 = 表示価格 3000)', () => {
    // 確定モデル (2026-06-13): /checkout recover は URL gas=customer を無視し merchant に倒す。
    // merchant 吸収はウォレット表示 = value (3000・上乗せ無し)。signedTotal も 3000。
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(
      '0x1111111111111111111111111111111111111111',
    );
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<CheckoutForm params={{ ...JPYC_PARAMS, gas: 'customer' }} />);
    expect(
      screen.getByText(/動かせるのは 3000 JPYC ちょうど/),
    ).toBeInTheDocument();
    // customer 内訳 (お支払い 3000 + 手数料 2) は merchant 固定では出ない。
    expect(screen.queryByText(/お支払い 3000 \+ 手数料 2/)).toBeNull();
    expect(screen.getByText('3000000000000000000000')).toBeInTheDocument();
  });

  it('standard 経路: 通常送金の 1 行ヒント (フルパネルは出さない)', () => {
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    render(<CheckoutForm params={{ ...JPYC_PARAMS, mode: 'standard' }} />);
    expect(screen.getByText(/通常の送金確認が表示されます/)).toBeInTheDocument();
    expect(screen.queryByText(/求められるのは「署名」1回だけ/)).toBeNull();
  });

  it('Circle (USDC gasless): usdc-permit パネル + permitCap (上限) を formatUnits で表示', () => {
    vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
    vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle');
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    // permitAmount=55.5 USDC (= 55_500_000 atomic・6 桁)。USDC_PARAMS の小計は 25 + 30 = 55 USDC。
    setCircleQuote('ready', { gasAmount: 0n, permitAmount: 55_500_000n });
    render(<CheckoutForm params={USDC_PARAMS} />);

    expect(
      screen.getByText(/利用許可 \(Spending cap\).+署名/),
    ).toBeInTheDocument();
    expect(screen.getByText(/上限 55\.5 USDC まで/)).toBeInTheDocument();
    expect(
      screen.getByText(/この許可はこの決済 \(55 USDC\) にのみ使われます/),
    ).toBeInTheDocument();
    // 有界 permit のため「Approve は求めません」は書かない (誠実性)。
    expect(screen.queryByText(/Approve \(利用許可\) は求めません/)).toBeNull();
  });

  it('USDC Pimlico erc20 (非 circle・非 standard): どのパネルも出さない (スコープ外)', () => {
    vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
    // resolveUsdcGaslessProvider 既定 'pimlico'。
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 0n);
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(screen.queryByText(/利用許可 \(Spending cap\)/)).toBeNull();
    expect(screen.queryByText(/通常の送金確認が表示されます/)).toBeNull();
    expect(screen.queryByText(/求められるのは「署名」1回だけ/)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// モバイル注文 / レジ システム利用料 (flag ON): CheckoutForm が経路に応じて feeKind/fee を
// 正しく mutate へ渡すか (relay へ feeKind / standard へ saleAmount+feeAmount) を実 render で検証。
// flag OFF は feeKind を一切渡さず従来動作 (完全 inert)。
// ---------------------------------------------------------------------------
describe('CheckoutForm — モバイル注文 / レジ システム利用料 (flag-ON 経路)', () => {
  const JPYC_TOTAL = 3000n * 10n ** 18n; // チケット 3000 JPYC

  function setupJpycRelay() {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    // モバイル注文利用料は recover (forwarder 設定) 経路でのみ成立する。free 経路 (forwarder=null) +
    // feeKind は実 useJpycEip3009Payment が mobile_fee_requires_recover で throw する (TST-B が担保)。
    // よってここは forwarder を設定し、実際に成立する recover 経路で CheckoutForm の配線を検証する。
    vi.mocked(jpycForwarderFor).mockReturnValue(
      '0x1111111111111111111111111111111111111111',
    );
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    setSmartAccount(false);
  }
  function setupJpycStandard() {
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    setSmartAccount(false);
  }

  function contextKeyFor(params: CheckoutParams) {
    const deployment = deploymentForSlug('jpyc', 'polygon');
    return checkoutIntentContextFingerprint({
      params,
      chainId: deployment.chainId,
      tokenAddress: deployment.address,
      totalAtomic: JPYC_TOTAL.toString(),
    });
  }

  it('モバイル storefront (relay): relayMutate に feeKind=storefront + gasMode=merchant (店舗負担固定)', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycRelay();
    render(<CheckoutForm params={{ ...JPYC_PARAMS, feeKind: 'storefront' }} />);
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    expect(relayMutate).toHaveBeenCalledWith({
      merchant: MERCHANT,
      value: JPYC_TOTAL,
      gasMode: 'merchant', // storefront は常に店舗負担
      feeKind: 'storefront',
    });
    expect(standardMutate).not.toHaveBeenCalled();
  });

  it('モバイル storefront (recover) 表示: ガス行/RecoverFeeNotice(店舗受取) を出さず、利用料行 + モバイル用ヒントのみ', () => {
    feeFlags.enableMobileOrderFee = true;
    setupJpycRelay();
    render(<CheckoutForm params={{ ...JPYC_PARAMS, feeKind: 'storefront' }} />);
    // 利用料行 (= 1%・システム利用料/gas 込み) は表示する。storefront は店舗負担なので補足付き。
    expect(screen.getByText('OpenPay 利用手数料 (店舗負担)')).toBeInTheDocument();
    // 別建ての「ネットワーク手数料見積 0 JPYC」行は出さない (利用料に含まれ紛らわしい)。
    expect(screen.queryByText(/ネットワーク手数料見積/)).toBeNull();
    // recover の gas 額を算出する RecoverFeeNotice は出さない: 店舗受取が「決済額 − 1%」でなく
    // 「決済額 − gas 相当 (約 2 JPYC)」になり不正確で、お客様には店舗受取の内訳も不要なため。
    expect(screen.queryByText(/決済手数料:/)).toBeNull();
    expect(screen.queryByText(/店舗受取/)).toBeNull();
    expect(screen.queryByText(/手数料は店舗負担/)).toBeNull();
    // モバイル用ヒント (ネイティブトークン不要・署名のみ) を表示する。
    expect(screen.getByText(/ネイティブトークン \(ガス\) は不要/)).toBeInTheDocument();
  });

  it('モバイル storefront + mode=standard (顧客がウォレットで gas 負担): 標準ガス行を出し「ガス不要」とは言わない (P2 回帰)', () => {
    // isMobileFee でも standard 経路は顧客が自分のウォレットで gas を払う。流用ガードが
    // isStandard を取りこぼして gas 行を隠し「ガス不要」と誤表示しないことを固定する。
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    render(
      <CheckoutForm params={{ ...JPYC_PARAMS, feeKind: 'storefront', mode: 'standard' }} />,
    );
    // standard の gas 行 (ウォレットで支払い) は表示する。
    expect(screen.getByText('ウォレットで支払い')).toBeInTheDocument();
    // モバイル用「ガス不要・署名のみ」ヒントは出さない (standard はガスが必要)。
    expect(screen.queryByText(/ネイティブトークン \(ガス\) は不要/)).toBeNull();
  });

  it.each([false, true])('A2 freshness: standard partial notify tx_too_old shows staff recovery without paying the merchant again (restored=%s)', async (restored) => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ok: false, error: 'tx_too_old' }, { status: 422 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-too-old',
      ...(restored ? { storeHandle: 'alice' } : {}),
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    if (restored) {
      setStandardPayment('fee-error', {
        lastSubmittedFrom: CUSTOMER,
        lastSubmittedParams: {
          tokenAddress: deploymentForSlug('jpyc', 'polygon').address,
          merchant: MERCHANT,
          merchantAmount: 2_970n * 10n ** 18n,
          feeReceiver: env.feeReceiver,
          feeAmount: 30n * 10n ** 18n,
          chainId: polygonAmoy.id,
          saleAmount: JPYC_TOTAL,
          contextKey: contextKeyFor(params),
        },
        restoredFromStorage: true,
      });
    }
    const makeUi = () => <CheckoutForm params={params} />;
    const { rerender } = render(makeUi());
    if (!restored) {
      await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
      expect(standardMutate).toHaveBeenCalledTimes(1);
      setStandardPayment('fee-error');
      rerender(makeUi());
    }
    expect(await screen.findByText(/再度支払わず、支払い履歴またはトランザクションをお店のスタッフに提示してください/)).toBeInTheDocument();
    expect(standardMutate).not.toHaveBeenCalled(); // fee-error 後に店舗送金を再実行しない
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('A2 freshness: standard partial notify with a non-JSON 422 preserves HTTP telemetry without paying again', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>upstream error</html>', { status: 422 }),
    );
    const makeUi = () => <CheckoutForm params={{
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    }} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledTimes(1);
    setStandardPayment('fee-error');
    rerender(makeUi());
    await waitFor(() => expect(loggerWarn).toHaveBeenCalledWith(
      'checkout.webhook.non_ok', expect.objectContaining({ status: 422 }),
    ));
    expect(loggerWarn).not.toHaveBeenCalledWith('checkout.webhook.failed', expect.anything());
    expect(screen.queryByText(/支払い履歴またはトランザクションをお店のスタッフに提示/)).toBeNull();
    expect(standardMutate).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('モバイル注文 standard: merchant 確定時点で fee の結果を待たず受注 notify へ未収付きで届ける', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-fee-rejected',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    const makeUi = () => <CheckoutForm params={params} />;
    const { rerender } = render(makeUi());

    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    expect(standardMutate.mock.calls[0][0].contextKey).toBe(
      contextKeyFor(params),
    );
    setStandardPayment('fee-sending');
    rerender(makeUi());

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(body).toEqual(
      expect.objectContaining({
        type: 'openpay.checkout.success',
        mode: 'standard',
        orderId: 'order-fee-rejected',
        merchantTxHash: `0x${'c'.repeat(64)}`,
        blockNumber: '123',
        feeUncollected: true,
      }),
    );
    expect(body.feeTxHash).toBeUndefined();
    expect(body.merchantAmount).toBe(
      (2_970n * 10n ** 18n).toString(),
    );
    expect(body.feeAmount).toBe((30n * 10n ** 18n).toString());
    expect(body.customerPays).toBe((3_000n * 10n ** 18n).toString());

    // 後から fee が拒否されても同じ merchant tx の注文を二重送信しない。
    setStandardPayment('fee-error');
    rerender(makeUi());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('モバイル注文 standard: fee receipt 不明でも fee hash と未収を受注 notify へ届ける', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-fee-unknown',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    const makeUi = () => <CheckoutForm params={params} />;
    const { rerender } = render(makeUi());

    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    setStandardPayment('fee-unknown');
    rerender(makeUi());

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(body.feeUncollected).toBe(true);
    expect(body.merchantTxHash).toBe(`0x${'c'.repeat(64)}`);
    expect(body.feeTxHash).toBe(`0x${'d'.repeat(64)}`);
    fetchSpy.mockRestore();
  });

  it('モバイル注文 standard: merchant 通知後に fee hash が判明したら同じ受注へ追加通知する', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-fee-hash-late',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    const makeUi = () => <CheckoutForm params={params} />;
    const { rerender } = render(makeUi());

    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    setStandardPayment('fee-sending');
    rerender(makeUi());
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const awaitingBody = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(awaitingBody.feeTxHash).toBeUndefined();

    setStandardPayment('fee-unknown');
    rerender(makeUi());
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const hashKnownBody = JSON.parse(
      (fetchSpy.mock.calls[1][1] as RequestInit).body as string,
    );
    expect(hashKnownBody.feeTxHash).toBe(`0x${'d'.repeat(64)}`);
    expect(hashKnownBody).toMatchObject({
      orderId: awaitingBody.orderId,
      merchantTxHash: awaitingBody.merchantTxHash,
      feeUncollected: true,
    });
    fetchSpy.mockRestore();
  });

  it('部分通知の 409 processing は同じ payload で再試行し受注欠落を防ぐ', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ok: false, error: 'processing' }, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-processing-retry',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    const makeUi = () => <CheckoutForm params={params} />;
    const { rerender } = render(makeUi());

    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    setStandardPayment('fee-sending');
    rerender(makeUi());

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2), {
      timeout: 2_000,
    });
    expect(
      (fetchSpy.mock.calls[1][1] as RequestInit).body,
    ).toBe((fetchSpy.mock.calls[0][1] as RequestInit).body);
    fetchSpy.mockRestore();
  });

  it('部分通知後に reload しても同じ注文状況 token を通常成功通知と完了リンクへ復元する', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    feeFlags.enableOrderPickup = true;
    setupJpycStandard();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValue(new Response(null, { status: 200 }));
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-status-reload',
      storeHandle: 'alice',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    const makeUi = () => <CheckoutForm params={params} />;
    const first = render(makeUi());

    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    setStandardPayment('fee-sending');
    first.rerender(makeUi());
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const partialBody = JSON.parse(
      (fetchSpy.mock.calls[1][1] as RequestInit).body as string,
    );
    expect(isOrderTokenLike(partialBody.statusToken)).toBe(true);
    first.unmount();

    const deployment = deploymentForSlug('jpyc', 'polygon');
    setStandardPayment('success', {
      lastSubmittedFrom: CUSTOMER,
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: MERCHANT,
        merchantAmount: 2_970n * 10n ** 18n,
        feeReceiver: env.feeReceiver,
        feeAmount: 30n * 10n ** 18n,
        chainId: polygonAmoy.id,
        saleAmount: JPYC_TOTAL,
        contextKey: contextKeyFor(params),
      },
      restoredFromStorage: true,
    });
    render(makeUi());

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const completedBody = JSON.parse(
      (fetchSpy.mock.calls[2][1] as RequestInit).body as string,
    );
    expect(completedBody.statusToken).toBe(partialBody.statusToken);
    expect(
      screen.getByRole('link', { name: '注文状況を見る' }),
    ).toHaveAttribute(
      'href',
      `/ja/order/status?t=${partialBody.statusToken}`,
    );
    fetchSpy.mockRestore();
  });

  it('standard reload: 保存 intent が注文文脈と一致すれば snapshot 無しでも受注を復元通知する', async () => {
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-standard-reload',
      storeHandle: 'alice',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    const deployment = deploymentForSlug('jpyc', 'polygon');
    setStandardPayment('fee-error', {
      lastSubmittedFrom: CUSTOMER,
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: MERCHANT,
        merchantAmount: 2_970n * 10n ** 18n,
        feeReceiver: env.feeReceiver,
        feeAmount: 30n * 10n ** 18n,
        chainId: polygonAmoy.id,
        saleAmount: JPYC_TOTAL,
        contextKey: contextKeyFor(params),
      },
      restoredFromStorage: true,
    });

    render(<CheckoutForm params={params} />);

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(body).toMatchObject({
      orderId: 'order-standard-reload',
      from: CUSTOMER,
      merchantTxHash: `0x${'c'.repeat(64)}`,
      feeUncollected: true,
    });
    fetchSpy.mockRestore();
  });

  it('relay reload: 公開 nonce metadata だけの成功復元を現在の注文へ通知しない', async () => {
    window.localStorage.clear();
    feeFlags.enableMobileOrderFee = true;
    setupJpycRelay();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      feeKind: 'storefront',
      orderId: 'order-relay-reload',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    setRelayPayment('success', {
      txHash: `0x${'f'.repeat(64)}`,
      variables: {
        merchant: MERCHANT,
        value: JPYC_TOTAL,
        gasMode: 'merchant',
        feeKind: 'storefront',
      },
      restoredIntent: {
        chainId: polygonAmoy.id,
        from: CUSTOMER,
        merchant: MERCHANT,
        merchantValue: (2_970n * 10n ** 18n).toString(),
        feeValue: (30n * 10n ** 18n).toString(),
        nonce: `0x${'9'.repeat(64)}`,
        validBefore: '9999999999',
        routeKind: 'recover',
        issuedAt: 1_700_000_000_000,
      },
    });

    render(<CheckoutForm params={params} />);

    await waitFor(() =>
      expect(
        screen.getAllByText(`0x${'f'.repeat(64)}`).length,
      ).toBeGreaterThan(0),
    );
    // 今の relay はこの会計で必ず注文に束縛されるが、束縛は 2026-09-25 からで、それより前の同じ注文の支払いは束縛しない
    // 記録として残る。お店・合計 (受取 + 利用料) が同じ束縛しない記録は別の支払いと証明できない = 題は今までどおり
    // (第 10 回レビュー H-S)。受注は今までどおり送らない。
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
    expect(screen.queryByText(/再度支払わず/)).toBeNull();
    fetchSpy.mockRestore();
  });

  it('reload: 同じ merchant/orderId/total でも items が違えば保存 hash を通知しない', async () => {
    window.localStorage.clear();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const deployment = deploymentForSlug('jpyc', 'polygon');
    const oldParams: CheckoutParams = {
      ...JPYC_PARAMS,
      items: [{ name: '旧チケット', qty: 1, price: '3000' }],
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'same-order',
      storeHandle: 'alice',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    const currentParams: CheckoutParams = {
      ...oldParams,
      items: [{ name: '新チケット', qty: 1, price: '3000' }],
    };
    setStandardPayment('fee-error', {
      lastSubmittedFrom: CUSTOMER,
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: MERCHANT,
        merchantAmount: 2_970n * 10n ** 18n,
        feeReceiver: env.feeReceiver,
        feeAmount: 30n * 10n ** 18n,
        chainId: polygonAmoy.id,
        saleAmount: JPYC_TOTAL,
        contextKey: contextKeyFor(oldParams),
      },
      restoredFromStorage: true,
    });

    render(<CheckoutForm params={currentParams} />);

    await waitFor(() => expect(standardRetryFee).toBeDefined());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
    fetchSpy.mockRestore();
  });

  it('standard reload: fingerprint が一致しても webhook handle が店舗と違えば通知しない', async () => {
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-handle-mismatch',
      storeHandle: 'alice',
      webhook: `${window.location.origin}/api/order/notify?h=bob`,
    };
    const deployment = deploymentForSlug('jpyc', 'polygon');
    setStandardPayment('fee-error', {
      lastSubmittedFrom: CUSTOMER,
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: MERCHANT,
        merchantAmount: 2_970n * 10n ** 18n,
        feeReceiver: env.feeReceiver,
        feeAmount: 30n * 10n ** 18n,
        chainId: polygonAmoy.id,
        saleAmount: JPYC_TOTAL,
        contextKey: contextKeyFor(params),
      },
      restoredFromStorage: true,
    });

    render(<CheckoutForm params={params} />);
    await act(async () => Promise.resolve());

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('standard reload: 第三者 webhook/success_url へ復元結果を帰属せず新規履歴・控えも作らない', async () => {
    window.localStorage.clear();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      orderId: 'order-third-party-reload',
      storeHandle: 'alice',
      webhook: 'https://shop.example.com/hook',
      successUrl: 'https://shop.example.com/thanks',
    };
    const deployment = deploymentForSlug('jpyc', 'polygon');
    setStandardPayment('success', {
      lastSubmittedFrom: CUSTOMER,
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: MERCHANT,
        merchantAmount: 2_970n * 10n ** 18n,
        feeReceiver: env.feeReceiver,
        feeAmount: 30n * 10n ** 18n,
        chainId: polygonAmoy.id,
        saleAmount: JPYC_TOTAL,
        contextKey: contextKeyFor(params),
      },
      restoredFromStorage: true,
    });

    render(<CheckoutForm params={params} />);
    await waitFor(() =>
      expect(
        screen.getAllByText(`0x${'c'.repeat(64)}`).length,
      ).toBeGreaterThan(0),
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByRole('button', { name: '今すぐ確認ページへ' }),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: /ホームへ戻る/ }),
    ).toBeInTheDocument();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
    fetchSpy.mockRestore();
  });

  it('standard reload: fee=0 の成功は注文 fingerprint が一致しても受注通知を再構成しない', async () => {
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      orderId: 'order-zero-fee-reload',
      storeHandle: 'alice',
      webhook: `${window.location.origin}/api/order/notify?h=alice`,
    };
    const deployment = deploymentForSlug('jpyc', 'polygon');
    setStandardPayment('success', {
      lastSubmittedFrom: CUSTOMER,
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: MERCHANT,
        merchantAmount: JPYC_TOTAL,
        feeReceiver: env.feeReceiver,
        feeAmount: 0n,
        chainId: polygonAmoy.id,
        saleAmount: JPYC_TOTAL,
        contextKey: contextKeyFor(params),
      },
      restoredFromStorage: true,
    });

    render(<CheckoutForm params={params} />);
    await act(async () => Promise.resolve());

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('standard fee 失敗の部分通知は第三者 webhook の成功契約を広げない', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycStandard();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const params: CheckoutParams = {
      ...JPYC_PARAMS,
      mode: 'standard',
      feeKind: 'storefront',
      webhook: 'https://shop.example.com/hook',
    };
    const makeUi = () => <CheckoutForm params={params} />;
    const { rerender } = render(makeUi());

    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    setStandardPayment('fee-error');
    rerender(makeUi());

    await waitFor(() => expect(standardRetryFee).toBeDefined());
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('モバイル preorder + 顧客上乗せ: 利用料行は「(店舗負担)」を付けない (顧客負担)', () => {
    feeFlags.enableMobileOrderFee = true;
    setupJpycRelay();
    render(
      <CheckoutForm params={{ ...JPYC_PARAMS, feeKind: 'preorder', feePayer: 'customer' }} />,
    );
    // 顧客上乗せ → 利用料は顧客負担 → 補足なしの「OpenPay 利用手数料」。
    expect(screen.getByText('OpenPay 利用手数料')).toBeInTheDocument();
    expect(screen.queryByText('OpenPay 利用手数料 (店舗負担)')).toBeNull();
  });

  it('モバイル preorder + 顧客上乗せ: 署名照合値も実 feeKind の 3% を含む', () => {
    feeFlags.enableMobileOrderFee = true;
    setupJpycRelay();
    render(
      <CheckoutForm
        params={{ ...JPYC_PARAMS, feeKind: 'preorder', feePayer: 'customer' }}
      />,
    );

    // 実 hook は value=3000 + mobileOrderFeeValue(preorder)=90 を署名する。
    // recover floor の別式 (3002) ではなく、同じ 3090 の atomic 値を案内する。
    expect(
      screen.getAllByText(/お支払い 3000 \+ 手数料 90/).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText((3090n * 10n ** 18n).toString())).toBeInTheDocument();
    expect(
      screen.queryByText((3002n * 10n ** 18n).toString()),
    ).toBeNull();
  });

  it('モバイル preorder + 顧客上乗せ (relay): 顧客の表示総額=原価+3% (3090)・relayMutate に feeKind=preorder + gasMode=customer + value=gross', async () => {
    const user = userEvent.setup();
    feeFlags.enableMobileOrderFee = true;
    setupJpycRelay();
    render(
      <CheckoutForm
        params={{ ...JPYC_PARAMS, feeKind: 'preorder', feePayer: 'customer' }}
      />,
    );
    // 顧客上乗せ: ボタンの表示総額は 原価 3000 + 3% (90) = 3090 JPYC (上乗せが客に見える)。
    await user.click(screen.getByRole('button', { name: /3090 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledWith({
      merchant: MERCHANT,
      value: JPYC_TOTAL, // relay へ渡すのは gross (3000)。分割は hook 側 (顧客が +fee 署名)。
      gasMode: 'customer', // 顧客上乗せ → recover でも customer に上書き
      feeKind: 'preorder',
    });
  });

  it('flag OFF (既定): feeKind=storefront でも relayMutate に feeKind を載せない (完全 inert)', async () => {
    const user = userEvent.setup();
    // feeFlags.enableMobileOrderFee は beforeEach で false。
    setupJpycRelay();
    render(<CheckoutForm params={{ ...JPYC_PARAMS, feeKind: 'storefront' }} />);
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    const arg = relayMutate.mock.calls[0][0];
    expect(arg.feeKind).toBeUndefined(); // flag OFF → feeKind を渡さない
    // mobileGasMode 上書き無し → recover 経路は merchant 強制 (従来どおりの gas-recovery)。
    expect(arg.gasMode).toBe('merchant');
  });

});

// 第 9 回レビュー A-2: 受注 (/api/order/notify) は店の着金が 1 JPYC (ORDER_DUST_FLOOR_WEI) 未満の tx を 422 で断り、
// 受注の一覧に残さない。受注を送る会計 (同一 origin の notify を持つモバイル注文) に限り、署名の前に支払いを止めて
// 理由を出す。受注を送らない会計 (通常の /checkout・第三者の callback) は 0 < 受取 < 1 JPYC でも従来どおり払える。
describe('CheckoutForm — 注文でお店に届く額が 1 JPYC 未満なら署名の前に止める (A-2)', () => {
  const REASON = 'この注文はお店に届く額が 1 JPYC 未満のため、お支払いできません';
  const RECOVER_FORWARDER: Address = '0x1111111111111111111111111111111111111111';
  const ownNotify = () => `${window.location.origin}/api/order/notify?h=alice`;
  // MobileOrderView が組む注文の会計と同じ形 (@handle・利用料の種類・受付番号・同一 origin の notify)。
  const orderParams = (price: string, extra: Partial<CheckoutParams> = {}): CheckoutParams => ({
    ...JPYC_PARAMS,
    items: [{ name: 'あめ', qty: 1, price }],
    storeHandle: 'alice',
    feeKind: 'storefront',
    orderId: 'ord-dust',
    webhook: ownNotify(),
    ...extra,
  });
  function setupJpyc(route: 'relay-recover' | 'relay-free' | 'standard') {
    if (route !== 'standard') {
      vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
      vi.mocked(jpycForwarderFor).mockReturnValue(route === 'relay-recover' ? RECOVER_FORWARDER : null);
    }
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    setSmartAccount(false);
  }
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['relay-recover', 'standard'] as const)(
    '1 JPYC の商品 (利用料 ON・店負担 = お店に 0.99 JPYC) は払うボタンを止めて理由を出す (%s)',
    async (route) => {
      const user = userEvent.setup();
      const fetchSpy = vi.fn().mockResolvedValue(Response.json({ ok: true }));
      vi.stubGlobal('fetch', fetchSpy);
      feeFlags.enableMobileOrderFee = true;
      setupJpyc(route);
      render(<CheckoutForm params={orderParams('1', route === 'standard' ? { mode: 'standard' } : {})} />);

      expect(await screen.findByText(REASON)).toBeInTheDocument();
      const button = screen.getByRole('button', { name: /1 JPYC を支払う/ });
      expect(button).toBeDisabled();
      await user.click(button);
      // 署名にも、その前の注文の受付 (admission) にも進まない。
      expect(relayMutate).not.toHaveBeenCalled();
      expect(standardMutate).not.toHaveBeenCalled();
      expect(fetchSpy.mock.calls.map(([url]) => String(url))).not.toContain('/api/order/admission');
    },
  );

  it('recover の 2.5 JPYC の注文 (利用料 2 JPYC を引いてお店に 0.5 JPYC) は払うボタンを止めて理由を出す', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchSpy);
    setupJpyc('relay-recover');
    render(<CheckoutForm params={orderParams('2.5')} />);

    expect(await screen.findByText(REASON)).toBeInTheDocument();
    const button = screen.getByRole('button', { name: /2\.5 JPYC を支払う/ });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(relayMutate).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).not.toContain('/api/order/admission');
  });

  it.each([
    { name: 'ガス無料の relay・利用料なし', route: 'relay-free' as const, fee: false, extra: {} },
    { name: '事前注文・お客様が利用料を上乗せ', route: 'relay-recover' as const, fee: true, extra: { feeKind: 'preorder' as const, feePayer: 'customer' as const } },
  ])('お店にちょうど 1 JPYC 届く注文は止めずに署名へ進む ($name)', async ({ route, fee, extra }) => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchSpy);
    feeFlags.enableMobileOrderFee = fee;
    setupJpyc(route);
    render(<CheckoutForm params={orderParams('1', extra)} />);

    const button = await screen.findByRole('button', { name: /JPYC を支払う/ });
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByText(REASON)).toBeNull();
    await user.click(button);
    // 注文の受付 (admission) を通ってから、注文を束ねて署名へ進む (束縛の chunk を非同期で読むので待つ)。
    await waitFor(() => expect(relayMutate).toHaveBeenCalledOnce());
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toContain('/api/order/admission');
    expect(relayMutate.mock.calls[0][0]).toMatchObject({ merchant: MERCHANT, value: 10n ** 18n });
    expect(relayMutate.mock.calls[0][0].order).toMatchObject({ handle: 'alice', orderId: 'ord-dust' });
  });

  it.each([
    { name: '注文でない通常の /checkout', webhook: undefined },
    { name: '第三者の callback (受注を送らない)', webhook: 'https://shop.example.com/api/order/notify?h=alice' },
  ])('$name は 0 < 受取 < 1 JPYC (recover の 2.5 JPYC) でも従来どおり止めない', async ({ webhook }) => {
    const user = userEvent.setup();
    setupJpyc('relay-recover');
    render(
      <CheckoutForm
        params={{
          ...JPYC_PARAMS,
          items: [{ name: 'あめ', qty: 1, price: '2.5' }],
          ...(webhook ? { webhook } : {}),
        }}
      />,
    );

    const button = screen.getByRole('button', { name: /2\.5 JPYC を支払う/ });
    expect(button).toBeEnabled();
    expect(screen.queryByText(REASON)).toBeNull();
    await user.click(button);
    expect(relayMutate).toHaveBeenCalledOnce();
    expect(relayMutate.mock.calls[0][0]).toMatchObject({ merchant: MERCHANT, value: 25n * 10n ** 17n, gasMode: 'merchant' });
  });

  // 対象を決めるのは同一 origin の notify の有無で、@handle (storeHandle) の有無ではない (Codex SHOULD)。
  // 上の注文はどれも storeHandle と notify を両方持つので、この 2 本で片方ずつにした会計を直接確かめる。
  it('同一 origin の notify があれば storeHandle が無くても 0 < 受取 < 1 JPYC (recover の 2.5 JPYC) は止める', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchSpy);
    setupJpyc('relay-recover');
    render(
      <CheckoutForm
        params={{ ...JPYC_PARAMS, items: [{ name: 'あめ', qty: 1, price: '2.5' }], orderId: 'ord-dust', webhook: ownNotify() }}
      />,
    );

    expect(await screen.findByText(REASON)).toBeInTheDocument();
    const button = screen.getByRole('button', { name: /2\.5 JPYC を支払う/ });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(relayMutate).not.toHaveBeenCalled();
  });

  it('storeHandle だけで同一 origin の notify が無い会計 (受注を送らない) は 0 < 受取 < 1 JPYC でも払える', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchSpy);
    setupJpyc('relay-recover');
    render(<CheckoutForm params={orderParams('2.5', { webhook: undefined })} />);

    const button = screen.getByRole('button', { name: /2\.5 JPYC を支払う/ });
    expect(button).toBeEnabled();
    expect(screen.queryByText(REASON)).toBeNull();
    await user.click(button);
    // @handle の会計なので注文の受付 (admission) を通ってから署名へ進む。
    await waitFor(() => expect(relayMutate).toHaveBeenCalledOnce());
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toContain('/api/order/admission');
    expect(relayMutate.mock.calls[0][0]).toMatchObject({ merchant: MERCHANT, value: 25n * 10n ** 17n, gasMode: 'merchant' });
    expect(relayMutate.mock.calls[0][0].order).toBeUndefined();
  });
});

describe('CheckoutForm — F7 off-origin callback 開示', () => {
  it('第三者 host の success_url → 開示ノートに host を表示 (退役した webhook の host は出さない)', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          webhook: 'https://shop.example.com/hook',
          successUrl: 'https://thanks.evil.test/done',
        }}
      />,
    );
    const note = screen.getByText(/に移動します/);
    expect(note).toBeInTheDocument();
    expect(note.textContent).not.toContain('shop.example.com');
    expect(note.textContent).toContain('thanks.evil.test');
  });

  it('第三者 host が退役した webhook だけなら開示ノートは出さない (送らないので開示対象外)', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm params={{ ...USDC_PARAMS, webhook: 'https://shop.example.com/hook' }} />,
    );
    expect(screen.queryByText(/に移動します/)).toBeNull();
  });

  it('callback が無ければ開示ノートは出さない', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(<CheckoutForm params={USDC_PARAMS} />);
    expect(screen.queryByText(/に移動します/)).toBeNull();
  });

  it('同一 origin の callback のみ → 開示ノートは出さない', () => {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    render(
      <CheckoutForm
        params={{
          ...USDC_PARAMS,
          webhook: `${window.location.origin}/api/order/notify`,
        }}
      />,
    );
    expect(screen.queryByText(/に移動します/)).toBeNull();
  });
});

describe('A2c saved-order-only notification', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const savedParams = { ...JPYC_PARAMS, orderId: 'saved-id', webhook: `${location.origin}/api/order/notify?h=alice` };
  function setupRelayReady() {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
  }
  function savedRecord() {
    const dep = deploymentForSlug('jpyc', 'polygon');
    return resolveOrderDelivery(bindingFixture('free', { chainId: dep.chainId, tokenAddress: dep.address, merchant: MERCHANT, handle: 'alice', orderId: 'saved-id', items: [{ name: 'Saved Tea', qty: 1, price: '3000' }], statusToken: 's'.repeat(43), description: 'Saved Table', customerMemo: 'Saved memo' }, 3000n * 10n ** 18n).record, `0x${'ab'.repeat(32)}`);
  }
  function restored(record: OrderDelivery) {
    saveOrderDelivery(record);
    setRelayPayment('success', { txHash: record.txHash, orderDelivery: record, restoredIntent: record.intent });
  }
  async function realRelay() {
    const { useJpycEip3009Payment: actualHook } = await vi.importActual<typeof import('@/hooks/useJpycEip3009Payment')>('@/hooks/useJpycEip3009Payment');
    vi.mocked(useJpycEip3009Payment).mockImplementation(actualHook);
    return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  }
  function unresolvedRecord() {
    const { txHash: _hash, notifyBody: _body, ...saved } = savedRecord();
    const validBefore = String(Math.floor(Date.now() / 1000) + 300);
    return { ...saved, state: 'signed' as const, bind: { ...saved.bind, validBefore }, intent: { ...saved.intent, validBefore, issuedAt: Date.now() } };
  }
  it.each(['relay', 'standard', 'different-shop'] as const)('unresolved old payment scopes the %s checkout hold and notice', async (kind) => {
    // Fixture issuance, hook loading and recovery deadlines must share one clock.
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-24T00:00:00Z'));
    setupRelayReady(); const record = unresolvedRecord(); saveOrderDelivery(record);
    const holdUntil = Number(record.intent.validBefore) * 1000;
    const client = await realRelay();
    const statusReadTimes: number[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      statusReadTimes.push(Date.now());
      return Response.json({ ok: true, state: 'indeterminate' });
    });
    const params = { ...savedParams, orderId: 'new', ...(kind === 'standard' ? { mode: 'standard' as const } : {}), ...(kind === 'different-shop' ? { to: '0x9999999999999999999999999999999999999999' as Address } : {}) };
    const page = render(<QueryClientProvider client={client}><CheckoutForm params={params} /></QueryClientProvider>);
    // The notice precedes the lazy recovery import. Await its timers being installed;
    // vi.waitFor would advance time while that import is still racing real I/O.
    await act(async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(kind === 'different-shop' ? '以前のお支払いを確認中です。このお店へのお支払いは続けられます。' : '前回の支払いを確認中です。まだ支払い直さないでください。')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: /JPYC を支払う/ });
    if (kind === 'different-shop') expect(button).toBeEnabled(); else expect(button).toBeDisabled();
    expect(screen.queryByText('お支払いが完了しました')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(holdUntil - Date.now() - 1));
    if (kind === 'different-shop') expect(button).toBeEnabled(); else expect(button).toBeDisabled();
    expect(screen.getByText(kind === 'different-shop' ? '以前のお支払いを確認中です。このお店へのお支払いは続けられます。' : '前回の支払いを確認中です。まだ支払い直さないでください。')).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(statusReadTimes.at(-1)).toBe(holdUntil);
    // #767 Codex 再レビュー P1: 端末の時計の期限で読めない (indeterminate) 結果は、チェーンの結果ではないので同じ店の保留を
    // 外さない (旧署名がまだ成立しうるのに新しい署名を許すと二重払い)。別の店は従来どおり払える。
    if (kind === 'different-shop') expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeEnabled();
    else expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeDisabled();
    expect(screen.getByText(kind === 'different-shop' ? '以前のお支払いを確認中です。このお店へのお支払いは続けられます。' : '前回の支払いを確認中です。まだ支払い直さないでください。')).toBeInTheDocument();
    expect(screen.queryByText('お支払いが完了しました')).toBeNull();
    expect(latestOrderDelivery().kind).toBe('ready');
    expect(fetchSpy.mock.calls.every(([url]) => url === '/api/relay/jpyc/status')).toBe(true);
    page.unmount(); client.clear(); fetchSpy.mockRestore(); vi.useRealTimers();
  });
  // Round 4 regression list: wake exactly at expiry and keep the button/confirming notice while
  // the read runs. A settled read delivers only the old order and lifts the hold; an unreadable
  // or unproven read (no finalized expiry proof) keeps the hold (#767 Codex re-review P1).
  it.each(['unused', 'indeterminate', 'network', 'timeout', 'settled'] as const)('expiry read holds payment until %s completes and updates the notice', async (outcome) => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-24T00:00:00Z'));
    setupRelayReady(); const record = unresolvedRecord(); saveOrderDelivery(record);
    const expiry = Number(record.intent.validBefore) * 1000;
    const { usePublicClient } = await import('wagmi');
    mockHook(usePublicClient, { waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: 'success' }) });
    const client = await realRelay();
    let finishRead!: () => void;
    const expiryReads: number[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url !== '/api/relay/jpyc/status') return Response.json({ ok: true });
      if (Date.now() < expiry) return Response.json({ ok: true, state: 'indeterminate' });
      expiryReads.push(Date.now());
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
        finishRead = () => outcome === 'network' ? reject(new Error('offline')) : resolve(Response.json({ ok: true, state: outcome, ...(outcome === 'settled' ? { txHash: `0x${'ab'.repeat(32)}` } : {}) }));
      });
    });
    const page = render(<QueryClientProvider client={client}><CheckoutForm params={{ ...savedParams, orderId: 'new' }} /></QueryClientProvider>);
    // Await this mount's lazy recovery timers even when no earlier test loaded the chunk.
    await act(async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('前回の支払いを確認中です。まだ支払い直さないでください。')).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(expiry - Date.now() - 1));
    expect(expiryReads).toEqual([]);
    expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeDisabled();
    expect(screen.getByText('前回の支払いを確認中です。まだ支払い直さないでください。')).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(expiryReads).toEqual([expiry]);
    expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeDisabled();
    expect(screen.getByText('前回の支払いを確認中です。まだ支払い直さないでください。')).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(9999));
    expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeDisabled();
    await act(async () => outcome === 'timeout' ? vi.advanceTimersByTimeAsync(1) : finishRead());
    expect(screen.queryByText('お支払いが完了しました')).toBeNull();
    if (outcome === 'settled') {
      expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeEnabled();
      expect(screen.queryByText('前回の支払いを確認中です。まだ支払い直さないでください。')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(0));
      const notify = fetchSpy.mock.calls.find(([url]) => url !== '/api/relay/jpyc/status');
      expect(notify?.[1]?.body).toBe(resolveOrderDelivery(record, `0x${'ab'.repeat(32)}`).notifyBody);
      expect(latestOrderDelivery()).toEqual({ kind: 'empty' });
    } else {
      expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeDisabled();
      expect(screen.getByText('前回の支払いを確認中です。まだ支払い直さないでください。')).toBeInTheDocument();
      expect(latestOrderDelivery().kind).toBe('ready');
    }
    page.unmount(); client.clear(); vi.mocked(usePublicClient).mockReset();
  });
  it('background signed recovery registers the old order without adopting its completion', async () => {
    setupRelayReady(); const record = unresolvedRecord(); saveOrderDelivery(record);
    const { usePublicClient } = await import('wagmi');
    mockHook(usePublicClient, { waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: 'success' }) });
    const client = await realRelay(); vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => Response.json(url === '/api/relay/jpyc/status' ? { ok: true, state: 'settled', txHash: `0x${'ab'.repeat(32)}` } : { ok: true }));
    const page = render(<QueryClientProvider client={client}><CheckoutForm params={{ ...savedParams, orderId: 'new' }} /></QueryClientProvider>);
    await vi.waitFor(async () => {
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(latestOrderDelivery()).toEqual({ kind: 'empty' });
    }, { timeout: 2000, interval: 10 });
    const notify = fetchSpy.mock.calls.find(([url]) => url === `${location.origin}/api/order/notify?h=alice`);
    expect(notify?.[1]?.body).toBe(resolveOrderDelivery(record, `0x${'ab'.repeat(32)}`).notifyBody);
    expect(screen.queryByText('お支払いが完了しました')).toBeNull();
    expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeEnabled();
    page.unmount(); client.clear(); fetchSpy.mockRestore(); vi.mocked(usePublicClient).mockReset(); vi.useRealTimers();
  });
  it('finishing a second background recovery cannot strand the first notification notice', async () => {
    setupRelayReady(); const first = savedRecord(); saveOrderDelivery(first);
    const f = bindingFixture('free', { ...first.order, orderId: 'second-old' }, 3000n * 10n ** 18n);
    const validBefore = String(Math.floor(Date.now() / 1000) + 300);
    saveOrderDelivery({ ...f.record, bind: { ...f.bind, validBefore }, intent: { ...f.record.intent, validBefore, issuedAt: Date.now() } });
    const { usePublicClient } = await import('wagmi');
    mockHook(usePublicClient, { waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: 'success' }) });
    const client = await realRelay(); vi.useFakeTimers();
    let acknowledgeFirst!: (response: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/relay/jpyc/status') return Response.json({ ok: true, state: 'settled', txHash: `0x${'cd'.repeat(32)}` });
      if (JSON.parse(init!.body as string).orderId === first.order.orderId) return new Promise((resolve) => { acknowledgeFirst = resolve; });
      return Response.json({ ok: true });
    });
    const page = render(<QueryClientProvider client={client}><CheckoutForm params={{ ...savedParams, orderId: 'new' }} /></QueryClientProvider>);
    await vi.waitFor(async () => {
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText('前回の支払いを確認中です。まだ支払い直さないでください。')).toBeInTheDocument();
    }, { timeout: 2000, interval: 10 });
    expect(screen.queryByText('以前の注文の登録が保留中です。このお支払いは続けられます。')).toBeNull();
    await vi.waitFor(async () => {
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(fetchSpy.mock.calls.filter(([url]) => url !== '/api/relay/jpyc/status')).toHaveLength(2);
    }, { timeout: 2000, interval: 10 });
    await act(async () => acknowledgeFirst(Response.json({ ok: true })));
    expect(latestOrderDelivery()).toEqual({ kind: 'empty' });
    expect(screen.queryByText('以前の注文の登録が保留中です。このお支払いは続けられます。')).toBeNull();
    expect(screen.queryByText('お支払いが完了しました')).toBeNull();
    page.unmount(); client.clear(); fetchSpy.mockRestore(); vi.mocked(usePublicClient).mockReset(); vi.useRealTimers();
  });
  it.each(['', '?h=alice&h=bob'])('invalid notify handle %s shows the existing URL error instead of storage advice', async (query) => {
    setupRelayReady(); const user = userEvent.setup();
    render(<CheckoutForm params={{ ...JPYC_PARAMS, webhook: `${location.origin}/api/order/notify${query}` }} />);
    await user.click(screen.getByRole('button', { name: /JPYC を支払う/ }));
    expect(screen.getByText('Checkout URL が不正です')).toBeInTheDocument();
    expect(screen.queryByText(/注文の復元情報をこのブラウザに保存できない/)).toBeNull();
    expect(relayMutate).not.toHaveBeenCalled();
  });
  it('a corrupt order slot does not show a cannot-start alert on a third-party checkout', async () => {
    const { ORDER_DELIVERY_KEY } = await import('@/lib/orderDelivery');
    setupRelayReady(); sessionStorage.setItem(ORDER_DELIVERY_KEY, 'corrupt');
    const client = await realRelay();
    const page = render(<QueryClientProvider client={client}><CheckoutForm params={{ ...JPYC_PARAMS, webhook: 'https://third.example/hook' }} /></QueryClientProvider>);
    await waitFor(() => expect(vi.mocked(useJpycEip3009Payment).mock.results.at(-1)?.value.isRestoring).toBe(false));
    expect(screen.queryByText(/注文の復元情報をこのブラウザに保存できない/)).toBeNull();
    expect(screen.queryByText(/以前の注文の復元情報を読み込めませんでした/)).toBeNull();
    expect(screen.getByRole('button', { name: /JPYC を支払う/ })).toBeEnabled();
    page.unmount(); client.clear();
  });
  it.each(['relay', 'standard', 'usdc'])('load warning is scoped for %s own-origin checkout', async (kind) => {
    const { ORDER_DELIVERY_KEY } = await import('@/lib/orderDelivery');
    setupRelayReady(); sessionStorage.setItem(ORDER_DELIVERY_KEY, 'corrupt');
    if (kind === 'usdc') { vi.mocked(resolveJpycGaslessProvider).mockReturnValue('pimlico-7702'); setAccount({ connected: true, chainId: baseSepolia.id }); setSmartAccount(true); setGasQuote('ready', 0n); }
    const client = await realRelay();
    const params = { ...(kind === 'usdc' ? USDC_PARAMS : savedParams), webhook: `${location.origin}/api/order/notify?h=alice`, ...(kind === 'standard' ? { mode: 'standard' as const } : {}) };
    const page = render(<QueryClientProvider client={client}><CheckoutForm params={params} /></QueryClientProvider>);
    await waitFor(() => expect(vi.mocked(useJpycEip3009Payment).mock.results.at(-1)?.value.isRestoring).toBe(false));
    expect(!!screen.queryByText(/以前の注文の復元情報を読み込めませんでした/)).toBe(kind === 'relay');
    expect(screen.queryByText(/注文の復元情報をこのブラウザに保存できない/)).toBeNull();
    page.unmount(); client.clear();
  });
  it('a real pre-broadcast save failure retains the cannot-start wording', () => {
    setupRelayReady(); setRelayPayment('error', { errMsg: 'order_binding_storage_unavailable' });
    render(<CheckoutForm params={savedParams} />);
    expect(screen.getByText(/注文の復元情報をこのブラウザに保存できない/)).toBeInTheDocument();
    expect(screen.queryByText(/以前の注文の復元情報を読み込めませんでした/)).toBeNull();
  });
  it('a changed cart total with the same orderId cannot adopt the previous completion', async () => {
    setupRelayReady(); saveOrderDelivery(savedRecord()); const client = await realRelay();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    const page = render(<QueryClientProvider client={client}><CheckoutForm params={{ ...savedParams, items: [{ name: 'New cart', qty: 1, price: '4000' }] }} /></QueryClientProvider>);
    await waitFor(() => expect(latestOrderDelivery()).toEqual({ kind: 'empty' }));
    expect(screen.queryByText('お支払いが完了しました')).toBeNull();
    expect(screen.getByRole('button', { name: /4000 JPYC を支払う/ })).toBeEnabled();
    expect(fetchSpy.mock.calls.every(([url]) => url === `${location.origin}/api/order/notify?h=alice`)).toBe(true);
    page.unmount(); client.clear(); fetchSpy.mockRestore();
  });
  it('restored matching includes customer-paid mobile fees in the total', async () => {
    setupRelayReady(); feeFlags.enableMobileOrderFee = true;
    const dep = deploymentForSlug('jpyc', 'polygon');
    const f = bindingFixture('recover', { ...savedRecord().order, chainId: dep.chainId, tokenAddress: dep.address }, 3000n * 10n ** 18n, 90n * 10n ** 18n);
    const record = resolveOrderDelivery(f.record, `0x${'ab'.repeat(32)}`); restored(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    render(<CheckoutForm params={{ ...savedParams, feeKind: 'preorder', feePayer: 'customer' }} />);
    await waitFor(() => expect(latestOrderDelivery()).toEqual({ kind: 'empty' }));
    expect(screen.getByText('お支払いが完了しました')).toBeInTheDocument(); fetchSpy.mockRestore();
  });
  it('freezes orderId/status/memo before signing and never attaches them to third-party callbacks', async () => {
    const user = userEvent.setup(); setupRelayReady();
    feeFlags.enableOrderPickup = true;
    sessionStorage.setItem('openpay:order-memo:fixed', 'before signing');
    const { unmount } = render(<CheckoutForm params={{ ...JPYC_PARAMS, orderId: 'fixed', webhook: `${location.origin}/api/order/notify?h=alice` }} />);
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    // 署名までに注文の束縛 (lib/orderBind) を非同期で読む。並列実行の負荷で遅れても落ちないよう、呼ばれるまで待つ。
    await waitFor(() => expect(relayMutate).toHaveBeenCalledOnce());
    const order = relayMutate.mock.calls[0][0].order;
    expect(order).toMatchObject({ orderId: 'fixed', customerMemo: 'before signing', handle: 'alice' });
    expect(isOrderTokenLike(order.statusToken)).toBe(true);
    unmount(); setupRelayReady(); relayMutate.mockClear();
    render(<CheckoutForm params={{ ...JPYC_PARAMS, webhook: 'https://third.example/api/order/notify?h=alice' }} />);
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    // 署名までに注文の束縛 (lib/orderBind) を非同期で読む。並列実行の負荷で遅れても落ちないよう、呼ばれるまで待つ。
    await waitFor(() => expect(relayMutate).toHaveBeenCalledOnce());
    expect(relayMutate.mock.calls[0][0].order).toBeUndefined();
  });
  it('lazy binding chunk loading cannot turn repeated submit clicks into two payments', async () => {
    const actual = await vi.importActual<typeof import('@/lib/orderBind')>('@/lib/orderBind');
    let release!: () => void;
    const loaded = vi.fn();
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.doMock('@/lib/orderBind', async () => { loaded(); await gate; return actual; });
    try {
      setupRelayReady();
      render(<CheckoutForm params={{ ...JPYC_PARAMS, webhook: `${location.origin}/api/order/notify?h=alice` }} />);
      const button = screen.getByRole('button', { name: /を支払う/ });
      fireEvent.click(button); fireEvent.click(button);
      await waitFor(() => expect(loaded).toHaveBeenCalledOnce());
      expect(relayMutate).not.toHaveBeenCalled();
      await act(async () => release());
      await waitFor(() => expect(relayMutate).toHaveBeenCalledOnce());
    } finally { release(); vi.doUnmock('@/lib/orderBind'); }
  });
  it('generates a nonempty orderId before signing when absent', async () => {
    const user = userEvent.setup(); setupRelayReady();
    render(<CheckoutForm params={{ ...JPYC_PARAMS, orderId: undefined, webhook: `${location.origin}/api/order/notify?h=alice` }} />);
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    // 署名までに注文の束縛 (lib/orderBind) を非同期で読む。並列実行の負荷で遅れても落ちないよう、呼ばれるまで待つ。
    await waitFor(() => expect(relayMutate).toHaveBeenCalled());
    expect(relayMutate.mock.calls[0][0].order.orderId.length).toBeGreaterThan(0);
  });
  it('a matching saved checkout can recover its original notification after route flags change', async () => {
    const record = savedRecord(); setupRelayReady(); restored(record);
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('pimlico-7702');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    render(<CheckoutForm params={savedParams} />);
    await waitFor(() => expect(latestOrderDelivery()).toEqual({ kind: 'empty' }));
    expect(fetchSpy.mock.calls[0][0]).toBe(`${location.origin}/api/order/notify?h=alice`);
    expect(fetchSpy.mock.calls[0][1]?.body).toBe(record.notifyBody);
    expect(relayMutate).not.toHaveBeenCalled(); fetchSpy.mockRestore();
  });
  it.each(['different-shop', 'third-party'] as const)('a retryable old notify cannot take over a %s checkout', async (kind) => {
    const record = savedRecord(); setupRelayReady(); restored(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error: 'rpc_error' }, { status: 503 }));
    const first = render(<CheckoutForm params={{ ...JPYC_PARAMS, orderId: record.order.orderId, webhook: `${location.origin}/api/order/notify?h=alice` }} />);
    expect(await screen.findByRole('button', { name: '注文登録を再試行' })).toBeInTheDocument();
    first.unmount();
    const { useJpycEip3009Payment: actualHook } = await vi.importActual<typeof import('@/hooks/useJpycEip3009Payment')>('@/hooks/useJpycEip3009Payment');
    vi.mocked(useJpycEip3009Payment).mockImplementation(actualHook);
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('pimlico-7702');
    setSmartAccount(true); setGasQuote('ready', 0n);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const params = { ...JPYC_PARAMS, orderId: 'new-order', ...(kind === 'different-shop' ? { to: '0x9999999999999999999999999999999999999999' as Address, webhook: `${location.origin}/api/order/notify?h=bob` } : { webhook: 'https://third.example/hook' }) };
    const next = render(<QueryClientProvider client={client}><CheckoutForm params={params} /></QueryClientProvider>);
    expect(await screen.findByText('以前の注文の登録が保留中です。このお支払いは続けられます。')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeEnabled());
    expect(screen.queryByText('お支払いが完了しました')).toBeNull();
    expect(screen.queryByText('saved-id')).toBeNull();
    expect(screen.queryByText(/再度支払わず/)).toBeNull();
    expect(fetchSpy.mock.calls.every(([url]) => url === `${location.origin}/api/order/notify?h=alice`)).toBe(true);
    next.unmount(); client.clear(); fetchSpy.mockRestore();
  });
  it.each([200, 400])('a safe background notification with HTTP %s cannot complete or redirect the current checkout', async (status) => {
    const record = savedRecord(); saveOrderDelivery(record); setupRelayReady();
    const { useJpycEip3009Payment: actualHook } = await vi.importActual<typeof import('@/hooks/useJpycEip3009Payment')>('@/hooks/useJpycEip3009Payment');
    vi.mocked(useJpycEip3009Payment).mockImplementation(actualHook);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(
      status === 200 ? { ok: true } : { error: 'invalid_handle' }, { status },
    ));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const next = render(<QueryClientProvider client={client}><CheckoutForm params={{ ...JPYC_PARAMS,
      orderId: 'new-order', webhook: 'https://third.example/hook', successUrl: 'https://third.example/success',
    }} /></QueryClientProvider>);
    await waitFor(() => expect(latestOrderDelivery()).toEqual({ kind: 'empty' }));
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0][0]).toBe(`${location.origin}/api/order/notify?h=alice`);
    expect(fetchSpy.mock.calls[0][1]?.body).toBe(record.notifyBody);
    expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeEnabled();
    expect(screen.queryByText('お支払いが完了しました')).toBeNull();
    expect(screen.queryByRole('button', { name: '今すぐ確認ページへ' })).toBeNull();
    expect(screen.queryByText(/再度支払わず/)).toBeNull();
    expect(!!screen.queryByText('以前の注文を登録できませんでした。そのお店のスタッフに支払い履歴またはトランザクションを提示してください。')).toBe(status === 400);
    expect(screen.queryByText('以前の注文の登録が保留中です。このお支払いは続けられます。')).toBeNull();
    next.unmount(); client.clear(); fetchSpy.mockRestore();
  });
  it.each([
    [400, 'invalid_handle', false], [413, 'payload_too_large', false],
    [429, 'rate_limited', true], [422, 'no_matching_transfer', false],
    [422, 'amount_too_low', false], [422, 'tx_reverted', false], [422, 'tx_not_found', true],
    [500, 'internal_error', true], [503, 'rpc_error', true], [409, 'reserved_order', false],
  ] as const)('notify %s %s has retryable=%s', async (status, error, retryable) => {
    const record = savedRecord(); setupRelayReady(); restored(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: false, error }, { status }));
    render(<CheckoutForm params={{ ...JPYC_PARAMS, orderId: record.order.orderId, webhook: `${location.origin}/api/order/notify?h=alice` }} />);
    expect(await screen.findByText(/再度支払わず/)).toBeInTheDocument();
    expect(latestOrderDelivery().kind).toBe(retryable ? 'ready' : 'empty');
    expect(!!screen.queryByRole('button', { name: '注文登録を再試行' })).toBe(retryable);
    expect(fetchSpy).toHaveBeenCalledOnce(); expect(relayMutate).not.toHaveBeenCalled(); fetchSpy.mockRestore();
  });
  it('pickup OFF fixes an explicit empty token before signing', async () => {
    const user = userEvent.setup(); setupRelayReady(); feeFlags.enableOrderPickup = false;
    render(<CheckoutForm params={{ ...JPYC_PARAMS, webhook: `${location.origin}/api/order/notify?h=alice` }} />);
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    // 署名までに注文の束縛 (lib/orderBind) を非同期で読む。並列実行の負荷で遅れても落ちないよう、呼ばれるまで待つ。
    await waitFor(() => expect(relayMutate).toHaveBeenCalledOnce());
    expect(relayMutate.mock.calls[0][0].order.statusToken).toBe('');
  });
  it('lost acknowledgement retains the opening; manual notification retry sends identical bytes and clears only on ok:true', async () => {
    const user = userEvent.setup(); const record = savedRecord(); setupRelayReady(); restored(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('lost acknowledgement')).mockResolvedValueOnce(Response.json({ ok: true, duplicate: true }));
    render(<CheckoutForm params={savedParams} />);
    const retry = await screen.findByRole('button', { name: '注文登録を再試行' });
    expect(latestOrderDelivery().kind).toBe('ready');
    expect(screen.getByText(/再度支払わず/)).toBeInTheDocument();
    await user.click(retry);
    await waitFor(() => expect(latestOrderDelivery()).toEqual({ kind: 'empty' }));
    expect(fetchSpy.mock.calls.map(([, init]) => init?.body)).toEqual([record.notifyBody, record.notifyBody]);
    expect(relayMutate).not.toHaveBeenCalled(); fetchSpy.mockRestore();
  });
  it.each(['order_binding_mismatch', 'tx_too_old', 'merchant_mismatch', 'handle_not_found', 'reserved_order'])('%s terminates delivery without automatic retry or a new authorization', async (error) => {
    const record = savedRecord(); setupRelayReady(); restored(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: false, error }, { status: error === 'reserved_order' ? 409 : error === 'merchant_mismatch' ? 403 : error === 'handle_not_found' ? 404 : 422 }));
    const previous = render(<CheckoutForm params={savedParams} />);
    expect(await screen.findByText(/再度支払わず/)).toBeInTheDocument();
    expect(latestOrderDelivery().kind).toBe('empty'); expect(fetchSpy).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: '注文登録を再試行' })).toBeNull();
    expect(relayMutate).not.toHaveBeenCalled();
    previous.unmount(); fetchSpy.mockClear();
    const { useJpycEip3009Payment: actualHook } = await vi.importActual<typeof import('@/hooks/useJpycEip3009Payment')>('@/hooks/useJpycEip3009Payment');
    vi.mocked(useJpycEip3009Payment).mockImplementation(actualHook);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const next = render(<QueryClientProvider client={client}><CheckoutForm params={{ ...JPYC_PARAMS, orderId: 'new-checkout', webhook: `${location.origin}/api/order/notify?h=alice` }} /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeEnabled());
    expect(screen.queryByText(/再度支払わず/)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(useJpycEip3009Payment).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ restoreOrderDelivery: true, orderContext: expect.objectContaining({ orderId: 'new-checkout' }) }));
    next.unmount(); client.clear(); fetchSpy.mockRestore();
  });
  it('bindingConflict ends delivery with staff assistance and no status link or redirect', async () => {
    const record = savedRecord(); setupRelayReady(); restored(record);
    feeFlags.enableOrderPickup = true;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true, duplicate: true, bindingConflict: true }));
    render(<CheckoutForm params={{ ...savedParams, successUrl: 'https://third.example/success' }} />);
    expect(await screen.findByText(/再度支払わず/)).toBeInTheDocument();
    expect(latestOrderDelivery()).toEqual({ kind: 'empty' });
    expect(screen.queryByRole('button', { name: '今すぐ確認ページへ' })).toBeNull();
    expect(document.querySelector('a[href*="/order/status"]')).toBeNull();
    expect(relayMutate).not.toHaveBeenCalled(); fetchSpy.mockRestore();
  });
  it('bound relay keeps checkout.success telemetry and enables successUrl only after acknowledgement', async () => {
    const user = userEvent.setup(); setupRelayReady();
    let acknowledge!: (response: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => { acknowledge = resolve; }));
    const makeUi = () => <CheckoutForm params={{ ...JPYC_PARAMS, webhook: `${location.origin}/api/order/notify?h=alice`, successUrl: 'https://third.example/success' }} />;
    const { rerender } = render(makeUi());
    await submitRelayThenSucceed(user, rerender, makeUi, { txHash: `0x${'e'.repeat(64)}`, variables: { merchant: MERCHANT, value: 3000n * 10n ** 18n } });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce());
    expect(logger.info).toHaveBeenCalledWith('checkout.success', expect.objectContaining({ merchant: MERCHANT, token: 'jpyc' }));
    expect(vi.mocked(logger.info).mock.calls.filter(([event]) => event === 'checkout.success')).toHaveLength(1);
    const saved = latestOrderDelivery();
    if (saved.kind !== 'ready') throw new Error('missing opening');
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(saved.record.bind.secret);
    expect(screen.queryByRole('button', { name: '今すぐ確認ページへ' })).toBeNull();
    await act(async () => acknowledge(Response.json({ ok: true })));
    expect(await screen.findByRole('button', { name: '今すぐ確認ページへ' })).toBeInTheDocument();
    expect(latestOrderDelivery()).toEqual({ kind: 'empty' }); fetchSpy.mockRestore();
  });
  it('a lingering record does not suppress this attempt’s successUrl, and the retired third-party webhook is never sent', async () => {
    const user = userEvent.setup(); setupRelayReady();
    const record = savedRecord();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    const makeUi = () => <CheckoutForm params={{ ...JPYC_PARAMS, webhook: 'https://third.example/hook', successUrl: 'https://third.example/success' }} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    setRelayPayment('success', { txHash: `0x${'e'.repeat(64)}`, orderDelivery: record });
    rerender(makeUi());
    expect(await screen.findByRole('button', { name: '今すぐ確認ページへ' })).toBeInTheDocument();
    await act(async () => Promise.resolve());
    // 第三者 webhook (R1) は退役: 外部 URL へは送らない (saved record の secret の漏れ先も無い)。
    expect(externalFetchUrls(fetchSpy)).toEqual([]);
    expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain(record.bind.secret);
    fetchSpy.mockRestore();
  });
  it('409 processing retries only identical persisted bytes', async () => {
    const record = savedRecord(); setupRelayReady(); restored(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ ok: false, error: 'processing' }, { status: 409 })).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<CheckoutForm params={savedParams} />);
    await waitFor(() => expect(latestOrderDelivery()).toEqual({ kind: 'empty' }));
    expect(fetchSpy.mock.calls.map(([, init]) => init?.body)).toEqual([record.notifyBody, record.notifyBody]);
    fetchSpy.mockRestore();
  });
  it.each([503, 200])('HTTP %s without an acknowledgement follows the retryable classification', async (status) => {
    const record = savedRecord(); setupRelayReady(); restored(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: false }, { status }));
    render(<CheckoutForm params={savedParams} />);
    expect(await screen.findByText(/再度支払わず/)).toBeInTheDocument();
    expect(latestOrderDelivery().kind).toBe(status >= 500 ? 'ready' : 'empty');
    expect(fetchSpy).toHaveBeenCalledOnce(); expect(relayMutate).not.toHaveBeenCalled(); fetchSpy.mockRestore();
  });
  it('exhausted processing retries retain the snapshot and never request payment again', async () => {
    vi.useFakeTimers();
    const record = savedRecord(); setupRelayReady(); restored(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: false, error: 'processing' }, { status: 409 }));
    render(<CheckoutForm params={savedParams} />);
    await act(async () => vi.advanceTimersByTimeAsync(141_000));
    expect(fetchSpy).toHaveBeenCalledTimes(7);
    expect(new Set(fetchSpy.mock.calls.map(([, init]) => init?.body))).toEqual(new Set([record.notifyBody]));
    expect(latestOrderDelivery().kind).toBe('ready'); expect(relayMutate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '注文登録を再試行' })).toBeInTheDocument();
    fetchSpy.mockRestore(); vi.useRealTimers();
  });
  it('a mismatched recovered hash never notifies a saved order', async () => {
    const record = savedRecord(); setupRelayReady(); restored(record);
    setRelayPayment('success', { txHash: `0x${'cd'.repeat(32)}`, orderDelivery: record, restoredIntent: record.intent });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(<CheckoutForm params={savedParams} />);
    await act(async () => {});
    expect(fetchSpy).not.toHaveBeenCalled(); expect(latestOrderDelivery().kind).toBe('ready'); fetchSpy.mockRestore();
  });
});

// R14 (Phase 6): 内訳行の描画 fixture。行の抽出前に移動前のコードで捕捉し、ja/en × 負担者 ×
// gas 提供者 × モバイル注文/レジ × Arc の section outerHTML を固定する (PaymentForm.test と同型・
// 開いた InfoTooltip の id は乱数なので正規化)。
// 2026-10-30 再採取 (全レビュー第 8 回 D-2): InfoTooltip のボタンの aria-label を「{行のラベル} の詳細」/
// 「{label} details」の固定に、class に押せる範囲 (relative・after:absolute・after:-inset-[5px]) を足したので撮り直した。
// 旧 snapshot と新 snapshot をこの 2 属性だけ正規化して比べると全件一致し (他の DOM は不変)、各ボタンの名前は
// 直前の dt のラベル + 接尾辞と一致することを確かめた。
describe('CheckoutForm — R14 内訳行 fixture (ja/en)', () => {
  const RECOVER_FORWARDER = '0x1111111111111111111111111111111111111111';
  function usdcReady() {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(500_000_000n);
    setSmartAccount(true);
  }
  function jpycReady() {
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
  }
  function relay(recover: boolean) {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    vi.mocked(jpycForwarderFor).mockReturnValue(recover ? RECOVER_FORWARDER : null);
    jpycReady();
  }
  const cases: Array<[string, () => CheckoutParams]> = [
    ['usdc sponsorship / customer gas', () => { usdcReady(); setGasQuote('ready', 50_000n); return USDC_PARAMS; }],
    ['usdc erc20 / customer gas', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); usdcReady(); setGasQuote('ready', 100_000n); return USDC_PARAMS; }],
    ['usdc erc20 / merchant gas', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); usdcReady(); setGasQuote('ready', 100_000n); return { ...USDC_PARAMS, gas: 'merchant' }; }],
    ['usdc circle / customer gas', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); vi.mocked(resolveUsdcGaslessProvider).mockReturnValue('circle'); usdcReady(); setCircleQuote('ready', { gasAmount: 60_000n, permitAmount: 55_060_000n }); return USDC_PARAMS; }],
    ['usdc gas quote pending', () => { vi.mocked(resolvePaymasterMode).mockReturnValue('erc20'); usdcReady(); setGasQuote('pending'); return USDC_PARAMS; }],
    ['usdc standard', () => { usdcReady(); return { ...USDC_PARAMS, mode: 'standard' }; }],
    ['usdc Arc standard', () => { usdcReady(); return { ...USDC_PARAMS, chain: 'arc', mode: 'standard' }; }],
    ['jpyc sponsorship (non relay)', () => { jpycReady(); setGasQuote('ready', 0n); return JPYC_PARAMS; }],
    ['jpyc relay free', () => { relay(false); return JPYC_PARAMS; }],
    ['jpyc relay recover / merchant gas', () => { relay(true); return { ...JPYC_PARAMS, gas: 'merchant' }; }],
    ['jpyc standard', () => { jpycReady(); return { ...JPYC_PARAMS, mode: 'standard' }; }],
    ['mobile storefront (relay recover, merchant pays fee)', () => { feeFlags.enableMobileOrderFee = true; relay(true); return { ...JPYC_PARAMS, feeKind: 'storefront' }; }],
    ['mobile preorder (relay recover, customer pays fee)', () => { feeFlags.enableMobileOrderFee = true; relay(true); return { ...JPYC_PARAMS, feeKind: 'preorder', feePayer: 'customer' }; }],
    ['mobile storefront standard', () => { feeFlags.enableMobileOrderFee = true; jpycReady(); return { ...JPYC_PARAMS, feeKind: 'storefront', mode: 'standard' }; }],
  ];
  describe.each(['ja', 'en'] as const)('%s', (locale) => {
    it.each(cases)('%s', (_name, setup) => {
      const params = setup();
      const { container } = render(<CheckoutForm params={params} />, { locale });
      const section = container.querySelector('dl')!.closest('section')!;
      expect(section.outerHTML).toMatchSnapshot('closed');
      for (const button of Array.from(section.querySelectorAll('dl button'))) fireEvent.click(button);
      expect(section.outerHTML.replace(/tip-[a-z0-9]+/g, 'tip-ID')).toMatchSnapshot('tooltips open');
    });
  });
});

// R14 (Phase 6): click 時の競合。policy の抽出前に移動前のコードで捕捉。@handle 注文の admission は
// await を挟むため、(1) 同一 gesture の二重 click は ref で 1 回に絞り、(2) await 後は最新の
// paymentReady (接続・chain・同一店舗 hold 等) を読み直して stale な署名を止める。
describe('CheckoutForm — R14 admission の二重送信と await 後の再確認', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  function deferredAdmission() {
    const pending: Array<(response: Response) => void> = [];
    const fetchSpy = vi.fn((input: RequestInfo | URL) => String(input) === '/api/order/admission'
      ? new Promise<Response>((resolve) => { pending.push(resolve); })
      : Promise.resolve(Response.json({})));
    vi.stubGlobal('fetch', fetchSpy);
    const admissionCalls = () => fetchSpy.mock.calls.filter(([input]) => String(input) === '/api/order/admission').length;
    return { admissionCalls, admit: () => pending.shift()!(Response.json({ ok: true })) };
  }
  async function settle() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  const USDC_HANDLE: CheckoutParams = { ...USDC_PARAMS, storeHandle: 'coffee_shop', feeKind: 'preorder' };
  const JPYC_HANDLE: CheckoutParams = { ...JPYC_PARAMS, storeHandle: 'coffee_shop', feeKind: 'storefront' };
  function usdcReady() {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
  }

  it('同一 gesture の二重 click (再描画前) は admission 1 回・mutate 1 回', async () => {
    usdcReady();
    const { admissionCalls, admit } = deferredAdmission();
    render(<CheckoutForm params={USDC_HANDLE} />);
    const button = screen.getByRole('button', { name: /を支払う/ });
    act(() => { button.click(); button.click(); });
    expect(admissionCalls()).toBe(1);
    // admission 待ちの再描画後は canSubmit (受付中) でボタン自体が閉じる。
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(admissionCalls()).toBe(1);
    admit();
    await settle();
    expect(mutate).toHaveBeenCalledOnce();
  });

  it.each([false, true])('admission の await 中に chain が切り替わったら署名へ進まない (切替=%s)', async (switched) => {
    usdcReady();
    const { admissionCalls, admit } = deferredAdmission();
    const view = render(<CheckoutForm params={USDC_HANDLE} />);
    fireEvent.click(screen.getByRole('button', { name: /を支払う/ }));
    expect(admissionCalls()).toBe(1);
    if (switched) setAccount({ connected: true, chainId: polygonAmoy.id });
    view.rerender(<CheckoutForm params={USDC_HANDLE} />);
    admit();
    await settle();
    expect(mutate).toHaveBeenCalledTimes(switched ? 0 : 1);
    expect(screen.queryByText('ただいま注文を受け付けていません')).toBeNull();
  });

  it.each([false, true])('admission の await 中に wallet が切断されたら署名へ進まない (切断=%s)', async (disconnected) => {
    usdcReady();
    const { admit } = deferredAdmission();
    const view = render(<CheckoutForm params={USDC_HANDLE} />);
    fireEvent.click(screen.getByRole('button', { name: /を支払う/ }));
    if (disconnected) setAccount({ connected: false });
    view.rerender(<CheckoutForm params={USDC_HANDLE} />);
    admit();
    await settle();
    expect(mutate).toHaveBeenCalledTimes(disconnected ? 0 : 1);
  });

  it.each([false, true])('admission の await 中に残高の読み込みが始まったら署名へ進まない (読み込み=%s)', async (loading) => {
    usdcReady();
    const { admissionCalls, admit } = deferredAdmission();
    const view = render(<CheckoutForm params={USDC_HANDLE} />);
    fireEvent.click(screen.getByRole('button', { name: /を支払う/ }));
    expect(admissionCalls()).toBe(1);
    if (loading) {
      setAccount({ connected: true, chainId: baseSepolia.id, address: MERCHANT });
      mockHook(useReadContract, { data: undefined, isPending: true, error: null });
    }
    view.rerender(<CheckoutForm params={USDC_HANDLE} />);
    admit();
    await settle();
    expect(mutate).toHaveBeenCalledTimes(loading ? 0 : 1);
  });

  it.each([false, true])('admission の await 中に同一店舗の支払い hold が立ったら relay 署名へ進まない (hold=%s)', async (held) => {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    const { admissionCalls, admit } = deferredAdmission();
    const view = render(<CheckoutForm params={JPYC_HANDLE} />);
    fireEvent.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(admissionCalls()).toBe(1);
    const first = relayMutate;
    if (held) {
      const current = vi.mocked(useJpycEip3009Payment).mock.results.at(-1)!.value as ReturnType<typeof useJpycEip3009Payment>;
      mockHook(useJpycEip3009Payment, { ...current, orderPaymentHold: true });
    }
    view.rerender(<CheckoutForm params={JPYC_HANDLE} />);
    admit();
    await settle();
    expect(first).toHaveBeenCalledTimes(held ? 0 : 1);
  });

  it('admission 拒否後は受付中が解け、再 click で admission をやり直す (署名はしない)', async () => {
    usdcReady();
    const fetchSpy = vi.fn(async () => Response.json({ ok: false }, { status: 409 }));
    vi.stubGlobal('fetch', fetchSpy);
    render(<CheckoutForm params={USDC_HANDLE} />);
    const button = screen.getByRole('button', { name: /を支払う/ });
    fireEvent.click(button);
    await settle();
    expect(await screen.findByText('ただいま注文を受け付けていません')).toBeInTheDocument();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await settle();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mutate).not.toHaveBeenCalled();
  });
});

// 第 9 回レビュー G-1: 読み直した画面で復元した支払いが完了したとき (大きな完了画面と受注通知は出さない既存の流れのまま)、
// この注文リンクの支払いなら「注文を送る / お店に知らせる」を出し、払った記録 (lib/orderConfirmation・実物・sessionStorage)
// を残す。記録が無いと、もう一度読み直したときに同じ注文をまた払えてしまう。hook の戻り値は hook の型そのもので組み、
// lastSubmittedFrom / restoredFromStorage / restoredIntent の名前や型が hook 側で変わったら typecheck で落とす。
describe('CheckoutForm — 復元した決済の完了で「注文を送る」と支払い済みの記録 (第 9 回レビュー G-1)', () => {
  const TOTAL = 3000n * 10n ** 18n;
  // test env の recover の利用料 (relayGasFeeValue の mock = 2 JPYC・bps=0 なのでフロアのまま)。
  const RECOVER_FEE = 2n * 10n ** 18n;
  const FORWARDER: Address = '0x1111111111111111111111111111111111111111';
  const OTHER_MERCHANT: Address = '0x3333333333333333333333333333333333333333';
  const TX: Hex = `0x${'5a'.repeat(32)}`;
  const deployment = deploymentForSlug('jpyc', 'polygon');
  // 番号つきの注文リンク (通常決済) と、何度でも使える注文リンク (ガスレス = relay)。
  const STANDARD_ORDER: CheckoutParams = { ...JPYC_PARAMS, orderId: 'ord-g1', mode: 'standard' };
  const RELAY_ORDER: CheckoutParams = { ...JPYC_PARAMS, ship: 'ask' };
  const RESTORED_TITLE = 'このタブでのお支払いは済んでいます';
  const PAID_NOTE = 'このタブでお支払い済みです。上の欄からお店に知らせてください。';

  function contextKeyOf(params: CheckoutParams): Hex {
    return checkoutIntentContextFingerprint({
      params,
      chainId: deployment.chainId,
      tokenAddress: deployment.address,
      totalAtomic: TOTAL.toString(),
    });
  }
  function orderLinkKeyOf(params: CheckoutParams): Hex {
    return orderLinkContextFingerprint(contextKeyOf(params), params);
  }

  function ready(chainId: number = polygonAmoy.id) {
    setAccount({ connected: true, chainId });
    setBalance(10_000n * 10n ** 18n);
    setSmartAccount(false);
  }

  // recover の率・フロアを変えるテストの後片付け (clearAllMocks は実装を戻さないので、file 既定の 2 JPYC・bps=0 へ戻す)。
  afterEach(() => {
    vi.mocked(relayGasFeeValue).mockImplementation(() => 2n * 10n ** 18n);
    (env as { recoverFeeBps: number }).recoverFeeBps = 0;
  });

  // 読み直した画面で、保存された通常決済の receipt が成功した状態 (hook は restoredFromStorage のまま success)。
  function setRestoredStandardSuccess(keys: { contextKey: Hex; orderLinkKey?: Hex }) {
    const restored: ReturnType<typeof useStandardPayment> = {
      mutate: vi.fn(),
      retryFee: vi.fn(),
      retryReceipt: vi.fn(),
      phase: 'success',
      isPending: false,
      isSuccess: true,
      isError: false,
      data: { merchantTxHash: TX, feeTxHash: undefined, blockNumber: 123n },
      error: null,
      isFeeError: false,
      isMerchantError: false,
      isUnknown: false,
      isMerchantUnknown: false,
      isFeeUnknown: false,
      merchantTxHash: TX,
      feeTxHash: undefined,
      merchantBlockNumber: 123n,
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: MERCHANT,
        merchantAmount: TOTAL,
        feeReceiver: env.feeReceiver,
        feeAmount: 0n,
        chainId: deployment.chainId,
        saleAmount: TOTAL,
        contextKey: keys.contextKey,
        orderLinkKey: keys.orderLinkKey,
      },
      lastSubmittedFrom: CUSTOMER,
      isRestoring: false,
      hasActiveIntent: false,
      hasAttempt: true,
      restoredFromStorage: true,
      restoredAttempt: true,
    };
    vi.mocked(useStandardPayment).mockReturnValue(restored);
  }

  type RelayHook = ReturnType<typeof useJpycEip3009Payment>;
  type RestoredRelayIntent = NonNullable<RelayHook['restoredIntent']>;
  // RELAY_ORDER を free で払った intent。overrides で 1 項目ずつ変える。
  function relayIntent(overrides: Partial<RestoredRelayIntent> = {}): RestoredRelayIntent {
    return {
      chainId: deployment.chainId,
      from: CUSTOMER,
      merchant: MERCHANT,
      merchantValue: TOTAL.toString(),
      feeValue: '0',
      nonce: `0x${'6b'.repeat(32)}`,
      validBefore: '9999999999',
      routeKind: 'free',
      issuedAt: 1_700_000_000_000,
      orderLinkKey: orderLinkKeyOf(RELAY_ORDER),
      ...overrides,
    };
  }
  // recover (forwarder あり・本番の Polygon と同じ): 利用料をお店の受取から差し引く。
  const RECOVER: Partial<RestoredRelayIntent> = {
    routeKind: 'recover',
    merchantValue: (TOTAL - RECOVER_FEE).toString(),
    feeValue: RECOVER_FEE.toString(),
  };

  // 読み直した画面で、保存された relay の nonce が settled と分かった状態 (hook は restoredIntent を持ったまま成功)。
  function setRestoredRelaySuccess(intent: RestoredRelayIntent) {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    if (intent.routeKind === 'recover') vi.mocked(jpycForwarderFor).mockReturnValue(FORWARDER);
    const restored: Pick<
      RelayHook,
      | 'mutate'
      | 'data'
      | 'error'
      | 'isPending'
      | 'variables'
      | 'recoveryState'
      | 'retryRelay'
      | 'retrySamePayload'
      | 'restoredIntent'
      | 'orderDelivery'
    > = {
      mutate: vi.fn(),
      data: { txHash: TX, success: true },
      error: null,
      isPending: false,
      variables: { merchant: MERCHANT, value: BigInt(intent.merchantValue) },
      recoveryState: null,
      retryRelay: vi.fn(),
      retrySamePayload: vi.fn(),
      restoredIntent: intent,
      orderDelivery: null,
    };
    mockHook(useJpycEip3009Payment, restored);
  }

  it('通常決済: 復元した receipt の成功で「お店に知らせる」を出し、払った記録を残す → 読み直すと同じ注文を払えない', async () => {
    ready();
    const key = contextKeyOf(STANDARD_ORDER);
    setRestoredStandardSuccess({ contextKey: key, orderLinkKey: orderLinkKeyOf(STANDARD_ORDER) });
    const first = render(<CheckoutForm params={STANDARD_ORDER} />);

    // 既存の復元の流れのまま、完了欄に Tx Hash を出す
    expect(screen.getAllByText(TX).length).toBeGreaterThan(0);
    // この注文リンクの支払いと確かめられた復元は、題も今までどおり (「この画面の支払いではありません」と「お店に知らせる」を
    // 同時に出さない・第 10 回レビュー H-S)
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    // (a) 「お店に知らせる」(番号つきの注文の「注文を送る」) を 1 つだけ出す
    expect(await screen.findByText(RESTORED_TITLE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'お店に知らせる' })).toBeInTheDocument();
    // (b) 払った記録 (払ったウォレットは復元した支払いの送り主)
    await waitFor(() =>
      expect(rememberedOrderPayment(key, Date.now())).toMatchObject({ txHash: TX, payer: CUSTOMER }),
    );
    first.unmount();

    // (c) もう一度読み直す: 保存された intent はもう無い (hook は何も復元しない)。記録から払うボタンを止める
    setStandardPaymentDefault();
    render(<CheckoutForm params={STANDARD_ORDER} />);
    expect(await screen.findByText(PAID_NOTE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'お店に知らせる' })).toBeInTheDocument();
  });

  it('通常決済: 別の会計 (番号の違う注文) の復元は「お店に知らせる」を出さず、記録も残さない', async () => {
    ready();
    const other: CheckoutParams = { ...STANDARD_ORDER, orderId: 'ord-other' };
    setRestoredStandardSuccess({ contextKey: contextKeyOf(other), orderLinkKey: orderLinkKeyOf(other) });
    const first = render(<CheckoutForm params={STANDARD_ORDER} />);

    // 既存の復元の流れ (完了欄の Tx Hash) はそのまま
    expect(screen.getAllByText(TX).length).toBeGreaterThan(0);
    // 題では会計の鍵の値を比べない (鍵の入力は払った後にずれうる・Codex 第 2 回)。同じお店・同じ合計の番号違いの注文は
    // 見分けられず、今までどおりの題 (残る限界・第 10 回レビュー H-S)。「お店に知らせる」と払った記録は今までどおり出さない。
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    expect(screen.queryByText(RESTORED_TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'お店に知らせる' })).toBeNull();
    first.unmount();
    expect(rememberedOrderPayment(contextKeyOf(STANDARD_ORDER), Date.now())).toBeNull();
    expect(rememberedOrderPayment(contextKeyOf(other), Date.now())).toBeNull();

    // 読み直しても払うボタンは止めない (払った記録が無い)
    setStandardPaymentDefault();
    render(<CheckoutForm params={STANDARD_ORDER} />);
    expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeEnabled();
    expect(screen.queryByText(PAID_NOTE)).toBeNull();
  });

  it('通常決済: 普通の /checkout (注文リンクでない) の復元は、同じお店・明細・金額の「何度でも使える」リンクに結び付けない', async () => {
    ready();
    const ordinary: CheckoutParams = { ...JPYC_PARAMS, mode: 'standard' };
    const shipAsk: CheckoutParams = { ...ordinary, ship: 'ask' };
    // 会計の指紋は ship を含まないので同じ値 (既存の照合 restoredStandardOrderAttempt はここで一致する)
    expect(contextKeyOf(shipAsk)).toBe(contextKeyOf(ordinary));
    // 普通の /checkout は注文リンクの指紋を残さない
    setRestoredStandardSuccess({ contextKey: contextKeyOf(ordinary) });
    const first = render(<CheckoutForm params={shipAsk} />);

    expect(screen.getAllByText(TX).length).toBeGreaterThan(0);
    // 注文リンクの鍵の無い復元は、2026-11-05 より前に保存した同じ注文リンクの支払いでもありうるので、題では別の支払いと
    // しない (会計の鍵・お店・額が同じ = 今までどおりの題・第 10 回レビュー H-S・Codex MUST 1)。「注文を送る」と払った記録は
    // 今までどおり鍵の一致を要る (G-1)。
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    expect(screen.queryByText(RESTORED_TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: '注文を送る' })).toBeNull();
    first.unmount();
    expect(rememberedOrderPayment(contextKeyOf(shipAsk), Date.now())).toBeNull();

    setStandardPaymentDefault();
    render(<CheckoutForm params={shipAsk} />);
    expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeEnabled();
    expect(screen.queryByText(PAID_NOTE)).toBeNull();
  });

  it('通常決済: 会計の指紋は同じで注文リンクの指紋だけ違う (同じ番号・明細で ship だけ違うリンク) の復元は結び付けない', async () => {
    ready();
    const shipVariant: CheckoutParams = { ...STANDARD_ORDER, ship: 'ask' };
    // 会計の指紋は一致し (既存の照合は通る)、注文リンクの指紋は有るが違う
    expect(contextKeyOf(shipVariant)).toBe(contextKeyOf(STANDARD_ORDER));
    expect(orderLinkKeyOf(shipVariant)).not.toBe(orderLinkKeyOf(STANDARD_ORDER));
    setRestoredStandardSuccess({ contextKey: contextKeyOf(shipVariant), orderLinkKey: orderLinkKeyOf(shipVariant) });
    const first = render(<CheckoutForm params={STANDARD_ORDER} />);

    expect(screen.getAllByText(TX).length).toBeGreaterThan(0);
    // 題では注文リンクの鍵の値を比べない (Codex 第 2 回)。お店・合計が同じ = 今までどおりの題 (第 10 回レビュー H-S)。
    // 「お店に知らせる」と払った記録は今までどおり鍵の一致を要るので出さない (G-1)。
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    expect(screen.queryByText(RESTORED_TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'お店に知らせる' })).toBeNull();
    first.unmount();
    expect(rememberedOrderPayment(contextKeyOf(STANDARD_ORDER), Date.now())).toBeNull();

    setStandardPaymentDefault();
    render(<CheckoutForm params={STANDARD_ORDER} />);
    expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeEnabled();
    expect(screen.queryByText(PAID_NOTE)).toBeNull();
  });

  it('通常決済: 注文リンクの支払いだけ orderLinkKey を standard.mutate に渡す (contextKey は従来どおり全部に渡す)', async () => {
    const user = userEvent.setup();
    ready();
    const first = render(<CheckoutForm params={STANDARD_ORDER} />);
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    expect(standardMutate.mock.calls[0][0]).toMatchObject({
      contextKey: contextKeyOf(STANDARD_ORDER),
      orderLinkKey: orderLinkKeyOf(STANDARD_ORDER),
    });
    first.unmount();

    // 注文リンクでない会計 (番号も ship=ask も無い)
    const ordinary: CheckoutParams = { ...JPYC_PARAMS, mode: 'standard' };
    setStandardPaymentDefault();
    render(<CheckoutForm params={ordinary} />);
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    expect(standardMutate.mock.calls[0][0].contextKey).toBe(contextKeyOf(ordinary));
    expect(standardMutate.mock.calls[0][0].orderLinkKey).toBeUndefined();
  });

  it.each<[string, Partial<RestoredRelayIntent>]>([
    ['free', {}],
    ['recover', RECOVER],
  ])('ガスレス (relay %s): 復元した支払いの成功で「注文を送る」を出し、払った記録を残す → 読み直すと同じ注文を払えない', async (_route, overrides) => {
    ready();
    const key = contextKeyOf(RELAY_ORDER);
    setRestoredRelaySuccess(relayIntent(overrides));
    const first = render(<CheckoutForm params={RELAY_ORDER} />);

    expect(screen.getAllByText(TX).length).toBeGreaterThan(0);
    // この注文リンクの支払いと確かめられた復元は、題も今までどおり (第 10 回レビュー H-S)
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    // (a)
    expect(await screen.findByText(RESTORED_TITLE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '注文を送る' })).toBeInTheDocument();
    // (b) 払ったウォレットは署名した人 (復元した intent の from)
    await waitFor(() =>
      expect(rememberedOrderPayment(key, Date.now())).toMatchObject({ txHash: TX, payer: CUSTOMER }),
    );
    first.unmount();

    // (c) もう一度読み直す: settled で保存は消えている (hook は何も復元しない)
    setRelayPayment('idle');
    render(<CheckoutForm params={RELAY_ORDER} />);
    expect(await screen.findByText(PAID_NOTE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: '注文を送る' })).toBeInTheDocument();
  });

  // G-1 の構造の守り (第 10 回レビュー H-S・Codex 第 3 回): 判定の関数が不一致を返す入力 (env の token の表のずれなど) でも、
  // この注文リンクの会計と一致した記録は W1 にしない (「この画面の支払いではありません」と「注文を送る」を同時に出さない)。
  // 判定を mock で不一致に強制して確かめる (CheckoutForm が判定を呼ぶ前に G-1 で一致とすること)。
  it.each<[string, Partial<RestoredRelayIntent>]>([
    ['free', {}],
    ['recover', RECOVER],
  ])('ガスレス (relay %s): 判定が不一致を返しても、G-1 を満たす記録は今までどおりの題で「注文を送る」を出す', async (_route, overrides) => {
    settlementForce.foreign = true;
    ready();
    setRestoredRelaySuccess(relayIntent(overrides));
    render(<CheckoutForm params={RELAY_ORDER} />);

    expect(await screen.findByRole('button', { name: '注文を送る' })).toBeInTheDocument();
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: '読み込み直す' })).toBeNull();
  });

  it('通常決済: 判定が不一致を返しても、G-1 を満たす記録は今までどおりの題で「お店に知らせる」を出す', async () => {
    settlementForce.foreign = true;
    ready();
    setRestoredStandardSuccess({ contextKey: contextKeyOf(STANDARD_ORDER), orderLinkKey: orderLinkKeyOf(STANDARD_ORDER) });
    render(<CheckoutForm params={STANDARD_ORDER} />);

    expect(await screen.findByRole('button', { name: 'お店に知らせる' })).toBeInTheDocument();
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
  });

  // Codex 第 4 回: G-1 の守りは G-1 の欄を出す確定 (restoredCompletionNotify) と同じ値を見る。この注文リンクと合う記録が
  // あっても、その結果がまだ無い・今の経路の確定でないなら守りに入らず、確定した別の支払いは W1 になる。判定は実物のまま。
  const A_PARAMS: CheckoutParams = {
    ...JPYC_PARAMS,
    to: OTHER_MERCHANT,
    orderId: 'ord-A',
    items: [{ name: 'A', qty: 1, price: '1000' }],
  };
  const A_TOTAL = 1000n * 10n ** 18n;

  it('この注文リンクと合う relay の記録 (結果はまだ無い) があっても、確定した通常決済の別の支払い A (別のお店・1,000 JPYC) は「この画面の支払いではありません」', async () => {
    ready();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setRelayPayment('idle', { restoredIntent: relayIntent() });
    setStandardPayment('success-no-fee', {
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: OTHER_MERCHANT,
        merchantAmount: A_TOTAL,
        feeReceiver: env.feeReceiver,
        feeAmount: 0n,
        chainId: deployment.chainId,
        saleAmount: A_TOTAL,
        contextKey: contextKeyOf({ ...A_PARAMS, mode: 'standard' }),
        orderLinkKey: orderLinkKeyOf({ ...A_PARAMS, mode: 'standard' }),
      },
      lastSubmittedFrom: CUSTOMER,
      restoredFromStorage: true,
    });
    render(<CheckoutForm params={RELAY_ORDER} />);

    expect(screen.getAllByText(`0x${'c'.repeat(64)}`).length).toBeGreaterThan(0);
    expect(screen.getByText(FOREIGN_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(DONE_TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: '注文を送る' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'お店に知らせる' })).toBeNull();
  });

  // 守りを経路で絞るだけでは足りない場合: G-1 の欄の relay の分は今の経路を見ない (別のチェーンのまま読み直しても記録を
  // 残すため・CheckoutForm の restoredCompletionNotify)。今の経路が通常決済で別の支払い A が確定し、この注文リンクと合う
  // relay の支払いも確定したときは、G-1 の欄 (「注文を送る」) が出る。守りが同じ値を見るので、W1 は同時に出さない。
  it('通常決済の別の支払い A と、この注文リンクと合う relay の支払いが両方確定したとき: 「注文を送る」を出し、W1 は同時に出さない', async () => {
    ready();
    setRestoredRelaySuccess(relayIntent());
    setStandardPayment('success-no-fee', {
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: OTHER_MERCHANT,
        merchantAmount: A_TOTAL,
        feeReceiver: env.feeReceiver,
        feeAmount: 0n,
        chainId: deployment.chainId,
        saleAmount: A_TOTAL,
        contextKey: contextKeyOf({ ...A_PARAMS, mode: 'standard' }),
        orderLinkKey: orderLinkKeyOf({ ...A_PARAMS, mode: 'standard' }),
      },
      lastSubmittedFrom: CUSTOMER,
      restoredFromStorage: true,
    });
    render(<CheckoutForm params={RELAY_ORDER} />);

    expect(await screen.findByRole('button', { name: '注文を送る' })).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
  });

  // 逆の組み合わせ。この注文リンクと合う通常決済の記録は未確定 (結果なし) で、今の経路は relay。本物の hook は通常決済の
  // 記録を復元すると hasAttempt を立てて経路を通常決済にする (lastSubmittedParams と hasAttempt は同じ ref から出る) ので、
  // この組み合わせは本物の hook では作れない。hook の印を mock で組んだ、守りの形だけを確かめるテスト (守りが経路や
  // もう一方の記録の有無でなく restoredCompletionNotify だけを見ること)。起きうる状態の再現ではない。
  it('この注文リンクと合う通常決済の記録 (未確定) があっても、確定した relay の別の支払い A (別のお店・1,000 JPYC) は「この画面の支払いではありません」', async () => {
    ready();
    setStandardPayment('idle', {
      lastSubmittedParams: {
        tokenAddress: deployment.address,
        merchant: MERCHANT,
        merchantAmount: TOTAL,
        feeReceiver: env.feeReceiver,
        feeAmount: 0n,
        chainId: deployment.chainId,
        saleAmount: TOTAL,
        contextKey: contextKeyOf(RELAY_ORDER),
        orderLinkKey: orderLinkKeyOf(RELAY_ORDER),
      },
      lastSubmittedFrom: CUSTOMER,
      restoredFromStorage: true,
    });
    setRestoredRelaySuccess(
      relayIntent({ merchant: OTHER_MERCHANT, merchantValue: A_TOTAL.toString(), orderLinkKey: orderLinkKeyOf(A_PARAMS) }),
    );
    render(<CheckoutForm params={RELAY_ORDER} />);

    expect(screen.getAllByText(TX).length).toBeGreaterThan(0);
    expect(screen.getByText(FOREIGN_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(DONE_TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: '注文を送る' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'お店に知らせる' })).toBeNull();
  });

  it('(対照) 判定を不一致に強制すると、G-1 を満たさない復元 (別の注文の指紋) は「この画面の支払いではありません」', async () => {
    settlementForce.foreign = true;
    ready();
    setRestoredRelaySuccess(
      relayIntent({ orderLinkKey: orderLinkKeyOf({ ...RELAY_ORDER, items: [{ name: 'チケット', qty: 2, price: '1500' }] }) }),
    );
    render(<CheckoutForm params={RELAY_ORDER} />);

    expect(screen.getByText(FOREIGN_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(DONE_TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: '注文を送る' })).toBeNull();
  });

  it.each<[string, Partial<RestoredRelayIntent>]>([
    ['free', {}],
    ['recover', RECOVER],
  ])('ガスレス (relay %s): ウォレットが別のチェーンのまま読み直しても、払った支払いを記録して「注文を送る」を出す', async (_route, overrides) => {
    setRestoredRelaySuccess(relayIntent(overrides));
    // 経路は接続中のチェーンで決まる: Polygon (test では Amoy) 以外では relay・recover にならない
    vi.mocked(resolveJpycGaslessProvider).mockImplementation((_dep, chainId) =>
      chainId === polygonAmoy.id ? 'eip3009-relay' : 'pimlico-7702',
    );
    vi.mocked(jpycForwarderFor).mockImplementation((chainId) =>
      overrides.routeKind === 'recover' && chainId === polygonAmoy.id ? FORWARDER : null,
    );
    ready(baseSepolia.id);
    const key = contextKeyOf(RELAY_ORDER);
    const first = render(<CheckoutForm params={RELAY_ORDER} />);

    expect(await screen.findByText(RESTORED_TITLE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '注文を送る' })).toBeInTheDocument();
    await waitFor(() =>
      expect(rememberedOrderPayment(key, Date.now())).toMatchObject({ txHash: TX, payer: CUSTOMER }),
    );
    first.unmount();

    // Polygon に戻して読み直す: hook は成功で保存を消しているので何も復元しない → 記録から払うボタンを止める
    setRelayPayment('idle');
    ready();
    render(<CheckoutForm params={RELAY_ORDER} />);
    expect(await screen.findByText(PAID_NOTE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeDisabled();
  });

  // recover の金額は保存した intent の実際の値で照らす (利用料を今の設定で計算し直さない)。読み直したときの設定を
  // 変えて確かめる: 率の課金がフロアを超える・チェーンごとに違うフロア・保存の後の設定の変更。
  it.each<[string, bigint, () => void]>([
    [
      '率の課金がフロアを超える (1%: 3,000 JPYC → 30 JPYC)',
      30n * 10n ** 18n,
      () => {
        (env as { recoverFeeBps: number }).recoverFeeBps = 100;
      },
    ],
    [
      'チェーンごとに違うフロア (Polygon だけ 0.5 JPYC)',
      5n * 10n ** 17n,
      () => {
        vi.mocked(relayGasFeeValue).mockImplementation((chainId) =>
          chainId === polygonAmoy.id ? 5n * 10n ** 17n : 2n * 10n ** 18n,
        );
      },
    ],
    [
      '保存の後に設定が変わった (保存時はフロア 2 JPYC・今は bps=100 とフロア 5 JPYC)',
      RECOVER_FEE,
      () => {
        (env as { recoverFeeBps: number }).recoverFeeBps = 100;
        vi.mocked(relayGasFeeValue).mockImplementation(() => 5n * 10n ** 18n);
      },
    ],
  ])('ガスレス (relay recover): %s でも、保存した金額で同じ注文と分かり「注文を送る」と記録を出す', async (_label, fee, settingsAtRestore) => {
    ready();
    settingsAtRestore();
    const key = contextKeyOf(RELAY_ORDER);
    setRestoredRelaySuccess(
      relayIntent({ routeKind: 'recover', merchantValue: (TOTAL - fee).toString(), feeValue: fee.toString() }),
    );
    render(<CheckoutForm params={RELAY_ORDER} />);

    expect(await screen.findByText(RESTORED_TITLE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '注文を送る' })).toBeInTheDocument();
    // 題も今までどおり: 利用料を今の設定で計算し直さず、保存した「受取 + 利用料」を合計と比べる (第 10 回レビュー H-S)
    expect(screen.getByText(DONE_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    await waitFor(() =>
      expect(rememberedOrderPayment(key, Date.now())).toMatchObject({ txHash: TX, payer: CUSTOMER }),
    );
  });

  // 注文リンクの指紋を一致させたまま 1 項目ずつ変える (照合の各条件を個別に確かめる)。
  // 3 つめの欄 (第 10 回レビュー H-S): この会計の支払いでないと証明できるか (true = 題と本文を差し替える)。題で比べるのは
  // お店と「受取 + 利用料」だけで、注文リンクの鍵・chain の値は比べない (指紋の入力と受け付ける chain の組は、払った後に
  // parser・env が変わるとずれる・Codex 第 2 回)。鍵の無い復元も比べない (鍵は 2026-11-05 から保存・Codex MUST 1)。
  // 題が今までどおりの行も「注文を送る」と払った記録は今までどおり出さない (G-1 は鍵・chain の一致を要る)。
  it.each<[string, Partial<RestoredRelayIntent>, boolean]>([
    [
      '別の注文 (同じお店・同じ金額・明細違い) の指紋',
      { orderLinkKey: orderLinkKeyOf({ ...RELAY_ORDER, items: [{ name: 'チケット', qty: 2, price: '1500' }] }) },
      false,
    ],
    [
      '会計の指紋は同じで ship の無い支払い (普通の /checkout と同じ中身) の指紋',
      { orderLinkKey: orderLinkContextFingerprint(contextKeyOf(RELAY_ORDER), {}) },
      false,
    ],
    ['指紋の無い復元 (/pay・/tip・普通の /checkout の支払い・以前の保存)', { orderLinkKey: undefined }, false],
    ['指紋の無い recover の復元 (以前の保存・お店の受取 + 利用料 = 合計)', { ...RECOVER, orderLinkKey: undefined }, false],
    ['チェーンが違う', { chainId: baseSepolia.id }, false],
    ['お店が違う', { merchant: OTHER_MERCHANT }, true],
    ['お店の受取 (merchantValue) が違う', { merchantValue: (TOTAL - 1n).toString() }, true],
    ['free なのに利用料 (feeValue) がある', { feeValue: '1' }, true],
    ['recover なのに利用料が 0 (経路と金額が合わない)', { routeKind: 'recover' }, false],
    [
      'recover でお客様の上乗せの形 (お店の受取 = 合計・合計を超える)',
      { ...RECOVER, merchantValue: TOTAL.toString(), feeValue: RECOVER_FEE.toString() },
      true,
    ],
    [
      'recover のお店の受取と利用料の合計が注文の合計に足りない',
      { ...RECOVER, merchantValue: (TOTAL - RECOVER_FEE - 1n).toString() },
      true,
    ],
  ])('ガスレス (relay): %s の復元は「注文を送る」を出さず、記録も残さない', async (_label, overrides, foreign) => {
    ready();
    setRestoredRelaySuccess(relayIntent(overrides));
    const first = render(<CheckoutForm params={RELAY_ORDER} />);

    // 既存の復元の流れ (完了欄の Tx Hash) はそのまま
    expect(screen.getAllByText(TX).length).toBeGreaterThan(0);
    expect(screen.queryByText(FOREIGN_TITLE) !== null).toBe(foreign);
    expect(screen.queryByText(DONE_TITLE) !== null).toBe(!foreign);
    expect(screen.queryByText(RESTORED_TITLE)).toBeNull();
    expect(screen.queryByRole('button', { name: '注文を送る' })).toBeNull();
    first.unmount();
    expect(rememberedOrderPayment(contextKeyOf(RELAY_ORDER), Date.now())).toBeNull();

    // 読み直しても払うボタンは止めない (払った記録が無い)
    setRelayPayment('idle');
    render(<CheckoutForm params={RELAY_ORDER} />);
    expect(screen.getByRole('button', { name: /3000 JPYC を支払う/ })).toBeEnabled();
    expect(screen.queryByText(PAID_NOTE)).toBeNull();
  });

  it('ガスレス (relay): 注文リンクの支払いだけ orderLinkKey を relay.mutate に渡す (注文リンクでない会計・束縛した注文には渡さない)', async () => {
    const user = userEvent.setup();
    ready();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    const first = render(<CheckoutForm params={RELAY_ORDER} />);
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    expect(relayMutate.mock.calls[0][0].orderLinkKey).toBe(orderLinkKeyOf(RELAY_ORDER));
    expect(relayMutate.mock.calls[0][0].contextKey).toBeUndefined();
    first.unmount();

    // 注文リンクでない会計 (番号も ship=ask も無い)
    setRelayPayment('idle');
    const second = render(<CheckoutForm params={JPYC_PARAMS} />);
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    expect(relayMutate.mock.calls[0][0].orderLinkKey).toBeUndefined();
    second.unmount();

    // 束縛した注文 (同一オリジンの受注通知・番号つき): 自分の slot と注文の中身で復旧するので渡さない
    setRelayPayment('idle');
    render(
      <CheckoutForm
        params={{ ...JPYC_PARAMS, orderId: 'ord-bound', webhook: `${window.location.origin}/api/order/notify?h=alice` }}
      />,
    );
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    await waitFor(() => expect(relayMutate).toHaveBeenCalledOnce());
    expect(relayMutate.mock.calls[0][0].order).toBeDefined();
    expect(relayMutate.mock.calls[0][0].orderLinkKey).toBeUndefined();
  });
});

// 第 10 回レビュー H-S・H-U: ブラウザに残る未解決の支払いの記録 (束縛しない relay の枠・通常決済の印・Pimlico の記録) は、どの
// /checkout の mount でも復元される。前の支払い A の確定を、今の会計 B の完了 (「お支払いが完了しました」「ご注文ありがとう
// ございます」) として出さない: この会計の支払いでないと証明できたときだけ、題と本文を差し替えて「読み込み直す」を出す。
// 比べられない欄は一致 (同じ支払いを読み直しただけの人に「この画面の支払いではありません」と出すと、二重払いを誘う)。
// 判定 (lib/paymentFlowGuards/restoredSettlement)・会計の形 (lib/orderPaidLookup)・usePaymentHistory・履歴・払った記録は実物。
describe('CheckoutForm — 復元した前の支払いの確定を、この会計の完了として出さない (第 10 回レビュー H-S・H-U)', () => {
  const TOTAL = 3000n * 10n ** 18n;
  const OTHER_MERCHANT: Address = '0x3333333333333333333333333333333333333333';
  const OTHER_PAYER: Address = '0x7777777777777777777777777777777777777777';
  const FORWARDER: Address = '0x1111111111111111111111111111111111111111';
  const TX: Hex = `0x${'5c'.repeat(32)}`;
  const deployment = deploymentForSlug('jpyc', 'polygon');
  const realLocation = window.location;
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    reload = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, reload } });
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
    vi.unstubAllGlobals();
  });

  function ready(chainId: number = polygonAmoy.id) {
    setAccount({ connected: true, chainId });
    setBalance(10_000n * 10n ** 18n);
    setSmartAccount(false);
  }
  const paidRecords = () =>
    Array.from({ length: window.sessionStorage.length }, (_, i) => window.sessionStorage.key(i))
      .filter((key) => key?.startsWith('openpay:order-paid:v1:'));
  // 大きな完了画面 (遅延ロード) が出ないことは、待ってから確かめる。
  const expectNoOverlay = () => expect(screen.findByRole('dialog', {}, { timeout: 300 })).rejects.toThrow();

  /** 今までどおりの完了の欄 (題・お礼・hash)。「読み込み直す」は無い。 */
  function expectOwnCompletion(txHash: string) {
    expect(screen.getAllByText(DONE_TITLE).length).toBeGreaterThan(0);
    expect(screen.getByText(DONE_THANKS)).toBeInTheDocument();
    expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();
    expect(screen.queryByText(FOREIGN_BODY)).toBeNull();
    expect(screen.queryByRole('button', { name: '読み込み直す' })).toBeNull();
    expect(screen.getAllByText(txHash).length).toBeGreaterThan(0);
  }
  /** この会計の支払いでない確定: 題と本文が替わり、お礼は出ない。hash は出る。払うボタンは今までどおり出ない。押すと読み込み直す。 */
  function expectForeignCompletion(txHash: string) {
    expect(screen.getByText(FOREIGN_TITLE)).toBeInTheDocument();
    expect(screen.getByText(FOREIGN_BODY)).toBeInTheDocument();
    expect(screen.queryByText(DONE_TITLE)).toBeNull();
    expect(screen.queryByText(DONE_THANKS)).toBeNull();
    expect(screen.getAllByText(txHash).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /を支払う/ })).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '読み込み直す' }));
    expect(reload).toHaveBeenCalledTimes(1);
  }

  // ---- relay (束縛しない枠) ----
  type RelayIntent = NonNullable<ReturnType<typeof useJpycEip3009Payment>['restoredIntent']>;
  // JPYC_PARAMS (3000 JPYC・MERCHANT・Polygon) を free で払った intent。
  function relayIntent(overrides: Partial<RelayIntent> = {}): RelayIntent {
    return {
      chainId: deployment.chainId,
      from: CUSTOMER,
      merchant: MERCHANT,
      merchantValue: TOTAL.toString(),
      feeValue: '0',
      nonce: `0x${'6d'.repeat(32)}`,
      validBefore: '9999999999',
      routeKind: 'free',
      issuedAt: 1_700_000_000_000,
      ...overrides,
    };
  }
  // 読み直した画面で、保存された relay の nonce が settled と分かった状態 (hook は restoredIntent を持ったまま成功)。
  function setRestoredRelay(intent: RelayIntent) {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    if (intent.routeKind === 'recover') vi.mocked(jpycForwarderFor).mockReturnValue(FORWARDER);
    setRelayPayment('success', {
      txHash: TX,
      restoredIntent: intent,
      variables: { merchant: intent.merchant, value: BigInt(intent.merchantValue) + BigInt(intent.feeValue) },
    });
  }
  const recoverShape = (fee: bigint): Partial<RelayIntent> => ({
    routeKind: 'recover',
    merchantValue: (TOTAL - fee).toString(),
    feeValue: fee.toString(),
  });

  it.each<[string, Partial<RelayIntent>]>([
    ['同じお店・chain・合計 (free)', {}],
    ['支払い者 (from) が今つないでいるウォレットと違う', { from: OTHER_PAYER }],
    ['recover (お店が利用料を負担: 受取 + 利用料 = 合計)', recoverShape(2n * 10n ** 18n)],
    ['recover で、払った後に利用料の設定が変わった (保存した利用料 30 JPYC・今のフロアは 2 JPYC)', recoverShape(30n * 10n ** 18n)],
    // 受け付ける chain の組は env で変わるので比べない (止めた chain で払った同じ注文を別の支払いとしない・Codex 第 2 回)。
    ['chain が違う (お店・合計は同じ)', { chainId: baseSepolia.id }],
  ])('relay: %s の復元の確定は、今までどおりの完了の欄 (大きな完了画面・払った記録は今までどおり出さない)', async (_label, overrides) => {
    ready();
    setRestoredRelay(relayIntent(overrides));
    render(<CheckoutForm params={JPYC_PARAMS} />);

    expectOwnCompletion(TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
    expect(paidRecords()).toHaveLength(0);
  });

  it.each<[string, Partial<RelayIntent>]>([
    ['お店が違う', { merchant: OTHER_MERCHANT }],
    ['額が違う (受取も受取 + 利用料も合計と違う)', { merchantValue: (TOTAL - 1n).toString() }],
    ['注文リンクでの支払いでなく、お客様の上乗せの形 (受取 = 合計・利用料あり = チップなど)', { routeKind: 'recover', feeValue: (2n * 10n ** 18n).toString() }],
  ])('relay: %s 復元の確定は「この画面の支払いではありません」と「読み込み直す」(お礼・大きな完了画面・履歴・払った記録なし)', async (_label, overrides) => {
    ready();
    setRestoredRelay(relayIntent(overrides));
    render(<CheckoutForm params={JPYC_PARAMS} />);

    expectForeignCompletion(TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
    expect(paidRecords()).toHaveLength(0);
  });

  // Codex MUST 2: 注文 A = 3,000 JPYC・事前注文・お店が 3% を負担 (受取 2,910・利用料 90) の確定を、同じお店の別の注文 B
  // (2,910 JPYC・handle の無いモバイル注文 = 受注の notify なし) の画面で復元する。「受取 = 合計」を一致にするのは、URL が
  // お客様の上乗せの形 (事前注文・fee_payer=customer) の会計だけ。flag は ON・OFF のどちらでも同じ (URL だけで決める)。
  it.each<[string, boolean]>([
    ['flag ON', true],
    ['flag OFF', false],
  ])('relay (%s): 別の注文 A (お店が利用料を負担・受取が B の合計と同じ) の確定は、B の URL が上乗せの形でなければ「この画面の支払いではありません」', async (_label, flag) => {
    feeFlags.enableMobileOrderFee = flag;
    ready();
    const fee = 90n * 10n ** 18n;
    setRestoredRelay(relayIntent({ routeKind: 'recover', merchantValue: (TOTAL - fee).toString(), feeValue: fee.toString() }));
    const orderB = (feePayer: 'merchant' | 'customer'): CheckoutParams => ({
      ...JPYC_PARAMS,
      feeKind: 'preorder',
      feePayer,
      items: [{ name: 'B', qty: 1, price: '2910' }],
    });
    const first = render(<CheckoutForm params={orderB('merchant')} />);
    expectForeignCompletion(TX);
    await expectNoOverlay();
    first.unmount();

    // 残る限界: B の URL がお客様の上乗せの形なら、A の受取 (2,910) = B の合計で一致のまま (今までどおりの完了の欄)。
    render(<CheckoutForm params={orderB('customer')} />);
    expectOwnCompletion(TX);
  });

  // 受注を同一 origin の notify へ送る会計の relay は今は必ず注文に束縛されるが、束縛は 2026-09-25 (#607) からで、それより前
  // (枠は 2026-07-26 から) の同じ注文の支払いは束縛しない記録として残り、今の parser も読む。束縛しないことは別の支払いの
  // 証明にしない (同じ注文を払い済みの人に「この画面の支払いではありません」と出すと、もう一度払わせる)。ほかの欄で比べる。
  it('relay: 受注を同一 origin の notify へ送る会計で、束縛しない復元は、お店・合計が同じなら今までどおりの完了の欄・お店が違えば「この画面の支払いではありません」(どちらも受注は送らない)', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    ready();
    const notifyOrder: CheckoutParams = { ...JPYC_PARAMS, webhook: `${window.location.origin}/api/order/notify?h=alice` };
    setRestoredRelay(relayIntent());
    const first = render(<CheckoutForm params={notifyOrder} />);
    // origin は mount の後に決まる (useOrigin)。effect が落ち着くのを待ってから確かめる。
    await expectNoOverlay();
    expectOwnCompletion(TX);
    first.unmount();

    setRestoredRelay(relayIntent({ merchant: OTHER_MERCHANT }));
    render(<CheckoutForm params={notifyOrder} />);
    expect(await screen.findByText(FOREIGN_TITLE)).toBeInTheDocument();
    expectForeignCompletion(TX);
    await expectNoOverlay();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('relay: 注文に束縛した記録の復元は、受注を同一 origin の notify へ送る会計でも今までどおりの完了の欄 (常に一致)', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchSpy);
    ready();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    const record = resolveOrderDelivery(
      bindingFixture(
        'free',
        {
          chainId: deployment.chainId,
          tokenAddress: deployment.address,
          merchant: MERCHANT,
          handle: 'alice',
          orderId: 'saved-id',
          items: [{ name: 'Saved Tea', qty: 1, price: '3000' }],
          statusToken: 's'.repeat(43),
          description: 'Saved Table',
          customerMemo: 'Saved memo',
        },
        TOTAL,
      ).record,
      TX,
    );
    saveOrderDelivery(record);
    setRelayPayment('success', { txHash: TX, orderDelivery: record, restoredIntent: record.intent });
    render(
      <CheckoutForm
        params={{ ...JPYC_PARAMS, orderId: 'saved-id', webhook: `${window.location.origin}/api/order/notify?h=alice` }}
      />,
    );

    // 控えの受注を届け終わるまで待つ (読み直した画面でも、束縛した注文の受注は届ける)。
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expectOwnCompletion(TX);
    await expectNoOverlay();
  });

  it('relay: 受け付ける chain が複数の注文リンクで別の chain を選んだ画面でも、同じ注文リンクの支払いの確定は今までどおりの完了の欄・別のお店なら「この画面の支払いではありません」', async () => {
    const kaia = deploymentForSlug('jpyc', 'kaia');
    const link: CheckoutParams = { ...JPYC_PARAMS, ship: 'ask', chains: ['polygon', 'kaia'], chain: 'kaia' };
    // Polygon を選んで払った支払い (注文リンクの鍵は Polygon の会計の鍵から作る)。
    const paidOnPolygon = orderLinkContextFingerprint(orderPaymentContextKey(link, 'polygon') as Hex, link);
    ready(kaia.chainId);
    setRestoredRelay(relayIntent({ orderLinkKey: paidOnPolygon }));
    const first = render(<CheckoutForm params={link} />);
    expectOwnCompletion(TX);
    first.unmount();

    // 注文リンクの鍵の値は比べない (指紋の入力は払った後に変わりうる・Codex 第 2 回)。明細違いの注文リンクの鍵でも、
    // お店・合計が同じなら今までどおり (残る限界)。お店が違えば「この画面の支払いではありません」。
    const otherLink: CheckoutParams = { ...link, items: [{ name: '別の品', qty: 1, price: '3000' }] };
    const otherKey = orderLinkContextFingerprint(orderPaymentContextKey(otherLink, 'polygon') as Hex, otherLink);
    setRestoredRelay(relayIntent({ orderLinkKey: otherKey }));
    const second = render(<CheckoutForm params={link} />);
    expectOwnCompletion(TX);
    second.unmount();

    setRestoredRelay(relayIntent({ orderLinkKey: otherKey, merchant: OTHER_MERCHANT }));
    render(<CheckoutForm params={link} />);
    expectForeignCompletion(TX);
  });

  it('relay: この画面から送った支払いの確定は判定しない (完了の欄と大きな完了画面・今までどおり)', async () => {
    const user = userEvent.setup();
    ready();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    const makeUi = () => <CheckoutForm params={JPYC_PARAMS} />;
    const { rerender } = render(makeUi());
    await submitRelayThenSucceed(user, rerender, makeUi, { txHash: TX, variables: { merchant: MERCHANT, value: TOTAL } });

    expect(await screen.findByRole('dialog', {}, { timeout: 3000 })).toBeInTheDocument();
    expectOwnCompletion(TX);
  });

  // ---- 通常決済 (保存された印) ----
  const STANDARD: CheckoutParams = { ...JPYC_PARAMS, mode: 'standard' };
  type StandardParams = NonNullable<ReturnType<typeof useStandardPayment>['lastSubmittedParams']>;
  // paid の会計 (利用料なし) を通常決済で払ったときに hook が保存する params。
  function standardRecord(paid: CheckoutParams, overrides: Partial<StandardParams> = {}): StandardParams {
    return {
      tokenAddress: deployment.address,
      merchant: paid.to,
      merchantAmount: TOTAL,
      feeReceiver: env.feeReceiver,
      feeAmount: 0n,
      chainId: deployment.chainId,
      saleAmount: TOTAL,
      contextKey: orderPaymentContextKey(paid, 'polygon') as Hex,
      ...overrides,
    };
  }
  const STANDARD_TX = `0x${'c'.repeat(64)}`;

  // 会計の鍵の値は比べない (指紋の入力は parser の変更で払った後にずれる・廃止した fee_kind=register など・Codex 第 2 回)。
  // 品目だけ違う同じお店・同じ合計の会計は見分けられない (残る限界・今の本番と同じ表示)。
  it.each<[string, () => StandardParams]>([
    ['会計の鍵がこの会計 (支払い者が今のウォレットと違っても)', () => standardRecord(STANDARD)],
    ['品目だけが違う会計 (同じお店・同じ合計) の鍵', () => standardRecord({ ...STANDARD, items: [{ name: '別の品', qty: 1, price: '3000' }] })],
  ])('通常決済: %s の復元の確定は、今までどおりの完了の欄', async (_label, record) => {
    ready();
    setStandardPayment('success-no-fee', {
      lastSubmittedParams: record(),
      lastSubmittedFrom: OTHER_PAYER,
      restoredFromStorage: true,
    });
    render(<CheckoutForm params={STANDARD} />);

    expectOwnCompletion(STANDARD_TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
  });

  it.each<[string, () => StandardParams]>([
    ['会計の鍵が無い (/pay・/tip の支払い)', () => standardRecord(STANDARD, { contextKey: undefined })],
    ['別のお店の会計の鍵', () => standardRecord({ ...STANDARD, to: OTHER_MERCHANT })],
  ])('通常決済: %s の復元の確定は「この画面の支払いではありません」と「読み込み直す」', async (_label, record) => {
    ready();
    setStandardPayment('success-no-fee', {
      lastSubmittedParams: record(),
      lastSubmittedFrom: CUSTOMER,
      restoredFromStorage: true,
    });
    render(<CheckoutForm params={STANDARD} />);

    expectForeignCompletion(STANDARD_TX);
    await expectNoOverlay();
    expect(loadHistory()).toHaveLength(0);
    expect(loadPayerReceipts()).toHaveLength(0);
    expect(paidRecords()).toHaveLength(0);
  });

  it('通常決済: この画面から送った支払いの確定は判定しない (完了の欄と大きな完了画面・今までどおり)', async () => {
    const user = userEvent.setup();
    ready();
    const makeUi = () => <CheckoutForm params={STANDARD} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    // 判定しないことを確かめるため、判定すれば不一致になる中身 (会計の鍵なし) を持たせる。
    setStandardPayment('success-no-fee', {
      lastSubmittedParams: standardRecord(STANDARD, { contextKey: undefined }),
      lastSubmittedFrom: CUSTOMER,
    });
    rerender(makeUi());

    expect(await screen.findByRole('dialog', {}, { timeout: 3000 })).toBeInTheDocument();
    expectOwnCompletion(STANDARD_TX);
  });

  // H-U: 別の店のモバイル注文 A (利用料あり) が fee-error で復元された画面 B で「利用料を再送」を押すと、hook は
  // restoredFromStorage を false に戻す (tests/hooks/useStandardPayment.test.tsx が固定)。直す前は、その後の成功が B の完了
  // (大きな完了画面・B の店と A の額の履歴・B の「このタブで払った記録」= 開き直すと B を払えない) になった。
  // hook の「復元した試み」の印 (restoredAttempt) は再送の後も true のまま。
  describe('H-U: 復元した別の支払いの利用料を再送した後の成功', () => {
    const A_MERCHANT: Address = '0x3333333333333333333333333333333333333333';
    // A = 別の店のモバイル注文 (利用料 1% = 30 JPYC・通常決済)。
    function orderA(): { params: CheckoutParams; record: StandardParams } {
      const params: CheckoutParams = {
        ...JPYC_PARAMS,
        to: A_MERCHANT,
        mode: 'standard',
        feeKind: 'storefront',
        orderId: 'order-A',
        storeHandle: 'alice',
        webhook: `${window.location.origin}/api/order/notify?h=alice`,
      };
      return {
        params,
        record: {
          tokenAddress: deployment.address,
          merchant: A_MERCHANT,
          merchantAmount: 2_970n * 10n ** 18n,
          feeReceiver: env.feeReceiver,
          feeAmount: 30n * 10n ** 18n,
          chainId: deployment.chainId,
          saleAmount: TOTAL,
          contextKey: orderPaymentContextKey(params, 'polygon') as Hex,
        },
      };
    }

    it('別の注文 B の画面: 「この画面の支払いではありません」になり、大きな完了画面・履歴・B の払った記録・「お店に知らせる」を出さない → 開き直すと B を払える', async () => {
      feeFlags.enableMobileOrderFee = true;
      const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      vi.stubGlobal('fetch', fetchSpy);
      ready();
      const { record } = orderA();
      // B = 番号つきの注文リンク (MERCHANT・別の品目・通常決済)。
      const paramsB: CheckoutParams = {
        ...JPYC_PARAMS,
        mode: 'standard',
        orderId: 'ord-B',
        items: [{ name: 'B-only item', qty: 1, price: '500' }],
      };
      const contextKeyB = orderPaymentContextKey(paramsB, 'polygon');

      // (1) B を開くと、hook が A を fee-error で復元している。
      setStandardPayment('fee-error', { lastSubmittedParams: record, lastSubmittedFrom: CUSTOMER, restoredFromStorage: true });
      const makeUi = () => <CheckoutForm params={paramsB} />;
      const { rerender, unmount } = render(makeUi());
      expect(screen.getByRole('button', { name: '手数料の送信を再試行' })).toBeInTheDocument();
      expect(screen.queryByText(DONE_TITLE)).toBeNull();
      expect(screen.queryByText(FOREIGN_TITLE)).toBeNull();

      // (2) 利用料を再送して成功: hook は restoredFromStorage を false に戻すが、復元した試みの印は true のまま。
      fireEvent.click(screen.getByRole('button', { name: '手数料の送信を再試行' }));
      expect(standardRetryFee).toHaveBeenCalledTimes(1);
      setStandardPayment('success', {
        lastSubmittedParams: record,
        lastSubmittedFrom: CUSTOMER,
        restoredFromStorage: false,
        restoredAttempt: true,
      });
      rerender(makeUi());

      expectForeignCompletion(STANDARD_TX);
      await expectNoOverlay();
      expect(screen.queryByRole('button', { name: 'お店に知らせる' })).toBeNull();
      expect(loadHistory()).toHaveLength(0);
      expect(loadPayerReceipts()).toHaveLength(0);
      expect(rememberedOrderPayment(contextKeyB, Date.now())).toBeNull();
      expect(paidRecords()).toHaveLength(0);
      unmount();

      // (3) B を開き直す: A の印は確定で片づいている (hook は何も復元しない)。B は払われていないので払える。
      setStandardPaymentDefault();
      render(<CheckoutForm params={paramsB} />);
      expect(screen.getByRole('button', { name: /500 JPYC を支払う/ })).toBeEnabled();
      expect(screen.queryByText('このタブでお支払い済みです。上の欄からお店に知らせてください。')).toBeNull();
    });

    it('同じ注文 A の画面を読み直して再送したとき: 題は今までどおりの完了・大きな完了画面と履歴は出さない (復元した支払いのまま)', async () => {
      feeFlags.enableMobileOrderFee = true;
      const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      vi.stubGlobal('fetch', fetchSpy);
      ready();
      const { params, record } = orderA();
      setStandardPayment('fee-error', { lastSubmittedParams: record, lastSubmittedFrom: CUSTOMER, restoredFromStorage: true });
      const makeUi = () => <CheckoutForm params={params} />;
      const { rerender } = render(makeUi());
      fireEvent.click(screen.getByRole('button', { name: '手数料の送信を再試行' }));
      setStandardPayment('success', {
        lastSubmittedParams: record,
        lastSubmittedFrom: CUSTOMER,
        restoredFromStorage: false,
        restoredAttempt: true,
      });
      rerender(makeUi());

      expectOwnCompletion(STANDARD_TX);
      await expectNoOverlay();
      expect(loadHistory()).toHaveLength(0);
      expect(loadPayerReceipts()).toHaveLength(0);
    });
  });

  // ---- Pimlico (ガスレス・保存した intent の params = gasless.variables) ----
  const USDC = deploymentForSlug('usdc', 'base');
  // USDC_PARAMS の合計 (25 + 15 × 2 = 55 USDC)。
  const USDC_TOTAL = 55_000_000n;
  const GASLESS_TX = `0x${'b'.repeat(64)}`;
  type GaslessVariables = NonNullable<ReturnType<typeof useBatchPayment>['variables']>;
  function gaslessVariables(overrides: Partial<GaslessVariables> = {}): GaslessVariables {
    return {
      tokenAddress: USDC.address,
      merchant: MERCHANT,
      merchantAmount: USDC_TOTAL,
      feeReceiver: env.feeReceiver,
      feeAmount: 0n,
      saleAmount: USDC_TOTAL,
      ...overrides,
    };
  }
  function readyUsdc() {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
  }

  it.each<[string, Partial<GaslessVariables>]>([
    ['受取先・token・売上の額がこの会計と同じ', {}],
    ['gas の見積もりが変わってお店の受取が違う (gas=merchant・売上の額は同じ)', { merchantAmount: USDC_TOTAL - 123_456n }],
    ['売上の額を持たない保存 (額は比べない)', { saleAmount: undefined, merchantAmount: 1n }],
  ])('ガスレス: 別の intent の確定で、%s なら題は今までどおり (大きな完了画面・払った記録は今までどおり出さない)', async (_label, overrides) => {
    readyUsdc();
    setBatchPayment('success', undefined, { settledOtherIntent: true, variables: gaslessVariables(overrides) });
    render(<CheckoutForm params={{ ...USDC_PARAMS, gas: 'merchant' }} />);

    expectOwnCompletion(GASLESS_TX);
    await expectNoOverlay();
    expect(paidRecords()).toHaveLength(0);
  });

  it.each<[string, Partial<GaslessVariables>]>([
    ['受取先が別のお店', { merchant: OTHER_MERCHANT }],
    ['token がこの会計の token でない', { tokenAddress: deployment.address }],
    ['売上の額が違う', { saleAmount: USDC_TOTAL - 1n }],
  ])('ガスレス: 別の intent の確定で、%s なら「この画面の支払いではありません」と「読み込み直す」', async (_label, overrides) => {
    readyUsdc();
    setBatchPayment('success', undefined, { settledOtherIntent: true, variables: gaslessVariables(overrides) });
    render(<CheckoutForm params={USDC_PARAMS} />);

    expectForeignCompletion(GASLESS_TX);
    await expectNoOverlay();
    expect(paidRecords()).toHaveLength(0);
  });

  // 前のガスレスの支払いは、通常決済・relay の画面からも「同じ送信内容を再確認」で確かめられる。成功と分かったら、どの経路の
  // 画面でも、ガスレスの画面と同じ完了の欄を出し、「支払う」を出さない。
  describe.each([
    ['通常決済', { ...USDC_PARAMS, mode: 'standard' } as CheckoutParams, readyUsdc, gaslessVariables()],
    ['relay', JPYC_PARAMS, () => {
      vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
      ready();
    }, gaslessVariables({ tokenAddress: deployment.address, merchantAmount: TOTAL, saleAmount: TOTAL })],
  ] as const)('%s の画面で確かめた、前のガスレスの支払い', (_route, params, prepare, variables) => {
    it('成功と分かったら完了を出し、「支払う」を出さない (大きな完了画面・払った記録・自動の移動は出さない)', async () => {
      const user = userEvent.setup();
      prepare();
      setBatchPayment('unknown');
      const makeUi = () => <CheckoutForm params={{ ...params, successUrl: 'https://shop.example/thanks' }} />;
      const { rerender } = render(makeUi());
      await user.click(await screen.findByRole('button', { name: '同じ送信内容を再確認' }));
      expect(gaslessRetryReceipt).toHaveBeenCalledOnce();

      setBatchPayment('success', undefined, { settledOtherIntent: true, variables });
      rerender(makeUi());
      expectOwnCompletion(GASLESS_TX);
      await expectNoOverlay();
      expect(screen.queryByRole('button', { name: /を支払う/ })).toBeNull();
      expect(screen.queryByText(/秒後に|移動しています/)).toBeNull();
      expect(paidRecords()).toHaveLength(0);
    });

    it('この画面で別の経路の支払いを試みた後でも、大きな完了画面・受注の通知・自動の移動をしない', async () => {
      const user = userEvent.setup();
      const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
      vi.stubGlobal('fetch', fetchSpy);
      const assign = vi.fn();
      Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, origin: realLocation.origin, reload, assign } });
      prepare();
      setBatchPayment('idle');
      const makeUi = () => <CheckoutForm params={{ ...params, successUrl: 'https://shop.example/thanks' }} />;
      const { rerender } = render(makeUi());
      await user.click(screen.getByRole('button', { name: /を支払う/ }));
      setBatchPayment('success', undefined, { settledOtherIntent: false, variables });
      vi.useFakeTimers();
      try {
        rerender(makeUi());
        // 移動の秒読みは 1 秒ごとの描き直しで進むので、1 秒ずつ進める。
        for (let i = 0; i < 6; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      } finally {
        vi.useRealTimers();
      }
      expectOwnCompletion(GASLESS_TX);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(assign).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('別のお店への支払いなら「この画面の支払いではありません」と「読み込み直す」を出す', () => {
      prepare();
      setBatchPayment('success', undefined, { settledOtherIntent: true, variables: { ...variables, merchant: OTHER_MERCHANT } });
      render(<CheckoutForm params={params} />);
      expectForeignCompletion(GASLESS_TX);
      expect(screen.queryByRole('button', { name: /を支払う/ })).toBeNull();
    });
  });

  it('通常決済の利用料が未送信のままなら、ガスレスの完了で再送のボタンを隠さない', () => {
    readyUsdc();
    setStandardPayment('fee-error');
    setBatchPayment('success', undefined, { settledOtherIntent: true, variables: gaslessVariables() });
    render(<CheckoutForm params={{ ...USDC_PARAMS, mode: 'standard' }} />);
    expect(screen.getByRole('button', { name: '手数料の送信を再試行' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /を支払う/ })).toBeNull();
    expectOwnCompletion(GASLESS_TX);
  });

  it('通常決済の画面で支払いを試みた後に、前のガスレスの支払いを確かめても、この会計の受付番号・受注の通知を付けない', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    ready();
    const makeUi = () => <CheckoutForm params={{ ...JPYC_PARAMS, mode: 'standard', orderId: 'ORD-A', webhook: `${realLocation.origin}/api/order/notify?h=alice` }} />;
    setBatchPayment('idle');
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    await waitFor(() => expect(standardMutate).toHaveBeenCalledOnce());
    setBatchPayment('success', undefined, {
      settledOtherIntent: false,
      variables: gaslessVariables({ tokenAddress: deployment.address, merchantAmount: TOTAL, saleAmount: TOTAL }),
    });
    rerender(makeUi());
    expectOwnCompletion(GASLESS_TX);
    await expectNoOverlay();
    expect(screen.queryAllByText('受付番号')).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ガスレス: この画面から送った支払いの確定は判定しない (完了の欄と大きな完了画面・今までどおり)', async () => {
    const user = userEvent.setup();
    readyUsdc();
    const makeUi = () => <CheckoutForm params={USDC_PARAMS} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    expect(mutate).toHaveBeenCalledOnce();
    // 判定しないことを確かめるため、判定すれば不一致になる params (別のお店) を持たせる。
    setBatchPayment('success', undefined, {
      settledOtherIntent: false,
      variables: gaslessVariables({ merchant: OTHER_MERCHANT }),
    });
    rerender(makeUi());

    expect(await screen.findByRole('dialog', {}, { timeout: 3000 })).toBeInTheDocument();
    expectOwnCompletion(GASLESS_TX);
  });
});

// 第 9 回レビュー A-4: 履歴と控えの支払者は、確定時に接続しているアドレスでなく送信した時点のアドレス。確定を待つ間に
// 拡張機能で別のウォレット (B) へ切り替えても、履歴と控えに B を残さない (控えは pending → confirmed の昇格しか受けず、
// A に戻しても保存済みの支払者は直らない)。usePaymentHistory / 履歴 / 控えは実物。historyCtx.customer を今の address に
// 戻すと各 it が落ちる。
describe('CheckoutForm — 履歴と控えの支払者は送信した時点のアドレス (第 9 回レビュー A-4)', () => {
  const OTHER: Address = '0x8888888888888888888888888888888888888888';
  function switchToOther(chainId: number) {
    mockHook(useAccount, { address: OTHER, isConnected: true, chainId });
  }

  beforeEach(() => {
    window.localStorage.clear();
  });

  // A = 送った時点のアドレス。他店への支払い (A ≠ 受取先) は控えだけ・受取先 = 自分 (A = 受取先) は履歴の行も書く。
  // どちらも、判定と支払者の欄に使うのは送った A (切り替えた先の B・クリックしたときの接続先ではない)。
  const PAYERS = [
    ['他店への支払い: 控えの支払者は送った A・履歴の行は書かない', CUSTOMER],
    ['受取先 = 自分: 履歴と控えの支払者は送った A', MERCHANT],
  ] as const;
  /** 指定した tx の履歴の行の支払者 (行の順)。払った人 = 受取先 のときだけ行がある。 */
  const rowsOf = (hashes: string[]) =>
    loadHistory().filter((x) => hashes.includes(x.txHash ?? '')).map((x) => x.customer);

  it.each(PAYERS)('relay: 送信 → B に切り替え → 成功が届く でも、%s', async (_label, payer) => {
    const user = userEvent.setup();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setAccount({ connected: true, chainId: polygonAmoy.id, address: payer });
    setBalance(10_000n * 10n ** 18n);
    const makeUi = () => <CheckoutForm params={JPYC_PARAMS} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    switchToOther(polygonAmoy.id);
    rerender(makeUi());
    const txHash = `0x${'e'.repeat(64)}` as const;
    setRelayPayment('success', {
      txHash,
      variables: { merchant: MERCHANT, value: 3000n * 10n ** 18n, gasMode: 'customer' },
    });
    rerender(makeUi());
    expect(loadPayerReceipts().find((r) => r.receiptId === txHash)?.payerAddress).toBe(payer);
    expect(rowsOf([txHash])).toEqual(payer === MERCHANT ? [payer] : []);
    expect(loadHistory()).toHaveLength(payer === MERCHANT ? 1 : 0);
  });

  it.each(PAYERS)('gasless: 送信 → B に切り替え → 成功が届く でも、%s', async (_label, payer) => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id, address: payer });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    const makeUi = () => <CheckoutForm params={USDC_PARAMS} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    expect(mutate).toHaveBeenCalledOnce();
    switchToOther(baseSepolia.id);
    rerender(makeUi());
    setBatchPayment('success');
    rerender(makeUi());
    const txHash = `0x${'b'.repeat(64)}`;
    expect(loadPayerReceipts().find((r) => r.receiptId === txHash)?.payerAddress).toBe(payer);
    expect(rowsOf([txHash])).toEqual(payer === MERCHANT ? [payer] : []);
    expect(loadHistory()).toHaveLength(payer === MERCHANT ? 1 : 0);
  });

  it.each(PAYERS)('通常決済: 送信 → B に切り替え → 成功が届く でも、%s (hook が記録した送り主)', async (_label, payer) => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id, address: payer });
    setBalance(200_000_000n);
    const makeUi = () => <CheckoutForm params={STANDARD_USDC_PARAMS} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /55 USDC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    switchToOther(baseSepolia.id);
    rerender(makeUi());
    // 実物の useStandardPayment は mutate の時点の接続先を lastSubmittedFrom に残す。
    setStandardPayment('success', { lastSubmittedFrom: payer });
    rerender(makeUi());
    const txHash = `0x${'c'.repeat(64)}`;
    expect(loadPayerReceipts().find((r) => r.receiptId === txHash)?.payerAddress).toBe(payer);
    // 受取先 = 自分 のときは、店舗への送金の行と利用料の行の両方 (どちらも支払者は A)。他店への支払いはどちらも無い。
    expect(rowsOf([txHash, `0x${'d'.repeat(64)}`])).toEqual(payer === MERCHANT ? [payer, payer] : []);
    expect(loadHistory()).toHaveLength(payer === MERCHANT ? 2 : 0);
  });

  it('ガスレス: A の支払いの結果が分からない間に B で押した試みが止まっても、A の確定は A の支払いとして記録する', async () => {
    const user = userEvent.setup();
    const params: CheckoutParams = { ...USDC_PARAMS, orderId: 'ord-stopped', successUrl: 'https://shop.example/thanks', webhook: `${window.location.origin}/api/order/notify?h=alice` };
    const fetchSpy = vi.fn().mockImplementation(notifyDelivered);
    vi.stubGlobal('fetch', fetchSpy);
    onTestFinished(() => void vi.unstubAllGlobals());
    const total = 55_000_000n;
    const makeUi = () => <CheckoutForm params={params} />;
    const pay = () => screen.getByRole('button', { name: /を支払う/ });
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    setBatchPayment('idle');
    const { rerender, unmount } = render(makeUi());
    await user.click(pay());
    expect(mutate).toHaveBeenCalledOnce();
    setBatchPayment('pending');
    rerender(makeUi());
    setBatchPayment('unknown');
    rerender(makeUi());

    switchToOther(baseSepolia.id);
    // B の押下では見積もり (= お客様が払う額) が違う。
    setGasQuote('ready', 300_000n);
    setBatchPayment('idle');
    rerender(makeUi());
    await user.click(pay());
    expect(mutate).toHaveBeenCalledOnce();
    setBatchPayment('pending');
    rerender(makeUi());
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBatchPayment('unknown', undefined, { stoppedAttempt: new Error('wallet_changed') });
    rerender(makeUi());

    // 確定が届く前に B へ替える (今の接続先が支払者になっていないことを見る)。
    switchToOther(baseSepolia.id);
    rerender(makeUi());
    setBatchPayment('success');
    rerender(makeUi());
    const key = checkoutIntentContextFingerprint({
      params,
      chainId: baseSepolia.id,
      tokenAddress: deploymentForSlug('usdc', 'base').address,
      totalAtomic: total.toString(),
    });
    await waitFor(() => expect(rememberedOrderPayment(key, Date.now())).toMatchObject({ payer: CUSTOMER }));
    expect(loadPayerReceipts()[0]).toMatchObject({ payerAddress: CUSTOMER, amount: '55' });
    // 受注通知の額は A が押したときの額 (55 + 0.1)。
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).customerPays).toBe('55100000');
    // 送った額の控え (submitSnapshotRef) も消えていないので、お店のページへ戻る案内が始まる。
    expect(await screen.findByText(/秒後/)).toBeInTheDocument();
    // 読み込み直しても、同じ注文はもう払えない。
    unmount();
    setBatchPayment('idle');
    render(makeUi());
    await waitFor(() => expect(screen.queryByRole('button', { name: /USDC を支払う/ })?.hasAttribute('disabled') ?? true).toBe(true));
  });

  it('ガスレス: 最後に押した口座と、確定した支払いを払った口座が違うときは、払った口座で控えと払った記録を残す', async () => {
    const user = userEvent.setup();
    const params: CheckoutParams = { ...USDC_PARAMS, orderId: 'ord-payer' };
    const makeUi = () => <CheckoutForm params={params} />;
    switchToOther(baseSepolia.id);
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    setBatchPayment('idle');
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    setBatchPayment('success', undefined, {}, CUSTOMER);
    rerender(makeUi());
    const key = checkoutIntentContextFingerprint({
      params,
      chainId: baseSepolia.id,
      tokenAddress: deploymentForSlug('usdc', 'base').address,
      totalAtomic: '55000000',
    });
    await waitFor(() => expect(rememberedOrderPayment(key, Date.now())).toMatchObject({ payer: CUSTOMER }));
    expect(loadPayerReceipts()[0]?.payerAddress).toBe(CUSTOMER);
  });

  it.each([
    { settledSameContent: true, label: '同じ内容なら、払った口座で払った記録を残し、読み直しても払えない' },
    { settledSameContent: false, label: '別の内容なら、払った記録を残さない' },
  ])('ガスレス: この画面で試みていない口座の支払いの確定 → 完了画面は出さない。$label', async ({ settledSameContent }) => {
    const params: CheckoutParams = { ...USDC_PARAMS, orderId: 'ord-other-payer' };
    const payer: Address = '0x7777777777777777777777777777777777777777';
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    setSmartAccount(true);
    setGasQuote('ready', 100_000n);
    setBatchPayment('success', undefined, { settledOtherIntent: true, settledSameContent }, payer);
    const view = render(<CheckoutForm params={params} />);
    const key = checkoutIntentContextFingerprint({
      params,
      chainId: baseSepolia.id,
      tokenAddress: deploymentForSlug('usdc', 'base').address,
      totalAtomic: '55000000',
    });
    expect((await screen.findAllByText(`0x${'b'.repeat(64)}`)).length).toBeGreaterThan(0);
    await expect(screen.findByRole('dialog', {}, { timeout: 300 })).rejects.toThrow();
    expect(rememberedOrderPayment(key, Date.now())?.payer).toBe(settledSameContent ? payer : undefined);
    view.unmount();

    setBatchPayment('idle');
    render(<CheckoutForm params={params} />);
    const pay = await screen.findByRole('button', { name: /USDC を支払う/ });
    if (settledSameContent) expect(pay).toBeDisabled();
    else expect(pay).toBeEnabled();
  });

  // ここから下は、クリックしたときの接続先 (submittedPayerRef = CUSTOMER) と hook が実際に使った送り主 (SIGNER) を
  // 別の値にし、履歴・控え・注文の確認の署名をするウォレット (払った記録の payer) が hook の値を優先することを固定する。
  const SIGNER: Address = '0x7777777777777777777777777777777777777777';
  // hook の送り主が受取先のとき (クリックしたときの接続先 CUSTOMER は受取先でない) は、履歴の行も書く = 判定も hook の値。
  const SIGNERS = [
    ['他店への支払い: 控えと確認の署名', SIGNER],
    ['受取先 = 自分: 履歴・控え・確認の署名', MERCHANT],
  ] as const;
  function rememberedKey(params: CheckoutParams, token: 'jpyc' | 'usdc', chain: 'polygon' | 'base', total: bigint): Hex {
    const dep = deploymentForSlug(token, chain);
    return checkoutIntentContextFingerprint({
      params,
      chainId: dep.chainId,
      tokenAddress: dep.address,
      totalAtomic: total.toString(),
    });
  }

  it.each(SIGNERS)('relay (%s) のウォレットは、クリックしたときの接続先でなく hook が署名に使った from', async (_label, signer) => {
    const user = userEvent.setup();
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    const params: CheckoutParams = { ...JPYC_PARAMS, orderId: 'ord-a4' };
    const total = 3000n * 10n ** 18n;
    const makeUi = () => <CheckoutForm params={params} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(relayMutate).toHaveBeenCalledOnce();
    const txHash = `0x${'e'.repeat(64)}` as const;
    setRelayPayment('success', {
      txHash,
      variables: { merchant: MERCHANT, value: total, gasMode: 'customer' },
      lastSignedFrom: signer,
    });
    rerender(makeUi());
    expect(loadPayerReceipts().find((r) => r.receiptId === txHash)?.payerAddress).toBe(signer);
    expect(rowsOf([txHash])).toEqual(signer === MERCHANT ? [signer] : []);
    expect(loadHistory()).toHaveLength(signer === MERCHANT ? 1 : 0);
    await waitFor(() =>
      expect(rememberedOrderPayment(rememberedKey(params, 'jpyc', 'polygon', total), Date.now())).toMatchObject({
        txHash,
        payer: signer,
      }),
    );
  });

  it.each(SIGNERS)('通常決済 (%s) のウォレットは、クリックしたときの接続先でなく hook が記録した送り主 (lastSubmittedFrom)', async (_label, signer) => {
    const user = userEvent.setup();
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
    const makeUi = () => <CheckoutForm params={STANDARD_USDC_PARAMS} />;
    const { rerender } = render(makeUi());
    await user.click(screen.getByRole('button', { name: /55 USDC を支払う/ }));
    expect(standardMutate).toHaveBeenCalledOnce();
    setStandardPayment('success', { lastSubmittedFrom: signer });
    rerender(makeUi());
    const txHash = `0x${'c'.repeat(64)}`;
    expect(loadPayerReceipts().find((r) => r.receiptId === txHash)?.payerAddress).toBe(signer);
    expect(rowsOf([txHash, `0x${'d'.repeat(64)}`])).toEqual(signer === MERCHANT ? [signer, signer] : []);
    expect(loadHistory()).toHaveLength(signer === MERCHANT ? 2 : 0);
    await waitFor(() =>
      expect(rememberedOrderPayment(rememberedKey(STANDARD_USDC_PARAMS, 'usdc', 'base', 55_000_000n), Date.now())).toMatchObject({
        txHash,
        payer: signer,
      }),
    );
  });
});

// 第 10 回レビュー H-R (Codex 第 3 回の 2 つの MUST): 同じ chain の checkout で、同じタブのまま別の注文の URL へ移ると、
// 前の注文の支払いの状態が次の注文の画面に残っていた (page の key が chain だけ)。/checkout の page と同じ key
// (lib/checkoutFormKey) で描き、注文が変われば作り直すことで、A の payload を B で送らない・A の成功を B に出さない。
// 実物の relay hook で通し、差し替えるのは wagmi の署名・fetch (境界) だけ。
describe('CheckoutForm — 同じタブで別の注文へ移ると、前の注文の支払いの状態を持ち越さない (page の key)', () => {
  const ORDER: CheckoutParams = { ...JPYC_PARAMS, webhook: `${location.origin}/api/order/notify?h=alice` };
  const keyed = (params: CheckoutParams, client: QueryClient) => (
    <QueryClientProvider client={client}>
      <CheckoutForm key={checkoutFormKey(params)} params={params} />
    </QueryClientProvider>
  );
  const relayPosts = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(([url]) => String(url) === '/api/relay/jpyc');
  async function setup(signImpl: () => Promise<Hex>) {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    const { useJpycEip3009Payment: actualHook } = await vi.importActual<typeof import('@/hooks/useJpycEip3009Payment')>('@/hooks/useJpycEip3009Payment');
    vi.mocked(useJpycEip3009Payment).mockImplementation(actualHook);
    const signTypedData = vi.fn(signImpl);
    mockHook(useWalletClient, { data: { signTypedData } } as never);
    mockHook(usePublicClient, { waitForTransactionReceipt: vi.fn(async () => ({ status: 'success' })) } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    return { signTypedData, client };
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it('注文番号の無い 2 つのカート (Tea → Coffee・同じお店・同じ合計): A の 429 の後に B へ移っても、A の payload を B の画面で送らない', async () => {
    const user = userEvent.setup();
    const { signTypedData, client } = await setup(async () => `0x${'a'.repeat(130)}` as Hex);
    let relayCount = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) !== '/api/relay/jpyc') return Response.json({ ok: true });
      relayCount += 1;
      return relayCount === 1
        ? Response.json({ error: 'ip_rate_limited' }, { status: 429 })
        : Response.json({ ok: true, txHash: `0x${'b'.repeat(64)}` });
    });
    const A: CheckoutParams = { ...ORDER, items: [{ name: 'Tea', qty: 1, price: '3000' }] };
    const B: CheckoutParams = { ...ORDER, items: [{ name: 'Coffee', qty: 1, price: '3000' }] };
    const page = render(keyed(A, client));
    await waitFor(() => expect(screen.getByRole('button', { name: /を支払う/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /同じ内容で再試行/ })).toBeInTheDocument());
    expect(relayPosts(fetchSpy)).toHaveLength(1);
    const aBody = (relayPosts(fetchSpy)[0][1] as RequestInit).body;

    page.rerender(keyed(B, client));
    // 作り直した B の画面には、A の保持した署名の再送の入口が無い (同じ mount のままだと、ここで押すと A の payload を送る)。
    expect(screen.queryByRole('button', { name: /同じ内容で再試行/ })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: /を支払う/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /を支払う/ }));
    await waitFor(() => expect(relayPosts(fetchSpy)).toHaveLength(2));
    // B は B の新しい署名で送る (A の payload ではない)。
    expect(signTypedData).toHaveBeenCalledTimes(2);
    expect((relayPosts(fetchSpy)[1][1] as RequestInit).body).not.toBe(aBody);
    expect(screen.getAllByText('Coffee').length).toBeGreaterThan(0);
    expect(screen.queryByText('Tea')).toBeNull();
    page.unmount(); client.clear();
  });

  it('署名の途中で別の注文 (B・別のお店・別の注文番号) へ移った後に A の署名を承認しても、A を送らず、B の画面に A の成功を出さない', async () => {
    let approve: (signature: Hex) => void = () => undefined;
    const { signTypedData, client } = await setup(() => new Promise<Hex>((resolve) => { approve = resolve; }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input) === '/api/relay/jpyc'
        ? Response.json({ ok: true, txHash: `0x${'b'.repeat(64)}` })
        : Response.json({ ok: true }));
    const A: CheckoutParams = { ...ORDER, orderId: 'order-a', items: [{ name: 'Tea', qty: 1, price: '3000' }] };
    const B: CheckoutParams = { ...ORDER, orderId: 'order-b', to: '0x9999999999999999999999999999999999999999' as Address, items: [{ name: 'Coffee', qty: 1, price: '3000' }] };
    const page = render(keyed(A, client));
    await waitFor(() => expect(screen.getByRole('button', { name: /を支払う/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /を支払う/ }));
    await waitFor(() => expect(signTypedData).toHaveBeenCalledTimes(1));

    page.rerender(keyed(B, client));
    // B へ移った後で A の署名を承認する (同じ mount のままだと、A を保存して POST し、B の画面に成功を出す)。
    await act(async () => { approve(`0x${'a'.repeat(130)}` as Hex); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    expect(relayPosts(fetchSpy)).toHaveLength(0);
    expect(screen.queryByText(/お支払いが完了しました/)).toBeNull();
    expect(latestOrderDelivery()).toEqual({ kind: 'empty' });
    expect(screen.getByText(/受付番号 #order-b/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /を支払う/ })).toBeEnabled());
    page.unmount(); client.clear();
  });
});

// 注文の受付 (admission) を待つ間に画面を離れた (unmount した) 押下は、送信へ進まない。relay と gasless の hook は自分の
// 入口で離れた試みを止めるが、通常決済の hook の mutate は止めないので、フォームが受付の後で見る (画面を外す commit の
// 中で同期に下りる layout effect の印)。受付を待つ間は「通常決済へ切替」も受け付けない (待っている onSubmit は押した
// ときの経路のまま進むため)。
describe('CheckoutForm — 注文の受付を待つ間に画面を離れた・経路を切り替えた押下', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  function deferredAdmission() {
    const pending: Array<(response: Response) => void> = [];
    const fetchSpy = vi.fn((input: RequestInfo | URL) => String(input) === '/api/order/admission'
      ? new Promise<Response>((resolve) => { pending.push(resolve); })
      : Promise.resolve(Response.json({})));
    vi.stubGlobal('fetch', fetchSpy);
    const admissionCalls = () => fetchSpy.mock.calls.filter(([input]) => String(input) === '/api/order/admission').length;
    return { admissionCalls, admit: () => pending.shift()!(Response.json({ ok: true })) };
  }
  async function settle() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  const STANDARD_HANDLE: CheckoutParams = { ...USDC_PARAMS, mode: 'standard', storeHandle: 'coffee_shop', feeKind: 'preorder' };
  const JPYC_HANDLE: CheckoutParams = { ...JPYC_PARAMS, storeHandle: 'coffee_shop', feeKind: 'storefront' };
  const SWITCH = /通常支払い（自分でガスを払う）に切り替える/;
  function standardReady() {
    setAccount({ connected: true, chainId: baseSepolia.id });
    setBalance(200_000_000n);
  }

  it.each([false, true])('通常決済: 受付の await 中に画面を離れたら、送金の要求へ進まない (離れた=%s)', async (left) => {
    standardReady();
    const { admissionCalls, admit } = deferredAdmission();
    const view = render(<CheckoutForm params={STANDARD_HANDLE} />);
    fireEvent.click(screen.getByRole('button', { name: /を支払う/ }));
    expect(admissionCalls()).toBe(1);
    if (left) view.unmount();
    admit();
    await settle();
    expect(standardMutate).toHaveBeenCalledTimes(left ? 0 : 1);
  });

  it('StrictMode の mount → unmount → mount の後は、画面が出ているものとして受付の後に送る', async () => {
    standardReady();
    const { admit } = deferredAdmission();
    const effectRuns: string[] = [];
    // 同じ木に置いた見張りの effect で、mount → unmount → mount が実際に起きたことを確かめる。
    function EffectProbe() {
      useEffect(() => {
        effectRuns.push('mount');
        return () => {
          effectRuns.push('unmount');
        };
      }, []);
      return null;
    }
    render(<><EffectProbe /><CheckoutForm params={STANDARD_HANDLE} /></>, { reactStrictMode: true });
    expect(effectRuns).toEqual(['mount', 'unmount', 'mount']);
    fireEvent.click(screen.getByRole('button', { name: /を支払う/ }));
    admit();
    await settle();
    expect(standardMutate).toHaveBeenCalledOnce();
  });

  // 画面を外す commit では、layout effect の cleanup は commit の中で同期に走るが、passive effect の cleanup は後の task まで
  // 遅れる。その間 (DOM は消えた・passive の cleanup はまだ) に受付の応答の続きが走っても、送信へ進まない。
  // act の中では commit と passive effect が続けて流れてこの間が無いので、act の外で外す (離散でない更新 = passive は別の task)。
  it('画面を外す commit の後・passive effect の cleanup の前に受付の応答の続きが走っても、送金の要求へ進まない', async () => {
    standardReady();
    const events: string[] = [];
    let admitNow: () => void = () => undefined;
    // 応答の読み取りが microtask だけで終わる応答 (本物の Response の json() は、後の task まで遅れうる)。
    const admitted = { ok: true, json: () => { events.push('admission-read'); return Promise.resolve({ ok: true }); } };
    const fetchSpy = vi.fn((input: RequestInfo | URL) => String(input) === '/api/order/admission'
      ? new Promise<unknown>((resolve) => { admitNow = () => resolve(admitted); })
      : Promise.resolve(Response.json({})));
    vi.stubGlobal('fetch', fetchSpy);
    let hide: () => void = () => undefined;
    // 同じ commit で外れる見張り: layout の cleanup (commit の中) で受付の応答を返し、passive の cleanup の時点を記録する。
    function Probe() {
      useLayoutEffect(() => () => {
        events.push('layout-cleanup');
        admitNow();
      }, []);
      useEffect(() => () => {
        events.push('passive-cleanup');
      }, []);
      return null;
    }
    function Host() {
      const [shown, setShown] = useState(true);
      hide = () => setShown(false);
      return shown ? <><Probe /><CheckoutForm params={STANDARD_HANDLE} /></> : null;
    }
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: /を支払う/ }));
    expect(fetchSpy.mock.calls.filter(([input]) => String(input) === '/api/order/admission')).toHaveLength(1);

    const reactEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = reactEnv.IS_REACT_ACT_ENVIRONMENT;
    reactEnv.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      hide();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      reactEnv.IS_REACT_ACT_ENVIRONMENT = previous;
    }

    // 前提: 受付の応答の続きは、layout の cleanup の後・passive の cleanup の前に走った。
    expect(events).toEqual(['layout-cleanup', 'admission-read', 'passive-cleanup']);
    expect(screen.queryByRole('button', { name: /を支払う/ })).toBeNull();
    expect(standardMutate).not.toHaveBeenCalled();
  });

  function relayDegradedReady() {
    vi.mocked(resolveJpycGaslessProvider).mockReturnValue('eip3009-relay');
    setAccount({ connected: true, chainId: polygonAmoy.id });
    setBalance(10_000n * 10n ** 18n);
    // relayer の混雑の案内 (署名の前の「通常決済へ切替」) が出ている。
    vi.mocked(useRelayHealth).mockReturnValue({ degraded: true });
  }

  it('受付の await 中の「通常決済へ切替」は受け付けず、押したときの経路 (relay) のまま進む', async () => {
    relayDegradedReady();
    const { admissionCalls, admit } = deferredAdmission();
    render(<CheckoutForm params={JPYC_HANDLE} />);
    fireEvent.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    expect(admissionCalls()).toBe(1);

    // 受付を待つ間に切り替えを押す: 画面は relay のまま (切り替えの案内が残る = 通常決済になっていない)。
    fireEvent.click(screen.getByRole('button', { name: SWITCH }));
    expect(screen.getByRole('button', { name: SWITCH })).toBeInTheDocument();
    admit();
    await settle();
    expect(relayMutate).toHaveBeenCalledOnce();
    expect(standardMutate).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('受付が終わった (断られた) 後は、今までどおり通常決済へ切り替えられる', async () => {
    relayDegradedReady();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false }, { status: 409 })));
    render(<CheckoutForm params={JPYC_HANDLE} />);
    fireEvent.click(screen.getByRole('button', { name: /3000 JPYC を支払う/ }));
    await settle();
    expect(await screen.findByText('ただいま注文を受け付けていません')).toBeInTheDocument();
    expect(relayMutate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: SWITCH }));
    expect(screen.queryByRole('button', { name: SWITCH })).toBeNull();
  });
});
