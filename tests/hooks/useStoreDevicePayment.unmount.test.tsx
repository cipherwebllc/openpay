import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useEffect } from 'react';
import { act, renderHook } from '@testing-library/react';
import { getAddress } from 'viem';

// お店の端末で送る支払いの hook は、画面を離れた (unmount した) 後に、ウォレットへ署名を求めず、返ってきた署名を保存も
// 送信もしない。mock は兄弟の useStoreDevicePayment.test.tsx と同じ境界 (ウォレット・forwarder の設定・fetch・Web Locks)。
const w = vi.hoisted(() => ({
  signTypedData: vi.fn(),
  account: { address: '0x0000000000000000000000000000000000000def' as string | undefined, chainId: 80002 as number | undefined },
}));
vi.mock('wagmi', () => ({
  useWalletClient: () => ({ data: { signTypedData: w.signTypedData } }),
  useAccount: () => w.account,
}));
const FWD = '0x752B7AaD0089286EB7b553d84D05233d80c9FCB4';
vi.mock('@/lib/relay/forwarderConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/relay/forwarderConfig')>()),
  jpycForwarderFor: () => FWD,
}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, feeReceiver: '0x428483FbA62eDCef1E3a100d3799F6d71759c560' } };
});

import { STORE_DEVICE_INTENT_KEY, useStoreDevicePayment } from '@/hooks/useStoreDevicePayment';
import type { TokenDeployment } from '@/lib/tokens';

const HS = 'AbCdEfGhIjKlMnOpQrStUv';
const SHOP = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const JPYC = getAddress('0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29');
const deployment = { chainId: 80002, address: JPYC, decimals: 18 } as unknown as TokenDeployment;
const BILL = 1000n * 10n ** 18n;
const SIG = `0x${'1b'.repeat(65)}`;
const SNAPSHOT = { storeName: 'OpenPay Cafe', items: [{ name: 'カフェラテ', qty: 1, price: '1000' }] };

let urls: string[];
// 別タブが排他 (Web Locks) を持っている間を作る: release() を呼ぶまで、次の要求は始まらない。
let lockHeld: { release: () => void } | null;

function fakeLocks() {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    request: vi.fn((_name: string, fn: () => Promise<unknown>) => {
      const run = chain.then(() => fn());
      chain = run.catch(() => undefined);
      return run;
    }),
    // 別タブの代わりに排他を取り、release() まで持ち続ける。
    holdByOtherTab() {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      chain = chain.then(() => held);
      lockHeld = { release };
    },
  };
}
function setLocks(value: unknown) {
  Object.defineProperty(window.navigator, 'locks', { value, configurable: true });
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

let locks: ReturnType<typeof fakeLocks>;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(new Date('2026-10-07T03:00:00Z'));
  window.localStorage.clear();
  w.signTypedData.mockReset().mockResolvedValue(SIG);
  locks = fakeLocks();
  lockHeld = null;
  setLocks(locks);
  w.account = { address: '0x0000000000000000000000000000000000000def', chainId: 80002 };
  urls = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    urls.push(url);
    if (url.endsWith('/auth')) return json({ ok: true, idempotent: false });
    if (url.endsWith('/resolve')) return json({ ok: true, state: 'pending' });
    return json({ ok: true, state: 'signed', expiresAt: 0, txHash: null });
  }));
});
afterEach(() => {
  setLocks(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const authPosts = () => urls.filter((url) => url.endsWith('/auth'));
const stored = () => window.localStorage.getItem(STORE_DEVICE_INTENT_KEY);
const PAY = { merchant: SHOP, bill: BILL, snapshot: SNAPSHOT };

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

// ウォレットの署名を、approve() を呼ぶまで止める。
function holdSignature() {
  let approve: () => void = () => undefined;
  w.signTypedData.mockImplementation(() => new Promise<string>((resolve) => { approve = () => resolve(SIG); }));
  return { approve: () => approve() };
}

describe('useStoreDevicePayment: 画面を離れた後に、署名を求めない・署名を送らない', () => {
  it('前提: 画面が出ている間に署名が返れば、今までどおり保存して受け渡しへ送る', async () => {
    const wallet = holdSignature();
    const { result } = renderHook(() => useStoreDevicePayment(deployment, HS));
    let done: Promise<void> = Promise.resolve();
    await act(async () => {
      done = result.current.pay(PAY);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(w.signTypedData).toHaveBeenCalledTimes(1);
    expect(result.current.status).toEqual({ phase: 'signing' });
    await act(async () => {
      wallet.approve();
      await done;
    });
    expect(authPosts()).toHaveLength(1);
    expect(JSON.parse(stored()!)).toMatchObject({ v: 3, handoffId: HS });
    expect(result.current.status).toMatchObject({ phase: 'waiting' });
  });

  it('署名を待つ間に画面を離れたら、署名が返っても保存も送信もしない・開き直した画面は新しい署名から払える', async () => {
    const wallet = holdSignature();
    const first = renderHook(() => useStoreDevicePayment(deployment, HS));
    let done: Promise<void> = Promise.resolve();
    await act(async () => {
      done = first.result.current.pay(PAY);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(w.signTypedData).toHaveBeenCalledTimes(1);

    first.unmount();
    await act(async () => {
      wallet.approve();
      await done;
    });
    await flush();
    expect(authPosts()).toHaveLength(0);
    expect(stored()).toBeNull();

    // 開き直した画面: 未解決の記録が無いので待ちにならず、もう一度押すと新しい署名で払える (排他も外れている)。
    w.signTypedData.mockReset().mockResolvedValue(SIG);
    const second = renderHook(() => useStoreDevicePayment(deployment, HS));
    await flush();
    expect(second.result.current.status).toEqual({ phase: 'idle' });
    await act(async () => {
      await second.result.current.pay(PAY);
    });
    expect(w.signTypedData).toHaveBeenCalledTimes(1);
    expect(authPosts()).toHaveLength(1);
    expect(second.result.current.status).toMatchObject({ phase: 'waiting' });
  });

  it('別タブとの排他を待つ間に画面を離れたら、ウォレットに署名を求めない', async () => {
    locks.holdByOtherTab();
    const view = renderHook(() => useStoreDevicePayment(deployment, HS));
    let done: Promise<void> = Promise.resolve();
    await act(async () => {
      done = view.result.current.pay(PAY);
      await vi.advanceTimersByTimeAsync(0);
    });
    // 排他を待っている (まだ署名を求めていない)。
    expect(w.signTypedData).not.toHaveBeenCalled();

    view.unmount();
    await act(async () => {
      lockHeld!.release();
      await done;
    });
    await flush();
    expect(w.signTypedData).not.toHaveBeenCalled();
    expect(authPosts()).toHaveLength(0);
    expect(stored()).toBeNull();
  });

  it('前提: 排他を待った後でも、画面が出ていれば今までどおり署名を求めて送る', async () => {
    locks.holdByOtherTab();
    const view = renderHook(() => useStoreDevicePayment(deployment, HS));
    let done: Promise<void> = Promise.resolve();
    await act(async () => {
      done = view.result.current.pay(PAY);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(w.signTypedData).not.toHaveBeenCalled();
    await act(async () => {
      lockHeld!.release();
      await done;
    });
    expect(w.signTypedData).toHaveBeenCalledTimes(1);
    expect(authPosts()).toHaveLength(1);
  });

  it('StrictMode の mount → unmount → mount の後は、画面が出ているものとして払える', async () => {
    const effectRuns: string[] = [];
    // wrapper の中の <StrictMode> は効果を二重にしない。renderHook の reactStrictMode を使い、同じ component に置いた
    // 見張りの effect で、mount → unmount → mount が実際に起きたことを確かめる。
    const view = renderHook(
      () => {
        useEffect(() => {
          effectRuns.push('mount');
          return () => {
            effectRuns.push('unmount');
          };
        }, []);
        return useStoreDevicePayment(deployment, HS);
      },
      { reactStrictMode: true },
    );
    await flush();
    expect(effectRuns).toEqual(['mount', 'unmount', 'mount']);

    await act(async () => {
      await view.result.current.pay(PAY);
    });
    expect(w.signTypedData).toHaveBeenCalledTimes(1);
    expect(authPosts()).toHaveLength(1);
    expect(JSON.parse(stored()!)).toMatchObject({ v: 3, handoffId: HS });
    expect(view.result.current.status).toMatchObject({ phase: 'waiting' });
  });
});
