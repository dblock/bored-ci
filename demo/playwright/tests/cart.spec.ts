import { expect, test } from '@playwright/test';

test('starts empty', async ({ page }) => {
  await page.goto('/cart');
  await expect(page.locator('#lines li')).toHaveCount(0);
  await expect(page.locator('#total')).toHaveText('$0');
});

test('totals what was added', async ({ page }) => {
  await page.goto('/products');
  await page.getByRole('button', { name: 'Add Anvil' }).click();
  await page.getByRole('button', { name: 'Add Chisel' }).click();
  await page.goto('/cart');
  await expect(page.locator('#lines li')).toHaveCount(2);
  await expect(page.locator('#total')).toHaveText('$52');
});

test('clears the cart', async ({ page }) => {
  await page.goto('/products');
  await page.getByRole('button', { name: 'Add Drill' }).click();
  await page.goto('/cart');
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page.locator('#total')).toHaveText('$0');
});
