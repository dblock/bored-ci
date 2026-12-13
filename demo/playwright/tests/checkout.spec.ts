import { expect, test } from '@playwright/test';

// A payment takes one second to go through.
test.describe('checkout', () => {
  for (const [product, total] of [
    ['Anvil', '$40'],
    ['Bellows', '$25'],
    ['Chisel', '$12'],
    ['Drill', '$60'],
    ['Easel', '$35'],
  ]) {
    test(`pays for ${product}`, async ({ page }) => {
      await page.goto('/products');
      await page.getByRole('button', { name: `Add ${product}` }).click();
      await page.goto('/cart');
      await expect(page.locator('#total')).toHaveText(total!);
      await page.getByRole('button', { name: 'Pay' }).click();
      await expect(page.locator('#status')).toHaveText('Processing payment');
      await expect(page.locator('#status')).toHaveText('Paid, receipt R-1001');
      await expect(page.locator('#total')).toHaveText('$0');
    });
  }
});
