// 「接続中のウォレットから補充」: お店のウォレット (wagmi) から、ガス用ウォレットへガス代のトークンを送る。
// 操作の記録 (lib/storeGasTopUp.ts) で、二重に送らない・届く途中の宛先を消さない・画面を離れても続きを見る・
// 取り消しや別の宛先への置き換えを「補充しました」と言わない、を確かめる。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Address } from 'viem';
import { renderWithIntl as render } from '../_helpers/i18n';

type Receipt = {
  data: { status: 'success' | 'reverted'; transactionHash: string } | undefined;
  isError: boolean;
};
type ReceiptArgs = {
  hash?: string;
  chainId?: number;
  onReplaced?: (r: {
    reason: string;
    replacedTransaction?: { to: string | null };
    transaction: { to: string | null; value: bigint; hash?: string };
  }) => void;
};
const w = vi.hoisted(() => ({
  account: { address: undefined as string | undefined, isConnected: false, chainId: undefined as number | undefined },
  balance: undefined as { value: bigint } | undefined,
  sendAsync: vi.fn(),
  // switchChain の呼び出しと、押したときの失敗 (tests/_helpers/switchChainStub.ts)。
  switch: { switchChain: vi.fn(), error: null as Error | null, hold: false, release: () => {} },
  receipt: { data: undefined, isError: false } as Receipt,
  receiptArgs: [] as ReceiptArgs[],
  rawReceipt: vi.fn(),
  rawTx: vi.fn(),
}));
vi.mock('wagmi', async () => {
  const { useSwitchChainStub } = await import('../_helpers/switchChainStub');
  return {
    useAccount: () => w.account,
    useBalance: () => ({ data: w.balance }),
    useSwitchChain: () => useSwitchChainStub(w.switch),
    useSendTransaction: () => ({ sendTransactionAsync: w.sendAsync }),
    useWaitForTransactionReceipt: (args: ReceiptArgs) => {
      w.receiptArgs.push(args);
      return args.hash ? w.receipt : { data: undefined, isError: false };
    },
    usePublicClient: () => ({ getTransactionReceipt: w.rawReceipt, getTransaction: w.rawTx }),
  };
});

// jsdom に Web Locks は無い。本番の端末と同じく「ある」前提で動かし、無い端末のテストだけ外す (G11)。
function stubLocks() {
  Object.defineProperty(window.navigator, 'locks', {
    configurable: true,
    value: { request: (_name: string, fn: () => unknown) => fn() },
  });
}
function removeLocks() {
  delete (window.navigator as { locks?: unknown }).locks;
}

import { StoreGasWalletTopUp } from '@/components/StoreGasWalletTopUp';
import { createStoreGasWallet, loadStoreGasWallet } from '@/lib/storeGasWallet';
import { logger } from '@/lib/logger';
import {
  TOPUP_HEARTBEAT_MS,
  attachStoreGasTopUpHash,
  liveStoreGasTopUps,
  reserveStoreGasTopUp,
  staleStoreGasTopUps,
} from '@/lib/storeGasTopUp';

const SHOP = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const OTHER = '0x1111111111111111111111111111111111111111';
const TX = `0x${'ab'.repeat(32)}` as const;
const TX2 = `0x${'cd'.repeat(32)}` as const;
const TX3 = `0x${'ef'.repeat(32)}` as const;
const chainState = (id: number, name: string) => ({
  chainId: id,
  chain: { id, name } as never,
  active: true,
  balance: 0n,
  gasPrice: 1n,
  readFailed: false,
});
const AMOY = chainState(80002, 'Polygon Amoy');
const FUJI = chainState(43113, 'Avalanche Fuji');

let gas: Address;
function show(chains = [AMOY]) {
  const props = { onDone: vi.fn(), onPendingChange: vi.fn() };
  const ui = () => <StoreGasWalletTopUp chains={chains} gasAddress={gas} {...props} />;
  const r = render(ui());
  return { ...props, rerender: () => r.rerender(ui()), unmount: r.unmount };
}
const sendButton = () => screen.getByRole('button', { name: /を送る/ });
const records = () => liveStoreGasTopUps(gas);
// 置き換えられた側の取引 (元) は、指定が無ければガス用ウォレットへの直接の送金。
type ReplacedArg = Parameters<NonNullable<(typeof w.receiptArgs)[number]['onReplaced']>>[0];
const lastReplaced = () => {
  const fn = w.receiptArgs.filter((a) => a.hash).at(-1)!.onReplaced!;
  return (r: ReplacedArg) => fn({ replacedTransaction: { to: gas }, ...r });
};

describe('StoreGasWalletTopUp', () => {
  beforeEach(() => {
    window.localStorage.clear();
    createStoreGasWallet();
    const s = loadStoreGasWallet();
    if (s.state !== 'ok') throw new Error('setup');
    gas = s.info.address;
    w.account = { address: SHOP, isConnected: true, chainId: 80002 };
    w.balance = { value: 10n ** 19n };
    w.sendAsync.mockReset().mockResolvedValue(TX);
    w.switch.switchChain.mockReset();
    w.switch.error = null;
    w.switch.hold = false;
    w.switch.release = () => {};
    w.receipt = { data: undefined, isError: false };
    w.receiptArgs = [];
    w.rawReceipt.mockReset().mockRejectedValue(new Error('not found'));
    w.rawTx.mockReset().mockResolvedValue({ nonce: 5, from: SHOP });
    stubLocks();
  });

  it('未接続なら、右上で接続するよう案内するだけ (送る欄は出さない)', () => {
    w.account = { address: undefined, isConnected: false, chainId: undefined };
    show();
    expect(screen.getByText(/右上の「接続」でお店のウォレットをつなぐと/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /を送る/ })).toBeNull();
  });

  it('既定額は目安の下限・保存されている鍵と同じ宛先へ送る・送る前に記録を置き、送ったら tx を記録に残す', async () => {
    let duringApproval: ReturnType<typeof records> = [];
    w.sendAsync.mockImplementation(async () => {
      duringApproval = records();
      return TX;
    });
    show();
    expect(screen.getByRole('textbox', { name: '送る額 (POL)' })).toHaveValue('1');
    expect(screen.getByText(/目安 1〜2 POL・1 回 2 POL まで/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '1 POL を送る' }));
    });
    expect(w.sendAsync).toHaveBeenCalledWith({ to: gas, value: 10n ** 18n, chainId: 80002 });
    expect(duringApproval).toHaveLength(1);
    expect(duringApproval[0].hash).toBeUndefined();
    expect(records()[0]).toMatchObject({ hash: TX, chainId: 80002 });
    // 送り手と nonce は同じ tx から読んだ組だけを残す (1 日たっても、nonce の消費で置き換えの可能性を確かめられる)
    await waitFor(() => expect(records()[0]).toMatchObject({ from: SHOP, nonce: 5 }));
    expect(w.rawTx).toHaveBeenCalledWith({ hash: TX });
  });

  it('送り手は画面の接続先ではなく、送った tx の from (ロック待ちの間に接続先を変えても、別の財布の nonce と組にしない) (P1-1)', async () => {
    // 画面の接続先は SHOP のまま、実際に送った tx の from は OTHER (wagmi は送信時の接続先から送る)
    w.rawTx.mockResolvedValue({ nonce: 5, from: OTHER });
    show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() => expect(records()[0]).toMatchObject({ hash: TX, from: OTHER, nonce: 5 }));
  });

  it('hash が返った瞬間に記録へ残し、送り手と nonce の読み取りが終わらなくても追跡を巻き込まない (P1-2)', async () => {
    let release!: () => void;
    w.rawTx.mockImplementation(
      () => new Promise<{ nonce: number; from: string }>((r) => { release = () => r({ nonce: 5, from: SHOP }); }),
    );
    show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    // 読み取りが終わる前から hash 付きの記録 (タブを閉じても「送った」として残る)
    expect(records()[0]).toMatchObject({ hash: TX });
    expect(records()[0].nonce).toBeUndefined();
    expect(screen.getByRole('status')).toHaveTextContent('送っています。確定を待っています');
    await act(async () => {
      release();
    });
    await waitFor(() => expect(records()[0]).toMatchObject({ hash: TX, from: SHOP, nonce: 5 }));
  });

  it('送った直後に tx を読めなくても (RPC にまだ届いていない)、hash だけ残して送る本体は止めない', async () => {
    w.rawTx.mockRejectedValue(new Error('not found'));
    show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(records()[0]).toMatchObject({ hash: TX });
    expect(records()[0].from).toBeUndefined();
    expect(records()[0].nonce).toBeUndefined();
    expect(screen.getByRole('status')).toHaveTextContent('送っています。確定を待っています');
  });

  it('Web Locks の無いブラウザでは補充しない (別のタブとの同時操作を止められない・理由を出す)', () => {
    removeLocks();
    try {
      show();
      expect(sendButton()).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('このブラウザでは補充できません');
    } finally {
      stubLocks();
    }
  });

  it('二度押ししても 1 回だけ送る (描画やロック待ちの前に止める)', async () => {
    let approve!: (h: string) => void;
    w.sendAsync.mockImplementation(() => new Promise((r) => { approve = r; }));
    show();
    const button = sendButton();
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(w.sendAsync).toHaveBeenCalledTimes(1);
    await act(async () => {
      approve(TX);
    });
  });

  it('別のタブで鍵が作り直されていたら送らない (古いアドレスへ送らない)', async () => {
    show();
    window.localStorage.clear();
    createStoreGasWallet();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(w.sendAsync).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('ガス用ウォレットが変わりました');
  });

  it('別の画面で同じ宛先への補充が途中なら、送らせない (その旨を出す)', () => {
    reserveStoreGasTopUp(gas, 80002);
    const v = show();
    expect(screen.getByRole('status')).toHaveTextContent('別の画面（または再読み込みの前）で、ウォレットの確認中の補充があります。');
    expect(sendButton()).toBeDisabled();
    expect(v.onPendingChange).toHaveBeenLastCalledWith(true);
  });

  it('確認中・結果待ちの間は、次の送信・額・チェーンを変えさせない', async () => {
    let approve!: (h: string) => void;
    w.sendAsync.mockImplementation(() => new Promise((r) => { approve = r; }));
    show([AMOY, FUJI]);
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(screen.getByRole('status')).toHaveTextContent('ウォレットで確認してください');
    expect(sendButton()).toBeDisabled();
    expect(screen.getByRole('textbox', { name: '送る額 (POL)' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: '補充するチェーン' })).toBeDisabled();
    await act(async () => {
      approve(TX);
    });
    expect(screen.getByRole('status')).toHaveTextContent('送っています。確定を待っています');
    expect(sendButton()).toBeDisabled();
  });

  it('画面を離れた後にウォレットで確認されても tx を記録に残し、戻ったら続きを見て結果を出す', async () => {
    let approve!: (h: string) => void;
    w.sendAsync.mockImplementation(() => new Promise((r) => { approve = r; }));
    const first = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    first.unmount();
    await act(async () => {
      approve(TX);
    });
    expect(records()[0]).toMatchObject({ hash: TX });
    // 戻る
    const again = show();
    expect(screen.getByRole('status')).toHaveTextContent('送っています。確定を待っています');
    expect(sendButton()).toBeDisabled();
    w.receipt = { data: { status: 'success', transactionHash: TX }, isError: false };
    await act(async () => {
      again.rerender();
    });
    expect(screen.getByRole('status')).toHaveTextContent('補充しました。');
    expect(screen.getByRole('link', { name: '取引を見る' }).getAttribute('href')).toContain(TX);
    expect(records()).toHaveLength(0);
    expect(again.onDone).toHaveBeenCalledTimes(1);
    again.rerender();
    expect(again.onDone).toHaveBeenCalledTimes(1);
  });

  it('確定の確認が失敗したら receipt を直接読む: 取引の失敗 (revert) なら結果にする・見つからなければ途中のまま', async () => {
    attachStoreGasTopUpHash({ id: 'a', address: gas, chainId: 80002 }, TX);
    w.receipt = { data: undefined, isError: true };
    w.rawReceipt.mockRejectedValue(new Error('not found'));
    const v = show();
    await waitFor(() => expect(w.rawReceipt).toHaveBeenCalled());
    expect(screen.getByRole('alert')).toHaveTextContent('送った取引の結果をまだ確かめられません');
    expect(sendButton()).toBeDisabled();
    expect(records()).toHaveLength(1);
    w.rawReceipt.mockResolvedValue({ status: 'reverted', transactionHash: TX });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '結果を確かめ直す' }));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('補充に失敗しました');
    expect(records()).toHaveLength(0);
    expect(v.onDone).toHaveBeenCalledTimes(1);
  });

  it('ウォレットでの置き換え: 取り消し・別の宛先なら「補充しました」と言わない・同じ宛先への額の変更は補充', async () => {
    for (const [reason, to, value, text] of [
      ['cancelled', SHOP, 0n, 'ウォレットで取り消されました。補充されていません。'],
      ['replaced', OTHER, 10n ** 18n, 'ウォレットで別の取引に置き換えられました。補充されていません。'],
      ['replaced', null, 10n ** 18n, 'ウォレットで別の取引に置き換えられました。補充されていません。'],
      ['replaced', 'GAS', 5n * 10n ** 17n, '補充しました。'],
      ['repriced', 'GAS', 10n ** 18n, '補充しました。'],
    ] as const) {
      window.localStorage.removeItem('openpay:store-gas-wallet:topup:v2');
      w.receipt = { data: undefined, isError: false };
      const v = show();
      await act(async () => {
        fireEvent.click(sendButton());
      });
      act(() => {
        lastReplaced()({ reason, transaction: { to: to === 'GAS' ? gas : to, value } });
      });
      w.receipt = { data: { status: 'success', transactionHash: TX2 }, isError: false };
      await act(async () => {
        v.rerender();
      });
      expect(screen.getByText(text)).toBeTruthy();
      expect(records()).toHaveLength(0);
      cleanup();
    }
  });

  // 2026-12 の監査 R2-M-10: 置き換えの理由は画面のメモリにしか無く、リロードの後・別のタブは、置き換え先の成功の
  // receipt を「補充しました。」と出していた。置き換え先がこの補充でないことを記録に残す。
  it('置き換えの後に画面を開き直しても (メモリの理由が無くても)、取り消し・別の宛先を「補充しました」と言わない', async () => {
    for (const [reason, to, value, replacedBy, text] of [
      ['cancelled', SHOP, 0n, 'cancelled', 'ウォレットで取り消されました。補充されていません。'],
      ['replaced', OTHER, 10n ** 18n, 'replaced', 'ウォレットで別の取引に置き換えられました。補充されていません。'],
      ['replaced', 'GAS', 5n * 10n ** 17n, undefined, '補充しました。'],
      ['repriced', 'GAS', 10n ** 18n, undefined, '補充しました。'],
    ] as const) {
      window.localStorage.removeItem('openpay:store-gas-wallet:topup:v2');
      w.receipt = { data: undefined, isError: false };
      show();
      await act(async () => {
        fireEvent.click(sendButton());
      });
      await act(async () => {
        lastReplaced()({ reason, transaction: { to: to === 'GAS' ? gas : to, value, hash: TX2, from: SHOP, nonce: 9 } as never });
      });
      // 記録は置き換え先の tx と、置き換え先がこの補充でないこと (補充のままなら印は付けない)。
      expect(records()[0]).toMatchObject({ hash: TX2 });
      expect(records()[0]?.replacedBy).toBe(replacedBy);
      // 画面を閉じて開き直す (リロード・別のタブ)。置き換え先は成功の receipt。
      cleanup();
      w.receiptArgs = [];
      w.receipt = { data: { status: 'success', transactionHash: TX2 }, isError: false };
      await act(async () => {
        show();
      });
      expect(await screen.findByText(text)).toBeTruthy();
      if (replacedBy) expect(screen.queryByText('補充しました。')).toBeNull();
      expect(records()).toHaveLength(0);
      cleanup();
    }
  });

  // 記録への保存はロック待ちなので、同じ画面で続けて知らせが来たときは、このタブが見た前の結果 (メモリ) を引き継ぐ。
  it('同じ画面で、キャンセルの後に repriced の知らせが続いても、キャンセルのまま (保存を待たずに引き継ぐ)', async () => {
    const v = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    // 2 つの知らせを、保存 (ロック) を待たずに続けて受ける。
    act(() => {
      const replaced = lastReplaced();
      replaced({ reason: 'cancelled', transaction: { to: SHOP, value: 0n, hash: TX2, from: SHOP, nonce: 9 } as never });
      replaced({
        reason: 'repriced',
        replacedTransaction: { to: SHOP },
        transaction: { to: SHOP, value: 0n, hash: TX3, from: SHOP, nonce: 9 } as never,
      });
    });
    w.receipt = { data: { status: 'success', transactionHash: TX3 }, isError: false };
    await act(async () => {
      v.rerender();
    });
    expect(await screen.findByText('ウォレットで取り消されました。補充されていません。')).toBeTruthy();
    expect(screen.queryByText('補充しました。')).toBeNull();
  });

  it('キャンセルの取引のガス代を上げても (repriced)、キャンセルのまま (開き直した後)', async () => {
    const v = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await act(async () => {
      lastReplaced()({ reason: 'cancelled', transaction: { to: SHOP, value: 0n, hash: TX2, from: SHOP, nonce: 9 } as never });
    });
    expect(records()[0]).toMatchObject({ hash: TX2, replacedBy: 'cancelled' });
    // 開き直した後 (メモリの理由なし) に、キャンセルの取引がガス代だけ上げて置き換えられた。
    v.unmount();
    w.receiptArgs = [];
    await act(async () => {
      show();
    });
    await act(async () => {
      lastReplaced()({
        reason: 'repriced',
        replacedTransaction: { to: SHOP },
        transaction: { to: SHOP, value: 0n, hash: TX3, from: SHOP, nonce: 9 } as never,
      });
    });
    expect(records()[0]).toMatchObject({ hash: TX3, replacedBy: 'cancelled' });
    cleanup();
    w.receiptArgs = [];
    w.receipt = { data: { status: 'success', transactionHash: TX3 }, isError: false };
    await act(async () => {
      show();
    });
    expect(await screen.findByText('ウォレットで取り消されました。補充されていません。')).toBeTruthy();
    expect(screen.queryByText('補充しました。')).toBeNull();
  });

  // スマートウォレットの束ねた取引 (宛先は EntryPoint・額は 0)。束ね直しで中身が変わると viem は replaced と見るが、
  // 補充は入りうるので、外側の宛先と額で「補充されていません」と言わない (印も残さない)。
  it('置き換えられた取引がガス用ウォレットへの直接の送金でないとき (束ねた取引) は、置き換えの宛先と額で決めない', async () => {
    const v = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await act(async () => {
      lastReplaced()({
        reason: 'replaced',
        replacedTransaction: { to: OTHER },
        transaction: { to: OTHER, value: 0n, hash: TX2, from: SHOP, nonce: 9 } as never,
      });
    });
    expect(records()[0]).toMatchObject({ hash: TX2 });
    expect(records()[0]?.replacedBy).toBeUndefined();
    w.receipt = { data: { status: 'success', transactionHash: TX2 }, isError: false };
    await act(async () => {
      v.rerender();
    });
    expect(await screen.findByText('補充しました。')).toBeTruthy();
  });

  // 置き換えの保存はロック待ち。保存が入る前の古い記録 (印なし) を描いたままの画面が、結果を出すときに読み直す。
  it('結果を出す時点で記録を読み直す (描いた記録に印が無くても、保存された印で決める)', async () => {
    const v = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    const before = records()[0]!;
    expect(before.replacedBy).toBeUndefined();
    // 別のタブが置き換えを保存した (この画面にはまだ届いていない = storage イベントなしで直接書く)。
    const KEY = 'openpay:store-gas-wallet:topup:v2';
    const stored = JSON.parse(window.localStorage.getItem(KEY)!) as Record<string, Record<string, unknown>>;
    stored[before.id] = { ...stored[before.id], replacedBy: 'cancelled' };
    window.localStorage.setItem(KEY, JSON.stringify(stored));
    w.receipt = { data: { status: 'success', transactionHash: TX }, isError: false };
    await act(async () => {
      v.rerender();
    });
    expect(await screen.findByText('ウォレットで取り消されました。補充されていません。')).toBeTruthy();
    expect(screen.queryByText('補充しました。')).toBeNull();
  });

  it('ロック待ちの間に画面を閉じたら、送らず (ウォレットに依頼を出さず)、記録も残さない', async () => {
    // 1 回目のロック (補充の記録を置く) を待たせる。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    Object.defineProperty(window.navigator, 'locks', {
      configurable: true,
      value: {
        request: async (_name: string, fn: () => unknown) => {
          if (calls++ === 0) await gate;
          return fn();
        },
      },
    });
    const v = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(w.sendAsync).not.toHaveBeenCalled(); // まだロック待ち
    v.unmount();
    await act(async () => {
      release();
      await gate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(w.sendAsync).not.toHaveBeenCalled();
    expect(records()).toHaveLength(0);
    expect(staleStoreGasTopUps(gas)).toHaveLength(0);
  });

  it('置き換え先の取引が失敗 (revert) しても、置き換え先の receipt で結果を出す', async () => {
    const v = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await act(async () => {
      lastReplaced()({
        reason: 'repriced',
        transaction: { to: gas, value: 10n ** 18n, hash: TX2, from: SHOP, nonce: 9 } as never,
      });
    });
    // 記録の tx は置き換え先に変わる (画面を離れても置き換え先を見る)。送り手と nonce も置き換え先のもの
    expect(records()[0]).toMatchObject({ hash: TX2, from: SHOP, nonce: 9 });
    w.receipt = { data: undefined, isError: true }; // wagmi は revert を失敗で返す
    w.rawReceipt.mockImplementation(async ({ hash }: { hash: string }) => {
      if (hash !== TX2) throw new Error('not found');
      return { status: 'reverted', transactionHash: TX2 };
    });
    await act(async () => {
      v.rerender();
    });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('補充に失敗しました'));
    expect(records()).toHaveLength(0);
  });

  it('前の操作の置き換え (取り消し) を、次の操作の結果に持ち越さない', async () => {
    const v = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    act(() => {
      lastReplaced()({ reason: 'cancelled', transaction: { to: SHOP, value: 0n, hash: TX2 } as never });
    });
    w.receipt = { data: { status: 'success', transactionHash: TX2 }, isError: false };
    await act(async () => {
      v.rerender();
    });
    expect(screen.getByText('ウォレットで取り消されました。補充されていません。')).toBeTruthy();
    // 別の画面で始めた補充 (送った) を、この画面が続きから見る
    w.receipt = { data: undefined, isError: false };
    attachStoreGasTopUpHash({ id: 'other', address: gas, chainId: 80002 }, TX);
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'openpay:store-gas-wallet:topup:v2' }));
    });
    w.receipt = { data: { status: 'success', transactionHash: TX }, isError: false };
    await act(async () => {
      v.rerender();
    });
    expect(screen.getByText('補充しました。')).toBeTruthy();
  });

  it('送った tx を記録に残せなくても (端末の保存容量)、この画面で見張って結果を出す', async () => {
    const realSetItem = Storage.prototype.setItem;
    let calls = 0;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, val: string) {
      // 1 回目 (記録を置く) は通し、tx を残す 2 回目は失敗させる
      calls += 1;
      if (k === 'openpay:store-gas-wallet:topup:v2' && calls > 1) throw new Error('QuotaExceededError');
      return realSetItem.call(this, k, val);
    });
    try {
      const v = show();
      await act(async () => {
        fireEvent.click(sendButton());
      });
      expect(screen.getByRole('status')).toHaveTextContent('送っています。確定を待っています');
      expect(screen.getByRole('link', { name: '取引を見る' }).getAttribute('href')).toContain(TX);
      expect(sendButton()).toBeDisabled();
      w.receipt = { data: { status: 'success', transactionHash: TX }, isError: false };
      await act(async () => {
        v.rerender();
      });
      expect(screen.getByText('補充しました。')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('ウォレットで断ったら記録を片付けて元に戻す (失敗の表示は出さない)', async () => {
    w.sendAsync.mockRejectedValueOnce(new Error('User rejected the request.'));
    show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(records()).toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(sendButton()).not.toBeDisabled();
  });

  it('断った以外の失敗は「送れたか分からない」として記録を残す (送った後に応答を失った可能性・宛先の鍵を消させない) (A5/G2)', async () => {
    w.sendAsync.mockRejectedValueOnce(new Error('rpc down'));
    const v = show();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(screen.getByRole('alert')).toHaveTextContent('送れたかどうか確かめられませんでした');
    expect(screen.queryByRole('status')).toBeNull(); // 「ウォレットで確認してください…」は出さない
    expect(records()).toHaveLength(1);
    expect(records()[0].hash).toBeUndefined();
    // 「送れたか分からない」の印 (30 分の後も、消えずに警告として残る)
    expect(records()[0].unknown).toBe(true);
    expect(sendButton()).toBeDisabled();
    expect(v.onPendingChange).toHaveBeenLastCalledWith(true);
  });

  it('送信待ちの間に画面を離れ、その後 tx を記録に残せなくても、閉じた画面の heartbeat を残さない (2 回目 P2)', async () => {
    let approve!: (h: string) => void;
    w.sendAsync.mockImplementation(() => new Promise((r) => { approve = r; }));
    const realSetItem = Storage.prototype.setItem;
    // hash を含む書き込み (tx を残す) だけ失敗させる。確認中の記録の延長 (hash なし) は通す
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, val: string) {
      if (k === 'openpay:store-gas-wallet:topup:v2' && val.includes(TX)) throw new Error('QuotaExceededError');
      return realSetItem.call(this, k, val);
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const v = show();
      await act(async () => {
        fireEvent.click(sendButton());
      });
      v.unmount();
      await act(async () => {
        approve(TX);
      });
      const before = records()[0]?.at;
      expect(before).toBeDefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(TOPUP_HEARTBEAT_MS * 2 + 100);
      });
      // 閉じた画面が確認中の記録を延ばし続けない (延ばすと、補充と鍵の削除が止まったままになる)
      expect(records()[0]?.at).toBe(before);
    } finally {
      vi.useRealTimers();
      spy.mockRestore();
    }
  });

  it('画面を離れた後に送れて hash を記録に残せなくても、送る前に置いた「送れたか分からない」の印が残り、30 分後は警告に回る (3 回目 P1)', async () => {
    let approve!: (h: string) => void;
    w.sendAsync.mockImplementation(() => new Promise((r) => { approve = r; }));
    const realSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, val: string) {
      if (k === 'openpay:store-gas-wallet:topup:v2' && val.includes(TX)) throw new Error('QuotaExceededError');
      return realSetItem.call(this, k, val);
    });
    try {
      const v = show();
      await act(async () => {
        fireEvent.click(sendButton());
      });
      // 送る前から「送れたか分からない」の印つきで永続化されている
      expect(records()[0]).toMatchObject({ unknown: true });
      v.unmount();
      await act(async () => {
        approve(TX);
      });
      const rec = records()[0];
      expect(rec.hash).toBeUndefined();
      expect(rec.unknown).toBe(true);
      // 期限 (30 分) の後も消えず、警告に残る
      expect(staleStoreGasTopUps(gas, Date.now() + 31 * 60_000).map((r) => r.id)).toEqual([rec.id]);
    } finally {
      spy.mockRestore();
    }
  });

  it('ウォレットが応答しないまま画面を離れても、確認中の記録を延ばし続けない (unmount で heartbeat を止める) (3 回目 P2)', async () => {
    w.sendAsync.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const v = show();
      await act(async () => {
        fireEvent.click(sendButton());
      });
      const before = records()[0]?.at;
      expect(before).toBeDefined();
      v.unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(TOPUP_HEARTBEAT_MS * 2 + 100);
      });
      expect(records()[0]?.at).toBe(before);
      // 延ばさないので期限の後は警告に回る (補充と鍵の削除を永久に止めない)
      expect(liveStoreGasTopUps(gas, Date.now() + 31 * 60_000)).toEqual([]);
      expect(staleStoreGasTopUps(gas, Date.now() + 31 * 60_000)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('1 回の上限 (目安の上限) を超える額・数字でない額は送らない', () => {
    show();
    const input = screen.getByRole('textbox', { name: '送る額 (POL)' });
    fireEvent.change(input, { target: { value: '2.5' } });
    expect(screen.getByRole('alert')).toHaveTextContent('1 回に送れるのは 2 POL までです');
    expect(sendButton()).toBeDisabled();
    fireEvent.change(input, { target: { value: '1e3' } });
    expect(screen.getByRole('alert')).toHaveTextContent('送る額を数字で入れてください。');
    fireEvent.change(input, { target: { value: '0' } });
    expect(sendButton()).toBeDisabled();
  });

  it('接続中のウォレットの残高が足りなければ送らない', () => {
    w.balance = { value: 10n ** 17n };
    show();
    expect(screen.getByRole('alert')).toHaveTextContent('接続中のウォレットの POL が足りません。');
    expect(sendButton()).toBeDisabled();
  });

  it('ウォレットのチェーンが違えば、切り替えボタンだけを出す', () => {
    w.account = { address: SHOP, isConnected: true, chainId: 1 };
    show();
    expect(screen.queryByRole('button', { name: /を送る/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'ウォレットを Polygon Amoy に切り替える' }));
    expect(w.switch.switchChain).toHaveBeenCalledWith({ chainId: 80002 });
  });

  // 第 9 回レビュー F-03: 切り替えが失敗したら (ウォレットでの取り消しを除く)、ボタンの下に知らせ、記録
  // (logger.warn wallet.switch_chain_failed) に残す (#992 の支払い画面と同じ)。
  it('切り替えが失敗したら、ボタンの下に知らせを出し、どの画面か・目的のチェーンを記録する', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const error = new Error('Unrecognized chain ID "0x13882".');
      w.switch.error = error;
      w.account = { address: SHOP, isConnected: true, chainId: 1 };
      const { rerender } = show();
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'ウォレットを Polygon Amoy に切り替える' }));
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Polygon Amoy に切り替えられませんでした。ウォレットのアプリで Polygon Amoy を選んでから、もう一度お試しください。',
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'wallet.switch_chain_failed',
        expect.objectContaining({ surface: 'gas-wallet-topup', chainId: 80002, error }),
      );
      // ウォレットのアプリで切り替えてチェーンが合ったら、知らせは消える (失敗の error が残っていても)。
      w.account = { address: SHOP, isConnected: true, chainId: 80002 };
      rerender();
      expect(screen.getByRole('button', { name: '1 POL を送る' })).toBeEnabled();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('en でも同じ知らせを出す (RegisterMode.storeGasWallet にキーがある)', () => {
    w.switch.error = new Error('Unrecognized chain ID "0x13882".');
    w.account = { address: SHOP, isConnected: true, chainId: 1 };
    render(<StoreGasWalletTopUp chains={[AMOY]} gasAddress={gas} onDone={vi.fn()} />, { locale: 'en' });
    fireEvent.click(screen.getByRole('button', { name: 'Switch the wallet to Polygon Amoy' }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Couldn’t switch to Polygon Amoy. Select Polygon Amoy in your wallet app, then try again.',
    );
  });

  it('ウォレットで取り消した (user rejected) なら、知らせず記録もしない', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      w.switch.error = new Error('User rejected the request.');
      w.account = { address: SHOP, isConnected: true, chainId: 1 };
      show();
      fireEvent.click(screen.getByRole('button', { name: 'ウォレットを Polygon Amoy に切り替える' }));
      expect(w.switch.switchChain).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('切り替えの待ちの間はボタンを押せない・失敗の後に押し直したら、前の知らせを消す', () => {
    const button = () => screen.getByRole('button', { name: 'ウォレットを Polygon Amoy に切り替える' });
    w.switch.error = new Error('Unrecognized chain ID "0x13882".');
    w.account = { address: SHOP, isConnected: true, chainId: 1 };
    show();
    fireEvent.click(button());
    expect(screen.getByRole('alert')).toHaveTextContent('Polygon Amoy に切り替えられませんでした。');
    // 押し直す: ウォレットの応答を待つ間 (pending) は押せず、前の失敗の知らせは出さない。
    w.switch.hold = true;
    w.switch.error = null;
    fireEvent.click(button());
    expect(button()).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();
    // 今度は失敗しなかった → 押せるように戻り、知らせも出ない。
    act(() => w.switch.release());
    expect(button()).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('失敗の後に接続を切ったら、知らせを消す', () => {
    w.switch.error = new Error('Unrecognized chain ID "0x13882".');
    w.account = { address: SHOP, isConnected: true, chainId: 1 };
    const { rerender } = show();
    fireEvent.click(screen.getByRole('button', { name: 'ウォレットを Polygon Amoy に切り替える' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Polygon Amoy に切り替えられませんでした。');
    w.account = { address: undefined, isConnected: false, chainId: undefined };
    rerender();
    expect(screen.getByText(/右上の「接続」でお店のウォレットをつなぐと/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // 第 9 回レビュー F-03 (Codex SHOULD 1): 補充先は選び直せる。別の補充先への前の失敗を、今の補充先への切り替えを
  // 押す前から「… に切り替えられませんでした」と出さない。
  it('失敗の後に補充先を選び直したら知らせを消し、元の補充先に戻したら出す', () => {
    const select = () => screen.getByRole('combobox', { name: '補充するチェーン' });
    w.switch.error = new Error('Unrecognized chain ID "0x13882".');
    w.account = { address: SHOP, isConnected: true, chainId: 1 };
    show([AMOY, FUJI]);
    fireEvent.click(screen.getByRole('button', { name: 'ウォレットを Polygon Amoy に切り替える' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Polygon Amoy に切り替えられませんでした。');
    fireEvent.change(select(), { target: { value: '43113' } });
    expect(screen.getByRole('button', { name: 'ウォレットを Avalanche Fuji に切り替える' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(select(), { target: { value: '80002' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Polygon Amoy に切り替えられませんでした。');
  });

  it('切り替えの待ちの間に補充先を選び直し、その後に前の切り替えが失敗しても、今の補充先には知らせない', () => {
    const select = () => screen.getByRole('combobox', { name: '補充するチェーン' });
    w.switch.hold = true;
    w.switch.error = new Error('Unrecognized chain ID "0x13882".');
    w.account = { address: SHOP, isConnected: true, chainId: 1 };
    show([AMOY, FUJI]);
    fireEvent.click(screen.getByRole('button', { name: 'ウォレットを Polygon Amoy に切り替える' }));
    fireEvent.change(select(), { target: { value: '43113' } });
    // Amoy への切り替えが (Fuji を選んだ後に) 失敗した。
    act(() => w.switch.release());
    expect(screen.getByRole('button', { name: 'ウォレットを Avalanche Fuji に切り替える' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(select(), { target: { value: '80002' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Polygon Amoy に切り替えられませんでした。');
  });

  it('チェーンを選ぶと、そのチェーンの目安と通貨で送る', async () => {
    w.account = { address: SHOP, isConnected: true, chainId: 43113 };
    show([AMOY, FUJI]);
    fireEvent.change(screen.getByRole('combobox', { name: '補充するチェーン' }), { target: { value: '43113' } });
    expect(screen.getByRole('textbox', { name: '送る額 (AVAX)' })).toHaveValue('0.05');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '0.05 AVAX を送る' }));
    });
    expect(w.sendAsync).toHaveBeenCalledWith({ to: gas, value: 5n * 10n ** 16n, chainId: 43113 });
  });
});
