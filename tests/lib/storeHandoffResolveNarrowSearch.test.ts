// @vitest-environment node
// 外部の監査 M-10: お店の端末の受け渡しの結論の照会 (/api/register/handoff/resolve) は署名が要らない。直近 10,000 ブロックの
// 1 回の検索が RPC の範囲制限で拒まれたあとの小分けの探索 (1 回で最大 60 回の RPC) を、relay status の署名なしの照会と同じ
// 関門 (lib/relay/statusLookupBudget.ts・チェーン単位の予算と同じ nonce の重複の抑止) に通すことを固定する。
// 本物を通すのは resolveDeps の finder の配線 → relayProvider.findAuthorizationUsedTransactionHash →
// authorizationUsedLookup → statusLookupBudget。差し替えるのはチェーン (viem の client)・KV (メモリ)・判定のほかの依存だけ。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, type Hex } from 'viem';

const TX = `0x${'ab'.repeat(32)}` as Hex;
const T0 = 1_800_000_000n;
// Polygon と同じ 2 秒ごとのブロック
const ts = (n: bigint) => T0 + n * 2n;

const chainState = vi.hoisted(() => ({
  latest: 20_700n,
  /** 1 回の getLogs で許すブロック数 (無料枠の RPC の範囲制限)。 */
  maxRange: 100n,
  /** 対象の AuthorizationUsed ログがあるブロック。 */
  logBlock: 20_600n,
  calls: { getLogs: 0, getBlock: 0 },
}));

const kv = vi.hoisted(() => ({
  configured: true,
  store: new Map<string, { value: string; expiresAt: number | null }>(),
}));

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    createPublicClient: () => ({
      getBlockNumber: async () => chainState.latest,
      getBlock: async (args: { blockTag?: string; blockNumber?: bigint }) => {
        chainState.calls.getBlock += 1;
        const n = args.blockTag === 'latest' ? chainState.latest : args.blockNumber!;
        return { number: n, timestamp: ts(n) };
      },
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        chainState.calls.getLogs += 1;
        if (toBlock - fromBlock + 1n > chainState.maxRange) {
          throw new Error(`eth_getLogs is limited to a ${chainState.maxRange} block range`);
        }
        return chainState.logBlock >= fromBlock && chainState.logBlock <= toBlock
          ? [{ transactionHash: TX }]
          : [];
      },
    }),
  };
});
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// KV はメモリ (SET NX EX・INCR + 初回の期限・「自分の値のときだけ消す」EVAL)。期限は Date.now (偽の時計) で切れる。
vi.mock('@/lib/kv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/kv')>();
  const live = (key: string) => {
    const e = kv.store.get(key);
    if (e && e.expiresAt !== null && e.expiresAt <= Date.now()) {
      kv.store.delete(key);
      return undefined;
    }
    return e;
  };
  return {
    ...actual,
    isKvConfigured: () => kv.configured,
    kvSet: async (key: string, value: string, opts: { nx?: boolean; ttlSec?: number } = {}) => {
      if (opts.nx && live(key)) return { ok: true, value: null };
      kv.store.set(key, { value, expiresAt: opts.ttlSec ? Date.now() + opts.ttlSec * 1000 : null });
      return { ok: true, value: 'OK' };
    },
    kvIncr: async (key: string, opts?: { initialTtlSec: number }) => {
      const e = live(key);
      const next = Number(e?.value ?? '0') + 1;
      kv.store.set(key, {
        value: String(next),
        expiresAt: e?.expiresAt ?? (opts ? Date.now() + opts.initialTtlSec * 1000 : null),
      });
      return { ok: true, value: next };
    },
    // 予算で断ったときの解放に使う script (RELEASE_PAYMENT_CLAIM_IF_OWNED) だけを受け付ける
    kvEval: async (script: string, keys: string[], args: string[]) => {
      if (script !== RELEASE_PAYMENT_CLAIM_IF_OWNED) throw new Error(`unexpected script: ${script}`);
      if (live(keys[0])?.value !== args[0]) return { ok: true, value: 0 };
      kv.store.delete(keys[0]);
      return { ok: true, value: 1 };
    },
  };
});

import { RELEASE_PAYMENT_CLAIM_IF_OWNED } from '@/lib/paymentClaim';
import { buildForwarderNonce } from '@/lib/relay/forwarderIntent';
import {
  NONCE_LOOKUP_NARROW_SEARCH_PER_MINUTE,
  claimNonceLookupNarrowSearch,
  narrowSearchBudgetKey,
  narrowSearchOnceKey,
} from '@/lib/relay/statusLookupBudget';
import { resolveDeps } from '@/lib/storeHandoffDeps';
import {
  USED_UNRESOLVED_AFTER_SEC,
  clearStoreHandoffResolveCache,
  resolveStoreHandoff,
  type StoreHandoffResolveDeps,
} from '@/lib/storeHandoffResolve';

const CHAIN = 80002;
const JPYC = getAddress('0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29');
const FWD = getAddress('0x752B7AaD0089286EB7b553d84D05233d80c9FCB4');
const FEE = getAddress('0x428483FbA62eDCef1E3a100d3799F6d71759c560');
const SHOP = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const PAYER = getAddress('0x0000000000000000000000000000000000000def');
const BILL = 1000n * 10n ** 18n;
const SALT = `0x${'11'.repeat(32)}` as Hex;
const BLOCK_HASH = `0x${'ef'.repeat(32)}` as Hex;
// 署名の期限: 対象のログのブロックの 100 秒後。受け渡しの有効窓の上限 (180 秒 + 時計のずれ 30 秒) の内側にログがある。
const VALID_BEFORE = ts(chainState.logBlock) + 100n;
const NONCE = buildForwarderNonce(
  { from: PAYER, merchant: SHOP, merchantValue: BILL, feeReceiver: FEE, feeValue: 1n, validAfter: 0n, validBefore: VALID_BEFORE, intentSalt: SALT },
  CHAIN,
  FWD,
);
const otherNonce = (i: number) => `0x${(i + 1).toString(16).padStart(64, 'e')}` as Hex;

let now: number;

// 本番の依存 (resolveDeps) から使うのは tx 探しの配線だけ。ほかは「使用済み・見つけた tx はこの支払いの Settled で確定済み」。
function deps(): StoreHandoffResolveDeps {
  return {
    isConfiguredChain: (id) => id === CHAIN,
    nowSec: () => now,
    jpycAddressFor: () => JPYC,
    forwarderFor: () => FWD,
    feeReceiverFor: () => FEE,
    successfulReceipt: async (_c, tx) => (tx === TX ? { logs: [], blockNumber: 5n, blockHash: BLOCK_HASH } : null),
    isFinalizedCanonical: async () => true,
    hasMatchingSettlement: () => true,
    readAuthorizationUsed: async () => true,
    usedAtFinalized: async () => true,
    findAuthorizationUsedTransactionHash: resolveDeps().findAuthorizationUsedTransactionHash,
    expiredUnused: async () => false,
  };
}

const body = () => ({
  chainId: CHAIN,
  from: PAYER,
  merchant: SHOP,
  merchantValue: BILL.toString(),
  validBefore: VALID_BEFORE.toString(),
  intentSalt: SALT,
  nonce: NONCE,
  forwarder: FWD,
  feeReceiver: FEE,
});

// 別のインスタンスからの照会として読む (インスタンス内の覚えを消してから)。RPC の回数も数え直す。
async function resolveFresh() {
  clearStoreHandoffResolveCache();
  chainState.calls = { getLogs: 0, getBlock: 0 };
  return resolveStoreHandoff(body(), deps());
}

async function exhaustBudget() {
  for (let i = 0; i < NONCE_LOOKUP_NARROW_SEARCH_PER_MINUTE; i++) {
    expect(await claimNonceLookupNarrowSearch(CHAIN, PAYER, otherNonce(i))).toBe(true);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-05T00:00:05Z'));
  chainState.maxRange = 100n;
  chainState.logBlock = 20_600n;
  chainState.calls = { getLogs: 0, getBlock: 0 };
  kv.configured = true;
  kv.store.clear();
  now = Number(VALID_BEFORE) + 10;
  clearStoreHandoffResolveCache();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('受け渡しの結論の照会: 小分けの探索の予算 (本物の finder と予算)', () => {
  it('予算が許すときは今までどおり小分けに探して settled (予算と重複の鍵は relay status と同じもの)', async () => {
    expect(await resolveFresh()).toEqual({ ok: true, state: 'settled', txHash: TX });
    // 1 回目 (直近 10,000 ブロック) は範囲制限で拒まれ、そのあと小分けに探した
    expect(chainState.calls.getLogs).toBeGreaterThan(1);
    expect(kv.store.get(narrowSearchBudgetKey(CHAIN))?.value).toBe('1');
    expect(kv.store.has(narrowSearchOnceKey(CHAIN, PAYER, NONCE))).toBe(true);
  });

  it('広い検索が通る RPC では予算に触れない (今までどおり 1 回の検索で settled)', async () => {
    chainState.maxRange = 1_000_000n;
    expect(await resolveFresh()).toEqual({ ok: true, state: 'settled', txHash: TX });
    expect(chainState.calls).toEqual({ getLogs: 1, getBlock: 0 });
    expect(kv.store.size).toBe(0);
  });

  it(`チェーンの予算 (1 分に ${NONCE_LOOKUP_NARROW_SEARCH_PER_MINUTE} 回) を使い切ったら小分けの探索を始めず「確認中」`, async () => {
    await exhaustBudget();
    expect(await resolveFresh()).toEqual({ ok: true, state: 'pending' });
    // 広い検索の 1 回だけで、小分けの探索 (ブロックの時刻・小さい範囲のログ) は始めていない
    expect(chainState.calls).toEqual({ getLogs: 1, getBlock: 0 });
    // 予算で断った照会は重複の鍵を残さない
    expect(kv.store.has(narrowSearchOnceKey(CHAIN, PAYER, NONCE))).toBe(false);

    // 次の 1 分には予算が戻り、同じ照会が settled になる
    vi.setSystemTime(new Date('2026-11-05T00:01:05Z'));
    expect(await resolveFresh()).toEqual({ ok: true, state: 'settled', txHash: TX });
  });

  it('予算で断った「確認中」はインスタンスに覚えない (予算が戻ったら、同じインスタンスの次の照会で settled)', async () => {
    // 分の変わり目の直前に予算を使い切る
    vi.setSystemTime(new Date('2026-11-05T00:00:59Z'));
    await exhaustBudget();
    expect(await resolveFresh()).toEqual({ ok: true, state: 'pending' });
    // 1 秒後 (次の 1 分)。覚えを消さずに同じインスタンスで照会する: pending を覚えていたら settled にならない
    vi.setSystemTime(new Date('2026-11-05T00:01:00Z'));
    expect(await resolveStoreHandoff(body(), deps())).toEqual({ ok: true, state: 'settled', txHash: TX });
  });

  it('予算で断ったときは、期限から 5 分たって確定ブロックで使用済みでも「結果を確かめられない」と言わない (探していない)', async () => {
    await exhaustBudget();
    now = Number(VALID_BEFORE) + USED_UNRESOLVED_AFTER_SEC + 1;
    expect(await resolveFresh()).toEqual({ ok: true, state: 'pending' });
    expect(chainState.calls).toEqual({ getLogs: 1, getBlock: 0 });
  });

  it('同じ支払い (nonce) の小分けの探索は 30 秒に 1 回 (別のインスタンスからの照会は「確認中」・予算も減らさない)', async () => {
    expect(await resolveFresh()).toEqual({ ok: true, state: 'settled', txHash: TX });
    expect(await resolveFresh()).toEqual({ ok: true, state: 'pending' });
    expect(chainState.calls).toEqual({ getLogs: 1, getBlock: 0 });
    expect(kv.store.get(narrowSearchBudgetKey(CHAIN))?.value).toBe('1');

    vi.setSystemTime(new Date('2026-11-05T00:00:36Z'));
    expect(await resolveFresh()).toEqual({ ok: true, state: 'settled', txHash: TX });
  });

  it('KV が無いときは予算を見ずに探す (fail-open: 決済済みの会計の結論を止めない)', async () => {
    kv.configured = false;
    await exhaustBudget();
    expect(await resolveFresh()).toEqual({ ok: true, state: 'settled', txHash: TX });
    expect(chainState.calls.getLogs).toBeGreaterThan(1);
    expect(kv.store.size).toBe(0);
  });
});
