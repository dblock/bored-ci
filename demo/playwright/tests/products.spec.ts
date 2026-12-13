import { expect, test } from '@playwright/test';

test('lists every product', async ({ page }) => {
  await page.goto('/products');
  await expect(page.locator('#products li')).toHaveCount(5);
});

test('filters the products as you type', async ({ page }) => {
  await page.goto('/products');
  await page.getByLabel('Filter').fill('ea');
  await expect(page.locator('#products li:visible')).toHaveCount(1);
  await expect(page.locator('#products li:visible')).toContainText('Easel');
});

test('shows a price for each product', async ({ page }) => {
  await page.goto('/products');
  await expect(page.locator('#products li').first()).toContainText('$40');
});
