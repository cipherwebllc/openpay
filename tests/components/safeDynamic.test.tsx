// 支払いの後に読み込む表示の部品が読めなくても・描画で落ちても、ページは残り、最小の表示が出る。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';

// 本番の app router の next/dynamic (React.lazy の実装) を使う (vitest の既定は、失敗を飲み込む Pages 用)。
vi.mock('next/dynamic', async () => ({ default: (await import('next/dist/shared/lib/app-dynamic')).default }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const parts = vi.hoisted(() => ({ fail: true, reads: [] as string[] }));
function failing(name: string) {
  parts.reads.push(name);
  if (parts.fail) throw Object.assign(new Error('Loading chunk 1 failed.'), { name: 'ChunkLoadError' });
  return function RealPart() { return <p>real:{name}</p>; };
}
vi.mock('@/components/SuccessOverlay', () => ({ get SuccessOverlay() { return failing('SuccessOverlay'); } }));
vi.mock('@/components/PaymentStatusPanel', () => ({ get PaymentStatusPanel() { return failing('PaymentStatusPanel'); } }));
vi.mock('@/components/PayerReceiptCompletion', () => ({ get PayerReceiptCompletion() { return failing('PayerReceiptCompletion'); } }));

import { logger } from '@/lib/logger';
import { safeDynamic } from '@/components/safeDynamic';
import { PaymentSuccessOverlay, preloadPaymentParts } from '@/components/PaymentSuccessOverlay';
import { PaymentStatusPanel } from '@/components/checkout/paymentStatusPanelLazy';

const chunkError = () => Object.assign(new Error('Loading chunk 1 failed.'), { name: 'ChunkLoadError' });
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  vi.clearAllMocks();
  parts.fail = true;
  parts.reads = [];
  // React は境界で受け止めた例外も console.error に出す (想定どおりの出力)。
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('safeDynamic', () => {
  const Real = ({ text }: { text: string }) => <p>real:{text}</p>;
  const page = (Part: (props: { text: string }) => React.ReactNode, text = 'a') => (
    <><p>page</p><Part text={text} /></>
  );

  it('読めなければページを残して最小の表示を出し、props の更新も映し、次に出すときは読み直す', async () => {
    const load = vi.fn<() => Promise<typeof Real>>().mockRejectedValueOnce(chunkError()).mockResolvedValue(Real);
    const Part = safeDynamic('Part', load, ({ text }) => <p>plain:{text}</p>);
    const first = renderWithIntl(page(Part));
    expect(await screen.findByText('plain:a')).toBeInTheDocument();
    first.rerender(page(Part, 'b'));
    expect(screen.getByText('plain:b')).toBeInTheDocument();
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(vi.mocked(logger.warn).mock.calls).toEqual([
      ['payment.part.display_failed', { part: 'Part', reason: 'ChunkLoadError' }],
    ]);
    first.unmount();
    renderWithIntl(page(Part));
    expect(await screen.findByText('real:a')).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('届くまではページだけが出ていて、届いたら部品を出す。失敗の記録は残さない', async () => {
    let arrive = (_: typeof Real) => {};
    const Part = safeDynamic('Part', () => new Promise<typeof Real>((resolve) => { arrive = resolve; }), () => <p>plain</p>);
    renderWithIntl(page(Part));
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(screen.queryByText('plain')).toBeNull();
    arrive(Real);
    expect(await screen.findByText('real:a')).toBeInTheDocument();
    expect(screen.queryByText('plain')).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('描画の例外も受け止め、例外の文は記録しない', async () => {
    const Broken = (_: { text: string }): React.ReactNode => { throw new TypeError('secret-0xabc'); };
    renderWithIntl(page(safeDynamic('Part', async () => Broken)));
    await waitFor(() => expect(vi.mocked(logger.warn).mock.calls).toEqual([
      ['payment.part.display_failed', { part: 'Part', reason: 'TypeError' }],
    ]));
    expect(screen.getByText('page')).toBeInTheDocument();
  });

  it('先読みの失敗は投げず、出すときに読み直す', async () => {
    const load = vi.fn<() => Promise<typeof Real>>().mockRejectedValueOnce(chunkError()).mockResolvedValue(Real);
    const Part = safeDynamic('Part', load);
    Part.preload();
    await flush();
    renderWithIntl(page(Part));
    expect(await screen.findByText('real:a')).toBeInTheDocument();
  });
});

describe('支払いの部品の最小の表示', () => {
  it('完了: 題・金額・受付番号・Tx Hash を出し、一度だけ focus を移す', async () => {
    const payload = { amountDisplay: '1,500 JPYC', txHash: '0xabc', orderNo: 'ord-42' };
    const overlay = () => <><button>other</button><PaymentSuccessOverlay dismissed={false} payload={{ ...payload }} onDismiss={() => {}} /></>;
    const view = renderWithIntl(overlay());
    const plain = await screen.findByRole('status');
    for (const text of ['決済完了', '1,500 JPYC', 'ord-42', '0xabc']) expect(plain).toHaveTextContent(text);
    expect(plain).toHaveFocus();
    screen.getByText('other').focus();
    view.rerender(overlay());
    expect(screen.getByText('other')).toHaveFocus();
  });

  it('確認待ち: 案内と識別子と再確認のボタンを残し、押せない指定も守る', async () => {
    const onAction = vi.fn();
    const panel = (disabled: boolean) => (
      <PaymentStatusPanel title="確認中" body="もう一度支払わないで" hint="補足" identifier="0xid" actionLabel="再確認" actionDisabled={disabled} onAction={onAction} />
    );
    const view = renderWithIntl(panel(false));
    for (const text of ['確認中', 'もう一度支払わないで', '補足', '0xid']) expect(await screen.findByText(text)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '再確認' }));
    expect(onAction).toHaveBeenCalledTimes(1);
    view.rerender(panel(true));
    expect(screen.getByRole('button', { name: '再確認' })).toBeDisabled();
  });

  it('先読みは、完了・確認待ち・控えと、渡した結果の欄を読む', async () => {
    const result = { preload: vi.fn() };
    preloadPaymentParts(result);
    await waitFor(() => expect([...parts.reads].sort()).toEqual(['PayerReceiptCompletion', 'PaymentStatusPanel', 'SuccessOverlay']));
    expect(result.preload).toHaveBeenCalledTimes(1);
  });

  // 支払いの後に出る部品を生の next/dynamic で足すと、読めないときにページごと消える。支払いの前に要る部品だけを許す。
  it.each([
    ['PaymentForm', ['CrossChainHint', 'SignReassurance']],
    ['TipForm', ['CrossChainHint', 'TipStandardEngine', 'SignReassurance']],
    ['CheckoutForm', ['SignReassurance']],
    ['PaymentSuccessOverlay', []],
  ])('%s の生の next/dynamic は、支払いの前に要る部品だけ', (file, allowed) => {
    const source = readFileSync(`components/${file}.tsx`, 'utf8');
    expect([...source.matchAll(/const (\w+) = dynamic\(/g)].map((m) => m[1])).toEqual(allowed);
  });
});
