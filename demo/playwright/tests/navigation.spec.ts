import { expect, test } from '@playwright/test';

for (const name of ['products', 'cart', 'search', 'contact', 'about', 'faq', 'settings']) {
  test(`links to ${name} from the home page`, async ({ page }) => {
    await page.goto('/');
    await page.getByRole('navigation').getByRole('link', { name, exact: true }).click();
    await expect(page).toHaveURL(`/${name}`);
  });
}

test('answers an unknown page with not found', async ({ page }) => {
  const response = await page.goto('/nowhere');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
});
