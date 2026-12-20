import { describe, expect, it, vi } from 'vitest';
import { getAddress, type Hex } from 'viem';
import { IDEM_TTL_SEC } from '@/lib/relay/relayGuards';
import {
  readSettleBinding,
  recordSettleBinding,
  SETTLE_BINDING_TTL_SEC,
  settleBindingKey,
  settleBindingTokenMatches,
} from '@/lib/x402/facilitatorSettleBinding';

const FROM = getAddress('0x1234567890123456789012345678901234567890');
const NONCE = `0x${'AB'.repeat(32)}` as Hex;
const IDENTITY = { chainId: 80002, from: FROM, nonce: NONCE };
const TOKEN = `x402r1_${'1'.repeat(64)}`;
const TX = `0x${'cd'.repeat(32)}` as Hex;

// 期限つきの小さな KV (SET EX と GET だけ)。now は秒。
function memoryStore(clock: { now: number }) {
  const values = new Map<string, { value: string; expiresAt: number | null }>();
  return {
    values,
    get: vi.fn(async (key: string) => {
      const entry = values.get(key);
      if (!entry || (entry.expiresAt !== null && clock.now >= entry.expiresAt)) {
        values.delete(key);
        return { ok: true as const, value: null };
      }
      return { ok: true as const, value: entry.value };
    }),
    set: vi.fn(async (key: string, value: string, options?: { ttlSec?: number }) => {
      values.set(key, {
        value,
        expiresAt: options?.ttlSec === undefined ? null : clock.now + options.ttlSec,
      });
      return { ok: true as const, value: 'OK' as const };
    }),
  };
}

describe('facilitatorSettleBinding', () => {
  it('期限は冪等の記録 (IDEM_TTL_SEC) と同じ 30 分', () => {
    expect(SETTLE_BINDING_TTL_SEC).toBe(IDEM_TTL_SEC);
    expect(SETTLE_BINDING_TTL_SEC).toBe(1800);
  });

  it('鍵は支払い (chainId・from・nonce) ごとで、大文字小文字をそろえる', () => {
    expect(settleBindingKey(IDENTITY)).toBe(
      `x402fac:binding:v1:80002:${FROM.toLowerCase()}:${NONCE.toLowerCase()}`,
    );
    expect(settleBindingKey({ ...IDENTITY, chainId: 137 })).not.toBe(
      settleBindingKey(IDENTITY),
    );
    expect(
      settleBindingKey({ ...IDENTITY, nonce: `0x${'ef'.repeat(32)}` as Hex }),
    ).not.toBe(settleBindingKey(IDENTITY));
  });

  it('書いた token と取引を、同じ支払いで読める (30 分の期限つき)', async () => {
    const clock = { now: 1_000 };
    const store = memoryStore(clock);
    expect(
      await recordSettleBinding({ ...IDENTITY, token: TOKEN, txHash: TX }, store),
    ).toBe(true);
    expect(store.set).toHaveBeenCalledWith(
      settleBindingKey(IDENTITY),
      JSON.stringify({ version: 1, token: TOKEN, txHash: TX }),
      { ttlSec: 1800 },
    );
    expect(await readSettleBinding(IDENTITY, store)).toEqual({
      state: 'found',
      token: TOKEN,
      txHash: TX,
    });

    clock.now += 1799;
    expect((await readSettleBinding(IDENTITY, store)).state).toBe('found');
    clock.now += 1;
    expect(await readSettleBinding(IDENTITY, store)).toEqual({ state: 'missing' });
  });

  it('同じ支払いに 2 回書くと後の値を読む (settle は送った直後の 1 回しか書かない・lib/relay/forwarderSettleService.ts)', async () => {
    const store = memoryStore({ now: 0 });
    const replaced = `0x${'ef'.repeat(32)}` as Hex;
    await recordSettleBinding({ ...IDENTITY, token: TOKEN, txHash: TX }, store);
    await recordSettleBinding({ ...IDENTITY, token: TOKEN, txHash: replaced }, store);
    expect(await readSettleBinding(IDENTITY, store)).toEqual({
      state: 'found',
      token: TOKEN,
      txHash: replaced,
    });
  });

  it('別の支払いの鍵には記録がない', async () => {
    const store = memoryStore({ now: 0 });
    await recordSettleBinding({ ...IDENTITY, token: TOKEN, txHash: TX }, store);
    expect(
      await readSettleBinding(
        { ...IDENTITY, nonce: `0x${'ef'.repeat(32)}` as Hex },
        store,
      ),
    ).toEqual({ state: 'missing' });
  });

  it('KV に書けないときは false (例外にしない)', async () => {
    const store = {
      get: vi.fn(),
      set: vi.fn(async () => ({ ok: false as const, reason: 'timeout' })),
    };
    expect(
      await recordSettleBinding({ ...IDENTITY, token: TOKEN, txHash: TX }, store),
    ).toBe(false);
  });

  it('KV が読めないときは unavailable', async () => {
    const store = {
      get: vi.fn(async () => ({ ok: false as const, reason: 'network_error' })),
      set: vi.fn(),
    };
    expect(await readSettleBinding(IDENTITY, store)).toEqual({ state: 'unavailable' });
  });

  it.each([
    ['JSON でない', 'not-json'],
    ['version 違い', JSON.stringify({ version: 2, token: TOKEN, txHash: TX })],
    ['token が空', JSON.stringify({ version: 1, token: '', txHash: TX })],
    ['txHash の形が違う', JSON.stringify({ version: 1, token: TOKEN, txHash: '0x12' })],
    ['object でない', JSON.stringify([1, 2])],
  ])('壊れた記録 (%s) は missing と同じに扱う', async (_label, value) => {
    const store = {
      get: vi.fn(async () => ({ ok: true as const, value })),
      set: vi.fn(),
    };
    expect(await readSettleBinding(IDENTITY, store)).toEqual({ state: 'missing' });
  });

  it('token は完全一致だけを一致とみなす', () => {
    expect(settleBindingTokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(settleBindingTokenMatches(TOKEN, `${TOKEN}0`)).toBe(false);
    expect(settleBindingTokenMatches(TOKEN, TOKEN.slice(0, -1))).toBe(false);
    expect(settleBindingTokenMatches(TOKEN, TOKEN.toUpperCase())).toBe(false);
    expect(settleBindingTokenMatches(TOKEN, '')).toBe(false);
    expect(settleBindingTokenMatches(TOKEN, undefined)).toBe(false);
    expect(settleBindingTokenMatches(TOKEN, 123)).toBe(false);
  });
});
