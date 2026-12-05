// Bundles each action with its dependencies into one ES module, which the action runs without installing anything.
import { build } from 'esbuild';
import { defineRunners } from './src/runner-files.ts';

// The test runners in the runners directory, which src/runners.ts reads as BORED_CI_RUNNERS.
const define = defineRunners();

// The index entry is the action at the root of the repository, and the cli entry is the bored-ci command that the npm
// package runs.
for (const action of ['index', 'coordinator', 'worker', 'cli']) {
  await build({
    entryPoints: [`src/main/${action}.ts`],
    outfile: action === 'index' ? 'dist/index.mjs' : `${action}/dist/index.mjs`,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    define,
    // Lets bundled CommonJS dependencies require Node's built-in modules.
    banner: {
      js: `${action === 'cli' ? '#!/usr/bin/env node\n' : ''}import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
    legalComments: 'none',
    logLevel: 'warning',
  });
}
