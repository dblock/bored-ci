// Runs Vitest for the serve input of the bored-ci worker: it starts Vitest and its Vite server once and runs each batch
// in the same process, so batches skip starting Node and Vitest, and reuse the modules that Vite already transformed.
// It reads each batch on standard input as a JSON array of tasks on a line and replies on file descriptor 3, first with
// ready, then with a JSON array of the tasks that failed in each batch. A task is a test file or a directory of test
// files. Its arguments, such as --project or --testNamePattern, go to every batch.

import { createWriteStream } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

// Without the worker, file descriptor 3 may be a pipe that Node keeps for itself, so the adapter checks for the
// BORED_CI_SERVE variable that the worker sets rather than for the file descriptor.
if (process.env.BORED_CI_SERVE !== '1') {
  console.error(
    'Run this adapter with the serve input of the bored-ci worker, which reads its replies on file descriptor 3.',
  );
  process.exit(1);
}
const replies = createWriteStream(null, { fd: 3 });

// Vitest comes from the project, as npx vitest would run it.
const node = createRequire(join(process.cwd(), 'package.json')).resolve('vitest/node');
const { createVitest, parseCLI } = await import(pathToFileURL(node).href);
const { options } = parseCLI(['vitest', ...process.argv.slice(2)]);
const vitest = await createVitest({ ...options, watch: false, run: true });
await vitest.standalone();
// The test files of every project, which batches pick from by path.
const specifications = await vitest.globTestSpecifications();
const within = (file, task) => file === task || file.startsWith(task + sep);
replies.write('ready\n');

// Batches run one at a time, in the order they arrive.
let queue = Promise.resolve();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  queue = queue.then(async () => {
    const tasks = JSON.parse(line);
    let failed = tasks;
    try {
      const paths = tasks.map((task) => resolve(task));
      const batch = specifications.filter((spec) => paths.some((path) => within(spec.moduleId, path)));
      const { testModules, unhandledErrors } = batch.length
        ? await vitest.runTestSpecifications(batch)
        : { testModules: [], unhandledErrors: [] };
      const ran = testModules.map((module) => ({ file: module.moduleId, ok: module.state() !== 'failed' }));
      // A task fails when any of its test files failed, or when it holds none, such as a file that does not exist.
      failed = tasks.filter((_, i) => {
        const files = ran.filter(({ file }) => within(file, paths[i]));
        return files.length === 0 || files.some(({ ok }) => !ok);
      });
      // Errors outside test files fail the whole batch.
      if (unhandledErrors.length > 0) failed = tasks;
    } catch (error) {
      console.error(error);
    }
    replies.write(`${JSON.stringify(failed)}\n`);
  });
});
lines.on('close', () => queue.then(() => vitest.close()).finally(() => replies.end(() => process.exit(0))));
