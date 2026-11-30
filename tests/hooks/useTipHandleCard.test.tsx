import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

const flags = vi.hoisted(() => ({ enableHandles: true }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableHandles() {
        return flags.enableHandles;
      },
    },
  };
});

import { tipHandleMatchFor, useTipHandleCard } from '@/hooks/useTipHandleCard';

const A = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81' as Address;
const B = '0x000000000000000000000000000000000000dEaD' as Address;

type Reply = { status: number; body: unknown };
let replies: Record<string, Reply>;
const fetchMock = vi.fn(async (input: string) => {
  const url = new URL(input, 'http://x');
  const handle = url.pathname.split('/')[3];
  const reply = replies[`${handle}|${url.searchParams.get('to')}`] ?? { status: 200, body: { ok: true, status: 'not_found' } };
  return new Response(JSON.stringify(reply.body), { status: reply.status });
});

beforeEach(() => {
  flags.enableHandles = true;
  replies = {
    [`alice|${A.toLowerCase()}`]: { status: 200, body: { ok: true, status: 'match', name: 'Alice', avatar: 'https://example.com/a.png' } },
    [`alice|${B.toLowerCase()}`]: { status: 200, body: { ok: true, status: 'mismatch' } },
    [`bob|${A.toLowerCase()}`]: { status: 200, body: { ok: true, status: 'match' } },
  };
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useTipHandleCard', () => {
  it('空欄 → idle・受取先なし → needReceiver (どちらも読まない)', async () => {
    const empty = renderHook(() => useTipHandleCard('', A));
    expect(empty.result.current.check).toStrictEqual({ state: 'idle' });
    const noReceiver = renderHook(() => useTipHandleCard('alice', null));
    expect(noReceiver.result.current.check).toStrictEqual({ state: 'needReceiver' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('保存から戻した値 (最初の値) は待たずに確かめ、一致ならアバターと名前', async () => {
    const { result } = renderHook(() => useTipHandleCard('@Alice', A));
    expect(result.current.check).toStrictEqual({ state: 'checking' });
    await waitFor(() => expect(result.current.check.state).toBe('match'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/handle/alice/tip-card?to=${A.toLowerCase()}`);
    expect(result.current.check).toStrictEqual({
      state: 'match',
      handle: 'alice',
      receiver: A.toLowerCase(),
      name: 'Alice',
      avatar: 'https://example.com/a.png',
    });
    expect(tipHandleMatchFor(result.current.check, '@Alice', A)?.avatar).toBe('https://example.com/a.png');
  });

  it('入力を変えた瞬間に checking (前の handle の match を残さない)・500 ms 後に確かめる', async () => {
    const { result, rerender } = renderHook(({ handle, to }) => useTipHandleCard(handle, to), {
      initialProps: { handle: 'alice', to: A as Address | null },
    });
    await waitFor(() => expect(result.current.check.state).toBe('match'));
    rerender({ handle: 'bob', to: A });
    expect(result.current.check).toStrictEqual({ state: 'checking' });
    expect(tipHandleMatchFor(result.current.check, 'bob', A)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.check).toMatchObject({ state: 'match', handle: 'bob' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('受取先を変えた瞬間に checking・違う受取先なら mismatch', async () => {
    const { result, rerender } = renderHook(({ handle, to }) => useTipHandleCard(handle, to), {
      initialProps: { handle: 'alice', to: A as Address | null },
    });
    await waitFor(() => expect(result.current.check.state).toBe('match'));
    rerender({ handle: 'alice', to: B });
    expect(result.current.check).toStrictEqual({ state: 'checking' });
    await waitFor(() => expect(result.current.check).toStrictEqual({ state: 'mismatch', handle: 'alice' }));
  });

  it('match の後に入力が変わったら tipHandleMatchFor は null (古い check を渡されても)', async () => {
    const { result } = renderHook(() => useTipHandleCard('alice', A));
    await waitFor(() => expect(result.current.check.state).toBe('match'));
    const stale = result.current.check;
    expect(tipHandleMatchFor(stale, 'alicex', A)).toBeNull();
    expect(tipHandleMatchFor(stale, 'alice', B)).toBeNull();
    expect(tipHandleMatchFor(stale, 'alice', null)).toBeNull();
  });

  it('打っている途中の短い値は idle (赤い誤りは止まってから)・止まったら invalid (読まない)', async () => {
    const { result, rerender } = renderHook(({ handle }) => useTipHandleCard(handle, A), {
      initialProps: { handle: '' },
    });
    rerender({ handle: 'a' });
    expect(result.current.check).toStrictEqual({ state: 'idle' });
    await waitFor(() => expect(result.current.check).toStrictEqual({ state: 'invalid' }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('確かめられない (503) → unavailable・確かめ直しで読み直す', async () => {
    replies[`alice|${A.toLowerCase()}`] = { status: 503, body: { ok: false, error: 'unavailable' } };
    const { result } = renderHook(() => useTipHandleCard('alice', A));
    await waitFor(() => expect(result.current.check).toStrictEqual({ state: 'unavailable', handle: 'alice' }));
    replies[`alice|${A.toLowerCase()}`] = { status: 200, body: { ok: true, status: 'match' } };
    act(() => result.current.recheck());
    expect(result.current.rechecking).toBe(true);
    await waitFor(() => expect(result.current.check.state).toBe('match'));
    expect(result.current.rechecking).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('受取先を空にして元に戻すと、今回の応答までは checking (前の一致を使わない)', async () => {
    const { result, rerender } = renderHook(({ to }) => useTipHandleCard('alice', to), {
      initialProps: { to: A as Address | null },
    });
    await waitFor(() => expect(result.current.check.state).toBe('match'));
    rerender({ to: null });
    expect(result.current.check).toStrictEqual({ state: 'needReceiver' });
    // 戻した後の応答は届かないままにする
    fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
    rerender({ to: A });
    expect(result.current.check).toStrictEqual({ state: 'checking' });
    expect(tipHandleMatchFor(result.current.check, 'alice', A)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(result.current.check).toStrictEqual({ state: 'checking' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('捨てた読みの応答が後から届いても使わない (受取先を A → 空 → A と戻した間)', async () => {
    let resolveFirst: (res: Response) => void = () => {};
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<Response>(() => {}));
    const { result, rerender } = renderHook(({ to }) => useTipHandleCard('alice', to), {
      initialProps: { to: A as Address | null },
    });
    expect(result.current.check).toStrictEqual({ state: 'checking' });
    rerender({ to: null });
    rerender({ to: A });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ ok: true, status: 'match', avatar: 'https://example.com/old.png' }), { status: 200 }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(result.current.check).toStrictEqual({ state: 'checking' });
  });

  it('設定の読み込みが終わった描画で入った handle は 500 ms 待たずに確かめる', async () => {
    const { result, rerender } = renderHook(({ handle, hydrated }) => useTipHandleCard(handle, A, { hydrated }), {
      initialProps: { handle: '', hydrated: false },
    });
    expect(result.current.check).toStrictEqual({ state: 'idle' });
    rerender({ handle: 'alice', hydrated: true });
    expect(result.current.check).toStrictEqual({ state: 'checking' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), { timeout: 200 });
    await waitFor(() => expect(result.current.check.state).toBe('match'));
    // 読み込みの後に打った値は 500 ms 待つ
    rerender({ handle: 'bob', hydrated: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('画面に戻ったときの確かめ直しは 30 秒ごとに 1 回 (focus と visibilitychange が続いても 1 本)', async () => {
    const { result } = renderHook(() => useTipHandleCard('alice', A));
    await waitFor(() => expect(result.current.check.state).toBe('match'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // 30 秒たたないうちは読まない
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
    // ブラウザでは別々の task で届く
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it('flag OFF → idle で何も読まない', async () => {
    flags.enableHandles = false;
    const { result } = renderHook(() => useTipHandleCard('alice', A));
    expect(result.current.check).toStrictEqual({ state: 'idle' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
