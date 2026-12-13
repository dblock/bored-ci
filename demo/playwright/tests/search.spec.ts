import { expect, test } from '@playwright/test';

// A search takes half a second to answer.
const QUERIES: Array<[string, string[]]> = [
  ['', ['Anvil', 'Bellows', 'Chisel', 'Drill', 'Easel']],
  ['an', ['Anvil']],
  ['l', ['Anvil', 'Bellows', 'Chisel', 'Drill', 'Easel']],
  ['dr', ['Drill']],
  ['ea', ['Easel']],
  ['zz', []],
  ['CHI', ['Chisel']],
  ['bell', ['Bellows']],
];

for (const [query, names] of QUERIES) {
  test(`search for "${query}" finds ${names.length} product(s)`, async ({ page }) => {
    await page.goto('/search');
    await page.getByLabel('Query').fill(query);
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(page.getByRole('status')).toHaveText('Searching');
    await expect(page.getByRole('status')).toHaveText(`${names.length} result(s)`);
    await expect(page.locator('#results li')).toHaveText(names);
  });
}
