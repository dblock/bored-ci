// Prints the test files that Playwright lists, as the list command of the Playwright runner does, one per line and
// relative to this directory: `playwright test --list --reporter=json | node list.mjs`.
import { join, relative, sep } from 'node:path';

let json = '';
process.stdin
  .on('data', (chunk) => (json += chunk))
  .on('end', () => {
    const { config, suites } = JSON.parse(json);
    const files = new Set();
    const walk = (suite) => {
      for (const { file } of suite.specs ?? []) {
        files.add(relative(process.cwd(), join(config.rootDir, file)).split(sep).join('/'));
      }
      (suite.suites ?? []).forEach(walk);
    };
    suites.forEach(walk);
    for (const file of [...files].sort()) console.log(file);
  });
