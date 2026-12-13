import { expect, test } from '@playwright/test';

// Each report takes two seconds to load from the server, so this is one of the slow files of the suite.
for (let id = 1; id <= 25; id++) {
  test(`quarterly report ${id} settles with its rows`, async ({ page }) => {
    await page.goto(`/report/${id}`);
    await expect(page.getByRole('status')).toHaveText('Loading');
    await expect(page.getByRole('status')).toHaveText('Ready');
    await expect(page.locator('#rows tbody tr')).toHaveCount(4);
    await expect(page.locator('#rows tbody tr').first()).toContainText(String((id * 100) % 1000));
  });
}
