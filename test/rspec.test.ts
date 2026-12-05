import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Server } from '../src/serve.js';

const gemfile = resolve('demo/Gemfile');
const adapter = resolve('worker/adapters/rspec.rb');
const env = { ...process.env, BUNDLE_GEMFILE: gemfile };

function hasRSpec(): boolean {
  try {
    execFileSync('bundle', ['exec', 'ruby', '-e', 'require "rspec/core"'], { env, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// The Unit Tests workflow installs the demo's gems, so these run there; locally they need Ruby and bundle install in demo.
describe.skipIf(!hasRSpec())('the RSpec adapter', () => {
  async function server(args = '') {
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-rspec-'));
    await cp(resolve('test/fixtures/rspec'), dir, { recursive: true });
    const lines: string[] = [];
    const s = new Server(`bundle exec ruby '${adapter}' ${args}`, { cwd: dir, env, log: (line) => lines.push(line) });
    return { server: s, lines, loads: async () => Number(await readFile(join(dir, 'loads'), 'utf8')) };
  }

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
    expect(() => execFileSync('bundle', ['exec', 'ruby', adapter], { env, stdio: 'pipe' })).toThrow(
      /Run this adapter with the serve input of the bored-ci worker/,
    );
  });
});
