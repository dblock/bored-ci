import { expect, test } from '@playwright/test';

// The second slow file of the suite, with reports that load as slowly as the quarterly ones.
for (let id = 26; id <= 50; id++) {
  test(`annual report ${id} settles with its rows`, async ({ page }) => {
    await page.goto(`/report/${id}`);
    await expect(page.getByRole('status')).toHaveText('Ready');
    const rows = page.locator('#rows tbody tr');
    await expect(rows).toHaveCount(4);
    await expect(rows.last()).toContainText(String((id * 100 + 21) % 1000));
    await expect(page.getByRole('heading', { name: `Report ${id}` })).toBeVisible();
  });
}
