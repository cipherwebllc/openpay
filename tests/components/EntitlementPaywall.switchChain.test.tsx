// components/EntitlementPaywall.tsx (CSV 24 時間パスの購入画面): 「… に切り替える」が失敗したら
// (ウォレットでの取り消しを除く)、ボタンの下に知らせ、記録 (logger.warn wallet.switch_chain_failed) に残す
// (#992 の支払い画面と同じ・第 9 回レビュー F-03)。文言は CsvPass の実際の訳で確かめる。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';

const h = vi.hoisted(() => ({
  // switchChain の呼び出しと、押したときの失敗 (tests/_helpers/switchChainStub.ts)。
  switch: { switchChain: vi.fn(), error: null as Error | null, hold: false, release: () => {} },
  // Ethereum mainnet: テストは testnet の構成なので JPYC の対応外 = 「… に切り替える」が出る。
  account: { isConnected: true, chainId: 1 as number | undefined, connector: { id: 'metaMaskSDK' } },
  sub: {
    start: vi.fn(),
    startGasPaid: vi.fn(),
    retrySubscribe: vi.fn(),
    retryRelay: vi.fn(),
    gasless: false, // 対応外のチェーンではガスレスも使えない (useJpycEntitlementPay)。
    gaslessUnavailable: false,
    canRetryRelay: false,
    isRelayUncertain: false,
    isPaying: false,
    isSubscribing: false,
    isSuccess: false,
    isPayError: false,
    isSubscribeError: false,
    expiresAt: null,
    error: null,
  },
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, feeReceiverConfigured: true } };
});
vi.mock('wagmi', async () => {
  const { useSwitchChainStub } = await import('../_helpers/switchChainStub');
  return {
    useAccount: () => h.account,
    useSwitchChain: () => useSwitchChainStub(h.switch),
  };
});
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: true,
    signIn: vi.fn(),
    isSigningIn: false,
    mismatch: false,
    signInError: null,
  }),
}));
vi.mock('@/hooks/useCsvPassSubscribe', () => ({ useCsvPassSubscribe: () => h.sub }));

import { CsvPassPaywall } from '@/components/CsvPassPaywall';
import { logger } from '@/lib/logger';
import { defaultDeploymentForSymbol } from '@/lib/tokens';

const jpyc = defaultDeploymentForSymbol('jpyc');

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  h.switch.switchChain.mockReset();
  h.switch.error = null;
  h.switch.hold = false;
  h.switch.release = () => {};
  h.account = { isConnected: true, chainId: 1, connector: { id: 'metaMaskSDK' } };
  warn =vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

describe('EntitlementPaywall チェーンの切り替えの失敗', () => {
  it('切り替えが失敗したら、ボタンの下に知らせを出し、どの画面か・目的のチェーンを記録する', () => {
    const error = new Error('Unrecognized chain ID "0x13882".');
    h.switch.error = error;
    renderWithIntl(<CsvPassPaywall />);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `${jpyc.name} に切り替える` }));
    expect(h.switch.switchChain).toHaveBeenCalledWith({ chainId: jpyc.chainId });
    expect(screen.getByRole('alert')).toHaveTextContent(
      `${jpyc.name} に切り替えられませんでした。ウォレットのアプリで ${jpyc.name} を選んでから、もう一度お試しください。`,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'wallet.switch_chain_failed',
      expect.objectContaining({ surface: 'entitlement-paywall', chainId: jpyc.chainId, error }),
    );
  });

  it('en でも同じ知らせを出す (namespace にキーがある)', () => {
    h.switch.error = new Error('Unrecognized chain ID "0x13882".');
    renderWithIntl(<CsvPassPaywall />, { locale: 'en' });
    fireEvent.click(screen.getByRole('button', { name: `Switch to ${jpyc.name}` }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      `Couldn’t switch to ${jpyc.name}. Select ${jpyc.name} in your wallet app, then try again.`,
    );
  });

  it('ウォレットで取り消した (user rejected) なら、知らせず記録もしない', () => {
    h.switch.error = new Error('User rejected the request.');
    renderWithIntl(<CsvPassPaywall />);
    fireEvent.click(screen.getByRole('button', { name: `${jpyc.name} に切り替える` }));
    // fireEvent は act の中で走る = 失敗の描画と記録の effect はここまでに済んでいる。
    expect(h.switch.switchChain).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('切り替えの待ちの間はボタンを押せない・失敗の後に押し直したら、前の知らせを消す', () => {
    const button = () => screen.getByRole('button', { name: `${jpyc.name} に切り替える` });
    h.switch.error = new Error('Unrecognized chain ID "0x13882".');
    renderWithIntl(<CsvPassPaywall />);
    fireEvent.click(button());
    expect(screen.getByRole('alert')).toHaveTextContent(`${jpyc.name} に切り替えられませんでした。`);
    // 押し直す: ウォレットの応答を待つ間 (pending) は押せず、前の失敗の知らせは出さない。
    h.switch.hold = true;
    h.switch.error = null;
    fireEvent.click(button());
    expect(button()).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();
    // 今度は失敗しなかった → 押せるように戻り、知らせも出ない。記録は最初の失敗の 1 回だけ。
    act(() => h.switch.release());
    expect(button()).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('失敗の後に接続を切ったら、知らせを消す', () => {
    h.switch.error = new Error('Unrecognized chain ID "0x13882".');
    const { rerender } = renderWithIntl(<CsvPassPaywall />);
    fireEvent.click(screen.getByRole('button', { name: `${jpyc.name} に切り替える` }));
    expect(screen.getByRole('alert')).toHaveTextContent(`${jpyc.name} に切り替えられませんでした。`);
    h.account = { isConnected: false, chainId: undefined, connector: { id: 'metaMaskSDK' } };
    rerender(<CsvPassPaywall />);
    // サインインの記録は残っているので「… に切り替える」は残るが、失敗の知らせは出さない。
    expect(screen.getByRole('button', { name: `${jpyc.name} に切り替える` })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
