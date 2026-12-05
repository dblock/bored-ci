import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { adapter, hasGem, rubyEnv as env, serveFixture } from './helpers.js';

const rspec = adapter('rspec.rb');

describe.skipIf(!process.env.CI && !hasGem('rspec/core'))('the RSpec adapter', () => {
  const server = (args = '') => serveFixture('rspec', `bundle exec ruby '${rspec}' ${args}`, env);

  it('runs every batch in one process and replies with the spec files that failed', async () => {
    const { server: s, lines, loads } = await server();
    expect(await s.run(['spec/pass_spec.rb', 'spec/fail_spec.rb'])).toEqual(['spec/fail_spec.rb']);
    expect(await s.run(['spec/fail_spec.rb:5'])).toEqual(['spec/fail_spec.rb:5']);
    expect(await s.run(['spec/fail_spec.rb:4'])).toEqual([]);
    expect(await s.run(['spec/pass_spec.rb', 'spec/nested'])).toEqual(['spec/nested']);
    expect(await s.run(['./spec/pass_spec.rb'])).toEqual([]);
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

  it('refuses to run without file descriptor 3', () => {
    expect(() => execFileSync('bundle', ['exec', 'ruby', rspec], { env, stdio: 'pipe' })).toThrow(
      /Run this adapter with the serve input of the bored-ci worker/,
    );
  });
});
