import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useOnStoppedAttempt } from '@/hooks/useOnStoppedAttempt';

describe('useOnStoppedAttempt', () => {
  it('止めた試みが届くたびに 1 回だけ、最新の処理を呼ぶ (描画し直しでは呼ばない・間に null の描画が無くても次の試みで呼ぶ)', () => {
    const first = new Error('1');
    const old = vi.fn();
    const onStop = vi.fn();
    const { rerender } = renderHook(({ stopped, run }) => useOnStoppedAttempt(stopped, run), {
      initialProps: { stopped: null as Error | null, run: old },
    });
    expect(old).not.toHaveBeenCalled();
    rerender({ stopped: first, run: onStop });
    rerender({ stopped: first, run: onStop });
    expect(onStop).toHaveBeenCalledTimes(1);
    rerender({ stopped: new Error('2'), run: onStop });
    expect(onStop).toHaveBeenCalledTimes(2);
    rerender({ stopped: null, run: onStop });
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(old).not.toHaveBeenCalled();
  });
});
