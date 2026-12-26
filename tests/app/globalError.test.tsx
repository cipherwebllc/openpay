// ページ全体を描けなかったときの画面: ページの言語で案内と「読み込み直す」を出し、例外を Sentry へ送る。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
import * as Sentry from '@sentry/nextjs';
import GlobalError from '@/app/global-error';

const realLocation = window.location;
const reload = vi.fn();
const at = (pathname: string) =>
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, pathname, reload } });
const error = new Error('Loading chunk 1 failed.');

beforeEach(() => {
  vi.clearAllMocks();
  // <html> を test の div の中に描くための React の警告 (この test だけの形)。
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  vi.restoreAllMocks();
});

describe('GlobalError', () => {
  it.each([
    ['/ja/pay', 'ja', 'ページを表示できませんでした', /もう一度支払う前に/, '読み込み直す'],
    ['/en/pay', 'en', 'This page couldn’t be displayed', /before paying again/, 'Reload'],
    ['/en', 'en', 'This page couldn’t be displayed', /before paying again/, 'Reload'],
    ['/enjoy', 'ja', 'ページを表示できませんでした', /もう一度支払う前に/, '読み込み直す'],
  ])('%s: ページの言語で案内し、読み込み直せる', (pathname, lang, title, payment, label) => {
    at(pathname);
    render(<GlobalError error={error} />);
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByText(payment)).toBeInTheDocument();
    expect(document.querySelector('main')?.closest('html')?.lang).toBe(lang);
    expect(document.title).toBe(`${title} | OpenPay`);
    // 案内だけを alert にし、main の landmark とボタンは alert の外に置く。
    expect(within(screen.getByRole('main')).getByRole('alert')).toHaveTextContent(title);
    expect(within(screen.getByRole('alert')).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(reload).toHaveBeenCalledOnce();
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(error);
  });

  it('server で描いても落ちない (URL を読めないので日本語)', () => {
    vi.stubGlobal('window', undefined);
    try {
      expect(renderToString(<GlobalError error={error} />)).toContain('ページを表示できませんでした');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
