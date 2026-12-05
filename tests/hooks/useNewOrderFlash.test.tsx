// 新着の検出 (useNewOrderFlash) の id の扱い。受注の id は txHash + 保存時刻 + 受付番号 (orderRowKey) で、受付番号は
// お客様の側が決める文字列。区切り文字を含む id でも、内容の変化を取りこぼさないことを固定する。

import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useNewOrderFlash } from '@/hooks/useNewOrderFlash';

describe('useNewOrderFlash', () => {
  it('初回の id は新着にせず、後から現れた id だけを新着として知らせる', () => {
    const onNewOrders = vi.fn();
    const { result, rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useNewOrderFlash(ids, 'shop', { enabled: true, onNewOrders }),
      { initialProps: { ids: ['a'] } },
    );
    expect(onNewOrders).not.toHaveBeenCalled();
    rerender({ ids: ['b', 'a'] });
    expect(onNewOrders).toHaveBeenCalledTimes(1);
    expect(onNewOrders).toHaveBeenCalledWith(['b']);
    expect([...result.current]).toEqual(['b']);
    // 同じ内容の新しい配列では、もう一度知らせない。
    rerender({ ids: ['b', 'a'] });
    expect(onNewOrders).toHaveBeenCalledTimes(1);
  });

  it("id に ',' が入っていても、内容の変化を検出する (つなげた文字列が同じになる組でも取りこぼさない)", () => {
    const onNewOrders = vi.fn();
    const { rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useNewOrderFlash(ids, 'shop', { enabled: true, onNewOrders }),
      { initialProps: { ids: ['x:1:a,y:2:b'] } },
    );
    // ',' でつなぐと 1 つ前と同じ文字列になる 2 件。内容は変わっているので、2 件とも新着。
    rerender({ ids: ['x:1:a', 'y:2:b'] });
    expect(onNewOrders).toHaveBeenCalledTimes(1);
    expect(onNewOrders).toHaveBeenCalledWith(['x:1:a', 'y:2:b']);
  });
});
