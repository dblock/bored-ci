import { expect, test } from '@playwright/test';

test('rejects an invalid email', async ({ page }) => {
  await page.goto('/contact');
  await page.getByLabel('Email').fill('nobody');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('alert')).toHaveText('Enter a valid email.');
});

test('rejects an empty message', async ({ page }) => {
  await page.goto('/contact');
  await page.getByLabel('Email').fill('a@example.com');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('alert')).toHaveText('Enter a message.');
});

test('sends a valid message', async ({ page }) => {
  await page.goto('/contact');
  await page.getByLabel('Email').fill('a@example.com');
  await page.getByLabel('Message').fill('Hello.');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('status')).toHaveText('Thanks, we will write to a@example.com.');
  await expect(page.getByRole('alert')).toHaveText('');
});
