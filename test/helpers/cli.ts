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

// Runs the bored-ci command in a directory, capturing its exit code and output.
export async function capture(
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
