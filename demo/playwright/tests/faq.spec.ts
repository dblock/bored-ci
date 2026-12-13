import { expect, test } from '@playwright/test';

test('opens the shipping answer', async ({ page }) => {
  await page.goto('/faq');
  await expect(page.getByText('We ship in two days.')).toBeHidden();
  await page.getByText('Shipping').click();
  await expect(page.getByText('We ship in two days.')).toBeVisible();
});

test('opens the returns answer', async ({ page }) => {
  await page.goto('/faq');
  await page.getByText('Returns', { exact: true }).click();
  await expect(page.getByText('Returns take 30 days.')).toBeVisible();
});
