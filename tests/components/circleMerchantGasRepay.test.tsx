// USDC (Circle Paymaster) で、確認待ちの後の押し直しが 2 本目の支払いにならず、別の請求に前の支払いの結果が付かないこと (money-path)。
// ガス代がお店の負担のとき、お店の着金 = 請求額 - ガスの見積もりで、見積もりは取り直すたびに変わりうる。同じ支払いかを送金の中身で見分けると、押し直しが
// 別の支払いに見える。見分けるのは請求の中身 (lib/circlePending の computePaymentHash)。
//
// 本物で通すもの: フォーム (Pay・Checkout)・見積もりの更新・useBatchPayment・executeCirclePayment・記録 (localStorage /
// sessionStorage)。見積もりの元・RPC・ウォレット・ほかの経路は偽物。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { formatUnits, getAddress, numberToHex, parseUnits, type Address, type Hex } from 'viem';
import {
  UserOperationReceiptNotFoundError,
  WaitForUserOperationReceiptTimeoutError,
} from 'viem/account-abstraction';
import { baseSepolia } from 'viem/chains';
import { useEffect, useLayoutEffect, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/messages/ja.json';
import { CheckoutForm } from '@/components/CheckoutForm';
import { PaymentForm } from '@/components/PaymentForm';
import { TipForm } from '@/components/TipForm';
import {
  ATTEMPT_KEY_PREFIX,
  computeIdempotencyKey,
  computePaymentHash,
  PENDING_KEY_PREFIX,
  type PendingRecord,
} from '@/lib/circlePending';
import { IncompatibleSmartAccountError } from '@/lib/accountDetection';
import { defaultDeploymentForSymbol } from '@/lib/tokens';
import { logPaymentEvent } from '@/lib/paymentLog';
import { HISTORY_STORAGE_KEY } from '@/lib/history/model';
import { PAYER_RECEIPTS_STORAGE_KEY } from '@/lib/payerReceipt';
import type { CheckoutParams } from '@/lib/url';
import { buildTransferCalls } from '@/lib/batchTransferCalls';
import { rememberOrderPayment } from '@/lib/orderConfirmation';
import { orderPaymentContextKey } from '@/lib/orderPaidLookup';

vi.mock('@/hooks/useSmartAccount', () => ({
  useSmartAccount: vi.fn(),
}));
vi.mock('wagmi', () => ({
  useAccount: vi.fn(),
  useWalletClient: vi.fn(() => ({ data: undefined })),
  usePublicClient: vi.fn(() => undefined),
  useReadContract: vi.fn(() => ({ data: wallet.balance, isLoading: false, error: null })),
  useSwitchChain: vi.fn(() => ({ switchChain: vi.fn(), isPending: false })),
  useConnect: vi.fn(() => ({ connectors: [], connect: vi.fn(), isPending: false, error: null })),
  useDisconnect: vi.fn(() => ({ disconnect: vi.fn() })),
  useSignMessage: vi.fn(() => ({ signMessageAsync: vi.fn(), isPending: false })),
}));
const wallet = vi.hoisted(() => ({ balance: 1_000_000_000n }));
const crossChain = vi.hoisted(() => ({ disabled: undefined as boolean | undefined, blocked: undefined as boolean | undefined, locked: false, asked: [] as string[] }));
const url = vi.hoisted(() => ({ q: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url.q),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/env', async (o) => { const a = await o<typeof import('@/lib/env')>(); return { ...a, env: { ...a.env, enableCirclePaymaster: true } }; });
// 見積もりの更新では、元 (Pimlico の RPC) だけが偽物。useGasQuoteCircle (30 秒ごとの更新)・経路・金額・画面・useBatchPayment は本物。
const quote = vi.hoisted(() => ({ calls: 0, maxFeePerGas: 1_000_000_000n, drift: 0n, down: false }));
vi.mock('@/lib/pimlico', async (o) => ({ ...(await o<typeof import('@/lib/pimlico')>()), createPimlico: () => ({
  getTokenQuotes: async () => { if (quote.down) throw new Error('quote unavailable'); return [{ exchangeRate: 3_000_000_000n, postOpGas: 20_000n }]; },
  getUserOperationGasPrice: async () => { quote.calls += 1; quote.maxFeePerGas += quote.drift; return { standard: { maxFeePerGas: quote.maxFeePerGas } }; } }) }));
vi.mock('@/hooks/useStandardPayment', () => ({ useStandardPayment: () => ({ mutate: vi.fn(), retryFee: vi.fn(), retryReceipt: vi.fn(), phase: 'idle', isPending: false, isSuccess: false, isError: false, isFeeError: false, isMerchantError: false, isUnknown: false, error: null, isRestoring: false, hasActiveIntent: false, hasAttempt: false, restoredFromStorage: false, restoredAttempt: false }) }));
vi.mock('@/hooks/useJpycEip3009Payment', () => ({ useJpycEip3009Payment: () => ({ data: undefined, error: null, isPending: false, mutate: vi.fn(), variables: undefined, recoveryState: null, isRestoring: false, hasActiveIntent: false }) }));
vi.mock('@/hooks/useRelayHealth', () => ({ useRelayHealth: () => ({ degraded: false }) }));
vi.mock('@/hooks/useGaslessUnsupportedWallet', () => ({ useGaslessUnsupportedWallet: () => false }));
vi.mock('@/components/CrossChainHint', () => ({ CrossChainHint: ({ requiredAtomic, executionDisabled, newTransferBlocked, onExecutingChange }: { requiredAtomic?: bigint; executionDisabled?: boolean; newTransferBlocked?: boolean; onExecutingChange?: (locked: boolean) => void }) => {
  Object.assign(crossChain, { disabled: executionDisabled, blocked: newTransferBlocked });
  crossChain.asked.push(`${useAccount().address}:${requiredAtomic}`);
  useEffect(() => { onExecutingChange?.(crossChain.locked); }, [onExecutingChange]);
  return null;
} }));
const recall = vi.hoisted(() => ({ shown: 0, onShown: () => {} }));
vi.mock('@/components/TipAmountRecall', async (o) => {
  const { TipAmountRecall } = await o<typeof import('@/components/TipAmountRecall')>();
  return { TipAmountRecall: (props: Parameters<typeof TipAmountRecall>[0]) => {
    recall.shown += 1;
    // DOM に反映された直後 (子の layout effect の後・後から走る effect の前) に届く押下。
    useLayoutEffect(() => { recall.onShown(); }, []);
    return <TipAmountRecall {...props} />;
  } };
});
vi.mock('@/components/ConnectButton', () => ({ ConnectButton: () => null }));
vi.mock('@/lib/paymentLog', async (o) => ({ ...(await o<typeof import('@/lib/paymentLog')>()), logPaymentEvent: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/smartAccount/circleAccount', () => {
  const broadcastCircleUserOp = vi.fn();
  return {
    signUsdcPermit: vi.fn(),
    prepareAndSignCircleUserOp: vi.fn(),
    broadcastCircleUserOp,
    prepareCircleBroadcast:
      (bundle: unknown) =>
      (signedUserOp: unknown) =>
        broadcastCircleUserOp({ bundle, signedUserOp }),
    waitForCircleReceipt: vi.fn(),
    getCircleUserOpGasPrice: vi.fn(),
    entryPoint08Address: '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108',
  };
});
// 成功の後の監査 (receipt の再計算) は best-effort の RPC。結果は支払いの成否に関係しない。
vi.mock('@/lib/circleReceiptVerifier', () => ({
  verifyCircleReceiptOnChain: vi.fn(async () => ({
    status: 'unreconciled',
    reason: 'test-stub',
  })),
}));
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useAccount, useWalletClient, usePublicClient } from 'wagmi';
import {
  signUsdcPermit,
  prepareAndSignCircleUserOp,
  broadcastCircleUserOp,
  waitForCircleReceipt,
  getCircleUserOpGasPrice,
} from '@/lib/smartAccount/circleAccount';
import { mockHook } from '../_helpers/wagmiMock';

const usdcDep = defaultDeploymentForSymbol('usdc');
const MERCHANT: Address = getAddress('0x1111111111111111111111111111111111111111');
const SPLIT_TO: Address = getAddress('0x2222222222222222222222222222222222222222');
const CUSTOMER: Address = getAddress('0x3333333333333333333333333333333333333333');
const PAYMASTER: Address = getAddress('0x3BA9A96eE3eFf3A69E2B18886AcF52027EFF8966');
const GWEI = 10n ** 9n;
const SEC = 1_000;

type PermitResult = { paymasterData: Hex; permitSignature: Hex };
type UserOpResult = { signedUserOp: Record<string, unknown>; userOpHash: Hex };
type SignRequest<T> = { approve: (value: T) => void; reject: (error: Error) => void };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PERMIT: PermitResult = {
  paymasterData: '0xpm' as Hex,
  permitSignature: `0x${'cd'.repeat(65)}` as Hex,
};

// 試みごとに別の op。nonce は本番と同じ形 (上位 192 bit = 時刻由来の key・下位 64 bit = seq 0)。
function op(byte: string, nonceMs: number) {
  const nonce = BigInt(nonceMs) << 64n;
  return {
    nonceKey: nonce >> 64n,
    signedUserOp: { sender: CUSTOMER, nonce: numberToHex(nonce), signature: '0x' + byte.repeat(65) },
    userOpHash: ('0x' + byte.repeat(32)) as Hex,
    txHash: ('0x' + byte.repeat(31) + 'ff') as Hex,
  };
}
type Op = ReturnType<typeof op>;
// 1 本目の支払い。
const OP_FIRST = op('a1', 1_700_000_000_001);
// 押し直しが新しい支払いになった場合の op (2 本目)。
const OP_SECOND = op('b2', 1_700_000_000_002);
const ALL_OPS = [OP_FIRST, OP_SECOND];

// ウォレットに出ている署名の要求 (出た順)。
let permitRequests: Array<SignRequest<PermitResult>>;
let userOpRequests: Array<SignRequest<UserOpResult>>;
// chain に取り込まれた op (hash → 取り込まれた block と時刻)。
let landed: Map<Hex, { block: bigint; ms: number }>;
// hash ごとの receipt の待ちの門 (置いた hash の待ちは、resolve するまで返らない)。
let waitGates: Map<Hex, Promise<void>>;
// hash ごとの receipt の照会 (1 回・待たない方) の門。
let lookupGates: Map<Hex, Promise<void>>;
let lookups: Hex[];
// true の間、bundler は receipt を返せない (5xx): 待ちも照会も失敗する。
let bundlerDown: boolean;
// 取り込まれた op が revert したか。
let reverted: boolean;

const readContract = vi.fn();
const getBlock = vi.fn();

const sentOps = () =>
  vi.mocked(broadcastCircleUserOp).mock.calls.map((c) => c[0].signedUserOp);

function receiptOf(o: Op) {
  return {
    receipt: { transactionHash: o.txHash, blockNumber: landed.get(o.userOpHash)!.block },
    success: !reverted,
    actualGasCost: 1000n,
  };
}

// op が chain に取り込まれる (いまの時刻の block)。
function land(o: Op, block: bigint) {
  landed.set(o.userOpHash, { block, ms: Date.now() });
}

// localStorage の Circle の記録。
function records(): PendingRecord[] {
  return Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i)!)
    .filter((key) => key.startsWith(PENDING_KEY_PREFIX))
    .map((key) => JSON.parse(window.localStorage.getItem(key)!) as PendingRecord);
}
beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  permitRequests = [];
  userOpRequests = [];
  landed = new Map();
  waitGates = new Map();
  lookupGates = new Map();
  lookups = [];
  bundlerDown = false;
  reverted = false;
  Object.assign(quote, { calls: 0, maxFeePerGas: 1_000_000_000n, drift: 0n, down: false });
  wallet.balance = 1_000_000_000n;
  Object.assign(recall, { shown: 0, onShown: () => {} });
  Object.assign(crossChain, { disabled: undefined, blocked: undefined, locked: false, asked: [] });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

  // chain の RPC。EntryPoint.getNonce(sender, key): 取り込まれた op の key は seq が 1 進んでいる。
  readContract.mockReset();
  readContract.mockImplementation(async (params: { args: readonly [Address, bigint] }) => {
    const nonceKey = params.args[1];
    const used = ALL_OPS.some((o) => o.nonceKey === nonceKey && landed.has(o.userOpHash));
    return (nonceKey << 64n) + (used ? 1n : 0n);
  });
  getBlock.mockReset();
  getBlock.mockImplementation(async (params: { blockNumber?: bigint } = {}) => {
    if (params.blockNumber === undefined) return { timestamp: BigInt(Math.floor(Date.now() / SEC)) };
    const found = [...landed.values()].find((l) => l.block === params.blockNumber);
    if (!found) throw new Error(`test: 知らない block ${params.blockNumber}`);
    return { timestamp: BigInt(Math.floor(found.ms / SEC)) };
  });

  mockHook(useSmartAccount, {
    data: {
      provider: 'circle',
      entryPointVersion: '0.8',
      chainId: baseSepolia.id,
      paymasterAddress: PAYMASTER,
      // account.client = chain の RPC の client (境界)。ここで使う 2 つの action だけの偽物。
      account: { client: { readContract, getBlock } as never },
      // confirmed の記録の結果を返すとき、circleSend は receipt を 1 回だけ照会する (bundler の RPC = 境界)。
      bundlerClient: {
        getUserOperationReceipt: (async ({ hash }: { hash: Hex }) => {
          lookups.push(hash);
          await lookupGates.get(hash);
          if (bundlerDown) throw new Error('HTTP request failed. Status: 503');
          const found = ALL_OPS.find((o) => o.userOpHash === hash);
          if (!found || !landed.has(hash)) throw new UserOperationReceiptNotFoundError({ hash });
          return receiptOf(found);
        }) as never,
      },
      deployment: usdcDep,
    },
    isLoading: false,
    error: null,
  });
  mockHook(useAccount, { chainId: baseSepolia.id, address: CUSTOMER, isConnected: true, chain: baseSepolia });
  vi.mocked(useWalletClient).mockReturnValue({ data: { _wallet: true } } as never);
  vi.mocked(usePublicClient).mockReturnValue({ _public: true } as never);

  vi.mocked(getCircleUserOpGasPrice).mockResolvedValue({
    maxFeePerGas: 5n * GWEI,
    maxPriorityFeePerGas: 1n,
  });
  vi.mocked(signUsdcPermit).mockImplementation(async (args) => {
    await Promise.resolve();
    args.beforeSign?.();
    const d = deferred<PermitResult>();
    permitRequests.push({ approve: d.resolve, reject: d.reject });
    return d.promise;
  });
  vi.mocked(prepareAndSignCircleUserOp).mockImplementation(async (args) => {
    await Promise.resolve();
    args.beforeSign?.();
    const d = deferred<UserOpResult>();
    userOpRequests.push({ approve: d.resolve, reject: d.reject });
    return d.promise;
  });
  vi.mocked(broadcastCircleUserOp).mockImplementation(async ({ signedUserOp }) => {
    const found = ALL_OPS.find((o) => o.signedUserOp.signature === signedUserOp.signature);
    if (!found) throw new Error('test: 知らない op が送られた');
    return found.userOpHash;
  });
  // receipt の待ち: 5xx なら失敗・門があれば開くまで待つ・取り込まれていれば receipt・無ければ 120 秒の timeout。
  vi.mocked(waitForCircleReceipt).mockImplementation(async ({ hash }) => {
    if (bundlerDown) throw new Error('HTTP request failed. Status: 503');
    const found = ALL_OPS.find((o) => o.userOpHash === hash);
    if (!found) throw new Error(`test: 知らない hash の receipt を待った ${hash}`);
    await waitGates.get(hash);
    if (!landed.has(hash)) throw new WaitForUserOperationReceiptTimeoutError({ hash });
    return receiptOf(found) as never;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});


const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const realSetTimeout = globalThis.setTimeout;
// 動的 import は本物の時間で終わる。
const realWait = (ms: number) => act(async () => { await new Promise<void>((r) => { realSetTimeout(() => r(), ms); }); });
const settle = async () => { for (let i = 0; i < 20; i += 1) { await tick(20); await realWait(2); } };
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 400 && !cond(); i += 1) { await tick(1); await realWait(5); }
  expect(cond()).toBe(true);
};
const payButton = () => screen.getAllByRole('button').find((b) => /支払う|を送る|同じ送信内容を再確認/.test(b.textContent ?? '')) as HTMLButtonElement;
// 署名した送金の額 (受取人の順)。
const signedAmounts = () =>
  vi.mocked(prepareAndSignCircleUserOp).mock.calls.map((c) => c[0].calls.map((call) => BigInt(`0x${call.data.slice(-64)}`)));

type Bill = { form: 'pay' | 'checkout' | 'tip'; gas?: 'merchant' | 'customer'; amount?: string; split?: string; orderId?: string; item?: string; price?: string; receiptNo?: string; product?: string; exp?: number; mode?: 'standard'; self?: boolean; preview?: boolean; checkout?: Partial<CheckoutParams>; presets?: string[] };

const THANKS = '応援ありがとう';

function open({ form, gas = 'merchant', amount = '99', split, orderId, item = '商品', price = amount, receiptNo, product, exp, mode, self, preview, checkout, presets = [amount, '7'] }: Bill) {
  url.q = `to=${self ? CUSTOMER : MERCHANT}&token=usdc&chain=base&amount=${amount}&gas=${gas}${split ? `&split=${split}` : ''}${receiptNo ? `&rcpt=${receiptNo}` : ''}${product ? `&pname=${product}` : ''}${exp ? `&exp=${exp}` : ''}${mode ? `&mode=${mode}` : ''}`;
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
  const ui = () => (
    <NextIntlClientProvider locale="ja" messages={messages as never}>
      <QueryClientProvider client={client}>
        {form === 'pay' ? <PaymentForm /> : form === 'tip' ? (
          <TipForm params={{ mode: 'gasless', to: MERCHANT, token: 'usdc', chain: 'base', presets, thanks: THANKS }} preview={preview} />
        ) : (
          <CheckoutForm params={{ to: self ? CUSTOMER : MERCHANT, token: 'usdc', chain: 'base', gas, mode: mode ?? 'gasless', orderId, items: [{ name: item, qty: 1, price }], ...checkout }} />
        )}
      </QueryClientProvider>
    </NextIntlClientProvider>
  );
  const view = render(ui());
  return { ...view, redraw: () => view.rerender(ui()) };
}

/** 1 本目を送り、receipt を確かめられないまま終わらせる。その間に見積もりが動く。1 本目は後で成立する。 */
async function payUnconfirmed(bill: Bill) {
  const view = open(bill);
  await until(() => payButton()?.disabled === false);
  bundlerDown = true;
  quote.drift = 1_000_000_000n;
  fireEvent.click(payButton());
  await until(() => permitRequests.length === 1);
  permitRequests[0].approve(PERMIT);
  await until(() => userOpRequests.length === 1);
  userOpRequests[0].approve(OP_FIRST);
  await until(() => sentOps().length >= 1);
  const before = quote.maxFeePerGas;
  for (let i = 0; i < 7; i += 1) { await tick(5_000); await realWait(1); }
  expect(quote.maxFeePerGas).toBeGreaterThan(before);
  expect(document.body.textContent).toContain('もう一度押すと、まず同じ支払いの結果を確かめ直します');
  bundlerDown = false;
  land(OP_FIRST, 100n);
  return view;
}

/** 押し直す。新しい署名を求められたら承認し、2 本目を送る。送った別々の支払いの数を返す。 */
async function payAgain(): Promise<number> {
  await until(() => payButton()?.disabled === false);
  fireEvent.click(payButton());
  await settle();
  if (permitRequests.length === 2) {
    permitRequests[1].approve(PERMIT);
    await until(() => userOpRequests.length === 2);
    land(OP_SECOND, 200n);
    userOpRequests[1].approve(OP_SECOND);
    await settle();
  }
  return new Set(sentOps().map((sent) => sent.signature)).size;
}

const SPLIT = `${SPLIT_TO}:30`;

describe('ガス代がお店の負担の USDC: 見積もりが動いた後の押し直し', () => {
  it.each<[string, Bill]>([
    ['Pay', { form: 'pay' }],
    ['Checkout', { form: 'checkout' }],
    ['Pay・分配つき', { form: 'pay', split: SPLIT }],
  ])('%s: 同じ請求の押し直しは、新しい署名を求めず 1 本目の結果を受け取る', async (_name, bill) => {
    await payUnconfirmed(bill);
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(records()).toMatchObject([{ status: 'confirmed', userOpHash: OP_FIRST.userOpHash }]);
  });

  it.each<[string, Bill, Partial<Bill>]>([
    ['Pay', { form: 'pay', receiptNo: 'R-1' }, {}],
    ['Checkout', { form: 'checkout' }, {}],
    ['同じ注文番号で、単価の書き方が変わった Checkout', { form: 'checkout', orderId: 'A-1' }, { price: '99.00' }],
  ])('%s: 読み込み直した後の押し直しも、1 本目の結果を受け取る', async (_name, bill, reopened) => {
    (await payUnconfirmed(bill)).unmount();
    open({ ...bill, ...reopened });
    expect(await payAgain()).toBe(1);
    expect(records()).toMatchObject([{ status: 'confirmed', userOpHash: OP_FIRST.userOpHash }]);
  });

  it.each<[string, Bill]>([
    ['請求額', { form: 'pay', amount: '50' }],
    ['分け方', { form: 'pay', split: `${SPLIT_TO}:40` }],
  ])('%sが違う支払いは止めない', async (_name, next) => {
    (await payUnconfirmed({ form: 'pay', split: next.split ? SPLIT : undefined })).unmount();
    open(next);
    expect(await payAgain()).toBe(2);
  });

  it.each<[string, Bill]>([
    ['Pay', { form: 'pay', receiptNo: 'R-1' }],
    ['Checkout', { form: 'checkout', orderId: 'A-1' }],
  ])('%s: 別のタブで開いても、1 本目の結果を受け取る', async (_name, bill) => {
    (await payUnconfirmed(bill)).unmount();
    window.sessionStorage.clear();
    open(bill);
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(records()).toMatchObject([{ status: 'confirmed', success: true, userOpHash: OP_FIRST.userOpHash, txHash: OP_FIRST.txHash }]);
    expect(document.body.textContent).toContain('決済完了');
  });

  it.each<[string, Bill, Bill]>([
    ['注文番号が違う会計', { form: 'checkout', orderId: 'A-1' }, { form: 'checkout', orderId: 'B-500' }],
    ['Pay の後の会計', { form: 'pay' }, { form: 'checkout', orderId: 'B-500' }],
    ['番号が無く、単価の書き方が違う会計', { form: 'checkout' }, { form: 'checkout', price: '99.00' }],
    ['レシート番号が違う QR', { form: 'pay', receiptNo: 'R-1' }, { form: 'pay', receiptNo: 'R-2' }],
    ['商品名だけが違う QR', { form: 'pay', receiptNo: 'R-1', product: 'Coffee' }, { form: 'pay', receiptNo: 'R-1', product: 'Tea' }],
    ['番号の無い QR と、番号が文字列 undefined の QR', { form: 'pay' }, { form: 'pay', receiptNo: 'undefined' }],
    ['商品名の無い QR と、商品名が文字列 undefined の QR', { form: 'pay', receiptNo: 'R-1' }, { form: 'pay', receiptNo: 'R-1', product: 'undefined' }],
  ])('%s: 同じ店・同じ額でも、前の支払いの結果を付けない', async (_name, before, next) => {
    (await payUnconfirmed(before)).unmount();
    open(next);
    expect(await payAgain()).toBe(2);
  });

  // 記録の key・scan と、このタブの対応 (hook が作る) が同じ値であること。違うと、90 秒より後の押し直しが 2 本目になる。
  it.each<[string, Bill]>([
    ['Pay', { form: 'pay' }],
    ['Checkout', { form: 'checkout', orderId: 'A-1' }],
  ])('%s: このタブの対応は、記録と同じ値で残り、結果を受け取ると消える', async (_name, bill) => {
    await payUnconfirmed(bill);
    const [record] = records();
    const mapping = `${ATTEMPT_KEY_PREFIX}${record.chainId}:${record.sender}:${record.callHash}`;
    expect(window.sessionStorage.getItem(mapping)).toBe(record.paymentAttemptId);
    expect(await payAgain()).toBe(1);
    expect(window.sessionStorage.getItem(mapping)).toBeNull();
  });

  it('署名する送金の額は、今までどおり見積もりを引いた額', async () => {
    await payUnconfirmed({ form: 'pay', split: SPLIT });
    const [[primary, second]] = signedAmounts();
    expect(primary + second).toBeLessThan(99_000_000n);
    expect(primary + second).toBeGreaterThan(90_000_000n);
    expect(second).toBe(((primary + second) * 30n) / 100n);
  });

  it('対照: ガス代がお客様の負担なら、着金の額は見積もりで動かず、1 本目の結果を受け取る', async () => {
    await payUnconfirmed({ form: 'pay', gas: 'customer' });
    expect(await payAgain()).toBe(1);
    expect(signedAmounts()).toEqual([[99_000_000n]]);
  });
});

describe('ガス代がお客様の負担の USDC: 請求の見分け方', () => {
  const customer = (bill: Bill): Bill => ({ ...bill, gas: 'customer' });
  const PAIRS: Array<[string, Bill, Bill]> = [
    ['注文番号が違う会計', { form: 'checkout', orderId: 'A-1' }, { form: 'checkout', orderId: 'B-500' }],
    ['レシート番号が違う QR', { form: 'pay', receiptNo: 'R-1' }, { form: 'pay', receiptNo: 'R-2' }],
    ['商品名だけが違う QR', { form: 'pay', product: 'Coffee' }, { form: 'pay', product: 'Tea' }],
    ['番号が無く、品名が違う会計', { form: 'checkout', item: 'Coffee' }, { form: 'checkout', item: 'Tea' }],
    ['レシート番号が違う分配つきの QR', { form: 'pay', split: SPLIT, receiptNo: 'R-1' }, { form: 'pay', split: SPLIT, receiptNo: 'R-2' }],
  ];

  it.each(PAIRS)('%s: 結果の分からない支払いの後、同じ店・同じ額でも前の結果を付けない', async (_name, before, next) => {
    (await payUnconfirmed(customer(before))).unmount();
    open(customer(next));
    expect(await payAgain()).toBe(2);
  });

  it.each(PAIRS)('%s: 支払いが成功した直後でも、前の結果を付けない', async (_name, before, next) => {
    const view = open(customer(before));
    await until(() => payButton()?.disabled === false);
    land(OP_FIRST, 100n);
    fireEvent.click(payButton());
    await until(() => permitRequests.length === 1);
    permitRequests[0].approve(PERMIT);
    await until(() => userOpRequests.length === 1);
    userOpRequests[0].approve(OP_FIRST);
    await settle();
    expect(records()).toMatchObject([{ status: 'confirmed', userOpHash: OP_FIRST.userOpHash }]);
    view.unmount();

    open(customer(next));
    expect(await payAgain()).toBe(2);
  });

  const SAME: Array<[string, Bill, Partial<Bill>]> = [
    ['Checkout', { form: 'checkout' }, {}],
    ['番号が無く、単価の書き方が変わった Checkout', { form: 'checkout' }, { price: '99.00' }],
    ['同じ注文番号で、単価の書き方が変わった Checkout', { form: 'checkout', orderId: 'A-1' }, { price: '99.00' }],
    ['Pay', { form: 'pay', receiptNo: 'R-1', product: 'Coffee' }, {}],
    ['番号の無い Pay', { form: 'pay' }, {}],
  ];

  it.each(SAME)('%s: 同じ請求なら、読み込み直して 5 分たっても、新しい署名を求めず 1 本目の結果を受け取る', async (_name, bill, reopened) => {
    (await payUnconfirmed(customer(bill))).unmount();
    const [record] = records();
    const mapping = `${ATTEMPT_KEY_PREFIX}${record.chainId}:${record.sender}:${record.callHash}`;
    expect(window.sessionStorage.getItem(mapping)).toBe(record.paymentAttemptId);
    await tick(300_000);
    open(customer({ ...bill, ...reopened }));
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(window.sessionStorage.getItem(mapping)).toBeNull();
  });

  // 確定した記録は、90 秒を過ぎると scan では結び付かない。このタブの対応 (記録と同じ値) が 1 本目に結び付ける。
  it.each(SAME)('%s: 画面を離れた後に確定し、5 分たって同じタブで開き直しても、1 本目の結果を受け取る', async (_name, bill, reopened) => {
    const view = open(customer(bill));
    await until(() => payButton()?.disabled === false);
    const gate = deferred<void>();
    waitGates.set(OP_FIRST.userOpHash, gate.promise);
    fireEvent.click(payButton());
    await until(() => permitRequests.length === 1);
    permitRequests[0].approve(PERMIT);
    await until(() => userOpRequests.length === 1);
    userOpRequests[0].approve(OP_FIRST);
    await until(() => sentOps().length === 1);
    await settle();
    view.unmount();
    land(OP_FIRST, 100n);
    gate.resolve();
    await until(() => records()[0]?.status === 'confirmed');
    await tick(300_000);

    open(customer({ ...bill, ...reopened }));
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(document.body.textContent).toContain('決済完了');
  });

  it.each(SAME)('%s: 同じ請求なら、別のタブでも、新しい署名を求めず 1 本目の結果を受け取る', async (_name, bill, reopened) => {
    (await payUnconfirmed(customer(bill))).unmount();
    window.sessionStorage.clear();
    open(customer({ ...bill, ...reopened }));
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(records()).toMatchObject([{ status: 'confirmed', userOpHash: OP_FIRST.userOpHash }]);
  });
});

describe('Pay: 結果の分からない支払いを、読み込み直した後に確かめ直す', () => {
  const CHECKING = '送信結果を確認中';
  const RECHECK = '同じ送信内容を再確認';
  const page = () => document.body.textContent ?? '';
  const history = () => window.localStorage.getItem(HISTORY_STORAGE_KEY);
  const receipts = () => window.localStorage.getItem(PAYER_RECEIPTS_STORAGE_KEY);
  const logged = () => vi.mocked(logPaymentEvent).mock.calls.map(([event]) => event.result);

  /** 1 本目を送って結果の分からないまま離れ、開き直す。履歴・控え・記録の送信は、開き直した後の分だけを見る。 */
  async function reopen(bill: Bill, before?: () => void) {
    (await payUnconfirmed({ ...bill, mode: undefined, exp: undefined })).unmount();
    window.localStorage.removeItem(HISTORY_STORAGE_KEY);
    window.localStorage.removeItem(PAYER_RECEIPTS_STORAGE_KEY);
    vi.mocked(logPaymentEvent).mockClear();
    before?.();
    return open(bill);
  }
  const recheckable = () => until(() => payButton()?.textContent === RECHECK && !payButton().disabled);

  it('記録が無ければ、今までどおり「支払う」だけを出し、別のチェーンからの支払いも止めない', async () => {
    open({ form: 'pay' });
    await until(() => payButton()?.disabled === false);
    expect(payButton().textContent).toContain('支払う');
    expect(page()).not.toContain(CHECKING);
    expect(crossChain.disabled).toBe(false);
  });

  it('確認中の欄を出し、別のチェーンからの支払いを止め、結果を受け取ったら欄を消す', async () => {
    await reopen({ form: 'pay', gas: 'customer' });
    expect(crossChain.disabled).toBe(true); // 記録を読み終わる前から止める
    await recheckable();
    expect(page()).toContain(CHECKING);
    expect(crossChain.disabled).toBe(true);
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(page()).toContain('決済完了');
    expect(page()).not.toContain(CHECKING);
  });

  it.each<[string, Bill, () => void]>([
    ['残高が足りない', { form: 'pay', gas: 'customer' }, () => { wallet.balance = 0n; }],
    ['見積もりを取れない', { form: 'pay', gas: 'customer' }, () => { quote.down = true; }],
    ['請求の期限が切れた', { form: 'pay', gas: 'customer', exp: 1 }, () => {}],
  ])('%s端末でも、前の支払いの結果を受け取れる', async (_name, bill, before) => {
    await reopen(bill, before);
    await recheckable();
    for (const text of [messages.PaymentForm.expiredTitle, messages.PaymentForm.btnExpired]) expect(page()).not.toContain(text);
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(page()).toContain(OP_FIRST.txHash);
    expect(logged()).toEqual(['success']);
    // 結果の横に、新しく払うための案内を並べない。
    for (const text of ['ガス代見積の取得に失敗', '残高が不足', messages.PaymentForm.expiredTitle, messages.PaymentForm.btnExpired]) expect(page()).not.toContain(text);
  });

  it.each([
    ['期限内', undefined, '支払う', false],
    ['期限切れ', 1, messages.PaymentForm.btnExpired, true],
  ])('確かめ直せない経路 (Circle 以外) では、欄だけを出し、ボタンは今までどおり (%s)', async (_name, exp, label, disabled) => {
    await reopen({ form: 'pay', gas: 'customer', exp }, () => {
      const now = vi.mocked(useSmartAccount)(usdcDep);
      mockHook(useSmartAccount, { ...now, data: { ...now.data, provider: 'pimlico' } } as never);
    });
    await until(() => page().includes(CHECKING));
    await settle();
    expect(page()).not.toContain(RECHECK);
    const button = screen.getAllByRole('button').find((b) => b.textContent?.includes(label)) as HTMLButtonElement;
    expect(button.disabled).toBe(disabled);
    expect(page().includes(messages.PaymentForm.expiredTitle)).toBe(disabled);
    expect(crossChain.disabled).toBe(true);
  });

  // 履歴に残るのは、受取先が自分の口座のときだけ (self)。
  const saved = (raw: string | null) => (raw ? JSON.parse(raw) : []) as Array<Record<string, unknown>>;

  it('見積もりが無いとき・お客様の負担: 控えと履歴は請求額で残し、支払った額を出す大きな完了画面は出さない', async () => {
    await reopen({ form: 'pay', gas: 'customer', self: true }, () => { quote.down = true; });
    await recheckable();
    expect(await payAgain()).toBe(1);
    expect(saved(receipts())).toMatchObject([{ txHash: OP_FIRST.txHash, totalAmount: '99' }]);
    expect(saved(history())).toMatchObject([{ txHash: OP_FIRST.txHash, merchantAmount: '99000000', saleAmount: '99000000' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    // 後から見積もりが取れても、支払った額として出さない。
    quote.down = false;
    for (let i = 0; i < 14; i += 1) { await tick(5_000); await realWait(1); }
    expect(page()).toContain(`${messages.PaymentForm.customerCustomerGas}—`);
    expect(page()).not.toMatch(/を支払う|支払う \(/);
  });

  it.each<[string, () => void]>([
    ['見積もりが無い', () => { quote.down = true; }],
    ['見積もりが請求額を超えた', () => { quote.maxFeePerGas = 10n ** 15n; }],
  ])('お店の負担で%sとき: 着金の額が分からないので、控え・履歴・集計に書かず、取引の番号だけを出す', async (_name, before) => {
    await reopen({ form: 'pay', self: true }, before);
    await recheckable();
    await settle();
    expect(await payAgain()).toBe(1);
    expect(page()).toContain(OP_FIRST.txHash);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(saved(receipts())).toEqual([]);
    expect(saved(history())).toEqual([]);
    expect(logged()).toEqual([]);
    expect(page()).not.toContain('エラー');
    expect(page()).toContain(`${messages.PaymentForm.merchantRowAfterFee}—`);
  });

  it('見積もりの無いまま確かめ直してまだ分からなくても、見積もりが取れた後に確定すれば記録する', async () => {
    await reopen({ form: 'pay', self: true }, () => { quote.down = true; });
    await recheckable();
    landed.clear();
    bundlerDown = true;
    fireEvent.click(payButton());
    for (let i = 0; i < 7; i += 1) { await tick(5_000); await realWait(1); }
    await recheckable();
    bundlerDown = false;
    quote.down = false;
    land(OP_FIRST, 100n);
    await tick(60_000);
    await settle();
    expect(await payAgain()).toBe(1);
    expect(logged()).toEqual(['success']);
    expect(saved(history())).toMatchObject([{ txHash: OP_FIRST.txHash }]);
  });

  it('確かめ直した支払いが失敗 (revert) だったら、見積もりの失敗ではなく、その結果を伝える', async () => {
    await reopen({ form: 'pay', gas: 'customer' }, () => { quote.down = true; reverted = true; });
    await recheckable();
    await payAgain();
    expect(permitRequests).toHaveLength(1);
    expect(page()).toContain(messages.PaymentForm.errorReverted);
    expect(page()).not.toContain('ガス代見積の取得に失敗');
    // 支払いは起きていないので、見積もりが戻れば新しく払える。
    quote.down = false;
    reverted = false;
    await tick(60_000);
    await until(() => /支払う/.test(payButton()?.textContent ?? '') && !payButton().disabled);
    expect(page()).not.toContain(CHECKING);
    expect(await payAgain()).toBe(2);
    expect(permitRequests).toHaveLength(2);
  });

  it('別のタブの記録は、開いたままでも、最後の送信から 30 分で外れる', async () => {
    (await payUnconfirmed({ form: 'pay', gas: 'customer' })).unmount();
    window.sessionStorage.clear();
    await tick(29 * 60_000);
    open({ form: 'pay', gas: 'customer' });
    await until(() => page().includes(CHECKING));
    for (let i = 0; i < 4; i += 1) { await tick(60_000); await realWait(20); }
    await until(() => !page().includes(CHECKING));
    expect(crossChain.disabled).toBe(false);
  });

  it('記録を読み終わる前に「支払う」を押しても、前の支払いを確かめるだけで、新しい署名を求めない', async () => {
    await reopen({ form: 'pay', gas: 'customer' });
    await until(() => payButton()?.disabled === false);
    fireEvent.click(payButton());
    await settle();
    expect(permitRequests).toHaveLength(1);
    expect(page()).toContain(OP_FIRST.txHash);
  });

  it('別のタブが署名中で止まった押下の額を、後でそのタブの支払いを確かめ直したときに記録しない', async () => {
    (await payUnconfirmed({ form: 'pay' })).unmount();
    window.sessionStorage.clear();
    // 別のタブが署名中の記録にする。
    const [record] = records();
    const key = PENDING_KEY_PREFIX + record.key;
    window.localStorage.setItem(key, JSON.stringify({ ...record, status: 'awaiting_signature', updatedAt: Date.now() }));
    open({ form: 'pay' });
    await until(() => /支払う/.test(payButton()?.textContent ?? '') && !payButton().disabled);
    const shown = () => page().split(messages.PaymentForm.merchantRowAfterFee)[1].match(/^[\d.,]+/)![0];
    const stopped = shown();
    fireEvent.click(payButton());
    await until(() => page().includes(messages.CircleErrors.busyElsewhere));
    // そのタブが送り終えた。こちらの見積もりは動く。
    window.localStorage.setItem(key, JSON.stringify({ ...record, updatedAt: Date.now() }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key })); });
    await recheckable();
    for (let i = 0; i < 14; i += 1) { await tick(5_000); await realWait(1); }
    await until(() => shown() !== stopped);
    const now = shown();
    vi.mocked(logPaymentEvent).mockClear();
    expect(await payAgain()).toBe(1);
    expect(page()).toContain(OP_FIRST.txHash);
    const [[event]] = vi.mocked(logPaymentEvent).mock.calls;
    expect(formatUnits(BigInt(event.merchantAmount), 6)).toContain(now);
    expect(now).not.toBe(stopped);
  });

  it('前に始めた別チェーン払いがあれば、画面では続きを止めず、新しい送金だけを止めると伝える', async () => {
    await reopen({ form: 'pay', gas: 'customer' }, () => { crossChain.locked = true; });
    await until(() => page().includes(CHECKING));
    expect(crossChain).toMatchObject({ disabled: false, blocked: true });
  });

  it('同じ画面での押し直しは、見積もりが動いた後でも、送ったときの額を記録する', async () => {
    await payUnconfirmed({ form: 'pay' });
    const [[sent]] = signedAmounts();
    vi.mocked(logPaymentEvent).mockClear();
    await recheckable();
    expect(await payAgain()).toBe(1);
    expect(vi.mocked(logPaymentEvent).mock.calls.map(([event]) => event.merchantAmount)).toEqual([`${sent}`]);
  });

  it('通常決済の QR でも、確認中と知らせて別のチェーンからの支払いを止める。通常決済のボタンは今までどおり', async () => {
    await reopen({ form: 'pay', gas: 'customer', mode: 'standard' });
    await until(() => page().includes(CHECKING));
    expect(crossChain.disabled).toBe(true);
    expect(payButton().textContent).toContain('支払う');
    expect(payButton().disabled).toBe(false);
  });

  it('押す直前に記録が無くなっていたら、何も送らず「支払う」に戻る', async () => {
    await reopen({ form: 'pay', gas: 'customer' });
    await recheckable();
    records().forEach((r) => window.localStorage.removeItem(PENDING_KEY_PREFIX + r.key));
    fireEvent.click(payButton());
    await until(() => /支払う/.test(payButton()?.textContent ?? ''));
    expect(permitRequests).toHaveLength(1);
    expect(page()).not.toContain(CHECKING);
    expect(crossChain.disabled).toBe(false);
    expect(logged()).toEqual([]);
  });

  it('別のタブが送った支払いを、開いたまま知る', async () => {
    (await payUnconfirmed({ form: 'pay' })).unmount();
    const saved = records().map((r) => [PENDING_KEY_PREFIX + r.key, JSON.stringify(r)] as const);
    window.localStorage.clear();
    window.sessionStorage.clear();
    open({ form: 'pay' });
    await until(() => payButton()?.disabled === false);
    expect(page()).not.toContain(CHECKING);
    saved.forEach(([key, value]) => window.localStorage.setItem(key, value));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: saved[0][0] })); });
    await recheckable();
    expect(page()).toContain(CHECKING);
  });
});

describe('Tip: 結果の分からないチップを、読み込み直した後に確かめ直す', () => {
  const CHECKING = '送信結果を確認中';
  const RECHECK = '同じ送信内容を再確認';
  const page = () => document.body.textContent ?? '';
  const receipts = () => JSON.parse(window.localStorage.getItem(PAYER_RECEIPTS_STORAGE_KEY) ?? '[]') as Array<Record<string, unknown>>;
  const recheckable = () => until(() => payButton()?.textContent === RECHECK && !payButton().disabled);
  const sendable = () => until(() => /を送る/.test(payButton()?.textContent ?? '') && !payButton().disabled);

  const preset = (n: string) => screen.getAllByRole('button').find((b) => b !== payButton() && new RegExp(`^${n}\\b`).test(b.textContent ?? ''))!;

  async function reopen(before?: () => void) {
    (await payUnconfirmed({ form: 'tip' })).unmount();
    window.localStorage.removeItem(PAYER_RECEIPTS_STORAGE_KEY);
    vi.mocked(logPaymentEvent).mockClear();
    before?.();
    return open({ form: 'tip' });
  }

  it('記録が無ければ、今までどおり「送る」だけを出し、別のチェーンからの支払いも止めない', async () => {
    open({ form: 'tip' });
    await sendable();
    expect(page()).not.toContain(CHECKING);
    expect(crossChain).toMatchObject({ disabled: false, blocked: false });
  });

  it('確認中の欄を出し、別のチェーンからの支払いを止め、結果を受け取ったら欄を消してお礼と控えを出す', async () => {
    await reopen();
    expect(crossChain.disabled).toBe(true); // 記録を読み終わる前から止める
    await recheckable();
    expect(page()).toContain(CHECKING);
    expect(crossChain).toMatchObject({ disabled: true, blocked: true });
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(page()).toContain(messages.TipForm.successTitle);
    expect(page()).toContain(THANKS);
    expect(page()).not.toContain(CHECKING);
    expect(receipts()).toMatchObject([{ txHash: OP_FIRST.txHash, totalAmount: '99' }]);
    expect(vi.mocked(logPaymentEvent).mock.calls.map(([event]) => [event.result, event.merchantAmount])).toEqual([['success', '99000000']]);
  });

  it.each<[string, () => void]>([
    ['残高が足りない', () => { wallet.balance = 0n; }],
    ['見積もりを取れない', () => { quote.down = true; }],
  ])('%s端末でも、前のチップの結果を受け取れる', async (_name, before) => {
    await reopen(before);
    await recheckable();
    for (const text of ['ガス代見積の取得に失敗', '残高が不足']) expect(page()).not.toContain(text);
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(page()).toContain(OP_FIRST.txHash);
    for (const text of ['ガス代見積の取得に失敗', '残高が不足']) expect(page()).not.toContain(text);
  });

  it('見積もりが無いとき: 控えはチップの額で残し、支払った額は推測で出さない', async () => {
    await reopen(() => { quote.down = true; wallet.balance = 0n; });
    await recheckable();
    expect(await payAgain()).toBe(1);
    expect(receipts()).toMatchObject([{ txHash: OP_FIRST.txHash, totalAmount: '99' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    const hidden = () => {
      expect(page()).toContain(`${messages.TipForm.customerRow}—`);
      expect(screen.queryByRole('dialog')).toBeNull();
      for (const text of ['ガス代見積の取得に失敗', '残高が不足', messages.TipForm.reassuranceSummaryClosed, 'USDC を送る']) expect(page()).not.toContain(text);
      expect(receipts()).toHaveLength(1);
    };
    // 見積もりが戻る前に、カスタムの額の欄に触れた (額は 0 になる)。
    fireEvent.focus(screen.getByPlaceholderText(messages.TipForm.amountCustomPlaceholderUsdc));
    await settle();
    hidden();
    // 後から見積もりが取れても、支払った額として出さない。
    quote.down = false;
    for (let i = 0; i < 14; i += 1) { await tick(5_000); await realWait(1); }
    fireEvent.click(preset('99'));
    await settle();
    expect(page()).toMatch(/最大 [\d.]+ USDC/); // 見積もりが取れた
    hidden();
    fireEvent.click(preset('7'));
    await settle();
    hidden();
  });

  it('押す直前に記録が無くなっていたら、何も送らず「送る」に戻る', async () => {
    await reopen();
    await recheckable();
    records().forEach((r) => window.localStorage.removeItem(PENDING_KEY_PREFIX + r.key));
    fireEvent.click(payButton());
    await sendable();
    expect(permitRequests).toHaveLength(1);
    expect(page()).not.toContain(CHECKING);
    expect(crossChain.disabled).toBe(false);
    expect(receipts()).toEqual([]);
  });

  it('失敗 (revert) だったらその結果を伝え、見積もりが戻れば新しく送れる', async () => {
    await reopen(() => { quote.down = true; reverted = true; });
    await recheckable();
    await payAgain();
    expect(page()).toContain(messages.TipForm.errorReverted);
    expect(page()).not.toContain('ガス代見積の取得に失敗');
    quote.down = false;
    reverted = false;
    await tick(60_000);
    await sendable();
    expect(page()).not.toContain(CHECKING);
    expect(await payAgain()).toBe(2);
  });

  it('額を変えれば別のチップとして送れ、戻せば確かめ直しに戻る', async () => {
    await reopen();
    await recheckable();
    fireEvent.click(preset('7'));
    await sendable();
    expect(page()).not.toContain(CHECKING);
    await until(() => crossChain.disabled === false && crossChain.blocked === false);
    fireEvent.click(preset('99'));
    await recheckable();
  });

  it('前に始めた別チェーン払いがあれば、画面では続きを止めず、新しい送金だけを止めると伝える', async () => {
    await reopen(() => { crossChain.locked = true; });
    await until(() => page().includes(CHECKING));
    expect(crossChain).toMatchObject({ disabled: false, blocked: true });
  });

  it('確かめ直せない経路 (Circle 以外) では、欄だけを出し、ボタンは今までどおり', async () => {
    await reopen(() => {
      const now = vi.mocked(useSmartAccount)(usdcDep);
      mockHook(useSmartAccount, { ...now, data: { ...now.data, provider: 'pimlico' } } as never);
    });
    await until(() => page().includes(CHECKING));
    await settle();
    expect(page()).not.toContain(RECHECK);
    await sendable();
    expect(crossChain.disabled).toBe(true);
  });

  it('送っている途中に画面へ戻ってきても、確認中の欄を出さない', async () => {
    open({ form: 'tip' });
    await sendable();
    const gate = deferred<void>();
    waitGates.set(OP_FIRST.userOpHash, gate.promise);
    fireEvent.click(payButton());
    await until(() => permitRequests.length === 1);
    permitRequests[0].approve(PERMIT);
    await until(() => userOpRequests.length === 1);
    userOpRequests[0].approve(OP_FIRST);
    await until(() => sentOps().length === 1);
    await settle();
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(page()).not.toContain(CHECKING);
    land(OP_FIRST, 100n);
    gate.resolve();
    await until(() => page().includes(messages.TipForm.successTitle));
    expect(page()).not.toContain(CHECKING);
  });

  it('作成画面の見本では、記録を見ない', async () => {
    (await payUnconfirmed({ form: 'tip' })).unmount();
    open({ form: 'tip', preview: true });
    await settle();
    expect(page()).not.toContain(CHECKING);
    expect(page()).not.toContain(RECHECK);
  });

  describe('先頭でない額のチップ', () => {
    const AMOUNTS = ['7', '99', '0.0000001'];
    /** 選ばれている額のボタン。 */
    const chosen = (presets = AMOUNTS) => presets.filter((amount) => preset(amount).className.includes('border-transparent'));
    /** 99 のチップの結果が分からないまま離れ、先頭が 7 の画面を開き直す。 */
    async function reopenOther(before?: () => void, presets = AMOUNTS) {
      (await payUnconfirmed({ form: 'tip' })).unmount();
      before?.();
      return open({ form: 'tip', presets });
    }

    it('開き直すと、その額を選んで確認中の欄を出し、結果を受け取れる', async () => {
      await reopenOther();
      await recheckable();
      expect(page()).toContain(CHECKING);
      expect(await payAgain()).toBe(1);
      expect(permitRequests).toHaveLength(1);
      expect(page()).toContain(messages.TipForm.successTitle);
      expect(receipts().at(-1)).toMatchObject({ txHash: OP_FIRST.txHash, totalAmount: '99' });
    });

    it('別のタブを閉じて開き直しても選ぶ。最後の送信から 30 分を過ぎた記録では選ばない', async () => {
      const view = await reopenOther(() => window.sessionStorage.clear());
      await recheckable();
      view.unmount();
      await tick(31 * 60_000);
      open({ form: 'tip', presets: AMOUNTS });
      await sendable();
      await settle();
      expect(chosen()).toEqual(['7']);
      expect(page()).not.toContain(CHECKING);
    });

    it.each<[string, () => void]>([
      ['額のボタンを押した', () => fireEvent.click(preset('7'))],
      ['額の欄に触れた', () => fireEvent.focus(screen.getByPlaceholderText(messages.TipForm.amountCustomPlaceholderUsdc))],
      ['額を打った', () => fireEvent.change(screen.getByPlaceholderText(messages.TipForm.amountCustomPlaceholderUsdc), { target: { value: '5' } })],
    ])('お客様が先に%sら、額を動かさない', async (_name, touch) => {
      const ready = vi.mocked(useSmartAccount)(usdcDep);
      const view = await reopenOther(() => mockHook(useSmartAccount, { ...ready, data: undefined } as never));
      await settle();
      touch();
      // 口座の準備が、触れた後で整う。
      mockHook(useSmartAccount, ready);
      view.redraw();
      await settle();
      await settle();
      expect(chosen()).not.toContain('99');
      expect(page()).not.toContain(CHECKING);
    });

    it.each([[['7', '99']], [['5', '99', '7']]])('複数あれば、並び順 (%j) によらず記録が最後に変わった額を選ぶ', async (presets) => {
      await reopenOther(() => {
        const [record] = records();
        const amounts = ['7', '99'].map((amount) => computePaymentHash(buildTransferCalls({ tokenAddress: usdcDep.address, merchant: MERCHANT, merchantAmount: parseUnits(amount, 6), feeReceiver: MERCHANT, feeAmount: 0n }), { tokenAddress: usdcDep.address, merchant: MERCHANT, feeAmount: 0n }));
        expect(amounts[1]).toBe(record.callHash);
        const key = computeIdempotencyKey({ chainId: record.chainId, sender: CUSTOMER, paymentAttemptId: 'other', callHash: amounts[0] });
        window.localStorage.setItem(PENDING_KEY_PREFIX + key, JSON.stringify({ ...record, key, paymentAttemptId: 'other', callHash: amounts[0], updatedAt: record.updatedAt - 1_000 }));
      }, presets);
      await until(() => chosen(presets)[0] === '99');
      await recheckable();
      expect(chosen(presets)).toEqual(['99']);
      expect(await payAgain()).toBe(1);
      expect(page()).toContain(OP_FIRST.txHash);
    });

    it('記録が無ければ、先頭の額のまま。選ぶ部品も出さない', async () => {
      open({ form: 'tip', presets: AMOUNTS });
      await sendable();
      await settle();
      expect(chosen()).toEqual(['7']);
      expect(recall.shown).toBe(0);
    });

    it('選ぶ部品が出た直後に押した額を、上書きしない', async () => {
      let pressed = false;
      await reopenOther(() => { recall.onShown = () => { pressed = true; preset('7').click(); }; });
      await until(() => pressed);
      await settle();
      expect(chosen()).toEqual(['7']);
    });

    it('送った後は、別の額の記録が見つかっても額を動かさない', async () => {
      const saved: Array<[string, string]> = [];
      await reopenOther(() => {
        for (const key of Object.keys(window.localStorage)) {
          if (key.startsWith(PENDING_KEY_PREFIX)) saved.push([key, window.localStorage.getItem(key)!]);
        }
        window.localStorage.clear();
      });
      await sendable();
      fireEvent.click(payButton());
      await until(() => permitRequests.length === 2);
      for (const [key, value] of saved) window.localStorage.setItem(key, value);
      permitRequests[1].reject(new Error('User rejected the request.'));
      await sendable();
      await settle();
      expect(chosen()).toEqual(['7']);
    });

    /** 新しい支払いは始められず、額を選ぶように伝えている。 */
    const expectOnlyRecheck = () => {
      expect(screen.getByRole('button', { name: messages.TipForm.btnSelectAmount })).toBeDisabled();
      expect(crossChain).toMatchObject({ disabled: true, blocked: true });
    };

    it.each<[string, () => void, boolean?]>([
      ['押す直前に記録が無くなっていた (見積もりは取れている)', () => { records().forEach((r) => window.localStorage.removeItem(PENDING_KEY_PREFIX + r.key)); }, true],
      ['押す直前に記録が無くなっていた', () => { records().forEach((r) => window.localStorage.removeItem(PENDING_KEY_PREFIX + r.key)); }],
      ['確かめ直した結果が失敗 (revert) だった', () => { reverted = true; }],
    ])('自動で選んだ額で%s後も、額に触れるまで新しい支払いを始めない', async (_name, before, quoted = false) => {
      await reopenOther(() => { quote.down = !quoted; }); // 見積もりを取れなくても、額を選ぶように伝える
      await recheckable();
      before();
      fireEvent.click(payButton());
      await until(() => !page().includes(CHECKING));
      await settle();
      expect(chosen()).toEqual(['99']);
      expectOnlyRecheck();
      expect(permitRequests).toHaveLength(1);
      quote.down = false;
      await tick(60_000);
      fireEvent.click(preset('99'));
      await sendable();
    });

    it.each(['cctp-v2', 'gateway'])('別チェーン払い (%s) の中断の記録があれば選ばない', async (kind) => {
      await reopenOther(() => window.localStorage.setItem(`openpay.xchain.resume.${kind}:1:${usdcDep.chainId}:${CUSTOMER}:${MERCHANT}:99000000:0`.toLowerCase(), '{}'));
      await settle();
      await settle();
      expect(chosen()).toEqual(['7']);
    });

    it('自動で選んだ額では、記録が片づいても、額に触れるまで新しい支払いを始めない', async () => {
      await reopenOther();
      await recheckable();
      act(() => {
        for (const key of Object.keys(window.localStorage)) if (key.startsWith(PENDING_KEY_PREFIX)) window.localStorage.removeItem(key);
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
      });
      await until(() => !page().includes(CHECKING));
      await settle();
      expect(chosen()).toEqual(['99']);
      expectOnlyRecheck();
      fireEvent.click(preset('99'));
      await sendable();
      expect(crossChain).toMatchObject({ disabled: false, blocked: false });
    });

    it('確かめ直せない経路 (Circle 以外) では選ばない', async () => {
      await reopenOther(() => {
        const now = vi.mocked(useSmartAccount)(usdcDep);
        mockHook(useSmartAccount, { ...now, data: { ...now.data, provider: 'pimlico' } } as never);
      });
      await sendable();
      await settle();
      expect(chosen()).toEqual(['7']);
    });

    it('口座を替えたら、前の口座の記録で選んだ額を残さない', async () => {
      const view = await reopenOther();
      await recheckable();
      mockHook(useAccount, { chainId: baseSepolia.id, address: MERCHANT, isConnected: true, chain: baseSepolia });
      view.redraw();
      await sendable();
      expect(chosen()).toEqual(['7']);
      // 新しい口座で、前の額の別チェーン払いを調べさせない。
      expect(crossChain.asked).toContain(`${CUSTOMER}:99000000`);
      expect(crossChain.asked).not.toContain(`${MERCHANT}:99000000`);
    });

    it('別チェーン払いの中断を調べている間は選ばない', async () => {
      await reopenOther(() => { crossChain.locked = true; });
      await settle();
      expect(chosen()).toEqual(['7']);
    });
  });
});

describe('Checkout: 結果の分からない支払いを、読み込み直した後に確かめ直す', () => {
  const T = messages.CheckoutForm;
  const CHECKING = T.responseUnknownTitle;
  const RECHECK = T.responseUnknownRetryButton;
  const page = () => document.body.textContent ?? '';
  const stored = (key: string) => JSON.parse(window.localStorage.getItem(key) ?? '[]') as Array<Record<string, unknown>>;
  const logged = () => vi.mocked(logPaymentEvent).mock.calls.map(([event]) => event.result);
  const recheckable = () => until(() => payButton()?.textContent === RECHECK && !payButton().disabled);
  const payable = () => until(() => /支払う/.test(payButton()?.textContent ?? '') && !payButton().disabled);
  const total = () => page().split(T.totalRow)[1]?.match(/^(—|[\d.,]+)/)?.[0];

  const gasRow = () => [...document.querySelectorAll('dt')].find((dt) => dt.textContent?.includes('ネットワーク手数料'))?.parentElement?.querySelector('dd')?.textContent;

  async function reopen(bill: Omit<Bill, 'form'> = {}, before?: () => void) {
    (await payUnconfirmed({ ...bill, form: 'checkout', mode: undefined })).unmount();
    window.localStorage.removeItem(HISTORY_STORAGE_KEY);
    window.localStorage.removeItem(PAYER_RECEIPTS_STORAGE_KEY);
    vi.mocked(logPaymentEvent).mockClear();
    before?.();
    return open({ ...bill, form: 'checkout' });
  }

  const realLocation = window.location;
  const assign = vi.fn();
  beforeEach(() => {
    assign.mockReset();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, href: realLocation.href, origin: realLocation.origin, search: '', assign } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  });

  it('記録が無ければ、今までどおり「支払う」だけを出す', async () => {
    open({ form: 'checkout' });
    await payable();
    expect(page()).not.toContain(CHECKING);
  });

  it('確認中の欄を出し、結果を受け取ったら、完了画面と控えを出して店の画面へ戻る', async () => {
    await reopen({ gas: 'customer', orderId: 'A-1', checkout: { successUrl: 'https://shop.example/thanks' } });
    await recheckable();
    expect(page()).toContain(CHECKING);
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(page()).not.toContain(CHECKING);
    expect(screen.queryByRole('dialog')).not.toBeNull();
    expect(stored(PAYER_RECEIPTS_STORAGE_KEY)).toMatchObject([{ txHash: OP_FIRST.txHash, totalAmount: '99' }]);
    expect(logged()).toEqual(['success']);
    for (let i = 0; i < 4; i += 1) await tick(1_000);
    expect(assign).toHaveBeenCalledTimes(1);
    const to = new URL(assign.mock.calls[0][0]);
    expect(to.origin + to.pathname).toBe('https://shop.example/thanks');
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ tx_hash: OP_FIRST.txHash, user_op_hash: OP_FIRST.userOpHash, order_id: 'A-1' });
  });

  it.each<[string, () => void]>([
    ['残高が足りない', () => { wallet.balance = 0n; }],
    ['見積もりを取れない', () => { quote.down = true; }],
  ])('%s端末でも、前の支払いの結果を受け取れる', async (_name, before) => {
    await reopen({ gas: 'customer' }, before);
    await recheckable();
    await settle();
    for (const text of [T.errorGasQuote, '残高が不足']) expect(page()).not.toContain(text);
    expect(await payAgain()).toBe(1);
    expect(permitRequests).toHaveLength(1);
    expect(page()).toContain(OP_FIRST.txHash);
  });

  it('見積もりが無いとき・お客様の負担: 控えと履歴は請求額で残し、支払った額は推測で出さず、店の画面へは戻る', async () => {
    await reopen({ gas: 'customer', self: true, checkout: { successUrl: 'https://shop.example/thanks' } }, () => { quote.down = true; });
    await recheckable();
    expect(await payAgain()).toBe(1);
    expect(stored(PAYER_RECEIPTS_STORAGE_KEY)).toMatchObject([{ txHash: OP_FIRST.txHash, totalAmount: '99' }]);
    expect(stored(HISTORY_STORAGE_KEY)).toMatchObject([{ txHash: OP_FIRST.txHash, merchantAmount: '99000000', saleAmount: '99000000' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(total()).toBe('—');
    for (let i = 0; i < 4; i += 1) await tick(1_000);
    expect(assign).toHaveBeenCalledTimes(1);
    // 後から見積もりが取れても、支払った額として出さない。
    quote.down = false;
    for (let i = 0; i < 14; i += 1) { await tick(5_000); await realWait(1); }
    expect([total(), gasRow()]).toEqual(['—', '—']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each<[string, () => void]>([
    ['見積もりが無い', () => { quote.down = true; }],
    ['見積もりが請求額を超えた', () => { quote.maxFeePerGas = 10n ** 15n; }],
  ])('お店の負担で%sとき: 着金の額が分からないので、控え・履歴・集計に書かず、取引の番号だけを出す', async (_name, before) => {
    await reopen({ self: true }, before);
    await recheckable();
    await settle();
    expect(page()).not.toContain(T.errorTitle);
    expect(await payAgain()).toBe(1);
    expect(page()).toContain(OP_FIRST.txHash);
    expect(gasRow()).toBe('—');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stored(PAYER_RECEIPTS_STORAGE_KEY)).toEqual([]);
    expect(stored(HISTORY_STORAGE_KEY)).toEqual([]);
    expect(logged()).toEqual([]);
  });

  it('同じ画面での押し直しは、見積もりが動いた後でも、送ったときの額を記録して出す', async () => {
    const view = open({ form: 'checkout', gas: 'customer' });
    await payable();
    const shown = total();
    const gas = gasRow();
    expect(gas).toContain('最大');
    view.unmount();
    await payUnconfirmed({ form: 'checkout', gas: 'customer' });
    expect(total()).not.toBe(shown); // 見積もりが動いた
    await recheckable();
    expect(await payAgain()).toBe(1);
    expect([total(), gasRow()]).toEqual([shown, gas]);
    expect(screen.getByRole('dialog').textContent).toContain(shown);
  });

  it('同じ画面での押し直しは、お店の負担なら、署名した着金の額を記録する', async () => {
    await payUnconfirmed({ form: 'checkout' });
    const [[sent]] = signedAmounts();
    vi.mocked(logPaymentEvent).mockClear();
    await recheckable();
    expect(await payAgain()).toBe(1);
    expect(vi.mocked(logPaymentEvent).mock.calls.map(([event]) => event.merchantAmount)).toEqual([`${sent}`]);
  });

  describe('注文の受付', () => {
    const SHOP: Omit<Bill, 'form'> = { gas: 'customer', checkout: { storeHandle: 'shop', feeKind: 'storefront' } };
    let answer: () => Promise<boolean>;
    const admission = vi.fn();
    const asked = () => admission.mock.calls.filter(([to]) => `${to}`.includes('/api/order/admission')).length;
    beforeEach(() => {
      answer = async () => true;
      admission.mockReset();
      admission.mockImplementation(async () => { const ok = await answer(); return { ok, json: async () => ({ ok }) }; });
      vi.stubGlobal('fetch', admission);
    });
    /** 結果の分からない記録を残して離れ、記録を隠して開き直す。返した関数で、別のタブが書いたように戻す。 */
    async function hiddenRecord() {
      (await payUnconfirmed({ ...SHOP, form: 'checkout' })).unmount();
      const saved = records().map((r) => [PENDING_KEY_PREFIX + r.key, JSON.stringify(r)] as const);
      window.localStorage.clear();
      window.sessionStorage.clear();
      open({ ...SHOP, form: 'checkout' });
      await payable();
      return () => {
        saved.forEach(([key, value]) => window.localStorage.setItem(key, value));
        act(() => { window.dispatchEvent(new StorageEvent('storage', { key: saved[0][0] })); });
      };
    }

    it('断られた後でも、送った支払いの結果は、受付を通さずに受け取れる', async () => {
      const appear = await hiddenRecord();
      answer = async () => false;
      fireEvent.click(payButton());
      await until(() => page().includes(T.orderNotAccepting));
      expect(asked()).toBe(2);
      appear();
      await recheckable();
      expect(page()).not.toContain(T.orderNotAccepting);
      expect(await payAgain()).toBe(1);
      expect(page()).toContain(OP_FIRST.txHash);
      expect(asked()).toBe(2);
      expect(permitRequests).toHaveLength(1);
    });

    it('待つ間に前の支払いの記録が見つかったら、押した新しい支払いは続けず、確かめ直しのボタンに替える', async () => {
      const appear = await hiddenRecord();
      const gate = deferred<boolean>();
      answer = () => gate.promise;
      const lookedUp = lookups.length;
      vi.mocked(waitForCircleReceipt).mockClear();
      fireEvent.click(payButton());
      await until(() => asked() === 2);
      appear();
      await until(() => page().includes(CHECKING));
      gate.resolve(true);
      await recheckable();
      await settle();
      expect(payButton().textContent).toBe(RECHECK);
      expect(permitRequests).toHaveLength(1);
      expect(lookups).toHaveLength(lookedUp);
      expect(waitForCircleReceipt).not.toHaveBeenCalled();
    });
  });

  it('注文リンク: ガス代が分からないまま確定しても、お店に知らせる欄を出し、払った記録を残す', async () => {
    const link: Omit<Bill, 'form'> = { gas: 'customer', orderId: 'A-1', checkout: { ship: 'ask', contact: { kind: 'mail', address: 'shop@example.com' } } };
    const view = await reopen(link, () => { quote.down = true; });
    await recheckable();
    expect(await payAgain()).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    const mail = decodeURIComponent(screen.getAllByRole('link').map((a) => a.getAttribute('href') ?? '').find((href) => href.startsWith('mailto:'))!);
    expect(mail).toContain(OP_FIRST.txHash);
    expect(mail).toContain('99 USDC');
    view.unmount();
    open({ ...link, form: 'checkout' });
    await until(() => page().includes(T.paidInThisTabNote));
  });

  it('支払い済みの会計では、結果の分からない前の支払いがあっても、確かめ直し (送り直し) をさせない', async () => {
    const link: Omit<Bill, 'form'> = { gas: 'customer', orderId: 'A-1', checkout: { ship: 'ask' } };
    const paid = { to: MERCHANT, token: 'usdc', chain: 'base', gas: 'customer', mode: 'gasless', orderId: 'A-1', items: [{ name: '商品', qty: 1, price: '99' }], ship: 'ask' } as CheckoutParams;
    await reopen(link, () => {
      rememberOrderPayment(orderPaymentContextKey(paid, 'base'), { txHash: OP_SECOND.txHash, paidAt: Date.now() });
      landed.clear();
    });
    await until(() => page().includes(CHECKING) && page().includes(T.paidInThisTabNote));
    await settle();
    expect(payButton().disabled).toBe(true);
    const sent = sentOps().length;
    // 描画の disabled に頼らず、押下の処理そのものも止める。
    const props = Object.entries(payButton()).find(([key]) => key.startsWith('__reactProps'))![1] as { onClick: () => void };
    await act(async () => { props.onClick(); });
    await settle();
    expect(sentOps()).toHaveLength(sent);
    expect(permitRequests).toHaveLength(1);
    expect(page()).toContain(CHECKING);
  });

  it('別のタブが署名中で止まった押下の額を、後でそのタブの支払いを確かめ直したときに記録しない', async () => {
    (await payUnconfirmed({ form: 'checkout' })).unmount();
    window.sessionStorage.clear();
    const [record] = records();
    const key = PENDING_KEY_PREFIX + record.key;
    window.localStorage.setItem(key, JSON.stringify({ ...record, status: 'awaiting_signature', updatedAt: Date.now() }));
    open({ form: 'checkout' });
    await payable();
    const stopped = gasRow();
    fireEvent.click(payButton());
    await until(() => page().includes(messages.CircleErrors.busyElsewhere));
    // そのタブが送り終えた。こちらの見積もりは動く。
    window.localStorage.setItem(key, JSON.stringify({ ...record, updatedAt: Date.now() }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key })); });
    await recheckable();
    for (let n = 0; n < 14; n += 1) { await tick(5_000); await realWait(1); }
    await until(() => gasRow() !== stopped);
    const gas = Number(gasRow()!.match(/[\d.]+/)![0]);
    vi.mocked(logPaymentEvent).mockClear();
    expect(await payAgain()).toBe(1);
    const [[event]] = vi.mocked(logPaymentEvent).mock.calls;
    expect(Number(formatUnits(BigInt(event.merchantAmount), 6))).toBeCloseTo(99 - gas, 4);
  });

  it('お店の負担で失敗 (revert) した後、見積もりが請求額を超えていれば、払えない理由を伝える', async () => {
    await reopen({}, () => { quote.maxFeePerGas = 10n ** 15n; reverted = true; });
    await recheckable();
    await settle();
    await payAgain();
    await until(() => page().includes(T.errorMerchantUnderflow.split('{')[0]));
  });

  it('押す直前に記録が無くなっていたら、何も送らず「支払う」に戻る', async () => {
    await reopen({ gas: 'customer' });
    await recheckable();
    records().forEach((r) => window.localStorage.removeItem(PENDING_KEY_PREFIX + r.key));
    fireEvent.click(payButton());
    await payable();
    expect(permitRequests).toHaveLength(1);
    expect(page()).not.toContain(CHECKING);
    expect(logged()).toEqual([]);
  });

  it('失敗 (revert) だったらその結果を伝え、見積もりが戻れば新しく払える', async () => {
    await reopen({ gas: 'customer' }, () => { quote.down = true; reverted = true; });
    await recheckable();
    await payAgain();
    expect(page()).toContain(T.errorReverted);
    expect(page()).not.toContain(T.errorGasQuote);
    quote.down = false;
    reverted = false;
    await tick(60_000);
    await payable();
    expect(page()).not.toContain(CHECKING);
    expect(await payAgain()).toBe(2);
  });

  it('Circle 以外の経路と、そこから切り替えた通常決済では、欄だけを出し、ボタンは今までどおり', async () => {
    const now = vi.mocked(useSmartAccount)(usdcDep);
    const view = await reopen({ gas: 'customer' }, () => {
      mockHook(useSmartAccount, { ...now, data: { ...now.data, provider: 'pimlico' } } as never);
    });
    await until(() => page().includes(CHECKING));
    await payable();
    expect(page()).not.toContain(RECHECK);
    view.unmount();
    mockHook(useSmartAccount, { ...now, data: undefined, error: new IncompatibleSmartAccountError({ delegateAddress: null, i18nKey: 'errorPristineNoBootstrap' }) } as never);
    open({ form: 'checkout', gas: 'customer' });
    fireEvent.click(screen.getByRole('button', { name: messages.SmartAccountFallback.switchButton }));
    await payable();
    await until(() => page().includes(CHECKING));
    expect(page()).not.toContain(RECHECK);
  });

  it('送っている途中に画面へ戻ってきても、確認中の欄を出さない', async () => {
    open({ form: 'checkout' });
    await payable();
    const gate = deferred<void>();
    waitGates.set(OP_FIRST.userOpHash, gate.promise);
    fireEvent.click(payButton());
    await until(() => permitRequests.length === 1);
    permitRequests[0].approve(PERMIT);
    await until(() => userOpRequests.length === 1);
    userOpRequests[0].approve(OP_FIRST);
    await until(() => sentOps().length === 1);
    await settle();
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(page()).not.toContain(CHECKING);
    land(OP_FIRST, 100n);
    gate.resolve();
    await until(() => page().includes(T.successTitle));
    expect(page()).not.toContain(CHECKING);
  });
});
