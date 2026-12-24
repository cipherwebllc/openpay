import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useAttemptUndo } from '@/hooks/useAttemptUndo';

const idle = { isPending: false, stoppedAttempt: null as Error | null };
const pending = { isPending: true, stoppedAttempt: null as Error | null };
const stopped = () => ({ isPending: false, stoppedAttempt: new Error('wallet_changed') as Error | null });

function mount() {
  return renderHook(({ relay, gasless }) => useAttemptUndo(relay, gasless), {
    initialProps: { relay: idle, gasless: idle },
  });
}

describe('useAttemptUndo', () => {
  it.each(['relay', 'gasless'] as const)('%s の試みが止まったら、その試みの戻し方を 1 回だけ呼ぶ', (kind) => {
    const { result, rerender } = mount();
    const undo = vi.fn();
    result.current.current = undo;
    const state = stopped();
    rerender({ relay: idle, gasless: idle, [kind]: pending });
    expect(undo).not.toHaveBeenCalled();
    rerender({ relay: idle, gasless: idle, [kind]: state });
    rerender({ relay: idle, gasless: idle, [kind]: state });
    expect(undo).toHaveBeenCalledTimes(1);
    // 押し直した試みも、止まれば戻す (前の停止が消える描画では捨てない)。
    const second = vi.fn();
    result.current.current = second;
    rerender({ relay: idle, gasless: idle, [kind]: pending });
    rerender({ relay: idle, gasless: idle, [kind]: stopped() });
    expect(second).toHaveBeenCalledTimes(1);
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it('止まらずに終わった試みの戻し方は捨てる', () => {
    const { result, rerender } = mount();
    const undo = vi.fn();
    result.current.current = undo;
    rerender({ relay: pending, gasless: idle });
    expect(result.current.current).toBe(undo);
    rerender({ relay: idle, gasless: idle });
    expect(result.current.current).toBeNull();
    rerender({ relay: stopped(), gasless: idle });
    expect(undo).not.toHaveBeenCalled();
  });
});
