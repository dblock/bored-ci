import { defineConfig } from 'vitest/config';
import { defineRunners } from './src/runner-files.ts';

export default defineConfig({
  // The test runners in the runners directory, which src/runners.ts reads as BORED_CI_RUNNERS, as the build defines it.
  define: defineRunners(),
  test: {
    testTimeout: 20_000,
    setupFiles: ['test/helpers/setup.ts'],
    // The adapter tests need the test runners that they adapt rather than Valkey, so they run on their own, in the
    // Adapters workflow, with npm run test:adapters.
    projects: [
      { extends: true, test: { name: 'unit', include: ['test/**/*.test.ts'], exclude: ['test/adapters/**'] } },
      { extends: true, test: { name: 'adapters', include: ['test/adapters/**/*.test.ts'] } },
    ],
    coverage: {
      include: ['src/**/*.ts'],
      reporter: ['text', 'lcov'],
    },
  },
});
