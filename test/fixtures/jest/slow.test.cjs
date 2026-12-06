const { expect, test } = require('@jest/globals');

test('sleeps', async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(1).toBe(1);
});
