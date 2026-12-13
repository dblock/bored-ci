import { defineConfig } from '@playwright/test';

export default defineConfig({
  testMatch: '**/*.spec.mjs',
  outputDir: 'test-results',
  // Failures leave nothing behind for the Markdown lint to read.
  preserveOutput: 'never',
  reporter: 'line',
});
