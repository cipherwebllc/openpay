// ネイティブのチップで、送金を送信したあと receipt の取得 (RPC) が失敗したときの表示を検証する。
// 送金は済んでいるのに、成功もエラーも tx のリンクも出ず、ボタンだけ無効になっていた。
// 「送信済み・結果は未確認」の枠と tx のリンクを出し、再送はさせない (二重送金を招かない)。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import { parseEther, getAddress } from 'viem';
import { renderWithIntl } from '../_helpers/i18n';
import { blockExplorerUrl, chainForSlug } from '@/lib/chains';

type Receipt = {
  data: { status: 'success' | 'reverted' } | undefined;
  isLoading: boolean;
  isSuccess: boolean;
  isError: boolean;
};

const h = vi.hoisted(() => ({
  account: {
    address: undefined as `0x${string}` | undefined,
    isConnected: false,
    chainId: undefined as number | undefined,
  },
  balance: { data: undefined as { value: bigint } | undefined },
  send: {
    sendTransaction: vi.fn(),
    data: undefined as `0x${string}` | undefined,
    isPending: false,
    error: null as Error | null,
  },
  receipt: { data: undefined, isLoading: false, isSuccess: false, isError: false } as Receipt,
}));

vi.mock('wagmi', () => ({
  useAccount: () => h.account,
  useBalance: () => h.balance,
  useSendTransaction: () => h.send,
  useWaitForTransactionReceipt: () => h.receipt,
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
}));
// ConnectButton は jsdom で重い wagmi graph を描画するため stub する (NativeTipForm.test.tsx と同じ)。
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <div data-testid="connect-button" />,
}));

import { NativeTipForm } from '@/components/NativeTipForm';

const TO = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const POLYGON = chainForSlug('polygon');
const HASH: `0x${string}` = `0x${'a'.repeat(64)}`;
const TITLE = '送金は送信済みです。結果をまだ確認できていません';
const BODY = 'もう一度送らないでください。下のリンクからエクスプローラで結果を確かめてください。';

// rerender で描き直させるため、毎回新しい要素を作る (同じ要素の参照だと React は描き直さない)。
const form = () => <NativeTipForm params={{ to: TO, chain: 'polygon' }} />;
const sendButton = () => screen.getByRole('button', { name: /を送る/ }) as HTMLButtonElement;

beforeEach(() => {
  // 接続済み・正しいチェーン・残高あり・送金は送信済み (txHash あり)。
  h.account = { address: TO, isConnected: true, chainId: POLYGON.id };
  h.balance = { data: { value: parseEther('100') } };
  h.send = { sendTransaction: vi.fn(), data: HASH, isPending: false, error: null };
  h.receipt = { data: undefined, isLoading: false, isSuccess: false, isError: false };
});

describe('NativeTipForm: 送ったあと結果を確認できなかったとき', () => {
  it('receipt の取得が失敗 → 送信済み・未確認の枠と tx とエクスプローラのリンクを出す', () => {
    h.receipt = { data: undefined, isLoading: false, isSuccess: false, isError: true };
    renderWithIntl(form());
    const box = screen.getByRole('alert');
    expect(box).toHaveTextContent(TITLE);
    expect(box).toHaveTextContent(BODY);
    // 既存の tx の行 (ラベルと hash) とエクスプローラへのリンク。
    expect(box).toHaveTextContent('トランザクション');
    expect(box).toHaveTextContent(HASH);
    const link = screen.getByRole('link', { name: /エクスプローラで確認/ });
    expect(box).toContainElement(link);
    expect(link).toHaveAttribute('href', `${blockExplorerUrl(POLYGON.id)}/tx/${HASH}`);
    // 成功とも失敗とも言わない。
    expect(screen.queryByText(/応援ありがとう/)).toBeNull();
    expect(screen.queryByText('エラー')).toBeNull();
  });

  it('receipt の取得が失敗 → 送るボタンは無効のまま (押しても送金を出さない)', () => {
    h.receipt = { data: undefined, isLoading: false, isSuccess: false, isError: true };
    renderWithIntl(form());
    expect(sendButton().disabled).toBe(true);
    sendButton().click();
    expect(h.send.sendTransaction).not.toHaveBeenCalled();
  });

  it('後から receipt が取れて成功 → 既存の成功の表示に切り替わる', () => {
    h.receipt = { data: undefined, isLoading: false, isSuccess: false, isError: true };
    const view = renderWithIntl(form());
    expect(screen.getByText(TITLE)).toBeInTheDocument();

    h.receipt = { data: { status: 'success' }, isLoading: false, isSuccess: true, isError: false };
    view.rerender(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ })).toBeInTheDocument();
    expect(sendButton().disabled).toBe(true); // 成功の後は今までどおり再送しない
  });

  it('後から receipt が取れて revert → 既存の失敗の表示に切り替わり、再送できる', () => {
    h.receipt = { data: undefined, isLoading: false, isSuccess: false, isError: true };
    const view = renderWithIntl(form());
    expect(screen.getByText(TITLE)).toBeInTheDocument();

    h.receipt = { data: { status: 'reverted' }, isLoading: false, isSuccess: true, isError: false };
    view.rerender(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText(/ネットワーク上で失敗/)).toBeInTheDocument();
    expect(sendButton().disabled).toBe(false); // revert の後は今までどおり再送できる
  });

  it('確定待ちの間 (receipt を読み込み中) は枠を出さない', () => {
    h.receipt = { data: undefined, isLoading: true, isSuccess: false, isError: false };
    renderWithIntl(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByRole('button', { name: /確定待ち/ })).toBeDisabled();
  });

  it('receipt を一度取れた後の取り直しの失敗では「未確認」と言わない (結果は分かっている)', () => {
    h.receipt = { data: { status: 'success' }, isLoading: false, isSuccess: false, isError: true };
    renderWithIntl(form());
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it('送金を出していない (txHash なし) ときは枠を出さない', () => {
    h.send = { ...h.send, data: undefined };
    h.receipt = { data: undefined, isLoading: false, isSuccess: false, isError: true };
    renderWithIntl(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(sendButton().disabled).toBe(false);
  });

  it('en: 同じ枠を英語で出す', () => {
    h.receipt = { data: undefined, isLoading: false, isSuccess: false, isError: true };
    renderWithIntl(form(), { locale: 'en' });
    const box = screen.getByRole('alert');
    expect(box).toHaveTextContent("Your transfer was sent, but we couldn't confirm the result yet");
    expect(box).toHaveTextContent(
      "Please don't send it again. Check the result on the explorer using the link below.",
    );
    expect(screen.getByRole('link', { name: /View on explorer/ })).toBeInTheDocument();
  });
});
