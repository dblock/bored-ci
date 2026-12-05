import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Server } from '../../src/serve.js';

// The tests of the Ruby adapters run with the gems of BUNDLE_GEMFILE, which the Adapters workflow sets for each, or
// else with the demo's gems.
export const rubyEnv = { ...process.env, BUNDLE_GEMFILE: process.env.BUNDLE_GEMFILE || resolve('demo/Gemfile') };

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

// A server for a command in a copy of a fixture project, with the lines it logs and how many times the fixture's
// helper loaded, which it counts in a loads file.
export async function serveFixture(fixture: string, command: string, env: NodeJS.ProcessEnv) {
  const dir = await mkdtemp(join(tmpdir(), `bored-ci-${fixture}-`));
  await cp(resolve('test/fixtures', fixture), dir, { recursive: true });
  const lines: string[] = [];
  const server = new Server(command, { cwd: dir, env, log: (line) => lines.push(line) });
  return { server, lines, loads: async () => Number(await readFile(join(dir, 'loads'), 'utf8')) };
}
