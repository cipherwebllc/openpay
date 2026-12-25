// 同じ支払いを 2 つの画面で扱っても、二重に送らず、記録を失わないこと (Circle 以外のガスレス・money-path)。
// 1 つの renderHook = 1 つの画面 (memory は別・localStorage と、偽物の bundler・EntryPoint は共有)。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getAddress, type Address, type Hex } from 'viem';
import { baseSepolia } from 'viem/chains';
import type { ReactNode } from 'react';
import { PIMLICO_PENDING_KEY_PREFIX, useBatchPayment } from '@/hooks/useBatchPayment';
import { defaultDeploymentForSymbol } from '@/lib/tokens';
import { createFakeBundlerWorld, fakePimlicoClients, fakePublicClient, lostResponse, routePimlicoReceiptApi, type FakeBundlerWorld } from '../_helpers/fakePimlicoBundler';
import { mockHook } from '../_helpers/wagmiMock';

vi.mock('@/hooks/useSmartAccount', () => ({ useSmartAccount: vi.fn() }));
vi.mock('wagmi', () => ({ useAccount: vi.fn(), useWalletClient: vi.fn(() => ({ data: undefined })), usePublicClient: vi.fn(() => undefined) }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useAccount, usePublicClient } from 'wagmi';

const dep = defaultDeploymentForSymbol('usdc');
const X: Address = getAddress('0x3333333333333333333333333333333333333333');
const A = {
  tokenAddress: getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e') as Address,
  merchant: getAddress('0x1111111111111111111111111111111111111111') as Address,
  merchantAmount: 10_000_000n,
  saleAmount: 10_000_000n,
  feeReceiver: getAddress('0x2222222222222222222222222222222222222222') as Address,
  feeAmount: 0n,
  gasMode: 'customer' as const,
  billRef: 'order-A',
};
const SMALL = { ...A, merchantAmount: 5_000_000n, saleAmount: 5_000_000n };
const PVG = { error: { code: -32500, message: 'preVerificationGas is not enough, required: 60000, got: 50000' } };
const EXPIRED = { error: { code: -32500, message: 'AA32 paymaster expired or not due' } };

let world: FakeBundlerWorld;
let fake: ReturnType<typeof fakePimlicoClients>;
const open = () => {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
  return renderHook(() => useBatchPayment(dep), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
};
type Screen = ReturnType<typeof open>;
const idle = (s: Screen) => waitFor(() => expect(s.result.current.isPending).toBe(false));
const unknown = (s: Screen) => waitFor(() => {
  expect(s.result.current.isUnknown).toBe(true);
  expect(s.result.current.isPending).toBe(false);
});
const success = (s: Screen) => waitFor(() => expect(s.result.current.isSuccess).toBe(true));
const failed = (s: Screen) => waitFor(() => { expect(s.result.current.isError).toBe(true); expect(s.result.current.isUnknown).toBe(false); });
const sends = () => fake.bundlerSend.mock.calls.length;
const signs = () => fake.signUserOperation.mock.calls.length;
const WEEK = 7 * 24 * 3600 * 1000;
const undelivered = async () => { throw lostResponse(); };
const acceptLose = async ({ params }: { params: [Record<string, unknown>, Address] }) => { world.accept(params[0]); throw lostResponse(); };
const acceptMine = async ({ params }: { params: [Record<string, unknown>, Address] }) => { const h = world.accept(params[0]); world.mine(h); return { result: h }; };
const key = () => Object.keys(window.localStorage).find((n) => n.startsWith(PIMLICO_PENDING_KEY_PREFIX));
type Stored = { userOpHash: Hex; updatedAt: number; rev?: string; send: { nonceKey: string; signedUserOp: Record<string, unknown>; priorUserOpHashes?: Hex[] } };
const stored = () => { const k = key(); return k ? (JSON.parse(window.localStorage.getItem(k)!) as Stored) : null; };
const mineAll = () => { for (const h of world.mempoolHashes()) world.mine(h); return world.mined.length; };
const gate = <T,>() => { let release!: (v: T) => void; const p = new Promise<T>((r) => { release = r; }); return { p, release }; };
/** 再確認を押し、照合が始まって終わるまで。 */
const recheck = async (s: Screen) => {
  const n = fake.getUserOperationReceipt.mock.calls.length;
  s.result.current.retryReceipt();
  await waitFor(() => expect(fake.getUserOperationReceipt.mock.calls.length).toBeGreaterThan(n));
  await idle(s);
};

/** 次の照合を、nonce を読む所で止める。 */
const gateProbe = () => {
  const n = fake.readContract.mock.calls.length;
  const g = gate<void>();
  fake.readContract.mockImplementationOnce(async ({ args: [, k] }) => { const v = world.currentNonce(k); await g.p; return v; });
  return { started: () => waitFor(() => expect(fake.readContract.mock.calls.length).toBeGreaterThan(n)), release: () => g.release() };
};
/** この key の次の読み取りだけが失敗する。 */
const failReadOnce = () => {
  const real = Storage.prototype.getItem;
  let failed = false;
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
    if (!failed && k.startsWith(PIMLICO_PENDING_KEY_PREFIX)) { failed = true; throw new DOMException('r', 'UnknownError'); }
    return real.call(this, k);
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  world = createFakeBundlerWorld({ chainId: baseSepolia.id });
  fake = fakePimlicoClients({ world });
  mockHook(useSmartAccount, { data: fake.data, isLoading: false, error: null });
  routePimlicoReceiptApi(world);
  vi.mocked(usePublicClient).mockReturnValue(fakePublicClient(world).client as never);
  mockHook(useAccount, { chainId: baseSepolia.id, address: X });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** a の最初の送信の答えを待つ間に b に記録を持たせ、その後 a を拒否で閉じる。 */
async function holdThenClose(hold: () => Promise<Screen>) {
  const a = open();
  const g = gate<typeof PVG>();
  fake.bundlerSend.mockImplementationOnce(() => g.p);
  a.result.current.mutate(A);
  await waitFor(() => expect(sends()).toBe(1));
  const b = await hold();
  await unknown(b);
  g.release(PVG);
  await failed(a);
  expect(key()).toBeUndefined();
  return { a, b };
}
const holds: Array<[string, () => () => Promise<Screen>]> = [
  ['額の違う画面で押した', () => { const b = open(); return async () => { b.result.current.mutate(SMALL); return b; }; }],
  ['読み込み直した (開いた) 画面', () => async () => open()],
  ['同じ中身・別の請求を recoverOnly で押した', () => { const b = open(); return async () => { b.result.current.mutate({ ...A, billRef: 'order-B', recoverOnly: true }); return b; }; }],
];

describe('ほかの画面が閉じて払い直した後の再確認', () => {
  it.each(holds)('払い直しが確定していれば、閉じた支払いを送らない: %s', async (_n, make) => {
    const { a, b } = await holdThenClose(make());
    fake.bundlerSend.mockImplementationOnce(acceptMine);
    a.result.current.mutate(A);
    await success(a);
    await recheck(b);
    expect({ sends: sends(), signs: fake.signUserOperation.mock.calls.length, mined: mineAll() }).toEqual({ sends: 2, signs: 2, mined: 1 });
  });

  it.each(holds)('払い直しの結果が分からない間も送らず、その記録を残す: %s', async (_n, make) => {
    const { a, b } = await holdThenClose(make());
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    a.result.current.mutate(A);
    await unknown(a);
    const y = stored()!.userOpHash;
    await recheck(b);
    expect({ keptY: stored()?.userOpHash === y, mined: mineAll() }).toEqual({ keptY: true, mined: 1 });
  });

  it('署名も求めない', async () => {
    const { a, b } = await holdThenClose(holds[1]![1]());
    fake.bundlerSend.mockImplementationOnce(acceptMine);
    a.result.current.mutate(A);
    await success(a);
    fake.bundlerSend.mockImplementationOnce(async () => PVG);
    fake.signUserOperation.mockRejectedValueOnce(new Error('User rejected'));
    await recheck(b);
    expect({ signs: fake.signUserOperation.mock.calls.length, mined: mineAll() }).toEqual({ signs: 2, mined: 1 });
  });

  it('保存した記録を読めないときも、書かず、送らない', async () => {
    const { a, b } = await holdThenClose(holds[1]![1]());
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    a.result.current.mutate(A);
    await unknown(a);
    const y = stored()!.userOpHash;
    const real = Storage.prototype.getItem;
    let wrote = false;
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { wrote = true; realSet.call(this, k, v); });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      if (k.startsWith(PIMLICO_PENDING_KEY_PREFIX) && !wrote) throw new DOMException('read', 'UnknownError');
      return real.call(this, k);
    });
    await recheck(b);
    vi.mocked(Storage.prototype.getItem).mockRestore();
    expect({ keptY: stored()?.userOpHash === y, mined: mineAll() }).toEqual({ keptY: true, mined: 1 });
  });
});

describe('作り直しの署名を待つ間に、ほかの画面が次の支払いを始めたとき', () => {
  it('次の支払いの記録を残し、読み込み直しても払い直せない', async () => {
    const a = open();
    let x: Hex = '0x';
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => { x = world.accept(params[0]); throw lostResponse(); });
    a.result.current.mutate(A);
    await unknown(a);
    const b = open();
    await unknown(b);
    // b: 照合の後に X が取り込まれ、送り直しは AA25 → 作り直しの署名を待つ。
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => { world.mine(x); return world.respond(params[0]); });
    const sign = gate<Hex>();
    fake.signUserOperation.mockImplementationOnce(() => sign.p);
    b.result.current.retryReceipt();
    await waitFor(() => expect(fake.signUserOperation).toHaveBeenCalledTimes(2));
    // a: X を確定し、次の支払い Y を送って応答を失う。
    await recheck(a);
    await success(a);
    expect(key()).toBeUndefined();
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    a.result.current.mutate(SMALL);
    await unknown(a);
    const y = stored()!.userOpHash;
    sign.release(`0x${'5a'.repeat(65)}`);
    await unknown(b);
    const keptY = stored()?.userOpHash === y;
    a.unmount();
    // 読み直した画面で再確認。
    const again = open();
    await unknown(again);
    await recheck(again);
    const free = !again.result.current.isUnknown;
    if (free) {
      fake.bundlerSend.mockImplementationOnce(acceptLose);
      again.result.current.mutate(SMALL);
      await unknown(again);
    }
    expect({ keptY, free, mined: mineAll() }).toEqual({ keptY: true, free: false, mined: 2 });
  });
});

describe('照合を待つ間に、ほかの画面が閉じたとき', () => {
  it('閉じた支払いを送らず、払い直しの 1 本だけが成立する', async () => {
    const a = open();
    const b = open();
    const first = gate<typeof PVG>();
    fake.bundlerSend.mockImplementationOnce(() => first.p);
    a.result.current.mutate(A);
    await waitFor(() => expect(sends()).toBe(1));
    const probe = gate<void>();
    fake.readContract.mockImplementationOnce(async ({ args: [, k] }) => { const v = world.currentNonce(k); await probe.p; return v; });
    b.result.current.mutate(A);
    await waitFor(() => expect(fake.readContract).toHaveBeenCalledTimes(1));
    first.release(PVG);
    await failed(a);
    const sign = gate<Hex>();
    fake.signUserOperation.mockImplementationOnce(() => sign.p);
    a.result.current.mutate(A);
    await waitFor(() => expect(fake.signUserOperation).toHaveBeenCalledTimes(2));
    probe.release();
    await unknown(b);
    const xSent = sends();
    sign.release(`0x${'5a'.repeat(65)}`);
    await unknown(a);
    expect({ xSent, mined: mineAll() }).toEqual({ xSent: 1, mined: 1 });
  });

  it('送り直しが先に保存されていれば、遅れて届いた拒否では閉じない', async () => {
    const a = open();
    const first = gate<typeof PVG>();
    fake.bundlerSend.mockImplementationOnce(() => first.p);
    a.result.current.mutate(A);
    await waitFor(() => expect(sends()).toBe(1));
    const b = open();
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    await recheck(b);
    first.release(PVG);
    await unknown(a);
    expect(mineAll()).toBe(1);
  });
});

describe('保存を確かめられず、memory にだけある支払い', () => {
  // 1 回目の書き込みの読み戻しと、片付けの確かめが投げる (pimlicoSend.test の failStorageAfterPartialCleanup と同じ形)。
  async function memoryOnly() {
    const a = open();
    const rg = Storage.prototype.getItem; const rs = Storage.prototype.setItem; const rr = Storage.prototype.removeItem;
    let fail = false;
    const mine = (k: string) => k.startsWith(PIMLICO_PENDING_KEY_PREFIX);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { rs.call(this, k, v); if (mine(k)) fail = true; });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) { if (fail && mine(k)) { fail = false; throw new DOMException('r', 'UnknownError'); } return rg.call(this, k); });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) { rr.call(this, k); if (mine(k)) fail = true; });
    a.result.current.mutate(A);
    await unknown(a);
    vi.mocked(Storage.prototype.setItem).mockRestore(); vi.mocked(Storage.prototype.getItem).mockRestore(); vi.mocked(Storage.prototype.removeItem).mockRestore();
    expect([sends(), key()]).toEqual([0, undefined]);
    return a;
  }
  it('ほかの画面の支払いの記録があれば送らず、その記録を残す', async () => {
    const a = await memoryOnly();
    const b = open();
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    b.result.current.mutate(A);
    await unknown(b);
    const y = stored()!.userOpHash;
    await recheck(a);
    expect({ keptY: stored()?.userOpHash === y, mined: mineAll() }).toEqual({ keptY: true, mined: 1 });
  });
});

describe('保存を確かめられなかった送り直し・作り直し', () => {
  // skip 回の書き込みの後は、書き込みが黙って落ち、その読み戻しが投げる。
  function dropWrites(skip: number) {
    const rs = Storage.prototype.setItem; const rg = Storage.prototype.getItem;
    let writes = 0; let fail = false;
    const mine = (k: string) => k.startsWith(PIMLICO_PENDING_KEY_PREFIX);
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (mine(k) && writes++ >= skip) { fail = true; return; }
      rs.call(this, k, v);
    });
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      if (fail && mine(k)) throw new DOMException('r', 'UnknownError');
      return rg.call(this, k);
    });
    return () => { set.mockRestore(); get.mockRestore(); };
  }

  it('次の再確認で、保存し直してから送り直せる', async () => {
    const a = open();
    fake.bundlerSend.mockImplementation(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const restore = dropWrites(0);
    await recheck(a);
    restore();
    expect(sends()).toBe(1);
    await recheck(a);
    expect(sends()).toBe(2);
  });

  it('作り直しの保存を続けて確かめられなくても、署名を求め直さずに送れる', async () => {
    const a = open();
    fake.bundlerSend.mockImplementationOnce(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const restore = dropWrites(1);
    fake.bundlerSend.mockImplementationOnce(async () => EXPIRED);
    a.result.current.retryReceipt();
    await waitFor(() => expect(signs()).toBe(2));
    await idle(a);
    restore();
    const x2 = a.result.current.pendingUserOpHash!;
    const again = dropWrites(0);
    await recheck(a);
    again();
    fake.bundlerSend.mockImplementationOnce(undelivered);
    await recheck(a);
    expect({ sends: sends(), signs: signs() }).toEqual({ sends: 3, signs: 2 });
    expect(stored()!.userOpHash).toBe(x2);
  });

  it('その間にほかの画面が送り直していれば、上書きせず、その送信に合わせる', async () => {
    const a = open();
    fake.bundlerSend.mockImplementation(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const restore = dropWrites(0);
    await recheck(a);
    restore();
    const c = open();
    await unknown(c);
    await recheck(c);
    expect(sends()).toBe(2);
    const before = window.localStorage.getItem(key()!);
    await recheck(a);
    expect(sends()).toBe(2);
    expect(window.localStorage.getItem(key()!)).toBe(before);
    await recheck(a);
    expect(sends()).toBe(3);
  });

  it('作り直した op を、署名を求めずに送れる。記録にある知らない hash も残す', async () => {
    const a = open();
    fake.bundlerSend.mockImplementationOnce(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const restore = dropWrites(1);
    fake.bundlerSend.mockImplementationOnce(async () => EXPIRED);
    a.result.current.retryReceipt();
    await waitFor(() => expect(signs()).toBe(2));
    await idle(a);
    restore();
    expect(sends()).toBe(2);
    const extra: Hex = `0x${'cd'.repeat(32)}`;
    const now = stored()!;
    window.localStorage.setItem(key()!, JSON.stringify({ ...now, send: { ...now.send, priorUserOpHashes: [extra] } }));
    fake.bundlerSend.mockImplementationOnce(undelivered);
    await recheck(a);
    expect({ sends: sends(), signs: signs() }).toEqual({ sends: 3, signs: 2 });
    expect(stored()!.send.priorUserOpHashes).toContain(extra);
  });
});

describe('ほかの画面が同じ nonce で作り直した支払い', () => {
  /** a が X を同じ nonce の X2 に作り直し、X2 は受理・応答は失う。b は古い X を持つ。 */
  async function rebuilt() {
    const a = open();
    fake.bundlerSend.mockImplementationOnce(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const b = open();
    await unknown(b);
    fake.bundlerSend.mockImplementationOnce(async () => EXPIRED);
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    a.result.current.retryReceipt();
    await waitFor(() => expect(sends()).toBe(3));
    await unknown(a);
    return { a, b, x2: stored()!.userOpHash };
  }
  const hashes = () => [stored()!.userOpHash, ...(stored()!.send.priorUserOpHashes ?? [])];

  it('古い画面の 1 回目は確かめるだけで、2 回目から作り直した op を送り直せる', async () => {
    const { b, x2 } = await rebuilt();
    const before = window.localStorage.getItem(key()!);
    await recheck(b);
    expect({ sends: sends(), signs: signs() }).toEqual({ sends: 3, signs: 2 });
    expect(window.localStorage.getItem(key()!)).toBe(before);
    expect(b.result.current.pendingUserOpHash).toBe(x2);
    fake.bundlerSend.mockImplementationOnce(undelivered);
    await recheck(b);
    expect({ sends: sends(), signs: signs() }).toEqual({ sends: 4, signs: 2 });
    expect(fake.bundlerSend.mock.calls[3]![0].params[0]).toEqual(fake.bundlerSend.mock.calls[2]![0].params[0]);
    expect(hashes()).toContain(x2);
  });

  it('作り直した op が取り込まれていれば、古い画面でも確定して「確認中」が外れる', async () => {
    const { b, x2 } = await rebuilt();
    world.mine(x2);
    await recheck(b);
    expect(b.result.current.isSuccess).toBe(true);
    expect(b.result.current.data?.userOpHash).toBe(x2);
    expect(b.result.current.isUnknown).toBe(false);
    expect(key()).toBeUndefined();
  });

  it('期限を過ぎていても、取り込まれた支払いを確定する', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { b, x2 } = await rebuilt();
    world.mine(x2);
    vi.setSystemTime(Date.now() + WEEK + 60_000);
    await recheck(b);
    expect(b.result.current.isSuccess).toBe(true);
    expect(b.result.current.data?.userOpHash).toBe(x2);
  });

  it('照合していない候補が記録にあれば、期限を過ぎていても閉じず、次の再確認で確定する', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { b, x2 } = await rebuilt();
    world.mine(x2);
    vi.setSystemTime(Date.now() + WEEK + 60_000);
    failReadOnce();
    await recheck(b);
    expect(b.result.current.isUnknown).toBe(true);
    expect(stored()?.userOpHash).toBe(x2);
    await recheck(b);
    expect(b.result.current.isSuccess).toBe(true);
    expect(world.mined).toHaveLength(1);
  });

  it.each([
    ['作り直した', async () => EXPIRED, 3],
    ['送り直した', undelivered, 2],
  ] as const)('照合を待つ間にほかの画面が%sら、上書きも署名の要求もしない', async (_n, answer, sent) => {
    const a = open();
    fake.bundlerSend.mockImplementationOnce(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const b = open();
    await unknown(b);
    const probe = gateProbe();
    b.result.current.retryReceipt();
    await probe.started();
    fake.bundlerSend.mockImplementationOnce(answer);
    if (sent === 3) fake.bundlerSend.mockImplementationOnce(acceptLose);
    a.result.current.retryReceipt();
    await waitFor(() => expect(sends()).toBe(sent));
    await unknown(a);
    const before = window.localStorage.getItem(key()!);
    const signed = signs();
    probe.release();
    await idle(b);
    expect({ sends: sends(), signs: signs() }).toEqual({ sends: sent, signs: signed });
    expect(window.localStorage.getItem(key()!)).toBe(before);
  });

  it('照合を待つ間に hash だけが直されたときも、その hash を失わない', async () => {
    const a = open();
    fake.bundlerSend.mockImplementationOnce(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const probe = gateProbe();
    a.result.current.retryReceipt();
    await probe.started();
    const fixed: Hex = `0x${'ab'.repeat(32)}`;
    window.localStorage.setItem(key()!, JSON.stringify({ ...stored()!, userOpHash: fixed }));
    probe.release();
    await idle(a);
    expect(sends()).toBe(1);
    await recheck(a);
    expect(sends()).toBe(2);
    expect(hashes()).toContain(fixed);
  });
});

describe('ほかの画面が送り直した支払い', () => {
  it.each([
    ['時刻が進んだ', 1_000],
    ['同じ時刻', 0],
    ['時計が戻った', -1_000],
  ])('1 回目は確かめるだけで、2 回目から送り直せる: %s', async (_n, shift) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = open();
    fake.bundlerSend.mockImplementation(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const b = open();
    await unknown(b);
    vi.setSystemTime(Date.now() + shift);
    await recheck(a);
    expect(sends()).toBe(2);
    await recheck(b);
    expect(sends()).toBe(2);
    await recheck(b);
    expect({ sends: sends(), signs: signs() }).toEqual({ sends: 3, signs: 1 });
  });

  it('この画面だけが知る hash は、取り込んだ回は記録に触らず、次の送り直しで記録に足す', async () => {
    const a = open();
    const answer = gate<{ result: Hex }>();
    fake.bundlerSend.mockImplementationOnce(() => answer.p);
    a.result.current.mutate(A);
    await waitFor(() => expect(sends()).toBe(1));
    const b = open();
    await unknown(b);
    fake.bundlerSend.mockImplementationOnce(undelivered);
    await recheck(b);
    const saved = stored()!;
    const returned: Hex = `0x${'ab'.repeat(32)}`;
    answer.release({ result: returned });
    await unknown(a);
    expect(stored()).toEqual(saved);
    await recheck(a);
    expect(sends()).toBe(2);
    expect(stored()).toEqual(saved);
    fake.bundlerSend.mockImplementationOnce(undelivered);
    await recheck(a);
    expect(sends()).toBe(3);
    expect(stored()!.send.priorUserOpHashes).toEqual([returned]);
  });

  it.each([
    ['期限の前', 0],
    ['期限の後', WEEK + 60_000],
  ])('確かめ始めに記録を読めなかった回は、送らず、閉じない: %s', async (_n, wait) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = open();
    fake.bundlerSend.mockImplementation(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    vi.setSystemTime(Date.now() + wait);
    const before = window.localStorage.getItem(key()!);
    failReadOnce();
    await recheck(a);
    expect(sends()).toBe(1);
    expect(a.result.current.isUnknown).toBe(true);
    expect(a.result.current.pendingStoreUnavailable).toBe(false);
    expect(window.localStorage.getItem(key()!)).toBe(before);
    await recheck(a);
    expect({ sends: sends(), open: a.result.current.isUnknown }).toEqual(wait ? { sends: 1, open: false } : { sends: 2, open: true });
  });

  it('期限切れの照合を待つ間に、記録に知らない hash が足されたら、その hash も照合してから閉じる', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = open();
    fake.bundlerSend.mockImplementation(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    vi.setSystemTime(Date.now() + WEEK + 60_000);
    const probe = gateProbe();
    a.result.current.retryReceipt();
    await probe.started();
    const fixed: Hex = `0x${'ab'.repeat(32)}`;
    window.localStorage.setItem(key()!, JSON.stringify({ ...stored()!, userOpHash: fixed }));
    probe.release();
    await idle(a);
    expect(a.result.current.isUnknown).toBe(true);
    expect(stored()?.userOpHash).toBe(fixed);
    await recheck(a);
    expect(a.result.current.isUnknown).toBe(false);
    expect(key()).toBeUndefined();
    expect(sends()).toBe(1);
  });

  it('取り込んだ記録に無い、この画面だけが知る hash でも確定できる', async () => {
    const a = open();
    let x: Hex = '0x';
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => { x = world.accept(params[0]); throw lostResponse(); });
    a.result.current.mutate(A);
    await unknown(a);
    const now = stored()!;
    window.localStorage.setItem(key()!, JSON.stringify({ ...now, userOpHash: `0x${'cd'.repeat(32)}`, rev: 'f'.repeat(32), updatedAt: now.updatedAt + 5 }));
    world.mine(x);
    await recheck(a);
    expect(a.result.current.isSuccess).toBe(true);
    expect(a.result.current.data?.userOpHash).toBe(x);
    expect(key()).toBeUndefined();
  });

  it('保存された記録だけが期限を過ぎていれば、取り込んだ回は閉じない', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = open();
    fake.bundlerSend.mockImplementation(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const b = open();
    await unknown(b);
    const start = Date.now();
    vi.setSystemTime(start - 60_000);
    await recheck(a);
    vi.setSystemTime(start + WEEK - 30_000);
    await recheck(b);
    expect(b.result.current.isUnknown).toBe(true);
    expect(stored()).not.toBeNull();
  });

  it('手元の写しだけが期限を過ぎていれば、閉じず、その回は送らない', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = open();
    fake.bundlerSend.mockImplementation(undelivered);
    a.result.current.mutate(A);
    await unknown(a);
    const b = open();
    await unknown(b);
    vi.setSystemTime(Date.now() + WEEK - 60_000);
    await recheck(a);
    vi.setSystemTime(Date.now() + 120_000);
    await recheck(b);
    expect(sends()).toBe(2);
    expect(b.result.current.isUnknown).toBe(true);
    await recheck(b);
    expect(sends()).toBe(3);
  });
});

describe('nonce の key が固定の口座', () => {
  it.each([
    ['額が違う', SMALL, 0],
    ['請求が違う', { ...A, billRef: 'order-B' }, 0],
    ['内容は同じで、後から始めた', A, 1_000],
  ])('閉じた後の別の支払いを、前の支払いとして確定しない・送らない: %s', async (_n, next, shift) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fake.getNonce.mockImplementation(async () => world.currentNonce(7n));
    const { a, b } = await holdThenClose(async () => open());
    const x = b.result.current.pendingUserOpHash;
    vi.setSystemTime(Date.now() + shift);
    let y: Hex = '0x';
    fake.bundlerSend.mockImplementationOnce(async ({ params }) => { y = world.accept(params[0]); throw lostResponse(); });
    a.result.current.mutate(next);
    await unknown(a);
    await recheck(b);
    expect(sends()).toBe(2);
    expect(b.result.current.pendingUserOpHash).toBe(x);
    world.mine(y);
    await recheck(b);
    expect(b.result.current.isSuccess).toBe(false);
    expect(stored()?.userOpHash).toBe(y);
  });
});

describe('2 つの画面で同時に始めた支払い', () => {
  it('先に送った支払いの結果が分からなければ、後の署名は送らず、先の記録を残す', async () => {
    const a = open();
    const b = open();
    const sa = gate<Hex>(); const sb = gate<Hex>();
    fake.signUserOperation.mockImplementationOnce(() => sa.p).mockImplementationOnce(() => sb.p);
    a.result.current.mutate(A);
    await waitFor(() => expect(fake.signUserOperation).toHaveBeenCalledTimes(1));
    b.result.current.mutate(A);
    await waitFor(() => expect(fake.signUserOperation).toHaveBeenCalledTimes(2));
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    sa.release(`0x${'5a'.repeat(65)}`);
    await unknown(a);
    const x = stored()!.userOpHash;
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    sb.release(`0x${'5a'.repeat(65)}`);
    await unknown(b);
    expect({ keptX: stored()?.userOpHash === x, mined: mineAll() }).toEqual({ keptX: true, mined: 1 });
  });

  /** a と b が署名を待つ間に a が送って応答を失い、その後で b の署名が返る。 */
  async function bothSigning(second: typeof A, beforeB: () => void = () => {}) {
    const a = open();
    const b = open();
    const sa = gate<Hex>(); const sb = gate<Hex>();
    fake.signUserOperation.mockImplementationOnce(() => sa.p).mockImplementationOnce(() => sb.p);
    a.result.current.mutate(A);
    await waitFor(() => expect(signs()).toBe(1));
    b.result.current.mutate(second);
    await waitFor(() => expect(signs()).toBe(2));
    fake.bundlerSend.mockImplementationOnce(acceptLose);
    sa.release(`0x${'5a'.repeat(65)}`);
    await unknown(a);
    const x = stored()!.userOpHash;
    beforeB();
    sb.release(`0x${'5a'.repeat(65)}`);
    await idle(b);
    return { b, x };
  }

  it('後の画面には、先の支払いを「確認中」として出す', async () => {
    const { b, x } = await bothSigning(A);
    expect(b.result.current.isUnknown).toBe(true);
    expect(b.result.current.pendingUserOpHash).toBe(x);
  });

  it('後の画面が別の請求なら、先の支払いは確かめるだけで送り直さない', async () => {
    const { b, x } = await bothSigning({ ...A, billRef: 'order-B' });
    await recheck(b);
    expect(sends()).toBe(1);
    expect(stored()?.userOpHash).toBe(x);
  });

  it('送る直前に記録を読めなければ、書かず・送らずに終える', async () => {
    const { b, x } = await bothSigning(A, failReadOnce);
    expect(b.result.current.pendingStoreUnavailable).toBe(true);
    expect(sends()).toBe(1);
    expect(stored()?.userOpHash).toBe(x);
    expect(mineAll()).toBe(1);
  });
});
