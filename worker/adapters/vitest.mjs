// Runs Vitest for the serve input of the bored-ci worker: it starts Vitest and its Vite server once and runs each batch
// in the same process, so batches skip starting Node and Vitest, and reuse the modules that Vite already transformed.
// It reads each batch on standard input as a JSON array of tasks on a line and replies on file descriptor 3, first with
// ready, then for each batch with the tasks that failed and the seconds that the test files of each task took. A task is a test file or a directory of test
// files. Its arguments, such as --project or --testNamePattern, go to every batch.

import { createWriteStream } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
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
// On Windows, where file descriptor 3 does not reach the adapter, the worker takes the replies on a port instead.
const [host, port] = (process.env.BORED_CI_REPLIES ?? '').split(':');
const replies = port ? connect(Number(port), host) : createWriteStream(null, { fd: 3 });

// Vitest comes from the project, as npx vitest would run it.
const node = createRequire(join(process.cwd(), 'package.json')).resolve('vitest/node');
const { createVitest, parseCLI } = await import(pathToFileURL(node).href);
const { options } = parseCLI(['vitest', ...process.argv.slice(2)]);
const vitest = await createVitest({ ...options, watch: false, run: true });
await vitest.standalone();
// The test files of every project, which batches pick from by path.
const specifications = await vitest.globTestSpecifications();
// Vitest names modules with forward slashes, on Windows too.
const normal = (path) => path.replaceAll('\\', '/');
const within = (file, task) => file === task || file.startsWith(task + '/');
replies.write('ready\n');

// Batches run one at a time, in the order they arrive.
let queue = Promise.resolve();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  queue = queue.then(async () => {
    const tasks = JSON.parse(line);
    let failed = tasks;
    let seconds;
    try {
      const paths = tasks.map((task) => normal(resolve(task)));
      const batch = specifications.filter((spec) => paths.some((path) => within(normal(spec.moduleId), path)));
      const { testModules, unhandledErrors } = batch.length
        ? await vitest.runTestSpecifications(batch)
        : { testModules: [], unhandledErrors: [] };
      const ran = testModules.map((module) => ({
        file: normal(module.moduleId),
        ok: module.state() !== 'failed',
        ms: module.diagnostic().duration,
      }));
      // A task fails when any of its test files failed, or when it holds none, such as a file that does not exist.
      failed = tasks.filter((_, i) => {
        const files = ran.filter(({ file }) => within(file, paths[i]));
        return files.length === 0 || files.some(({ ok }) => !ok);
      });
      // Errors outside test files fail the whole batch.
      if (unhandledErrors.length > 0) failed = tasks;
      // How long the test files of each task took to run, in seconds.
      seconds = Object.fromEntries(
        tasks.map((task, i) => {
          const ms = ran.filter(({ file }) => within(file, paths[i])).reduce((sum, { ms }) => sum + ms, 0);
          return [task, Math.round(ms) / 1000];
        }),
      );
    } catch (error) {
      console.error(error);
    }
    replies.write(`${JSON.stringify(seconds ? { failed, seconds } : failed)}\n`);
  });
});
lines.on('close', () => queue.then(() => vitest.close()).finally(() => replies.end(() => process.exit(0))));
