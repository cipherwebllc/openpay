import { test, expect } from '@playwright/test';

// ガイド共通の目次 (components/guide/GuideFrame.tsx) と /guide ハブ。
// jsdom では見られない breakpoint の出し分け (PC = 左のサイドバー / スマホ = <details> のバー) と開閉をここで見る。
// 目次は PC 用とスマホ用の 2 つを DOM に置き、CSS で片方を display:none にしている。
// そのため「ガイド一覧」は文字ではなく nav の名前で探す (getByText だと隠れた方にも当たって strict 違反になる)。
// リンク名は関連ガイドの「導入前チェックリスト — …」等にも部分一致するので、nav の中に絞って exact にする。

test.describe('ガイドの目次と /guide ハブ', () => {
  test('PC: サイドバーの「ガイド一覧」に現在地が出て、別のガイドへ移ると現在地も移る', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'PC (lg 以上) 専用');
    await page.goto('/ja/guide/qr');
    const nav = page.getByRole('navigation', { name: 'ガイド一覧' });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: '決済QR', exact: true })).toHaveAttribute('aria-current', 'page');
    // PC ではスマホ用のバーを出さない
    await expect(page.locator('summary', { hasText: 'ガイド一覧' })).toBeHidden();

    await nav.getByRole('link', { name: 'API を売る', exact: true }).click();
    await expect(page).toHaveURL(/\/ja\/guide\/sell$/);
    const navAfter = page.getByRole('navigation', { name: 'ガイド一覧' });
    await expect(navAfter.getByRole('link', { name: 'API を売る', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(navAfter.getByRole('link', { name: '決済QR', exact: true })).not.toHaveAttribute('aria-current', 'page');
  });

  test('スマホ: 「ガイド一覧」のバーを押すと目次が開き、ガイドへ移れる', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile-safari', 'mobile viewport 専用');
    await page.goto('/ja/guide/qr');
    const summary = page.locator('summary', { hasText: 'ガイド一覧' });
    await expect(summary).toBeVisible();
    await expect(summary).toContainText('決済QR');
    const nav = page.getByRole('navigation', { name: 'ガイド一覧' });
    const link = nav.getByRole('link', { name: '導入前チェックリスト', exact: true });
    await expect(link).toBeHidden();

    await summary.click();
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(/\/ja\/guide\/start$/);
  });

  test('/ja/guide/shop の「JPYC 払いで割引する」から /ja/guide/qr の節へ飛び、見出しが画面に入る', async ({ page }) => {
    await page.goto('/ja/guide/shop');
    await page.getByRole('main').getByRole('link', { name: /^JPYC 払いで割引する/ }).click();
    await expect(page).toHaveURL(/\/ja\/guide\/qr#jpyc-discount$/);
    const heading = page.getByRole('heading', { level: 2, name: 'JPYC 払いで割引する' });
    await expect(heading).toBeInViewport();
    await expect(page.getByRole('link', { name: 'JPYC 社の発表 (2026 年 10 月 9 日・PR TIMES)' })).toHaveAttribute(
      'href',
      'https://prtimes.jp/main/html/rd/p/000000332.000054018.html',
    );
  });

  test('/ja/guide: 見出しと、main の中にガイドへのリンク (5 グループのパネルに 14 本・重複なし)', async ({ page }) => {
    await page.goto('/ja/guide');
    await expect(page.getByRole('heading', { level: 1, name: 'OpenPay でできること' })).toBeVisible();
    // h1 はページの題の 1 つだけ (ヘッダーのロゴは見出しにしない・AppShell pageHasH1)。
    await expect(page.locator('h1')).toHaveCount(1);
    // 「はじめての方へ」はお店向けのパネルの番号 (1・2) で示し、別の箱で二重に並べない。
    await expect(page.getByRole('main').locator('a[href^="/ja/guide/"]')).toHaveCount(14);
  });
});
