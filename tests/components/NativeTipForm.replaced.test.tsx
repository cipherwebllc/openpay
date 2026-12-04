// ネイティブのチップで、送った tx が同じ nonce の別の tx に置き換えられたとき (本人がウォレットでスピードアップ /
// キャンセルした) の表示を検証する (2026-12 の監査 R2-M-07)。
// viem の待ちは置き換え先の receipt で終わる。キャンセル (自分宛ての 0 送金) は成功の receipt なので、見分けないと
// 「応援ありがとうございます！」と出る。置き換え先の宛先・額・成否で「チップが届いたか」を決める:
//   届いた (同じ宛先・同じ額・成功) → 成功の表示と、置き換え先の hash・リンク (再送させない)
//   宛先か額が違う (キャンセル・別の取引) → 「取り消されたか置き換えられた・確かめて」と置き換え先のリンク (再送できる)
//   置き換え先が revert → 既存の revert の表示 (再送できる)
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen } from '@testing-library/react';
import { parseEther, getAddress } from 'viem';
import { renderWithIntl } from '../_helpers/i18n';
import { blockExplorerUrl, chainForSlug } from '@/lib/chains';
import { logger } from '@/lib/logger';

type ReceiptData = { status: 'success' | 'reverted' } | undefined;
type Wait = { data: ReceiptData; isLoading: boolean; isSuccess: boolean; isError: boolean };
type RecheckArgs = { hash?: string; chainId?: number; query?: { enabled?: boolean } };
type Replaced = {
  reason: 'repriced' | 'cancelled' | 'replaced';
  transaction: { to: `0x${string}` | null; value: bigint };
  transactionReceipt: { status: 'success' | 'reverted'; transactionHash: `0x${string}` };
};
type WaitArgs = { hash?: string; chainId?: number; onReplaced?: (r: Replaced) => void; query?: { retry?: (failureCount: number) => boolean } };

const h = vi.hoisted(() => ({
  account: { address: undefined as `0x${string}` | undefined, isConnected: false, chainId: undefined as number | undefined },
  balance: { data: undefined as { value: bigint } | undefined },
  send: {
    sendTransaction: vi.fn(),
    data: undefined as `0x${string}` | undefined,
    isPending: false,
    error: null as Error | null,
  },
  wait: { data: undefined, isLoading: false, isSuccess: false, isError: false } as Wait,
  recheckArgs: undefined as RecheckArgs | undefined,
  // hash ごとに、待ちに渡された onReplaced (本物の待ちは、始めたときの onReplaced を呼ぶ)。
  onReplacedByHash: new Map<string, (r: Replaced) => void>(),
  // 最後に待ちへ渡された引数 (再試行の判定を読む)。
  waitArgs: undefined as { hash?: string; query?: { retry?: (failureCount: number) => boolean } } | undefined,
}));

vi.mock('wagmi', () => ({
  useAccount: () => h.account,
  useBalance: () => h.balance,
  useSendTransaction: () => h.send,
  useWaitForTransactionReceipt: (args: WaitArgs) => {
    if (args.hash && args.onReplaced && !h.onReplacedByHash.has(args.hash)) h.onReplacedByHash.set(args.hash, args.onReplaced);
    h.waitArgs = args;
    return h.wait;
  },
  useTransactionReceipt: (args: RecheckArgs) => {
    h.recheckArgs = args;
    // 読み直しが走ると「読めない」を返す (置き換えが分かっているのに読み直すと、未確認の枠が出て落ちる)。
    return args.query?.enabled ? { data: undefined, isLoading: false, isError: true } : { data: undefined, isLoading: false, isError: false };
  },
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
}));
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <div data-testid="connect-button" />,
}));

import { NativeTipForm } from '@/components/NativeTipForm';

const TO = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const PAYER = getAddress('0x1111111111111111111111111111111111111111');
const POLYGON = chainForSlug('polygon');
const HASH: `0x${string}` = `0x${'a'.repeat(64)}`;
// 置き換え先の tx。
const NEW_HASH: `0x${string}` = `0x${'c'.repeat(64)}`;
// 送り直した送金の hash と、その置き換え先。
const HASH3: `0x${string}` = `0x${'d'.repeat(64)}`;
const NEW_HASH3: `0x${string}` = `0x${'e'.repeat(64)}`;
const UNKNOWN_TITLE = '送金は送信済みです。結果をまだ確認できていません';
const REPLACED = 'この送金は、ウォレットで取り消されたか、別の取引に置き換えられました。送り直す前に、置き換えた取引の宛先と額を確かめてください。';
const SUCCESS: Wait = { data: { status: 'success' }, isLoading: false, isSuccess: true, isError: false };
const MINING: Wait = { data: undefined, isLoading: true, isSuccess: false, isError: false };
const WAIT_FAILED: Wait = { data: undefined, isLoading: false, isSuccess: false, isError: true };

const form = () => <NativeTipForm params={{ to: TO, chain: 'polygon' }} />;
const sendButton = () => screen.getByRole('button', { name: /を送る/ }) as HTMLButtonElement;
const explorer = (hash: string) => `${blockExplorerUrl(POLYGON.id)}/tx/${hash}`;

// 送るボタンを押し、ウォレットが hash を返して確定待ちになったところまで進める。送った額を返す。
function sendTip() {
  const view = renderWithIntl(form());
  sendButton().click();
  expect(h.send.sendTransaction).toHaveBeenCalledOnce();
  const sent = h.send.sendTransaction.mock.calls[0]![0] as { to: string; value: bigint };
  expect(sent.to).toBe(TO);
  expect(sent.value).toBeGreaterThan(0n);
  h.send = { ...h.send, data: HASH };
  h.wait = MINING;
  view.rerender(form());
  return { view, value: sent.value };
}

// 置き換えを知らせる (viem は置き換え先の receipt を取ってから onReplaced を呼ぶ)。
function replace(hash: string, r: Replaced) {
  const onReplaced = h.onReplacedByHash.get(hash);
  expect(onReplaced).toBeTypeOf('function');
  act(() => onReplaced!(r));
}

beforeEach(() => {
  h.account = { address: PAYER, isConnected: true, chainId: POLYGON.id };
  h.balance = { data: { value: parseEther('100') } };
  vi.restoreAllMocks();
  // 本物の wagmi と同じく、依頼の結果が決まったら onSettled を呼ぶ (呼ばないと、同じ tick の二重クリックを断つ印が
  // 残って、送り直しが出ない)。
  h.send = {
    sendTransaction: vi.fn((_tx: unknown, opts?: { onSettled?: () => void }) => opts?.onSettled?.()),
    data: undefined,
    isPending: false,
    error: null,
  };
  h.wait = { data: undefined, isLoading: false, isSuccess: false, isError: false };
  h.recheckArgs = undefined;
  h.onReplacedByHash.clear();
  h.waitArgs = undefined;
});

describe('NativeTipForm: 送った tx が置き換えられたとき', () => {
  it('スピードアップ (同じ宛先・同じ額・成功): 成功の表示と、置き換え先の hash・リンク・ログ (再送させない)', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const { view, value } = sendTip();
    replace(HASH, { reason: 'repriced', transaction: { to: TO, value }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH } });
    h.wait = SUCCESS;
    view.rerender(form());

    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(screen.getByText(NEW_HASH)).toBeInTheDocument();
    expect(screen.queryByText(HASH)).toBeNull(); // チェーンに載らない古い hash を見せない
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ })).toHaveAttribute('href', explorer(NEW_HASH));
    expect(screen.queryByText('エラー')).toBeNull();
    expect(sendButton().disabled).toBe(true);
    const logged = info.mock.calls.filter(([event]) => event === 'tip.native.success');
    expect(logged).toHaveLength(1);
    expect(logged[0]![1]).toMatchObject({ txHash: NEW_HASH, to: TO });
  });

  it('宛先の大文字小文字が違っても、同じ宛先・同じ額なら届いたと見る', () => {
    const { view, value } = sendTip();
    replace(HASH, {
      reason: 'repriced',
      transaction: { to: TO.toLowerCase() as `0x${string}`, value },
      transactionReceipt: { status: 'success', transactionHash: NEW_HASH },
    });
    h.wait = SUCCESS;
    view.rerender(form());
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
  });

  it('理由が replaced でも、同じ宛先・同じ額で成功していれば届いたと見る (理由でなく宛先・額・成否で決める)', () => {
    const { view, value } = sendTip();
    replace(HASH, { reason: 'replaced', transaction: { to: TO, value }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH } });
    h.wait = SUCCESS;
    view.rerender(form());
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(screen.getByText(NEW_HASH)).toBeInTheDocument();
    expect(sendButton().disabled).toBe(true);
  });

  it('キャンセル (自分宛ての 0 送金・成功): 成功と出さず、取り消し・置き換えの案内と置き換え先のリンクを出し、再送できる', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const { view } = sendTip();
    replace(HASH, { reason: 'cancelled', transaction: { to: PAYER, value: 0n }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH } });
    // 本物の待ちは、置き換え先の成功の receipt で成功になる。
    h.wait = SUCCESS;
    view.rerender(form());

    expect(screen.queryByText(/応援ありがとう/)).toBeNull();
    expect(screen.getByText('エラー')).toBeInTheDocument();
    expect(screen.getByText(REPLACED)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ })).toHaveAttribute('href', explorer(NEW_HASH));
    expect(screen.queryByText(UNKNOWN_TITLE)).toBeNull();
    expect(screen.queryByText(/ネットワーク上で失敗/)).toBeNull();
    expect(info.mock.calls.filter(([event]) => event === 'tip.native.success')).toHaveLength(0);
    // リロードせずに送り直せる (送り直す前に確かめるよう案内している)。
    expect(sendButton().disabled).toBe(false);
    sendButton().click();
    expect(h.send.sendTransaction).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['別の宛先', (value: bigint) => ({ to: PAYER as `0x${string}` | null, value })],
    ['同じ宛先・別の額', (value: bigint) => ({ to: TO as `0x${string}` | null, value: value + 1n })],
    ['宛先なし (コントラクトの作成)', (value: bigint) => ({ to: null, value })],
  ])('別の取引への置き換え (%s・成功): 届いたと見ない', (_name, tx) => {
    const { view, value } = sendTip();
    replace(HASH, { reason: 'replaced', transaction: tx(value), transactionReceipt: { status: 'success', transactionHash: NEW_HASH } });
    h.wait = SUCCESS;
    view.rerender(form());
    expect(screen.queryByText(/応援ありがとう/)).toBeNull();
    expect(screen.getByText(REPLACED)).toBeInTheDocument();
    expect(sendButton().disabled).toBe(false);
  });

  it('置き換え先が revert: 既存の revert の表示になり、読み直さず、未確認の枠を出さず、再送できる', () => {
    const { view, value } = sendTip();
    replace(HASH, { reason: 'repriced', transaction: { to: TO, value }, transactionReceipt: { status: 'reverted', transactionHash: NEW_HASH } });
    // 本物の wagmi は、置き換え先が reverted だと onReplaced の後に例外を投げる。
    h.wait = WAIT_FAILED;
    view.rerender(form());

    expect(screen.getByText(/ネットワーク上で失敗/)).toBeInTheDocument();
    expect(screen.queryByText(REPLACED)).toBeNull();
    expect(screen.queryByText(UNKNOWN_TITLE)).toBeNull(); // 元の hash を読み直して「未確認」で止まらない
    expect(h.recheckArgs?.query?.enabled).toBe(false);
    expect(screen.queryByText(/応援ありがとう/)).toBeNull();
    expect(sendButton().disabled).toBe(false);
  });

  it('キャンセルの後に送り直す: 前の置き換えは使わず、新しい tx の確定待ち → 成功の表示になる', () => {
    const { view, value } = sendTip();
    replace(HASH, { reason: 'cancelled', transaction: { to: PAYER, value: 0n }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH } });
    h.wait = SUCCESS;
    view.rerender(form());
    sendButton().click();
    expect(h.send.sendTransaction).toHaveBeenCalledTimes(2);

    h.send = { ...h.send, data: HASH3 };
    h.wait = MINING;
    view.rerender(form());
    expect(screen.queryByText(REPLACED)).toBeNull();
    expect(screen.queryByText('エラー')).toBeNull();
    expect(screen.getByRole('button', { name: /確定待ち/ })).toBeDisabled();

    h.wait = SUCCESS;
    view.rerender(form());
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(screen.getByText(HASH3)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ })).toHaveAttribute('href', explorer(HASH3));
    expect(sendButton().disabled).toBe(true);
  });

  it('送り直した tx がスピードアップされた: 確定待ち → 置き換え → 成功の順で、送り直した分の置き換え先を出し、ログは 1 回', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const { view, value } = sendTip();
    replace(HASH, { reason: 'cancelled', transaction: { to: PAYER, value: 0n }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH } });
    h.wait = SUCCESS;
    view.rerender(form());
    sendButton().click();
    h.send = { ...h.send, data: HASH3 };
    h.wait = MINING;
    view.rerender(form());

    replace(HASH3, { reason: 'repriced', transaction: { to: TO, value }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH3 } });
    h.wait = SUCCESS;
    view.rerender(form());
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(screen.getByText(NEW_HASH3)).toBeInTheDocument();
    expect(screen.queryByText(HASH3)).toBeNull();
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ })).toHaveAttribute('href', explorer(NEW_HASH3));
    const logged = info.mock.calls.filter(([event]) => event === 'tip.native.success');
    expect(logged).toHaveLength(1);
    expect(logged[0]![1]).toMatchObject({ txHash: NEW_HASH3 });
  });

  // 前の送金 (A) の待ちは、置き換え先が revert した後の再試行で、送り直した後にもう一度置き換えを知らせることがある。
  it('前の送金の遅れた置き換えの知らせが、送り直した分 (キャンセル) の結果を上書きしない', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const { view, value } = sendTip();
    const revertedA: Replaced = { reason: 'repriced', transaction: { to: TO, value }, transactionReceipt: { status: 'reverted', transactionHash: NEW_HASH } };
    replace(HASH, revertedA);
    h.wait = WAIT_FAILED;
    view.rerender(form());
    sendButton().click();
    h.send = { ...h.send, data: HASH3 };
    h.wait = MINING;
    view.rerender(form());
    // 送り直した B をウォレットでキャンセルした (成功の receipt)。
    replace(HASH3, { reason: 'cancelled', transaction: { to: PAYER, value: 0n }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH3 } });
    h.wait = SUCCESS;
    view.rerender(form());
    expect(screen.getByText(REPLACED)).toBeInTheDocument();

    // A の待ちの再試行が、遅れてもう一度知らせる。
    replace(HASH, revertedA);
    view.rerender(form());
    expect(screen.getByText(REPLACED)).toBeInTheDocument();
    expect(screen.queryByText(/応援ありがとう/)).toBeNull();
    expect(info.mock.calls.filter(([event]) => event === 'tip.native.success')).toHaveLength(0);
    expect(sendButton().disabled).toBe(false);
  });

  it('同じ送金の 2 回目の置き換えの知らせは使わない (最初の結果を変えない)', () => {
    const { view, value } = sendTip();
    replace(HASH, { reason: 'cancelled', transaction: { to: PAYER, value: 0n }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH } });
    replace(HASH, { reason: 'repriced', transaction: { to: TO, value }, transactionReceipt: { status: 'success', transactionHash: NEW_HASH3 } });
    h.wait = SUCCESS;
    view.rerender(form());
    expect(screen.getByText(REPLACED)).toBeInTheDocument();
    expect(screen.queryByText(/応援ありがとう/)).toBeNull();
  });

  it('待ちの再試行: 置き換えが分かった hash は再試行しない・それ以外は既定と同じ 3 回まで', () => {
    const { view, value } = sendTip();
    const retry = () => h.waitArgs!.query!.retry!;
    expect(h.waitArgs?.hash).toBe(HASH);
    expect([0, 1, 2, 3].map((n) => retry()(n))).toEqual([true, true, true, false]);
    replace(HASH, { reason: 'repriced', transaction: { to: TO, value }, transactionReceipt: { status: 'reverted', transactionHash: NEW_HASH } });
    h.wait = WAIT_FAILED;
    view.rerender(form());
    expect(retry()(0)).toBe(false); // チェーンに載らない元の hash を待ち続けない
    // 送り直した tx の待ちは、また既定どおり再試行する。
    sendButton().click();
    h.send = { ...h.send, data: HASH3 };
    h.wait = MINING;
    view.rerender(form());
    expect(h.waitArgs?.hash).toBe(HASH3);
    expect(retry()(0)).toBe(true);
  });

  it('置き換えが無ければ、今までどおり元の hash で成功を出す', () => {
    const { view } = sendTip();
    h.wait = SUCCESS;
    view.rerender(form());
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(screen.getByText(HASH)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ })).toHaveAttribute('href', explorer(HASH));
  });
});
