// Vercel Web Analytics と Speed Insights に送る URL からクエリと # 以降を落とす (lib/analyticsUrl.ts)。
// 落とし忘れの入口 (layout が直接 <Analytics /> を置く・beforeSend を渡さない) と、公表文 (3-3) の一文も固定する。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ja from '@/messages/ja.json';
import en from '@/messages/en.json';
import { analyticsBeforeSend, stripAnalyticsUrl } from '@/lib/analyticsUrl';

const h = vi.hoisted(() => ({ analytics: [] as unknown[], speed: [] as unknown[] }));
vi.mock('@vercel/analytics/next', () => ({
  Analytics: (props: unknown) => {
    h.analytics.push(props);
    return null;
  },
}));
vi.mock('@vercel/speed-insights/next', () => ({
  SpeedInsights: (props: unknown) => {
    h.speed.push(props);
    return null;
  },
}));

describe('stripAnalyticsUrl', () => {
  it('/pay のクエリ (受け取り先・金額・メモ・商品名) を落とし、パスは残す', () => {
    const raw =
      'https://open-pay.jp/ja/pay?to=0x1111111111111111111111111111111111111111&token=jpyc&chain=polygon&amount=1200&memo=%E5%8D%93%E7%95%AA%E5%8F%B7&pname=%E3%82%B3%E3%83%BC%E3%83%92%E3%83%BC';
    expect(stripAnalyticsUrl(raw)).toBe('https://open-pay.jp/ja/pay');
  });

  it('# 以降 (/agent の一回限りの署名 #proof=) を落とす', () => {
    expect(stripAnalyticsUrl('https://open-pay.jp/ja/agent#proof=0xabc')).toBe('https://open-pay.jp/ja/agent');
    expect(stripAnalyticsUrl('https://open-pay.jp/ja/checkout?to=0x1&amount=5#x')).toBe('https://open-pay.jp/ja/checkout');
  });

  it('クエリの無い URL はそのまま (パス・@handle・末尾の / を変えない)', () => {
    expect(stripAnalyticsUrl('https://open-pay.jp/ja/@masia02')).toBe('https://open-pay.jp/ja/@masia02');
    expect(stripAnalyticsUrl('https://open-pay.jp/')).toBe('https://open-pay.jp/');
  });

  it('utm_* も残さない (このサイトでは使っていない・残すと公表文の「クエリを除きます」と食い違う)', () => {
    expect(stripAnalyticsUrl('https://open-pay.jp/ja?utm_source=x&utm_medium=social')).toBe('https://open-pay.jp/ja');
  });

  it('URL として読めないときは null (送らない)', () => {
    expect(stripAnalyticsUrl('not a url ?to=0x1')).toBeNull();
    expect(stripAnalyticsUrl('')).toBeNull();
  });
});

describe('analyticsBeforeSend', () => {
  it('url だけを差し替え、type・route などほかの項目は変えない', () => {
    const vital = { type: 'vital' as const, url: 'https://open-pay.jp/ja/pay?to=0x1&amount=3', route: '/[locale]/pay', navigationType: 'navigate' };
    expect(analyticsBeforeSend(vital)).toEqual({ ...vital, url: 'https://open-pay.jp/ja/pay' });
    const pageview = { type: 'pageview' as const, url: 'https://open-pay.jp/ja/checkout?to=0x1' };
    expect(analyticsBeforeSend(pageview)).toEqual({ type: 'pageview', url: 'https://open-pay.jp/ja/checkout' });
  });

  it('元の event を書き換えない (SDK が持つ値を変えない)', () => {
    const event = { type: 'event' as const, url: 'https://open-pay.jp/ja/create?x=1' };
    analyticsBeforeSend(event);
    expect(event.url).toBe('https://open-pay.jp/ja/create?x=1');
  });

  it('読めない URL の event は null (送らない)', () => {
    expect(analyticsBeforeSend({ type: 'pageview' as const, url: '::' })).toBeNull();
  });
});

describe('VercelInsights', () => {
  it('Analytics と SpeedInsights の両方に analyticsBeforeSend を渡す', async () => {
    const { VercelInsights } = await import('@/components/VercelInsights');
    render(React.createElement(VercelInsights));
    expect(h.analytics).toEqual([{ beforeSend: analyticsBeforeSend }]);
    expect(h.speed).toEqual([{ beforeSend: analyticsBeforeSend }]);
  });

  it('Analytics・SpeedInsights を置くのは components/VercelInsights.tsx だけ (beforeSend の無い入口を作らない)', () => {
    const root = process.cwd();
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name)) files.push(path);
      }
    };
    for (const dir of ['app', 'components', 'lib', 'hooks']) walk(join(root, dir));
    // ブラウザ側の初期化の入口 (ルート直下)。
    files.push(join(root, 'instrumentation-client.ts'));
    // 取り出しが壊れて 0 件で素通りしないように。
    expect(files.length).toBeGreaterThan(100);
    // 部品 (Analytics・SpeedInsights) の import と、beforeSend を自前で渡せる初期化 (inject・injectSpeedInsights) の import。
    // track (lib/agentTrack.ts) は送る URL を変えないので対象にしない。
    const initializer =
      /from '@vercel\/(analytics\/(next|react)|speed-insights(\/(next|react))?)'|import\s*\{[^}]*\b(inject|injectSpeedInsights)\b[^}]*\}\s*from '@vercel\//;
    const importers = files.filter((file) => initializer.test(readFileSync(file, 'utf8'))).map((file) => relative(root, file));
    expect(importers).toEqual(['components/VercelInsights.tsx']);
  });
});

describe('プライバシーポリシー 3-3 の Vercel の行', () => {
  it.each([
    ['ja', ja.Privacy.sectionExternal.body, 'Vercel Inc. (Vercel Web Analytics・Speed Insights): 閲覧したページの URL (URL のクエリと「#」以降を除きます)、'],
    ['en', en.Privacy.sectionExternal.body, 'Vercel Inc. (Vercel Web Analytics and Speed Insights): the URL of the page you view (without the URL query or the part after "#"), '],
  ])('%s: 送る URL からクエリと # 以降を除くと書く', (_locale, body, line) => {
    expect(body).toContain(line);
  });
});
