import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { NotReadyHint, firstInputUnder, jumpToField } from '@/components/NotReadyHint';

// jsdom は scrollIntoView を持たないので、各テストで見張りを置いて外す。
let scroll: ReturnType<typeof vi.fn>;
beforeEach(() => {
  scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll as unknown as Element['scrollIntoView'];
});
afterEach(() => {
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

describe('NotReadyHint (会計バーの押せない理由)', () => {
  it('動かす先が無いときは今までどおりの文字だけ (押せるものを増やさない)', () => {
    render(<NotReadyHint text="受取先が未設定" />);
    expect(screen.getByText('受取先が未設定').tagName).toBe('DIV');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('動かす先があるときは、見えている文字を名前にしたボタンになり、押すと動かす', () => {
    const onJump = vi.fn();
    render(<NotReadyHint text="受取先が未設定" onJump={onJump} />);
    const button = screen.getByRole('button', { name: '受取先が未設定' });
    expect(button).not.toHaveAttribute('aria-label');
    fireEvent.click(button);
    expect(onJump).toHaveBeenCalledTimes(1);
  });
});

describe('jumpToField', () => {
  it('見出しの section の最初の入力欄を、画面の中ほどへ動かして focus する (ほかの section の欄ではない)', () => {
    render(
      <>
        <section>
          <h2 id="other">別の欄</h2>
          <input aria-label="別の入力" />
        </section>
        <section>
          <h2 id="receiver">受け取るウォレット</h2>
          <input aria-label="受取先" />
        </section>
      </>,
    );
    jumpToField(firstInputUnder('receiver'));
    const input = screen.getByRole('textbox', { name: '受取先' });
    expect(input).toHaveFocus();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.instances[0]).toBe(input);
    expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
  });

  it('入力欄の無い所は見出しを focus する (tabIndex={-1})・見出しが無ければ欄も無い', () => {
    render(
      <>
        <input aria-label="値引き" />
        <section>
          <h2 id="products" tabIndex={-1}>
            商品
          </h2>
          <button type="button">コーヒー</button>
        </section>
      </>,
    );
    jumpToField(screen.getByRole('textbox', { name: '値引き' }));
    expect(screen.getByRole('textbox', { name: '値引き' })).toHaveFocus();
    jumpToField(document.getElementById('products'));
    expect(screen.getByRole('heading', { name: '商品' })).toHaveFocus();
    expect(firstInputUnder('products')).toBeNull();
    expect(firstInputUnder('missing')).toBeNull();
  });

  it('動きを減らす設定なら一気に動かす・欄がまだ無ければ何もしない', () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    render(<input aria-label="金額" />);
    jumpToField(screen.getByRole('textbox', { name: '金額' }));
    expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
    expect(() => jumpToField(null)).not.toThrow();
    expect(scroll).toHaveBeenCalledTimes(1);
  });
});
