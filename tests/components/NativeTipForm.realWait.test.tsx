// 本物の wagmi の useWaitForTransactionReceipt・viem の waitForTransactionReceipt・TanStack Query を通して、置き換えの
// 順序を確かめる (useAccount / useBalance / useSendTransaction だけ mock・RPC は台本)。
// NativeTipForm.replaced.test.tsx は wagmi を丸ごと mock し、「置き換えの知らせが先・待ちの結果が後・同じ描画に入る」を
// 手で並べている。この順序は viem (onReplaced → resolve を同期で呼ぶ)・wagmi (onReplaced をそのまま渡す)・React の
// 描画のまとめ方に乗っているので、版が上がって崩れたらここで落とす (キャンセルで成功の表示が一瞬でも出ない)。
import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { custom, getAddress, numberToHex, parseEther } from 'viem';
import messages from '../../messages/ja.json';
import { chainForSlug } from '@/lib/chains';
import { logger } from '@/lib/logger';

const h = vi.hoisted(() => ({
  account: { address: undefined as `0x${string}` | undefined, isConnected: false, chainId: undefined as number | undefined },
  balance: { data: undefined as { value: bigint } | undefined },
  send: { sendTransaction: null as unknown, data: undefined as `0x${string}` | undefined, isPending: false, error: null as Error | null },
}));

vi.mock('wagmi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('wagmi')>();
  return {
    ...actual,
    useAccount: () => h.account,
    useBalance: () => h.balance,
    useSendTransaction: () => h.send,
  };
});
vi.mock('@/components/ConnectButton', () => ({ ConnectButton: () => <div data-testid="connect-button" /> }));

import { createConfig, WagmiProvider } from 'wagmi';
import { NativeTipForm } from '@/components/NativeTipForm';

const TO = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const PAYER = getAddress('0x1111111111111111111111111111111111111111');
const POLYGON = chainForSlug('polygon');
const HASH: `0x${string}` = `0x${'a'.repeat(64)}`;
const NEW_HASH: `0x${string}` = `0x${'c'.repeat(64)}`;
const HASH2: `0x${string}` = `0x${'d'.repeat(64)}`;
const NEW_HASH2: `0x${string}` = `0x${'e'.repeat(64)}`;
const BLOCK_HASH = `0x${'b'.repeat(64)}`;
const REPLACED = 'この送金は、ウォレットで取り消されたか、別の取引に置き換えられました。送り直す前に、置き換えた取引の宛先と額を確かめてください。';

type Tx = { hash: string; from: string; to: string | null; nonce: number; value: bigint; blockNumber: number | null };
const rpc = {
  block: 100,
  txs: new Map<string, Tx>(),
  receipts: new Map<string, { status: 'success' | 'reverted'; blockNumber: number; to: string | null }>(),
  blocks: new Map<number, Tx[]>(),
  calls: [] as { method: string; params: unknown[] }[],
};
const fmtTx = (t: Tx) => ({
  hash: t.hash, from: t.from, to: t.to, nonce: numberToHex(t.nonce), value: numberToHex(t.value), input: '0x',
  gas: '0x5208', gasPrice: '0x3b9aca00', type: '0x0', chainId: numberToHex(POLYGON.id),
  blockNumber: t.blockNumber === null ? null : numberToHex(t.blockNumber),
  blockHash: t.blockNumber === null ? null : BLOCK_HASH, transactionIndex: t.blockNumber === null ? null : '0x0',
  v: '0x1b', r: `0x${'1'.repeat(64)}`, s: `0x${'2'.repeat(64)}`,
});
async function request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
  const p = (params ?? []) as unknown[];
  rpc.calls.push({ method, params: p });
  switch (method) {
    case 'eth_chainId': return numberToHex(POLYGON.id);
    case 'eth_blockNumber': return numberToHex(rpc.block);
    case 'eth_getTransactionByHash': { const t = rpc.txs.get(p[0] as string); return t ? fmtTx(t) : null; }
    case 'eth_getTransactionReceipt': {
      const r = rpc.receipts.get(p[0] as string);
      if (!r) return null;
      return {
        transactionHash: p[0], status: r.status === 'success' ? '0x1' : '0x0', blockNumber: numberToHex(r.blockNumber), blockHash: BLOCK_HASH,
        from: PAYER, to: r.to, gasUsed: '0x5208', cumulativeGasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00', logs: [],
        logsBloom: `0x${'0'.repeat(512)}`, transactionIndex: '0x0', type: '0x0', contractAddress: null,
      };
    }
    case 'eth_getBlockByNumber': {
      const n = Number(BigInt(p[0] as string));
      return {
        number: numberToHex(n), hash: BLOCK_HASH, parentHash: BLOCK_HASH, timestamp: '0x1', gasLimit: '0x1', gasUsed: '0x1',
        transactions: (rpc.blocks.get(n) ?? []).map(fmtTx), nonce: '0x0000000000000000', difficulty: '0x0', totalDifficulty: '0x0', size: '0x1',
        miner: PAYER, extraData: '0x', logsBloom: `0x${'0'.repeat(512)}`, stateRoot: BLOCK_HASH, receiptsRoot: BLOCK_HASH, transactionsRoot: BLOCK_HASH,
        sha3Uncles: BLOCK_HASH, mixHash: BLOCK_HASH, uncles: [],
      };
    }
    case 'eth_call': return '0x';
    default: throw new Error(`unexpected rpc ${method}`);
  }
}
const callsFor = (method: string, hash: string) => rpc.calls.filter((c) => c.method === method && c.params[0] === hash).length;

function mount(strict: boolean) {
  const config = createConfig({
    chains: [POLYGON],
    transports: { [POLYGON.id]: custom({ request }, { retryCount: 0 }) } as never,
    pollingInterval: 20,
    connectors: [],
    storage: null,
  });
  // 本番の QueryClient と同じ既定 (app/providers.tsx)。retry は既定のまま。
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000, refetchOnWindowFocus: false } } });
  const tree = () => {
    const inner = (
      <WagmiProvider config={config as never}>
        <QueryClientProvider client={queryClient}>
          <NextIntlClientProvider locale="ja" messages={messages}>
            <NativeTipForm params={{ to: TO, chain: 'polygon' }} />
          </NextIntlClientProvider>
        </QueryClientProvider>
      </WagmiProvider>
    );
    return strict ? <StrictMode>{inner}</StrictMode> : inner;
  };
  const view = render(tree());
  return { view, tree };
}
const sendButton = () => screen.getByRole('button', { name: /を送る/ }) as HTMLButtonElement;

// 画面に一度でも出た文字を記録する (一瞬だけの成功の表示・古い hash を捕まえる)。
let seen = '';
let observer: MutationObserver | null = null;
function watchDom() {
  seen = '';
  observer = new MutationObserver(() => { seen += `\n${document.body.textContent ?? ''}`; });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
}

function send(m: ReturnType<typeof mount>, hash: `0x${string}`, nonce: number) {
  sendButton().click();
  const calls = (h.send.sendTransaction as ReturnType<typeof vi.fn>).mock.calls;
  const sent = calls[calls.length - 1]![0] as { to: string; value: bigint };
  rpc.txs.set(hash, { hash, from: PAYER, to: sent.to, nonce, value: sent.value, blockNumber: null });
  h.send = { ...h.send, data: hash };
  m.view.rerender(m.tree());
  return sent.value;
}
function mine(replacement: Tx, status: 'success' | 'reverted') {
  rpc.block += 1;
  const mined = { ...replacement, blockNumber: rpc.block };
  rpc.txs.set(mined.hash, mined);
  rpc.blocks.set(rpc.block, [mined]);
  rpc.receipts.set(mined.hash, { status, blockNumber: rpc.block, to: mined.to });
}

beforeEach(() => {
  h.account = { address: PAYER, isConnected: true, chainId: POLYGON.id };
  h.balance = { data: { value: parseEther('100') } };
  h.send = {
    sendTransaction: vi.fn((_tx: unknown, opts?: { onSettled?: () => void }) => opts?.onSettled?.()),
    data: undefined, isPending: false, error: null,
  };
  rpc.block = 100; rpc.txs.clear(); rpc.receipts.clear(); rpc.blocks.clear(); rpc.calls = [];
  watchDom();
});
afterEach(() => { observer?.disconnect(); cleanup(); });

describe.each([['StrictMode なし', false], ['StrictMode あり', true]])('本物の待ち (%s)', (_n, strict) => {
  it('キャンセル: 成功の表示もログも一度も出ず、案内が出て送り直せる', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const m = mount(strict);
    send(m, HASH, 7);
    await waitFor(() => expect(callsFor('eth_getTransactionByHash', HASH)).toBeGreaterThan(0));
    mine({ hash: NEW_HASH, from: PAYER, to: PAYER, nonce: 7, value: 0n, blockNumber: null }, 'success');
    expect(await screen.findByText(REPLACED, undefined, { timeout: 4000 })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 200));
    expect(seen).not.toMatch(/応援ありがとう/);
    expect(info.mock.calls.filter(([e]) => e === 'tip.native.success')).toHaveLength(0);
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ }).getAttribute('href')).toContain(NEW_HASH);
    expect(sendButton().disabled).toBe(false);
  });

  it('スピードアップ: 置き換え先の hash で成功・古い hash は一度も出ない・ログは 1 回', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const m = mount(strict);
    const value = send(m, HASH, 7);
    await waitFor(() => expect(callsFor('eth_getTransactionByHash', HASH)).toBeGreaterThan(0));
    mine({ hash: NEW_HASH, from: PAYER, to: TO.toLowerCase(), nonce: 7, value, blockNumber: null }, 'success');
    expect(await screen.findByText(/応援ありがとう/, undefined, { timeout: 4000 })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 200));
    expect(screen.getByText(NEW_HASH)).toBeInTheDocument();
    expect(seen).not.toContain(HASH);
    const logged = info.mock.calls.filter(([e]) => e === 'tip.native.success');
    expect(logged).toHaveLength(1);
    expect(logged[0]![1]).toMatchObject({ txHash: NEW_HASH });
    expect(screen.getByRole('button', { name: /を送る/ })).toBeDisabled();
  });

  it('置き換え先が revert: すぐ revert の表示・送り直した分のキャンセルが成功に戻らない', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const m = mount(strict);
    const value = send(m, HASH, 7);
    await waitFor(() => expect(callsFor('eth_getTransactionByHash', HASH)).toBeGreaterThan(0));
    mine({ hash: NEW_HASH, from: PAYER, to: TO, nonce: 7, value, blockNumber: null }, 'reverted');
    expect(await screen.findByText(/ネットワーク上で失敗/, undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(sendButton().disabled).toBe(false);
    expect(seen).not.toMatch(/応援ありがとう/);

    // 送り直して、送り直した分をキャンセルする。
    send(m, HASH2, 8);
    await waitFor(() => expect(callsFor('eth_getTransactionByHash', HASH2)).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: /確定待ち/ })).toBeDisabled();
    mine({ hash: NEW_HASH2, from: PAYER, to: PAYER, nonce: 8, value: 0n, blockNumber: null }, 'success');
    expect(await screen.findByText(REPLACED, undefined, { timeout: 4000 })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 300));
    expect(seen).not.toMatch(/応援ありがとう/);
    expect(info.mock.calls.filter(([e]) => e === 'tip.native.success')).toHaveLength(0);
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ }).getAttribute('href')).toContain(NEW_HASH2);
  }, 15000);
});
