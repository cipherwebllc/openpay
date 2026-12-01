'use client';

import { Analytics } from '@vercel/analytics/next';
import { SpeedInsights } from '@vercel/speed-insights/next';
import { analyticsBeforeSend } from '@/lib/analyticsUrl';

// Vercel Web Analytics と Speed Insights。送る URL からクエリと # 以降を落とす (lib/analyticsUrl.ts)。
// beforeSend は関数なので server component の layout から渡せない。この client component に閉じる。
export function VercelInsights() {
  return (
    <>
      <Analytics beforeSend={analyticsBeforeSend} />
      <SpeedInsights beforeSend={analyticsBeforeSend} />
    </>
  );
}
