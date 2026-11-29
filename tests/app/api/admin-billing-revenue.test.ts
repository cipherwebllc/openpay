// admin 収益 route を **実コード + in-memory KV** で検証。SIWE はモック、isAdminWallet は実コード
// (ADMIN_WALLETS env)。403(非admin)/200(JSON: 合計+照合)/CSV(?format=freee) を通す。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { kvMod, store } = vi.hoisted(() => {
  const vals = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const kvMod = {
    isKvConfigured: () => true,
    kvIncr: vi.fn(async (k: string) => {
      const value = Number(vals.get(k) ?? 0) + 1;
      vals.set(k, String(value));
      return { ok: true as const, value };
    }),
    kvGet: async (k: string) => ({ ok: true as const, value: vals.has(k) ? vals.get(k)! : null }),
    kvSet: async (k: string, v: string, opts: { nx?: boolean } = {}) => {
      if (opts.nx && vals.has(k)) return { ok: true as const, value: null };
      vals.set(k, v);
      return { ok: true as const, value: 'OK' as const };
    },
    kvLpush: async (k: string, v: string) => {
      const l = lists.get(k) ?? [];
      l.unshift(v);
      lists.set(k, l);
      return { ok: true as const, value: l.length };
    },
    kvLrange: async (k: string, start: number, stop: number) => {
      const l = lists.get(k) ?? [];
      return { ok: true as const, value: l.slice(start, stop === -1 ? l.length : stop + 1) };
    },
    kvLlen: async (k: string) => ({ ok: true as const, value: (lists.get(k) ?? []).length }),
    kvLtrim: async (k: string, start: number, stop: number) => {
      lists.set(k, (lists.get(k) ?? []).slice(start, stop + 1));
      return { ok: true as const, value: 'OK' as const };
    },
    kvExpire: async () => ({ ok: true as const, value: 1 }),
  };
  return { kvMod, store: { vals, lists } };
});
vi.mock('@/lib/kv', () => kvMod);

// 運営の API は鍵の署名 (EOA) で作ったセッションだけを通す (lib/adminAuth.ts の isAdminSession・2026-11-25)。
const session = vi.hoisted(() => ({
  address: '0x000000000000000000000000000000000000ad11',
  signer: 'eoa' as 'eoa' | 'contract' | undefined,
}));
vi.mock('@/lib/siweSession', () => ({
  requireSession: vi.fn(async () => ({
    ok: true as const,
    address: session.address,
    ...(session.signer ? { signer: session.signer } : {}),
  })),
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET } from '@/app/api/admin/billing/revenue/route';
import { recordRelayedVolume } from '@/lib/billingMeter';
import { recordFeeRevenue } from '@/lib/feeRevenue';
import { logger } from '@/lib/logger';
import { requireSession } from '@/lib/siweSession';
import { hashIp } from '@/lib/net/ipHash';

const JPYC = 10n ** 18n;
const AMOY = 80002;
const ADMIN = '0x000000000000000000000000000000000000ad11';
const MERCHANT = '0x000000000000000000000000000000000000000a' as `0x${string}`;
const req = (qs = '', ip?: string) => new Request(`http://localhost/api/admin/billing/revenue${qs}`, {
  headers: ip ? { 'x-vercel-forwarded-for': ip } : undefined,
});

// settle が課金する previousPeriod に合わせ、その期間で出来高+入金を仕込む。
function periods(nowMs: number) {
  const d = new Date(nowMs);
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0));
  const p = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
  const tsInPrev = Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth(), 15);
  return { prevPeriod: p, tsInPrev };
}

beforeEach(() => {
  vi.clearAllMocks();
  store.vals.clear();
  store.lists.clear();
  session.address = ADMIN;
  process.env.ADMIN_WALLETS = ADMIN;
  process.env.OPENPAY_USAGE_FEE_START_PERIOD = '2020-01';
  delete process.env.OPENPAY_USAGE_FEE_BPS;
});
afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.ADMIN_WALLETS;
  delete process.env.OPENPAY_USAGE_FEE_START_PERIOD;
});

describe('admin billing revenue route', () => {
  it.each([
    ['スマートウォレットの署名 (contract)', 'contract' as const],
    ['署名の種類の無い古いセッション', undefined],
  ])('許可リストのアドレスでも %s のセッションは 403', async (_label, signer) => {
    session.signer = signer;
    try {
      const res = await GET(req());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'forbidden' });
    } finally {
      session.signer = 'eoa';
    }
  });

  it('非 admin → 403', async () => {
    process.env.ADMIN_WALLETS = '0x0000000000000000000000000000000000009999';
    const res = await GET(req());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'forbidden' });
    expect(logger.info).toHaveBeenCalledWith('admin.billing.forbidden', { wallet: ADMIN, signer: 'eoa' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('IP flood is limited before session reads without warnings (real limiter)', async () => {
    vi.stubEnv('IP_HASH_SECRET', '0123456789abcdef0123456789abcdef');
    process.env.ADMIN_WALLETS = MERCHANT;
    for (let i = 0; i < 30; i++) {
      const res = await GET(req('', '203.0.113.10'));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'forbidden' });
    }
    const res = await GET(req('', '203.0.113.10'));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.json()).toEqual({ error: 'rate_limited' });
    expect(requireSession).toHaveBeenCalledTimes(30);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(kvMod.kvIncr).toHaveBeenCalledWith(
      `iprl:v1:admin-billing-revenue:${hashIp('203.0.113.10')}`, { initialTtlSec: 60 },
    );
    expect((await GET(req('', '203.0.113.11'))).status).toBe(403);
  });

  it('IP limiter KV outage fails open and keeps the admin JSON response', async () => {
    vi.stubEnv('IP_HASH_SECRET', '0123456789abcdef0123456789abcdef');
    kvMod.kvIncr.mockRejectedValueOnce(new Error('KV unavailable'));
    const res = await GET(req('', '203.0.113.10'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, count: 0, totalWei: '0' });
    expect(kvMod.kvIncr).toHaveBeenCalledOnce();
  });

  it('rotating IPv6 hosts share the 30/60s quota and stop before session reads', async () => {
    vi.stubEnv('IP_HASH_SECRET', '0123456789abcdef0123456789abcdef');
    process.env.ADMIN_WALLETS = MERCHANT;
    const ips = ['2001:db8:1234:5678::1', '2001:db8:1234:5678:abcd::2'];
    for (let i = 0; i < 30; i++) {
      expect((await GET(req('', ips[i % 2]))).status).toBe(403);
    }
    const limited = await GET(req('', ips[1]));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(requireSession).toHaveBeenCalledTimes(30);
    expect(kvMod.kvIncr.mock.calls.map(([key]) => key)).toEqual(
      Array(31).fill(`iprl:v1:admin-billing-revenue:${hashIp('2001:db8:1234:5678::')}`),
    );
    expect(kvMod.kvIncr).toHaveBeenLastCalledWith(
      expect.any(String), { initialTtlSec: 60 },
    );
  });

  it('keeps different IPv6 /64 quotas separate', async () => {
    vi.stubEnv('IP_HASH_SECRET', '0123456789abcdef0123456789abcdef');
    process.env.ADMIN_WALLETS = MERCHANT;
    for (let i = 0; i < 30; i++) {
      expect((await GET(req('', '2001:db8:1234:5678::1'))).status).toBe(403);
    }
    expect((await GET(req('', '2001:db8:1234:5678::1'))).status).toBe(429);
    expect((await GET(req('', '2001:db8:1234:5679::1'))).status).toBe(403);
    expect(kvMod.kvIncr.mock.calls[31][0]).not.toBe(kvMod.kvIncr.mock.calls[30][0]);
    expect(requireSession).toHaveBeenCalledTimes(31);
  });

  it('admin → 200 JSON: 合計 + 照合 (請求 vs 入金)', async () => {
    const now = Date.now();
    const { prevPeriod, tsInPrev } = periods(now);
    // 前月に中継 (索引+メーター) → 請求対象。入金も記録。
    await recordRelayedVolume({ chainId: AMOY, merchant: MERCHANT, value: 10_000n * JPYC, nowMs: tsInPrev });
    await recordFeeRevenue({ merchant: MERCHANT, period: prevPeriod, feeWei: 100n * JPYC, chainId: AMOY, txHash: '0xpaid', paidAtMs: now });

    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.totalWei).toBe((100n * JPYC).toString());
    expect(body.count).toBe(1);
    expect(body.reconciliation.period).toBe(prevPeriod);
    const row = body.reconciliation.rows.find(
      (r: { merchant: string }) => r.merchant === MERCHANT.toLowerCase(),
    );
    expect(row).toMatchObject({ billedFeeWei: (100n * JPYC).toString(), paid: true, txHash: '0xpaid' });
    expect(body.payments).toHaveLength(1);
  });

  it('admin の JSON の応答は cache に残さない (private, no-store・CSV は今までどおり no-store)', async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect((await GET(req('?format=csv'))).headers.get('cache-control')).toBe('no-store');
  });

  // 画面が key に使ったアドレス (x-openpay-wallet) と cookie の本人が違えば、収益を返さない。別のタブで運営者が
  // サインインした後の古い画面 (運営者でない人の key) の cache に、収益を入れないため。
  describe('画面のアドレスと cookie の本人の照合 (JSON の応答)', () => {
    const SCREEN = '0x00000000000000000000000000000000000000A1';
    const withWallet = (wallet: string, qs = '') => new Request(`http://localhost/api/admin/billing/revenue${qs}`, {
      headers: { 'x-openpay-wallet': wallet },
    });

    beforeEach(async () => {
      await recordFeeRevenue({ merchant: MERCHANT, period: '2026-06', feeWei: 100n * JPYC, chainId: AMOY, txHash: '0xz', paidAtMs: Date.now() });
    });

    it('画面が別の人・cookie が運営者なら 401 session_mismatch (収益を返さない・cache に残さない)', async () => {
      const res = await GET(withWallet(SCREEN));
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.json()).toEqual({ ok: false, error: 'session_mismatch' });
    });

    it('アドレスの形でない header も、cookie の本人と違うので 401', async () => {
      for (const wallet of ['not-an-address', '0x', `${ADMIN}00`]) {
        const res = await GET(withWallet(wallet));
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ ok: false, error: 'session_mismatch' });
      }
    });

    it('画面と cookie が同じ運営者なら 200 (大文字小文字・前後の空白は無視)', async () => {
      for (const wallet of [ADMIN, ADMIN.toUpperCase().replace('0X', '0x'), ` ${ADMIN} `]) {
        const res = await GET(withWallet(wallet));
        expect(res.status).toBe(200);
        expect((await res.json()).totalWei).toBe((100n * JPYC).toString());
      }
    });

    it('header の無い要求は今までどおり 200', async () => {
      const res = await GET(req());
      expect(res.status).toBe(200);
      expect((await res.json()).totalWei).toBe((100n * JPYC).toString());
    });

    it('cookie が運営者でなければ、header が違っても今までどおり 403 forbidden', async () => {
      process.env.ADMIN_WALLETS = '0x0000000000000000000000000000000000009999';
      const res = await GET(withWallet(SCREEN));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'forbidden' });
    });

    it('CSV の応答は header を見ない (今までどおり)', async () => {
      const res = await GET(withWallet(SCREEN, '?format=freee'));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/csv');
      expect(await res.text()).toContain('入金日(UTC)');
    });
  });

  it('?format=freee → CSV (text/csv・ヘッダ)', async () => {
    await recordFeeRevenue({ merchant: MERCHANT, period: '2026-06', feeWei: 100n * JPYC, chainId: AMOY, txHash: '0xz', paidAtMs: Date.now() });
    const res = await GET(req('?format=freee'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    const text = await res.text();
    expect(text).toContain('入金日(UTC)');
    expect(text).toContain('100');
  });
});
