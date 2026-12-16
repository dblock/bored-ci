import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { capture, directory } from './helpers/cli.js';

// Fails task 7 every time and task 3 the first time, echoing the tasks of each batch otherwise.
const RUN = [
  'if grep -qx 7 <<< "$BORED_CI_TASKS"; then echo "7 broke" >&2; exit 1; fi',
  'if grep -qx 3 <<< "$BORED_CI_TASKS" && [ ! -e flaked ]; then touch flaked; echo "3 flaked"; exit 1; fi',
  'echo ran',
].join('; ');

async function run(args: string[], cwd?: string) {
  return capture(['run', ...args], cwd ?? (await directory()), process.env);
}

describe('run', () => {
  it('runs the tasks on local workers and reports the failures', async () => {
    const { code, out, err } = await run([
      '--list',
      'seq 10',
      '--run',
      RUN,
      '--workers',
      '3',
      '--batch',
      '2',
      '--retries',
      '1',
    ]);
    expect({ code, err }).toEqual({ code: 1, err: '' });
    expect(out).toMatch(/^Running 10 tasks on 3 workers with batch 2 and 1 retry.\n/);
    expect(out).toMatch(/^\[worker \d\] failed: 7\n7 broke\n/m);
    expect(out).toMatch(/^\[worker \d\] failed: 3 4\n3 flaked\n/m);
    expect(out).not.toContain('ran\n');
    expect(out).toContain('Ran 10 task(s) on 3 worker(s): 1 failed, 3 flaky.\n');
    expect(out).toMatch(/^ {2}worker 1 \(local\): \d+ task\(s\), \d failed in \d+s, (passed|failed).$/m);
    expect(out).toMatch(/Failed:\n {2}7\nFlaky:\n {2}3\n {2}4\n {2}8\nReproduce:\n/);
    // Each batch in which tasks failed runs again with the run command.
    expect(out).toMatch(/^ {2}worker \d \(local\):\n {4}# The batch:\n {4}bash -eo pipefail -c '.*' bored-ci 7( 8)?$/m);
  });

  it('runs without a container when the store is memory', async () => {
    const { code, out, err } = await run([
      '--list',
      'seq 10',
      '--run',
      RUN,
      '--workers',
      '3',
      '--batch',
      '2',
      '--retries',
      '1',
      '--store',
      'memory',
    ]);
    expect({ code, err }).toEqual({ code: 1, err: '' });
    expect(out).toContain('Ran 10 task(s) on 3 worker(s): 1 failed, 3 flaky.\n');
    expect(out).toMatch(/Failed:\n {2}7\nFlaky:\n {2}3\n {2}4\n {2}8\nReproduce:\n/);
  });

  it('stops taking tasks after --bail failures', async () => {
    const { code, out } = await run([
      '--list',
      'seq 10',
      '--run',
      RUN,
      '--workers',
      '1',
      '--batch',
      '1',
      '--bail',
      '1',
    ]);
    expect(code).toBe(1);
    expect(out).toMatch(/^\[worker 1\] failed: 3\n3 flaked\n/m);
    expect(out).not.toContain('passed: 4');
    expect(out).toMatch(/Stopped after 1 task\(s\) failed, so 7 task\(s\) did not run.\n$/);
  });

  it('passes and prints every batch with --verbose', async () => {
    const { code, out } = await run([
      '--list',
      'seq 2',
      '--run',
      'printf "ran %s" "$BORED_CI_TASKS"; :',
      '--workers',
      '1',
      '--verbose',
    ]);
    expect(code).toBe(0);
    expect(out).toBe(
      'Running 2 tasks on 1 worker with batch auto (up to 10) and 0 retries.\n' +
        '[worker 1] passed: 1\nran 1\n[worker 1] passed: 2\nran 2\n' +
        'Ran 2 task(s) on 1 worker(s): 0 failed, 0 flaky.\n  worker 1 (local): 2 task(s), 0 failed in 0s, passed.\n',
    );
  });

  it('runs batches in several processes of a worker, each told which one it is', async () => {
    const { code, out } = await run([
      '--list',
      'seq 8',
      '--run',
      'sleep 0.2; echo "process $BORED_CI_PROCESS of $BORED_CI_PROCESSES as <$TEST_ENV_NUMBER>"; :',
      '--workers',
      '1',
      '--processes',
      '2',
      '--batch',
      '1',
      '--verbose',
    ]);
    expect(code).toBe(0);
    expect(out).toContain('Running 8 tasks on 1 worker in 2 processes each with batch 1 and 0 retries.\n');
    expect(out).toContain('process 1 of 2 as <>\n');
    expect(out).toContain('process 2 of 2 as <2>\n');
    expect(out).toMatch(/worker 1 \(local\): 8 task\(s\) in 2 processes, 0 failed in \d+s, passed\./);
  });

  it('reads the commands, retries and store from the workflow', async () => {
    const cwd = await directory();
    await mkdir(join(cwd, '.github/workflows'), { recursive: true });
    await writeFile(
      join(cwd, '.github/workflows/ci.yml'),
      `jobs:
  coordinator:
    steps:
      - uses: dblock/bored-ci/coordinator@v0
        with:
          list: seq 10
          workers: 2
          retries: 1
          store: valkey:9.2
  worker:
    steps:
      - uses: dblock/bored-ci/worker@v0
        with:
          run: |
            ${RUN.replaceAll('; ', '\n            ')}
`,
    );
    const { code, out } = await run([], cwd);
    expect(code).toBe(1);
    expect(out).toMatch(/^Running 10 tasks on 2 workers with batch auto \(up to 10\) and 1 retry.\n/);
    expect(out).toContain('1 failed');
  });

  it('runs nothing without tasks', async () => {
    expect(await run(['--list', 'true', '--run', 'false'])).toEqual({
      code: 0,
      out: 'Listed 0 tasks with true.\n',
      err: '',
    });
  });

  it('explains what it cannot find', async () => {
    expect((await run(['--list', 'seq 1'])).err).toMatch(
      /^Found no bored-ci worker in .github\/workflows; pass --run with the run command.\n\nUsage: bored-ci run/,
    );
    const cwd = await directory();
    await mkdir(join(cwd, '.github/workflows'), { recursive: true });
    await writeFile(
      join(cwd, '.github/workflows/ci.yml'),
      'jobs:\n  coordinator:\n    steps:\n      - uses: ./coordinator\n        with:\n          list: seq 1\n',
    );
    expect((await run([], cwd)).err).toMatch(/^The bored-ci worker in .github\/workflows\/ci.yml has no run input;/);
  });

  it('rejects invalid options', async () => {
    const options = ['--list', 'seq 1', '--run', 'true'];
    expect((await run([...options, '--retries=-1'])).err).toMatch(/^--retries /);
    expect((await run([...options, '--bail=x'])).err).toMatch(/^--bail /);
    expect((await run([...options, '--store', 'redis'])).err).toMatch(
      /^--store must be a kind, kind:tag or kind=image/,
    );
  });
});
