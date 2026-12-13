import { expect, test } from '@playwright/test';

// A medium file: ten reports of two seconds each.
for (let id = 51; id <= 60; id++) {
  test(`dashboard tile ${id} shows its report`, async ({ page }) => {
    await page.goto(`/report/${id}`);
    await expect(page.getByRole('status')).toHaveText('Ready');
    await expect(page.locator('#rows tbody tr').nth(1)).toContainText(String((id * 100 + 7) % 1000));
  });
}
