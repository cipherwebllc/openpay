// 店舗側の利用状況の計測 (lib/merchantTrack.ts・hooks/useMerchantQrTracking.ts)。
// 送る名前と値・1 回の表示につき 1 回・このブラウザで初めての印・失敗を画面へ波及させないこと・公表文 (3-3) を固定する。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ja from '@/messages/ja.json';
import en from '@/messages/en.json';

const h = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock('@vercel/analytics', () => ({ track: h.track }));

const FIRST_KEY = 'openpay:analytics-first:v1';

beforeEach(() => {
  h.track.mockReset();
  window.localStorage.clear();
  vi.resetModules();
});
afterEach(() => vi.restoreAllMocks());

async function load() {
  const lib = await import('@/lib/merchantTrack');
  const hook = await import('@/hooks/useMerchantQrTracking');
  return { ...lib, ...hook };
}

type HookProps = Parameters<Awaited<ReturnType<typeof load>>['useMerchantQrTracking']>[0];
const base: HookProps = {
  surface: 'qr',
  visible: false,
  pay: 'jpyc_polygon',
  rail: 'gasless',
  paidSignal: null,
};
const names = () => h.track.mock.calls.map(([name]) => name);

describe('trackMerchant', () => {
  it('名前と値をそのまま送る', async () => {
    const { trackMerchant } = await load();
    trackMerchant('qr_shown', { surface: 'register', pay: 'usdc_base', rail: 'standard' });
    expect(h.track).toHaveBeenCalledWith('qr_shown', { surface: 'register', pay: 'usdc_base', rail: 'standard' });
  });

  it('track が投げても呼び出し側へ投げない (QR の表示とタブの切り替えを止めない)', async () => {
    const { trackMerchant } = await load();
    h.track.mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => trackMerchant('create_tab', { tab: 'register' })).not.toThrow();
  });

  it('イベントごとに決めた名前だけを送る (余分な項目を持つ object を渡しても送らない)', async () => {
    const { trackMerchant } = await load();
    const withExtra = { tab: 'qr' as const, memo: '自由入力', address: '0x1111111111111111111111111111111111111111' };
    trackMerchant('create_tab', withExtra);
    const shown = { surface: 'qr' as const, pay: 'jpyc_polygon' as const, rail: 'gasless' as const, amount: '1200' };
    trackMerchant('qr_shown', shown);
    expect(h.track.mock.calls).toEqual([
      ['create_tab', { tab: 'qr' }],
      ['qr_shown', { surface: 'qr', pay: 'jpyc_polygon', rail: 'gasless' }],
    ]);
  });

  it('merchantPay はトークンとチェーンを _ でつなぐ', async () => {
    const { merchantPay } = await load();
    expect(merchantPay('jpyc', 'polygon')).toBe('jpyc_polygon');
    expect(merchantPay('usdc', 'arc')).toBe('usdc_arc');
  });
});

describe('markFirst', () => {
  it('種類ごとに、このブラウザで最初の 1 回だけ true', async () => {
    const { markFirst } = await load();
    expect(markFirst('qr')).toBe(true);
    expect(markFirst('qr')).toBe(false);
    expect(markFirst('paid')).toBe(true);
    expect(markFirst('paid')).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(FIRST_KEY) ?? '{}')).toEqual({ qr: true, paid: true });
  });

  it('壊れた印は作り直して true', async () => {
    const { markFirst } = await load();
    window.localStorage.setItem(FIRST_KEY, '{oops');
    expect(markFirst('qr')).toBe(true);
    window.localStorage.setItem(FIRST_KEY, '[1]');
    expect(markFirst('paid')).toBe(true);
  });

  it('localStorage を読めない・書けないときは false (毎回「初めて」と数えない)', async () => {
    const { markFirst } = await load();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(markFirst('qr')).toBe(false);
    vi.restoreAllMocks();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(markFirst('qr')).toBe(false);
  });
});

describe('useMerchantQrTracking', () => {
  it('QR の画面が出た瞬間に qr_shown を 1 回、このブラウザで初めてなら qr_first', async () => {
    const { useMerchantQrTracking } = await load();
    const { rerender } = renderHook((props: HookProps) => useMerchantQrTracking(props), { initialProps: base });
    expect(h.track).not.toHaveBeenCalled();
    rerender({ ...base, visible: true });
    expect(h.track.mock.calls).toEqual([
      ['qr_shown', { surface: 'qr', pay: 'jpyc_polygon', rail: 'gasless' }],
      ['qr_first', { surface: 'qr' }],
    ]);
    // 出ている間に設定が変わっても数え直さない。
    rerender({ ...base, visible: true, rail: 'standard', pay: 'jpyc_ethereum' });
    expect(names()).toEqual(['qr_shown', 'qr_first']);
    // 閉じて開き直すと qr_shown だけ (2 回目は初めてではない)・開いた瞬間の値で送る。
    rerender({ ...base, visible: false, rail: 'standard' });
    rerender({ ...base, visible: true, rail: 'standard' });
    expect(h.track.mock.calls.at(-1)).toEqual(['qr_shown', { surface: 'qr', pay: 'jpyc_polygon', rail: 'standard' }]);
    expect(names()).toEqual(['qr_shown', 'qr_first', 'qr_shown']);
  });

  it('StrictMode でも 1 回の表示で 1 回だけ送る', async () => {
    const { useMerchantQrTracking } = await load();
    renderHook(() => useMerchantQrTracking({ ...base, visible: true, paidSignal: 'bill' }), { reactStrictMode: true });
    expect(names()).toEqual(['qr_shown', 'qr_first', 'paid_seen', 'paid_first']);
  });

  it('出ている QR で入金を確認・検知したら、その表示につき paid_seen を 1 回 (閉じている間は送らない)', async () => {
    const { useMerchantQrTracking } = await load();
    const { rerender } = renderHook((props: HookProps) => useMerchantQrTracking(props), { initialProps: base });
    rerender({ ...base, visible: false, paidSignal: 'balance' });
    expect(h.track).not.toHaveBeenCalled();
    rerender({ ...base, visible: true });
    rerender({ ...base, visible: true, paidSignal: 'balance' });
    rerender({ ...base, visible: true, paidSignal: 'bill' });
    expect(h.track.mock.calls.slice(2)).toEqual([
      ['paid_seen', { surface: 'qr', signal: 'balance', pay: 'jpyc_polygon' }],
      ['paid_first', { surface: 'qr' }],
    ]);
    // 次の表示 (次の会計) ではまた 1 回。初めてではないので paid_first は無い。
    rerender({ ...base, visible: false });
    rerender({ ...base, visible: true, paidSignal: 'bill' });
    expect(names().slice(4)).toEqual(['qr_shown', 'paid_seen']);
  });

  it('お店がガス代を肩代わりして送る QR は qr_shown の rail で数え、その入金は数えない (paidSignal を持たない)', async () => {
    const { useMerchantQrTracking } = await load();
    renderHook(() => useMerchantQrTracking({ ...base, surface: 'register', rail: 'store', visible: true }));
    expect(h.track.mock.calls).toEqual([
      ['qr_shown', { surface: 'register', pay: 'jpyc_polygon', rail: 'store' }],
      ['qr_first', { surface: 'register' }],
    ]);
  });

  it('送るのが失敗しても描画を止めない', async () => {
    const { useMerchantQrTracking } = await load();
    h.track.mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => renderHook(() => useMerchantQrTracking({ ...base, visible: true, paidSignal: 'bill' }))).not.toThrow();
  });
});

describe('呼び出し側', () => {
  const src = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

  it('決済QR とレジは自分の surface で計測し、作成画面はタブの切り替えを送る', () => {
    expect(src('components/QrGenerator.tsx')).toMatch(/useMerchantQrTracking\(\{\n\s+surface: 'qr',/);
    expect(src('components/RegisterMode.tsx')).toMatch(/useMerchantQrTracking\(\{\n\s+surface: 'register',/);
    expect(src('app/[locale]/create/page.tsx')).toContain("trackMerchant('create_tab', { tab: nextTab })");
  });

  it('入金として渡すのは会計の印 (bill) と受取先の残高 (balance) だけ (お店の端末の送信の完了を混ぜない)', () => {
    expect(src('components/QrGenerator.tsx')).toContain(
      "paidSignal: billConfirmed !== null ? 'bill' : incomingStatus === 'received' ? 'balance' : null,",
    );
    expect(src('components/RegisterMode.tsx')).toContain("paidSignal: billConfirmed !== null ? 'bill' : null,");
  });
});

describe('プライバシーポリシーの公表', () => {
  it.each([
    [
      'ja',
      ja.Privacy,
      '機能の利用状況 (AI エージェントのページ (/agent) での操作の種類・選んだ項目・表示言語、作成画面のタブの選択、決済QR・レジで QR を表示したこと、入金を確認したことまたは受取先の残高の増加を検知したこと (QR を出した画面・受け取るトークンとチェーン・決済の方式・知った方法を含みます) と、それがこのブラウザで初めてかどうか。ウォレットアドレス・金額・取引ハッシュは含めません)',
      'このブラウザで QR を表示したこと、入金を確認したことまたは受取先の残高の増加を検知したことがあるかどうかの印を保存します (印そのものは送信しません)',
    ],
    [
      'en',
      en.Privacy,
      'feature usage (on the AI agent page (/agent), the kind of action, the option chosen and the display language; the tab chosen on the create page; that a QR code was shown on the payment QR or register screen, and that a payment was confirmed or an increase in the recipient\'s balance was detected (including which screen, the token and chain, the payment method and how it was detected); and whether that was the first time in that browser. Wallet addresses, amounts and transaction hashes are not included)',
      'a marker of whether a QR code has been shown, and whether a payment has been confirmed or an increase in the recipient\'s balance detected, in that browser before (the marker itself is not transmitted)',
    ],
  ])('%s: 3-3 の Vercel の行に機能の利用状況、1. に端末の印を書く', (_locale, privacy, usage, marker) => {
    const vercelLine = privacy.sectionExternal.body.split('\n').find((line) => line.includes('Vercel Inc. (Vercel Web Analytics'));
    expect(vercelLine).toContain(usage);
    expect(privacy.section1.body).toContain(marker);
  });
});
