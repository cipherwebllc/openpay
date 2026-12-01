import { test, expect } from '@playwright/test';

// サイト全体の Referrer-Policy (next.config.mjs の strict-origin) を実際のブラウザで確かめる。
// /pay と /checkout のクエリには受け取り先・金額・メモ・商品名が入る。同じサイト宛ての通信 (Vercel Analytics の
// /_vercel/insights など) の Referer にそのクエリが載らず、origin だけになること (2026-12-02・lib/analyticsUrl.ts)。
// Vercel の計測の script は自動化したブラウザでは送らないので、ページから同じサイトへ 1 回 fetch して Referer を見る。

const PROBE = '/__referer-probe';

test('クエリ付きの /ja/pay から同じサイトへ送る Referer は origin だけ', async ({ page, baseURL }) => {
  let referer: string | undefined | null;
  await page.route(`**${PROBE}`, async (route) => {
    referer = await route.request().headerValue('referer');
    await route.fulfill({ status: 204, body: '' });
  });
  await page.goto(
    '/ja/pay?to=0x0000000000000000000000000000000000000001&token=jpyc&chain=polygon&amount=1&memo=REFERER_PROBE&pname=PROBE_ITEM',
  );
  await page.evaluate(async (path) => {
    await fetch(path);
  }, PROBE);
  expect(referer).toBe(`${new URL(baseURL ?? 'http://localhost:3000').origin}/`);
});
