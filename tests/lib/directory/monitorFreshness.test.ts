// AI ストアのカードに出す更新型商品の鮮度 (lib/directory/monitorFreshness.ts)。
// 柱: (1) 4 path 全てに載る・JPYC 面と USDC 面は同じ値、(2) 値は共通 changelog の
// 末尾日付と件数から導出 (teaser / 有料版と同じ事実)、(3) スコープ分離 (決済ビューと
// サービスビューが、それぞれのスコープだけを読む)。

import { describe, expect, it, vi } from 'vitest';
import { monitorFreshnessByPath } from '@/lib/directory/monitorFreshness';
import {
  JPYC_PAYMENTS_RESOURCE,
  JPYC_SERVICES_RESOURCE,
} from '@/lib/directory/paidResources';
import { scopedChangelog } from '@/lib/directory/serviceMonitor';
import { USDC_PAYMENT_MONITOR, USDC_SERVICE_MONITOR } from '@/lib/directory/usdcResource';

describe('monitorFreshnessByPath', () => {
  const byPath = monitorFreshnessByPath();

  it('Monitor 4 path すべてに鮮度が載り、JPYC 面と USDC 面は同一', () => {
    expect(Object.keys(byPath).sort()).toEqual(
      [
        JPYC_SERVICES_RESOURCE.path,
        USDC_SERVICE_MONITOR.path,
        JPYC_PAYMENTS_RESOURCE.path,
        USDC_PAYMENT_MONITOR.path,
      ].sort(),
    );
    expect(byPath[JPYC_SERVICES_RESOURCE.path]).toEqual(byPath[USDC_SERVICE_MONITOR.path]);
    expect(byPath[JPYC_PAYMENTS_RESOURCE.path]).toEqual(byPath[USDC_PAYMENT_MONITOR.path]);
  });

  it('値は共通 changelog の末尾日付 + 件数 (teaser と同じ事実)', () => {
    for (const [path, scope] of [
      [JPYC_SERVICES_RESOURCE.path, 'jpyc-services'],
      [JPYC_PAYMENTS_RESOURCE.path, 'stablecoin-payments'],
    ] as const) {
      const events = scopedChangelog(scope);
      expect(byPath[path]).toEqual({
        latestEventDate: events[events.length - 1].date,
        totalEvents: events.length,
      });
      expect(byPath[path].latestEventDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(byPath[path].totalEvents).toBeGreaterThan(0);
    }
  });

  // 実データの件数は 2 つのスコープで偶然そろうことがある (第 24 回で 111 件ずつ) ので、件数の違いではなく、
  // スコープごとに見分けられる changelog を渡して、どの path がどちらを読むかを直接確かめる。
  it('スコープ分離: 決済ビューとサービスビューは、それぞれのスコープの changelog だけから導く', async () => {
    const dates = {
      'jpyc-services': ['2026-01-01'],
      'stablecoin-payments': ['2026-02-01', '2026-02-02'],
    } as const;
    vi.resetModules();
    vi.doMock('@/lib/directory/serviceMonitor', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/lib/directory/serviceMonitor')>()),
      scopedChangelog: (scope: keyof typeof dates) => dates[scope].map((date) => ({ date })),
    }));
    try {
      const { monitorFreshnessByPath: fresh } = await import('@/lib/directory/monitorFreshness');
      const services = { latestEventDate: '2026-01-01', totalEvents: 1 };
      const payments = { latestEventDate: '2026-02-02', totalEvents: 2 };
      expect(fresh()).toEqual({
        [JPYC_SERVICES_RESOURCE.path]: services,
        [USDC_SERVICE_MONITOR.path]: services,
        [JPYC_PAYMENTS_RESOURCE.path]: payments,
        [USDC_PAYMENT_MONITOR.path]: payments,
      });
    } finally {
      vi.doUnmock('@/lib/directory/serviceMonitor');
      vi.resetModules();
    }
  });
});
