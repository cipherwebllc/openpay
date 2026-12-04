import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { custom } from 'viem';

// RPC は custom transport で受け、全リクエストを記録する (鍵がどの通信にも載らないことの確認用)。
const TX = `0x${'ab'.repeat(32)}`;
const rpc = vi.hoisted(() => ({
  calls: [] as { chainId: number; method: string; params: unknown }[],
  balance: 10n ** 18n,
  balanceByChain: {} as Record<number, bigint>,
  failChains: new Set<number>(),
  code: '0x',
  receiptStatus: '0x1' as string | null,
  // 送り手の確定済み nonce (eth_getTransactionCount) と hash で読む tx (null = まだ見えない)。
  txCount: 0,
  txByHash: null as { nonce: number } | null,
  // hash で読む tx の応答を止める (補助 RPC が遅くても receipt の判定を止めないことの確認用)。
  hangTx: false,
  // 送り手の nonce の応答を止める (先頭の記録の nonce RPC が遅くても後続の receipt 確認を止めないことの確認用)。
  hangCount: false,
  // hash ごとの receipt (指定が無ければ receiptStatus)。
  receiptByHash: {} as Record<string, string | null>,
  chainIds: [80002] as number[],
  // この宛先の残高の応答を止める (古い鍵の読み取りが遅れて返る競合の再現用)。
  hold: null as { address: string; gate: Promise<void> } | null,
  // receipt の transactionHash を差し替える (viem の待ちが、同じ nonce の別の取引の receipt を返した場合の再現用)。
  receiptHash: null as string | null,
  // ガス価格の RPC だけ落とす。
  failGasPrice: false,
}));
// 対象のチェーン (既定は Amoy だけ・複数チェーンのテストで差し替える)。
vi.mock('@/lib/storeDevicePayment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/storeDevicePayment')>()),
  storeDeviceChainIds: () => rpc.chainIds,
}));
vi.mock('@/lib/chains', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains')>();
  return {
    ...actual,
    transportForChain: (chainId: number) =>
      custom({
        async request({ method, params }: { method: string; params: unknown }) {
          rpc.calls.push({ chainId, method, params });
          if (rpc.failChains.has(chainId)) throw new Error('rpc down');
          switch (method) {
            case 'eth_chainId':
              return `0x${chainId.toString(16)}`;
            case 'eth_getBalance': {
              const hold = rpc.hold;
              if (hold && String((params as unknown[])[0]).toLowerCase() === hold.address.toLowerCase()) {
                await hold.gate;
                return '0x0';
              }
              return `0x${(rpc.balanceByChain[chainId] ?? rpc.balance).toString(16)}`;
            }
            case 'eth_gasPrice':
              if (rpc.failGasPrice) throw new Error('gas price down');
              return '0x6fc23ac00'; // 30 gwei
            case 'eth_getCode':
              return rpc.code;
            case 'eth_maxPriorityFeePerGas':
              return '0x6fc23ac00';
            case 'eth_getBlockByNumber':
              return { baseFeePerGas: '0x3b9aca00', number: '0x1', timestamp: '0x1', transactions: [] };
            case 'eth_blockNumber':
              return '0x2';
            case 'eth_getTransactionCount':
              if (rpc.hangCount) return new Promise<never>(() => {});
              return `0x${rpc.txCount.toString(16)}`;
            case 'eth_getTransactionByHash':
              if (rpc.hangTx) return new Promise<never>(() => {});
              return rpc.txByHash === null
                ? null
                : {
                    hash: TX,
                    nonce: `0x${rpc.txByHash.nonce.toString(16)}`,
                    blockHash: null,
                    blockNumber: null,
                    transactionIndex: null,
                    from: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                    to: '0x0000000000000000000000000000000000000001',
                    value: '0xde0b6b3a7640000',
                    gas: '0x5208',
                    gasPrice: '0x1',
                    input: '0x',
                    type: '0x0',
                    v: '0x0',
                    r: '0x0',
                    s: '0x0',
                  };
            case 'eth_sendRawTransaction':
              return TX;
            case 'eth_getTransactionReceipt': {
              const hash = String((params as unknown[])[0]);
              const status = hash in rpc.receiptByHash ? rpc.receiptByHash[hash] : rpc.receiptStatus;
              return status === null
                ? null
                : {
                    status,
                    transactionHash: rpc.receiptHash ?? hash,
                    blockHash: `0x${'cd'.repeat(32)}`,
                    blockNumber: '0x1',
                    transactionIndex: '0x0',
                    from: '0x0000000000000000000000000000000000000001',
                    to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                    cumulativeGasUsed: '0x5208',
                    gasUsed: '0x5208',
                    effectiveGasPrice: '0x1',
                    contractAddress: null,
                    logs: [],
                    logsBloom: `0x${'0'.repeat(512)}`,
                    type: '0x2',
                  };
            }
            default:
              throw new Error(`unexpected ${method}`);
          }
        },
      }),
  };
});

import { useStoreGasWallet } from '@/hooks/useStoreGasWallet';
import { STORE_GAS_WALLET_STORAGE_KEY, createStoreGasWallet } from '@/lib/storeGasWallet';
import {
  TOPUP_MAX_UNRESOLVED,
  TOPUP_SENT_TTL_MS,
  attachStoreGasTopUpHash,
  finishStoreGasTopUp,
  liveStoreGasTopUps,
  markStoreGasTopUpSuspect,
  reserveStoreGasTopUp,
  staleStoreGasTopUps,
} from '@/lib/storeGasTopUp';

import {
  STORE_GAS_WITHDRAW_KEY,
  WITHDRAW_BLOCK_TTL_MS,
  noteStoreGasWithdraw,
  pendingStoreGasWithdraws,
} from '@/lib/storeGasWithdraw';

const DEST = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

async function setup() {
  const hook = renderHook(() => useStoreGasWallet());
  await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
  await act(async () => {
    await hook.result.current.create();
  });
  return hook;
}

describe('useStoreGasWallet', () => {
  beforeEach(() => {
    window.localStorage.clear();
    rpc.calls.length = 0;
    rpc.balance = 10n ** 18n;
    rpc.code = '0x';
    rpc.receiptStatus = '0x1';
    rpc.txCount = 0;
    rpc.txByHash = null;
    rpc.hangTx = false;
    rpc.hangCount = false;
    rpc.receiptByHash = {};
    rpc.chainIds = [80002];
    rpc.balanceByChain = {};
    rpc.failChains = new Set();
    rpc.hold = null;
    rpc.receiptHash = null;
    rpc.failGasPrice = false;
  });

  it('作ると残高とガス価格を読み、鍵は戻り値に載らない', async () => {
    const { result } = await setup();
    await waitFor(() => expect(result.current.chains[0]?.balance).toBe(10n ** 18n));
    expect(result.current.chains[0]).toMatchObject({ chainId: 80002, gasPrice: 30n * 10n ** 9n, readFailed: false });
    expect(JSON.stringify(result.current, (_, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(
      JSON.parse(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)!).privateKey.slice(2),
    );
  });

  it('残りを戻す: 確定 (receipt 成功) まで待って完了にし、鍵はどの RPC リクエストにも載らない', async () => {
    const { result } = await setup();
    const key = JSON.parse(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)!).privateKey as string;
    let res: unknown;
    await act(async () => {
      res = await result.current.withdraw(80002, DEST);
    });
    expect(res).toEqual({ phase: 'confirmed', chainId: 80002, hash: TX });
    expect(result.current.withdrawStatus).toEqual({ phase: 'confirmed', chainId: 80002, hash: TX });
    expect(rpc.calls.some((c) => c.method === 'eth_sendRawTransaction')).toBe(true);
    expect(JSON.stringify(rpc.calls)).not.toContain(key.slice(2));
  });

  it('取り消された (revert) 送金は完了にしない', async () => {
    rpc.receiptStatus = '0x0';
    const { result } = await setup();
    await act(async () => {
      await result.current.withdraw(80002, DEST);
    });
    expect(result.current.withdrawStatus).toEqual({ phase: 'reverted', chainId: 80002, hash: TX });
  });

  it.each([
    ['0x123', 'invalid_address'],
    ['0x833589FCD6eDb6E08f4c7C32D4f71b54bdA02913', 'invalid_address'], // checksum 誤り
    ['0x0000000000000000000000000000000000000000', 'zero_address'],
  ])('戻し先 %s は送らない (%s)', async (to, reason) => {
    const { result } = await setup();
    await act(async () => {
      await result.current.withdraw(80002, to);
    });
    expect(result.current.withdrawStatus).toEqual({ phase: 'rejected', reason });
    expect(rpc.calls.some((c) => c.method === 'eth_sendRawTransaction')).toBe(false);
  });

  it('自分自身・コントラクト・ガス代で残りが無いときは送らない', async () => {
    const { result } = await setup();
    const self = result.current.address!;
    await act(async () => {
      expect(await result.current.withdraw(80002, self)).toEqual({ phase: 'rejected', reason: 'same_address' });
    });
    rpc.code = '0x6080';
    await act(async () => {
      expect(await result.current.withdraw(80002, DEST)).toEqual({ phase: 'rejected', reason: 'contract_recipient' });
    });
    // EIP-7702 で委任済みの EOA (MetaMask のスマートアカウント化等) は、コントラクトではなく委任として理由を分ける (D8)
    rpc.code = `0xef0100${'11'.repeat(20)}`;
    await act(async () => {
      expect(await result.current.withdraw(80002, DEST)).toEqual({ phase: 'rejected', reason: 'delegated_recipient' });
    });
    rpc.code = '0x';
    rpc.balance = 1_000n;
    await act(async () => {
      expect(await result.current.withdraw(80002, DEST)).toEqual({ phase: 'rejected', reason: 'insufficient' });
    });
    expect(rpc.calls.some((c) => c.method === 'eth_sendRawTransaction')).toBe(false);
  });

  it('「不明」の間は宛先の入力ミスで状態を上書きせず、消せないまま (届いたか分からない送金の鍵を消させない)', async () => {
    rpc.receiptStatus = null; // receipt が見つからない → 確定待ちの時間切れ → 不明
    const { result } = await setup();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let pending: Promise<unknown> = Promise.resolve();
      act(() => {
        pending = result.current.withdraw(80002, DEST);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
        await pending;
      });
    } finally {
      vi.useRealTimers();
    }
    expect(result.current.withdrawStatus).toEqual({ phase: 'unknown', chainId: 80002, hash: TX });
    expect(result.current.removeBlocked).toBe(true);
    await act(async () => {
      await result.current.withdraw(80002, '0x123');
    });
    expect(result.current.withdrawStatus).toEqual({ phase: 'unknown', chainId: 80002, hash: TX });
    expect(result.current.removeBlocked).toBe(true);
    await act(async () => {
      expect(await result.current.remove()).toBe(false);
    });
    // 残高を更新して receipt が見つかれば、確定に変わり消せるようになる
    rpc.receiptStatus = '0x1';
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.withdrawStatus).toEqual({ phase: 'confirmed', chainId: 80002, hash: TX });
    expect(result.current.removeBlocked).toBe(false);
  });

  it('複数チェーン: 残高はチェーンごと・1 つのチェーンの RPC 障害は他のチェーンを隠さない', async () => {
    rpc.chainIds = [80002, 1001];
    rpc.balanceByChain = { 80002: 10n ** 18n, 1001: 2n * 10n ** 18n };
    rpc.failChains = new Set([80002]);
    const { result } = await setup();
    // 落ちたチェーンの再試行 (viem・約 1 秒) を待たずに、読めたチェーンの残高を出す
    await waitFor(() => expect(result.current.chains[1]?.balance).toBe(2n * 10n ** 18n));
    expect(result.current.chains[0]).toMatchObject({ chainId: 80002, balance: null, readFailed: false });
    await waitFor(() => expect(result.current.chains[0]?.readFailed).toBe(true), { timeout: 5_000 });
    expect(result.current.chains[0]).toMatchObject({ chainId: 80002, balance: null });
    expect(result.current.chains[1]).toMatchObject({ chainId: 1001, readFailed: false });
  });

  it('複数チェーン: 残りを戻すのは選んだチェーンだけ (同じアドレスでも別のチェーンの残高に触れない)', async () => {
    rpc.chainIds = [80002, 1001];
    const { result } = await setup();
    rpc.calls.length = 0;
    await act(async () => {
      expect(await result.current.withdraw(1001, DEST)).toEqual({ phase: 'confirmed', chainId: 1001, hash: TX });
    });
    const sends = rpc.calls.filter((c) => c.method === 'eth_sendRawTransaction');
    expect(sends.map((c) => c.chainId)).toEqual([1001]);
    // いまのネットワークに無いチェーン (testnet で Polygon mainnet) には送らない
    await act(async () => {
      expect(await result.current.withdraw(137, DEST)).toEqual({ phase: 'rejected', reason: 'read_failed' });
    });
  });

  it('新しい会計に使えないチェーン (設定から外した・a1 の点灯) も、残高を読み、残りを戻せる', async () => {
    rpc.chainIds = [80002]; // Kairos・Fuji は使えない
    rpc.balanceByChain = { 80002: 0n, 1001: 3n * 10n ** 18n, 43113: 0n };
    const { result } = await setup();
    await waitFor(() => expect(result.current.chains.find((c) => c.chainId === 1001)?.balance).toBe(3n * 10n ** 18n));
    expect(result.current.chains.map((c) => [c.chainId, c.active])).toEqual([[80002, true], [1001, false], [43113, false]]);
    await act(async () => {
      expect(await result.current.withdraw(1001, DEST)).toEqual({ phase: 'confirmed', chainId: 1001, hash: TX });
    });
  });

  it('読み取りに失敗しても、前に読めた残高は残す (消す前の「先に戻して」を失わない)', async () => {
    const { result } = await setup();
    await waitFor(() => expect(result.current.chains[0]?.balance).toBe(10n ** 18n));
    rpc.failChains = new Set([80002]);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.chains[0]).toMatchObject({ chainId: 80002, balance: 10n ** 18n, readFailed: true });
  });

  it('作り直した後に、古い鍵の読み取りが遅れて返っても新しい鍵の残高に書かない', async () => {
    const { result } = await setup();
    await waitFor(() => expect(result.current.chains[0]?.balance).toBe(10n ** 18n));
    const oldAddress = result.current.address!;
    let release!: () => void;
    rpc.hold = { address: oldAddress, gate: new Promise<void>((r) => { release = r; }) };
    let stale: Promise<void> = Promise.resolve();
    act(() => {
      stale = result.current.refresh();
    });
    await act(async () => {
      expect(await result.current.remove()).toBe(true);
    });
    rpc.balance = 7n * 10n ** 18n;
    await act(async () => {
      await result.current.create();
    });
    await waitFor(() => expect(result.current.chains[0]?.balance).toBe(7n * 10n ** 18n));
    expect(result.current.address).not.toBe(oldAddress);
    await act(async () => {
      release();
      await stale;
    });
    expect(result.current.chains[0]?.balance).toBe(7n * 10n ** 18n);
  });

  it('鍵があるときは、ブラウザに消されにくい保存を頼み、結果を返す', async () => {
    const persist = vi.fn(async () => true);
    Object.defineProperty(window.navigator, 'storage', {
      value: { persisted: async () => false, persist },
      configurable: true,
    });
    try {
      const { result } = await setup();
      await waitFor(() => expect(result.current.persisted).toBe(true));
      expect(persist).toHaveBeenCalled();
    } finally {
      delete (window.navigator as { storage?: unknown }).storage;
    }
  });

  it('接続中のウォレットからの補充が途中 (別のタブを含む) なら消さない', async () => {
    const { result } = await setup();
    const r = reserveStoreGasTopUp(result.current.address!, 80002);
    if (!r.ok) throw new Error('setup');
    await act(async () => {
      expect(await result.current.remove()).toBe(false);
    });
    expect(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)).not.toBeNull();
    finishStoreGasTopUp(r.id);
    await act(async () => {
      expect(await result.current.remove()).toBe(true);
    });
  });

  it('別のタブで作り直された鍵は、古い表示のまま消さない (いま保存されている鍵で確かめる)', async () => {
    const { result } = await setup();
    window.localStorage.removeItem(STORE_GAS_WALLET_STORAGE_KEY);
    createStoreGasWallet(); // 別のタブが作り直した (この tab にはまだ届いていない)
    const recreated = window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY);
    await act(async () => {
      expect(await result.current.remove()).toBe(false);
    });
    expect(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)).toBe(recreated);
  });

  it('壊れた保存データは「消す」で消せる (作り直すための出口)', async () => {
    window.localStorage.setItem(STORE_GAS_WALLET_STORAGE_KEY, '{broken');
    const { result } = renderHook(() => useStoreGasWallet());
    await waitFor(() => expect(result.current.walletState).toEqual({ state: 'corrupt' }));
    await act(async () => {
      expect(await result.current.remove()).toBe(true);
    });
    expect(result.current.walletState).toEqual({ state: 'none' });
  });

  it('送ってから時間のたった補充の記録は、取引が入っていれば、残高を読み直してから片付ける', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    rpc.balance = 5n * 10n ** 17n; // 補充が入った後の残高
    attachStoreGasTopUpHash({ id: 'old', address, chainId: 80002 }, TX as `0x${string}`, Date.now() - 11 * 60_000);
    attachStoreGasTopUpHash({ id: 'new', address, chainId: 80002 }, TX as `0x${string}`, Date.now());
    await act(async () => {
      await result.current.refresh();
    });
    expect(liveStoreGasTopUps(address).map((r) => r.id)).toEqual(['new']); // 新しい記録は補充の欄に任せる
    expect(result.current.chains[0]?.balance).toBe(5n * 10n ** 17n);
  });

  it('送り手の nonce が消費されたのに receipt が無い補充は、消さずに「確かめられていない」(警告) にし、receipt が見えたら片付ける (A5/G3・P1-3)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    rpc.receiptStatus = null;
    const at = Date.now() - 11 * 60_000; // 1 日たっていない (途中) 記録
    attachStoreGasTopUpHash({ id: 'sent', address, chainId: 80002, from: DEST, nonce: 7 }, TX as `0x${string}`, at);
    rpc.txCount = 7; // まだ消費されていない → 途中のまま
    await act(async () => {
      await result.current.refresh();
    });
    expect(liveStoreGasTopUps(address).map((r) => r.id)).toEqual(['sent']);
    expect(result.current.staleTopUps).toEqual([]);
    rpc.txCount = 8; // 消費されたが receipt が無い (置き換えの可能性・ノードの食い違いの可能性)
    await act(async () => {
      await result.current.refresh();
    });
    // 記録は消えず、途中 → 警告に変わる (鍵の削除は警告つきで可)
    expect(liveStoreGasTopUps(address)).toEqual([]);
    expect(result.current.staleTopUps).toEqual([expect.objectContaining({ id: 'sent', hash: TX, suspect: true })]);
    // 別のノードで receipt が見えたら、通常どおり片付く
    rpc.receiptStatus = '0x1';
    await act(async () => {
      await result.current.refresh();
    });
    expect(staleStoreGasTopUps(address)).toEqual([]);
    expect(result.current.staleTopUps).toEqual([]);
  });

  it('1 日たっても結果の出ない補充: 送り手と nonce が無ければ tx から同じ組で覚える・確かめられなければ警告つきで消せる (記録も片付く)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    rpc.receiptStatus = null;
    const at = Date.now() - TOPUP_SENT_TTL_MS - 60_000;
    attachStoreGasTopUpHash({ id: 'stale', address, chainId: 80002 }, TX as `0x${string}`, at);
    rpc.txByHash = { nonce: 7 };
    rpc.txCount = 7;
    await act(async () => {
      await result.current.refresh();
    });
    // 組の読み取りは待たない付帯処理なので、記録に足されるのを待つ
    await waitFor(() => expect(result.current.staleTopUps[0]).toMatchObject({ id: 'stale', nonce: 7, at }));
    expect(result.current.staleTopUps[0].from?.toLowerCase()).toBe(DEST.toLowerCase());
    // 消すのは止めない (警告は画面が出す)。消したら、その鍵の記録は片付ける
    await act(async () => {
      expect(await result.current.remove(result.current.staleTopUps)).toBe(true);
    });
    expect(staleStoreGasTopUps(address)).toEqual([]);
    expect(result.current.staleTopUps).toEqual([]);
  });

  it('receipt の判定は、送り手と nonce を読む補助 RPC が返らなくても止まらない (片付けと後段の処理が進む) (2 回目 P2)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    rpc.hangTx = true; // eth_getTransactionByHash が永久に返らない
    rpc.receiptStatus = '0x1';
    attachStoreGasTopUpHash({ id: 'old', address, chainId: 80002 }, TX as `0x${string}`, Date.now() - 11 * 60_000);
    const outcome = await act(async () =>
      Promise.race([
        result.current.refresh().then(() => 'done'),
        new Promise<string>((r) => setTimeout(() => r('timeout'), 1_500)),
      ]),
    );
    expect(outcome).toBe('done');
    expect(liveStoreGasTopUps(address)).toEqual([]);
    expect(staleStoreGasTopUps(address)).toEqual([]);
  });

  it('同じタブで hash を保存した記録も (手動の読み直しなしで) 1 日の境界で警告に変わる (2 回目 P2)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // 記録が無い状態で開いたタブで、あと 5 秒で 1 日になる記録を保存する (storage イベントは自タブに出ない)
      attachStoreGasTopUpHash(
        { id: 'same-tab', address, chainId: 80002 },
        TX as `0x${string}`,
        Date.now() - TOPUP_SENT_TTL_MS + 5_000,
      );
      expect(result.current.staleTopUps).toEqual([]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_000);
      });
      expect(result.current.staleTopUps.map((r) => r.id)).toEqual(['same-tab']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('消すときは、クリック時に見せていた記録の集合を渡し、ロック待ちの間に増えた・変わった記録があれば消さない (2 回目 P1)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    attachStoreGasTopUpHash({ id: 'a', address, chainId: 80002 }, TX as `0x${string}`, Date.now() - TOPUP_SENT_TTL_MS - 1);
    act(() => {
      result.current.refreshStaleTopUps();
    });
    const seen = result.current.staleTopUps;
    expect(seen.map((r) => r.id)).toEqual(['a']);
    // クリック後 (ロック待ちの間) に別の記録が増え、storage イベントで一覧も更新された
    attachStoreGasTopUpHash({ id: 'b', address, chainId: 80002 }, TX as `0x${string}`, Date.now() - TOPUP_SENT_TTL_MS - 1);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'openpay:store-gas-wallet:topup:v2' }));
    });
    expect(result.current.staleTopUps).toHaveLength(2);
    await act(async () => {
      expect(await result.current.remove(seen)).toBe(false);
    });
    expect(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)).not.toBeNull();
    // 状態が変わった (置き換えの可能性の印) 記録も、見せ直すまで消さない
    const seen2 = result.current.staleTopUps;
    markStoreGasTopUpSuspect('a');
    await act(async () => {
      expect(await result.current.remove(seen2)).toBe(false);
    });
    act(() => {
      result.current.refreshStaleTopUps();
    });
    await act(async () => {
      expect(await result.current.remove(result.current.staleTopUps)).toBe(true);
    });
  });

  it('同じタブで 1 日の境界をまたいだら、警告の一覧を自動で更新する (P2)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // あと 5 秒で 1 日になる、送った記録
      attachStoreGasTopUpHash(
        { id: 'edge', address, chainId: 80002 },
        TX as `0x${string}`,
        Date.now() - TOPUP_SENT_TTL_MS + 5_000,
      );
      rpc.receiptStatus = null;
      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.staleTopUps).toEqual([]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_000);
      });
      expect(result.current.staleTopUps.map((r) => r.id)).toEqual(['edge']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('消すときは記録を読み直し、まだ警告に出していない「確かめられていない」補充があれば消さない (古い state で消さない) (P2)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    // 画面に知らせないまま (同じタブ・イベントなし) 1 日を過ぎた記録ができた
    attachStoreGasTopUpHash({ id: 'late', address, chainId: 80002 }, TX as `0x${string}`, Date.now() - TOPUP_SENT_TTL_MS - 1);
    expect(result.current.staleTopUps).toEqual([]);
    await act(async () => {
      expect(await result.current.remove()).toBe(false);
    });
    expect(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)).not.toBeNull();
    // 読み直したので警告に出る
    expect(result.current.staleTopUps.map((r) => r.id)).toEqual(['late']);
    // 削除確認を開く時点の読み直し (画面が呼ぶ) でも、知らせていない記録を拾う
    attachStoreGasTopUpHash({ id: 'late2', address, chainId: 80002 }, TX as `0x${string}`, Date.now() - TOPUP_SENT_TTL_MS - 1);
    act(() => {
      result.current.refreshStaleTopUps();
    });
    expect(result.current.staleTopUps.map((r) => r.id).sort()).toEqual(['late', 'late2']);
    // 警告に出した上でなら消せる (記録も片付く)
    await act(async () => {
      expect(await result.current.remove(result.current.staleTopUps)).toBe(true);
    });
    expect(staleStoreGasTopUps(address)).toEqual([]);
  });

  it('溢れて明細を捨てた未確認の補充も、要約として警告に残り、見せてからでないと消せない (3 回目 P1)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    rpc.receiptStatus = null;
    const old = Date.now() - TOPUP_SENT_TTL_MS - 60_000;
    for (let i = 0; i < TOPUP_MAX_UNRESOLVED + 1; i += 1) {
      attachStoreGasTopUpHash({ id: `h${i}`, address, chainId: 80002 }, `0x${(i + 1).toString(16).padStart(64, '0')}`, old + i * 1_000);
    }
    reserveStoreGasTopUp(address, 80002); // 整理 → h0 は要約へ
    finishStoreGasTopUp(liveStoreGasTopUps(address)[0].id); // いま置いた確認中の記録は片付ける
    // 残った明細がすべて receipt で片付く
    rpc.receiptStatus = '0x1';
    await act(async () => {
      await result.current.refresh();
    });
    expect(staleStoreGasTopUps(address).filter((r) => r.hash)).toEqual([]);
    // 要約は残り、見せずには消せない
    expect(result.current.staleTopUps).toEqual([expect.objectContaining({ overflow: 1, at: old })]);
    await act(async () => {
      expect(await result.current.remove([])).toBe(false);
    });
    expect(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)).not.toBeNull();
    await act(async () => {
      expect(await result.current.remove(result.current.staleTopUps)).toBe(true);
    });
    expect(staleStoreGasTopUps(address)).toEqual([]);
  });

  it('先頭の記録の nonce RPC が返らなくても、後続の記録の receipt 確認と片付けは進む (3 回目 P2)', async () => {
    const { result } = await setup();
    const address = result.current.address!;
    const TX2 = `0x${'ef'.repeat(32)}` as `0x${string}`;
    rpc.hangCount = true; // eth_getTransactionCount が永久に返らない
    rpc.receiptByHash = { [TX]: null, [TX2]: '0x1' };
    const at = Date.now() - 11 * 60_000;
    attachStoreGasTopUpHash({ id: 'first', address, chainId: 80002, from: DEST, nonce: 7 }, TX as `0x${string}`, at);
    attachStoreGasTopUpHash({ id: 'second', address, chainId: 80002 }, TX2, at + 1);
    const outcome = await act(async () =>
      Promise.race([
        result.current.refresh().then(() => 'done'),
        new Promise<string>((r) => setTimeout(() => r('timeout'), 1_500)),
      ]),
    );
    expect(outcome).toBe('done');
    expect(liveStoreGasTopUps(address).map((r) => r.id)).toEqual(['first']);
  });

  it('別のタブで鍵を消す・作り直すと読み直す (古いアドレスを見せたままにしない)', async () => {
    const { result } = await setup();
    const before = result.current.address;
    act(() => {
      window.localStorage.removeItem(STORE_GAS_WALLET_STORAGE_KEY);
      window.dispatchEvent(new StorageEvent('storage', { key: STORE_GAS_WALLET_STORAGE_KEY }));
    });
    expect(result.current.walletState).toEqual({ state: 'none' });
    expect(result.current.address).toBeNull();
    expect(before).not.toBeNull();
  });

  // 2026-12 の監査 R2-M-10: 引き出しの状態は画面の state にしか無く、確定待ちの間にリロードする・別のタブを開くと
  // 鍵を消せた (引き出しが落ちると、残高は鍵と一緒に失われる)。送った引き出しの記録で止める。
  describe('送った引き出しの記録 (リロードの後・別のタブでも鍵を消させない)', () => {
    it('確定した引き出しは記録を残さない (消せる)', async () => {
      const { result } = await setup();
      const address = result.current.address!;
      // 引き出しが返った時点 (後の残高の読み直しを待たない) で、記録は片付いている。
      let left: unknown = null;
      await act(async () => {
        await result.current.withdraw(80002, DEST);
        left = pendingStoreGasWithdraws(address);
      });
      expect(left).toEqual([]);
      expect(result.current.withdrawStatus).toEqual({ phase: 'confirmed', chainId: 80002, hash: TX });
      expect(pendingStoreGasWithdraws(address)).toEqual([]);
      await waitFor(() => expect(result.current.removeBlocked).toBe(false));
    });

    it('取り消された (revert) 引き出しも、結果が出たので記録を残さない', async () => {
      rpc.receiptStatus = '0x0';
      const { result } = await setup();
      await act(async () => {
        await result.current.withdraw(80002, DEST);
      });
      expect(result.current.withdrawStatus).toEqual({ phase: 'reverted', chainId: 80002, hash: TX });
      expect(pendingStoreGasWithdraws(result.current.address!)).toEqual([]);
    });

    it('確定を確かめられなかった引き出しは記録に残り、リロードの後 (新しい画面) も消せない → receipt が見えたら消せる', async () => {
      rpc.receiptStatus = null; // receipt が見つからない → 確定待ちの時間切れ → 不明
      const first = await setup();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        let pending: Promise<unknown> = Promise.resolve();
        act(() => {
          pending = first.result.current.withdraw(80002, DEST);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(120_000);
          await pending;
        });
      } finally {
        vi.useRealTimers();
      }
      const address = first.result.current.address!;
      expect(pendingStoreGasWithdraws(address)).toMatchObject([{ address, chainId: 80002, hash: TX }]);
      first.unmount();

      // リロード: 画面の state (withdrawStatus) は消えるが、記録が止める。
      const { result } = renderHook(() => useStoreGasWallet());
      await waitFor(() => expect(result.current.address).toBe(address));
      expect(result.current.withdrawStatus).toEqual({ phase: 'idle' });
      await waitFor(() => expect(result.current.removeBlocked).toBe(true));
      expect(result.current.pendingWithdraws).toMatchObject([{ chainId: 80002, hash: TX }]);
      await act(async () => {
        expect(await result.current.remove()).toBe(false);
      });
      expect(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)).not.toBeNull();

      // 残高を読み直して receipt が見えたら、残高を読み直してから記録を片付け、消せるようになる。
      // その残高の読み直しを止めている間は、receipt が見えていても記録は残り、消せない。
      rpc.receiptStatus = '0x1';
      rpc.calls.length = 0;
      let releaseBalance!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseBalance = resolve;
      });
      const sawReceipt = () =>
        rpc.calls.some((c) => c.method === 'eth_getTransactionReceipt' && (c.params as unknown[])[0] === TX);
      // receipt を読んだ後の残高 (記録を片付ける前の読み直し) だけを止める。
      let held = 0;
      rpc.hold = {
        address,
        get gate() {
          if (!sawReceipt()) return Promise.resolve();
          held += 1;
          return gate;
        },
      };
      let refreshing: Promise<void> = Promise.resolve();
      act(() => {
        refreshing = result.current.refresh();
      });
      await waitFor(() => expect(held).toBeGreaterThan(0));
      expect(pendingStoreGasWithdraws(address)).toHaveLength(1);
      expect(result.current.removeBlocked).toBe(true);
      await act(async () => {
        releaseBalance();
        await refreshing;
      });
      rpc.hold = null;
      expect(pendingStoreGasWithdraws(address)).toEqual([]);
      expect(result.current.removeBlocked).toBe(false);
      await act(async () => {
        expect(await result.current.remove()).toBe(true);
      });
    });

    // viem の待ちは、同じ nonce の別の取引 (別のタブのやり直し・会計の送信) が確定すると、その receipt を返す。
    it('待ちが別の取引の receipt を返したら「戻しました」と言わない (hash なしの不明 → 残高を読めたら解ける)・記録は片付ける', async () => {
      const { result } = await setup();
      const address = result.current.address!;
      rpc.receiptHash = `0x${'ef'.repeat(32)}`;
      let returned: unknown = null;
      let left: unknown = null;
      await act(async () => {
        returned = await result.current.withdraw(80002, DEST);
        left = pendingStoreGasWithdraws(address);
      });
      expect(returned).toEqual({ phase: 'unknown', chainId: 80002 });
      // この引き出しはもう載らないので、記録は残さない (30 分の「消せない」を残さない)。
      expect(left).toEqual([]);
      // 残高を読めた時点で解ける (残っていれば「消す」の確認で出る)。
      await waitFor(() => expect(result.current.withdrawStatus).toEqual({ phase: 'idle' }));
      expect(result.current.removeBlocked).toBe(false);
    });

    it('ガス価格を読めなくても、receipt と残高が読めれば記録を片付ける', async () => {
      const { result } = await setup();
      const address = result.current.address!;
      act(() => {
        noteStoreGasWithdraw({ address, chainId: 80002, hash: TX as `0x${string}`, at: Date.now() });
      });
      await waitFor(() => expect(result.current.removeBlocked).toBe(true));
      rpc.failGasPrice = true;
      await act(async () => {
        await result.current.refresh();
      });
      expect(pendingStoreGasWithdraws(address)).toEqual([]);
      // 前に読めたガス価格は残す。
      expect(result.current.chains[0]).toMatchObject({ balance: 10n ** 18n, gasPrice: 30n * 10n ** 9n });
    });

    it('記録がある間は、画面に戻ってきたときに読み直す (リロードの後に確定した引き出しを、期限まで待たせない)', async () => {
      const { result } = await setup();
      const address = result.current.address!;
      // 記録が無い間は、画面に戻っても読み直さない (待っていないときの RPC を増やさない)。
      await waitFor(() => expect(result.current.chains[0]?.balance).toBe(10n ** 18n));
      rpc.calls.length = 0;
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(rpc.calls).toHaveLength(0);

      rpc.receiptStatus = null;
      act(() => {
        noteStoreGasWithdraw({ address, chainId: 80002, hash: TX as `0x${string}`, at: Date.now() });
      });
      await waitFor(() => expect(result.current.removeBlocked).toBe(true));
      // 「取引を見る」で確定を見て、画面に戻る。
      rpc.receiptStatus = '0x1';
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => expect(pendingStoreGasWithdraws(address)).toEqual([]));
      await waitFor(() => expect(result.current.removeBlocked).toBe(false));
    });

    it('別のタブが記録を書いた・片付けたら、このタブも残高を読み直す (古い残高のまま消す確認を出さない)', async () => {
      const { result } = await setup();
      await waitFor(() => expect(result.current.chains[0]?.balance).toBe(10n ** 18n));
      rpc.balance = 5n * 10n ** 17n;
      rpc.calls.length = 0;
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: STORE_GAS_WITHDRAW_KEY }));
      });
      await waitFor(() => expect(result.current.chains[0]?.balance).toBe(5n * 10n ** 17n));
      // ほかの鍵の storage イベントでは読み直さない。
      rpc.calls.length = 0;
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: 'something-else' }));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(rpc.calls.filter((c) => c.method === 'eth_getBalance')).toHaveLength(0);
    });

    it('receipt がまだ無い間は、読み直しても記録は残る (消せないまま)', async () => {
      const { result } = await setup();
      const address = result.current.address!;
      rpc.receiptStatus = null;
      act(() => {
        noteStoreGasWithdraw({ address, chainId: 80002, hash: TX as `0x${string}`, at: Date.now() });
      });
      await waitFor(() => expect(result.current.removeBlocked).toBe(true));
      await act(async () => {
        await result.current.refresh();
      });
      expect(pendingStoreGasWithdraws(address)).toHaveLength(1);
      expect(result.current.removeBlocked).toBe(true);
    });

    it('別のタブが送った直後 (このタブの表示が古い) でも、消す時点で記録を読み直して止める', async () => {
      const { result } = await setup();
      const address = result.current.address!;
      rpc.receiptStatus = null;
      // 別のタブの書き込み (このタブには storage イベントがまだ届いていない = 表示は「消せる」のまま)。
      window.localStorage.setItem(
        STORE_GAS_WITHDRAW_KEY,
        JSON.stringify({ [`${address.toLowerCase()}:80002`]: { address, chainId: 80002, hash: TX, at: Date.now() } }),
      );
      expect(result.current.removeBlocked).toBe(false);
      await act(async () => {
        expect(await result.current.remove()).toBe(false);
      });
      expect(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)).not.toBeNull();
      // storage イベントが届くと、表示も「消せない」になる。
      act(() => {
        window.dispatchEvent(new StorageEvent('storage', { key: STORE_GAS_WITHDRAW_KEY }));
      });
      expect(result.current.removeBlocked).toBe(true);
    });

    it('期限 (30 分) を過ぎた記録は止めない (落ちた取引で、鍵を永久に消せなくしない)', async () => {
      const { result } = await setup();
      const address = result.current.address!;
      rpc.receiptStatus = null;
      act(() => {
        noteStoreGasWithdraw({ address, chainId: 80002, hash: TX as `0x${string}`, at: Date.now() - WITHDRAW_BLOCK_TTL_MS - 1 });
      });
      expect(result.current.removeBlocked).toBe(false);
      await act(async () => {
        expect(await result.current.remove()).toBe(true);
      });
    });

    it('開いたままのタブでも、記録の期限が来たら「消せない」が外れる', async () => {
      const { result } = await setup();
      const address = result.current.address!;
      rpc.receiptStatus = null;
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        act(() => {
          noteStoreGasWithdraw({ address, chainId: 80002, hash: TX as `0x${string}`, at: Date.now() });
        });
        expect(result.current.removeBlocked).toBe(true);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(WITHDRAW_BLOCK_TTL_MS + 2_000);
        });
        expect(result.current.removeBlocked).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('記録を保存できなくても、引き出しは続ける (記録は付帯・残りを戻す本体を止めない)', async () => {
      const { result } = await setup();
      const realSetItem = Storage.prototype.setItem;
      const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === STORE_GAS_WITHDRAW_KEY) throw new Error('quota');
        return realSetItem.call(this, k, v);
      });
      try {
        await act(async () => {
          await result.current.withdraw(80002, DEST);
        });
      } finally {
        spy.mockRestore();
      }
      expect(result.current.withdrawStatus).toEqual({ phase: 'confirmed', chainId: 80002, hash: TX });
    });
  });

  it('消すと鍵も残高表示も消える', async () => {
    const { result } = await setup();
    await act(async () => {
      expect(await result.current.remove()).toBe(true);
    });
    expect(result.current.walletState).toEqual({ state: 'none' });
    expect(window.localStorage.getItem(STORE_GAS_WALLET_STORAGE_KEY)).toBeNull();
  });
});
