import { expect, test } from '@playwright/test';

test('tells the story of the shop', async ({ page }) => {
  await page.goto('/about');
  await expect(page.getByRole('heading', { name: 'About us' })).toBeVisible();
  await expect(page.getByText('since 1923')).toBeVisible();
});

test('has its own title', async ({ page }) => {
  await page.goto('/about');
  await expect(page).toHaveTitle('About | Shop');
});
