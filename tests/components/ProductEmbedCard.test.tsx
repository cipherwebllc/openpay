// 出品の画面の「サイトに貼るカード」(components/creator-store-seller/ProductEmbedCard.tsx) の検査:
// - 閉じている間は中身 (見本の画像・HTML の欄) を描かない
// - 見本・HTML の欄・コピーする文字列が同じ (lib/storeEmbedCard.ts の戻り値そのもの)
// - 合計は購入者が払う額 (hostedPurchaseTotalJpyc と同じ式)・「価格を表示する」で消せる・USDC の行は usdcEnabled だけ
// - コピーの結果を role="status" で伝え、失敗したら欄を選ぶ・欄は見える label で名前が付く (aria-label を使わない)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';
import { ProductEmbedCard } from '@/components/creator-store-seller/ProductEmbedCard';
import { groupDecimalString } from '@/lib/format';
import { hostedPurchaseTotalJpyc } from '@/lib/store/purchaseTotal';

const URL_ = 'https://test.local/ja/@alice?product=h_' + '5'.repeat(32);
const IMAGE = 'https://abc.public.blob.vercel-storage.com/store/item.png';

const writeText = vi.fn();

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});

afterEach(() => {
  // @ts-expect-error テストで足した readonly の browser API を外す。
  delete navigator.clipboard;
});

function renderCard(patch: Partial<Parameters<typeof ProductEmbedCard>[0]> = {}) {
  return renderWithIntl(
    <ProductEmbedCard
      url={URL_}
      title="販売中 PDF"
      imageUrl={IMAGE}
      emoji="📘"
      priceJpyc="1000"
      usdcEnabled
      {...patch}
    />,
  );
}

function open(container: HTMLElement) {
  const details = container.querySelector('details') as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event('toggle'));
}

function close(container: HTMLElement) {
  const details = container.querySelector('details') as HTMLDetailsElement;
  details.open = false;
  fireEvent(details, new Event('toggle'));
}

function preview(container: HTMLElement): HTMLElement {
  return container.querySelector('[data-embed-card-preview]') as HTMLElement;
}

function textarea(): HTMLTextAreaElement {
  return screen.getByLabelText('カードのHTML') as HTMLTextAreaElement;
}

describe('ProductEmbedCard', () => {
  it('閉じている間は見本の画像も HTML の欄も描かず、開くと出て、閉じると消える', () => {
    const { container } = renderCard();
    expect(screen.getByText('サイトに貼るカード')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
    open(container);
    expect(preview(container).querySelector('img')?.getAttribute('src')).toBe(IMAGE);
    expect(textarea()).toBeInTheDocument();
    close(container);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('見本・HTML の欄・コピーする文字列が同じで、リンク先は渡した商品ページの URL', async () => {
    const { container } = renderCard();
    open(container);
    const html = preview(container).innerHTML;
    expect(textarea().value).toBe(html);
    expect(preview(container).querySelector('a')?.getAttribute('href')).toBe(URL_);
    fireEvent.click(screen.getByRole('button', { name: 'HTMLをコピー' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(html));
    expect(await screen.findByRole('status')).toHaveTextContent('コピーしました');
  });

  it.each([
    ['1000', '1,010'],
    ['100', '101'],
    ['1', '2'],
  ])('合計は購入者が払う額 (%s → %s JPYC)', (priceJpyc, total) => {
    expect(groupDecimalString(hostedPurchaseTotalJpyc(priceJpyc))).toBe(total);
    const { container } = renderCard({ priceJpyc });
    open(container);
    expect(preview(container)).toHaveTextContent(`${total} JPYC (Polygon)`);
    expect(textarea().value).toContain(`${total} JPYC (Polygon)`);
  });

  it('「価格を表示する」を外すと、見本と欄から合計が消える', () => {
    const { container } = renderCard();
    open(container);
    fireEvent.click(screen.getByRole('checkbox', { name: '価格を表示する' }));
    expect(preview(container)).not.toHaveTextContent('JPYC (Polygon)');
    expect(textarea().value).not.toContain('JPYC (Polygon)');
    expect(textarea().value).toBe(preview(container).innerHTML);
  });

  it('USDC の行は usdcEnabled のときだけ', () => {
    const on = renderCard();
    open(on.container);
    expect(preview(on.container)).toHaveTextContent('USDC (Base) でも購入可');
    on.unmount();
    const off = renderCard({ usdcEnabled: false });
    open(off.container);
    expect(preview(off.container)).not.toHaveTextContent('USDC');
  });

  it('コピーできなかったら伝えて、欄を選んだ状態にする', async () => {
    writeText.mockRejectedValueOnce(new Error('clipboard_denied'));
    const { container } = renderCard();
    open(container);
    fireEvent.click(screen.getByRole('button', { name: 'HTMLをコピー' }));
    expect(await screen.findByText('コピーできませんでした。下の欄の文を選んでコピーしてください。')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('コピーできませんでした');
    // focus は描画の後の useEffect で移る。React はその effect を描画と別の順番で流し、findByText は文が出た後に
    // 短い timer を 1 回待つだけなので、混んだ CI では focus が移る前に戻ることがある。移るまで待つ。
    await waitFor(() => expect(document.activeElement).toBe(textarea()));
  });

  it('コピーの結果は、そのときの HTML にだけ出る (価格を切り替えると消え、閉じて開き直すと残らない)', async () => {
    writeText.mockRejectedValueOnce(new Error('clipboard_denied'));
    const { container } = renderCard();
    open(container);
    fireEvent.click(screen.getByRole('button', { name: 'HTMLをコピー' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('コピーできませんでした'));
    fireEvent.click(screen.getByRole('checkbox', { name: '価格を表示する' }));
    expect(screen.getByRole('status')).toHaveTextContent('');
    fireEvent.click(screen.getByRole('checkbox', { name: '価格を表示する' }));
    expect(screen.getByRole('status')).toHaveTextContent('コピーできませんでした');
    // 価格を外したまま閉じて開き直すと、切り替えも結果も初めの状態に戻る。
    fireEvent.click(screen.getByRole('checkbox', { name: '価格を表示する' }));
    close(container);
    open(container);
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(screen.getByRole('checkbox', { name: '価格を表示する' })).toBeChecked();
  });

  it('前の試行の結果が後から届いても、最新の試行の結果を上書きしない', async () => {
    let resolveFirst: () => void = () => {};
    writeText
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
      .mockRejectedValueOnce(new Error('clipboard_denied'));
    const { container } = renderCard();
    open(container);
    const button = screen.getByRole('button', { name: 'HTMLをコピー' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('コピーできませんでした'));
    resolveFirst();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole('status')).toHaveTextContent('コピーできませんでした');
  });

  it('結果が届く前に価格を切り替えたら、失敗しても checkbox から focus を奪わない', async () => {
    let rejectCopy: (error: Error) => void = () => {};
    writeText.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectCopy = reject; }));
    const { container } = renderCard();
    open(container);
    fireEvent.click(screen.getByRole('button', { name: 'HTMLをコピー' }));
    const checkbox = screen.getByRole('checkbox', { name: '価格を表示する' });
    checkbox.focus();
    fireEvent.click(checkbox);
    rejectCopy(new Error('clipboard_denied'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).not.toBe(textarea());
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  it('HTML の欄は見える label で名前が付き、aria-label を使わない', () => {
    const { container } = renderCard();
    open(container);
    expect(textarea().readOnly).toBe(true);
    expect(container.querySelector('[aria-label]')).toBeNull();
  });

  it('リンク先に使えない URL ではカードの導線を出さない', () => {
    const { container } = renderCard({ url: 'http://example.com/ja/@alice?product=h_1' });
    expect(container.querySelector('details')).toBeNull();
  });
});
