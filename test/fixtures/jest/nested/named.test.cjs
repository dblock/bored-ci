const { expect, test } = require('@jest/globals');

test('passes', () => expect(1).toBe(1));
test('fails unless filtered', () => expect(1).toBe(2));
