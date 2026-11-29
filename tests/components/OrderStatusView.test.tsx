// 顧客向け「注文状況」ビュー (お渡し準備完了通知) を実描画で検証。useOrderStatus / successChime は
// mock し、状態ごとの描画 + ready 遷移時のチャイム発火 (1回・初回ロードは抑止) を直接確認する。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, act } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';
import type { OrderStatusData } from '@/hooks/useOrderStatus';

const chime = vi.hoisted(() => ({ play: vi.fn(), prime: vi.fn() }));
vi.mock('@/lib/successChime', () => ({
  playNewOrderChime: () => chime.play(),
  // 新着チャイムの画面は解錠だけ (決済の声を読む primeChimeAudio は使わない)。
  unlockChimeAudio: () => chime.prime(),
  primeChimeAudio: () => {
    throw new Error('primeChimeAudio は決済の画面だけ');
  },
}));

const hold = vi.hoisted(() => ({
  data: undefined as OrderStatusData | undefined,
  isError: false,
  error: null as Error | null,
}));
const refetch = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useOrderStatus', () => ({
  useOrderStatus: () => ({ data: hold.data, isError: hold.isError, error: hold.error, refetch }),
}));

import { OrderStatusView } from '@/components/OrderStatusView';

function status(over: Partial<OrderStatusData> = {}): OrderStatusData {
  return { state: 'received', orderId: 'A12', updatedAt: 111, ...over };
}

beforeEach(() => {
  hold.data = undefined;
  hold.isError = false;
  hold.error = null;
  chime.play.mockClear();
  chime.prime.mockClear();
  refetch.mockClear();
});

describe('OrderStatusView', () => {
  it('token 無し → リンク不正の案内', () => {
    renderWithIntl(<OrderStatusView token={null} />);
    expect(screen.getByText('リンクが正しくありません')).toBeInTheDocument();
  });

  it('received → 受付メッセージ + keep-open + 受付番号', () => {
    hold.data = status();
    renderWithIntl(<OrderStatusView token="t" />);
    expect(screen.getByText('ご注文を受け付けました')).toBeInTheDocument();
    expect(screen.getByText(/この画面を開いたまま/)).toBeInTheDocument();
    expect(screen.getByText('#A12')).toBeInTheDocument();
  });

  it('preparing → 準備中メッセージ', () => {
    hold.data = status({ state: 'preparing' });
    renderWithIntl(<OrderStatusView token="t" />);
    expect(screen.getByText('ただいま準備中です')).toBeInTheDocument();
  });

  it('ready (初回ロード) → 準備完了 + 受付番号 + readyAt・チャイムは鳴らさない', () => {
    hold.data = status({ state: 'ready', readyAt: 1_700_000_000_000 });
    renderWithIntl(<OrderStatusView token="t" />);
    expect(screen.getByText('お渡しの準備ができました')).toBeInTheDocument();
    expect(screen.getByText('#A12')).toBeInTheDocument();
    expect(screen.getByText(/準備完了/)).toBeInTheDocument();
    // 初回ロードで既に ready は顧客が画面を見ている前提ゆえ鳴らさない。
    expect(chime.play).not.toHaveBeenCalled();
  });

  it('received → ready 遷移でチャイムを 1 回鳴らす', () => {
    hold.data = status({ state: 'received' });
    const { rerender } = renderWithIntl(<OrderStatusView token="t" />);
    expect(chime.play).not.toHaveBeenCalled();
    hold.data = status({ state: 'ready' });
    rerender(<OrderStatusView token="t" />);
    expect(chime.play).toHaveBeenCalledTimes(1);
  });

  it('done → 受け渡し完了メッセージ', () => {
    hold.data = status({ state: 'done' });
    renderWithIntl(<OrderStatusView token="t" />);
    expect(screen.getByText('お受け取りありがとうございました')).toBeInTheDocument();
  });

  it('not_found エラー (データ無し) → 見つからない案内', () => {
    hold.isError = true;
    hold.error = new Error('not_found');
    renderWithIntl(<OrderStatusView token="t" />);
    expect(screen.getByText('注文が見つかりません')).toBeInTheDocument();
  });

  it('その他エラー (データ無し) → 取得失敗案内 (自動再試行)', () => {
    hold.isError = true;
    hold.error = new Error('kv_error');
    renderWithIntl(<OrderStatusView token="t" />);
    expect(screen.getByText('状況を取得できませんでした')).toBeInTheDocument();
  });

  it('受取待ち → Wake Lock 取得・visibility 復帰で refetch・unmount で release (対応ブラウザ)', async () => {
    const nav = navigator as unknown as { wakeLock?: unknown };
    const releaseSpy = vi.fn().mockResolvedValue(undefined);
    const requestSpy = vi.fn().mockResolvedValue({ release: releaseSpy });
    Object.defineProperty(navigator, 'wakeLock', { value: { request: requestSpy }, configurable: true });
    try {
      hold.data = status({ state: 'received' });
      const { unmount } = renderWithIntl(<OrderStatusView token="t" />);
      // 受取待ち = screen wake lock を取得 (request('screen'))。
      await waitFor(() => expect(requestSpy).toHaveBeenCalledWith('screen'));
      await act(async () => {}); // acquire の await を解決し sentinel を確定。
      // フォアグラウンド復帰 → 即 refetch (バックグラウンド中の ready 化を取りこぼさない)。
      refetch.mockClear();
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(refetch).toHaveBeenCalled();
      // unmount → 取得済み sentinel を release。
      unmount();
      await waitFor(() => expect(releaseSpy).toHaveBeenCalled());
    } finally {
      delete nav.wakeLock;
    }
  });

  it('タブが隠れてブラウザが Wake Lock を解放したら、タブに戻ったとき取り直す', async () => {
    const nav = navigator as unknown as { wakeLock?: unknown };
    const sentinels: Array<{ release: () => Promise<void>; onrelease: (() => void) | null }> = [];
    const requestSpy = vi.fn(async () => {
      const sentinel = { release: vi.fn().mockResolvedValue(undefined), onrelease: null };
      sentinels.push(sentinel);
      return sentinel;
    });
    Object.defineProperty(navigator, 'wakeLock', { value: { request: requestSpy }, configurable: true });
    try {
      hold.data = status({ state: 'received' });
      renderWithIntl(<OrderStatusView token="t" />);
      await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(1));
      await act(async () => {});
      // lock を持っている間は、タブに戻っても取り直さない。
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(requestSpy).toHaveBeenCalledTimes(1);
      // ブラウザの自動の解放 (release イベント) の後は、タブに戻ったとき取り直す。
      sentinels[0].onrelease?.();
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(requestSpy).toHaveBeenCalledTimes(2);
    } finally {
      delete nav.wakeLock;
    }
  });

  it('Wake Lock の取得を待つ間に画面を離れたら、後から得た lock を解放する', async () => {
    const nav = navigator as unknown as { wakeLock?: unknown };
    const releaseSpy = vi.fn().mockResolvedValue(undefined);
    let grant: (sentinel: { release: typeof releaseSpy }) => void = () => {};
    const requestSpy = vi.fn(
      () => new Promise<{ release: typeof releaseSpy }>((resolve) => {
        grant = resolve;
      }),
    );
    Object.defineProperty(navigator, 'wakeLock', { value: { request: requestSpy }, configurable: true });
    try {
      hold.data = status({ state: 'received' });
      const { unmount } = renderWithIntl(<OrderStatusView token="t" />);
      await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(1));
      unmount();
      expect(releaseSpy).not.toHaveBeenCalled();
      grant({ release: releaseSpy });
      await waitFor(() => expect(releaseSpy).toHaveBeenCalledTimes(1));
    } finally {
      delete nav.wakeLock;
    }
  });

  it('Wake Lock の取得が 2 つ重なったら、余分に得た lock をその場で解放し、画面を離れたとき残りも解放する', async () => {
    const nav = navigator as unknown as { wakeLock?: unknown };
    type Sentinel = { release: ReturnType<typeof vi.fn>; onrelease: (() => void) | null };
    const grants: Array<(sentinel: Sentinel) => void> = [];
    const requestSpy = vi.fn(() => new Promise<Sentinel>((resolve) => {
      grants.push(resolve);
    }));
    const first: Sentinel = { release: vi.fn().mockResolvedValue(undefined), onrelease: null };
    const second: Sentinel = { release: vi.fn().mockResolvedValue(undefined), onrelease: null };
    Object.defineProperty(navigator, 'wakeLock', { value: { request: requestSpy }, configurable: true });
    try {
      hold.data = status({ state: 'received' });
      const { unmount } = renderWithIntl(<OrderStatusView token="t" />);
      await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(1));
      // 最初の取得を待つ間にタブへ戻った → 2 つ目の取得が始まる。
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(requestSpy).toHaveBeenCalledTimes(2);
      await act(async () => {
        grants[0](first);
        grants[1](second);
      });
      await waitFor(() => expect(second.release).toHaveBeenCalledTimes(1));
      expect(first.release).not.toHaveBeenCalled();
      unmount();
      await waitFor(() => expect(first.release).toHaveBeenCalledTimes(1));
      expect(second.release).toHaveBeenCalledTimes(1);
    } finally {
      delete nav.wakeLock;
    }
  });

  it('done では Wake Lock を取得しない (受取完了後はスリープ抑止対象外)', async () => {
    const nav = navigator as unknown as { wakeLock?: unknown };
    const requestSpy = vi.fn().mockResolvedValue({ release: vi.fn() });
    Object.defineProperty(navigator, 'wakeLock', { value: { request: requestSpy }, configurable: true });
    try {
      hold.data = status({ state: 'done' });
      renderWithIntl(<OrderStatusView token="t" />);
      await act(async () => {});
      expect(requestSpy).not.toHaveBeenCalled(); // isWaiting=false → 取得しない
    } finally {
      delete nav.wakeLock;
    }
  });
});
