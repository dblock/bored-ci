import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Server } from '../../src/serve.js';
import { adapter, describeRunner } from './helpers.js';

const jest = adapter('jest.mjs');
// In place, so that the fixture resolves Jest from the repository's node_modules.
const cwd = resolve('test/fixtures/jest');

describe('the Jest adapter', () => {
  function server(args = '', replies?: 'socket') {
    const lines: string[] = [];
    return { server: new Server(`node '${jest}' ${args}`, { cwd, log: (line) => lines.push(line), replies }), lines };
  }

  it('runs every batch in one process and replies with the test files that failed', async () => {
    const { server: s, lines } = server();
    expect(await s.run(['pass.test.cjs', 'fail.test.cjs'])).toEqual(['fail.test.cjs']);
    expect(await s.run(['./fail.test.cjs'])).toEqual(['./fail.test.cjs']);
    expect(await s.run(['pass.test.cjs', 'nested/named.test.cjs'])).toEqual(['nested/named.test.cjs']);
    expect(await s.run([resolve(cwd, 'pass.test.cjs')])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(lines).toEqual([]);
  }, 60_000);

  it('fails a test file that does not load or does not exist', async () => {
    const { server: s } = server();
    expect(await s.run(['pass.test.cjs', 'broken.test.cjs'])).toEqual(['broken.test.cjs']);
    expect(await s.run(['pass.test.cjs', 'missing.test.cjs'])).toEqual(['missing.test.cjs']);
    expect(await s.run(['pass.test.cjs'])).toEqual([]);
    await s.stop();
  }, 60_000);

  it('passes its arguments to every batch', async () => {
    const { server: s } = server("--testNamePattern 'passes'");
    expect(await s.run(['fail.test.cjs', 'nested/named.test.cjs'])).toEqual([]);
    await s.stop();
  }, 60_000);

  it('replies with the seconds that the test files of each task took', async () => {
    const { server: s } = server();
    const { failed, seconds } = await s.runTimed(['slow.test.cjs', 'pass.test.cjs', 'fail.test.cjs']);
    expect(failed).toEqual(['fail.test.cjs']);
    expect(Object.keys(seconds!)).toEqual(['slow.test.cjs', 'pass.test.cjs', 'fail.test.cjs']);
    expect(seconds!['slow.test.cjs']).toBeGreaterThanOrEqual(0.3);
    expect(seconds!['pass.test.cjs']).toBeLessThan(0.3);
    expect(await s.runTimed(['missing.test.cjs'])).toEqual({
      failed: ['missing.test.cjs'],
      seconds: { 'missing.test.cjs': 0 },
    });
    await s.stop();
  }, 60_000);

  it('replies on the port that the worker gives it, as on Windows', async () => {
    const { server: s, lines } = server('', 'socket');
    expect(await s.run(['pass.test.cjs', 'fail.test.cjs'])).toEqual(['fail.test.cjs']);
    expect(await s.run(['pass.test.cjs'])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(lines).toEqual([]);
  }, 60_000);

  it('refuses to run without file descriptor 3', () => {
    expect(() =>
      execFileSync('node', [jest], { cwd, env: { ...process.env, BORED_CI_SERVE: '' }, stdio: 'pipe' }),
    ).toThrow(/Run this adapter with the serve input of the bored-ci worker/);
  });
});

describeRunner('jest', {
  available: true,
  fixture: 'jest',
  inPlace: true,
  list: { files: ['broken.test.cjs', 'fail.test.cjs', 'nested/named.test.cjs', 'pass.test.cjs', 'slow.test.cjs'] },
  passes: ['pass.test.cjs'],
  fails: ['fail.test.cjs'],
});
