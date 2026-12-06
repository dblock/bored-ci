import { execFile, execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { captureTasks } from '../../src/commands.js';
import { findRunner } from '../../src/runners.js';
import { Server } from '../../src/serve.js';

// The tests of the Ruby adapters run with the gems of BUNDLE_GEMFILE, which the Adapters workflow sets for each, or
// else with the demo's gems.
export const rubyEnv = { ...process.env, BUNDLE_GEMFILE: process.env.BUNDLE_GEMFILE || resolve('demo/Gemfile') };

// The list commands are bash for the coordinator, which runs on Linux; they do not run on Windows.
export const WINDOWS = process.platform === 'win32';

// Whether Ruby can load a library with those gems; locally the Ruby adapter tests need bundle install in demo, and they
// skip without it, but not in CI, where a missing gem fails them.
export function hasGem(library: string): boolean {
  try {
    execFileSync('bundle', ['exec', 'ruby', '-e', `require "${library}"`], { env: rubyEnv, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function adapter(file: string): string {
  return resolve('worker/adapters', file);
}

// A server for a command in a copy of a fixture project, with the copy, the lines it logs and how many times the fixture's
// helper loaded, which it counts in a loads file. The command replies where the worker's platform has it reply, unless
// told where.
export async function serveFixture(
  fixture: string,
  command: string,
  env: NodeJS.ProcessEnv,
  replies?: 'descriptor' | 'socket',
) {
  const dir = await mkdtemp(join(tmpdir(), `bored-ci-${fixture}-`));
  await cp(resolve('test/fixtures', fixture), dir, { recursive: true });
  const lines: string[] = [];
  const server = new Server(command, { cwd: dir, env, log: (line) => lines.push(line), replies });
  return { server, lines, dir, loads: async () => Number(await readFile(join(dir, 'loads'), 'utf8')) };
}

// Whether a command of a test runner is on the PATH.
export function hasCommand(command: string, args = ['--version']): boolean {
  try {
    execFileSync(command, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export interface RunnerProject {
  // Whether the test runner is installed; without it the tests skip, but not in CI, where they fail.
  available: boolean;
  // The fixture project in test/fixtures, which the tests copy unless they run in place.
  fixture: string;
  // Runs in the fixture itself, for a runner that the fixture resolves from the repository's node_modules.
  inPlace?: boolean;
  // Files to leave out of the copy, such as one that does not load.
  remove?: string[];
  env?: NodeJS.ProcessEnv;
  // The tasks that each list strategy of the runner prints, for every strategy that it has.
  list: Record<string, string[]>;
  // The single tests that the split command prints for some files, for a runner that has one.
  split?: { files: string[]; tests: string[] };
  // Tasks that the run command passes, and tasks that it fails.
  passes: string[];
  fails: string[];
}

// Tests the list commands and the run command of a runner in runners with the real test runner, in a fixture project.
// Every runner needs these tests and a job that runs them in an adapters workflow, which a test in test/init.test.ts
// checks.
export function describeRunner(id: string, project: RunnerProject): void {
  describe.skipIf(!process.env.CI && !project.available)(`the ${id} runner`, () => {
    const runner = findRunner(id);
    const env = project.env ?? process.env;
    let copy: Promise<string> | undefined;
    const cwd = (): Promise<string> =>
      (copy ??= (async () => {
        if (project.inPlace) return resolve('test/fixtures', project.fixture);
        const dir = await mkdtemp(join(tmpdir(), `bored-ci-${id}-runner-`));
        await cp(resolve('test/fixtures', project.fixture), dir, { recursive: true });
        for (const file of project.remove ?? []) await rm(join(dir, file));
        return dir;
      })());

    it.skipIf(WINDOWS)(
      'lists the tasks of a project with every strategy',
      async () => {
        expect(Object.keys(project.list).sort()).toEqual(Object.keys(runner.list).sort());
        for (const [strategy, tasks] of Object.entries(project.list)) {
          const { stdout } = await promisify(execFile)('bash', ['-eo', 'pipefail', '-c', runner.list[strategy]!], {
            cwd: await cwd(),
            env,
          });
          expect(stdout.split('\n').filter(Boolean), strategy).toEqual(tasks);
        }
        expect(project.split !== undefined, 'A runner with a split command needs split tests.').toBe(
          runner.split !== undefined,
        );
        if (runner.split !== undefined && project.split !== undefined) {
          const { stdout } = await promisify(execFile)(
            'bash',
            ['-eo', 'pipefail', '-c', runner.split, 'bored-ci', ...project.split.files],
            { cwd: await cwd(), env },
          );
          expect(stdout.split('\n').filter(Boolean), 'split').toEqual(project.split.tests);
        }
      },
      300_000,
    );

    it('runs a batch of tasks, and fails when one of them fails', async () => {
      const options = { cwd: await cwd(), env };
      const passed = await captureTasks(runner.run, project.passes, options);
      expect(passed.passed, passed.output).toBe(true);
      const failed = await captureTasks(runner.run, [...project.passes, ...project.fails], options);
      expect(failed.passed, failed.output).toBe(false);
    }, 300_000);
  });
}
