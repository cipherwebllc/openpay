import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useCircleUnsettled } from '@/hooks/useCircleUnsettled';

const coded = (circleCode: string) => Object.assign(new Error(circleCode), { circleCode });

function setup() {
  let state = { error: null as Error | null, data: undefined as unknown, isPending: false };
  let content = 'A:1';
  // 全部の描画の値 (途中の描画で一瞬だけ押せるようにならないことも見る)。
  const renders: boolean[] = [];
  const view = renderHook(() => {
    const blocked = useCircleUnsettled(state, content);
    renders.push(state.isPending || blocked);
    return blocked;
  });
  const show = (next: Partial<typeof state>) => {
    state = { ...state, ...next };
    view.rerender();
  };
  return {
    renders,
    unsettled: () => view.result.current,
    look: (next: string) => { content = next; view.rerender(); },
    // 押す → 処理中 → 結果。
    press: (outcome: { error?: Error; data?: unknown }) => {
      show({ error: null, data: undefined, isPending: true });
      show({ error: outcome.error ?? null, data: outcome.data, isPending: false });
    },
    start: () => show({ error: null, data: undefined, isPending: true }),
    end: (error: Error) => show({ error, isPending: false }),
  };
}

describe('useCircleUnsettled', () => {
  it('結果が分からない支払いは、同じ内容の間だけ止め、内容を戻すとまた止める', () => {
    const form = setup();
    expect(form.unsettled()).toBe(false);
    form.press({ error: coded('unconfirmed') });
    expect(form.unsettled()).toBe(true);
    form.look('A:5');
    expect(form.unsettled()).toBe(false);
    form.look('B:1');
    expect(form.unsettled()).toBe(false);
    form.look('A:1');
    expect(form.unsettled()).toBe(true);
  });

  it('確かめ直しが手前で失敗しても、別の内容を払っても、結果が分かるまで止める', () => {
    const form = setup();
    form.press({ error: coded('unconfirmed') });
    form.press({ error: new Error('gas price unavailable') });
    expect(form.unsettled()).toBe(true);
    form.look('A:5');
    form.press({ data: { success: true } });
    expect(form.unsettled()).toBe(false);
    form.look('A:1');
    expect(form.unsettled()).toBe(true);
  });

  it.each([
    ['確定', { data: { success: true } }],
    ['revert', { data: { success: false } }],
    ['試みが終わっていた', { error: coded('attempt_ended') }],
    ['受付で断られた', { error: coded('send_rejected') }],
  ])('結果が分かったら (%s) 止めない', (_label, outcome) => {
    const form = setup();
    form.press({ error: coded('unconfirmed') });
    form.press(outcome);
    expect(form.unsettled()).toBe(false);
  });

  it('処理中から結果待ちに替わる途中の描画でも止める', () => {
    const form = setup();
    form.start();
    form.renders.length = 0;
    form.end(coded('unconfirmed'));
    expect(form.renders).not.toContain(false);
  });

  it('別の画面で進行中は、その案内の間だけ止める。先に結果が分からない支払いがあれば、そちらは残る', () => {
    const form = setup();
    form.press({ error: coded('busy_elsewhere') });
    expect(form.unsettled()).toBe(true);
    form.press({ error: new Error('User rejected the request.') });
    expect(form.unsettled()).toBe(false);
    form.press({ error: coded('unconfirmed') });
    form.press({ error: coded('busy_elsewhere') });
    form.press({ error: new Error('User rejected the request.') });
    expect(form.unsettled()).toBe(true);
  });

  it('処理中に口座が替わっても、押したときの内容として覚える', () => {
    const form = setup();
    form.start();
    form.look('B:1');
    form.end(coded('unconfirmed'));
    expect(form.unsettled()).toBe(false);
    form.look('A:1');
    expect(form.unsettled()).toBe(true);
  });
});
