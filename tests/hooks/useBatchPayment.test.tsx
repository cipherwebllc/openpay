import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  decodeFunctionData,
  erc20Abi,
  getAddress,
  UserRejectedRequestError,
  type Address,
  type Hex,
} from 'viem';
import { base, baseSepolia, polygon } from 'viem/chains';
import type { ReactNode } from 'react';
import {
  PIMLICO_PENDING_KEY_PREFIX,
  useBatchPayment,
} from '@/hooks/useBatchPayment';
import { GasCongestedError, isGasCongestedError } from '@/lib/gasCeiling';
import {
  PendingAuthorizationError,
  PendingStateError,
  PendingStoreUnavailableError,
  PendingStoreWriteError,
} from '@/lib/circlePending';
import { defaultDeploymentForSymbol, type PaymasterMode } from '@/lib/tokens';

const usdcDep = defaultDeploymentForSymbol('usdc');
const jpycDep = defaultDeploymentForSymbol('jpyc');

// 外部依存である useSmartAccount を境界モック。テスト対象 (useBatchPayment)
// の実コードは実行され、calls 配列の組み立てや encodeFunctionData の動作が
// 実際にチェックされる。
vi.mock('@/hooks/useSmartAccount', () => ({
  useSmartAccount: vi.fn(),
}));
vi.mock('wagmi', () => ({
  useAccount: vi.fn(),
  // 本ファイルは全て Pimlico (provider!=='circle') 経路なので circle 分岐は走らず、
  // walletClient/publicClient は使われない。destructure が落ちない安全既定のみ与える。
  useWalletClient: vi.fn(() => ({ data: undefined })),
  usePublicClient: vi.fn(() => undefined),
}));
// logger は境界モック (sponsorship 収支突合の warn/info を assert するため)。
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// resolvePaymasterMode を境界モック。reconcile の sponsorship/erc20 分岐を
// testnet の fallback 挙動に依存せず決定論的に制御する (既定は実装に委譲)。
vi.mock('@/lib/pimlico', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/pimlico')>('@/lib/pimlico');
  return { ...actual, resolvePaymasterMode: vi.fn(actual.resolvePaymasterMode) };
});
// Circle 経路の二重決済耐性 FSM (executeCirclePayment) と gas price 取得は境界モック。
// useBatchPayment の provider 分岐 + permitAmount/calls threading + gas ceiling を検証する。
vi.mock('@/lib/smartAccount/circleSend', () => ({
  executeCirclePayment: vi.fn(),
  // useBatchPayment.onError が instanceof で判定するため、実クラスと同型の stub を提供。
  CirclePendingError: class CirclePendingError extends Error {
    userOpHash?: string;
    constructor(userOpHash?: string) {
      super('pending');
      this.name = 'CirclePendingError';
      this.userOpHash = userOpHash;
    }
  },
}));
vi.mock('@/lib/smartAccount/circleAccount', () => ({
  getCircleUserOpGasPrice: vi.fn(),
  // dynamic import される lib/circleReceiptAudit が読むため必須。
  entryPoint08Address: '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108',
}));
// verify は best-effort。lib/circleReceiptAudit が使う circleReceiptVerifier を stub し、
// 実 RPC を叩かせない (verify 失敗で unreconciled に倒れるが decision には影響しない)。
vi.mock('@/lib/circleReceiptVerifier', () => ({
  verifyCircleReceiptOnChain: vi.fn(async () => ({
    status: 'unreconciled',
    reason: 'test-stub',
  })),
}));
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useAccount, useWalletClient, usePublicClient } from 'wagmi';
import { logger } from '@/lib/logger';
import { resolvePaymasterMode } from '@/lib/pimlico';
import {
  executeCirclePayment,
  CirclePendingError,
} from '@/lib/smartAccount/circleSend';
import { getCircleUserOpGasPrice } from '@/lib/smartAccount/circleAccount';
import { mockHook } from '../_helpers/wagmiMock';
import {
  createFakeBundlerWorld,
  fakePimlicoClients,
  type FakeBundlerWorld,
} from '../_helpers/fakePimlicoBundler';

const TOKEN: Address = getAddress(
  '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
);
const MERCHANT: Address = getAddress(
  '0x1111111111111111111111111111111111111111',
);
const FEE_RECV: Address = getAddress(
  '0x2222222222222222222222222222222222222222',
);

function pimlicoPendingKeys(): string[] {
  return Array.from(
    { length: window.localStorage.length },
    (_, index) => window.localStorage.key(index),
  ).filter(
    (key): key is string =>
      key !== null && key.startsWith(PIMLICO_PENDING_KEY_PREFIX),
  );
}

function makeWrapper() {
  const qc = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

const GWEI = 10n ** 9n;

// 型を付けない vi.fn (ReturnType<typeof vi.fn>) は vitest 4 以降で関数の型に代入できない (Mock<Procedure | Constructable>)。
// smartAccountClient / pimlicoClient の関数に代入できる形を明示する。any は test が読む所だけ: sendUserOperation の
// 引数 (calls を中身まで読む) と receipt の戻り値 (fixture は viem の receipt の一部だけを返す)。
type SendUserOperation = (parameters: any) => Promise<Hex>;
type WaitForUserOperationReceipt = (parameters: { hash: Hex }) => Promise<any>;
type GasPriceTier = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
type GetUserOperationGasPrice = () => Promise<{ slow: GasPriceTier; standard: GasPriceTier; fast: GasPriceTier }>;
let sendUserOperation: Mock<SendUserOperation>;
let waitForUserOperationReceipt: Mock<WaitForUserOperationReceipt>;
let getUserOperationGasPrice: Mock<GetUserOperationGasPrice>;
// bundler・EntryPoint の偽物 (test ごとに作り直す)。mountReady を 2 回呼ぶ test (reload の模擬) では
// 同じ世界のまま client だけ作り直す = ページを読み直しても bundler は送信済みの op を覚えている。
let world: FakeBundlerWorld;

// useSmartAccount の data の偽物は tests/_helpers/fakePimlicoBundler.ts の 1 つに寄せる (第 10 回レビュー A-1)。
// 送信は「準備 → 署名 → 保存 → 送信」に分かれたので、この file の `sendUserOperation` の mock は
// 「UserOperation を 1 本作って送った」を表す: helper が準備の段で 1 回呼び (calls を渡す・reject は
// そのまま hook に届く)、返した hash が bundler の返す hash になる。期待値は分ける前のまま。
function pimlicoData(paymasterMode: GaslessPaymasterMode) {
  return fakePimlicoClients({
    world,
    paymasterMode,
    legacySendUserOperation: sendUserOperation,
    waitForUserOperationReceipt,
    getUserOperationGasPrice,
  }).data;
}

// useBatchPayment は gasless 経路でのみ呼ばれるため、'unavailable' は到達不能。
// テストの paymasterMode も SmartAccountBundle と同じ narrow union を使う。
type GaslessPaymasterMode = Exclude<PaymasterMode, 'unavailable'>;

function mountReady(opts?: {
  maxFeePerGas?: bigint;
  chainId?: number;
  paymasterMode?: GaslessPaymasterMode;
}) {
  // testnet (Base Sepolia, 既定 ceiling 1000 gwei) を使い、観測値はその下を既定。
  const maxFeePerGas = opts?.maxFeePerGas ?? 50n * GWEI;
  const chainId = opts?.chainId ?? baseSepolia.id;
  const paymasterMode: GaslessPaymasterMode = opts?.paymasterMode ?? 'sponsorship';

  sendUserOperation = vi
    .fn<SendUserOperation>()
    .mockResolvedValue(`0x${'a'.repeat(64)}` as Hex);
  waitForUserOperationReceipt = vi.fn<WaitForUserOperationReceipt>().mockResolvedValue({
    success: true,
    actualGasCost: 1_000n,
    receipt: {
      transactionHash: `0x${'b'.repeat(64)}` as Hex,
      blockNumber: 12345n,
    },
  });
  getUserOperationGasPrice = vi.fn<GetUserOperationGasPrice>().mockResolvedValue({
    slow: { maxFeePerGas: maxFeePerGas / 2n, maxPriorityFeePerGas: 1n },
    standard: { maxFeePerGas, maxPriorityFeePerGas: 1n },
    fast: { maxFeePerGas, maxPriorityFeePerGas: 1n },
  });

  mockHook(useSmartAccount, {
    data: pimlicoData(paymasterMode),
    isLoading: false,
    error: null,
  });
  mockHook(useAccount, { chainId });
}

describe('useBatchPayment', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    window.localStorage.clear();
    world = createFakeBundlerWorld();
    // resolvePaymasterMode を毎テスト実装に戻す (mockReturnValue は clearAllMocks で
    // 消えず leak するため)。各テストは必要に応じ mockReturnValue で上書きする。
    const actual =
      await vi.importActual<typeof import('@/lib/pimlico')>('@/lib/pimlico');
    vi.mocked(resolvePaymasterMode).mockImplementation(
      actual.resolvePaymasterMode,
    );
  });

  it('店主送金 + 手数料を 1 つの UserOp の calls[2] にバッチ化', async () => {
    mountReady();
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 99_000_000n,
      feeReceiver: FEE_RECV,
      feeAmount: 1_000_000n,
    });

    await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());

    const arg = sendUserOperation.mock.calls[0][0];
    expect(arg.calls).toHaveLength(2);
    expect(arg.calls[0].to.toLowerCase()).toBe(TOKEN.toLowerCase());
    expect(arg.calls[1].to.toLowerCase()).toBe(TOKEN.toLowerCase());

    // 1 件目: 店主への transfer
    const d1 = decodeFunctionData({ abi: erc20Abi, data: arg.calls[0].data });
    expect(d1.functionName).toBe('transfer');
    expect((d1.args as readonly unknown[])[0]).toBeTypeOf('string');
    expect(
      ((d1.args as readonly [string, bigint])[0] as string).toLowerCase(),
    ).toBe(MERCHANT.toLowerCase());
    expect((d1.args as readonly [string, bigint])[1]).toBe(99_000_000n);

    // 2 件目: 運営への手数料 transfer
    const d2 = decodeFunctionData({ abi: erc20Abi, data: arg.calls[1].data });
    expect(d2.functionName).toBe('transfer');
    expect(
      ((d2.args as readonly [string, bigint])[0] as string).toLowerCase(),
    ).toBe(FEE_RECV.toLowerCase());
    expect((d2.args as readonly [string, bigint])[1]).toBe(1_000_000n);

    await waitFor(() =>
      expect(waitForUserOperationReceipt).toHaveBeenCalledOnce(),
    );
  });

  it('merchantAmount = 0 の場合は手数料のみの 1 call', async () => {
    mountReady();
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 0n,
      feeReceiver: FEE_RECV,
      feeAmount: 100_000n,
    });

    await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());
    const arg = sendUserOperation.mock.calls[0][0];
    expect(arg.calls).toHaveLength(1);
    const d = decodeFunctionData({ abi: erc20Abi, data: arg.calls[0].data });
    expect((d.args as readonly [string, bigint])[1]).toBe(100_000n);
  });

  it('Phase 1: feeAmount = 0 でも batch は成立、calls から fee transfer が除外される', async () => {
    mountReady();
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 50_000_000n,
      feeReceiver: FEE_RECV,
      feeAmount: 0n,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(sendUserOperation).toHaveBeenCalledOnce();
    const arg = sendUserOperation.mock.calls[0][0];
    // merchant transfer 1 件のみ、fee transfer なし
    expect(arg.calls).toHaveLength(1);
    const d = decodeFunctionData({ abi: erc20Abi, data: arg.calls[0].data });
    expect((d.args as readonly [string, bigint])[0]).toBe(MERCHANT);
    expect((d.args as readonly [string, bigint])[1]).toBe(50_000_000n);
  });

  it('JPYC ガス無料化: sponsorship + reimbursement 0 (feeAmount=0) でも reject せず送信成立', async () => {
    // 旧「JPYC sponsorship は reimbursement (feeAmount>0) 必須」濫用防御ガードは撤去。
    // JPYC は OpenPay が gas を全額負担し一切徴収しないため、feeReceiver 集約額が 0 でも
    // 送信が成立する (merchant transfer のみ・feeReceiver transfer なし)。
    mountReady({ maxFeePerGas: 50n * GWEI, chainId: baseSepolia.id });
    vi.mocked(resolvePaymasterMode).mockReturnValue('sponsorship');
    const { result } = renderHook(() => useBatchPayment(jpycDep), {
      wrapper: makeWrapper(),
    });

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 50_000_000n,
      feeReceiver: FEE_RECV,
      feeAmount: 0n,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(sendUserOperation).toHaveBeenCalledOnce();
    const arg = sendUserOperation.mock.calls[0][0];
    // merchant transfer 1 件のみ (gas 立替回収なし → feeReceiver transfer は載らない)
    expect(arg.calls).toHaveLength(1);
    const d = decodeFunctionData({ abi: erc20Abi, data: arg.calls[0].data });
    expect((d.args as readonly [string, bigint])[0]).toBe(MERCHANT);
    expect((d.args as readonly [string, bigint])[1]).toBe(50_000_000n);
  });

  it('merchantAmount=0 かつ fee=0 (空 batch) → 送信せずエラー (Codex P2 fix)', async () => {
    // Phase 1 で fee>0 guard を撤去した結果 calls=[] の UserOp が送られ得たため、
    // calls.length===0 を明示 reject する。空 UserOp に gas を払う事故を防ぐ。
    mountReady();
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 0n,
      feeReceiver: FEE_RECV,
      feeAmount: 0n,
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toMatch(/送金額が 0/);
    expect(sendUserOperation).not.toHaveBeenCalled();
  });

  it('Smart Account 未準備 → エラー', async () => {
    mockHook(useSmartAccount, {
      data: undefined,
      isLoading: true,
      error: null,
    });
    mockHook(useAccount, { chainId: baseSepolia.id });
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 1n,
      feeReceiver: FEE_RECV,
      feeAmount: 1n,
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toMatch(/Smart Account/);
  });

  it('enabled=false を useSmartAccount に伝播する', () => {
    mockHook(useSmartAccount, {
      data: undefined,
      isLoading: false,
      error: null,
    });
    mockHook(useAccount, { chainId: baseSepolia.id });

    renderHook(() => useBatchPayment(usdcDep, false), {
      wrapper: makeWrapper(),
    });

    // disableCircle (第3引数) は既定 false で伝播する。
    expect(useSmartAccount).toHaveBeenCalledWith(usdcDep, false, false);
  });

  it('disableCircle=true を useSmartAccount に伝播する (TipForm 経路)', () => {
    mockHook(useSmartAccount, {
      data: undefined,
      isLoading: false,
      error: null,
    });
    mockHook(useAccount, { chainId: baseSepolia.id });

    renderHook(() => useBatchPayment(usdcDep, true, true), {
      wrapper: makeWrapper(),
    });

    // Circle 抑止が決済実行 client にも伝播することを fence (TipForm の USDC tip が
    // Circle に routing されて permitAmount 不在で throw する regression を防ぐ)。
    expect(useSmartAccount).toHaveBeenCalledWith(usdcDep, true, true);
  });

  it('成功時に userOpHash と txHash を返却', async () => {
    mountReady();
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 99_000_000n,
      feeReceiver: FEE_RECV,
      feeAmount: 1_000_000n,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data!.success).toBe(true);
    expect(result.current.data!.userOpHash).toMatch(/^0x[a-f]{64}$/i);
    expect(result.current.data!.txHash).toMatch(/^0x[a-f]{64}$/i);
    expect(result.current.data!.blockNumber).toBe(12345n);
  });

  it('extraRecipients (split) が指定されると calls に追加される', async () => {
    mountReady();
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    const B: Address = getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const C: Address = getAddress('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 50_000_000n,
      feeReceiver: FEE_RECV,
      feeAmount: 1_000_000n,
      extraRecipients: [
        { to: B, amount: 30_000_000n },
        { to: C, amount: 19_000_000n },
      ],
    });

    await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());
    const arg = sendUserOperation.mock.calls[0][0];
    // primary + 2 extras + fee = 4 calls
    expect(arg.calls).toHaveLength(4);
    // 2nd call: B
    const dB = decodeFunctionData({ abi: erc20Abi, data: arg.calls[1].data });
    expect((dB.args as readonly [string, bigint])[0].toLowerCase()).toBe(
      B.toLowerCase(),
    );
    expect((dB.args as readonly [string, bigint])[1]).toBe(30_000_000n);
    // 3rd call: C
    const dC = decodeFunctionData({ abi: erc20Abi, data: arg.calls[2].data });
    expect((dC.args as readonly [string, bigint])[0].toLowerCase()).toBe(
      C.toLowerCase(),
    );
    // 4th call: fee
    const dF = decodeFunctionData({ abi: erc20Abi, data: arg.calls[3].data });
    expect((dF.args as readonly [string, bigint])[0].toLowerCase()).toBe(
      FEE_RECV.toLowerCase(),
    );
  });

  it('extraRecipients に amount=0 が混ざる → エラー', async () => {
    mountReady();
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    const B: Address = getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 50_000_000n,
      feeReceiver: FEE_RECV,
      feeAmount: 1_000_000n,
      extraRecipients: [{ to: B, amount: 0n }],
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toMatch(/split/);
    expect(sendUserOperation).not.toHaveBeenCalled();
  });

  it('sendUserOperation が reject → mutation エラーに伝播', async () => {
    mountReady();
    sendUserOperation.mockRejectedValueOnce(new Error('AA21 didn\'t pay prefund'));
    const { result } = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
    });

    result.current.mutate({
      tokenAddress: TOKEN,
      merchant: MERCHANT,
      merchantAmount: 99_000_000n,
      feeReceiver: FEE_RECV,
      feeAmount: 1_000_000n,
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toContain('prefund');
  });

  describe('gas price ceiling (赤字回避ガード)', () => {
    it('sponsorship mode + 上限以下 → 通常通り送信される', async () => {
      // testnet (Base Sepolia) ceiling = 1000 gwei、観測 50 gwei は安全圏
      mountReady({ maxFeePerGas: 50n * GWEI, chainId: baseSepolia.id });
      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 1_000_000n,
      });

      await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());
      expect(getUserOperationGasPrice).toHaveBeenCalledOnce();
    });

    it('sponsorship mode + 上限超過 → GasCongestedError、sendUserOperation は呼ばれない', async () => {
      // testnet ceiling 1000 gwei を上回る 1500 gwei を返す
      mountReady({ maxFeePerGas: 1500n * GWEI, chainId: baseSepolia.id });
      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 1_000_000n,
      });

      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error).toBeInstanceOf(GasCongestedError);
      expect(sendUserOperation).not.toHaveBeenCalled();
    });

    it('erc20 mode + 上限以下 → 通常通り送信 (顧客の USDC 出費保護のため check は実行)', async () => {
      mountReady({
        maxFeePerGas: 50n * GWEI,
        chainId: baseSepolia.id,
        paymasterMode: 'erc20',
      });
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 1_000_000n,
      });

      await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());
      expect(getUserOperationGasPrice).toHaveBeenCalledOnce();
    });

    it('erc20 mode + 上限超過 → GasCongestedError (顧客が高額 USDC を払う事故を防ぐ)', async () => {
      mountReady({
        maxFeePerGas: 1500n * GWEI,
        chainId: baseSepolia.id,
        paymasterMode: 'erc20',
      });
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 1_000_000n,
      });

      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error).toBeInstanceOf(GasCongestedError);
      expect(sendUserOperation).not.toHaveBeenCalled();
    });

    it('chainId が undefined (ウォレット未接続相当) → ガード skip して送信進行', async () => {
      // chainId なし: ガード判定をスキップ。本来は呼出側 (UI) が gating する
      // が、defense-in-depth で hook 内部もクラッシュしない振る舞いを保証。
      mountReady({ maxFeePerGas: 1500n * GWEI });
      mockHook(useAccount, { chainId: undefined });
      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 1_000_000n,
      });

      await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());
      expect(getUserOperationGasPrice).not.toHaveBeenCalled();
    });

    it('JPYC sponsorship + feeAmount>0 (gas reimbursement あり): gas ceiling 通過で送信成立', async () => {
      // JPYC sponsorship は ceiling-based の gas reimbursement (feeAmount>0) を伴う。
      // gas ceiling が normal にチェックされ、merchant + fee の batch が成立する。
      mountReady({ maxFeePerGas: 50n * GWEI, chainId: baseSepolia.id });
      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 50_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 4_000_000_000_000_000_000n, // ceiling 基準の gas reimbursement
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(getUserOperationGasPrice).toHaveBeenCalledOnce();
    });

    it('Polygon mainnet (chainId=137) sponsorship: 1000 gwei 以下 OK / 超過 reject', async () => {
      // 既定 ceiling は Polygon mainnet 1000 gwei (2026-05 base fee 上昇に追従)
      mountReady({ maxFeePerGas: 999n * GWEI, chainId: polygon.id });
      const { result: ok } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });
      ok.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());

      // reset for the over-ceiling case
      vi.clearAllMocks();
      mountReady({ maxFeePerGas: 1100n * GWEI, chainId: polygon.id });
      const { result: ng } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });
      ng.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(ng.current.isError).toBe(true));
      expect(ng.current.error).toBeInstanceOf(GasCongestedError);
    });

    it('Base mainnet (chainId=8453) sponsorship: 10 gwei 以下 OK / 超過 reject', async () => {
      // 既定 ceiling は Base mainnet 10 gwei
      mountReady({ maxFeePerGas: 9n * GWEI, chainId: base.id }); // 9 gwei
      const { result: ok } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });
      ok.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());

      vi.clearAllMocks();
      mountReady({ maxFeePerGas: 15n * GWEI, chainId: base.id }); // 15 gwei = 超過
      const { result: ng } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });
      ng.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(ng.current.isError).toBe(true));
      expect(ng.current.error).toBeInstanceOf(GasCongestedError);
    });

    it('A-5: 先の fast の検査を通った後、送信の中の fee の見積もりが上限で止めた GasCongestedError も、包まずにそのまま error に出す (pending を残さない)', async () => {
      // Base (上限 10 gwei): hook が先に見た fast は 9.9 gwei で通る。sendUserOperation の中の
      // 見積もり (lib/smartAccount の ceilingCheckedStandardFee) が standard 10.1 gwei で throw した状態。
      // フォームは error を isGasCongestedError で判定して混雑の案内を出すので、同じ object のまま届くこと。
      mountReady({ maxFeePerGas: 9n * GWEI + (GWEI * 9n) / 10n, chainId: base.id });
      const congested = new GasCongestedError(base.id, 10n, 10n);
      sendUserOperation.mockRejectedValueOnce(congested);
      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });

      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(getUserOperationGasPrice).toHaveBeenCalledOnce();
      expect(sendUserOperation).toHaveBeenCalledOnce();
      expect(result.current.error).toBe(congested);
      expect(isGasCongestedError(result.current.error)).toBe(true);
      // hash が返っていない (送信していない) ので、結果不確定の扱いにしない。
      expect(result.current.isUnknown).toBe(false);
      expect(pimlicoPendingKeys()).toHaveLength(0);
      expect(waitForUserOperationReceipt).not.toHaveBeenCalled();
    });
  });

  describe('並行性 / re-mutation の挙動 (race condition)', () => {
    it('1 回目 fail → 2 回目で recover (state がリセットされ成功する)', async () => {
      mountReady();
      // 1 回目は sendUserOperation が reject
      sendUserOperation.mockRejectedValueOnce(new Error('AA21 prefund'));
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(result.current.isError).toBe(true));

      // 2 回目は成功
      sendUserOperation.mockResolvedValueOnce(`0x${'a'.repeat(64)}` as Hex);
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.error).toBeNull();
    });

    // 第 10 回レビュー A-3: 前は「2 回とも独立に走る」(getUserOperationGasPrice も送信も 2 回) を期待していた。それは署名の
    // 要求が 2 つ出て、両方承認すると別の nonce の op が 2 本成立する挙動だったので、期待を「2 回目は無視」に変えた。
    it('gas ceiling 取得中に 2 回連続 mutate → 2 回目は無視され、走るのは 1 回目だけ (試み中の印)', async () => {
      // gasPrice fetch を deferred にして、1 回目が途中のうちに 2 回目の mutate を呼ぶ
      const gates: Array<() => void> = [];
      getUserOperationGasPrice = vi.fn<GetUserOperationGasPrice>().mockImplementation(
        () =>
          new Promise((resolve) => {
            gates.push(() =>
              resolve({
                slow: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n },
                standard: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n },
                fast: { maxFeePerGas: 50n * GWEI, maxPriorityFeePerGas: 1n },
              }),
            );
          }),
      );
      sendUserOperation = vi
        .fn<SendUserOperation>()
        .mockResolvedValue(`0x${'a'.repeat(64)}` as Hex);
      waitForUserOperationReceipt = vi.fn<WaitForUserOperationReceipt>().mockResolvedValue({
        success: true,
        actualGasCost: 1_000n,
        receipt: {
          transactionHash: `0x${'b'.repeat(64)}` as Hex,
          blockNumber: 1n,
        },
      });
      mockHook(useSmartAccount, {
        data: pimlicoData('sponsorship'),
        isLoading: false,
        error: null,
      });
      mockHook(useAccount, { chainId: baseSepolia.id });

      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      // 連続 mutate (1 回目は gas price fetch 中で deferred)
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 2n,
        feeReceiver: FEE_RECV,
        feeAmount: 2n,
      });

      await waitFor(() => expect(getUserOperationGasPrice).toHaveBeenCalledTimes(1));
      // gate を解放 → 1 回目の mutation だけが完走する
      gates[0]?.();
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(getUserOperationGasPrice).toHaveBeenCalledTimes(1);
      expect(sendUserOperation).toHaveBeenCalledTimes(1);
      // 確定したのは 1 回目の内容 (2 回目の内容は mutation にも fingerprint にもなっていない)。
      expect(result.current.variables?.merchantAmount).toBe(1n);
      expect(result.current.settledOtherIntent).toBe(false);
    });

    it('SA 未準備状態で連続 mutate → 全て同じエラーで rejected', async () => {
      mockHook(useSmartAccount, {
        data: undefined,
        isLoading: true,
        error: null,
      });
      mockHook(useAccount, { chainId: baseSepolia.id });
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(result.current.isError).toBe(true));
      const err1 = result.current.error?.message;
      expect(err1).toMatch(/Smart Account/);

      // 2 回目も同じエラー (clients 不在は useSmartAccount mock で固定)
      result.current.reset?.();
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error?.message).toMatch(/Smart Account/);
    });
  });

  describe('UserOp の receipt 処理', () => {
    it('success=false の receipt → 例外を投げず result.data.success=false で返す', async () => {
      // UserOp は bundler に含まれたが、execution が revert したケース
      mountReady();
      waitForUserOperationReceipt.mockResolvedValueOnce({
        success: false,
        actualGasCost: 1_000n,
        receipt: {
          transactionHash: `0x${'f'.repeat(64)}` as Hex,
          blockNumber: 999n,
        },
      });

      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      // mutation 自体は成功 (resolve した)、ただし success フラグは false
      expect(result.current.data!.success).toBe(false);
      expect(result.current.data!.txHash).toBe(`0x${'f'.repeat(64)}`);
      expect(result.current.data!.blockNumber).toBe(999n);
      expect(pimlicoPendingKeys()).toHaveLength(0);
    });

    it('receipt timeout は failure でなく unknown に固定し、通常 mutate も同じ hash の再照会だけを行う', async () => {
      mountReady();
      waitForUserOperationReceipt.mockRejectedValueOnce(
        new Error('UserOperationReceiptTimeoutError'),
      );

      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      const params = {
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 1_000_000n,
      };
      result.current.mutate(params);

      await waitFor(() => expect(result.current.isUnknown).toBe(true));
      // 新挙動が正しい理由: hash 取得後の timeout は未送信を証明しない。通常 error として
      // 再送可能にすると二重着金になるため、履歴/汎用 error へは流さず unknown に固定する。
      expect(result.current.error).toBeNull();
      expect(result.current.pendingUserOpHash).toBe(
        `0x${'a'.repeat(64)}`,
      );
      expect(sendUserOperation).toHaveBeenCalledOnce();
      expect(waitForUserOperationReceipt).toHaveBeenCalledOnce();

      const keys = pimlicoPendingKeys();
      expect(keys).toHaveLength(1);
      const stored = JSON.parse(
        window.localStorage.getItem(keys[0]) ?? '{}',
      ) as Record<string, unknown>;
      expect(stored).toMatchObject({
        provider: 'pimlico',
        status: 'unknown',
        userOpHash: `0x${'a'.repeat(64)}`,
      });
      expect(stored.callFingerprint).toMatch(/^0x[0-9a-f]{64}$/);

      // 専用 retry でなく通常 mutate が再度呼ばれても、新しい UserOp は作らず
      // durable record の同じ hash を receipt 再照会する。
      result.current.mutate(params);
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(sendUserOperation).toHaveBeenCalledOnce();
      expect(waitForUserOperationReceipt).toHaveBeenCalledTimes(2);
      expect(waitForUserOperationReceipt).toHaveBeenLastCalledWith({
        hash: `0x${'a'.repeat(64)}`,
      });
      expect(result.current.isUnknown).toBe(false);
      expect(pimlicoPendingKeys()).toHaveLength(0);
    });

    it('receipt RPC 例外も unknown として保持し、別 fingerprint の新規 UserOp を拒否する', async () => {
      mountReady();
      waitForUserOperationReceipt.mockRejectedValueOnce(
        new Error('HTTP request failed'),
      );

      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(result.current.isUnknown).toBe(true));

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 2n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() =>
        expect(result.current.variables?.merchantAmount).toBe(2n),
      );
      expect(result.current.isUnknown).toBe(true);
      expect(result.current.error).toBeNull();
      expect(sendUserOperation).toHaveBeenCalledOnce();
      expect(waitForUserOperationReceipt).toHaveBeenCalledOnce();
    });

    it('reload 後も durable unknown を復元し retryReceipt は保存済み hash だけを再照会する', async () => {
      mountReady();
      waitForUserOperationReceipt.mockRejectedValueOnce(
        new Error('UserOperationReceiptTimeoutError'),
      );
      const firstSend = sendUserOperation;
      const first = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      first.result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 25n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(first.result.current.isUnknown).toBe(true));
      expect(firstSend).toHaveBeenCalledOnce();
      first.unmount();

      // hook instance / QueryClient を作り直し、メモリ state が失われた reload を模擬する。
      mountReady();
      const restored = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
      expect(restored.result.current.pendingUserOpHash).toBe(
        `0x${'a'.repeat(64)}`,
      );

      restored.result.current.retryReceipt();
      await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));
      expect(sendUserOperation).not.toHaveBeenCalled();
      expect(waitForUserOperationReceipt).toHaveBeenCalledOnce();
      expect(waitForUserOperationReceipt).toHaveBeenCalledWith({
        hash: `0x${'a'.repeat(64)}`,
      });
      expect(pimlicoPendingKeys()).toHaveLength(0);
    });
  });

  // A3 / A10 (2026-09-02 review・2026-09-03 rescope): pending record の読み出しは
  // fail-closed (ただし止めるのは gasless のみ)、record は 7 日で失効。
  describe('pending record の fail-closed 読み出しと失効', () => {
    it('storage の getItem が throw → gasless 送信を止める (fail-closed・専用 flag)', async () => {
      mountReady();
      const getItem = vi
        .spyOn(Storage.prototype, 'getItem')
        .mockImplementation(() => {
          throw new Error('SecurityError');
        });

      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });

      await waitFor(() =>
        expect(result.current.pendingStoreUnavailable).toBe(true),
      );
      // 未解決 UserOp の有無を判定できない = 新規 UserOp を出さない (二重支払い防止)。
      expect(sendUserOperation).not.toHaveBeenCalled();
      // broadcast 済とは言い切れないので unknown (= standard も封鎖) には倒さない。
      expect(result.current.isUnknown).toBe(false);
      // 通常 failure へも流さない (履歴/汎用 error UI に出さず専用文言へ束ねる)。
      expect(result.current.error).toBeNull();
      getItem.mockRestore();
    });

    // 送信の控え (send) の無い record = この欄を足す前の記録・MAv2 の facade で送った記録 (nonce を読めず照合できない)。
    // 控えのある record は期限を過ぎても黙って消さず、照合してから閉じる (第 10 回レビュー A-1 の c4・
    // tests/hooks/useBatchPayment.pimlicoSend.test.tsx)。
    it('送信の控えの無い 7 日を超えた record は無視して破棄する (恒久ロックアウト回避)', async () => {
      mountReady();
      waitForUserOperationReceipt.mockRejectedValueOnce(
        new Error('UserOperationReceiptTimeoutError'),
      );
      const first = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      first.result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 5n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(first.result.current.isUnknown).toBe(true));
      first.unmount();

      // 保存済 record の updatedAt を 7 日 + 1 分前に巻き戻し、送信の控えを外す。
      const stale = Date.now() - (7 * 24 * 60 * 60 * 1000 + 60_000);
      for (const key of pimlicoPendingKeys()) {
        const { send: _send, ...rec } = JSON.parse(
          window.localStorage.getItem(key) ?? '{}',
        ) as Record<string, unknown>;
        window.localStorage.setItem(
          key,
          JSON.stringify({ ...rec, updatedAt: stale }),
        );
      }

      mountReady();
      const restored = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      await waitFor(() => expect(restored.result.current.isUnknown).toBe(false));
      // 期限切れ record は読み捨て + 破棄される (次の決済を block しない)。
      expect(pimlicoPendingKeys()).toHaveLength(0);

      restored.result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 5n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));
      expect(sendUserOperation).toHaveBeenCalledOnce();
    });

    it('7 日以内の record は従来どおり latch として復元する', async () => {
      mountReady();
      waitForUserOperationReceipt.mockRejectedValueOnce(
        new Error('UserOperationReceiptTimeoutError'),
      );
      const first = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      first.result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 5n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });
      await waitFor(() => expect(first.result.current.isUnknown).toBe(true));
      first.unmount();

      const fresh = Date.now() - 6 * 24 * 60 * 60 * 1000;
      for (const key of pimlicoPendingKeys()) {
        const rec = JSON.parse(
          window.localStorage.getItem(key) ?? '{}',
        ) as Record<string, unknown>;
        window.localStorage.setItem(
          key,
          JSON.stringify({ ...rec, updatedAt: fresh }),
        );
      }

      mountReady();
      const restored = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
      expect(restored.result.current.pendingUserOpHash).toBe(
        `0x${'a'.repeat(64)}`,
      );
    });
  });

  describe('calls の構築 (データ整合性)', () => {
    it('複数 extraRecipients の順序保存 + bigint amount 整合性', async () => {
      mountReady();
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      const recipients: Address[] = [
        getAddress('0x1000000000000000000000000000000000000001'),
        getAddress('0x2000000000000000000000000000000000000002'),
        getAddress('0x3000000000000000000000000000000000000003'),
      ];
      const amounts = [11_111n, 22_222n, 33_333n];

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 100_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 1_000n,
        extraRecipients: recipients.map((to, i) => ({ to, amount: amounts[i] })),
      });

      await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());
      const arg = sendUserOperation.mock.calls[0][0];
      // 1 (merchant) + 3 (extras) + 1 (fee) = 5 calls
      expect(arg.calls).toHaveLength(5);

      // 順序: merchant → extras (順) → fee
      const decoded = arg.calls.map((c: { data: Hex }) =>
        decodeFunctionData({ abi: erc20Abi, data: c.data }),
      );
      const recvs = decoded.map(
        (d: { args: readonly [string, bigint] }) => d.args[0].toLowerCase(),
      );
      const amts = decoded.map(
        (d: { args: readonly [string, bigint] }) => d.args[1],
      );

      expect(recvs[0]).toBe(MERCHANT.toLowerCase());
      expect(recvs[1]).toBe(recipients[0].toLowerCase());
      expect(recvs[2]).toBe(recipients[1].toLowerCase());
      expect(recvs[3]).toBe(recipients[2].toLowerCase());
      expect(recvs[4]).toBe(FEE_RECV.toLowerCase());

      expect(amts[0]).toBe(100_000n);
      expect(amts[1]).toBe(11_111n);
      expect(amts[2]).toBe(22_222n);
      expect(amts[3]).toBe(33_333n);
      expect(amts[4]).toBe(1_000n);

      // 全て同一の token contract に向く
      const tos = arg.calls.map((c: { to: Address }) => c.to.toLowerCase());
      expect(new Set(tos).size).toBe(1);
      expect(tos[0]).toBe(TOKEN.toLowerCase());
    });

    it('巨大な amount (uint256 上限近く) でも bigint で精度欠落なし', async () => {
      mountReady();
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      const huge = 2n ** 200n; // uint256 範囲内、Number では絶対表現不可
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: huge,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });

      await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());
      const arg = sendUserOperation.mock.calls[0][0];
      const merchantCall = decodeFunctionData({
        abi: erc20Abi,
        data: arg.calls[0].data,
      });
      expect((merchantCall.args as readonly [string, bigint])[1]).toBe(huge);
    });

    it('merchantAmount > 0 + extraRecipients 空 (split なし、通常パス)', async () => {
      mountReady();
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 50_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 500n,
        extraRecipients: [],
      });

      await waitFor(() => expect(sendUserOperation).toHaveBeenCalledOnce());
      const arg = sendUserOperation.mock.calls[0][0];
      // 1 (merchant) + 0 (empty extras) + 1 (fee) = 2 calls
      expect(arg.calls).toHaveLength(2);
    });
  });

  describe('payment log 発火 (behavioral)', () => {
    const USEROP = `0x${'a'.repeat(64)}` as Hex;
    const TX = `0x${'b'.repeat(64)}` as Hex;
    const CUSTOMER = '0x9999999999999999999999999999999999999999' as Address;
    let fetchSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      vi.stubGlobal('fetch', fetchSpy);
    });

    it('success: log body に userOpHash / txHash / blockNumber / customer / fee が乗る', async () => {
      mountReady({ chainId: polygon.id });
      mockHook(useAccount, { chainId: polygon.id, address: CUSTOMER });

      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 1_000_000n,
      });

      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith('/api/log/payment', expect.anything()),
      );
      const init = fetchSpy.mock.calls[0][1];
      expect(init.method).toBe('POST');
      expect(init.keepalive).toBe(true);
      const body = JSON.parse(init.body);
      expect(body).toMatchObject({
        flow: 'batch',
        result: 'success',
        chainId: polygon.id,
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: '99000000',
        customer: CUSTOMER,
        feeReceiver: FEE_RECV,
        feeAmount: '1000000',
        userOpHash: `0x${'a'.repeat(64)}`,
        txHash: `0x${'b'.repeat(64)}`,
        blockNumber: '12345',
      });
      expect(body.errorMessage).toBeUndefined();
    });

    it('receipt.success=false (revert): result=reverted で log', async () => {
      mountReady();
      // 既定 receipt は success:true なので、上書きして reverted を演出
      waitForUserOperationReceipt.mockResolvedValueOnce({
        success: false,
        actualGasCost: 1_000n,
        receipt: { transactionHash: TX, blockNumber: 99n },
      });
      mockHook(useAccount, { chainId: baseSepolia.id, address: CUSTOMER });

      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 50n,
        feeReceiver: FEE_RECV,
        feeAmount: 5n,
      });

      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith('/api/log/payment', expect.anything()),
      );
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.result).toBe('reverted');
      expect(body.userOpHash).toBe(USEROP);
      expect(body.txHash).toBe(TX);
      expect(body.blockNumber).toBe('99');
    });

    it('mutationFn 失敗 (sendUserOperation 例外): result=error + errorMessage で log', async () => {
      mountReady();
      sendUserOperation.mockRejectedValueOnce(new Error('user rejected request'));
      mockHook(useAccount, { chainId: baseSepolia.id, address: CUSTOMER });

      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });

      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith('/api/log/payment', expect.anything()),
      );
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.result).toBe('error');
      expect(body.errorMessage).toBe('user rejected request');
      // 失敗時は userOpHash / blockNumber は付かない (build 側 contract)
      expect(body.userOpHash).toBeUndefined();
      expect(body.blockNumber).toBeUndefined();
      // 必須 ctx field は残る
      expect(body.flow).toBe('batch');
      expect(body.merchantAmount).toBe('1');
      expect(body.feeAmount).toBe('1');
      expect(body.customer).toBe(CUSTOMER);
    });

    it('customer 欠落 (wallet 未接続) でも log 発火、customer は undefined', async () => {
      mountReady();
      sendUserOperation.mockRejectedValueOnce(new Error('Smart Account 未初期化'));
      mockHook(useAccount, { chainId: undefined, address: undefined });

      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 1n,
        feeReceiver: FEE_RECV,
        feeAmount: 1n,
      });

      await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.customer).toBeUndefined();
      // chainId は deployment.chainId にフォールバック
      expect(body.chainId).toBe(usdcDep.chainId);
    });

    it('v3: saleAmount / networkFeeEquivalent / feeBreakdownVersion を分離して log に記録', async () => {
      // TipForm / PaymentForm が渡す分離後の caller contract を fence する。
      // 利用手数料 (サービス料) と gas 立替回収を別フィールドで記録し、conflate しない。
      mountReady();
      mockHook(useAccount, { chainId: baseSepolia.id, address: CUSTOMER });
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 950n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n, // 利用手数料 (サービス料) = 0
        gasReimbursement: 50n, // gas 立替回収
        saleAmount: 1000n, // 売上総額 (gross)
        networkFeeEquivalent: 50n, // ネットワーク手数料相当額
      });
      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith(
          '/api/log/payment',
          expect.anything(),
        ),
      );
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.result).toBe('success');
      expect(body.feeAmount).toBe('0'); // サービス料のみ (gas を含めない)
      expect(body.saleAmount).toBe('1000'); // gross を分離記録
      expect(body.networkFeeEquivalent).toBe('50'); // 網手数料相当額を分離記録
      expect(body.feeBreakdownVersion).toBe(1); // 分離済の印
    });
  });

  // 案A の units 次元残存リスク (under-collect) の実観測。sponsorship (JPYC) で
  // 実 gas (actualGasCost × rate) が 徴収 (feeAmount) を上回ったら logger.warn、
  // 賄えていれば logger.info。erc20 (USDC) は顧客が実 gas を直接負担するので対象外。
  describe('sponsorship 収支の reconciliation 観測', () => {
    it('JPYC sponsorship: 実 gas が徴収を上回ると under_collected を warn (Sentry)', async () => {
      mountReady({ paymasterMode: 'sponsorship' });
      vi.mocked(resolvePaymasterMode).mockReturnValue('sponsorship');
      // 実 gas 1_000_000 native × POL rate 20 = 20_000_000 JPYC、徴収は 100 JPYC のみ
      waitForUserOperationReceipt.mockResolvedValue({
        success: true,
        actualGasCost: 1_000_000n,
        receipt: {
          transactionHash: `0x${'b'.repeat(64)}` as Hex,
          blockNumber: 12345n,
        },
      });
      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 50_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n, // 利用手数料 (サービス料) = 0
        gasReimbursement: 100n, // gas 立替回収 100 JPYC (実費を大きく下回る)
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      await waitFor(() =>
        expect(logger.warn).toHaveBeenCalledWith(
          'payment.sponsorship.under_collected',
          expect.objectContaining({
            collectedJpyc: '100',
            actualGasCostNative: '1000000',
            actualCostJpyc: '20000000', // 1_000_000 × 20 (POL default rate)
            shortfallJpyc: '19999900',
          }),
        ),
      );
    });

    it('JPYC sponsorship: 徴収が実 gas を賄えていれば gas_reconciled を info', async () => {
      mountReady({ paymasterMode: 'sponsorship' });
      vi.mocked(resolvePaymasterMode).mockReturnValue('sponsorship');
      // 実 gas 1_000 native × 20 = 20_000 JPYC、徴収 4e18 (ceiling 基準) で十分カバー
      waitForUserOperationReceipt.mockResolvedValue({
        success: true,
        actualGasCost: 1_000n,
        receipt: {
          transactionHash: `0x${'b'.repeat(64)}` as Hex,
          blockNumber: 12345n,
        },
      });
      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 50_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n, // 利用手数料 (サービス料) = 0
        gasReimbursement: 4_000_000_000_000_000_000n, // 4 JPYC (ceiling 基準の典型立替回収)
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      await waitFor(() =>
        expect(logger.info).toHaveBeenCalledWith(
          'payment.sponsorship.gas_reconciled',
          expect.objectContaining({
            collectedJpyc: '4000000000000000000',
            actualCostJpyc: '20000', // 1_000 × 20
            surplusJpyc: '3999999999999980000',
          }),
        ),
      );
    });

    it('USDC erc20: reconciliation は skip (運営は native gas を立て替えないため)', async () => {
      mountReady({ paymasterMode: 'erc20' });
      vi.mocked(resolvePaymasterMode).mockReturnValue('erc20');
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 50_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n,
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      // erc20 では sponsorship 観測ログを一切出さない
      expect(logger.warn).not.toHaveBeenCalledWith(
        'payment.sponsorship.under_collected',
        expect.anything(),
      );
      expect(logger.info).not.toHaveBeenCalledWith(
        'payment.sponsorship.gas_reconciled',
        expect.anything(),
      );
    });

    it('revert (success=false): 徴収 0 で突合 = 必ず under_collected (Codex P2 fix)', async () => {
      // UserOp revert 時は ERC20 transfer も atomic に巻き戻り feeReceiver は
      // 何も受け取らない (徴収 0)。gas は消費済なので、collected=0 vs actual>0 で
      // 必ず under_collected を warn する (params.feeAmount を渡して取りこぼしを
      // 隠さない)。
      mountReady({ paymasterMode: 'sponsorship' });
      vi.mocked(resolvePaymasterMode).mockReturnValue('sponsorship');
      waitForUserOperationReceipt.mockResolvedValue({
        success: false,
        actualGasCost: 1_000n, // gas は消費済
        receipt: {
          transactionHash: `0x${'b'.repeat(64)}` as Hex,
          blockNumber: 12345n,
        },
      });
      const { result } = renderHook(() => useBatchPayment(jpycDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 50_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 4_000_000_000_000_000_000n, // 要求徴収は 4 JPYC だが revert で実徴収 0
      });
      // revert は data.success=false だが mutation 自体は成功 (例外を投げない)
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      await waitFor(() =>
        expect(logger.warn).toHaveBeenCalledWith(
          'payment.sponsorship.under_collected',
          expect.objectContaining({
            collectedJpyc: '0', // revert なので要求 feeAmount ではなく 0
            actualCostJpyc: '20000', // 1_000 × 20
            shortfallJpyc: '20000',
          }),
        ),
      );
      // 誤って gas_reconciled (賄えた) を出さない
      expect(logger.info).not.toHaveBeenCalledWith(
        'payment.sponsorship.gas_reconciled',
        expect.anything(),
      );
    });
  });

  describe('Circle provider 分岐 (chunk3c)', () => {
    const CUSTOMER = getAddress(
      '0x3333333333333333333333333333333333333333',
    );
    const PAYMASTER = getAddress(
      '0x3BA9A96eE3eFf3A69E2B18886AcF52027EFF8966',
    );

    function mountCircle() {
      mockHook(useSmartAccount, {
        data: {
          provider: 'circle',
          entryPointVersion: '0.8',
          chainId: baseSepolia.id,
          paymasterAddress: PAYMASTER,
          account: {},
          bundlerClient: {},
          deployment: usdcDep,
        },
        isLoading: false,
        error: null,
      });
      mockHook(useAccount, { chainId: baseSepolia.id, address: CUSTOMER });
      vi.mocked(useWalletClient).mockReturnValue({
        data: { _wallet: true },
      } as never);
      vi.mocked(usePublicClient).mockReturnValue({ _public: true } as never);
      // 平常 gas price (Base Sepolia ceiling 1000 gwei を下回る)。
      vi.mocked(getCircleUserOpGasPrice).mockResolvedValue({
        maxFeePerGas: 5n * GWEI,
        maxPriorityFeePerGas: 1n,
      });
      vi.mocked(executeCirclePayment).mockResolvedValue({
        userOpHash: `0x${'c'.repeat(64)}` as Hex,
        txHash: `0x${'d'.repeat(64)}` as Hex,
        blockNumber: 7n,
        success: true,
        actualGasCost: 0n,
      });
    }

    it('provider==circle で executeCirclePayment に calls/permitAmount/owner を渡す', async () => {
      mountCircle();
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n,
        circlePermitAmount: 5_000_000n,
        paymentAttemptId: 'order-42',
      });

      await waitFor(() => expect(executeCirclePayment).toHaveBeenCalledOnce());
      // Pimlico の単発送信経路は使われない
      expect(sendUserOperation).not.toHaveBeenCalled();

      const arg = vi.mocked(executeCirclePayment).mock.calls[0][0];
      expect(arg.owner).toBe(CUSTOMER);
      // 署名を求める walletClient も、払う口座を指定して取得したもの。
      expect(useWalletClient).toHaveBeenLastCalledWith({ account: CUSTOMER });
      expect(arg.permitAmount).toBe(5_000_000n);
      expect(arg.paymentAttemptId).toBe('order-42');
      // merchant 転送 1 件 (feeAmount=0 なので fee transfer なし)
      expect(arg.calls).toHaveLength(1);
      const d = decodeFunctionData({ abi: erc20Abi, data: arg.calls[0].data });
      expect(d.functionName).toBe('transfer');
      expect((d.args as readonly [string, bigint])[1]).toBe(99_000_000n);
      // 払った口座が結果に付き、この画面の支払いとして扱う。
      await waitFor(() => expect(result.current.data?.payer).toBe(CUSTOMER));
      expect(result.current.settledOtherIntent).toBe(false);
    });

    it('押した後に口座が替わったら、Circle の経路を始めない (lib/walletErrors.ts)', async () => {
      mountCircle();
      const { result, rerender } = renderHook(() => useBatchPayment(usdcDep), { wrapper: makeWrapper() });
      const pressed = result.current.mutate;
      mockHook(useAccount, { chainId: baseSepolia.id, address: getAddress('0x8888888888888888888888888888888888888888') });
      rerender();
      pressed({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n,
        circlePermitAmount: 5_000_000n,
      });
      await waitFor(() => expect(result.current.stoppedAttempt).toBeInstanceOf(Error));
      expect(executeCirclePayment).not.toHaveBeenCalled();
      expect(result.current.error).toBeNull();
    });

    // 第 10 回レビュー A-2: mutationFn の先頭の確認は provider によらない。Circle の経路の中 (runCirclePayment) は変えていない。
    it('mutate と同じ tick に unmount → Circle の経路を始めない (gas の見積もりも executeCirclePayment も呼ばない)', async () => {
      mountCircle();
      const qc = new QueryClient({
        defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
      });
      const { result, unmount } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      });

      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n,
        circlePermitAmount: 5_000_000n,
        paymentAttemptId: 'order-42',
      });
      unmount();

      // 画面はもう無いので、mutation の終わり方は MutationCache で見る。
      const state = () => qc.getMutationCache().getAll()[0].state;
      await waitFor(() => expect(state().status).toBe('error'));
      expect(state().error?.message).toBe('payment_cancelled');
      expect(getCircleUserOpGasPrice).not.toHaveBeenCalled();
      expect(executeCirclePayment).not.toHaveBeenCalled();
    });

    it('circlePermitAmount 未指定なら送信せずエラー (過少/過大 allowance 防止)', async () => {
      mountCircle();
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n,
        // circlePermitAmount を渡さない
      });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error?.message).toMatch(/permitAmount/);
      expect(executeCirclePayment).not.toHaveBeenCalled();
    });

    it('gas ceiling 超過なら GasCongestedError で executeCirclePayment を呼ばない', async () => {
      mountCircle();
      // Base Sepolia ceiling 1000 gwei を超える観測値
      vi.mocked(getCircleUserOpGasPrice).mockResolvedValue({
        maxFeePerGas: 2000n * GWEI,
        maxPriorityFeePerGas: 1n,
      });
      const { result } = renderHook(() => useBatchPayment(usdcDep), {
        wrapper: makeWrapper(),
      });
      result.current.mutate({
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n,
        circlePermitAmount: 5_000_000n,
      });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error?.message).toMatch(/gas_congested/);
      expect(executeCirclePayment).not.toHaveBeenCalled();
    });

    // REM-16: paymentAttemptId を呼出毎の新規 UUID から sessionStorage の安定マッピングに
    // 切替えたことで、同一タブの再クリック/reload が同一 attemptId で resume できる
    // (executeCirclePayment 内の crash-resume 分岐が本番で機能する) ことを fence する。
    describe('paymentAttemptId 安定マッピング (REM-16)', () => {
      // circlePending は本ファイルで mock していないので実 sessionStorage を使う。
      beforeEach(() => {
        window.sessionStorage.clear();
      });

      // 同一 params を 2 回 mutate して、executeCirclePayment が受けた attemptId を返す。
      async function mutateTwice(opts: {
        firstThrows?: Error;
        // 2 回目を発火する前に呼ばれる (mock の再設定など)。
        beforeSecond?: () => void;
      }): Promise<{ first: string; second: string }> {
        mountCircle();
        if (opts.firstThrows) {
          vi.mocked(executeCirclePayment).mockRejectedValueOnce(opts.firstThrows);
        }
        const { result } = renderHook(() => useBatchPayment(usdcDep), {
          wrapper: makeWrapper(),
        });
        const params = {
          tokenAddress: TOKEN,
          merchant: MERCHANT,
          merchantAmount: 99_000_000n,
          feeReceiver: FEE_RECV,
          feeAmount: 0n,
          circlePermitAmount: 5_000_000n,
        };

        result.current.mutate(params);
        await waitFor(() =>
          expect(executeCirclePayment).toHaveBeenCalledTimes(1),
        );
        const first = vi.mocked(executeCirclePayment).mock.calls[0][0]
          .paymentAttemptId;

        opts.beforeSecond?.();
        result.current.reset?.();
        result.current.mutate(params);
        await waitFor(() =>
          expect(executeCirclePayment).toHaveBeenCalledTimes(2),
        );
        const second = vi.mocked(executeCirclePayment).mock.calls[1][0]
          .paymentAttemptId;

        return { first, second };
      }

      it('1 回目が CirclePendingError なら 2 回目は同一 attemptId (自 attempt を resume)', async () => {
        const { first, second } = await mutateTwice({
          firstThrows: new CirclePendingError('0xhash' as Hex) as Error,
        });
        expect(first).toBe(second);
      });

      it('1 回目成功なら 2 回目は別 attemptId (次の同額購入は新 attempt)', async () => {
        const { first, second } = await mutateTwice({});
        expect(first).not.toBe(second);
      });

      it('1 回目が一般エラー (AA25) なら 2 回目は別 attemptId (終端マッピングを破棄)', async () => {
        const { first, second } = await mutateTwice({
          firstThrows: new Error('AA25 invalid account nonce'),
        });
        expect(first).not.toBe(second);
      });

      // 第 10 回レビュー PR-39a (Codex P2): storage を読めない・書けない押下は、記録の状態を確かめられない (分からない)。
      // 対応を消すと、裏で確定していた前の支払いの後に 2 本目が開く。本物の記録を通す再現は useBatchPayment.circleUnmount.test.tsx。
      it.each([
        ['PendingStoreUnavailableError', new PendingStoreUnavailableError('SecurityError')],
        ['PendingStoreWriteError', new PendingStoreWriteError('setItem throw: QuotaExceededError')],
      ])('1 回目が storage の失敗 (%s) なら 2 回目は同一 attemptId (対応を残す)', async (_name, error) => {
        const { first, second } = await mutateTwice({ firstThrows: error });
        expect(first).toBe(second);
      });

      // この試みは終わっていて、渡した op も無い (と分かる) 終わり方は、今までどおり対応を消す。
      it.each([
        ['署名の拒否', new UserRejectedRequestError(new Error('User rejected the request.'))],
        [
          '「既に終了」',
          // 本物 (circleSend の AttemptEndedError) と同じ形: name は 'Error' のまま・場面の符号つき (第 10 回レビュー PR-39c)。
          Object.assign(
            new Error(
              'この支払いの試みは既に終了しています。この試みでは送金していません。もう一度押すと、新しい支払いとして始めます。',
            ),
            { circleCode: 'attempt_ended' },
          ),
        ],
        ['記録の遷移の失敗 (PendingStateError)', new PendingStateError('record 不在')],
        ['記録の署名者の不一致 (PendingAuthorizationError)', new PendingAuthorizationError('sender')],
      ])('1 回目が %s なら 2 回目は別 attemptId (今までどおり対応を消す)', async (_label, error) => {
        const { first, second } = await mutateTwice({ firstThrows: error });
        expect(first).not.toBe(second);
      });

      it('params.paymentAttemptId 明示なら素通し (sessionStorage マッピング不使用)', async () => {
        mountCircle();
        const { result } = renderHook(() => useBatchPayment(usdcDep), {
          wrapper: makeWrapper(),
        });
        result.current.mutate({
          tokenAddress: TOKEN,
          merchant: MERCHANT,
          merchantAmount: 99_000_000n,
          feeReceiver: FEE_RECV,
          feeAmount: 0n,
          circlePermitAmount: 5_000_000n,
          paymentAttemptId: 'order-explicit',
        });
        await waitFor(() => expect(executeCirclePayment).toHaveBeenCalledOnce());
        expect(
          vi.mocked(executeCirclePayment).mock.calls[0][0].paymentAttemptId,
        ).toBe('order-explicit');
        // 明示供給時はマッピングを一切書かない。
        expect(window.sessionStorage.length).toBe(0);
      });
    });

    // 第 10 回レビュー H-V: 画面を離れた (unmount した) 試みは、sessionStorage の attemptId の対応を作らない・消さない。
    // 対応は「chain・sender・内容ごとに 1 つ」で、同じタブで開き直した画面も同じものを使う。executeCirclePayment は境界 mock
    // (中の確認は tests/lib/smartAccount/circleSend.test.ts・本物を通す再現は useBatchPayment.circleUnmount.test.tsx)。
    describe('画面を離れた試みと attemptId の対応 (H-V)', () => {
      const PARAMS = {
        tokenAddress: TOKEN,
        merchant: MERCHANT,
        merchantAmount: 99_000_000n,
        feeReceiver: FEE_RECV,
        feeAmount: 0n,
        circlePermitAmount: 5_000_000n,
      };
      const PAID = {
        userOpHash: `0x${'c'.repeat(64)}` as Hex,
        txHash: `0x${'d'.repeat(64)}` as Hex,
        blockNumber: 7n,
        success: true,
        actualGasCost: 0n,
      };
      type Paid = typeof PAID;

      function deferred<T>() {
        let resolve!: (value: T) => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      }

      // sessionStorage の対応 (key → attemptId)。
      function mappings(): Record<string, string | null> {
        return Object.fromEntries(
          Array.from({ length: window.sessionStorage.length }, (_, i) => {
            const key = window.sessionStorage.key(i)!;
            return [key, window.sessionStorage.getItem(key)];
          }),
        );
      }

      // 画面 (hook の instance) を 1 つ開く。unmount の後は result.current を待てないので、mutation の終わり方は
      // MutationCache で見る (react-query の mutation は unmount の後も走り、cache に残る)。
      function openScreen() {
        const qc = new QueryClient({
          defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
        });
        const view = renderHook(() => useBatchPayment(usdcDep), {
          wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={qc}>{children}</QueryClientProvider>
          ),
        });
        const state = () => qc.getMutationCache().getAll()[0].state;
        return { ...view, state };
      }

      beforeEach(() => {
        window.sessionStorage.clear();
      });

      it('executeCirclePayment に isAlive を渡す (画面がある間は true・unmount の後は false)', async () => {
        mountCircle();
        const pending = deferred<Paid>();
        vi.mocked(executeCirclePayment).mockReturnValueOnce(pending.promise);
        const screen = openScreen();

        screen.result.current.mutate(PARAMS);
        await waitFor(() => expect(executeCirclePayment).toHaveBeenCalledOnce());
        const { isAlive } = vi.mocked(executeCirclePayment).mock.calls[0][0];
        expect(isAlive?.()).toBe(true);

        screen.unmount();
        expect(isAlive?.()).toBe(false);

        pending.resolve(PAID);
        await waitFor(() => expect(screen.state().status).toBe('success'));
      });

      it('unmount の後に成功しても、対応を消さない', async () => {
        mountCircle();
        const pending = deferred<Paid>();
        vi.mocked(executeCirclePayment).mockReturnValueOnce(pending.promise);
        const screen = openScreen();

        screen.result.current.mutate(PARAMS);
        await waitFor(() => expect(executeCirclePayment).toHaveBeenCalledOnce());
        const before = mappings();
        expect(Object.keys(before)).toHaveLength(1);

        screen.unmount();
        pending.resolve(PAID);
        await waitFor(() => expect(screen.state().status).toBe('success'));

        expect(mappings()).toEqual(before);
      });

      it.each([
        ['一般の error (AA25)', new Error('AA25 invalid account nonce')],
        ['失効の error (payment_cancelled)', new Error('payment_cancelled')],
      ])('unmount の後に %s で終わっても、対応を消さない', async (_label, failure) => {
        mountCircle();
        const pending = deferred<Paid>();
        vi.mocked(executeCirclePayment).mockReturnValueOnce(pending.promise);
        const screen = openScreen();

        screen.result.current.mutate(PARAMS);
        await waitFor(() => expect(executeCirclePayment).toHaveBeenCalledOnce());
        const before = mappings();
        expect(Object.keys(before)).toHaveLength(1);

        screen.unmount();
        pending.reject(failure);
        await waitFor(() => expect(screen.state().status).toBe('error'));
        expect(screen.state().error?.message).toBe(failure.message);

        expect(mappings()).toEqual(before);
      });

      it('失効した試みが成功した後、開き直した画面の次の押下は同じ attemptId で既払いの結果を受け取り、そこで対応を消す', async () => {
        mountCircle();
        const pending = deferred<Paid>();
        vi.mocked(executeCirclePayment).mockReturnValueOnce(pending.promise);
        const screenA = openScreen();
        screenA.result.current.mutate(PARAMS);
        await waitFor(() => expect(executeCirclePayment).toHaveBeenCalledTimes(1));
        const first = vi.mocked(executeCirclePayment).mock.calls[0][0].paymentAttemptId;

        screenA.unmount();
        pending.resolve(PAID);
        await waitFor(() => expect(screenA.state().status).toBe('success'));

        // 開き直した画面 (新しい instance) で同じ内容を押す。同じ attemptId = 同じ key を resume する
        // (本物の executeCirclePayment は confirmed の記録から既払いの結果を返す。ここは mock が PAID を返す)。
        const screenB = openScreen();
        screenB.result.current.mutate(PARAMS);
        await waitFor(() => expect(executeCirclePayment).toHaveBeenCalledTimes(2));
        expect(vi.mocked(executeCirclePayment).mock.calls[1][0].paymentAttemptId).toBe(first);
        await waitFor(() => expect(screenB.result.current.isSuccess).toBe(true));
        expect(screenB.result.current.data?.userOpHash).toBe(PAID.userOpHash);

        // 画面のある試みが受け取ったので、対応はここで消える。その次の押下は新しい支払い。
        expect(mappings()).toEqual({});
        screenB.result.current.reset();
        screenB.result.current.mutate(PARAMS);
        await waitFor(() => expect(executeCirclePayment).toHaveBeenCalledTimes(3));
        expect(vi.mocked(executeCirclePayment).mock.calls[2][0].paymentAttemptId).not.toBe(first);
      });

      it('ガス価格を待つ間に unmount → 対応を作らず payment_cancelled で終わる (executeCirclePayment を呼ばない)', async () => {
        mountCircle();
        const gas = deferred<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>();
        vi.mocked(getCircleUserOpGasPrice).mockReturnValueOnce(gas.promise);
        const screen = openScreen();

        screen.result.current.mutate(PARAMS);
        // 動的 import を過ぎ、ガス価格を待っている (mutationFn の先頭の確認は通っている)。
        await waitFor(() => expect(getCircleUserOpGasPrice).toHaveBeenCalledOnce());

        screen.unmount();
        gas.resolve({ maxFeePerGas: 5n * GWEI, maxPriorityFeePerGas: 1n });
        await waitFor(() => expect(screen.state().status).toBe('error'));

        expect(screen.state().error?.message).toBe('payment_cancelled');
        expect(executeCirclePayment).not.toHaveBeenCalled();
        expect(mappings()).toEqual({});
      });
    });
  });
});
