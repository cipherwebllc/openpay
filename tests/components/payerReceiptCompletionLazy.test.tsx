// 受領控えの chunk の読み込みに失敗しても・まだ届いていなくても、/checkout の完了の枠 (受付番号・移動の案内) は残る。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';

const chunk = vi.hoisted(() => ({ load: (): Promise<void> => Promise.resolve(), attempts: 0 }));

// 本番の app router の next/dynamic (React.lazy の実装) を使う。理由は CreatorStoreSellerPanel.listingAssistantLoad.test.tsx と同じ。
vi.mock('next/dynamic', async () => {
  const { default: dynamic } = (await import('next/dist/shared/lib/app-dynamic')) as unknown as typeof import('next/dynamic');
  const wrapped: typeof dynamic = (loader, options) => {
    if (typeof loader !== 'function') throw new Error('Expected a dynamic loader');
    return dynamic(async () => {
      chunk.attempts += 1;
      await chunk.load();
      return loader();
    }, options);
  };
  return { default: wrapped };
});
vi.mock('@/components/PayerReceiptCompletion', () => ({
  PayerReceiptCompletion: ({ candidateIds }: { candidateIds: unknown[] }) => <p>receipt:{String(candidateIds[0])}</p>,
}));
vi.mock('@/components/NotifyShopButton', () => ({ NotifyShopButton: () => null }));

async function renderCompletion() {
  // React.lazy は結果を覚えるので、test ごとに wrapper から読み直す。
  const { CheckoutCompletion } = await import('@/components/checkout/CheckoutCompletion');
  renderWithIntl(
    <CheckoutCompletion
      foreign={false}
      gasless={null}
      relayTxHash="0xabc"
      standard={null}
      orderId="ord-42"
      notifyData={undefined}
      orderStatusHref={null}
      onOrderStatusClick={() => {}}
      receiptCandidateIds={['0xabc']}
      redirectNotice="3 秒後に移動します"
      onRedirectNow={() => {}}
      showReturnHome={false}
      onReturnHome={() => {}}
    />,
  );
}
function expectFrame() {
  expect(screen.getByText('ord-42')).toBeInTheDocument();
  expect(screen.getByText('3 秒後に移動します')).toBeInTheDocument();
}

describe('受領控えの遅延の読み込み', () => {
  beforeEach(() => {
    vi.resetModules();
    chunk.attempts = 0;
    // React は境界で受け止めた例外も console.error に出す (この test では想定どおりの出力)。
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('読み込みに失敗しても、完了の枠は残る', async () => {
    chunk.load = () => Promise.reject(new Error('Loading chunk 1 failed.'));
    await renderCompletion();
    // 失敗が React に届いて描き直した後で見る (届く前は、境界が無くても枠が残っている)。
    await waitFor(() => expect(console.error).toHaveBeenCalled());
    expectFrame();
    expect(screen.queryByText('receipt:0xabc')).toBeNull();
  });

  it('届くまでも完了の枠は出ていて、届いたら控えを出す', async () => {
    let arrive = () => {};
    chunk.load = () => new Promise((resolve) => { arrive = resolve; });
    await renderCompletion();
    await waitFor(() => expect(chunk.attempts).toBe(1));
    expectFrame();
    expect(screen.queryByText('receipt:0xabc')).toBeNull();
    arrive();
    expect(await screen.findByText('receipt:0xabc')).toBeInTheDocument();
    expectFrame();
  });
});
