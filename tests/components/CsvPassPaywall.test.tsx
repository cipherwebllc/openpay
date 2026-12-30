import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ja from '@/messages/ja.json';
import en from '@/messages/en.json';

const sub = vi.hoisted(() => ({
  start: vi.fn(),
  startGasPaid: vi.fn(),
  retrySubscribe: vi.fn(),
  retryRelay: vi.fn(),
  gasless: true,
  gaslessUnavailable: false,
  canRetryRelay: false,
  isRelayUncertain: false,
  isPaying: false,
  isSubscribing: false,
  isSuccess: false,
  isPayError: false,
  isSubscribeError: false,
  expiresAt: null as number | null,
  error: null as Error | null,
}));

// SIWE と env は test ごとに差し替える。
const siwe = vi.hoisted(() => ({
  isSignedIn: true,
  signIn: vi.fn(),
  isSigningIn: false,
  mismatch: false,
  signInError: null as Error | null,
}));
const envMock = vi.hoisted(() => ({ feeReceiverConfigured: true }));

const wording = vi.hoisted(() => ({ locale: null as 'ja' | 'en' | null }));
vi.mock('next-intl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-intl')>();
  return {
    useTranslations: (namespace: 'CsvPass') => wording.locale
      ? actual.createTranslator({
          locale: wording.locale,
          messages: wording.locale === 'ja' ? ja : en,
          namespace,
        })
      : (key: string) => key,
  };
});
vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: true, chainId: 137 }),
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
}));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => siwe,
}));
vi.mock('@/hooks/useCsvPassSubscribe', () => ({
  useCsvPassSubscribe: () => sub,
}));
vi.mock('@/lib/env', () => ({
  env: envMock,
}));
vi.mock('@/lib/tokens', () => {
  const deployment = { chainId: 137, name: 'Polygon', address: '0x1' };
  return {
    resolveDeployment: () => deployment,
    defaultDeploymentForSymbol: () => deployment,
  };
});

import { CsvPassPaywall } from '@/components/CsvPassPaywall';

beforeEach(() => {
  wording.locale = null;
  sub.start.mockClear();
  sub.startGasPaid.mockClear();
  sub.retrySubscribe.mockClear();
  sub.retryRelay.mockClear();
  sub.gasless = true;
  sub.gaslessUnavailable = false;
  sub.canRetryRelay = false;
  sub.isRelayUncertain = false;
  sub.isPaying = false;
  sub.isSubscribing = false;
  sub.isSuccess = false;
  sub.isPayError = false;
  sub.isSubscribeError = false;
  sub.expiresAt = null;
  sub.error = null;
  siwe.isSignedIn = true;
  siwe.signIn = vi.fn();
  siwe.isSigningIn = false;
  siwe.mismatch = false;
  siwe.signInError = null;
  envMock.feeReceiverConfigured = true;
});

describe('CsvPassPaywall: サインインから支払い・確認まで', () => {
  it('FEE_RECEIVER 未設定なら準備中を出し、購入フローを一切描画しない', () => {
    envMock.feeReceiverConfigured = false;
    sub.gasless = false; // 受取先が無ければガスレスも使えない (useJpycEntitlementPay)。
    render(<CsvPassPaywall />);
    expect(screen.getByText('misconfigured')).toBeInTheDocument();
    // 未設定の宛先へ送らせない。
    expect(screen.queryByText('confirmPrice')).toBeNull();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('SIWE 未ログインならサインインのボタンだけを出し、押すと署名文言を渡して signIn を呼ぶ', () => {
    siwe.isSignedIn = false;
    siwe.signIn = vi.fn().mockResolvedValue(undefined);
    render(<CsvPassPaywall />);
    expect(screen.queryByText('confirmPrice')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'signIn' }));
    expect(siwe.signIn).toHaveBeenCalledTimes(1);
    expect(siwe.signIn).toHaveBeenCalledWith('signInStatement');
  });

  it('署名失敗時は signInError を表示する', () => {
    siwe.isSignedIn = false;
    siwe.signInError = new Error('User rejected the request.');
    render(<CsvPassPaywall />);
    expect(screen.getByText('signInError')).toBeInTheDocument();
  });

  it.each([
    { gasless: true, cta: 'payCtaGasless', gas: 'confirmGasGasless', note: 'note noteGasless', hidden: ['confirmGas', 'payCta'], hiddenNote: /noteGasPaid/ },
    { gasless: false, cta: 'payCta', gas: 'confirmGas', note: 'note noteGasPaid', hidden: ['confirmGasGasless', 'payCtaGasless'], hiddenNote: /noteGasless/ },
  ])('gasless=$gasless: 確認項目と合うガス代の説明を出し、確認してから $cta で start を呼ぶ', ({ gasless, cta, gas, note, hidden, hiddenNote }) => {
    sub.gasless = gasless;
    render(<CsvPassPaywall />);
    for (const key of ['confirmPrice', 'confirmNoAutoRenew', 'confirmNoRefund', 'confirmNoStacking', 'confirmOverpay', gas]) {
      expect(screen.getByText(key)).toBeInTheDocument();
    }
    // 返金不可・自動更新なしの注記 (note) と、送り方に合うガス代の補足を並べて出す。
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.queryByText(hiddenNote)).toBeNull();

    // 確認の前は支払いのボタンを出さない。
    expect(screen.queryByRole('button', { name: cta })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'reviewCta' }));
    for (const key of hidden) expect(screen.queryByText(key)).toBeNull();
    expect(sub.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: cta }));
    expect(sub.start).toHaveBeenCalledTimes(1);
    expect(sub.startGasPaid).not.toHaveBeenCalled();
  });

  it('支払い中・検証中は CTA を無効化しラベルを切り替える', () => {
    const { rerender } = render(<CsvPassPaywall />);
    fireEvent.click(screen.getByRole('button', { name: 'reviewCta' }));

    sub.isPaying = true;
    rerender(<CsvPassPaywall />);
    expect(screen.getByRole('button', { name: 'paying' })).toBeDisabled();

    sub.isPaying = false;
    sub.isSubscribing = true;
    rerender(<CsvPassPaywall />);
    expect(screen.getByRole('button', { name: 'verifying' })).toBeDisabled();
  });

  it.each([
    ['失効時刻あり', Date.UTC(2026, 5, 30), 'granted'],
    ['失効時刻が不明', null, 'grantedNoDate'],
  ] as const)('成功 (%s) は付与の表示だけにし、支払いのボタンを出さない', (_label, expiresAt, text) => {
    sub.isSuccess = true;
    sub.expiresAt = expiresAt;
    render(<CsvPassPaywall />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('検証の失敗は再検証 (retrySubscribe) だけを出し、再送金のボタンを出さない', () => {
    sub.isSubscribeError = true;
    sub.error = new Error('verify_unavailable');
    render(<CsvPassPaywall />);
    expect(screen.getByText('verifyError')).toBeInTheDocument();
    // 送金は確定済みなので、もう一度払わせない。
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'retryVerify' }));
    expect(sub.retrySubscribe).toHaveBeenCalledTimes(1);
    expect(sub.start).not.toHaveBeenCalled();
  });

  // ガスレスの署名を断ったときは error が null のまま pay-error になる (useJpycEntitlementPay)。
  it.each([
    { label: 'ガスあり', gasless: false, error: new Error('insufficient_balance') },
    { label: 'ガスレスの署名の拒否', gasless: true, error: null },
  ])('通常の送金の失敗 ($label) は payError を表示する', ({ gasless, error }) => {
    sub.gasless = gasless;
    const { rerender } = render(<CsvPassPaywall />);
    fireEvent.click(screen.getByRole('button', { name: 'reviewCta' }));
    sub.isPayError = true;
    sub.error = error;
    rerender(<CsvPassPaywall />);
    expect(screen.getByText('payError')).toBeInTheDocument();
    expect(screen.queryByText('relayUnavailable')).toBeNull();
  });
});

describe('CsvPassPaywall gas-paid fallback consent', () => {
  it.each(['ja', 'en'] as const)('%s: 再 POST の結果不明時は確認中・再試行を表示し、失敗や再購入へ誘導しない', (locale) => {
    wording.locale = locale;
    const messages = locale === 'ja' ? ja.CsvPass : en.CsvPass;
    const view = render(<CsvPassPaywall />);
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();

    sub.canRetryRelay = true;
    sub.isRelayUncertain = true;
    sub.isPayError = true;
    view.rerender(<CsvPassPaywall />);

    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent(locale === 'ja'
      ? '送金結果をまだ確認できていません。「送信を再試行」を押してください（再署名やガス払いの送金は不要です）'
      : 'The transfer result is not confirmed yet. Press “Retry sending” (no new signature or gas-paid transfer is needed).');
    expect(screen.queryByText(messages.verifying)).toBeNull();
    expect(screen.queryByText(messages.payError.replace('{reason}', 'error'))).toBeNull();
    expect(screen.queryByText(messages.relayUnavailable)).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: messages.retryRelay }));
    expect(sub.retryRelay).toHaveBeenCalledTimes(1);
    expect(sub.start).not.toHaveBeenCalled();
    expect(sub.startGasPaid).not.toHaveBeenCalled();

    sub.canRetryRelay = false;
    sub.isRelayUncertain = false;
    sub.isPayError = false;
    sub.isSuccess = true;
    view.rerender(<CsvPassPaywall />);
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toBeEmptyDOMElement();
  });

  it('503 後はガスレス同意を流用せず、ガス代負担表示で再確認してから fallback を実行する', () => {
    const view = render(<CsvPassPaywall />);
    expect(screen.getByText('confirmGasGasless')).toBeInTheDocument();
    expect(screen.getByText(/noteGasless/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'reviewCta' }));
    expect(screen.getByRole('button', { name: 'payCtaGasless' })).toBeInTheDocument();

    sub.gaslessUnavailable = true;
    view.rerender(<CsvPassPaywall />);
    expect(screen.getByText('confirmGas')).toBeInTheDocument();
    expect(screen.getByText(/noteGasPaid/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'fallbackGasPaid' })).toBeNull();
    expect(screen.getByRole('button', { name: 'reviewCta' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'reviewCta' }));
    fireEvent.click(screen.getByRole('button', { name: 'fallbackGasPaid' }));
    expect(sub.startGasPaid).toHaveBeenCalledTimes(1);
    expect(sub.start).not.toHaveBeenCalled();
  });

  it('ガスあり fallback の送金失敗を payError として表示する', () => {
    sub.gaslessUnavailable = true;
    const view = render(<CsvPassPaywall />);
    fireEvent.click(screen.getByRole('button', { name: 'reviewCta' }));

    sub.isPayError = true;
    sub.error = new Error('insufficient_balance');
    view.rerender(<CsvPassPaywall />);
    expect(screen.getByText('payError')).toBeInTheDocument();
  });
});

// 実際の ICU 翻訳で価格も検証し、key だけ返す mock が placeholder 未供給を隠すのを防ぐ。
describe('CsvPassPaywall 厳密額の公開文言', () => {
  it.each([
    ['ja', '100 JPYC ちょうどを送金してください。異なる金額では CSV パスを付与できません。'],
    ['en', 'Send exactly 100 JPYC. A CSV pass cannot be granted for any other amount.'],
  ] as const)('%s で価格を埋めた確認文を支払い前に表示', (locale, text) => {
    wording.locale = locale;
    render(<CsvPassPaywall />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(sub.start).not.toHaveBeenCalled();
  });
});
