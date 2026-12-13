import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { cli, type Command } from '../../src/cli.js';

const directories: string[] = [];

// A new empty directory, removed after the tests.
export async function directory(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), 'bored-ci-cli-'));
  directories.push(created);
  return created;
}

afterAll(async () => {
  await Promise.all(directories.map((created) => rm(created, { recursive: true, force: true })));
});

// The header that names the version, which a command prints first on the standard error.
export const HEADER = 'bored-ci 1.2.3\n';

// Runs the bored-ci command in a directory, capturing its exit code and all of its output, header included.
export async function captureAll(
  args: string[],
  cwd = process.cwd(),
  env: Record<string, string | undefined> = {},
  commands?: Record<string, Command>,
) {
  let out = '';
  let err = '';
  const code = await cli(
    args,
    {
      version: '1.2.3',
      cwd,
      env,
      out: (text) => (out += text),
      err: (text) => (err += text),
    },
    commands,
  );
  return { code, out, err };
}

// Runs the bored-ci command like captureAll, without the header, so that tests see what the command says.
export async function capture(
  args: string[],
  cwd = process.cwd(),
  env: Record<string, string | undefined> = {},
  commands?: Record<string, Command>,
) {
  const { code, out, err } = await captureAll(args, cwd, env, commands);
  return { code, out, err: err.startsWith(HEADER) ? err.slice(HEADER.length) : err };
}
