import { expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useCrossChainSession } from '@/hooks/useCrossChainSession';

function open() {
  const { result, rerender } = renderHook((address: string | undefined) => useCrossChainSession(address), { initialProps: undefined as string | undefined });
  return { key: () => result.current.key, suspended: () => result.current.suspended, connect: (...list: (string | undefined)[]) => list.forEach((a) => rerender(a)),
    run: (running: boolean) => act(() => result.current.onRunningChange(running)) };
}

it('同じ口座のつなぎ直しと、切断を挟まない切り替えでは保ち、切断の後に別の口座でつないだときだけ変える', () => {
  const s = open();
  expect(s.key()).toBeUndefined();
  s.connect('0xAa');
  const first = s.key();
  expect(first).toBeDefined();
  for (const next of [undefined, '0xaa', '0xbb', undefined, '0xBB']) {
    s.connect(next);
    expect(s.key()).toBe(first);
  }
  s.connect(undefined, '0xaa');
  expect(s.key()).not.toBe(first);
});

it('支払いの実行中は、切断の後に別の口座でつないでも保ち、終わってから変える', () => {
  const s = open();
  s.connect('0xaa');
  const first = s.key();
  s.run(true);
  for (const [next, suspended] of [[undefined, false], ['0xBB', true], ['0xcc', true], [undefined, false], ['0xbb', true]] as const) {
    s.connect(next);
    expect([s.key(), s.suspended()]).toEqual([first, suspended]);
  }
  s.run(false);
  expect(s.suspended()).toBe(false);
  const second = s.key();
  expect(second).not.toBe(first);
  s.connect(undefined, '0xbb');
  expect(s.key()).toBe(second);
});

it.each([
  ['切断を挟んで', [undefined, '0xbb', undefined, '0xaa']],
  ['直接', ['0xbb', '0xaa']],
  ['直接替えてから切断して', ['0xbb', undefined, '0xaa']],
])('実行中に別の口座に替え、%s元の口座に戻していれば、終わっても変えない', (_name, accounts) => {
  const s = open();
  s.connect('0xaa');
  const first = s.key();
  s.run(true);
  s.connect(...accounts);
  expect(s.suspended()).toBe(false);
  s.run(false);
  expect(s.key()).toBe(first);
});

it('切断を挟まずに替えた口座では、実行中も終わった後も変えない (つなぎ直しても)', () => {
  const s = open();
  s.connect('0xaa');
  const first = s.key();
  s.run(true);
  for (const next of ['0xbb', undefined, '0xbb']) {
    s.connect(next);
    expect([s.key(), s.suspended()]).toEqual([first, false]);
  }
  s.run(false);
  expect(s.key()).toBe(first);
});

it('切断している間に実行が終わったら、次につないだ口座で決める', () => {
  for (const [next, same] of [['0xaa', true], ['0xbb', false]] as const) {
    const s = open();
    s.connect('0xaa');
    const first = s.key();
    s.run(true);
    s.connect(undefined, '0xbb', undefined);
    s.run(false);
    expect(s.key()).toBe(first);
    s.connect(next);
    expect(s.key() === first).toBe(same);
  }
});
