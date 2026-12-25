// 第 10 回レビュー A-1 (P1・money-path): Pimlico の送信の応答を失っても、記録とラッチが残り、
// 再試行・通常決済・別の内容の支払いが二重払いにならないこと。
//
// 失敗シナリオ (直す前): bundler は UserOperation を受理したが、応答が http の timeout (10 秒) を超える。
// sendUserOperation が throw し、hash も記録も無いまま通常の error で終わる。1 本目は mine される。
// お客様がもう一度押して署名すると、別の nonce key の 2 本目も成立する。
//
// 直した後の不変条件: 署名済みの op を保存した時点から、その intent は「開いている」。開いている間は、
// 別の nonce の op・別の内容の支払いを作らず、画面は通常決済も止める (isUnknown)。閉じるのは
//   c1 候補の hash のどれかに receipt がある
//   c2 最初の送信を bundler が検証で拒否し (HTTP 2xx + ERC-7769 の code)、拒否の文 (bundler が返した文) が nonce・mempool・
//      重複・置き換えに触れておらず、bundler にその op の状態を聞いて「その hash を知らない」(not_found) と答え、渡してから
//      status を聞き終えるまでが 30 秒未満 (壁時計と単調な時計の両方) → 記録を消したと確かめてから。語に当たる・status が
//      not_found でない・status を読めない・30 秒以上たっているときは閉じない (応答不明)
//   c4 最後に bundler へ渡してから 7 日を過ぎ、候補に receipt が無く、EntryPoint の nonce も未使用 → 記録を消したと確かめてから
//   c5 nonce が進んだのに候補に receipt が無い → 期限までは開いたまま、期限で c4 と同じく閉じる
// だけ。それ以外 (応答不明・送り直し / 作り直しの拒否 (c3)・照合できない・保存を確かめられない) は開いたまま。
//
// mock は境界だけ: useSmartAccount が返す client・bundler の HTTP (fetch の FAKE_BUNDLER_URL だけ)・EntryPoint の
// 読み取り・receipt の照会 (tests/_helpers/fakePimlicoBundler.ts)、wagmi、logger、localStorage の失敗を作る spy。
// hook と lib/smartAccount/pimlicoSend.ts (viem の http transport を含む) は実物。
// bundler に「届いた後に応答が失われた」は fetch の失敗で作る (timeout と同じく応答不明。実物の timeout は
// tests/lib/smartAccount/pimlicoSend.test.ts)。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getAddress, type Address, type Hex } from 'viem';
import {
  entryPoint07Address,
  UserOperationReceiptNotFoundError,
  WaitForUserOperationReceiptTimeoutError,
} from 'viem/account-abstraction';
import { baseSepolia } from 'viem/chains';
import type { ReactNode } from 'react';
import {
  PIMLICO_PENDING_KEY_PREFIX,
  useBatchPayment,
} from '@/hooks/useBatchPayment';
import { derivePayGuards } from '@/lib/paymentFlowGuards/pay';
import { REJECTION_CLOSE_WINDOW_MS } from '@/lib/smartAccount/circleSend';
import { PIMLICO_REJECTION_CLOSE_WINDOW_MS } from '@/lib/smartAccount/pimlicoIntent';
import { bundlerErrorText, findRpcRequestError } from '@/lib/smartAccount/pimlicoSend';
import { defaultDeploymentForSymbol } from '@/lib/tokens';

vi.mock('@/hooks/useSmartAccount', () => ({
  useSmartAccount: vi.fn(),
}));
vi.mock('wagmi', () => ({
  useAccount: vi.fn(),
  useWalletClient: vi.fn(() => ({ data: undefined })),
  usePublicClient: vi.fn(() => undefined),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useAccount, usePublicClient } from 'wagmi';
import { logger } from '@/lib/logger';
import { mockHook } from '../_helpers/wagmiMock';
import {
  bundlerTimeout,
  createFakeBundlerWorld,
  FAKE_STATUS_TTL_MS,
  fakePimlicoClients,
  fakePublicClient,
  lostResponse,
  routePimlicoReceiptApi,
  type BundlerHttpReply,
  type BundlerStatusReply,
  type FakeBundlerWorld,
} from '../_helpers/fakePimlicoBundler';

const usdcDep = defaultDeploymentForSymbol('usdc');
const TOKEN: Address = getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
const MERCHANT: Address = getAddress('0x1111111111111111111111111111111111111111');
const FEE_RECV: Address = getAddress('0x2222222222222222222222222222222222222222');
const CUSTOMER_A: Address = getAddress('0x3333333333333333333333333333333333333333');
const CUSTOMER_B: Address = getAddress('0x4444444444444444444444444444444444444444');
const OTHER_SENDER: Address = getAddress('0x5555555555555555555555555555555555555555');
const SEVEN_DAYS_AND_A_MINUTE = 7 * 24 * 60 * 60 * 1000 + 60_000;
const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
// Date だけを fake timers で動かす test の起点 (2026-11-01)。
const T0 = Date.UTC(2026, 10, 1);

// 10 USDC の支払い。
const PARAMS = {
  tokenAddress: TOKEN,
  merchant: MERCHANT,
  merchantAmount: 10_000_000n,
  feeReceiver: FEE_RECV,
  feeAmount: 0n,
};
// 金額だけ違う別の支払い (20 USDC)。
const OTHER_PARAMS = { ...PARAMS, merchantAmount: 20_000_000n };

type SignedOp = Record<string, unknown>;
type StoredRecord = {
  createdAt: number;
  status: string;
  userOpHash: Hex;
  callFingerprint: Hex;
  updatedAt: number;
  // 送るたびに書く一意の印 (版の一致に使う)。
  rev?: string;
  send?: {
    entryPoint: Address;
    sender: Address;
    nonceKey: string;
    nonceSeq: string;
    signedUserOp: SignedOp;
    priorUserOpHashes?: Hex[];
  };
};

function pendingKeys(): string[] {
  return Array.from({ length: window.localStorage.length }, (_, index) =>
    window.localStorage.key(index),
  ).filter(
    (key): key is string => key !== null && key.startsWith(PIMLICO_PENDING_KEY_PREFIX),
  );
}

function storedRecord(): StoredRecord | null {
  const keys = pendingKeys();
  if (keys.length === 0) return null;
  expect(keys).toHaveLength(1);
  return JSON.parse(window.localStorage.getItem(keys[0]) ?? 'null') as StoredRecord;
}

function rewriteStoredRecord(change: (record: StoredRecord) => StoredRecord) {
  const key = pendingKeys()[0];
  const record = JSON.parse(window.localStorage.getItem(key) ?? '{}') as StoredRecord;
  window.localStorage.setItem(key, JSON.stringify(change(record)));
}

// 保存してから 7 日と 1 分たった記録にする。
function ageStoredRecord() {
  rewriteStoredRecord((record) => ({
    ...record,
    updatedAt: Date.now() - SEVEN_DAYS_AND_A_MINUTE,
  }));
}

function recordNonce(record: StoredRecord | null): bigint {
  if (!record?.send) throw new Error('送信の控えが無い');
  return (BigInt(record.send.nonceKey) << 64n) | BigInt(record.send.nonceSeq);
}

function makeWrapper() {
  const qc = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

let world: FakeBundlerWorld;

// client を作り (mount のたびに作り直す = ページの読み直し)、useSmartAccount に載せる。world は test の間そのまま。
function mountClients(options?: { sender?: Address; customer?: Address; entryPoint?: Address }) {
  const fake = fakePimlicoClients({ world, sender: options?.sender, entryPoint: options?.entryPoint });
  mockHook(useSmartAccount, { data: fake.data, isLoading: false, error: null });
  mockHook(useAccount, { chainId: baseSepolia.id, address: options?.customer });
  return fake;
}

type Fake = ReturnType<typeof mountClients>;

// bundler が op を受理した後、応答だけが失われる (A-1 の失敗シナリオ)。
function acceptThenLoseResponse(fake: Fake) {
  fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
    world.accept(params[0]);
    throw lostResponse();
  });
}

// bundler が op を受理した後、HTTP の層では失敗の答えが返る (proxy・上流の内部の失敗)。
function acceptThenReply(fake: Fake, reply: BundlerHttpReply) {
  fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
    world.accept(params[0]);
    return reply;
  });
}

// op が bundler に届かないまま応答が無い。
function loseRequest(fake: Fake) {
  fake.bundlerSend.mockImplementationOnce(async () => {
    throw lostResponse();
  });
}

// bundler が op を受け取らずに答える (world は触らない)。
function replyOnce(fake: Fake, reply: BundlerHttpReply) {
  fake.bundlerSend.mockImplementationOnce(async () => reply);
}

// bundler が受理し、すぐ mine される (receipt が取れる)。
function acceptAndMine(fake: Fake) {
  fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
    const hash = world.accept(params[0]);
    world.mine(hash);
    return { result: hash };
  });
}

function sentOp(fake: Fake, index: number): SignedOp {
  return fake.bundlerSend.mock.calls[index][0].params[0];
}

function render() {
  return renderHook(() => useBatchPayment(usdcDep), { wrapper: makeWrapper() });
}

// /pay の送信可否 (lib/paymentFlowGuards/pay.ts の実物) に、この hook の状態を渡したとき、**通常決済** を始められるか。
// 通常決済の経路に必要なほかの条件 (接続・金額・残高) はすべて満たした状態にする。
function standardPaymentOpen(gasless: {
  isPending: boolean;
  isUnknown: boolean;
  pendingStoreUnavailable: boolean;
  data?: { success: boolean };
}): boolean {
  return derivePayGuards({
    isStandard: true,
    useRelay: false,
    standard: {
      isRestoring: false,
      isPending: false,
      isUnknown: false,
      isFeeError: false,
      hasActiveIntent: false,
      data: undefined,
    },
    relay: {
      error: null,
      recoveryState: null,
      isRestoring: false,
      isPending: false,
      hasActiveIntent: false,
    },
    gasless: {
      isPending: gasless.isPending,
      isUnknown: gasless.isUnknown,
      pendingStoreUnavailable: gasless.pendingStoreUnavailable,
      data: gasless.data,
    },
    crossChainLocked: false,
    crossChainResult: undefined,
    params: { token: 'usdc', chain: 'base' },
    address: undefined,
    arcScannedScope: '',
    arcRecoveryScope: '',
    cctpResumeSaved: false,
    activeQuote: { data: undefined },
    isConnected: true,
    wrongChain: false,
    saData: undefined,
    breakdown: { merchantReceives: 1n, customerPays: 1n },
    insufficientBalance: false,
    balanceLoading: false,
    merchantUnderflow: false,
    expired: false,
    timeMeasured: true,
    splitBlocked: false, circleRecheckReady: false,
  }).canSubmit;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  world = createFakeBundlerWorld({ chainId: baseSepolia.id });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('署名 → 保存 → 送信の順 (A-1)', () => {
  it('送信の時点で、hash・署名済みの op・nonce (key と seq) が保存されている', async () => {
    const fake = mountClients();
    let atSend: StoredRecord | null = null;
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      atSend = storedRecord();
      const hash = world.accept(params[0]);
      world.mine(hash);
      return { result: hash };
    });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const op = sentOp(fake, 0);
    const saved = atSend as StoredRecord | null;
    expect(saved).not.toBeNull();
    expect(saved?.status).toBe('pending');
    expect(saved?.userOpHash).toBe(world.hashOf(op));
    // 保存した op = 送った op (1 字も違わない)。
    expect(saved?.send?.signedUserOp).toEqual(op);
    expect(saved?.send?.entryPoint).toBe(world.entryPoint);
    // 保存した nonce = 署名の前に決めた nonce = 送った op の nonce。
    expect(recordNonce(saved)).toBe(BigInt(op.nonce as Hex));
    expect(recordNonce(saved)).toBe(await fake.getNonce.mock.results[0].value);

    // 送信は bundler の HTTP へ eth_sendUserOperation を 1 回 (再送なし)。
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend.mock.calls[0][0].params[1]).toBe(world.entryPoint);

    // 成功の経路の結果は分ける前と同じ形。記録は消える。計算した hash と返った hash は同じ (warn なし)。
    expect(result.current.data).toEqual({
      userOpHash: world.hashOf(op),
      txHash: `0x${'b'.repeat(64)}`,
      blockNumber: 12345n,
      success: true,
      actualGasCost: 1_000n,
      provider: 'pimlico',
    });
    expect(pendingKeys()).toHaveLength(0);
    expect(result.current.isUnknown).toBe(false);
    expect(result.current.settledOtherIntent).toBe(false);
    expect(logger.warn).not.toHaveBeenCalledWith('pimlico.send.hash-mismatch', expect.anything());
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
  });

  it('bundler が受理した後に応答だけ失われる → 通常の error にせず応答不明にラッチし (通常決済も止める)、再試行は新しい op を作らない', async () => {
    const fake = mountClients();
    acceptThenLoseResponse(fake);
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    const op = sentOp(fake, 0);
    // 通常の失敗として見せない (見せると画面が再試行を開ける)。通常決済も始められない。
    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(result.current.pendingUserOpHash).toBe(world.hashOf(op));
    expect(storedRecord()).toMatchObject({
      status: 'unknown',
      userOpHash: world.hashOf(op),
      send: { signedUserOp: op },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.send.response-unknown',
      expect.objectContaining({ userOpHash: world.hashOf(op) }),
    );

    // 1 本目が mine される。お客様がもう一度「支払う」を押す (同じ内容)。
    world.mine();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // 2 本目は作られていない: nonce の採番・準備・署名はどれも 1 回のまま。
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(fake.prepareUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    // 確定した支払いは 1 本だけ。同じ内容の確定なので、画面の支払いとして出してよい。
    expect(world.mined).toHaveLength(1);
    expect(result.current.data?.userOpHash).toBe(world.hashOf(op));
    expect(result.current.data?.success).toBe(true);
    expect(result.current.settledOtherIntent).toBe(false);
    expect(result.current.isUnknown).toBe(false);
    expect(pendingKeys()).toHaveLength(0);
  });

  it('応答不明の間は、別の内容の支払いを通さない (署名も送信もしない)', async () => {
    const fake = mountClients();
    acceptThenLoseResponse(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    result.current.mutate(OTHER_PARAMS);
    await waitFor(() =>
      expect(result.current.variables?.merchantAmount).toBe(OTHER_PARAMS.merchantAmount),
    );
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.isUnknown).toBe(true);
    expect(result.current.error).toBeNull();
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(world.mempoolHashes()).toHaveLength(1);
  });

  it('op が bundler に届いていなかった → 確かめると、保存した署名済みの op を 1 字も変えずに送り直す (署名は増えない)', async () => {
    const fake = mountClients();
    loseRequest(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    expect(world.mempoolHashes()).toHaveLength(0);

    // 確かめる: receipt なし → nonce は未使用 → 同じ op を送り直す → 受理。まだ mine されていないので応答不明のまま。
    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.isUnknown).toBe(true);
    expect(fake.bundlerSend.mock.calls[1][0]).toEqual(fake.bundlerSend.mock.calls[0][0]);
    expect(world.mempoolHashes()).toEqual([world.hashOf(sentOp(fake, 0))]);
    // 送り直しの前に、receipt と EntryPoint の nonce を読んでいる。
    expect(fake.getUserOperationReceipt).toHaveBeenCalledWith({
      hash: world.hashOf(sentOp(fake, 0)),
    });
    expect(fake.readContract).toHaveBeenCalledTimes(1);
    expect(fake.readContract.mock.calls[0][0]).toMatchObject({
      address: world.entryPoint,
      functionName: 'getNonce',
    });

    world.mine();
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.prepareUserOperation).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(1);
    expect(pendingKeys()).toHaveLength(0);
  });

  it('mine されたが receipt がまだ引けない (nonce はもう使われた) → 送り直さずに receipt を待つ', async () => {
    const fake = mountClients();
    acceptThenLoseResponse(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    const hash = world.hashOf(sentOp(fake, 0));

    world.mine();
    // bundler の 1 回ずつの照会はまだ receipt を返さない (索引の遅れ)。EntryPoint の nonce は進んでいる。
    fake.getUserOperationReceipt.mockRejectedValueOnce(
      new UserOperationReceiptNotFoundError({ hash }),
    );
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(fake.readContract).toHaveBeenCalledTimes(1);
    // 使われた nonce の op は送り直さない・作り直さない。
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.waitForUserOperationReceipt).toHaveBeenCalledWith({ hash });
    expect(result.current.data?.userOpHash).toBe(hash);
    expect(world.mined).toHaveLength(1);
  });

  it('確かめる照会そのものが失敗 → 応答不明のまま、何も送らない', async () => {
    const fake = mountClients();
    acceptThenLoseResponse(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    fake.getUserOperationReceipt.mockRejectedValueOnce(new Error('HTTP request failed'));
    result.current.retryReceipt();
    await waitFor(() => expect(fake.getUserOperationReceipt).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.isUnknown).toBe(true);
    expect(result.current.error).toBeNull();
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(storedRecord()?.status).toBe('unknown');
  });
});

describe('最初の送信の失敗の分類: 閉じるのは HTTP 2xx の検証の拒否だけ (c2・c3・MUST 1)', () => {
  it.each([
    { code: -32500, message: "AA21 didn't pay prefund" },
    { code: -32501, message: 'AA33 reverted' },
    { code: -32507, message: 'AA24 signature error' },
    { code: -32602, message: 'invalid UserOperation field' },
  ])(
    '最初の送信を bundler が検証で拒否した (HTTP 200・$code) → 今までどおりの error で閉じる: 記録を消し、通常決済も金額を変えた支払い (新しい nonce) もできる (c2)',
    async (rejection) => {
      const fake = mountClients();
      replyOnce(fake, { error: rejection });
      const { result } = render();

      result.current.mutate(PARAMS);
      await waitFor(() => expect(result.current.isError).toBe(true));

      // viem の sendUserOperation が投げるのと同じ形の error。応答不明ではない。
      expect(result.current.error?.name).toBe('UserOperationExecutionError');
      expect(result.current.isUnknown).toBe(false);
      expect(result.current.pendingUserOpHash).toBeUndefined();
      // nonce の予約は残さない。
      expect(pendingKeys()).toHaveLength(0);
      expect(standardPaymentOpen(result.current)).toBe(true);

      acceptAndMine(fake);
      result.current.mutate(OTHER_PARAMS);
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(fake.getNonce).toHaveBeenCalledTimes(2);
      expect(sentOp(fake, 1).nonce).not.toBe(sentOp(fake, 0).nonce);
      expect(world.mined).toHaveLength(1);
      expect(result.current.settledOtherIntent).toBe(false);
    },
  );

  it('最初の送信の検証の拒否でも、記録を消したと確かめられなければ閉じない (残った署名済みの op が後で送られうる)', async () => {
    const fake = mountClients();
    replyOnce(fake, { error: { code: -32500, message: "AA21 didn't pay prefund" } });
    const { result } = render();
    failStorage({ failReadBacks: 0, failRemove: 'noop' });

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(pendingKeys()).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith('pimlico.send.rejected-unverified', expect.anything());
  });

  // c2 の例外 (第 10 回レビューの後追い): 検証の拒否でも、bundler の文が nonce・mempool・重複・置き換えに触れているときは
  // 「この op は届いていない」と読まない。この op 自身がもう届いている (送信が 2 回届いた・先に取り込まれた) ために返った拒否で
  // 閉じると、次の試み (新しい nonce) が二重に払う。
  // 画面: isUnknown の間、フォームは「送信結果を確認中」と「同じ送信内容を再確認」(= retryReceipt) を出し、通常決済も
  // 新しい支払いも閉じる (tests/components/PaymentForm.test.tsx・CheckoutForm・TipForm の test が固定している)。
  it('最初の送信に AA25 (HTTP 200・-32500) が返ったが、この op 自身は取り込まれていた (送信が 2 回届いた) → 閉じずに応答不明。再確認で、署名も送信も増やさずに元の op の receipt で成功になる', async () => {
    const fake = mountClients();
    // 1 回目の配送は受理されて mine された。画面に返ったのは 2 回目の配送への答え = 使われた nonce への AA25。
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      world.mine(world.accept(params[0]));
      return world.respond(params[0]);
    });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    const op = sentOp(fake, 0);
    const hash = world.hashOf(op);
    // 直す前: 記録を消して通常の error (UserOperationExecutionError) で閉じ、同じ支払いを新しい nonce で送れた (2 本 mine)。
    expect(result.current.error).toBeNull();
    expect(result.current.pendingUserOpHash).toBe(hash);
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(storedRecord()).toMatchObject({
      status: 'unknown',
      userOpHash: hash,
      send: { signedUserOp: op },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.send.rejected-nonce-or-mempool',
      expect.objectContaining({ userOpHash: hash }),
    );
    expect(logger.warn).not.toHaveBeenCalledWith('pimlico.send.rejected-unverified', expect.anything());

    // 開いている間は、別の内容の支払いも通さない (新しい nonce を採らない・署名も送信もしない)。
    result.current.mutate(OTHER_PARAMS);
    await waitFor(() =>
      expect(result.current.variables?.merchantAmount).toBe(OTHER_PARAMS.merchantAmount),
    );
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.isUnknown).toBe(true);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);

    // 「同じ送信内容を再確認」: 候補の receipt が見つかり、元の op で成功になる。
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.userOpHash).toBe(hash);
    expect(result.current.data?.success).toBe(true);
    expect(result.current.isUnknown).toBe(false);
    expect(pendingKeys()).toHaveLength(0);
    // 新しい署名なし・送信は増えない・nonce も採り直さない。確定した支払いは 1 本だけ。
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(1);
  });

  it('最初の送信に AA25 が返り、nonce は別の op が使っていて receipt が無い (正当な AA25・MetaMask の key 0) → 再確認しても開いたまま。期限 (7 日) を過ぎた再確認で閉じる (害)', async () => {
    const first = mountClients();
    // この op は届いていない。別の op (別のタブ・別の dapp) が先に同じ nonce を使い、bundler は AA25 で断る。
    first.bundlerSend.mockImplementationOnce(async ({ params }) => {
      world.consumeNonceByOtherOp(BigInt(params[0].nonce as Hex));
      return world.respond(params[0]);
    });
    const firstHook = render();

    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    await waitFor(() => expect(firstHook.result.current.isPending).toBe(false));
    expect(firstHook.result.current.error).toBeNull();
    expect(storedRecord()?.status).toBe('unknown');

    // 再確認: 候補に receipt が無く、nonce は使用済み (c5) → 送らない・署名を求めない・閉じない。
    firstHook.result.current.retryReceipt();
    await waitFor(() => expect(first.waitForUserOperationReceipt).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(firstHook.result.current.isPending).toBe(false));
    expect(firstHook.result.current.data).toBeUndefined();
    expect(firstHook.result.current.isUnknown).toBe(true);
    expect(standardPaymentOpen(firstHook.result.current)).toBe(false);
    expect(first.bundlerSend).toHaveBeenCalledTimes(1);
    expect(first.signUserOperation).toHaveBeenCalledTimes(1);
    expect(pendingKeys()).toHaveLength(1);

    // 開いている間は、金額を変えた支払いも通らない (実際には何も払っていないのに止まる = この直しの害)。
    firstHook.result.current.mutate(OTHER_PARAMS);
    await waitFor(() =>
      expect(firstHook.result.current.variables?.merchantAmount).toBe(OTHER_PARAMS.merchantAmount),
    );
    await waitFor(() => expect(firstHook.result.current.isPending).toBe(false));
    expect(firstHook.result.current.isUnknown).toBe(true);
    expect(first.getNonce).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(0);
    firstHook.unmount();

    // 7 日後に戻る: 再確認で閉じる (今ある c5 の期限)。その後は新しい nonce で払える。
    ageStoredRecord();
    const second = mountClients();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(false));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    expect(restored.result.current.error).toBeNull();
    expect(pendingKeys()).toHaveLength(0);
    expect(standardPaymentOpen(restored.result.current)).toBe(true);
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.pending.expired-closed',
      expect.objectContaining({ state: 'consumed' }),
    );
  });

  it.each<{ label: string; error: { code: number; message: string; data?: unknown } }>([
    { label: 'AA25 (-32500)', error: { code: -32500, message: 'AA25 invalid account nonce' } },
    { label: 'replacement underpriced (-32602)', error: { code: -32602, message: 'Replacement underpriced' } },
    { label: 'mempool の語 (-32602)', error: { code: -32602, message: 'sender has too many ops in mempool' } },
    {
      label: '語が data の側にだけある (-32500)',
      error: { code: -32500, message: 'validation failed', data: { reason: 'AA25 invalid account nonce' } },
    },
  ])('最初の送信の拒否の文が nonce・mempool に触れている ($label) → 記録を消さずに応答不明。再確認は nonce が未使用なら同じ op を送り直す (署名は増えない)', async ({ error }) => {
    const fake = mountClients();
    replyOnce(fake, { error });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(storedRecord()).toMatchObject({ status: 'unknown', send: { signedUserOp: sentOp(fake, 0) } });
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.send.rejected-nonce-or-mempool',
      expect.anything(),
    );

    // 再確認: receipt なし・nonce は未使用 → 保存した op を 1 字も変えずに送り直す (今までの応答不明と同じ扱い)。
    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(fake.bundlerSend.mock.calls[1][0]).toEqual(fake.bundlerSend.mock.calls[0][0]);
    expect(result.current.isUnknown).toBe(true);

    world.mine();
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(1);
    expect(pendingKeys()).toHaveLength(0);
  });

  it('語を見るのは bundler が返した文だけ: viem の error の message (送った request の本文 = "nonce" の欄) にだけ語がある拒否は、今までどおり閉じる', async () => {
    const fake = mountClients();
    replyOnce(fake, { error: { code: -32500, message: "AA21 didn't pay prefund" } });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isError).toBe(true));

    // 前提の確認: 実物の viem の http transport が作った RpcRequestError で、message には署名済みの op の "nonce" の欄が
    // 載っている。bundler の文 (details と data) には語が無い。
    const rpc = findRpcRequestError(result.current.error);
    expect(rpc?.name).toBe('RpcRequestError');
    expect(String(rpc?.message)).toMatch(/Request body: .*"nonce":"0x/);
    expect(bundlerErrorText(rpc)).toBe("AA21 didn't pay prefund ");

    expect(result.current.error?.name).toBe('UserOperationExecutionError');
    expect(result.current.isUnknown).toBe(false);
    expect(pendingKeys()).toHaveLength(0);
    expect(standardPaymentOpen(result.current)).toBe(true);
    expect(logger.warn).not.toHaveBeenCalledWith(
      'pimlico.send.rejected-nonce-or-mempool',
      expect.anything(),
    );
  });

  it('送り直しと作り直し (c3) は今までどおり: 送り直しへの AA25 は同じ nonce の作り直し (署名 1 回) へ進み、作り直しの拒否は語に関わらず pimlico.rebuild.rejected で開いたまま', async () => {
    const fake = mountClients();
    acceptThenLoseResponse(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    const hash1 = world.hashOf(sentOp(fake, 0));

    // 確かめる: nonce を読んだ直後に元の op が mine され、送り直しは AA25 で断られる → 作り直し → 作り直しも AA25。
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      world.mine(hash1);
      return world.respond(params[0]);
    });
    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    // 送り直しの AA25 は、応答不明で止めずに作り直しへ進んでいる (共有の分類は変えていない)。
    expect(fake.signUserOperation).toHaveBeenCalledTimes(2);
    expect(sentOp(fake, 2).nonce).toBe(sentOp(fake, 0).nonce);
    expect(result.current.isUnknown).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith('pimlico.rebuild.rejected', expect.anything());
    expect(logger.warn).not.toHaveBeenCalledWith(
      'pimlico.send.rejected-nonce-or-mempool',
      expect.anything(),
    );
  });

  // 閉じる前に bundler にその op の状態を聞く (PR #1084 の Codex の指摘): 検証の拒否が示すのは「この送信が断られた」ことだけ。
  // 送信が途中で 2 回届き、1 回目は受理され、重複の配送にだけ拒否が返る形は、拒否の文の語に関係なく起こる。閉じてよい根拠は
  // 「bundler がその hash を知らないと答えた」(pimlico_getUserOperationStatus が not_found) こと。fake の bundler は、知らない
  // hash に not_found・mempool にあれば not_submitted・mine 済みなら included を返す (world.statusOf)。
  it('Codex の筋: 1 回目の配送は受理されて mempool にある → 重複の配送に、語に当たらない拒否 (preVerificationGas・-32500) → status は not_submitted → 閉じずに応答不明。再確認で、署名を増やさずに元の op の receipt で成功 (取り込みは 1 本)', async () => {
    const fake = mountClients();
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      world.accept(params[0]);
      return {
        error: { code: -32500, message: 'preVerificationGas is not enough, required: 50001, got: 50000' },
      };
    });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    const op = sentOp(fake, 0);
    const hash = world.hashOf(op);
    // 直す前 (1dd6cfdb): 語に当たらないので記録を消して閉じ、同じ支払いを新しい nonce で送れた (2 本とも取り込まれる)。
    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(storedRecord()).toMatchObject({
      status: 'unknown',
      userOpHash: hash,
      send: { signedUserOp: op },
    });
    // 聞いたのは 1 回・この op の hash。log は語のときと別の event で、status の値を載せる。
    expect(fake.bundlerStatus.mock.calls).toEqual([[{ hash }]]);
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.send.rejected-op-status',
      expect.objectContaining({ userOpHash: hash, error: 'bundler-status:not_submitted' }),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(
      'pimlico.send.rejected-nonce-or-mempool',
      expect.anything(),
    );

    // 開いている間は、別の内容の支払いも通さない (新しい nonce を採らない)。
    result.current.mutate(OTHER_PARAMS);
    await waitFor(() =>
      expect(result.current.variables?.merchantAmount).toBe(OTHER_PARAMS.merchantAmount),
    );
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.isUnknown).toBe(true);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);

    // 1 回目の配送の op が取り込まれる → 再確認で、その receipt で成功。
    world.mine(hash);
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.userOpHash).toBe(hash);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(1);
    expect(world.mempoolHashes()).toHaveLength(0);
    expect(pendingKeys()).toHaveLength(0);
  });

  it('status が not_found (bundler はその hash を知らない) の拒否は今までどおり閉じる。聞くのは送信の後に 1 回・送った op の hash', async () => {
    const fake = mountClients();
    replyOnce(fake, { error: { code: -32500, message: "AA21 didn't pay prefund" } });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error?.name).toBe('UserOperationExecutionError');
    expect(result.current.isUnknown).toBe(false);
    expect(pendingKeys()).toHaveLength(0);
    expect(standardPaymentOpen(result.current)).toBe(true);
    expect(fake.bundlerStatus.mock.calls).toEqual([[{ hash: world.hashOf(sentOp(fake, 0)) }]]);
    expect(fake.bundlerStatus.mock.invocationCallOrder[0]).toBeGreaterThan(
      fake.bundlerSend.mock.invocationCallOrder[0],
    );
    expect(logger.warn).not.toHaveBeenCalledWith('pimlico.send.rejected-op-status', expect.anything());
  });

  it.each<{ label: string; reply: () => Promise<BundlerStatusReply>; logged: string }>([
    // permissionless の PimlicoUserOperationStatus にある値 (not_found 以外の全部)。
    { label: 'not_submitted', reply: async () => ({ result: { status: 'not_submitted', transactionHash: null } }), logged: 'not_submitted' },
    { label: 'submitted', reply: async () => ({ result: { status: 'submitted', transactionHash: `0x${'c'.repeat(64)}` } }), logged: 'submitted' },
    { label: 'rejected', reply: async () => ({ result: { status: 'rejected', transactionHash: null } }), logged: 'rejected' },
    { label: 'reverted', reply: async () => ({ result: { status: 'reverted', transactionHash: `0x${'c'.repeat(64)}` } }), logged: 'reverted' },
    { label: 'included', reply: async () => ({ result: { status: 'included', transactionHash: `0x${'c'.repeat(64)}` } }), logged: 'included' },
    { label: 'failed', reply: async () => ({ result: { status: 'failed', transactionHash: null } }), logged: 'failed' },
    // 型に無い値。
    { label: '型に無い値 (queued)', reply: async () => ({ result: { status: 'queued', transactionHash: null } }), logged: 'queued' },
    { label: '大文字の NOT_FOUND', reply: async () => ({ result: { status: 'NOT_FOUND', transactionHash: null } }), logged: 'NOT_FOUND' },
    // 形の崩れた応答。
    { label: 'result が null', reply: async () => ({ result: null }), logged: 'unreadable:malformed' },
    { label: 'status が無い', reply: async () => ({ result: { transactionHash: null } }), logged: 'unreadable:malformed' },
    { label: 'status が文字列でない', reply: async () => ({ result: { status: 404 } }), logged: 'unreadable:malformed' },
    { label: 'not_found なのに transactionHash がある', reply: async () => ({ result: { status: 'not_found', transactionHash: `0x${'c'.repeat(64)}` } }), logged: 'unreadable:malformed' },
    // 読み取りの失敗。
    { label: 'JSON-RPC の error (-32601)', reply: async () => ({ error: { code: -32601, message: 'method not found' } }), logged: 'unreadable:RpcRequestError -32601' },
    { label: 'HTTP 500 に載った JSON-RPC の error', reply: async () => ({ error: { code: -32603, message: 'internal error' }, status: 500 }), logged: 'unreadable:RpcRequestError -32603' },
    { label: 'HTTP 502 (本文が JSON-RPC でない)', reply: async () => ({ status: 502, body: 'bad gateway' }), logged: 'unreadable:HttpRequestError' },
    { label: '通信断', reply: async () => { throw lostResponse(); }, logged: 'unreadable:HttpRequestError' },
  ])('status が not_found と読めない ($label) → 語に当たらない拒否でも閉じない (応答不明)。再確認は nonce が未使用なら同じ op を送り直す (署名は増えない)', async ({ reply, logged }) => {
    const fake = mountClients();
    replyOnce(fake, { error: { code: -32500, message: "AA21 didn't pay prefund" } });
    fake.bundlerStatus.mockImplementationOnce(reply);
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(storedRecord()).toMatchObject({ status: 'unknown', send: { signedUserOp: sentOp(fake, 0) } });
    // status は 1 回だけ聞く (再送しない)。
    expect(fake.bundlerStatus).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.send.rejected-op-status',
      expect.objectContaining({ error: `bundler-status:${logged}` }),
    );

    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(fake.bundlerSend.mock.calls[1][0]).toEqual(fake.bundlerSend.mock.calls[0][0]);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(result.current.isUnknown).toBe(true);
  });

  it('語の確認は status より前に残す: 受理された op の重複の配送に AA25 が返り、bundler の status が遅れて not_found と答える場合でも、語で止まる (status は聞かない)', async () => {
    const fake = mountClients();
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      world.mine(world.accept(params[0]));
      return world.respond(params[0]);
    });
    // 受理した node と聞いた node のずれ: 聞かれたら not_found と答える。
    fake.bundlerStatus.mockImplementation(async () => ({
      result: { status: 'not_found', transactionHash: null },
    }));
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(fake.bundlerStatus).not.toHaveBeenCalled();
    expect(storedRecord()?.status).toBe('unknown');
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.send.rejected-nonce-or-mempool',
      expect.anything(),
    );

    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(1);
  });

  it('送り直しと作り直しの拒否では status を聞かない (閉じる場面ではない)', async () => {
    const fake = mountClients();
    acceptThenLoseResponse(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    // 送り直しを bundler が検証で拒否 → 同じ nonce で作り直し → 作り直しも「Replacement underpriced」で拒否 (c3)。
    replyOnce(fake, { error: { code: -32500, message: 'AA32 paymaster expired or not due' } });
    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.isUnknown).toBe(true);
    expect(fake.bundlerStatus).not.toHaveBeenCalled();
  });

  // 時間の柵 (PR #1084 の Codex の 2 回目の指摘): bundler の status は、最後に書かれてから 1 時間で消え、その後は取り込み済みの
  // op でも not_found を返す (Pimlico の文書・Alto の StatusManager)。拒否の処理が遅れて再開すると (タブの停止など)、受理された
  // op の status がもう消えていて not_found が返る。なので、閉じてよいのは「この試みが op を bundler に渡す直前から、status を
  // 聞き終えた後までの経過が 30 秒未満」のときだけ (壁時計と単調な時計の両方で・Circle の経路の柵と同じ値)。
  // 時計: 壁時計は Date (fake timers で止めて動かす)・単調な時計は performance.now (spy で止めて動かす)。fake の bundler の
  // status の期限 (1 時間) も Date に従う。
  describe('時間の柵: 閉じてよいのは、渡してから 30 秒未満に status を聞き終えたときだけ', () => {
    const PVG = { code: -32500, message: 'preVerificationGas is not enough, required: 50001, got: 50000' };
    const AA21 = { code: -32500, message: "AA21 didn't pay prefund" };
    let mono: number;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0);
      mono = 5_000;
      vi.spyOn(performance, 'now').mockImplementation(() => mono);
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    // 壁時計を wallMs・単調な時計を monoMs 進める (壁時計は負の値で戻せる)。
    function elapse(elapsed: { wallMs: number; monoMs: number }) {
      vi.setSystemTime(Date.now() + elapsed.wallMs);
      mono += elapsed.monoMs;
    }
    const lateLog = (wallMs: number, monoMs: number) =>
      expect.objectContaining({ error: `late:wallElapsedMs=${wallMs},monoElapsedMs=${monoMs}` });

    it('上限は Circle の経路の柵と同じ 30 秒。status の期限 (1 時間) より十分短く、送信と status の timeout (10 秒ずつ) より長い', () => {
      expect(PIMLICO_REJECTION_CLOSE_WINDOW_MS).toBe(30_000);
      expect(PIMLICO_REJECTION_CLOSE_WINDOW_MS).toBe(REJECTION_CLOSE_WINDOW_MS);
      expect(PIMLICO_REJECTION_CLOSE_WINDOW_MS * 10).toBeLessThanOrEqual(FAKE_STATUS_TTL_MS);
      expect(PIMLICO_REJECTION_CLOSE_WINDOW_MS).toBeGreaterThan(2 * 10_000);
    });

    it('Codex の筋 (待機中のまま): 1 回目の配送は受理されて mempool にある → 重複の配送に PVG の拒否 → その処理が 1 時間より後に再開する → status はもう消えていて not_found → 閉じない (応答不明)。新しい署名なしで、元の op の取り込みで成功 (1 本)', async () => {
      const fake = mountClients();
      fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
        world.accept(params[0]);
        // 拒否の応答を受け取る処理が、1 時間 1 分の後に再開する (タブの停止など)。
        elapse({ wallMs: FAKE_STATUS_TTL_MS + 60_000, monoMs: FAKE_STATUS_TTL_MS + 60_000 });
        return { error: PVG };
      });
      const { result } = render();

      result.current.mutate(PARAMS);
      await waitFor(() => expect(result.current.isUnknown).toBe(true));
      await waitFor(() => expect(result.current.isPending).toBe(false));

      const op = sentOp(fake, 0);
      const hash = world.hashOf(op);
      // bundler は not_found と答えた (受理された op なのに、status の期限が過ぎている)。
      expect(fake.bundlerStatus).toHaveBeenCalledTimes(1);
      expect(await fake.bundlerStatus.mock.results[0].value).toEqual({
        result: { status: 'not_found', transactionHash: null },
      });
      expect(world.mempoolHashes()).toEqual([hash]);
      // 直す前 (3624ca68): not_found なので記録を消して閉じ、次の支払いが新しい nonce で通って 2 本になった。
      expect(result.current.error).toBeNull();
      expect(standardPaymentOpen(result.current)).toBe(false);
      expect(storedRecord()).toMatchObject({ status: 'unknown', userOpHash: hash, send: { signedUserOp: op } });
      expect(logger.warn).toHaveBeenCalledWith(
        'pimlico.send.rejected-late',
        lateLog(FAKE_STATUS_TTL_MS + 60_000, FAKE_STATUS_TTL_MS + 60_000),
      );

      // 開いている間は、別の内容の支払いも通さない (新しい nonce を採らない・署名を求めない)。
      result.current.mutate(OTHER_PARAMS);
      await waitFor(() =>
        expect(result.current.variables?.merchantAmount).toBe(OTHER_PARAMS.merchantAmount),
      );
      await waitFor(() => expect(result.current.isPending).toBe(false));
      expect(result.current.isUnknown).toBe(true);
      expect(fake.getNonce).toHaveBeenCalledTimes(1);
      expect(fake.signUserOperation).toHaveBeenCalledTimes(1);

      world.mine(hash);
      result.current.retryReceipt();
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data?.userOpHash).toBe(hash);
      expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
      expect(fake.getNonce).toHaveBeenCalledTimes(1);
      expect(world.mined).toHaveLength(1);
      expect(world.mempoolHashes()).toHaveLength(0);
    });

    it('Codex の筋 (取り込み済み): 1 回目の配送は受理されて取り込まれた → 重複の配送に PVG の拒否 → その処理が 1 時間より後に再開する → status は not_found → 閉じない。再確認で元の op の receipt で成功 (1 本)', async () => {
      const fake = mountClients();
      fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
        world.mine(world.accept(params[0]));
        elapse({ wallMs: FAKE_STATUS_TTL_MS + 60_000, monoMs: FAKE_STATUS_TTL_MS + 60_000 });
        return { error: PVG };
      });
      const { result } = render();

      result.current.mutate(PARAMS);
      await waitFor(() => expect(result.current.isUnknown).toBe(true));
      await waitFor(() => expect(result.current.isPending).toBe(false));

      const hash = world.hashOf(sentOp(fake, 0));
      expect(await fake.bundlerStatus.mock.results[0].value).toEqual({
        result: { status: 'not_found', transactionHash: null },
      });
      expect(storedRecord()).toMatchObject({ status: 'unknown', userOpHash: hash });
      expect(standardPaymentOpen(result.current)).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith('pimlico.send.rejected-late', expect.anything());

      result.current.retryReceipt();
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data?.userOpHash).toBe(hash);
      expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
      expect(fake.getNonce).toHaveBeenCalledTimes(1);
      expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
      expect(world.mined).toHaveLength(1);
      expect(pendingKeys()).toHaveLength(0);
    });

    it('status の答え (not_found) を、渡してから 29,999 ms (両方の時計) で受け取る → 今までどおり閉じる', async () => {
      const fake = mountClients();
      replyOnce(fake, { error: AA21 });
      fake.bundlerStatus.mockImplementationOnce(async ({ hash }) => {
        elapse({ wallMs: 29_999, monoMs: 29_999 });
        return { result: world.statusOf(hash) };
      });
      const { result } = render();

      result.current.mutate(PARAMS);
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(result.current.error?.name).toBe('UserOperationExecutionError');
      expect(result.current.isUnknown).toBe(false);
      expect(pendingKeys()).toHaveLength(0);
      expect(standardPaymentOpen(result.current)).toBe(true);
      expect(logger.warn).not.toHaveBeenCalledWith('pimlico.send.rejected-late', expect.anything());
    });

    it.each([
      { label: '両方の時計で 30,000 ms', wallMs: 30_000, monoMs: 30_000 },
      { label: '壁時計だけ 30,000 ms (単調な時計は 0)', wallMs: 30_000, monoMs: 0 },
      { label: '単調な時計だけ 30,000 ms (壁時計は 0 = 端末の時計を戻した・止まっていた)', wallMs: 0, monoMs: 30_000 },
      { label: '壁時計が負 (時計が戻された)', wallMs: -1, monoMs: 10 },
      { label: '1 時間 (status の期限)', wallMs: 60 * 60 * 1000, monoMs: 60 * 60 * 1000 },
    ])('status の答え (not_found) が遅れて届く ($label) → 閉じない (応答不明)・記録は残る', async ({ wallMs, monoMs }) => {
      const fake = mountClients();
      replyOnce(fake, { error: AA21 });
      // 拒否はすぐ届き、status の答えが遅れる (経過は status を聞き終えた後に測る)。
      fake.bundlerStatus.mockImplementationOnce(async ({ hash }) => {
        elapse({ wallMs, monoMs });
        return { result: world.statusOf(hash) };
      });
      const { result } = render();

      result.current.mutate(PARAMS);
      await waitFor(() => expect(result.current.isUnknown).toBe(true));
      await waitFor(() => expect(result.current.isPending).toBe(false));

      expect(result.current.error).toBeNull();
      expect(standardPaymentOpen(result.current)).toBe(false);
      expect(storedRecord()).toMatchObject({ status: 'unknown', send: { signedUserOp: sentOp(fake, 0) } });
      expect(fake.bundlerStatus).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith('pimlico.send.rejected-late', lateLog(wallMs, monoMs));
      expect(logger.warn).not.toHaveBeenCalledWith('pimlico.send.rejected-op-status', expect.anything());
    });

    // 起点は「op を bundler に渡す直前」(送信の応答を待つ時間も経過に入る)。
    it.each([
      { label: '両方の時計で 30,000 ms', wallMs: 30_000, monoMs: 30_000 },
      { label: '壁時計だけ 30,000 ms', wallMs: 30_000, monoMs: 0 },
      { label: '単調な時計だけ 30,000 ms', wallMs: 0, monoMs: 30_000 },
    ])('拒否の応答そのものが遅れて届く ($label) → 閉じない (status はすぐ答える)', async ({ wallMs, monoMs }) => {
      const fake = mountClients();
      fake.bundlerSend.mockImplementationOnce(async () => {
        elapse({ wallMs, monoMs });
        return { error: AA21 };
      });
      const { result } = render();

      result.current.mutate(PARAMS);
      await waitFor(() => expect(result.current.isUnknown).toBe(true));
      await waitFor(() => expect(result.current.isPending).toBe(false));

      expect(storedRecord()?.status).toBe('unknown');
      expect(logger.warn).toHaveBeenCalledWith('pimlico.send.rejected-late', lateLog(wallMs, monoMs));
    });

    it('柵の外でも、status が not_found でなければ status の log (柵より先に status で止まる)', async () => {
      const fake = mountClients();
      fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
        world.accept(params[0]);
        elapse({ wallMs: 60_000, monoMs: 60_000 });
        return { error: PVG };
      });
      const { result } = render();

      result.current.mutate(PARAMS);
      await waitFor(() => expect(result.current.isUnknown).toBe(true));
      await waitFor(() => expect(result.current.isPending).toBe(false));

      expect(logger.warn).toHaveBeenCalledWith(
        'pimlico.send.rejected-op-status',
        expect.objectContaining({ error: 'bundler-status:not_submitted' }),
      );
      expect(logger.warn).not.toHaveBeenCalledWith('pimlico.send.rejected-late', expect.anything());
    });
  });

  it('HTTP 500 に JSON-RPC の error (-32603) が載っても、bundler が受理していれば: 応答不明にして通常決済も止め、元の op の確定を待つ (MUST 1・Codex の再現)', async () => {
    const fake = mountClients();
    // 上流は op を受理したが、proxy / 内部の失敗で HTTP 500 + JSON-RPC の error が返る。
    acceptThenReply(fake, { error: { code: -32603, message: 'internal error' }, status: 500 });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    // 直す前: 「断られた」と読み、画面は通常の error・通常決済は開いたまま (払い直すと元の op も成立して二重)。
    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(storedRecord()?.status).toBe('unknown');

    world.mine();
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.userOpHash).toBe(world.hashOf(sentOp(fake, 0)));
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(1);
  });

  it.each<{ label: string; reply: BundlerHttpReply }>([
    { label: 'HTTP 200 + -32603 internal', reply: { error: { code: -32603, message: 'internal error' } } },
    { label: 'HTTP 200 + -32005 rate limit', reply: { error: { code: -32005, message: 'rate limit exceeded' } } },
    { label: 'HTTP 500 + -32500 (allowlist の code でも 5xx)', reply: { error: { code: -32500, message: 'AA21' }, status: 500 } },
    { label: 'HTTP 429 + -32005', reply: { error: { code: -32005, message: 'too many requests' }, status: 429 } },
    { label: 'HTTP 502 (本文が JSON-RPC でない)', reply: { status: 502, body: 'bad gateway' } },
  ])('最初の送信への答えが $label → 応答不明 (開いたまま): 記録を残し、同じ内容の再試行も新しい nonce を採らない', async ({ reply }) => {
    const fake = mountClients();
    replyOnce(fake, reply);
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(storedRecord()?.status).toBe('unknown');

    // 確かめる: 届いていなかったので同じ op を送り直す (署名・nonce の採番は増えない)。
    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(fake.bundlerSend.mock.calls[1][0]).toEqual(fake.bundlerSend.mock.calls[0][0]);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
  });

  it('送り直しを bundler が検証で拒否 → 同じ nonce で作り直す。作り直しが allowlist の code (Replacement underpriced) で断られても閉じない (c3)', async () => {
    const fake = mountClients();
    acceptThenLoseResponse(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    const op1 = sentOp(fake, 0);
    const hash1 = world.hashOf(op1);

    // 確かめる: 送り直しを bundler が検証で拒否 (paymaster の期限切れ)。元の op は mempool に残っている。
    replyOnce(fake, { error: { code: -32500, message: 'AA32 paymaster expired or not due' } });
    result.current.retryReceipt();
    // → 同じ nonce で作り直す (署名 2 回目) → bundler は同じ nonce の別の op を「Replacement underpriced」で断る。
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    const op2 = sentOp(fake, 2);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(2);
    expect(op2.nonce).toBe(op1.nonce);
    expect(op2).not.toEqual(op1);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    // 応答不明のまま。通常の error にも、新しい支払い・通常決済にも開かない。
    expect(result.current.isUnknown).toBe(true);
    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    const rebuilt = storedRecord();
    expect(rebuilt?.status).toBe('unknown');
    expect(rebuilt?.userOpHash).toBe(world.hashOf(op2));
    expect(rebuilt?.send?.priorUserOpHashes).toEqual([hash1]);
    expect(recordNonce(rebuilt)).toBe(BigInt(op1.nonce as Hex));

    // 元の op が mine される。EntryPoint は同じ nonce の 2 本目をもう受け付けない。
    world.mine(hash1);
    expect(() => world.accept(op2)).toThrow(/AA25/);

    // 確かめる → 作り直す前の op の receipt で確定する。
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.userOpHash).toBe(hash1);
    expect(world.mined).toHaveLength(1);
    expect(world.mined[0].hash).toBe(hash1);
    expect(result.current.isUnknown).toBe(false);
    expect(pendingKeys()).toHaveLength(0);
    // 3 回目の署名は無い。
    expect(fake.signUserOperation).toHaveBeenCalledTimes(2);
  });

  it.each<{ label: string; reply: BundlerHttpReply }>([
    { label: 'HTTP 500 + -32603', reply: { error: { code: -32603, message: 'internal error' }, status: 500 } },
    { label: 'HTTP 200 + -32603', reply: { error: { code: -32603, message: 'internal error' } } },
  ])('送り直しへの答えが応答不明 ($label) → 作り直さない (署名を求めない)・開いたまま', async ({ reply }) => {
    const fake = mountClients();
    loseRequest(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    replyOnce(fake, reply);
    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.prepareUserOperation).toHaveBeenCalledTimes(1);
    expect(result.current.isUnknown).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('作り直しより先に元の op が取り込まれていたら、作り直しは AA25 で落ち、元の op の receipt で確定する', async () => {
    const fake = mountClients();
    acceptThenLoseResponse(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    const hash1 = world.hashOf(sentOp(fake, 0));

    // 確かめる: nonce を読んだ直後に元の op が mine され、送り直しは AA25 (-32500・HTTP 200) で断られる (読みと送りの間の隙間)。
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      world.mine(hash1);
      return world.respond(params[0]);
    });
    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    // 作り直しの op (同じ nonce) も AA25 で断られた。確定は 1 本のまま、応答不明を保つ。
    expect(sentOp(fake, 2).nonce).toBe(sentOp(fake, 0).nonce);
    expect(world.mined).toHaveLength(1);
    expect(world.mempoolHashes()).toHaveLength(0);
    expect(result.current.isUnknown).toBe(true);

    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.userOpHash).toBe(hash1);
    expect(world.mined).toHaveLength(1);
    expect(pendingKeys()).toHaveLength(0);
  });

  it('応答不明の作り直しでウォレットの署名を断った → 応答不明のまま・記録は元の op のまま', async () => {
    const fake = mountClients();
    loseRequest(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    const before = storedRecord();

    // 送り直しを bundler が検証で拒否する (paymaster の期限切れ) → 作り直しの署名をお客様が断る。
    replyOnce(fake, { error: { code: -32500, message: 'AA32 paymaster expired or not due' } });
    fake.signUserOperation.mockRejectedValueOnce(new Error('User rejected the request.'));
    result.current.retryReceipt();
    await waitFor(() => expect(fake.signUserOperation).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.isUnknown).toBe(true);
    expect(result.current.error).toBeNull();
    expect(fake.bundlerSend).toHaveBeenCalledTimes(2);
    const after = storedRecord();
    expect(after?.userOpHash).toBe(before?.userOpHash);
    expect(after?.send?.signedUserOp).toEqual(before?.send?.signedUserOp);
    expect(after?.send?.priorUserOpHashes).toBeUndefined();
  });
});

describe('開いている intent の間は別の内容を受け付けず、成功の表示を確定した intent に結び付ける (MUST 2)', () => {
  it('10 USDC が応答不明の間に 20 USDC へ変えても、署名も送信もしない。確定は 10 USDC の intent で、画面の最後の送信 (20) とは別と分かる (Codex の再現)', async () => {
    const fake = mountClients();
    acceptThenReply(fake, { error: { code: -32603, message: 'internal error' }, status: 500 });
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    const hash1 = world.hashOf(sentOp(fake, 0));

    // 画面の金額を 20 USDC に変えて「支払う」(フォームは isUnknown の間は押させないが、hook の関所でも止める)。
    result.current.mutate(OTHER_PARAMS);
    await waitFor(() =>
      expect(result.current.variables?.merchantAmount).toBe(OTHER_PARAMS.merchantAmount),
    );
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.isUnknown).toBe(true);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    // 候補の hash は intent に結び付いたまま。
    expect(storedRecord()?.userOpHash).toBe(hash1);

    // 元の 10 USDC が mine される → 確かめる → 10 USDC の intent として確定。
    world.mine(hash1);
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.userOpHash).toBe(hash1);
    expect(result.current.variables?.merchantAmount).toBe(PARAMS.merchantAmount);
    // 画面から最後に送ったのは 20 USDC。この成功を画面の金額・明細で出さない (components/PaymentForm.tsx)。
    expect(result.current.settledOtherIntent).toBe(true);
    expect(result.current.settledSameContent).toBe(false);
    expect(world.mined).toHaveLength(1);
  });

  it('reload の後に確定した支払いは、この画面から送った支払いではない (settledOtherIntent)', async () => {
    const first = mountClients();
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    firstHook.unmount();

    const second = mountClients();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    acceptAndMine(second);
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));
    expect(restored.result.current.settledOtherIntent).toBe(true);
    expect(restored.result.current.settledSameContent).toBe(false);
  });
});

describe('期限: 黙って消さず、照合してから閉じる (c4・c5・MUST 3)', () => {
  it('受理後に応答を失い、op は mine された。7 日後に戻っても記録は消えず、新しい nonce の支払いを作らずに元の op で確定する (Codex の再現)', async () => {
    const first = mountClients();
    acceptThenLoseResponse(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    const hash1 = world.hashOf(sentOp(first, 0));
    firstHook.unmount();
    world.mine(hash1);
    ageStoredRecord();

    // 7 日後に戻る。直す前: 読み出しで記録を黙って消し、同じ支払いを新しい nonce で作れた (2 本とも成立)。
    const second = mountClients();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    expect(pendingKeys()).toHaveLength(1);
    expect(standardPaymentOpen(restored.result.current)).toBe(false);

    acceptAndMine(second);
    restored.result.current.mutate(PARAMS);
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));
    expect(restored.result.current.data?.userOpHash).toBe(hash1);
    expect(second.getNonce).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(world.mined).toHaveLength(1);
    expect(pendingKeys()).toHaveLength(0);
  });

  it('7 日を過ぎ、候補に receipt が無く EntryPoint の nonce も未使用 → 送り直さずに閉じる (画面は通常の入力に戻る)。その後の支払いは新しい nonce', async () => {
    const first = mountClients();
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    const firstNonce = sentOp(first, 0).nonce;
    firstHook.unmount();
    ageStoredRecord();

    const second = mountClients();
    const restored = render();
    // 期限を過ぎても、照合するまでは開いたまま。
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));

    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(false));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));

    // 7 日前の op は送り直していない (今送るとその時点で成立しうる)。署名も求めない。
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(second.readContract).toHaveBeenCalledTimes(1);
    expect(pendingKeys()).toHaveLength(0);
    // 閉じたことは失敗ではない (画面に error を出さない)。通常決済も開く。
    expect(restored.result.current.error).toBeNull();
    expect(restored.result.current.data).toBeUndefined();
    expect(standardPaymentOpen(restored.result.current)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith('pimlico.pending.expired-closed', expect.anything());

    acceptAndMine(second);
    restored.result.current.mutate(OTHER_PARAMS);
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));
    expect(second.getNonce).toHaveBeenCalledTimes(1);
    expect(sentOp(second, 0).nonce).not.toBe(firstNonce);
    expect(world.mined).toHaveLength(1);
  });

  it('期限の照合で閉じるときも、記録を消したと確かめられなければ開いたまま', async () => {
    const first = mountClients();
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    firstHook.unmount();
    ageStoredRecord();

    const second = mountClients();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    failStorage({ failReadBacks: 0, failRemove: 'noop' });
    restored.result.current.retryReceipt();
    await waitFor(() => expect(second.readContract).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));

    expect(restored.result.current.isUnknown).toBe(true);
    expect(standardPaymentOpen(restored.result.current)).toBe(false);
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith('pimlico.pending.expired-close-failed', expect.anything());
  });

  // 応答を失った op の nonce (key, seq) を別の op が使った状態の記録を作り、unmount する
  // (この支払いの hash には receipt が付かない = MetaMask の key 0 を別の支払いが使った等)。
  async function seedConsumedByOtherOp() {
    const first = mountClients();
    acceptThenLoseResponse(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    world.consumeNonceByOtherOp(BigInt(sentOp(first, 0).nonce as Hex));
    firstHook.unmount();
  }

  it('EntryPoint の nonce を別の op が使い、候補に receipt が無い (期限の前) → 成功とも不成立ともせず開いたまま (c5・MetaMask の key 0)', async () => {
    await seedConsumedByOtherOp();

    const second = mountClients();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    restored.result.current.retryReceipt();
    await waitFor(() => expect(second.waitForUserOperationReceipt).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));

    // 成功と表示しない・開けて新しい支払いを許さない・送らない・署名を求めない。
    expect(restored.result.current.data).toBeUndefined();
    expect(restored.result.current.isUnknown).toBe(true);
    expect(standardPaymentOpen(restored.result.current)).toBe(false);
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(1);

    restored.result.current.mutate(OTHER_PARAMS);
    await waitFor(() =>
      expect(restored.result.current.variables?.merchantAmount).toBe(OTHER_PARAMS.merchantAmount),
    );
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    expect(second.getNonce).not.toHaveBeenCalled();
    expect(restored.result.current.isUnknown).toBe(true);
    expect(world.mined).toHaveLength(0);
  });

  it('同じ状態 (c5) で 7 日を過ぎた → 送らずに閉じる (端末に永久に残る止めを作らない)。その後の支払いは新しい nonce', async () => {
    await seedConsumedByOtherOp();
    ageStoredRecord();

    const second = mountClients();
    const restored = render();
    // 期限を過ぎても、照合するまでは開いたまま。
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(false));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));

    // 成功とは表示しない (data なし・error も出さない)。送らない・署名を求めない。記録は消える。
    expect(restored.result.current.data).toBeUndefined();
    expect(restored.result.current.error).toBeNull();
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(second.waitForUserOperationReceipt).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
    expect(standardPaymentOpen(restored.result.current)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.pending.expired-closed',
      expect.objectContaining({ state: 'consumed' }),
    );

    acceptAndMine(second);
    restored.result.current.mutate(OTHER_PARAMS);
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));
    expect(second.getNonce).toHaveBeenCalledTimes(1);
    expect(world.mined).toHaveLength(1);
  });
});

// localStorage の失敗を作る spy。setItem の直後の getItem (persistPimlicoPending の読み戻し) を failReadBacks 回だけ
// 投げる。failRemove: 'throw' = 記録の removeItem が投げる・'noop' = 黙って何も消さない (消したと確かめないと分からない)。
// skipWrites: 記録の書き込みのうち最初の N 回は読み戻しを失敗させない (送り直しの前の書き込みを通し、作り直しの書き込みで
// 失敗させる等)。
function failStorage(options: {
  failReadBacks: number;
  failRemove?: 'throw' | 'noop';
  skipWrites?: number;
}) {
  const realGet = Storage.prototype.getItem;
  const realSet = Storage.prototype.setItem;
  const realRemove = Storage.prototype.removeItem;
  let budget = options.failReadBacks;
  let skip = options.skipWrites ?? 0;
  let readBackPending = false;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    realSet.call(this, key, value);
    const isPending = key.startsWith(PIMLICO_PENDING_KEY_PREFIX);
    if (isPending && skip > 0) {
      skip -= 1;
      return;
    }
    readBackPending = isPending && budget > 0;
  });
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    if (readBackPending) {
      readBackPending = false;
      budget -= 1;
      throw new DOMException('read failed', 'UnknownError');
    }
    return realGet.call(this, key);
  });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    if (options.failRemove && key.startsWith(PIMLICO_PENDING_KEY_PREFIX)) {
      if (options.failRemove === 'throw') {
        throw new DOMException('remove failed', 'UnknownError');
      }
      return;
    }
    realRemove.call(this, key);
  });
}

describe('保存できないときは送らない・送っていない op の記録を残したまま開けない (A-1・MUST 4)', () => {
  it('保存の書き込みが throw → 送信しない。gasless だけ止め (pendingStoreUnavailable)、応答不明にはしない', async () => {
    const fake = mountClients();
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.pendingStoreUnavailable).toBe(true));

    expect(setItem).toHaveBeenCalled();
    // 署名までは済んでいるが、op はどこにも送っていない。
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
    expect(fake.bundlerSend).not.toHaveBeenCalled();
    expect(world.mempoolHashes()).toHaveLength(0);
    // 送っていないので応答不明 (= 通常決済も止める) にはしない。通常の failure にも流さない (専用の文言)。
    expect(result.current.isUnknown).toBe(false);
    expect(result.current.error).toBeNull();
    expect(pendingKeys()).toHaveLength(0);
  });

  it('書き込みは通るが読み戻すと違う → 書いたかもしれない記録を消したと確かめて、送信しない', async () => {
    const fake = mountClients();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined);
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.pendingStoreUnavailable).toBe(true));

    expect(fake.bundlerSend).not.toHaveBeenCalled();
    expect(result.current.isUnknown).toBe(false);
    expect(pendingKeys()).toHaveLength(0);
  });

  it('書けて読み戻しが投げる → 書いた記録を消したと確かめてから「保存できません」。reload の後に署名済みの op が送られない (Codex の再現)', async () => {
    const first = mountClients();
    failStorage({ failReadBacks: 1 });
    const firstHook = render();

    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.pendingStoreUnavailable).toBe(true));

    expect(first.bundlerSend).not.toHaveBeenCalled();
    expect(firstHook.result.current.isUnknown).toBe(false);
    // 直す前: 署名済みの op の記録が storage に残り、画面は「保存できません」(= 通常決済は開く) だった。
    expect(pendingKeys()).toHaveLength(0);
    firstHook.unmount();
    vi.restoreAllMocks();

    // reload: 確かめる記録が無いので、何も送られない。
    const second = mountClients();
    const restored = render();
    expect(restored.result.current.isUnknown).toBe(false);
    restored.result.current.retryReceipt();
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(world.mempoolHashes()).toHaveLength(0);
  });

  it.each([
    { label: 'removeItem が投げる', failRemove: 'throw' as const },
    { label: 'removeItem が黙って消さない', failRemove: 'noop' as const },
  ])('書けて読み戻しが投げ、記録を消したと確かめられない ($label) → 送っていなくても開いたまま (応答不明・通常決済も止める)', async ({ failRemove }) => {
    const fake = mountClients();
    failStorage({ failReadBacks: 1, failRemove });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(fake.bundlerSend).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();
    expect(standardPaymentOpen(result.current)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith('pimlico.pending.persist-unverified', expect.anything());

    // 別の内容の支払いも作らない。
    result.current.mutate(OTHER_PARAMS);
    await waitFor(() =>
      expect(result.current.variables?.merchantAmount).toBe(OTHER_PARAMS.merchantAmount),
    );
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(fake.getNonce).toHaveBeenCalledTimes(1);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
  });

  it('応答不明の作り直しでも、保存できなければ送らない (元の記録のまま)', async () => {
    const fake = mountClients();
    loseRequest(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    const before = storedRecord();

    replyOnce(fake, { error: { code: -32500, message: 'AA32 paymaster expired or not due' } });
    // 送り直しの前の書き込み (送る時刻) は通し、その後 (作り直しの op の保存) は書けない。
    const realSet = Storage.prototype.setItem;
    let writes = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.startsWith(PIMLICO_PENDING_KEY_PREFIX) && ++writes > 1) {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      realSet.call(this, key, value);
    });
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.pendingStoreUnavailable).toBe(true));

    // 送り直し (2 回目) は断られ、作り直しの op は保存できないので送っていない。
    expect(fake.bundlerSend).toHaveBeenCalledTimes(2);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(2);
    expect(result.current.isUnknown).toBe(true);
    // storage は送り直した元の op の記録のまま (送り直した時刻と、送るたびに書く印 (rev) だけが送り直しのものに進む)。
    const after = storedRecord();
    expect({ ...after, updatedAt: 0, rev: '' }).toEqual({ ...before, updatedAt: 0, rev: '' });
    expect(after?.updatedAt).toBeGreaterThanOrEqual(before?.updatedAt ?? Infinity);
    expect(after?.rev).toMatch(/^[0-9a-f]{32}$/);
    expect(after?.rev).not.toBe(before?.rev);
  });

  it('応答不明の作り直しで読み戻しが投げる → 元の記録に書き戻したと確かめ、送らない (開いたまま)', async () => {
    const fake = mountClients();
    loseRequest(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    const before = storedRecord();

    replyOnce(fake, { error: { code: -32500, message: 'AA32 paymaster expired or not due' } });
    // 送り直しの前の書き込み (送る時刻) は通し、作り直しの op の書き込みの読み戻しを失敗させる。
    failStorage({ failReadBacks: 1, skipWrites: 1 });
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.pendingStoreUnavailable).toBe(true));

    expect(fake.bundlerSend).toHaveBeenCalledTimes(2);
    expect(fake.signUserOperation).toHaveBeenCalledTimes(2);
    expect(result.current.isUnknown).toBe(true);
    vi.restoreAllMocks();
    // 書き戻したのは送り直した元の op の記録 (送り直した時刻と、その送り直しの印 (rev) 入り)。作り直しの op は残っていない。
    const after = storedRecord();
    expect({ ...after, updatedAt: 0, rev: '' }).toEqual({ ...before, updatedAt: 0, rev: '' });
    expect(after?.updatedAt).toBeGreaterThanOrEqual(before?.updatedAt ?? Infinity);
    expect(after?.rev).toMatch(/^[0-9a-f]{32}$/);
    expect(after?.rev).not.toBe(before?.rev);
  });
});

describe('reload の後 (保存した記録だけ) (A-1)', () => {
  it('新しい支払いの入口は閉じ、確かめる入口だけが開く', async () => {
    const first = mountClients();
    acceptThenLoseResponse(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    const hash1 = world.hashOf(sentOp(first, 0));
    firstHook.unmount();

    // ページを読み直す: client・hook・QueryClient を作り直す。残るのは localStorage の記録と bundler の世界だけ。
    // reactStrictMode で mount → unmount → mount (effect の二重実行) を通しても同じ結果になること。
    const second = mountClients();
    const restored = renderHook(() => useBatchPayment(usdcDep), {
      wrapper: makeWrapper(),
      reactStrictMode: true,
    });
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    expect(restored.result.current.pendingUserOpHash).toBe(hash1);
    expect(restored.result.current.error).toBeNull();

    // 新しい支払い (別の内容) は通らない。
    restored.result.current.mutate(OTHER_PARAMS);
    await waitFor(() =>
      expect(restored.result.current.variables?.merchantAmount).toBe(
        OTHER_PARAMS.merchantAmount,
      ),
    );
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    expect(restored.result.current.isUnknown).toBe(true);
    expect(second.getNonce).not.toHaveBeenCalled();
    expect(second.prepareUserOperation).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(second.bundlerSend).not.toHaveBeenCalled();

    // 同じ内容でもう一度「支払う」を押しても、新しい op は作らない (確かめるだけ)。
    // bundler は op を持っているので、送り直しは「Already known」→ receipt を待つ → まだ無い → 応答不明のまま。
    restored.result.current.mutate(PARAMS);
    await waitFor(() => expect(second.bundlerSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    expect(sentOp(second, 0)).toEqual(sentOp(first, 0));
    expect(restored.result.current.isUnknown).toBe(true);
    expect(second.getNonce).not.toHaveBeenCalled();
    expect(second.prepareUserOperation).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(world.mempoolHashes()).toEqual([hash1]);

    // mine された後に確かめる → 確定。
    world.mine();
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));
    expect(restored.result.current.data?.userOpHash).toBe(hash1);
    expect(world.mined).toHaveLength(1);
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
  });

  it('保存の直後にページが落ちた (送信の結果を知らない pending の記録) も、応答不明として復元する', async () => {
    const first = mountClients();
    // 送信が返らないまま (ページが落ちる)。
    first.bundlerSend.mockImplementationOnce(() => new Promise<BundlerHttpReply>(() => undefined));
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(first.bundlerSend).toHaveBeenCalledTimes(1));
    expect(storedRecord()?.status).toBe('pending');
    firstHook.unmount();

    const second = mountClients();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));

    // 確かめる → 届いていなかったので、保存した op をそのまま送る → mine → 確定。署名は要らない。
    acceptAndMine(second);
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));
    expect(sentOp(second, 0)).toEqual(sentOp(first, 0));
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(world.mined).toHaveLength(1);
  });

  it('送信の控えが無い古い記録も読める: 今までどおり hash の receipt の照会だけを行う', async () => {
    const legacyHash = `0x${'c'.repeat(64)}` as Hex;
    // この欄を足す前の版が書いた記録 (send が無い)。fingerprint は確かめる経路に入れるため、今の版で作る。
    const seed = mountClients();
    acceptThenLoseResponse(seed);
    const seedHook = render();
    seedHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(seedHook.result.current.isUnknown).toBe(true));
    seedHook.unmount();
    const key = pendingKeys()[0];
    const { send: _send, ...legacy } = JSON.parse(
      window.localStorage.getItem(key) ?? '{}',
    ) as Record<string, unknown>;
    window.localStorage.setItem(
      key,
      JSON.stringify({ ...legacy, status: 'pending', userOpHash: legacyHash }),
    );

    const fake = mountClients();
    const waitForReceipt = vi.mocked(fake.waitForUserOperationReceipt);
    waitForReceipt.mockResolvedValueOnce({
      success: true,
      actualGasCost: 5n,
      receipt: { transactionHash: `0x${'d'.repeat(64)}` as Hex, blockNumber: 9n },
    });
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    expect(restored.result.current.pendingUserOpHash).toBe(legacyHash);

    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));

    expect(waitForReceipt).toHaveBeenCalledWith({ hash: legacyHash });
    expect(restored.result.current.data?.userOpHash).toBe(legacyHash);
    // 送り直し・nonce の読み取り・1 回ずつの receipt の照会はしない (控えが無いので、できない)。
    expect(fake.bundlerSend).not.toHaveBeenCalled();
    expect(fake.readContract).not.toHaveBeenCalled();
    expect(fake.getUserOperationReceipt).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
  });
});

describe('復元した記録の中の関係を確かめる (SHOULD)', () => {
  // 応答不明の記録を作って unmount する (送信は届いていない = 送り直せば成立しうる op)。
  async function seedUnknownRecord() {
    const first = mountClients({ customer: CUSTOMER_A });
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    firstHook.unmount();
    return first;
  }

  // nonceRead: 'saved' = EntryPoint の nonce を記録の EntryPoint・sender で読む (照合は今の account に依存しない・Codex 第 2 回
  // MUST 3)。'none' = 記録の中が食い違うので読まない (読んでも署名済みの op の照合にならない)。
  async function expectReceiptOnly(second: Fake, nonceRead: 'saved' | 'none') {
    const saved = storedRecord();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    restored.result.current.retryReceipt();
    await waitFor(() => expect(second.waitForUserOperationReceipt).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    // 送り直しも作り直しもしない。開いたまま。
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(restored.result.current.isUnknown).toBe(true);
    expect(standardPaymentOpen(restored.result.current)).toBe(false);
    if (nonceRead === 'none') {
      expect(second.readContract).not.toHaveBeenCalled();
    } else {
      expect(second.readContract).toHaveBeenCalledTimes(1);
      expect(second.readContract.mock.calls[0][0]).toMatchObject({
        address: saved?.send?.entryPoint,
        functionName: 'getNonce',
        args: [saved?.send?.sender, BigInt(saved?.send?.nonceKey ?? -1)],
      });
    }
  }

  it('記録の EntryPoint が今の account と違う → 同じ nonce が効かないので送らない (receipt を待つだけ)', async () => {
    await seedUnknownRecord();
    rewriteStoredRecord((record) => ({
      ...record,
      send: record.send && { ...record.send, entryPoint: entryPoint07Address },
    }));
    await expectReceiptOnly(mountClients({ customer: CUSTOMER_A }), 'saved');
  });

  it('今の client の account (sender) が記録と違う (同じ接続先のまま account の中身が変わった) → 送らない', async () => {
    await seedUnknownRecord();
    await expectReceiptOnly(mountClients({ customer: CUSTOMER_A, sender: OTHER_SENDER }), 'saved');
  });

  it('署名済みの op の nonce が記録の nonce と違う (記録の中が食い違う) → 送り直さない・作り直さない', async () => {
    await seedUnknownRecord();
    rewriteStoredRecord((record) => ({
      ...record,
      send: record.send && {
        ...record.send,
        nonceSeq: (BigInt(record.send.nonceSeq) + 1n).toString(),
      },
    }));
    await expectReceiptOnly(mountClients({ customer: CUSTOMER_A }), 'none');
  });

  it('署名済みの op の sender が記録の sender と違う → 送り直さない・作り直さない', async () => {
    await seedUnknownRecord();
    rewriteStoredRecord((record) => ({
      ...record,
      send: record.send && {
        ...record.send,
        signedUserOp: { ...record.send.signedUserOp, sender: OTHER_SENDER },
      },
    }));
    await expectReceiptOnly(mountClients({ customer: CUSTOMER_A }), 'none');
  });

  it('接続先を別の account に切り替えると、その account の支払いは別の範囲 (前の account の記録は残り、戻ると開いたまま)', async () => {
    const fake = mountClients({ customer: CUSTOMER_A });
    acceptThenLoseResponse(fake);
    const hook = render();
    hook.result.current.mutate(PARAMS);
    await waitFor(() => expect(hook.result.current.isUnknown).toBe(true));

    mockHook(useAccount, { chainId: baseSepolia.id, address: CUSTOMER_B });
    hook.rerender();
    await waitFor(() => expect(hook.result.current.isUnknown).toBe(false));
    acceptAndMine(fake);
    hook.result.current.mutate(OTHER_PARAMS);
    await waitFor(() => expect(hook.result.current.isSuccess).toBe(true));
    expect(fake.getNonce).toHaveBeenCalledTimes(2);
    // A の記録はそのまま。
    expect(pendingKeys()).toHaveLength(1);
    expect(pendingKeys()[0]).toContain(CUSTOMER_A.toLowerCase());

    mockHook(useAccount, { chainId: baseSepolia.id, address: CUSTOMER_A });
    hook.rerender();
    await waitFor(() => expect(hook.result.current.isUnknown).toBe(true));
    expect(standardPaymentOpen(hook.result.current)).toBe(false);
  });
});

describe('送信を分ける部品の遅延読み込み (bundle の予算)', () => {
  // intent の関所 lib/smartAccount/pimlicoIntent.ts (送信の部品 pimlicoSend.ts を読む) は、Pimlico の経路で使うときに
  // hook が dynamic import する。読み込みの失敗を作る。
  function failPimlicoSendImport() {
    vi.doMock('@/lib/smartAccount/pimlicoIntent', () => {
      throw new Error('chunk load failed');
    });
  }
  afterEach(() => {
    vi.doUnmock('@/lib/smartAccount/pimlicoIntent');
  });

  it('順番は nonce → 準備 → 署名 → 保存 → 送信 のまま (読み込みは nonce の前)', async () => {
    const fake = mountClients();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    acceptAndMine(fake);
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const firstPersist = setItem.mock.calls.findIndex(([key]) =>
      String(key).startsWith(PIMLICO_PENDING_KEY_PREFIX),
    );
    const order = [
      fake.getNonce.mock.invocationCallOrder[0],
      fake.prepareUserOperation.mock.invocationCallOrder[0],
      fake.signUserOperation.mock.invocationCallOrder[0],
      setItem.mock.invocationCallOrder[firstPersist],
      fake.bundlerSend.mock.invocationCallOrder[0],
    ];
    expect(order.every((n) => n !== undefined)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('新しい支払いで読み込みに失敗 → 今までどおりの error (応答不明にしない)。nonce・署名・保存・送信はどれもしない', async () => {
    const fake = mountClients();
    const { result } = render();
    failPimlicoSendImport();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isError).toBe(true));

    // 読み込みの error がそのまま届く (vitest は mock の factory が投げた error を「mock の読み込みに失敗した」で包む)。
    expect(result.current.error?.message).toMatch(/error when mocking a module/);
    expect(result.current.error?.name).not.toBe('PimlicoResponseUnknownError');
    expect(result.current.isUnknown).toBe(false);
    expect(result.current.pendingStoreUnavailable).toBe(false);
    expect(standardPaymentOpen(result.current)).toBe(true);
    expect(fake.getNonce).not.toHaveBeenCalled();
    expect(fake.prepareUserOperation).not.toHaveBeenCalled();
    expect(fake.signUserOperation).not.toHaveBeenCalled();
    expect(fake.bundlerSend).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
  });

  it('開いている intent があるときに読み込みに失敗 → 開いたまま (memory に無く storage から読んだ記録も先にラッチする)', async () => {
    const first = mountClients();
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    firstHook.unmount();

    // mount の時の読み出しだけ失敗させる (memory に記録が無いまま、次の送信で storage から読む)。
    const second = mountClients();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new DOMException('read failed', 'UnknownError');
    });
    const restored = render();
    expect(restored.result.current.isUnknown).toBe(false);
    failPimlicoSendImport();

    // 同じ内容 (記録の calls と同じ) で押す: 内容の照合を通り、部品の読み込みまで進む。
    restored.result.current.mutate(PARAMS);
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));

    // 読み込みの失敗で終わった (照合も送信もしていない) が、画面には出さず開いたまま。
    expect(restored.result.current.isError).toBe(true);
    expect(restored.result.current.error).toBeNull();
    expect(standardPaymentOpen(restored.result.current)).toBe(false);
    expect(second.getNonce).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(second.getUserOperationReceipt).not.toHaveBeenCalled();
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(1);
  });
});

describe('hash の扱いと、分けない client (A-1)', () => {
  it('bundler の返した hash が計算と違う → 返った hash を正として記録を直し、warn を残す', async () => {
    const fake = mountClients();
    const returned = `0x${'e'.repeat(64)}` as Hex;
    let createdAt: number | undefined;
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
      createdAt = storedRecord()?.createdAt;
      world.accept(params[0]);
      return { result: returned };
    });
    const waitForReceipt = vi.mocked(fake.waitForUserOperationReceipt);
    waitForReceipt.mockRejectedValueOnce(new Error('UserOperationReceiptTimeoutError'));
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    const computed = world.hashOf(sentOp(fake, 0));
    expect(computed).not.toBe(returned);
    expect(logger.warn).toHaveBeenCalledWith('pimlico.send.hash-mismatch', {
      computed,
      returned,
    });
    expect(waitForReceipt).toHaveBeenCalledWith({ hash: returned });
    expect(result.current.pendingUserOpHash).toBe(returned);
    expect(storedRecord()?.userOpHash).toBe(returned);
    // 作られた時刻もそのまま (別の請求の記録かを見分けるのに使う)。
    expect(createdAt).toEqual(expect.any(Number));
    expect(storedRecord()?.createdAt).toBe(createdAt);
    // nonce と署名済みの op はそのまま (安全の根拠は nonce)。
    expect(recordNonce(storedRecord())).toBe(BigInt(sentOp(fake, 0).nonce as Hex));
  });

  it('MAv2 (aa-sdk の facade) は今までどおり sendUserOperation を呼ぶ: 分けない・送信の控えを書かない', async () => {
    const hash = `0x${'a'.repeat(64)}` as Hex;
    const sendUserOperation = vi.fn(async (_parameters: { calls: unknown[] }) => hash);
    const waitForUserOperationReceipt = vi
      .fn()
      .mockRejectedValueOnce(new Error('UserOperationReceiptTimeoutError'));
    const getUserOperationGasPrice = vi.fn(async () => {
      const tier = { maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 1n };
      return { slow: tier, standard: tier, fast: tier };
    });
    // lib/smartAccount/mav2.ts が返す形: smartAccountClient は { sendUserOperation } だけ。
    mockHook(useSmartAccount, {
      data: {
        provider: 'pimlico',
        entryPointVersion: '0.7',
        smartAccountClient: { sendUserOperation },
        pimlicoClient: { waitForUserOperationReceipt, getUserOperationGasPrice },
        paymasterMode: 'sponsorship',
      },
      isLoading: false,
      error: null,
    } as never);
    mockHook(useAccount, { chainId: baseSepolia.id });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    expect(sendUserOperation).toHaveBeenCalledTimes(1);
    expect(sendUserOperation.mock.calls[0][0].calls).toHaveLength(1);
    // 今までどおり hash が返った後に記録する。送信の控え (nonce・署名済みの op) は無い。
    const record = storedRecord();
    expect(record).toMatchObject({ status: 'unknown', userOpHash: hash });
    expect(record?.send).toBeUndefined();
  });

  it('MAv2 (facade) の sendUserOperation が throw したときの扱いも今までのまま (通常の error・記録なし)', async () => {
    const sendUserOperation = vi.fn(async () => {
      throw bundlerTimeout();
    });
    const getUserOperationGasPrice = vi.fn(async () => {
      const tier = { maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 1n };
      return { slow: tier, standard: tier, fast: tier };
    });
    mockHook(useSmartAccount, {
      data: {
        provider: 'pimlico',
        entryPointVersion: '0.7',
        smartAccountClient: { sendUserOperation },
        pimlicoClient: { waitForUserOperationReceipt: vi.fn(), getUserOperationGasPrice },
        paymasterMode: 'sponsorship',
      },
      isLoading: false,
      error: null,
    } as never);
    mockHook(useAccount, { chainId: baseSepolia.id });
    const { result } = render();

    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isError).toBe(true));

    // この PR は MAv2 の送信を変えない (分けられない)。本番では JPYC は relay・USDC は MAv2 非対応で、ここに来ない。
    expect(result.current.isUnknown).toBe(false);
    expect(pendingKeys()).toHaveLength(0);
  });
});

// ---- Codex 第 2 回レビュー (REQUEST CHANGES) の 3 件 ----------------------------------------------------------------

// 1 回目の書き込みは通り、その読み戻しが投げる。片付け (removeItem) は通り、消えたかの確かめ (getItem) が投げる。
// その後の書き込みはずっと投げる (Codex 第 2 回 MUST 1 の再現の storage)。
function failStorageAfterPartialCleanup() {
  const realGet = Storage.prototype.getItem;
  const realSet = Storage.prototype.setItem;
  const realRemove = Storage.prototype.removeItem;
  let writes = 0;
  let failNextGet = false;
  const isPending = (key: string) => key.startsWith(PIMLICO_PENDING_KEY_PREFIX);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (!isPending(key)) return realSet.call(this, key, value);
    writes += 1;
    if (writes > 1) throw new DOMException('quota', 'QuotaExceededError');
    realSet.call(this, key, value);
    failNextGet = true;
  });
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    if (failNextGet && isPending(key)) {
      failNextGet = false;
      throw new DOMException('read failed', 'UnknownError');
    }
    return realGet.call(this, key);
  });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    realRemove.call(this, key);
    if (isPending(key)) failNextGet = true;
  });
}

describe('送る前に保存を確かめる: memory にだけ残った署名済みの op は送らない (Codex 第 2 回 MUST 1)', () => {
  it('保存の読み戻しが投げ、片付けの確かめも投げ、その後は書けない → 「同じ送信内容を再確認」で送らない。reload の後の支払いと合わせて、EntryPoint が実行する支払いは 1 本だけ (Codex の再現)', async () => {
    const first = mountClients();
    failStorageAfterPartialCleanup();
    const hook = render();

    hook.result.current.mutate(PARAMS);
    await waitFor(() => expect(hook.result.current.isUnknown).toBe(true));
    await waitFor(() => expect(hook.result.current.isPending).toBe(false));
    // 送っていない。storage には残っていない (片付けは効いたが、確かめられなかった)。memory のラッチだけが残る。
    expect(first.bundlerSend).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
    expect(standardPaymentOpen(hook.result.current)).toBe(false);

    // 「同じ送信内容を再確認」: 照合 (receipt・nonce) は読むが、送る前に保存を確かめられないので送らない。
    // 送っていれば、bundler は受理して応答だけ失われる (直す前はこの op が mempool に入っていた)。
    acceptThenLoseResponse(first);
    hook.result.current.retryReceipt();
    await waitFor(() => expect(first.readContract).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.isPending).toBe(false));
    expect(first.bundlerSend).not.toHaveBeenCalled();
    expect(world.mempoolHashes()).toHaveLength(0);
    expect(hook.result.current.isUnknown).toBe(true);
    expect(hook.result.current.pendingStoreUnavailable).toBe(true);
    expect(hook.result.current.error).toBeNull();
    expect(standardPaymentOpen(hook.result.current)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith('pimlico.send.not-stored', expect.anything());
    hook.unmount();
    vi.restoreAllMocks();

    // reload: 記録は無いので、新しい支払い (別の nonce) が通る。
    const second = mountClients();
    const restored = render();
    expect(restored.result.current.isUnknown).toBe(false);
    acceptAndMine(second);
    restored.result.current.mutate(PARAMS);
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));

    // bundler に残っている op があれば、それも mine される (直す前: 1 本目の 10 USDC も成立して 2 本)。
    for (const hash of world.mempoolHashes()) world.mine(hash);
    expect(world.mined).toHaveLength(1);
  });

  it('送り直しの前に、送る時刻を入れた記録を必ず書いて読み戻してから送る (同じ op の記録が storage にあっても書く)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(T0);
      const fake = mountClients();
      loseRequest(fake);
      const { result } = render();
      result.current.mutate(PARAMS);
      await waitFor(() => expect(result.current.isUnknown).toBe(true));
      expect(storedRecord()?.updatedAt).toBe(T0);

      vi.setSystemTime(T0 + 60 * 60 * 1000);
      let atSend: StoredRecord | null = null;
      fake.bundlerSend.mockImplementationOnce(async ({ params }) => {
        atSend = storedRecord();
        const hash = world.accept(params[0]);
        world.mine(hash);
        return { result: hash };
      });
      result.current.retryReceipt();
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      const saved = atSend as StoredRecord | null;
      expect(saved?.updatedAt).toBe(T0 + 60 * 60 * 1000);
      expect(saved?.send?.signedUserOp).toEqual(sentOp(fake, 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it('memory にだけある記録でも、書けるようになっていれば書いて読み戻してから送る (reload の後も同じ op を確かめられる)', async () => {
    const fake = mountClients();
    failStorageAfterPartialCleanup();
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(pendingKeys()).toHaveLength(0);
    vi.restoreAllMocks();

    loseRequest(fake);
    result.current.retryReceipt();
    await waitFor(() => expect(fake.bundlerSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.isPending).toBe(false));
    // 送る前に保存した記録 = 送った op。
    expect(storedRecord()?.send?.signedUserOp).toEqual(sentOp(fake, 0));
    expect(result.current.pendingStoreUnavailable).toBe(false);
    expect(result.current.isUnknown).toBe(true);
  });
});

describe('別の intent の確定は、その intent 自体の受取先・金額だけで記録する (Codex 第 2 回 MUST 2)', () => {
  it('reload の後に確定した intent は recoveredIntent に保存した params を返す (今の画面の店・注文と組み合わせる材料を出さない)', async () => {
    const first = mountClients();
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    firstHook.unmount();

    const second = mountClients();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    acceptAndMine(second);
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));

    expect(usdcDep.chainId).toBe(baseSepolia.id);
    expect(restored.result.current.settledOtherIntent).toBe(true);
    expect(restored.result.current.recoveredIntent).toEqual(PARAMS);
  });

  it('画面から送った支払いの確定では recoveredIntent は無い', async () => {
    const fake = mountClients();
    acceptAndMine(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.settledOtherIntent).toBe(false);
    expect(result.current.recoveredIntent).toBeNull();
  });

  it('記録の chain が今の画面の deployment と違う → 帰属を確かめられないので recoveredIntent は null (履歴・控えを書かない)', async () => {
    const first = mountClients();
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    firstHook.unmount();

    // 同じ token の address を別の chain に持つ画面 (JPYC は chain をまたいで同じ address)。ウォレットは記録の chain のまま。
    const otherChainDep = { ...usdcDep, chainId: 11_155_111 };
    const second = mountClients();
    const restored = renderHook(() => useBatchPayment(otherChainDep), { wrapper: makeWrapper() });
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    acceptAndMine(second);
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));

    expect(restored.result.current.settledOtherIntent).toBe(true);
    expect(restored.result.current.recoveredIntent).toBeNull();
  });
});

describe('照合 (読むだけ) は今の account で送れるかに依存しない (Codex 第 2 回 MUST 3)', () => {
  // 委任を外した (pristine に戻した): useSmartAccount は client を作らない (pristine を弾く)。
  function revokeDelegation() {
    mockHook(useSmartAccount, { data: undefined, isLoading: false, error: new Error('pristine') });
    mockHook(useAccount, { chainId: baseSepolia.id });
  }

  // 応答不明の記録を作って unmount する。delivered = bundler に届いて mempool にある (mine は test が決める)。
  async function seedOpenIntent(delivered: boolean) {
    const first = mountClients();
    if (delivered) acceptThenLoseResponse(first);
    else loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    const hash = (storedRecord() as StoredRecord).userOpHash;
    firstHook.unmount();
    return hash;
  }

  async function renderRestored() {
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    expect(standardPaymentOpen(restored.result.current)).toBe(false);
    return restored;
  }

  it('委任を外した後、7 日を過ぎた記録: receipt も nonce の使用も無い → 照合で閉じ、通常決済が開く (Codex の再現)', async () => {
    const hash = await seedOpenIntent(false);
    ageStoredRecord();
    revokeDelegation();
    const lookups = routePimlicoReceiptApi(world);
    const pub = fakePublicClient(world);
    vi.mocked(usePublicClient).mockReturnValue(pub.client as never);

    const restored = await renderRestored();
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(false));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));

    expect(lookups).toHaveBeenCalledWith(hash);
    expect(pub.readContract).toHaveBeenCalledTimes(1);
    expect(pub.readContract.mock.calls[0][0]).toMatchObject({
      address: world.entryPoint,
      functionName: 'getNonce',
    });
    expect(pendingKeys()).toHaveLength(0);
    expect(restored.result.current.error).toBeNull();
    expect(standardPaymentOpen(restored.result.current)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'pimlico.pending.expired-closed',
      expect.objectContaining({ state: 'open' }),
    );
  });

  it('送れる account があっても、結果を確かめるだけの押下 (recoverOnly) は照合だけで、送り直しも署名もしない', async () => {
    const hash = await seedOpenIntent(false);
    const before = storedRecord();
    const fake = mountClients();
    const lookups = routePimlicoReceiptApi(world);
    const pub = fakePublicClient(world);
    vi.mocked(usePublicClient).mockReturnValue(pub.client as never);

    const restored = await renderRestored();
    restored.result.current.mutate({ ...PARAMS, recoverOnly: true });
    await waitFor(() => expect(pub.readContract).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));

    expect(lookups).toHaveBeenCalledWith(hash);
    expect(fake.bundlerSend).not.toHaveBeenCalled();
    expect(fake.signUserOperation).not.toHaveBeenCalled();
    expect(restored.result.current.isUnknown).toBe(true);
    expect(storedRecord()?.send).toEqual(before?.send);
  });

  it('委任を外した後でも、op が取り込まれていれば receipt で確定する (期限の前)', async () => {
    const hash = await seedOpenIntent(true);
    world.mine(hash);
    revokeDelegation();
    routePimlicoReceiptApi(world);
    vi.mocked(usePublicClient).mockReturnValue(fakePublicClient(world).client as never);

    const restored = await renderRestored();
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isSuccess).toBe(true));

    expect(restored.result.current.data).toMatchObject({ userOpHash: hash, success: true });
    expect(restored.result.current.isUnknown).toBe(false);
    expect(pendingKeys()).toHaveLength(0);
    expect(world.mined).toHaveLength(1);
  });

  it('委任を外した後、期限の前で receipt も無い → 送らずに開いたまま。照合は記録を書き換えない (期限を延ばさない) ので、7 日を過ぎた後の照合で閉じる', async () => {
    await seedOpenIntent(false);
    const before = window.localStorage.getItem(pendingKeys()[0]);
    revokeDelegation();
    routePimlicoReceiptApi(world);
    vi.mocked(usePublicClient).mockReturnValue(fakePublicClient(world).client as never);

    const restored = await renderRestored();
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    await waitFor(() => expect(logger.warn).toHaveBeenCalledWith('pimlico.verify.send-unavailable', expect.anything()));
    expect(restored.result.current.isUnknown).toBe(true);
    expect(standardPaymentOpen(restored.result.current)).toBe(false);
    expect(window.localStorage.getItem(pendingKeys()[0])).toBe(before);
    expect(world.mempoolHashes()).toHaveLength(0);
    restored.unmount();

    // 7 日後に戻る (記録の時刻は最後に送った時のまま)。
    ageStoredRecord();
    const later = await renderRestored();
    later.result.current.retryReceipt();
    await waitFor(() => expect(later.result.current.isUnknown).toBe(false));
    expect(pendingKeys()).toHaveLength(0);
    expect(standardPaymentOpen(later.result.current)).toBe(true);
  });

  it('照合に要る chain の client が読めない (wagmi の public client が無い・別の chain) → 7 日を過ぎていても開いたまま。読めるようになったら閉じる', async () => {
    await seedOpenIntent(false);
    ageStoredRecord();
    revokeDelegation();
    routePimlicoReceiptApi(world);
    vi.mocked(usePublicClient).mockReturnValue(fakePublicClient(world, 1).client as never);

    const restored = await renderRestored();
    restored.result.current.retryReceipt();
    await waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith('pimlico.verify.probe-failed', expect.anything()),
    );
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    expect(restored.result.current.isUnknown).toBe(true);
    expect(pendingKeys()).toHaveLength(1);
    expect(standardPaymentOpen(restored.result.current)).toBe(false);

    vi.mocked(usePublicClient).mockReturnValue(fakePublicClient(world).client as never);
    restored.rerender();
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(false));
    expect(pendingKeys()).toHaveLength(0);
  });

  it('今の account の EntryPoint が記録と違う (委任先を変えた) → 送らないが、7 日を過ぎていれば記録の EntryPoint の nonce を読んで閉じる (Codex の再現)', async () => {
    await seedOpenIntent(false);
    ageStoredRecord();
    // 記録はそのまま。今の account の EntryPoint だけが変わった (委任先を EntryPoint 0.7 の account へ変えた)。
    const second = mountClients({ entryPoint: entryPoint07Address });

    const restored = await renderRestored();
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(false));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));

    // 読むのは記録の EntryPoint (今の account の EntryPoint ではない)。
    expect(second.readContract.mock.calls[0][0]).toMatchObject({ address: world.entryPoint });
    expect(second.bundlerSend).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(second.waitForUserOperationReceipt).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
    expect(standardPaymentOpen(restored.result.current)).toBe(true);
  });

  it('Circle の経路に切り替わった後も、7 日を過ぎた Pimlico の記録を照合で閉じる (送らない)', async () => {
    await seedOpenIntent(false);
    ageStoredRecord();
    mockHook(useSmartAccount, {
      data: { provider: 'circle' },
      isLoading: false,
      error: null,
    } as never);
    mockHook(useAccount, { chainId: baseSepolia.id });
    routePimlicoReceiptApi(world);
    vi.mocked(usePublicClient).mockReturnValue(fakePublicClient(world).client as never);

    const restored = await renderRestored();
    restored.result.current.retryReceipt();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(false));
    expect(pendingKeys()).toHaveLength(0);
    expect(world.mempoolHashes()).toHaveLength(0);
  });
});

describe('期限の基準 = 最後に bundler へ渡した時刻を、送る前に保存する (Codex 第 3 回 MUST)', () => {
  // 時刻は Date だけを fake timers で動かす (setTimeout 等は実物のまま・waitFor が動く)。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // reload の後に確かめ、同じ内容でもう一度押してから、bundler に残っている op を全部 mine する。
  // EntryPoint が実行した 10 USDC の支払いの本数を返す (直す前: 期限で閉じて新しい nonce の支払いを作り、2 本)。
  async function reloadCheckAndCountExecuted() {
    const second = mountClients();
    const restored = render();
    await waitFor(() => expect(restored.result.current.isUnknown).toBe(true));
    restored.result.current.retryReceipt();
    await waitFor(() => expect(second.getUserOperationReceipt).toHaveBeenCalled());
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    restored.result.current.mutate(PARAMS);
    await waitFor(() => expect(restored.result.current.variables).toBe(PARAMS));
    await waitFor(() => expect(restored.result.current.isPending).toBe(false));
    for (const hash of world.mempoolHashes()) world.mine(hash);
    return { second, restored };
  }

  it('期限の 1 分前に送り直し、受理されたが応答を失い、その後の書き込みも失敗 → 2 分後に reload して確かめても期限で閉じない。EntryPoint の実行は 1 本 (再現 1)', async () => {
    const first = mountClients();
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));
    expect(world.mempoolHashes()).toHaveLength(0);

    // 期限の 1 分前に「確かめる」: 送り直しを bundler が受理するが応答を失い、その後の記録の書き込みは失敗する。
    const resentAt = T0 + SEVEN_DAYS - 60_000;
    vi.setSystemTime(resentAt);
    const realSet = Storage.prototype.setItem;
    let failWrites = false;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (failWrites && key.startsWith(PIMLICO_PENDING_KEY_PREFIX)) {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      realSet.call(this, key, value);
    });
    first.bundlerSend.mockImplementationOnce(async ({ params }) => {
      world.accept(params[0]);
      failWrites = true;
      throw lostResponse();
    });
    firstHook.result.current.retryReceipt();
    await waitFor(() => expect(first.bundlerSend).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(firstHook.result.current.isPending).toBe(false));
    expect(world.mempoolHashes()).toHaveLength(1);
    firstHook.unmount();
    vi.restoreAllMocks();

    // 送り直しの 2 分後に reload して確かめる: receipt はまだ無く、nonce も未使用。
    vi.setSystemTime(resentAt + 2 * 60_000);
    const { second, restored } = await reloadCheckAndCountExecuted();

    expect(world.mined).toHaveLength(1);
    expect(second.getNonce).not.toHaveBeenCalled();
    expect(second.signUserOperation).not.toHaveBeenCalled();
    expect(restored.result.current.isUnknown).toBe(true);
    expect(standardPaymentOpen(restored.result.current)).toBe(false);
    // 期限の基準は最後に bundler へ渡した時刻 (reload の後の送り直し・送る前に保存した)。
    expect(storedRecord()?.updatedAt).toBe(resentAt + 2 * 60_000);
  });

  it('書き込みの失敗が無くても、送り直しの receipt 待ちの間に reload すると、送った時刻で数える (早く閉じない)。EntryPoint の実行は 1 本 (再現 2)', async () => {
    const first = mountClients();
    loseRequest(first);
    const firstHook = render();
    firstHook.result.current.mutate(PARAMS);
    await waitFor(() => expect(firstHook.result.current.isUnknown).toBe(true));

    // 期限の 1 分前に送り直す。bundler は受理し、receipt 待ちが返らないうちにページを読み直す。
    const resentAt = T0 + SEVEN_DAYS - 60_000;
    vi.setSystemTime(resentAt);
    vi.mocked(first.waitForUserOperationReceipt).mockImplementationOnce(
      () => new Promise<never>(() => undefined),
    );
    firstHook.result.current.retryReceipt();
    await waitFor(() => expect(first.waitForUserOperationReceipt).toHaveBeenCalledTimes(1));
    expect(world.mempoolHashes()).toHaveLength(1);
    const savedAtResend = storedRecord()?.updatedAt;
    firstHook.unmount();

    vi.setSystemTime(resentAt + 2 * 60_000);
    const { second, restored } = await reloadCheckAndCountExecuted();

    expect(world.mined).toHaveLength(1);
    expect(second.getNonce).not.toHaveBeenCalled();
    expect(restored.result.current.isUnknown).toBe(true);
    // 送り直しの時刻は、receipt 待ちの間 (送った後の更新の前) にもう保存されていた。
    expect(savedAtResend).toBe(resentAt);
  });

  it('送った後の receipt 待ちが失敗しても (応答不明の記録を書いても)、期限の基準の時刻は送った時のまま', async () => {
    const fake = mountClients();
    // 受理された後の receipt 待ちが 3 分かかって失敗する。
    vi.mocked(fake.waitForUserOperationReceipt).mockImplementationOnce(async ({ hash }) => {
      vi.setSystemTime(T0 + 3 * 60_000);
      throw new WaitForUserOperationReceiptTimeoutError({ hash });
    });
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    expect(storedRecord()).toMatchObject({ status: 'unknown', updatedAt: T0 });
  });

  it('送る時刻を保存できなければ送らない (開いたまま・時刻は前に送った時のまま)', async () => {
    const fake = mountClients();
    loseRequest(fake);
    const { result } = render();
    result.current.mutate(PARAMS);
    await waitFor(() => expect(result.current.isUnknown).toBe(true));

    vi.setSystemTime(T0 + 60_000);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    result.current.retryReceipt();
    await waitFor(() => expect(result.current.pendingStoreUnavailable).toBe(true));
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(fake.bundlerSend).toHaveBeenCalledTimes(1);
    expect(result.current.isUnknown).toBe(true);
    expect(standardPaymentOpen(result.current)).toBe(false);
    vi.restoreAllMocks();
    expect(storedRecord()?.updatedAt).toBe(T0);
  });
});
