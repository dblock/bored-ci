import { expect, test } from 'vitest';
import { spin } from './spin.js';

test('cart takes about 2 seconds', () => {
  expect(spin(2000)).toBe(2000);
}, 32000);

// Throwaway change that starts the local worker demo.
// Another throwaway change.
// A third throwaway change.
// A fourth throwaway change.
// A fifth throwaway change.
