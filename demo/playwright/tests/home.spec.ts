import { expect, test } from '@playwright/test';

test('shows the welcome heading', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome to the shop' })).toBeVisible();
  await expect(page).toHaveTitle('Home | Shop');
});

test('has a footer', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('footer')).toHaveText('Shop demo.');
});
