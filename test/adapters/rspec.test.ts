import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { command } from '../../src/reproduce.js';
import { findRunner } from '../../src/runners.js';
import { adapter, describeRunner, hasGem, rubyEnv as env, serveFixture, WINDOWS } from './helpers.js';

const rspec = adapter('rspec.rb');

describe.skipIf(!process.env.CI && !hasGem('rspec/core'))('the RSpec adapter', () => {
  const server = (args = '', replies?: 'socket') =>
    serveFixture('rspec', `bundle exec ruby '${rspec}' ${args}`, env, replies);

  it('runs every batch in one process and replies with the spec files that failed', async () => {
    const { server: s, lines, loads } = await server();
    expect(await s.run(['spec/pass_spec.rb', 'spec/fail_spec.rb'])).toEqual(['spec/fail_spec.rb']);
    expect(await s.run(['spec/fail_spec.rb:5'])).toEqual(['spec/fail_spec.rb:5']);
    expect(await s.run(['spec/fail_spec.rb:4'])).toEqual([]);
    expect(await s.run(['spec/pass_spec.rb', 'spec/nested'])).toEqual(['spec/nested']);
    expect(await s.run(['./spec/pass_spec.rb'])).toEqual([]);
    // Tasks that name examples by id fail one by one, and a task that names a group fails with any of its examples.
    expect(await s.run(['spec/fail_spec.rb[1:1]', 'spec/fail_spec.rb[1:2]', 'spec/pass_spec.rb[1:1]'])).toEqual([
      'spec/fail_spec.rb[1:2]',
    ]);
    expect(await s.run(['spec/fail_spec.rb[1:1]', 'spec/nested/tagged_spec.rb[1]'])).toEqual([
      'spec/nested/tagged_spec.rb[1]',
    ]);
    expect(await s.stop()).toBe(0);
    expect(await loads()).toBe(1);
    expect(lines).toEqual([]);
  }, 60_000);

  it('fails the whole batch when a spec file does not load, and runs the next batch', async () => {
    const { server: s } = await server();
    expect(await s.run(['spec/pass_spec.rb', 'spec/broken_spec.rb'])).toEqual([
      'spec/pass_spec.rb',
      'spec/broken_spec.rb',
    ]);
    expect(await s.run(['spec/pass_spec.rb'])).toEqual([]);
    await s.stop();
  }, 60_000);

  it('passes its arguments to every batch', async () => {
    const { server: s } = await server('--tag ~slow');
    expect(await s.run(['spec/nested/tagged_spec.rb'])).toEqual([]);
    await s.stop();
  }, 60_000);

  it.skipIf(WINDOWS)(
    'lists the examples of a project or of some spec files by id, and fails when a spec file does not load',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'bored-ci-rspec-list-'));
      await cp(resolve('test/fixtures/rspec'), dir, { recursive: true });
      const list = (): string =>
        execFileSync('bash', ['-c', findRunner('rspec').list.tests!], { cwd: dir, env, stdio: 'pipe' }).toString();
      expect(list).toThrow(/An error occurred while loading .\/spec\/broken_spec.rb/);
      await rm(join(dir, 'spec/broken_spec.rb'));
      expect(list().split('\n').filter(Boolean)).toEqual([
        'spec/fail_spec.rb[1:1]',
        'spec/fail_spec.rb[1:2]',
        'spec/nested/tagged_spec.rb[1:1]',
        'spec/nested/tagged_spec.rb[1:2]',
        'spec/pass_spec.rb[1:1]',
      ]);
      // The split command lists the examples of the spec files that it takes, without loading the others.
      await writeFile(join(dir, 'spec/broken_spec.rb'), "raise 'This spec file does not load.'\n");
      const split = execFileSync(
        'bash',
        ['-c', findRunner('rspec').split!, 'bored-ci', 'spec/fail_spec.rb', 'spec/nested'],
        { cwd: dir, env, stdio: 'pipe' },
      ).toString();
      expect(split.split('\n').filter(Boolean)).toEqual([
        'spec/fail_spec.rb[1:1]',
        'spec/fail_spec.rb[1:2]',
        'spec/nested/tagged_spec.rb[1:1]',
        'spec/nested/tagged_spec.rb[1:2]',
      ]);
    },
    60_000,
  );

  it('runs what RUBYOPT requires before the suite loads, with the encoding that it sets', async () => {
    const { server: s, dir } = await serveFixture('rspec', `bundle exec ruby '${rspec}'`, {
      ...env,
      RUBYOPT: '-E US-ASCII -r./spec/setup.rb',
    });
    await writeFile(join(dir, 'spec/setup.rb'), 'SETUP_BEFORE_RSPEC = !defined?(RSpec::Core::Runner)\n');
    await writeFile(
      join(dir, 'spec/setup_spec.rb'),
      [
        'RSpec.describe "the setup" do',
        '  it("runs first") { expect(SETUP_BEFORE_RSPEC).to be(true) }',
        '  it("sets the encoding") { expect(Encoding.default_external).to eq(Encoding::US_ASCII) }',
        'end',
        '',
      ].join('\n'),
    );
    expect(await s.run(['spec/setup_spec.rb'])).toEqual([]);
    expect(await s.stop()).toBe(0);
  }, 60_000);

  it('replies with the seconds that the examples of each task took', async () => {
    const { server: s, dir } = await server();
    await writeFile(join(dir, 'spec/slow_spec.rb'), 'RSpec.describe("slow") { it("sleeps") { sleep 0.3 } }\n');
    const { failed, seconds } = await s.runTimed(['spec/slow_spec.rb', 'spec/pass_spec.rb', 'spec/fail_spec.rb[1:2]']);
    expect(failed).toEqual(['spec/fail_spec.rb[1:2]']);
    expect(Object.keys(seconds!)).toEqual(['spec/slow_spec.rb', 'spec/pass_spec.rb', 'spec/fail_spec.rb[1:2]']);
    expect(seconds!['spec/slow_spec.rb']).toBeGreaterThanOrEqual(0.3);
    expect(seconds!['spec/pass_spec.rb']).toBeLessThan(0.3);
    await s.stop();
  }, 60_000);

  it('replies with the seed of examples in random order, which its reproduce command takes', async () => {
    const ordered = await server();
    expect((await ordered.server.runTimed(['spec/pass_spec.rb'])).seed).toBeUndefined();
    await ordered.server.stop();
    const { server: s, dir } = await server('--seed 1234');
    const tasks = ['spec/pass_spec.rb', 'spec/fail_spec.rb[1:2]'];
    const ran = await s.runTimed(tasks);
    expect(ran).toMatchObject({ failed: ['spec/fail_spec.rb[1:2]'], seed: 1234 });
    await s.stop();
    if (WINDOWS) return;
    const line = command({ reproduce: findRunner('rspec').reproduce! }, tasks, ran.seed)!;
    const again = spawnSync('bash', ['-c', line], { cwd: dir, env, encoding: 'utf8' });
    expect(again.status).toBe(1);
    expect(again.stdout).toContain('Randomized with seed 1234');
    expect(again.stdout).toMatch(/\d+ examples, 1 failure/);
  }, 60_000);

  it('replies on the port that the worker gives it, as on Windows', async () => {
    const { server: s, lines } = await server('', 'socket');
    expect(await s.run(['spec/pass_spec.rb', 'spec/fail_spec.rb'])).toEqual(['spec/fail_spec.rb']);
    expect(await s.run(['spec/pass_spec.rb'])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(lines).toEqual([]);
  }, 60_000);

  describe('with suite hooks', () => {
    const suite = async () => {
      const served = await serveFixture('rspec-suite', `bundle exec ruby '${rspec}'`, env);
      const hooks = async () => (await readFile(join(served.dir, 'hooks'), 'utf8')).trim().split(/\r?\n/);
      return { ...served, hooks };
    };

    it('runs them once for the worker, not for every batch', async () => {
      const { server: s, hooks } = await suite();
      // The after(:suite) hook empties what the before(:suite) hook does not fill, so a second run of it would fail.
      expect(await s.run(['spec/first_spec.rb'])).toEqual([]);
      expect(await s.run(['spec/second_spec.rb'])).toEqual([]);
      // A hook that a spec file registers runs before the first batch with the file, and no more.
      expect(await s.run(['spec/late_spec.rb', 'spec/first_spec.rb'])).toEqual([]);
      expect(await s.run(['spec/late_spec.rb'])).toEqual([]);
      expect(await hooks()).toEqual(['before', 'late']);
      expect(await s.stop()).toBe(0);
      expect(await hooks()).toEqual(['before', 'late', 'after']);
    }, 60_000);

    it('fails every batch while a before(:suite) hook fails, and runs it again for the next', async () => {
      const { server: s, dir, hooks } = await suite();
      await writeFile(join(dir, 'fail-before'), '');
      expect(await s.run(['spec/first_spec.rb'])).toEqual(['spec/first_spec.rb']);
      expect(await s.run(['spec/late_spec.rb', 'spec/second_spec.rb'])).toEqual([
        'spec/late_spec.rb',
        'spec/second_spec.rb',
      ]);
      await rm(join(dir, 'fail-before'));
      expect(await s.run(['spec/late_spec.rb'])).toEqual([]);
      expect(await s.run(['spec/first_spec.rb'])).toEqual([]);
      expect(await s.stop()).toBe(0);
      expect(await hooks()).toEqual(['before', 'before', 'before', 'late', 'after']);
    }, 60_000);

    it('exits with an error when an after(:suite) hook fails, since no batch is left to fail', async () => {
      const { server: s, dir, hooks } = await suite();
      await writeFile(join(dir, 'fail-after'), '');
      expect(await s.run(['spec/first_spec.rb'])).toEqual([]);
      expect(await s.stop()).toBe(1);
      expect(await hooks()).toEqual(['before', 'after']);
    }, 60_000);

    it('runs none without a batch', async () => {
      const { server: s, hooks } = await suite();
      await s.start();
      expect(await s.stop()).toBe(0);
      await expect(hooks()).rejects.toThrow('ENOENT');
    }, 60_000);
  });

  it('refuses to run without file descriptor 3', () => {
    expect(() => execFileSync('bash', ['-c', `bundle exec ruby '${rspec}'`], { env, stdio: 'pipe' })).toThrow(
      /Run this adapter with the serve input of the bored-ci worker/,
    );
  });
});

describeRunner('rspec', {
  available: hasGem('rspec/core'),
  fixture: 'rspec',
  remove: ['spec/broken_spec.rb'],
  env,
  list: {
    files: ['spec/fail_spec.rb', 'spec/nested/tagged_spec.rb', 'spec/pass_spec.rb'],
    tests: [
      'spec/fail_spec.rb[1:1]',
      'spec/fail_spec.rb[1:2]',
      'spec/nested/tagged_spec.rb[1:1]',
      'spec/nested/tagged_spec.rb[1:2]',
      'spec/pass_spec.rb[1:1]',
    ],
  },
  split: { files: ['spec/nested'], tests: ['spec/nested/tagged_spec.rb[1:1]', 'spec/nested/tagged_spec.rb[1:2]'] },
  passes: ['spec/pass_spec.rb', 'spec/fail_spec.rb[1:1]'],
  fails: ['spec/fail_spec.rb[1:2]'],
});
