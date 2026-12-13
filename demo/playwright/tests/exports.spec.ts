import { expect, test } from '@playwright/test';

// A medium file: twelve reports of two seconds each, checked by their months.
for (let id = 61; id <= 72; id++) {
  test(`export ${id} lists its months`, async ({ page }) => {
    await page.goto(`/report/${id}`);
    await expect(page.getByRole('status')).toHaveText('Ready');
    await expect(page.locator('#rows tbody td:first-child')).toHaveText(['Jan', 'Feb', 'Mar', 'Apr']);
  });
}
