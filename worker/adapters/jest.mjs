// Runs Jest for the serve input of the bored-ci worker: it starts Jest once and runs each batch with runCLI in the same
// process, so batches skip starting Node and Jest. It reads each batch on standard input as a JSON array of tasks on a
// line and replies on file descriptor 3, first with ready, then for each batch with the tasks that failed and the
// seconds that the test files of each task took. A task is a test file, run by path. Its arguments, such as --ci or --runInBand, go to every batch.

import { createWriteStream, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';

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

// Jest comes from the project, as npx jest would run it.
const jest = createRequire(join(process.cwd(), 'package.json'))('jest');
const options = await jest.buildArgv(process.argv.slice(2));
replies.write('ready\n');
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

// Batches run one at a time, in the order they arrive.
let queue = Promise.resolve();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  queue = queue.then(async () => {
    const tasks = JSON.parse(line);
    let failed = tasks;
    let seconds;
    try {
      const { results } = await jest.runCLI(
        { ...options, _: tasks, runTestsByPath: true, watch: false, watchAll: false, forceExit: false },
        [process.cwd()],
      );
      const broken = new Set(
        results.testResults
          .filter((file) => file.numFailingTests > 0 || file.testExecError || file.failureMessage)
          .map((file) => real(file.testFilePath)),
      );
      failed = tasks.filter((task) => broken.has(real(task)));
      // How long the test files of each task took to run, in seconds.
      seconds = Object.fromEntries(
        tasks.map((task) => {
          const files = results.testResults.filter((file) => real(file.testFilePath) === real(task));
          const ms = files.reduce((sum, file) => sum + (file.perfStats.end - file.perfStats.start), 0);
          return [task, Math.round(ms) / 1000];
        }),
      );
      // Errors outside test files, such as a missing file or a failing global setup, fail the whole batch.
      if (!results.success && failed.length === 0) failed = tasks;
    } catch (error) {
      console.error(error);
    }
    replies.write(`${JSON.stringify(seconds ? { failed, seconds } : failed)}\n`);
  });
});
lines.on('close', () => queue.then(() => replies.end(() => process.exit(0))));
