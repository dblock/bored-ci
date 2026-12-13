import { describeRunner } from './helpers.js';

// The fixture's tests use no browser, and in place it resolves Playwright from the repository's node_modules.
describeRunner('playwright', {
  available: true,
  fixture: 'playwright',
  inPlace: true,
  list: {
    files: ['fail.spec.mjs', 'nested/pass.spec.mjs', 'pass.spec.mjs', 'solo.spec.mjs'],
  },
  // The files are relative to the project, also for a file in a subdirectory.
  split: {
    files: ['fail.spec.mjs', 'nested'],
    tests: ['fail.spec.mjs:3', 'fail.spec.mjs:4', 'nested/pass.spec.mjs:3'],
  },
  passes: ['solo.spec.mjs', 'fail.spec.mjs:3'],
  fails: ['fail.spec.mjs:4'],
});
