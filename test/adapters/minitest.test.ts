import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { command } from '../../src/reproduce.js';
import { findRunner } from '../../src/runners.js';
import { adapter, describeRunner, hasGem, rubyEnv as env, serveFixture, WINDOWS } from './helpers.js';

const minitest = adapter('minitest.rb');

describe.skipIf(!process.env.CI && !hasGem('minitest'))('the Minitest adapter', () => {
  const server = (args = '', replies?: 'socket') =>
    serveFixture('minitest', `bundle exec ruby '${minitest}' ${args}`, env, replies);

  it('runs every batch in one process and replies with the test files that failed', async () => {
    const { server: s, lines, loads } = await server();
    expect(await s.run(['test/pass_test.rb', 'test/fail_test.rb'])).toEqual(['test/fail_test.rb']);
    expect(await s.run(['test/fail_test.rb'])).toEqual(['test/fail_test.rb']);
    expect(await s.run(['test/pass_test.rb', 'test/nested'])).toEqual(['test/nested']);
    expect(await s.run(['./test/pass_test.rb'])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(await loads()).toBe(1);
    expect(lines).toEqual([]);
  }, 60_000);

  it('runs after_run hooks once, when the worker is done, and exits with an error when one fails', async () => {
    const { server: s, dir } = await server();
    const after = join(dir, 'after');
    expect(await s.run(['test/pass_test.rb'])).toEqual([]);
    expect(await s.run(['test/pass_test.rb'])).toEqual([]);
    expect(existsSync(after)).toBe(false);
    expect(await s.stop()).toBe(0);
    // Ruby ends the line as its platform does.
    expect(readFileSync(after, 'utf8').trim()).toBe('after');
    const failing = await server();
    writeFileSync(join(failing.dir, 'fail-after'), '');
    expect(await failing.server.run(['test/pass_test.rb'])).toEqual([]);
    expect(await failing.server.stop()).toBe(1);
  }, 60_000);

  // Minitest 6 loads no plugin that the project does not ask for, and its sprint plugin adds to the load path.
  it('loads only the plugins that Minitest loads', async () => {
    const { server: s, dir } = await server();
    expect(await s.run(['test/pass_test.rb'])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(readFileSync(join(dir, 'plugins'), 'utf8').split(' ')).not.toContain('sprint');
  }, 60_000);

  it('runs single tests of a file and replies with those that failed', async () => {
    const { server: s, loads } = await server();
    expect(await s.run(['test/fail_test.rb:test_passes', 'test/pass_test.rb:test_passes'])).toEqual([]);
    expect(await s.run(['test/fail_test.rb:test_fails', 'test/fail_test.rb:test_passes'])).toEqual([
      'test/fail_test.rb:test_fails',
    ]);
    expect(await s.run(['test/fail_test.rb:test_passes', 'test/fail_test.rb'])).toEqual(['test/fail_test.rb']);
    expect(await s.run(['test/pass_test.rb:test_missing', 'test/broken_test.rb:test_passes'])).toEqual([
      'test/pass_test.rb:test_missing',
      'test/broken_test.rb:test_passes',
    ]);
    expect(await s.run(['test/pass_test.rb'])).toEqual([]);
    await s.stop();
    expect(await loads()).toBe(1);
  }, 60_000);

  it('fails only a test file that does not load, every time it runs', async () => {
    const { server: s } = await server();
    expect(await s.run(['test/pass_test.rb', 'test/broken_test.rb'])).toEqual(['test/broken_test.rb']);
    expect(await s.run(['test/broken_test.rb'])).toEqual(['test/broken_test.rb']);
    expect(await s.run(['test/pass_test.rb'])).toEqual([]);
    await s.stop();
  }, 60_000);

  // Bash on Windows turns an argument that starts with a slash, such as this pattern, into a path.
  it.skipIf(WINDOWS)(
    'passes its arguments to every batch',
    async () => {
      const { server: s } = await server("--name '/passes/'");
      expect(await s.run(['test/fail_test.rb', 'test/nested'])).toEqual([]);
      await s.stop();
    },
    60_000,
  );

  it('runs what RUBYOPT requires before the tests load, with the encoding that it sets', async () => {
    const { server: s, dir } = await serveFixture('minitest', `bundle exec ruby '${minitest}'`, {
      ...env,
      RUBYOPT: '-E US-ASCII -r./test/setup.rb',
    });
    writeFileSync(join(dir, 'test/setup.rb'), 'SETUP_BEFORE_MINITEST = !defined?(Minitest::Test)\n');
    writeFileSync(
      join(dir, 'test/setup_test.rb'),
      [
        "require 'test_helper'",
        'class SetupTest < Minitest::Test',
        '  def test_runs_first = assert(SETUP_BEFORE_MINITEST)',
        '  def test_sets_the_encoding = assert_equal(Encoding::US_ASCII, Encoding.default_external)',
        'end',
        '',
      ].join('\n'),
    );
    expect(await s.run(['test/setup_test.rb'])).toEqual([]);
    expect(await s.stop()).toBe(0);
  }, 60_000);

  it('replies with the seconds that the tests of each task took', async () => {
    const { server: s, dir } = await server();
    writeFileSync(
      join(dir, 'test/slow_test.rb'),
      "require 'test_helper'\nclass SlowTest < Minitest::Test\n  def test_sleeps = sleep(0.3)\nend\n",
    );
    const { failed, seconds } = await s.runTimed(['test/slow_test.rb', 'test/pass_test.rb', 'test/fail_test.rb']);
    expect(failed).toEqual(['test/fail_test.rb']);
    expect(Object.keys(seconds!)).toEqual(['test/slow_test.rb', 'test/pass_test.rb', 'test/fail_test.rb']);
    expect(seconds!['test/slow_test.rb']).toBeGreaterThanOrEqual(0.3);
    expect(seconds!['test/pass_test.rb']).toBeLessThan(0.3);
    await s.stop();
  }, 60_000);

  it('replies with the seed of each batch, which its reproduce command takes', async () => {
    const random = await server();
    expect((await random.server.runTimed(['test/pass_test.rb'])).seed).toEqual(expect.any(Number));
    await random.server.stop();
    const { server: s, dir } = await server('--seed 4321');
    const tasks = ['test/fail_test.rb:test_fails', 'test/fail_test.rb:test_passes', 'test/pass_test.rb'];
    const ran = await s.runTimed(tasks);
    expect(ran).toMatchObject({ failed: ['test/fail_test.rb:test_fails'], seed: 4321 });
    await s.stop();
    if (WINDOWS) return;
    const minitest = findRunner('minitest');
    const again = (list: string[]) =>
      spawnSync('bash', ['-c', command({ reproduce: minitest.reproduce! }, list, ran.seed)!], {
        cwd: dir,
        env,
        encoding: 'utf8',
      });
    // The named tests of a file, and every test of a file without a name.
    const all = again(tasks);
    expect(all.status).toBe(1);
    expect(all.stdout).toContain('--seed 4321');
    expect(all.stdout).toContain('3 runs, 3 assertions, 1 failures');
    const one = again(['test/fail_test.rb:test_passes']);
    expect(one.status).toBe(0);
    expect(one.stdout).toContain('1 runs, 1 assertions, 0 failures');
    expect(again(['test/pass_test.rb', 'test/fail_test.rb']).stdout).toContain('3 runs, 3 assertions, 1 failures');
  }, 60_000);

  it('replies on the port that the worker gives it, as on Windows', async () => {
    const { server: s, lines } = await server('', 'socket');
    expect(await s.run(['test/pass_test.rb', 'test/fail_test.rb'])).toEqual(['test/fail_test.rb']);
    expect(await s.run(['test/pass_test.rb'])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(lines).toEqual([]);
  }, 60_000);

  it('refuses to run without file descriptor 3', () => {
    expect(() => execFileSync('bash', ['-c', `bundle exec ruby '${minitest}'`], { env, stdio: 'pipe' })).toThrow(
      /Run this adapter with the serve input of the bored-ci worker/,
    );
  });
});

describeRunner('minitest', {
  available: hasGem('minitest'),
  fixture: 'minitest',
  env,
  list: {
    files: ['test/broken_test.rb', 'test/fail_test.rb', 'test/nested/spec_test.rb', 'test/pass_test.rb'],
    tests: [
      'test/broken_test.rb',
      'test/fail_test.rb:test_fails',
      'test/fail_test.rb:test_passes',
      'test/nested/spec_test.rb',
      'test/pass_test.rb:test_passes',
    ],
  },
  split: {
    files: ['test/fail_test.rb', 'test/nested/spec_test.rb'],
    tests: ['test/fail_test.rb:test_fails', 'test/fail_test.rb:test_passes', 'test/nested/spec_test.rb'],
  },
  passes: ['test/pass_test.rb'],
  fails: ['test/fail_test.rb'],
});
