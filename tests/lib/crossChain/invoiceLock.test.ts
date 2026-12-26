import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeLocks, installLocks } from '../../_helpers/fakeLocks';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));

// 別のタブ = module を別に読み込んだもの (Set を共有せず、navigator.locks だけを共有する)。
async function tab() {
  vi.resetModules();
  return (await import('@/lib/crossChain/invoiceLock')).withInvoiceLock;
}
function pending() {
  let finish!: () => void;
  const run = vi.fn(() => new Promise<string>((resolve) => { finish = () => resolve('done'); }));
  return { run, finish: () => finish() };
}
beforeEach(() => warn.mockClear());
afterEach(() => installLocks(undefined));

describe('withInvoiceLock', () => {
  it('別のタブが進めている間は run を呼ばずに断り、終わったら取れる', async () => {
    installLocks(fakeLocks());
    const [a, b] = [await tab(), await tab()];
    const first = pending();
    const running = a('0xAb:1', first.run);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    const second = vi.fn(async () => 'second');
    expect(await b('0xaB:1', second)).toEqual({ acquired: false }); // 口座の大文字・小文字の違いで別の請求にしない
    expect(second).not.toHaveBeenCalled();
    expect(await b('0xab:2', second)).toEqual({ acquired: true, value: 'second' });
    first.finish();
    expect(await running).toEqual({ acquired: true, value: 'done' });
    expect(await b('0xab:1', second)).toEqual({ acquired: true, value: 'second' });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([['Web Locks がある', true], ['Web Locks が無い', false]])('%s: 同じページの 2 つ目は断る', async (_name, available) => {
    installLocks(available ? fakeLocks() : undefined);
    const lock = await tab();
    const first = pending();
    const running = lock('x', first.run);
    const second = vi.fn(async () => 'second');
    expect(await lock('x', second)).toEqual({ acquired: false });
    expect(second).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    first.finish();
    await running;
    expect(await lock('x', second)).toEqual({ acquired: true, value: 'second' });
  });

  it('run のエラーはそのまま投げ、2 回走らせず、排他を外す', async () => {
    const locks = fakeLocks();
    installLocks(locks);
    const lock = await tab();
    const run = vi.fn(async () => { throw new Error('rejected in wallet'); });
    await expect(lock('x', run)).rejects.toThrow('rejected in wallet');
    expect(run).toHaveBeenCalledOnce();
    expect(locks.held.size).toBe(0);
    expect(await lock('x', async () => 1)).toEqual({ acquired: true, value: 1 });
  });

  it('navigator.locks を読むだけで throw しても、1 回だけ進める', async () => {
    Object.defineProperty(window.navigator, 'locks', { configurable: true, get() { throw new Error('SecurityError'); } });
    const lock = await tab();
    const run = vi.fn(async () => 1);
    expect(await lock('x', run)).toEqual({ acquired: true, value: 1 });
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    ['API が無い', undefined],
    ['呼ぶと同期で throw する', { request: () => { throw new Error('SecurityError'); } }],
    ['request を読むだけで throw する', { get request() { throw new Error('SecurityError'); } }],
    ['callback の前に reject する', { request: async () => { throw new Error('InvalidStateError'); } }],
  ])('%s: 1 回だけ進めて、記録に残す', async (_name, value) => {
    installLocks(value);
    const lock = await tab();
    const run = vi.fn(async () => 1);
    expect(await lock('x', run)).toEqual({ acquired: true, value: 1 });
    expect(run).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });
});
