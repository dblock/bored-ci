import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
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
    'lists the examples of a project by id, and fails when a spec file does not load',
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
    },
    60_000,
  );

  it('replies on the port that the worker gives it, as on Windows', async () => {
    const { server: s, lines } = await server('', 'socket');
    expect(await s.run(['spec/pass_spec.rb', 'spec/fail_spec.rb'])).toEqual(['spec/fail_spec.rb']);
    expect(await s.run(['spec/pass_spec.rb'])).toEqual([]);
    expect(await s.stop()).toBe(0);
    expect(lines).toEqual([]);
  }, 60_000);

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
  passes: ['spec/pass_spec.rb', 'spec/fail_spec.rb[1:1]'],
  fails: ['spec/fail_spec.rb[1:2]'],
});
