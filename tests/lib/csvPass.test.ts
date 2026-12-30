import { describe, it, expect, beforeEach, vi } from 'vitest';

// csvPass は kvGet/kvEval (lib/kv・timedGrant 経由) と entitlementBypass (lib/alphaBypass) に依存する。
// kvEval は GRANT_MAX_SCRIPT (Lua) を実行する想定なので、テストでは「Upstash の Lua 実行」を JS で
// 忠実にエミュレートする in-memory store を立て、atomic max + TTL 計算を実際に走らせる
// (本物の Lua は timedGrant-lua.test)。

const hold = vi.hoisted(() => ({
  bypass: false,
  // KV in-memory store: key → {value, expireAtMs(絶対時刻・TTL の検証用)}
  store: new Map<string, { value: string; expireAtMs: number }>(),
  evalOk: true,
  getOk: true,
}));

vi.mock('@/lib/alphaBypass', () => ({
  entitlementBypass: () => hold.bypass,
}));

vi.mock('@/lib/kv', () => ({
  kvGet: vi.fn(async (key: string) => {
    if (!hold.getOk) return { ok: false, reason: 'network_error' };
    const e = hold.store.get(key);
    return { ok: true, value: e ? e.value : null };
  }),
  // GRANT_MAX_SCRIPT を JS でエミュレート: cur と target の max を SET し ttl(秒) を保存。
  kvEval: vi.fn(async (_script: string, keys: string[], args: string[]) => {
    if (!hold.evalOk) return { ok: false, reason: 'network_error' };
    const key = keys[0];
    const target = Number(args[0]);
    const now = Number(args[1]);
    const cur = hold.store.get(key);
    let final = target;
    if (cur) {
      const c = Number(cur.value);
      if (Number.isFinite(c) && c > final) final = c;
    }
    let ttl = Math.ceil((final - now) / 1000);
    if (ttl < 1) ttl = 1;
    hold.store.set(key, { value: String(final), expireAtMs: now + ttl * 1000 });
    return { ok: true, value: String(final) };
  }),
}));

import {
  grantCsvPass,
  getCsvPassStatus,
  csvPassPriceWei,
  CSV_PASS_PRICE_JPYC,
  CSV_PASS_GRANT_HOURS,
  CSV_PASS_GRANT_MS,
} from '@/lib/csvPass';
import * as csvPassConstants from '@/lib/csvPassConstants';
import { kvGet } from '@/lib/kv';

const WALLET = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const PASS_KEY = 'csvpass:exp:' + WALLET.toLowerCase();
const HOUR = 3_600_000;

beforeEach(() => {
  hold.bypass = false;
  hold.store = new Map();
  hold.evalOk = true;
  hold.getOk = true;
  vi.mocked(kvGet).mockClear();
});

describe('csvPass 定数', () => {
  it('価格 = 100 JPYC・csvPassPriceWei = 100e18・付与 24時間 (= 86_400_000ms)', () => {
    expect(CSV_PASS_PRICE_JPYC).toBe(100);
    expect(csvPassPriceWei).toBe(100n * 10n ** 18n);
    expect(CSV_PASS_GRANT_HOURS).toBe(24);
    expect(CSV_PASS_GRANT_MS).toBe(24 * HOUR);
    expect(CSV_PASS_GRANT_MS).toBe(86_400_000);
    expect(csvPassConstants).toMatchObject({
      CSV_PASS_PRICE_JPYC,
      csvPassPriceWei,
      CSV_PASS_GRANT_HOURS,
      CSV_PASS_GRANT_MS,
    });
  });
});

describe('grantCsvPass (atomic max + 残り秒 TTL)', () => {
  const NOW = 1_750_000_000_000;

  it('初回付与 → target をそのまま格納し active=true', async () => {
    const target = NOW + CSV_PASS_GRANT_MS;
    const r = await grantCsvPass(WALLET, target, NOW);
    expect(r).toEqual({ ok: true, expiresAt: target });
    const st = await getCsvPassStatus(WALLET, NOW);
    expect(st.active).toBe(true);
    expect(st.expiresAt).toBe(target);
  });

  it('同一 target の再付与は冪等 (max が no-op・二重 extend しない)', async () => {
    const target = NOW + CSV_PASS_GRANT_MS;
    await grantCsvPass(WALLET, target, NOW);
    const r2 = await grantCsvPass(WALLET, target, NOW + 5_000); // crash 後 retry を模す
    expect(r2.expiresAt).toBe(target); // +24h を重ねない
  });

  it('より遠い target は延長する / 近い target は max で勝たない (合算しない)', async () => {
    const near = NOW + 10 * HOUR;
    const far = NOW + 40 * HOUR;
    await grantCsvPass(WALLET, far, NOW);
    const r = await grantCsvPass(WALLET, near, NOW); // 既存より近い → 勝たない
    expect(r.expiresAt).toBe(far);
  });

  it('過去 target (final<=now) でも TTL>=1 で書ける (clamp)', async () => {
    const past = NOW - 1000;
    const r = await grantCsvPass(WALLET, past, NOW);
    expect(r.ok).toBe(true);
    const e = hold.store.get(PASS_KEY);
    expect(e!.expireAtMs - NOW).toBeGreaterThanOrEqual(1000);
  });

  it('KV eval 失敗 → ok:false を伝播 (route が 503 へ)', async () => {
    hold.evalOk = false;
    const r = await grantCsvPass(WALLET, NOW + CSV_PASS_GRANT_MS, NOW);
    expect(r.ok).toBe(false);
  });
});

describe('getCsvPassStatus', () => {
  const NOW = 1_750_000_000_000;

  it('bypass (アルファ全開放) → KV 非依存で active=true・bypass=true', async () => {
    hold.bypass = true;
    const st = await getCsvPassStatus(WALLET, NOW);
    expect(st).toEqual({ active: true, expiresAt: null, bypass: true });
    expect(kvGet).not.toHaveBeenCalled();
  });

  it('有効なパス → active=true。読むのは csvpass:exp だけ', async () => {
    const exp = NOW + CSV_PASS_GRANT_MS;
    hold.store.set(PASS_KEY, { value: String(exp), expireAtMs: exp });
    const st = await getCsvPassStatus(WALLET, NOW);
    expect(st).toEqual({ active: true, expiresAt: exp, bypass: false });
    expect(vi.mocked(kvGet).mock.calls).toEqual([[PASS_KEY]]);
  });

  it.each([
    ['ちょうど今', NOW],
    ['過去', NOW - 1000],
  ])('期限切れ (%s) → active=false (expiry は返す)', async (_label, exp) => {
    hold.store.set(PASS_KEY, { value: String(exp), expireAtMs: NOW + 1000 });
    const st = await getCsvPassStatus(WALLET, NOW);
    expect(st).toEqual({ active: false, expiresAt: exp, bypass: false });
  });

  it('未付与 (key 無し・KV miss) → active=false・expiresAt=null', async () => {
    const st = await getCsvPassStatus(WALLET, NOW);
    expect(st).toEqual({ active: false, expiresAt: null, bypass: false });
  });

  // fail-open (Codex P1): 読み失敗のときに締めると、障害中に購入 CTA が出て
  // 既保持者へ不要な 100 JPYC を払わせうる (grant は max 非合算)。→ 開放に倒す。
  it('KV 読み失敗 → active=true (fail-open・誤って paywall/購入 CTA を出さない)', async () => {
    hold.getOk = false;
    const st = await getCsvPassStatus(WALLET, NOW);
    expect(st).toEqual({ active: true, expiresAt: null, bypass: false });
  });

  it('malformed な格納値 → active=false・expiresAt=null', async () => {
    hold.store.set(PASS_KEY, { value: 'not-a-number', expireAtMs: NOW + 1000 });
    const st = await getCsvPassStatus(WALLET, NOW);
    expect(st.active).toBe(false);
    expect(st.expiresAt).toBe(null);
  });
});
