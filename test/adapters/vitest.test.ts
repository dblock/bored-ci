import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Server } from '../../src/serve.js';
import { adapter, describeRunner } from './helpers.js';

const vitest = adapter('vitest.mjs');
// In place, so that the fixture resolves Vitest from the repository's node_modules.
const cwd = resolve('test/fixtures/vitest');

describe('the Vitest adapter', () => {
  function server(args = '', replies?: 'socket') {
    const lines: string[] = [];
    return { server: new Server(`node '${vitest}' ${args}`, { cwd, log: (line) => lines.push(line), replies }), lines };
  }

  it('runs every batch in one process and replies with the test files that failed', async () => {
    const { server: s, lines } = server();
    expect(await s.run(['pass.test.mjs', 'fail.test.mjs'])).toEqual(['fail.test.mjs']);
    expect(await s.run(['./fail.test.mjs'])).toEqual(['./fail.test.mjs']);
    expect(await s.run(['pass.test.mjs', 'nested/pass.test.mjs'])).toEqual(['nested/pass.test.mjs']);
    expect(await s.run(['nested'])).toEqual(['nested']);
    expect(await s.run([resolve(cwd, 'pass.test.mjs')])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(lines).toEqual([]);
  }, 60_000);

  it('fails a test file that does not load or does not exist', async () => {
    const { server: s } = server();
    expect(await s.run(['pass.test.mjs', 'broken.test.mjs'])).toEqual(['broken.test.mjs']);
    expect(await s.run(['pass.test.mjs', 'missing.test.mjs'])).toEqual(['missing.test.mjs']);
    expect(await s.run(['pass.test.mjs'])).toEqual([]);
    await s.stop();
  }, 60_000);

  it('runs the tests of a file at a line, and fails each task at a line with its tests', async () => {
    const { server: s } = server();
    expect(await s.run(['fail.test.mjs:3', 'nested/pass.test.mjs:3'])).toEqual([]);
    expect(await s.run(['fail.test.mjs:3', 'fail.test.mjs:4', 'pass.test.mjs'])).toEqual(['fail.test.mjs:4']);
    // A line without a test, a file that does not load, and a whole file with one of its lines.
    expect(await s.run(['fail.test.mjs:1', 'broken.test.mjs:1', 'nested/pass.test.mjs:3'])).toEqual([
      'fail.test.mjs:1',
      'broken.test.mjs:1',
    ]);
    expect(await s.run(['fail.test.mjs', 'fail.test.mjs:3'])).toEqual(['fail.test.mjs']);
    const { failed, seconds } = await s.runTimed(['slow.test.mjs:3', 'fail.test.mjs:4']);
    expect(failed).toEqual(['fail.test.mjs:4']);
    expect(seconds!['slow.test.mjs:3']).toBeGreaterThanOrEqual(0.3);
    expect(seconds!['fail.test.mjs:4']).toBeLessThan(0.3);
    await s.stop();
  }, 60_000);

  it('passes its arguments to every batch', async () => {
    const { server: s } = server("--testNamePattern 'passes$'");
    expect(await s.run(['fail.test.mjs', 'nested'])).toEqual([]);
    await s.stop();
  }, 60_000);

  it('replies with the seconds that the test files of each task took', async () => {
    const { server: s } = server();
    const { failed, seconds } = await s.runTimed(['slow.test.mjs', 'nested', 'fail.test.mjs']);
    expect(failed).toEqual(['nested', 'fail.test.mjs']);
    expect(Object.keys(seconds!)).toEqual(['slow.test.mjs', 'nested', 'fail.test.mjs']);
    expect(seconds!['slow.test.mjs']).toBeGreaterThanOrEqual(0.3);
    expect(seconds!['nested']).toBeLessThan(0.3);
    await s.stop();
  }, 60_000);

  it('replies on the port that the worker gives it, as on Windows', async () => {
    const { server: s, lines } = server('', 'socket');
    expect(await s.run(['pass.test.mjs', 'fail.test.mjs'])).toEqual(['fail.test.mjs']);
    expect(await s.run(['pass.test.mjs'])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(lines).toEqual([]);
  }, 60_000);

  it('refuses to run without file descriptor 3', () => {
    expect(() =>
      execFileSync('node', [vitest], { cwd, env: { ...process.env, BORED_CI_SERVE: '' }, stdio: 'pipe' }),
    ).toThrow(/Run this adapter with the serve input of the bored-ci worker/);
  });
});

describeRunner('vitest', {
  available: true,
  fixture: 'vitest',
  inPlace: true,
  // vitest run takes each task as a filter, which pass.test.mjs would also match in nested.
  list: {
    files: [
      'broken.test.mjs',
      'fail.test.mjs',
      'nested/pass.test.mjs',
      'pass.test.mjs',
      'slow.test.mjs',
      'solo.test.mjs',
    ],
  },
  // The split command reads the tests of the files that vitest list matches, in nested too.
  split: {
    files: ['fail.test.mjs'],
    tests: ['fail.test.mjs:3', 'fail.test.mjs:4'],
  },
  passes: ['solo.test.mjs', 'fail.test.mjs:3'],
  fails: ['fail.test.mjs:4'],
});
