// ネイティブのチップで、送金を送信したあと wagmi の待ち (useWaitForTransactionReceipt) が失敗したときの
// 表示を検証する。待ちは RPC の失敗だけでなく、receipt が reverted のときも例外で失敗する
// (@wagmi/core の waitForTransactionReceipt が reverted で throw する = isError・data なし)。
// だから待ちが失敗したら、status を例外にせず返す読み取り (useTransactionReceipt) で読み直し、
//   reverted → 既存の revert の表示 (再送できる) / success → 既存の成功の表示 /
//   読めない → 「送信済み・結果は未確認」の枠と tx のリンク (再送はさせない)
// に分ける。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import { parseEther, getAddress } from 'viem';
import { renderWithIntl } from '../_helpers/i18n';
import { blockExplorerUrl, chainForSlug } from '@/lib/chains';

type ReceiptData = { status: 'success' | 'reverted' } | undefined;
type Wait = { data: ReceiptData; isLoading: boolean; isSuccess: boolean; isError: boolean };
type Recheck = { data: ReceiptData; isLoading: boolean; isError: boolean };
type RecheckArgs = { hash?: string; chainId?: number; query?: { enabled?: boolean } };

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
  // wagmi の待ち。
  wait: { data: undefined, isLoading: false, isSuccess: false, isError: false } as Wait,
  // 待ちが失敗した後の読み直し。enabled でない間は、本物の hook と同じく何も返さない。
  recheck: { data: undefined, isLoading: false, isError: false } as Recheck,
  recheckArgs: undefined as RecheckArgs | undefined,
  // 待ちに渡された引数 (どの tx・どのチェーンを待っているか)。
  waitArgs: undefined as { hash?: string; chainId?: number } | undefined,
}));

vi.mock('wagmi', () => ({
  useAccount: () => h.account,
  useBalance: () => h.balance,
  useSendTransaction: () => h.send,
  useWaitForTransactionReceipt: (args: { hash?: string; chainId?: number }) => {
    h.waitArgs = args;
    return h.wait;
  },
  useTransactionReceipt: (args: RecheckArgs) => {
    h.recheckArgs = args;
    return args.query?.enabled ? h.recheck : { data: undefined, isLoading: false, isError: false };
  },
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
// revert の後に送り直した送金の hash。
const HASH2: `0x${string}` = `0x${'b'.repeat(64)}`;
const TITLE = '送金は送信済みです。結果をまだ確認できていません';
const BODY = 'もう一度送らないでください。下のリンクからエクスプローラで結果を確かめてください。';

// wagmi の待ちが失敗した状態 (RPC の失敗でも revert でも同じ形で届く)。
const WAIT_FAILED: Wait = { data: undefined, isLoading: false, isSuccess: false, isError: true };
const RECHECK_FAILED: Recheck = { data: undefined, isLoading: false, isError: true };

// rerender で描き直させるため、毎回新しい要素を作る (同じ要素の参照だと React は描き直さない)。
const form = () => <NativeTipForm params={{ to: TO, chain: 'polygon' }} />;
const sendButton = () => screen.getByRole('button', { name: /を送る/ }) as HTMLButtonElement;

beforeEach(() => {
  // 接続済み・正しいチェーン・残高あり・送金は送信済み (txHash あり)。
  h.account = { address: TO, isConnected: true, chainId: POLYGON.id };
  h.balance = { data: { value: parseEther('100') } };
  h.send = { sendTransaction: vi.fn(), data: HASH, isPending: false, error: null };
  h.wait = { data: undefined, isLoading: false, isSuccess: false, isError: false };
  h.recheck = { data: undefined, isLoading: false, isError: false };
  h.recheckArgs = undefined;
  h.waitArgs = undefined;
});

describe('NativeTipForm: 送ったあと wagmi の待ちが失敗したとき', () => {
  it('読み直しは、待ちが失敗したときだけ同じ tx・同じチェーンで読む', () => {
    h.wait = { data: undefined, isLoading: true, isSuccess: false, isError: false };
    const view = renderWithIntl(form());
    expect(h.recheckArgs?.query?.enabled).toBe(false); // 確定待ちの間は読まない

    h.wait = { data: { status: 'success' }, isLoading: false, isSuccess: true, isError: false };
    view.rerender(form());
    expect(h.recheckArgs?.query?.enabled).toBe(false); // 待ちが成功したら読まない

    h.wait = WAIT_FAILED;
    view.rerender(form());
    expect(h.recheckArgs).toEqual({ hash: HASH, chainId: POLYGON.id, query: { enabled: true } });
  });

  it('送金を出していない (txHash なし) ときは読み直さず、枠も出さない', () => {
    h.send = { ...h.send, data: undefined };
    h.wait = WAIT_FAILED;
    h.recheck = RECHECK_FAILED;
    renderWithIntl(form());
    expect(h.recheckArgs?.query?.enabled).toBe(false);
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(sendButton().disabled).toBe(false);
  });

  it('読み直しの間: 確定待ちの表示のまま (未確認の枠を先に出さない・再送不可)', () => {
    h.wait = WAIT_FAILED;
    h.recheck = { data: undefined, isLoading: true, isError: false };
    renderWithIntl(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByRole('button', { name: /確定待ち/ })).toBeDisabled();
  });

  it('読み直しで reverted と分かった: 既存の revert の表示になり、未確認の枠は出ず、再送できる', () => {
    h.wait = WAIT_FAILED;
    h.recheck = { data: { status: 'reverted' }, isLoading: false, isError: false };
    renderWithIntl(form());
    expect(screen.getByText(/ネットワーク上で失敗/)).toBeInTheDocument();
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.queryByText(BODY)).toBeNull(); // revert に「もう一度送らないでください」と言わない
    expect(screen.queryByText(/応援ありがとう/)).toBeNull();
    // revert の後は txHash が残っても再送を許す (既存の canSubmit の条件)。
    expect(sendButton().disabled).toBe(false);
    sendButton().click();
    expect(h.send.sendTransaction).toHaveBeenCalledOnce();
  });

  it('revert の後に送り直す: 新しい tx の確定待ち → 成功で、成功の表示になりボタンが閉じる', () => {
    h.wait = WAIT_FAILED;
    h.recheck = { data: { status: 'reverted' }, isLoading: false, isError: false };
    const view = renderWithIntl(form());
    sendButton().click();
    expect(h.send.sendTransaction).toHaveBeenCalledOnce();

    // ウォレットが新しい hash を返し、その tx の確定を待っている (前の tx の revert は出さない)。
    h.send = { ...h.send, data: HASH2 };
    h.wait = { data: undefined, isLoading: true, isSuccess: false, isError: false };
    view.rerender(form());
    // 待つ先は新しい hash・同じチェーン (古い hash を待ったままでない)。
    expect(h.waitArgs).toEqual({ hash: HASH2, chainId: POLYGON.id, onReplaced: expect.any(Function) });
    expect(screen.getByRole('button', { name: /確定待ち/ })).toBeDisabled();
    expect(screen.queryByText(/ネットワーク上で失敗/)).toBeNull();
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(h.recheckArgs).toEqual({ hash: HASH2, chainId: POLYGON.id, query: { enabled: false } });

    // 新しい tx が成功: 成功の表示・新しい tx のリンク・ボタンは閉じる (三重に送らせない)。
    h.wait = { data: { status: 'success' }, isLoading: false, isSuccess: true, isError: false };
    view.rerender(form());
    expect(h.waitArgs).toEqual({ hash: HASH2, chainId: POLYGON.id, onReplaced: expect.any(Function) }); // 成功を返した待ちは新しい hash のもの
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ })).toHaveAttribute(
      'href',
      `${blockExplorerUrl(POLYGON.id)}/tx/${HASH2}`,
    );
    expect(screen.queryByText(/ネットワーク上で失敗/)).toBeNull();
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(sendButton().disabled).toBe(true);
    sendButton().click();
    expect(h.send.sendTransaction).toHaveBeenCalledOnce();
  });

  it('読み直しで success と分かった: 既存の成功の表示になり、再送はさせない', () => {
    h.wait = WAIT_FAILED;
    h.recheck = { data: { status: 'success' }, isLoading: false, isError: false };
    renderWithIntl(form());
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /エクスプローラで確認/ })).toBeInTheDocument();
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.queryByText('エラー')).toBeNull();
    expect(sendButton().disabled).toBe(true);
  });

  it('読み直しも失敗 (結果が分からない): 送信済み・未確認の枠と tx とエクスプローラのリンクを出す', () => {
    h.wait = WAIT_FAILED;
    h.recheck = RECHECK_FAILED;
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

  it('読み直しも失敗: 送るボタンは無効のまま (押しても送金を出さない)', () => {
    h.wait = WAIT_FAILED;
    h.recheck = RECHECK_FAILED;
    renderWithIntl(form());
    expect(sendButton().disabled).toBe(true);
    sendButton().click();
    expect(h.send.sendTransaction).not.toHaveBeenCalled();
  });

  it('未確認の枠の後で、読み直しが取れて success → 既存の成功の表示に切り替わる', () => {
    h.wait = WAIT_FAILED;
    h.recheck = RECHECK_FAILED;
    const view = renderWithIntl(form());
    expect(screen.getByText(TITLE)).toBeInTheDocument();

    h.recheck = { data: { status: 'success' }, isLoading: false, isError: false };
    view.rerender(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
    expect(sendButton().disabled).toBe(true); // 成功の後は今までどおり再送しない
  });

  it('未確認の枠の後で、読み直しが取れて reverted → 既存の失敗の表示に切り替わり、再送できる', () => {
    h.wait = WAIT_FAILED;
    h.recheck = RECHECK_FAILED;
    const view = renderWithIntl(form());
    expect(screen.getByText(TITLE)).toBeInTheDocument();

    h.recheck = { data: { status: 'reverted' }, isLoading: false, isError: false };
    view.rerender(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText(/ネットワーク上で失敗/)).toBeInTheDocument();
    expect(sendButton().disabled).toBe(false);
  });

  it('未確認の枠の後で、待ちそのものが取り直せて success → 既存の成功の表示に切り替わる', () => {
    h.wait = WAIT_FAILED;
    h.recheck = RECHECK_FAILED;
    const view = renderWithIntl(form());
    expect(screen.getByText(TITLE)).toBeInTheDocument();

    h.wait = { data: { status: 'success' }, isLoading: false, isSuccess: true, isError: false };
    view.rerender(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByText(/応援ありがとう/)).toBeInTheDocument();
  });

  it('確定待ちの間 (待ちを読み込み中) は枠を出さない', () => {
    h.wait = { data: undefined, isLoading: true, isSuccess: false, isError: false };
    renderWithIntl(form());
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(screen.getByRole('button', { name: /確定待ち/ })).toBeDisabled();
  });

  it('待ちで receipt を一度取れた後の取り直しの失敗では「未確認」と言わない (結果は分かっている)', () => {
    h.wait = { data: { status: 'success' }, isLoading: false, isSuccess: false, isError: true };
    h.recheck = RECHECK_FAILED;
    renderWithIntl(form());
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it('en: 同じ枠を英語で出す', () => {
    h.wait = WAIT_FAILED;
    h.recheck = RECHECK_FAILED;
    renderWithIntl(form(), { locale: 'en' });
    const box = screen.getByRole('alert');
    expect(box).toHaveTextContent("Your transfer was sent, but we couldn't confirm the result yet");
    expect(box).toHaveTextContent(
      "Please don't send it again. Check the result on the explorer using the link below.",
    );
    expect(screen.getByRole('link', { name: /View on explorer/ })).toBeInTheDocument();
  });
});
