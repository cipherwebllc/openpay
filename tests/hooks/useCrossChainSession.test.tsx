import { expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useCrossChainSession } from '@/hooks/useCrossChainSession';

it('同じ口座のつなぎ直しと、切断を挟まない切り替えでは保ち、切断の後に別の口座でつないだときだけ変える', () => {
  const { result, rerender } = renderHook((address: string | undefined) => useCrossChainSession(address), { initialProps: undefined as string | undefined });
  expect(result.current).toBeUndefined();
  rerender('0xAa');
  const first = result.current;
  expect(first).toBeDefined();
  for (const next of [undefined, '0xaa', '0xbb', undefined, '0xBB']) {
    rerender(next);
    expect(result.current).toBe(first);
  }
  rerender(undefined);
  rerender('0xaa');
  expect(result.current).not.toBe(first);
});
