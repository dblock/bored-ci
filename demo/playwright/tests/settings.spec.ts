import { expect, test } from '@playwright/test';

test('remembers dark mode after a reload', async ({ page }) => {
  await page.goto('/settings');
  await page.getByLabel('Dark mode').check();
  await page.reload();
  await expect(page.getByLabel('Dark mode')).toBeChecked();
});

test('starts with the newsletter off', async ({ page }) => {
  await page.goto('/settings');
  await expect(page.getByLabel('Newsletter')).not.toBeChecked();
});
