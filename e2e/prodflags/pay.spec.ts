import { test, expect, TO, RECOVER_RECIPIENT, row, expectConnectAction } from './fixtures';

test.describe('/pay — production JPYC relay/recover', () => {
  for (const { amount, fee, merchant } of [
    { amount: '100', fee: '2', merchant: '98' },
    { amount: '1000', fee: '10', merchant: '990' },
  ]) {
    test(`${amount} JPYC: merchant bears max(2 JPYC, 1%)`, async ({ page, network }) => {
      // Old customer-pays URLs must still use the production merchant-borne schedule.
      await page.goto(`/en/pay?to=${TO}&token=jpyc&chain=polygon&amount=${amount}&gas=customer`);
      await expect(page.locator('main').getByText('OpenPay Payment', { exact: true })).toBeVisible();
      await expect(page.getByText('Polygon Amoy', { exact: true })).toBeVisible();
      await expect(row(page, 'Merchant receives')).toHaveText(`${merchant} JPYC`);
      await expect(row(page, 'Estimated network fee (merchant pays)')).toHaveText(`${fee} JPYC`);
      await expect(row(page, 'You pay')).toHaveText(`${amount} JPYC`);
      await expect(page.getByText(RECOVER_RECIPIENT, { exact: true })).toBeVisible();
      await expect.poll(() => network.relayHealthRequests).toBeGreaterThan(0);
      await expectConnectAction(page);
    });
  }
});

test('/pay without an amount: typing is not interrupted while the signing note is still loading', async ({ page }) => {
  // The note mounts only once an amount exists. Keep its chunk pending while typing: it must not hide the form.
  await page.route('**/_next/static/chunks/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await route.fallback();
  });
  await page.goto(`/en/pay?to=${TO}&token=jpyc&chain=polygon`);
  const amount = page.getByPlaceholder('1000');
  await amount.click();
  await page.keyboard.type('1234', { delay: 80 });
  await expect(amount).toHaveValue('1234');
  await expect(amount).toBeFocused();
  await expect(page.getByText(RECOVER_RECIPIENT, { exact: true })).toBeVisible();
});
