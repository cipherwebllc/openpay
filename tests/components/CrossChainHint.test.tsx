import { gatewayAttestation } from '../fixtures/gateway';
import { env } from '@/lib/env';
// CrossChainHint integration test — useCrossChainPayment hook の実コードを
// 走らせ、wagmi (useAccount / useWalletClient / usePublicClient / useSwitchChain) と
// グローバル fetch のみ boundary mock。balance.ts / router.ts / execute.ts /
// gateway.ts / cctp.ts は実コード経由で実行される。
//
// 検証する flow:
//   - amount=0 / token!=usdc / enabled=false → render nothing
//   - balance fetching → loading パネル
//   - decision='direct' → 何も出さない (既存 UI に委譲)
//   - decision='onramp' → 何も出さない (OnrampCta に委譲)
//   - decision='gateway' or 'cctp-v2' → 代替経路 hint + Pay button
//   - Pay button click → execute → success panel + paymentLog POST
//   - execute 失敗 → error 表示
//   - balance query 失敗 → Sentry warn
//
// React Query は test 毎に新 QueryClient を作って cache 汚染を防ぐ。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { encodeAbiParameters, pad, type Address, type Hex } from 'viem';
import type { ReactNode } from 'react';

vi.mock('wagmi', () => ({
  useAccount: vi.fn(),
  useWalletClient: vi.fn(),
  usePublicClient: vi.fn(),
  useSwitchChain: vi.fn(),
}));
// viem.createPublicClient は balance.ts の ERC20.balanceOf と hook の source execution client。
// integration test では実 RPC 呼ばないよう boundary mock し、readContract が
// chain ごとに canned value を返すようにする。chainId → balance map を test
// 毎に setReadContractByChain で設定する。
// execution の spy は全 chain で共有する。source/destination の読み分けは
// tests/hooks/useCrossChainPayment.test.tsx の chain ごとに異なる client で検証する。
const readContractByChain = new Map<number, bigint>();
let executionPublicClient: ReturnType<typeof makePublicClient>;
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
      ...executionPublicClient,
      chain: { id: opts.chain.id },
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
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));
// /api/log/payment への POST を boundary で stub (network 不発火)
const logPostMock = vi.fn();
vi.mock('@/lib/paymentLog', async () => {
  const actual = await vi.importActual<typeof import('@/lib/paymentLog')>(
    '@/lib/paymentLog',
  );
  return {
    ...actual,
    logPaymentEvent: (...args: unknown[]) => logPostMock(...args),
  };
});

import {
  useAccount,
  usePublicClient,
  useSwitchChain,
  useWalletClient,
} from 'wagmi';
import { renderWithIntl } from '../_helpers/i18n';
import { CrossChainHint } from '@/components/CrossChainHint';
import * as crossChainHook from '@/hooks/useCrossChainPayment';
import { logger } from '@/lib/logger';
import { saveResumeState } from '@/lib/crossChain/resumeStore';
import {
  CCTP_V2_DEPOSIT_FOR_BURN_TOPIC0,
  CCTP_V2_TOKEN_MESSENGER_ADDRESS,
} from '@/lib/crossChain/cctp';

const ACCOUNT: Address = '0x1234567890123456789012345678901234567890';
const RECIPIENT: Address = '0x000000000000000000000000000000000000aBcd';
const USDC_BASE_SEPOLIA: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const baseSepoliaId = 84532;
const polygonAmoyId = 80002;
const arbitrumSepoliaId = 421614;
const optimismSepoliaId = 11155420;

// execute.ts の ensureWalletChain は switchChainAsync 後に walletClient.getChainId()
// が target に揃うまで poll する。実 wallet を模し、default switchChainAsync が更新する
// chain state を getChainId が読む。wallet は merchant 受取チェーン (Base Sepolia) に
// 接続している状態から開始 (実 UI と同じ)。beforeEach で reset。
let mockWalletChainId = baseSepoliaId;

function setupConnected(opts: {
  walletClient?: ReturnType<typeof makeWalletClient>;
  publicClient?: ReturnType<typeof makePublicClient>;
  switchChainAsync?: ReturnType<typeof vi.fn>;
  account?: Address;
} = {}) {
  const walletClient = opts.walletClient ?? makeWalletClient();
  const publicClient = opts.publicClient ?? makePublicClient();
  executionPublicClient = publicClient;
  vi.mocked(useAccount).mockReturnValue({
    address: opts.account ?? ACCOUNT,
    isConnected: true,
  } as never);
  vi.mocked(useWalletClient).mockReturnValue({
    data: walletClient,
    isLoading: false,
  } as never);
  vi.mocked(usePublicClient).mockReturnValue(publicClient as never);
  vi.mocked(useSwitchChain).mockReturnValue({
    switchChainAsync:
      opts.switchChainAsync ??
      vi.fn(async ({ chainId }: { chainId: number }) => {
        mockWalletChainId = chainId;
      }),
  } as never);
  return { walletClient, publicClient };
}

function makeWalletClient() {
  let i = 0;
  const txHashes: Hex[] = [
    '0xtx0000000000000000000000000000000000000000000000000000000000000a',
    '0xtx0000000000000000000000000000000000000000000000000000000000000b',
    '0xtx0000000000000000000000000000000000000000000000000000000000000c',
  ];
  return {
    chain: { id: baseSepoliaId },
    getChainId: vi.fn(async () => mockWalletChainId),
    signTypedData: vi.fn(async () => '0xsignedburnintent'),
    sendTransaction: vi.fn(async () => txHashes[i++]),
    writeContract: vi.fn(async () => txHashes[i++]),
  };
}

function makePublicClient() {
  let mintedHash: Hex | undefined;
  const blockHash = pad('0x01');
  return {
    request: vi.fn(async (a: { method: string }) => a.method === 'eth_call' ? pad(mintedHash ? '0x01' : '0x00') : { hash: blockHash, number: '0x3e8', l1BlockNumber: '0x3e8' }),
    getLogs: vi.fn(async () => mintedHash ? [{ transactionHash: mintedHash, blockHash, blockNumber: 1000n, removed: false }] : []),
    getBlockNumber: vi.fn(async () => 1000n),
    waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: Hex }) => { mintedHash = hash; return { status: 'success', transactionHash: hash }; }),
    // assertContractDeployed (CCTP/Gateway 存在確認) 用。deploy 済扱い。
    getCode: vi.fn(async () => '0x60016000'),
  };
}

// 全 chain で同じ wallet USDC balance に揃える helper。
function setAllChainsBalance(balance: bigint) {
  setReadContractByChain({
    [baseSepoliaId]: balance,
    [polygonAmoyId]: balance,
    [arbitrumSepoliaId]: balance,
    [optimismSepoliaId]: balance,
  });
}

// React Query wrapper (test 毎に fresh client、retry disabled)
function withQueryClient(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return (
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
  );
}

const baseProps = {
  token: 'usdc' as const,
  enabled: true,
  targetChainId: baseSepoliaId,
  recipient: RECIPIENT,
  requiredAtomic: 5_000_000n, // 5 USDC (invoice amount)
  feeReceiver:
    '0x00000000000000000000000000000000000fee01' as `0x${string}`,
  displayDecimals: 6,
  tokenAddress: USDC_BASE_SEPOLIA,
  directIsGasless: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(env, 'enableGatewayCrossChain', 'get').mockReturnValue(true);
  logPostMock.mockClear();
  mockWalletChainId = baseSepoliaId;
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CrossChainHint: 早期 return (enabled / token / amount guard)', () => {
  it('token != usdc → null (JPYC は Gateway/CCTP 非対応)', () => {
    setupConnected();
    const { container } = renderWithIntl(
      withQueryClient(<CrossChainHint {...baseProps} token={'jpyc' as never} />),
    );
    expect(container.firstChild).toBeNull();
  });

  it('enabled=false → null (store opt-out)', () => {
    setupConnected();
    const { container } = renderWithIntl(
      withQueryClient(<CrossChainHint {...baseProps} enabled={false} />),
    );
    expect(container.firstChild).toBeNull();
  });

  it('requiredAtomic=0n → null (amount 未確定)', () => {
    setupConnected();
    const { container } = renderWithIntl(
      withQueryClient(<CrossChainHint {...baseProps} requiredAtomic={0n} />),
    );
    expect(container.firstChild).toBeNull();
  });
});

describe('CrossChainHint: balance fetch + decision 表示', () => {
  it('direct のみ可 (target 以外の chain は balance 0) → 何も表示しない', async () => {
    // wallet が target chain (base) で十分残高、他 chain は 0 → direct option
    // のみで cross-chain alternatives なし → chooser 非表示 (既存 Pay button が
    // 処理する委譲、本 panel は出さない設計)。
    setReadContractByChain({
      [baseSepoliaId]: 10_000_000n,
      [polygonAmoyId]: 0n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    setupConnected();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              balances: [{ domain: 6, balance: '0' }],
            }),
            { status: 200 },
          ),
      ),
    );
    const { container } = renderWithIntl(
      withQueryClient(<CrossChainHint {...baseProps} />),
    );
    // balance fetch 完了 + cross-chain alternative なし → hint 出さない
    await waitFor(() => {
      expect(
        screen.queryByText(/他チェーン残高を確認中/),
      ).not.toBeInTheDocument();
    });
    expect(container.firstChild).toBeNull();
  });

  it('direct + cross-chain alternative あり → chooser 表示 (新 UX)', async () => {
    // wallet が target chain (base) + 他 chain (polygon) で十分残高
    // → direct と cctp-v2 の両 option が出る → chooser 表示で buyer に選ばせる
    setReadContractByChain({
      [baseSepoliaId]: 10_000_000n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    setupConnected();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ balances: [] }), { status: 200 }),
      ),
    );
    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    // chooser が出る
    await waitFor(() => {
      expect(screen.getByText(/支払元チェーンを選ぶ/)).toBeInTheDocument();
    });
    // direct badge + cctp-v2 badge 両方
    expect(screen.getByText(/直接送金/)).toBeInTheDocument();
    expect(screen.getByText(/通常 \(CCTP V2\)/)).toBeInTheDocument();
    // cross-chain option のみ「転送手数料 + ガス代」を表示。direct (同一チェーン) は bridge fee 0 のため
    // fee 行を出さない → 手数料の行は cctp-v2 option の 1 箇所だけに現れる。
    // CCTP V2 (Arc 以外の宛先) の転送手数料は請求額に上乗せされず受け取る側の着金から引かれ、表示は
    // calldata の maxFee と同じ上限 (5 USDC × 10 bps = 0.005 USDC) なので「最大」と書く。
    expect(screen.getAllByText(/転送手数料/)).toHaveLength(1);
    expect(screen.getByText(/転送手数料/)).toHaveTextContent('転送手数料 最大 0.005 USDC（受け取る側の着金から差し引き）+ ガス代');
    expect(screen.queryByText(/ブリッジ手数料/)).not.toBeInTheDocument();
    // option 別ガスタグ: directIsGasless=true なので direct=「ガスレス」、
    // cross-chain (cctp-v2)=「ガス代要」が 1 つずつ出る。
    expect(screen.getByText(/ガスレス/)).toBeInTheDocument();
    expect(screen.getByText(/ガス代要/)).toBeInTheDocument();
  });

  it('directIsGasless=false (通常決済モード) → direct も「ガス代要」で「ガスレス」は出ない', async () => {
    // base(target) + polygon の両残高 → direct + cctp-v2。standard モードでは
    // direct も顧客ガス負担なので「ガスレス」タグは一切出ず、両 option が「ガス代要」。
    setReadContractByChain({
      [baseSepoliaId]: 10_000_000n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    setupConnected();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ balances: [] }), { status: 200 }),
      ),
    );
    renderWithIntl(
      withQueryClient(<CrossChainHint {...baseProps} directIsGasless={false} />),
    );
    await waitFor(() => {
      expect(screen.getByText(/支払元チェーンを選ぶ/)).toBeInTheDocument();
    });
    // direct + cctp-v2 の 2 option とも「ガス代要」、「ガスレス」は無し。
    expect(screen.getAllByText(/ガス代要/)).toHaveLength(2);
    expect(screen.queryByText(/ガスレス/)).not.toBeInTheDocument();
  });

  it('中断 state がある cross-chain option では「続きから」ヒント+ボタンを表示', async () => {
    localStorage.clear();
    // base(target) 0・polygon に wallet USDC → cctp-v2 option のみ (default 選択)。
    setReadContractByChain({
      [baseSepoliaId]: 0n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    setupConnected();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ balances: [] }), { status: 200 }),
      ),
    );
    // Phase 1: FEE_BPS_* = 0n のため fee=0、bridged=requiredAtomic 全額。
    // cctp-v2 (polygon→base) の session key に一致する中断 state を seed する。
    saveResumeState(
      {
        account: ACCOUNT,
        kind: 'cctp-v2',
        sourceChainId: polygonAmoyId,
        destChainId: baseSepoliaId,
        recipient: RECIPIENT,
        valueAtomic: 5_000_000n,
        feeAtomic: 0n,
      },
      { approveTxHash: '0xapprove', burnTxHash: '0xburn' },
    );

    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    await waitFor(() => {
      expect(screen.getByText(/支払元チェーンを選ぶ/)).toBeInTheDocument();
    });
    // 「続きから」ヒント + ボタン文言
    expect(
      screen.getByText(/前回の決済が途中で止まっています/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /続きから支払う/ }),
    ).toBeInTheDocument();
  });

  it('decision=onramp (全 chain + Gateway 0) → 何も表示しない', async () => {
    setAllChainsBalance(0n);
    setupConnected();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ balances: [] }), { status: 200 }),
      ),
    );
    const { container } = renderWithIntl(
      withQueryClient(<CrossChainHint {...baseProps} />),
    );
    await waitFor(() => {
      expect(
        screen.queryByText(/他チェーン残高を確認中/),
      ).not.toBeInTheDocument();
    });
    expect(container.firstChild).toBeNull();
  });

  it('decision=gateway → CrossChainSourceChooser + Gateway 高速 badge + 統一 Pay button', async () => {
    // target=base で 0、Gateway に Polygon 残高あり。wallet にも Polygon 10 USDC
    // (Gateway option を出すための前提 = wallet balance + gateway pre-deposit 両方ある)。
    setReadContractByChain({
      [baseSepoliaId]: 0n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    setupConnected();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              balances: [{ domain: 7, balance: '10' }], // 10 USDC on Polygon Gateway pre-deposit
            }),
            { status: 200 },
          ),
      ),
    );
    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    // 新 UI: chooser title が出る、Polygon (mainnet 名 = "Polygon" / testnet 名 = "Polygon Amoy")
    // の chooser button + "高速 (Gateway)" badge
    await waitFor(() => {
      expect(screen.getByText(/支払元チェーンを選ぶ/)).toBeInTheDocument();
    });
    expect(screen.getByText(/高速 \(Gateway\)/)).toBeInTheDocument();
    expect(screen.getByText(/必要額 5 USDC/)).toBeInTheDocument();
    // 統一 Pay button (option kind に依らず常に同じ label)
    expect(
      screen.getByRole('button', { name: /選択したチェーンで支払う/ }),
    ).toBeInTheDocument();
  });

  it('decision=cctp-v2 (target 0 + 他 chain に残高 + Gateway 不足) → CCTP V2 badge', async () => {
    // target=base で 0、Polygon Amoy で 10 USDC、Gateway 残高なし
    setReadContractByChain({
      [baseSepoliaId]: 0n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    setupConnected();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ balances: [] }), { status: 200 }),
      ),
    );
    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    // 新 UI: chooser に Polygon の "通常 (CCTP V2)" badge
    await waitFor(() => {
      expect(screen.getByText(/支払元チェーンを選ぶ/)).toBeInTheDocument();
    });
    expect(screen.getByText(/通常 \(CCTP V2\)/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /選択したチェーンで支払う/ }),
    ).toBeInTheDocument();
  });
});

describe('CrossChainHint: execute click → success / error flow', () => {
  it('Gateway path Pay click → execute 成功 → success panel + paymentLog POST', async () => {
    const user = userEvent.setup();
    const onAttemptStart = vi.fn();
    const onExecutingChange = vi.fn();
    const onSuccess = vi.fn();
    setAllChainsBalance(0n);
    const walletClient = makeWalletClient();
    setupConnected({ walletClient });

    // attestation API: balances (initial) + transfer (during execute)
    const fetchMock = vi.fn();
    let callIdx = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      callIdx++;
      if (url.includes('/v1/balances')) {
        return new Response(
          JSON.stringify({
            balances: [{ domain: 7, balance: '10' }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/v1/transfer')) {
        return new Response(
          JSON.stringify(gatewayAttestation({ ...JSON.parse(String(init?.body))[0].burnIntent.spec, value: BigInt(JSON.parse(String(init?.body))[0].burnIntent.spec.value) }, 1_000_000n)),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch ${callIdx}: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithIntl(
      withQueryClient(
        <CrossChainHint
          {...baseProps}
          onAttemptStart={onAttemptStart}
          onExecutingChange={onExecutingChange}
          onSuccess={onSuccess}
        />,
      ),
    );

    const payBtn = await screen.findByRole('button', {
      name: /選択したチェーンで支払う/,
    });
    await user.click(payBtn);
    expect(onAttemptStart).toHaveBeenCalledOnce();
    expect(onAttemptStart).toHaveBeenCalledWith(5_000_000n);

    // success panel が出る (formatUnits(5_000_000, 6) = "5")
    await waitFor(() => {
      expect(
        screen.getByText(/Circle Gateway 経由で着金しました/),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/5 USDC を/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Explorer で確認/ })).toBeInTheDocument();

    // paymentLog 呼出確認 (bridge='gateway')。
    // Phase 1: FEE_BPS_* = 0n のため feeAmount=0、bridgedAmount=amount で
    // merchant 宛 1 本のみブリッジ。ログにも fee=0 で記録される。
    expect(logPostMock).toHaveBeenCalledTimes(1);
    const evt = logPostMock.mock.calls[0][0];
    expect(evt.bridge).toBe('gateway');
    expect(evt.result).toBe('success');
    expect(evt.merchantAmount).toBe('5000000'); // amount 全額 (fee=0)
    expect(evt.feeAmount).toBe('0');
    expect(evt.chainId).toBe(baseSepoliaId);

    // Sentry success log
    expect(logger.info).toHaveBeenCalledWith(
      'cross-chain.execute.success',
      expect.objectContaining({ bridge: 'gateway' }),
    );
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(onSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'gateway',
        mintTxHash: expect.any(String),
        destChainId: baseSepoliaId,
      }),
    );
    expect(onExecutingChange).toHaveBeenLastCalledWith(false);
  });

  it('親決済が pending/success の間は cross-chain execute を開始しない', async () => {
    const user = userEvent.setup();
    const onAttemptStart = vi.fn();
    setReadContractByChain({
      [baseSepoliaId]: 0n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    setupConnected();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ balances: [] }), { status: 200 }),
      ),
    );

    renderWithIntl(
      withQueryClient(
        <CrossChainHint
          {...baseProps}
          executionDisabled
          onAttemptStart={onAttemptStart}
        />,
      ),
    );
    const payBtn = await screen.findByRole('button', {
      name: /選択したチェーンで支払う/,
    });
    expect(payBtn).toBeDisabled();
    await user.click(payBtn);
    expect(onAttemptStart).not.toHaveBeenCalled();
  });

  it('CCTP approve-only 失敗は親 lock を解除する', async () => {
    const user = userEvent.setup();
    const onExecutingChange = vi.fn();
    setReadContractByChain({
      [baseSepoliaId]: 0n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    const walletClient = makeWalletClient();
    walletClient.writeContract.mockRejectedValueOnce(new Error('approve rejected'));
    setupConnected({ walletClient });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ balances: [] }), { status: 200 }),
      ),
    );

    renderWithIntl(
      withQueryClient(
        <CrossChainHint
          {...baseProps}
          onExecutingChange={onExecutingChange}
        />,
      ),
    );
    await user.click(
      await screen.findByRole('button', {
        name: /選択したチェーンで支払う/,
      }),
    );
    await screen.findByText(/approve rejected/);
    expect(onExecutingChange).toHaveBeenCalledWith(true);
    expect(onExecutingChange).toHaveBeenLastCalledWith(false);
  });

  it('CCTP burnTxHash 保存後の失敗は親 lock を解除しない', async () => {
    const user = userEvent.setup();
    const onExecutingChange = vi.fn();
    setReadContractByChain({
      [baseSepoliaId]: 0n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    const publicClient = makePublicClient();
    publicClient.waitForTransactionReceipt
      .mockResolvedValueOnce({ status: 'success', transactionHash: pad('0x0a') })
      .mockRejectedValueOnce(new Error('burn receipt unavailable'));
    setupConnected({ publicClient });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ balances: [] }), { status: 200 }),
      ),
    );

    renderWithIntl(
      withQueryClient(
        <CrossChainHint
          {...baseProps}
          onExecutingChange={onExecutingChange}
        />,
      ),
    );
    await user.click(
      await screen.findByRole('button', {
        name: /選択したチェーンで支払う/,
      }),
    );
    await screen.findByText(/burn receipt unavailable/);
    expect(onExecutingChange).toHaveBeenLastCalledWith(true);
  });

  it('Gateway merchantAttestation 保存後の失敗は親 lock を解除しない', async () => {
    const user = userEvent.setup();
    const onExecutingChange = vi.fn();
    setAllChainsBalance(0n);
    const walletClient = makeWalletClient();
    walletClient.sendTransaction.mockRejectedValueOnce(
      new Error('mint broadcast unavailable'),
    );
    setupConnected({ walletClient });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/v1/balances')) {
          return new Response(
            JSON.stringify({
              balances: [{ domain: 7, balance: '10' }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify(gatewayAttestation({ ...JSON.parse(String(init?.body))[0].burnIntent.spec, value: BigInt(JSON.parse(String(init?.body))[0].burnIntent.spec.value) }, 1_000_000n)),
          { status: 200 },
        );
      }),
    );

    renderWithIntl(
      withQueryClient(
        <CrossChainHint
          {...baseProps}
          onExecutingChange={onExecutingChange}
        />,
      ),
    );
    await user.click(
      await screen.findByRole('button', {
        name: /選択したチェーンで支払う/,
      }),
    );
    await screen.findByText(/送金を完了する準備ができています/);
    expect(onExecutingChange).toHaveBeenLastCalledWith(true);
  });

  it('execute 中 fetch 失敗 → error 表示 + Sentry error log', async () => {
    const user = userEvent.setup();
    setAllChainsBalance(0n);
    setupConnected();

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/v1/balances')) {
        return new Response(
          JSON.stringify({
            balances: [{ domain: 7, balance: '10' }],
          }),
          { status: 200 },
        );
      }
      // attestation API: 503
      return new Response('service unavailable', { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    const payBtn = await screen.findByRole('button', {
      name: /選択したチェーンで支払う/,
    });
    await user.click(payBtn);

    await waitFor(() => {
      expect(screen.getByText(/この送金を確認できていません/)).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '送金状態を再確認' })).toBeEnabled();
    expect(logger.error).toHaveBeenCalledWith(
      'cross-chain.execute.failed',
      expect.objectContaining({ decisionPath: 'gateway' }),
    );
    // 失敗時は paymentLog POST されない (success 時のみ)
    expect(logPostMock).not.toHaveBeenCalled();
  });

  it('balance query: gateway API 500 + wallet 0 → onramp 判定で Hint 出さず', async () => {
    setAllChainsBalance(0n);
    setupConnected();

    // balances API 500 — readGatewayUnifiedBalance は throw せず
    // {status: 'error'} で resolve する設計
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 })),
    );

    const { container } = renderWithIntl(
      withQueryClient(<CrossChainHint {...baseProps} />),
    );

    // wallet 全 0 + gateway error → onramp 判定 → hint 出さず
    await waitFor(() => {
      expect(
        screen.queryByText(/他チェーン残高を確認中/),
      ).not.toBeInTheDocument();
    });
    expect(container.firstChild).toBeNull();
  });
});

describe('CrossChainHint: React Query queryKey isolation (LARP audit D2)', () => {
  it('account 切替で fresh fetch → cache pollution なし', async () => {
    // useCrossChainPayment の queryKey は [networkEnv, account, targetChainId]。
    // account 変更で別 key になり、別 account の balance が漏れないことを検証。
    setAllChainsBalance(0n);

    const ACCOUNT_A: Address = '0xaaaa000000000000000000000000000000000000';
    const ACCOUNT_B: Address = '0xbbbb000000000000000000000000000000000000';

    // fetch を call 回数 + body 内 depositor で differentiate
    const fetchCalls: Array<{ depositor: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(init?.body as string);
        fetchCalls.push({ depositor: body.sources[0].depositor });
        return new Response(
          JSON.stringify({ balances: [] }),
          { status: 200 },
        );
      }),
    );

    // QueryClient は test scope で 1 つを共有 (本 plan の本番運用パターン:
    // 1 アプリ instance = 1 QueryClient で、account 切替で同じ client を再利用)。
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    function Wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      );
    }

    // ACCOUNT_A で render
    setupConnected({ account: ACCOUNT_A });
    const { rerender, unmount } = renderWithIntl(
      <Wrapper>
        <CrossChainHint {...baseProps} />
      </Wrapper>,
    );
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.depositor === ACCOUNT_A)).toBe(true);
    });
    expect(fetchCalls.every((c) => c.depositor !== ACCOUNT_B)).toBe(true);

    // ACCOUNT_B に切替 (useAccount.mockReturnValue を更新 + re-render)
    setupConnected({ account: ACCOUNT_B });
    rerender(
      <Wrapper>
        <CrossChainHint {...baseProps} />
      </Wrapper>,
    );
    // 別 account → React Query は queryKey 変化を検知して fresh fetch
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.depositor === ACCOUNT_B)).toBe(true);
    });

    // ACCOUNT_A balance が ACCOUNT_B のキャッシュとして使われていないこと
    // (= 各 account ごとに独立した queryKey)
    const accountADepositorCalls = fetchCalls.filter(
      (c) => c.depositor === ACCOUNT_A,
    );
    const accountBDepositorCalls = fetchCalls.filter(
      (c) => c.depositor === ACCOUNT_B,
    );
    expect(accountADepositorCalls.length).toBeGreaterThan(0);
    expect(accountBDepositorCalls.length).toBeGreaterThan(0);

    unmount();
  });
});

describe('CrossChainHint: CROSS_CHAIN_DISABLED kill switch', () => {
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_CROSS_CHAIN_DISABLED;
  });

  it('NEXT_PUBLIC_CROSS_CHAIN_DISABLED=true で hint が null + fetch 発火しない', async () => {
    // module-level const なので reset を強制
    process.env.NEXT_PUBLIC_CROSS_CHAIN_DISABLED = 'true';
    vi.resetModules();
    setAllChainsBalance(10_000_000n);
    setupConnected();

    const balancesFetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ balances: [{ domain: 7, balance: '99999' }] }),
          { status: 200 },
        ),
    );
    vi.stubGlobal('fetch', balancesFetchSpy);

    // 再 import (kill switch 反映)
    const { CrossChainHint: HintReloaded } = await import(
      '@/components/CrossChainHint'
    );
    const { container } = renderWithIntl(
      withQueryClient(<HintReloaded {...baseProps} />),
    );

    // kill switch ON → 何も render しない + fetch も発火しない
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(container.firstChild).toBeNull();
    expect(balancesFetchSpy).not.toHaveBeenCalled();
  });

  it('kill switch ON で gateway path 検出済 conditions でも hint 出さない', async () => {
    process.env.NEXT_PUBLIC_CROSS_CHAIN_DISABLED = '1';
    vi.resetModules();
    setAllChainsBalance(0n); // wallet 全 0
    setupConnected();

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              balances: [{ domain: 7, balance: '10' }],
            }),
            { status: 200 },
          ),
      ),
    );

    const { CrossChainHint: HintReloaded } = await import(
      '@/components/CrossChainHint'
    );
    const { container } = renderWithIntl(
      withQueryClient(<HintReloaded {...baseProps} />),
    );

    // 通常なら gateway path 表示するが kill switch で抑止
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(container.firstChild).toBeNull();
    expect(
      screen.queryByText(/Circle Gateway 経由でも支払えます/),
    ).not.toBeInTheDocument();
  });
});

// ---- A1: burn-intent marker と未確定パネル ---------------------------------

// cctp-v2 (polygonAmoy → baseSepolia) の session key。Phase 1 は fee=0。
const A1_SESSION_KEY = {
  account: ACCOUNT,
  kind: 'cctp-v2' as const,
  sourceChainId: polygonAmoyId,
  destChainId: baseSepoliaId,
  recipient: RECIPIENT,
  valueAtomic: 5_000_000n,
  feeAtomic: 0n,
};

const A1_MARKER = {
  v: 1 as const,
  chainId: polygonAmoyId,
  block: '1000',
  nonceLatest: 5,
  noncePending: 5,
  at: 0,
  depositor: ACCOUNT,
  burnToken: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582' as `0x${string}`,
  mintRecipient: RECIPIENT,
  amount: '5000000',
  destinationDomain: 6,
};

// polygon にだけ残高 → cctp-v2 option が既定選択になる配置。
function setupCctpOnly(publicClientOver: Record<string, unknown> = {}) {
  setReadContractByChain({
    [baseSepoliaId]: 0n,
    [polygonAmoyId]: 10_000_000n,
    [arbitrumSepoliaId]: 0n,
    [optimismSepoliaId]: 0n,
  });
  const publicClient = { ...makePublicClient(), ...publicClientOver };
  setupConnected({ publicClient });
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ balances: [] }), { status: 200 }),
    ),
  );
  return publicClient;
}

describe('CrossChainHint: A1 burn 未確定パネル', () => {
  it('marker だけの resume state でも committed 扱い (burn hash 無しでも親 lock を維持)', async () => {
    const user = userEvent.setup();
    const onExecutingChange = vi.fn();
    // 実行は row 5 (mempool 有り) で止まる = 送金していないのに終わるので、
    // 「lock が残るのは marker のおかげ」だけを切り出して観測できる。
    setupCctpOnly({
      getTransactionCount: vi.fn(async ({ blockTag }: { blockTag: string }) =>
        blockTag === 'pending' ? 6 : 5,
      ),
      getTransactionReceipt: vi.fn(async () => ({ status: 'success' })),
      getLogs: vi.fn(async () => []),
    });
    // hash は無く marker だけ = 「送るつもり」で中断した状態。
    saveResumeState(A1_SESSION_KEY, {
      approveTxHash: '0xapprove',
      burnIntent: A1_MARKER,
    });

    renderWithIntl(
      withQueryClient(
        <CrossChainHint {...baseProps} onExecutingChange={onExecutingChange} />,
      ),
    );
    // marker があるので resume 可能 = 「続きから支払う」が出て押せる
    const button = await screen.findByRole('button', {
      name: /続きから支払う/,
    });
    expect(button).not.toBeDisabled();
    await user.click(button);

    await screen.findByText(/前回の送金を確認しています/);
    // 実行は終わっている (isExecuting=false) が、marker により committed=true が続く
    await waitFor(() => {
      expect(onExecutingChange).toHaveBeenLastCalledWith(true);
    });
  });

  it("burnUnresolved='wait' で wait パネル表示 + Pay ボタン無効", async () => {
    const user = userEvent.setup();
    // pending > latest = mempool に自分の tx が居る (row 5)
    setupCctpOnly({
      getTransactionCount: vi.fn(async ({ blockTag }: { blockTag: string }) =>
        blockTag === 'pending' ? 6 : 5,
      ),
      getTransactionReceipt: vi.fn(async () => ({ status: 'success' })),
      getLogs: vi.fn(async () => []),
    });
    saveResumeState(A1_SESSION_KEY, {
      approveTxHash: '0xapprove',
      burnIntent: A1_MARKER,
    });

    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    await user.click(
      await screen.findByRole('button', { name: /続きから支払う/ }),
    );

    expect(
      await screen.findByText(/前回の送金を確認しています/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/数分おいてから、もう一度/),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /続きから支払う/ }),
      ).toBeDisabled();
    });
  });

  it("burnUnresolved='manual' で二段確認 UI (チェック → ボタン活性)", async () => {
    const user = userEvent.setup();
    // nonce だけ進んで log 無し (row 8) → manual
    setupCctpOnly({
      getTransactionCount: vi.fn(async () => 9),
      getTransactionReceipt: vi.fn(async () => ({ status: 'success' })),
      getLogs: vi.fn(async () => []),
    });
    saveResumeState(A1_SESSION_KEY, {
      approveTxHash: '0xapprove',
      burnIntent: A1_MARKER,
    });

    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    await user.click(
      await screen.findByRole('button', { name: /続きから支払う/ }),
    );

    expect(
      await screen.findByText(/前回の送金を自動で確認できませんでした/),
    ).toBeInTheDocument();
    // Explorer で自分の取引を確認する導線 (二重に払わせないための一次情報)
    expect(
      screen.getByRole('link', { name: /Explorer で自分の取引を確認する/ }),
    ).toBeInTheDocument();
    // 二段確認: チェックを入れるまでボタンは押せない
    const reburn = screen.getByRole('button', {
      name: /確認したので、もう一度送金する/,
    });
    expect(reburn).toBeDisabled();
    await user.click(
      screen.getByRole('checkbox', {
        name: /USDC が減っていないことを確認しました/,
      }),
    );
    expect(reburn).not.toBeDisabled();
    await user.click(reburn);
    expect(
      await screen.findByText(/確認を受け付けました/),
    ).toBeInTheDocument();
  });

  it('D9: reload 後も marker が残っていれば mount 時点で親 lock を復元する', async () => {
    // クリック (runCore) を経ずに committed=true になること。復元しないと、再読込しただけで
    // 親フォームの直接決済が解禁され、marker 済の決済を別経路で二重に払えてしまう。
    const publicClient = setupCctpOnly();
    saveResumeState(A1_SESSION_KEY, {
      approveTxHash: '0xapprove',
      burnIntent: A1_MARKER,
    });
    const onExecutingChange = vi.fn();
    renderWithIntl(
      withQueryClient(
        <CrossChainHint {...baseProps} onExecutingChange={onExecutingChange} />,
      ),
    );
    await screen.findByRole('button', { name: /続きから支払う/ });
    await waitFor(() => {
      expect(onExecutingChange).toHaveBeenLastCalledWith(true);
    });
    // execute は走っていない (probe の RPC が 1 本も出ていない)
    expect(publicClient.getBlockNumber).not.toHaveBeenCalled();
  });

  it('D2: wait パネルから再確認すると判定をやり直す (未確定 state が消える)', async () => {
    const user = userEvent.setup();
    // 1 回目: mempool 有り (row 5 wait)。2 回目: mempool 空 + gap 充足 (row 9 → flag OFF で manual)。
    const nonces = { pending: 6, latest: 5 };
    setupCctpOnly({
      getBlockNumber: vi.fn(async () => 2_000n),
      getTransactionCount: vi.fn(async ({ blockTag }: { blockTag: string }) =>
        blockTag === 'pending' ? nonces.pending : nonces.latest,
      ),
      getLogs: vi.fn(async () => []),
    });
    saveResumeState(A1_SESSION_KEY, {
      approveTxHash: '0xapprove',
      burnIntent: A1_MARKER,
    });

    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    await user.click(
      await screen.findByRole('button', { name: /続きから支払う/ }),
    );
    await screen.findByText(/前回の送金を確認しています/);

    // mempool が空になった後、wait パネルの再確認ボタンで判定し直せる
    nonces.pending = 5;
    await user.click(screen.getByRole('button', { name: /もう一度確認する/ }));
    expect(
      await screen.findByText(/前回の送金を自動で確認できませんでした/),
    ).toBeInTheDocument();
    // wait パネルは消えている (未確定 state が execute 開始時に捨てられた)
    expect(
      screen.queryByText(/前回の送金を確認しています/),
    ).not.toBeInTheDocument();
  });
});

// ---- D4: burn tx hash の貼り付け採用 ------------------------------------------

// A1_MARKER と一致する DepositForBurn log を持つ receipt を返す client を作る。
function makeAdoptClient(over: { amount?: bigint; from?: Address } = {}) {
  const log = {
    address: CCTP_V2_TOKEN_MESSENGER_ADDRESS,
    topics: [
      CCTP_V2_DEPOSIT_FOR_BURN_TOPIC0,
      pad(A1_MARKER.burnToken, { size: 32 }),
      pad(ACCOUNT, { size: 32 }),
      pad('0x03e8', { size: 32 }),
    ],
    data: encodeAbiParameters(
      [
        { name: 'amount', type: 'uint256' },
        { name: 'mintRecipient', type: 'bytes32' },
        { name: 'destinationDomain', type: 'uint32' },
        { name: 'destinationTokenMessenger', type: 'bytes32' },
        { name: 'destinationCaller', type: 'bytes32' },
        { name: 'maxFee', type: 'uint256' },
        { name: 'hookData', type: 'bytes' },
      ],
      [
        over.amount ?? 5_000_000n,
        pad(RECIPIENT, { size: 32 }),
        6,
        pad('0x00', { size: 32 }),
        pad('0x00', { size: 32 }),
        1000n,
        '0x',
      ],
    ),
  };
  return {
    ...makePublicClient(),
    // row 8 (nonce 進行 + log 無し) に落として manual パネルを出す
    getTransactionCount: vi.fn(async () => 9),
    getLogs: vi.fn(async () => []),
    getTransactionReceipt: vi.fn(async () => ({
      status: 'success',
      from: over.from ?? ACCOUNT,
      logs: [log],
    })),
    getTransaction: vi.fn(async () => ({ nonce: 9, from: over.from ?? ACCOUNT })),
  };
}

const ADOPTED_HASH = `0x${'ab'.repeat(32)}`;

describe('CrossChainHint: A1 burn tx hash の貼り付け採用 (D4)', () => {
  async function openManualPanel(publicClient: Record<string, unknown>) {
    const user = userEvent.setup();
    setReadContractByChain({
      [baseSepoliaId]: 0n,
      [polygonAmoyId]: 10_000_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    const { walletClient } = setupConnected({
      publicClient: publicClient as never,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/v2/messages')) {
          return new Response(
            JSON.stringify({
              messages: [
                { status: 'complete', message: '0xmsg', attestation: '0xatt' },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ balances: [] }), { status: 200 });
      }),
    );
    saveResumeState(A1_SESSION_KEY, {
      approveTxHash: '0xapprove',
      burnIntent: A1_MARKER,
    });
    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
    await user.click(
      await screen.findByRole('button', { name: /続きから支払う/ }),
    );
    await screen.findByText(/前回の送金を自動で確認できませんでした/);
    return { user, walletClient };
  }

  it('marker と一致する tx hash を貼ると採用して続き (mint) まで進む', async () => {
    const publicClient = makeAdoptClient();
    const { user, walletClient } = await openManualPanel(publicClient);

    await user.type(
      screen.getByLabelText(/送金済みの取引 ID/),
      ADOPTED_HASH,
    );
    await user.click(
      screen.getByRole('button', { name: /この取引で続きから支払う/ }),
    );

    // 採用後はそのまま attestation → mint に進み成功パネルが出る
    expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
    // 再 burn していない: approve は無く、送信は dest chain の mint 1 本だけ
    expect(walletClient.writeContract).not.toHaveBeenCalled();
    expect(walletClient.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it('marker と一致しない tx hash は拒否し、state を変えない', async () => {
    const publicClient = makeAdoptClient({ amount: 1n }); // 金額違いの burn
    const { user } = await openManualPanel(publicClient);

    await user.type(screen.getByLabelText(/送金済みの取引 ID/), ADOPTED_HASH);
    await user.click(
      screen.getByRole('button', { name: /この取引で続きから支払う/ }),
    );

    expect(
      await screen.findByText(/今回の決済の送金と一致しません/),
    ).toBeInTheDocument();
    const raw = localStorage.getItem(
      'openpay.xchain.resume.cctp-v2:80002:84532:' +
        `${ACCOUNT}:${RECIPIENT}:5000000:0`.toLowerCase(),
    );
    expect(raw && JSON.parse(raw).burnTxHash).toBeUndefined();
  });

  it('書式不正な hash は RPC を引く前に弾く', async () => {
    const publicClient = makeAdoptClient();
    const { user } = await openManualPanel(publicClient);
    (publicClient.getTransactionReceipt as ReturnType<typeof vi.fn>).mockClear();

    await user.type(screen.getByLabelText(/送金済みの取引 ID/), '0x1234');
    await user.click(
      screen.getByRole('button', { name: /この取引で続きから支払う/ }),
    );

    expect(
      await screen.findByText(/取引 ID の形式が違います/),
    ).toBeInTheDocument();
    expect(publicClient.getTransactionReceipt).not.toHaveBeenCalled();
  });
});

// ---- A-1: burn 後に送金元の残高が請求額を割っても再開に届く ------------------------

describe('CrossChainHint: A-1 残高が請求額を割った後の CCTP 再開', () => {
  // polygon に請求額 (5 USDC) の半分だけ = enumerator は選択肢を落とし、経路判定は onramp。
  function setupLowBalance(publicClientOver: Record<string, unknown> = {}) {
    setReadContractByChain({
      [baseSepoliaId]: 0n,
      [polygonAmoyId]: 2_500_000n,
      [arbitrumSepoliaId]: 0n,
      [optimismSepoliaId]: 0n,
    });
    const { walletClient } = setupConnected({
      publicClient: { ...makePublicClient(), ...publicClientOver } as never,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/v2/messages')) {
          return new Response(
            JSON.stringify({
              messages: [
                { status: 'complete', message: '0xmsg', attestation: '0xatt' },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ balances: [] }), { status: 200 });
      }),
    );
    return { walletClient };
  }

  it('burn hash が保存されていれば「続きから支払う」を出し、親のロックを復元する', async () => {
    setupLowBalance();
    saveResumeState(A1_SESSION_KEY, {
      approveTxHash: '0xapprove',
      burnTxHash: `0x${'bc'.repeat(32)}`,
    });
    const onExecutingChange = vi.fn();
    renderWithIntl(
      withQueryClient(
        <CrossChainHint {...baseProps} onExecutingChange={onExecutingChange} />,
      ),
    );

    const button = await screen.findByRole('button', { name: /続きから支払う/ });
    await waitFor(() => expect(button).not.toBeDisabled());
    expect(screen.getByText(/前回の決済が途中で止まっています/)).toBeInTheDocument();
    // 回復専用の選択肢には残高の行を出さない (Gateway の recoveryOnly と同じ表示)
    expect(screen.queryByText(/残高:/)).not.toBeInTheDocument();
    await waitFor(() => {
      expect(onExecutingChange).toHaveBeenLastCalledWith(true);
    });
  });

  it('marker だけでも再開ボタンから hash 貼り付けパネルに届き、再 burn せずに mint まで進む', async () => {
    const user = userEvent.setup();
    const { walletClient } = setupLowBalance(makeAdoptClient());
    saveResumeState(A1_SESSION_KEY, {
      approveTxHash: '0xapprove',
      burnIntent: A1_MARKER,
    });
    renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));

    await user.click(
      await screen.findByRole('button', { name: /続きから支払う/ }),
    );
    await screen.findByText(/前回の送金を自動で確認できませんでした/);
    await user.type(screen.getByLabelText(/送金済みの取引 ID/), ADOPTED_HASH);
    await user.click(
      screen.getByRole('button', { name: /この取引で続きから支払う/ }),
    );

    expect(await screen.findByText(/経由で着金しました/)).toBeInTheDocument();
    expect(walletClient.writeContract).not.toHaveBeenCalled();
    expect(walletClient.sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('CrossChainHint: marker を保存できない環境 (fail-closed)', () => {
  it('localStorage への保存が失敗したら送金せず専用文言を出す', async () => {
    const user = userEvent.setup();
    setupCctpOnly();
    // marker の read-back 検証 (saveResumeStateStrict) を落とす = private mode 等。
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
    try {
      renderWithIntl(withQueryClient(<CrossChainHint {...baseProps} />));
      const payBtn = await screen.findByRole('button', {
        name: /選択したチェーンで支払う/,
      });
      await user.click(payBtn);
      expect(
        await screen.findByText(/支払い記録をこのブラウザに保存できなかった/),
      ).toBeInTheDocument();
    } finally {
      setItem.mockRestore();
    }
  });
});


it('A-1: the CCTP recovery scan alone holds the parent lock until it finishes', () => {
  const hook = { gatewayRecovery: undefined, pathOptions: [], isExecuting: false, isCommitted: false,
    isFetchingBalances: false, cctpRecoveryScanning: true };
  const spy = vi.spyOn(crossChainHook, 'useCrossChainPayment').mockImplementation(() => hook as never);
  const onExecutingChange = vi.fn();
  const props = { token: 'usdc' as const, enabled: true, targetChainId: 80002, requiredAtomic: 1_000_000n,
    recipient: '0x1111111111111111111111111111111111111111' as const, feeReceiver: '0x2222222222222222222222222222222222222222' as const,
    tokenAddress: '0x3333333333333333333333333333333333333333' as const, displayDecimals: 6, directIsGasless: false, onExecutingChange };
  const h = renderWithIntl(<CrossChainHint {...props} />);
  expect(onExecutingChange).toHaveBeenLastCalledWith(true);
  // 走査完了と committed は同じ描画で届く (hook 側)。ここでは完了後に committed が無ければ外れることだけを見る。
  hook.cctpRecoveryScanning = false;
  h.rerender(<CrossChainHint {...props} requiredAtomic={1_000_000n} />);
  expect(onExecutingChange).toHaveBeenLastCalledWith(false);
  spy.mockRestore();
});

it.each([false, true])('newTransferBlocked は、送金の直前で止める hook まで届く (%s)', (newTransferBlocked) => {
  const spy = vi.spyOn(crossChainHook, 'useCrossChainPayment').mockReturnValue({
    gatewayRecovery: undefined, pathOptions: [], isExecuting: false, isCommitted: false, isFetchingBalances: false,
  } as never);
  renderWithIntl(<CrossChainHint token="usdc" enabled targetChainId={80002} requiredAtomic={1_000_000n}
    recipient="0x1111111111111111111111111111111111111111" feeReceiver="0x2222222222222222222222222222222222222222"
    tokenAddress="0x3333333333333333333333333333333333333333" displayDecimals={6} directIsGasless={false}
    newTransferBlocked={newTransferBlocked} />);
  expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ newTransferBlocked }));
  spy.mockRestore();
});

it.each([
  [false, [], '選択したチェーンで支払う'],
  [true, [], null],
  [true, [84532], '続きから支払う'],
] as const)('支払いが済んだ後 (%s) に出すのは、前に始めた送金の続きだけ (記録のある送金元=%j)', (paymentCompleted, sources, label) => {
  const option = { key: 'cctp-v2-84532', kind: 'cctp-v2', sourceChainId: 84532, sourceDomain: 6, sourceBalanceAtomic: 5_000_000n,
    serviceFeeAtomic: 0n, estimatedGasUnits: 200_000n, gasOnChainId: 84532, etaSeconds: 30 };
  const other = { ...option, key: 'gateway-3', kind: 'gateway', sourceChainId: 421614, sourceDomain: 3 };
  const spy = vi.spyOn(crossChainHook, 'useCrossChainPayment').mockReturnValue({
    gatewayRecovery: undefined, pathOptions: sources.length ? [option, other] : [other, option], isExecuting: false, isCommitted: false,
    isFetchingBalances: false, decision: { path: 'cctp-v2' }, cctpRecoverySources: sources,
    isOptionResumable: () => sources.length > 0, continuationOf: () => 'sent',
  } as never);
  renderWithIntl(<CrossChainHint token="usdc" enabled targetChainId={80002} requiredAtomic={1_000_000n}
    recipient="0x1111111111111111111111111111111111111111" feeReceiver="0x2222222222222222222222222222222222222222"
    tokenAddress="0x3333333333333333333333333333333333333333" displayDecimals={6} directIsGasless={false}
    paymentCompleted={paymentCompleted} />);
  expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ paymentCompleted }));
  if (label) expect(screen.getByRole('button', { name: label })).toBeEnabled();
  else expect(screen.queryByRole('button')).toBeNull();
  // 済んだ後は、続きの記録が無い送金元 (Gateway の新しい送金) を選択肢に残さない。
  if (paymentCompleted) expect(screen.queryByText(/Gateway/)).toBeNull();
  else expect(screen.getAllByText(/Gateway/).length).toBeGreaterThan(0);
  spy.mockRestore();
});

it.each([false, true])('storage scans hold the parent lock without a warning on mount or amount change (enabled=%s)', (enabled) => {
  vi.spyOn(crossChainHook, 'useCrossChainPayment').mockReturnValue({
    gatewayRecovery: { kind: 'scanning' }, pathOptions: [], isExecuting: false, isCommitted: false,
    isFetchingBalances: false,
  } as never);
  const onExecutingChange = vi.fn();
  const props = { token: 'usdc' as const, enabled, targetChainId: 80002, requiredAtomic: 1_000_000n,
    recipient: '0x1111111111111111111111111111111111111111' as const, feeReceiver: '0x2222222222222222222222222222222222222222' as const,
    tokenAddress: '0x3333333333333333333333333333333333333333' as const, displayDecimals: 6, directIsGasless: false, onExecutingChange };
  const h = renderWithIntl(<CrossChainHint {...props} />);
  expect(h.container).toBeEmptyDOMElement();
  expect(onExecutingChange).toHaveBeenLastCalledWith(true);
  h.rerender(<CrossChainHint {...props} requiredAtomic={2_000_000n} />);
  expect(h.container).toBeEmptyDOMElement();
  expect(onExecutingChange).toHaveBeenLastCalledWith(true);
});

it.each([
  ['CCTP の記録を調べている間', { cctpRecoveryScanning: true }, true, true],
  ['Gateway の記録を調べている間', { gatewayRecovery: { kind: 'scanning' } }, true, true],
  ['Arc の記録を調べている間', { pendingRecovery: { kind: 'scanning' } }, true, true],
  ['Arc の送金の確認待ち', { pendingRecovery: { kind: 'pending', sourceChainId: 80002 } }, true, false],
  ['Arc の記録を読めないとき', { pendingRecovery: { kind: 'unreadable', sourceChainId: 80002 } }, true, false],
  ['調べている間に送金の証拠があるとき', { cctpRecoveryScanning: true, isCommitted: true }, true, false],
  ['調べている間に実行中のとき', { cctpRecoveryScanning: true, isExecuting: true }, true, false],
  ['何もないとき', {}, false, false],
] as const)('%s: ロックと、その理由が記録の確認だけかを親に伝える', (_name, state, locked, scanning) => {
  const spy = vi.spyOn(crossChainHook, 'useCrossChainPayment').mockImplementation(() => ({
    pathOptions: [], isExecuting: false, isCommitted: false, isFetchingBalances: false, ...state }) as never);
  const onExecutingChange = vi.fn();
  const onRecordScanChange = vi.fn();
  renderWithIntl(<CrossChainHint token="usdc" enabled targetChainId={80002} requiredAtomic={1_000_000n}
    recipient="0x1111111111111111111111111111111111111111" feeReceiver="0x2222222222222222222222222222222222222222"
    tokenAddress="0x3333333333333333333333333333333333333333" displayDecimals={6} directIsGasless={false}
    onExecutingChange={onExecutingChange} onRecordScanChange={onRecordScanChange} />);
  expect(onExecutingChange).toHaveBeenLastCalledWith(locked);
  expect(onRecordScanChange).toHaveBeenLastCalledWith(scanning);
  spy.mockRestore();
});

it('別の画面で進んでいて断ったら、送金していないことと読み込み直しを案内し、支払いの操作を出さない', () => {
  const spy = vi.spyOn(crossChainHook, 'useCrossChainPayment').mockImplementation(() => ({
    pathOptions: [], isExecuting: false, isCommitted: true, isFetchingBalances: false, inOtherWindow: true }) as never);
  const onExecutingChange = vi.fn();
  renderWithIntl(<CrossChainHint token="usdc" enabled targetChainId={80002} requiredAtomic={1_000_000n}
    recipient="0x1111111111111111111111111111111111111111" feeReceiver="0x2222222222222222222222222222222222222222"
    tokenAddress="0x3333333333333333333333333333333333333333" displayDecimals={6} directIsGasless={false}
    onExecutingChange={onExecutingChange} />);
  expect(screen.getByRole('alert')).toHaveTextContent('この支払いは、別の画面で進んでいるようです');
  expect(screen.getByRole('alert')).toHaveTextContent('今回の操作では送金していません。別の画面とウォレットの履歴で、');
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['読み込み直す']);
  expect(onExecutingChange).toHaveBeenLastCalledWith(true);
  spy.mockRestore();
});

it('成功した後の Gateway の再確認を断ったら、成功の表示に案内を添え、再確認のボタンは出さない', async () => {
  const recovery = { kind: 'pending', key: { sourceChainId: 84532, destChainId: 80002 }, state: {} };
  const hook = { pathOptions: [], isExecuting: false, isCommitted: true, isFetchingBalances: false, gatewayRecovery: recovery,
    result: { path: 'gateway', settlement: 'hashless', sourceChainId: 84532, destChainId: 80002, transferSpecHash: `0x${'cc'.repeat(32)}` } };
  const ui = () => <CrossChainHint token="usdc" enabled targetChainId={80002} requiredAtomic={1_000_000n}
    recipient="0x1111111111111111111111111111111111111111" feeReceiver="0x2222222222222222222222222222222222222222"
    tokenAddress="0x3333333333333333333333333333333333333333" displayDecimals={6} directIsGasless={false} />;
  const spy = vi.spyOn(crossChainHook, 'useCrossChainPayment').mockImplementation(() => hook as never);
  const view = renderWithIntl(ui());
  expect(screen.getByText(/着金しました/)).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: '送金状態を再確認' })).toBeInTheDocument();
  spy.mockImplementation(() => ({ ...hook, inOtherWindow: true }) as never);
  view.rerender(ui());
  expect(screen.getByText(/着金しました/)).toBeInTheDocument();
  expect(screen.getByText('この支払いは、別の画面で進んでいるようです')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '送金状態を再確認' })).toBeNull();
  spy.mockRestore();
});
