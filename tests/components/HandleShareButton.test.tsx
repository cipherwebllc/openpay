import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithIntl } from '../_helpers/i18n';
import { HandleShareButton } from '@/components/HandleShareButton';

const useOriginMock = vi.fn(() => 'https://open-pay.test');

vi.mock('@/hooks/useOrigin', () => ({
  useOrigin: () => useOriginMock(),
}));

describe('HandleShareButton', () => {
  const writeText = vi.fn<(value: string) => Promise<void>>();

  beforeEach(() => {
    useOriginMock.mockReturnValue('https://open-pay.test');
    writeText.mockReset();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('origin 確定前は共有ボタンを disabled にする', () => {
    useOriginMock.mockReturnValue('');
    renderWithIntl(<HandleShareButton handle="alice" />);
    expect(screen.getByRole('button', { name: '共有' })).toBeDisabled();
  });

  it('URL をコピーし、コピー済みフィードバックを表示する', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    renderWithIntl(<HandleShareButton handle="alice" />);

    await user.click(screen.getByRole('button', { name: '共有' }));
    await user.click(screen.getByRole('button', { name: 'URL をコピー' }));

    expect(writeText).toHaveBeenCalledWith('https://open-pay.test/@alice');
    expect(screen.getByRole('button', { name: 'コピーしました' })).toBeInTheDocument();
  });

  it('QR を表示し、X には name を含む共有 URL を渡す', async () => {
    const user = userEvent.setup();
    renderWithIntl(<HandleShareButton handle="alice" name="Alice" />, { locale: 'en' });

    await user.click(screen.getByRole('button', { name: 'Share' }));
    const x = screen.getByRole('link', { name: 'Share on X' });
    const href = x.getAttribute('href') ?? '';
    expect(href).toContain('twitter.com/intent/tweet');
    expect(href).toContain(encodeURIComponent('Share Alice (@alice)'));
    expect(href).toContain(encodeURIComponent('https://open-pay.test/@alice'));

    await user.click(screen.getByRole('button', { name: 'Show QR code' }));
    expect(screen.getByRole('dialog', { name: '@alice QR code' })).toBeInTheDocument();
    expect(screen.getByText('https://open-pay.test/@alice')).toBeInTheDocument();
  });

  it('商品ページ (product) では商品の URL と商品名の文を共有する (X のカードが商品のカードになる)', async () => {
    const user = userEvent.setup();
    // userEvent.setup() が clipboard を差し替えるので、その後で戻す (上のコピーのテストと同じ)。
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const product = { id: 'h_abc', title: 'BI の本 | Basic Income' };
    renderWithIntl(<HandleShareButton handle="alice" name="Alice" product={product} />);

    await user.click(screen.getByRole('button', { name: '共有' }));
    const href = screen.getByRole('link', { name: 'X でシェア' }).getAttribute('href') ?? '';
    expect(href).toContain(encodeURIComponent('BI の本 | Basic Income | OpenPay'));
    expect(href).toContain(encodeURIComponent('https://open-pay.test/@alice?product=h_abc'));
    expect(href).not.toContain(encodeURIComponent('Alice (@alice)'));

    await user.click(screen.getByRole('button', { name: 'URL をコピー' }));
    expect(writeText).toHaveBeenCalledWith('https://open-pay.test/@alice?product=h_abc');

    await user.click(screen.getByRole('button', { name: 'QR を表示' }));
    expect(screen.getByRole('dialog', { name: '商品の QR コード' })).toBeInTheDocument();
    expect(screen.getByText('https://open-pay.test/@alice?product=h_abc')).toBeInTheDocument();
  });

  it('商品ページのその他の共有も商品の URL と文', async () => {
    const user = userEvent.setup();
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    renderWithIntl(<HandleShareButton handle="alice" product={{ id: 'h_abc', title: 'Kit' }} />, { locale: 'en' });

    await user.click(screen.getByRole('button', { name: 'Share' }));
    await user.click(screen.getByRole('button', { name: /More/ }));

    await waitFor(() =>
      expect(share).toHaveBeenCalledWith({
        title: 'Kit | OpenPay',
        text: 'Kit | OpenPay',
        url: 'https://open-pay.test/@alice?product=h_abc',
      }),
    );
  });

  it('navigator.share 非対応ではその他の共有を出さない', async () => {
    const user = userEvent.setup();
    renderWithIntl(<HandleShareButton handle="alice" />);

    await user.click(screen.getByRole('button', { name: '共有' }));
    expect(screen.queryByRole('button', { name: 'その他の共有…' })).not.toBeInTheDocument();
  });

  it('native share の AbortError はユーザー取消として握りつぶす', async () => {
    const user = userEvent.setup();
    const share = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError'));
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    renderWithIntl(<HandleShareButton handle="alice" />);

    await user.click(screen.getByRole('button', { name: '共有' }));
    await user.click(screen.getByRole('button', { name: 'その他の共有…' }));

    await waitFor(() =>
      expect(share).toHaveBeenCalledWith({
        title: '@alice をシェア',
        text: '@alice をシェア',
        url: 'https://open-pay.test/@alice',
      }),
    );
    expect(screen.getByRole('button', { name: 'その他の共有…' })).toBeInTheDocument();
  });

  it('night は明色系のボタンとポップオーバーを使う', async () => {
    const user = userEvent.setup();
    renderWithIntl(<HandleShareButton handle="alice" dark />);
    const trigger = screen.getByRole('button', { name: '共有' });
    expect(trigger.className).toContain('border-white/20');

    await user.click(trigger);
    expect(screen.getByText('URL をコピー').parentElement?.className).toContain(
      'bg-slate-900',
    );
  });
});
