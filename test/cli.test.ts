import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { cli, USAGE } from '../src/cli.js';

function capture(args: string[]) {
  let out = '';
  let err = '';
  const code = cli(args, '1.2.3', { out: (text) => (out += text), err: (text) => (err += text) });
  return { code, out, err };
}

describe('cli', () => {
  it('prints the version', () => {
    for (const flag of ['--version', '-v']) expect(capture([flag])).toEqual({ code: 0, out: '1.2.3\n', err: '' });
  });

  it('prints usage without arguments or with help', () => {
    for (const args of [[], ['--help'], ['-h']]) expect(capture(args)).toEqual({ code: 0, out: USAGE, err: '' });
  });

  it('fails on unknown or extra arguments', () => {
    for (const args of [['run'], ['--version', 'extra']]) {
      const { code, out, err } = capture(args);
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toBe(`Unknown arguments: ${args.join(' ')}.\n\n${USAGE}`);
    }
  });
});

describe('cli bundle', () => {
  const run = promisify(execFile);
  let version: string;

  beforeAll(async () => {
    await run(process.execPath, ['build.mjs']);
    ({ version } = JSON.parse(await readFile('package.json', 'utf8')) as { version: string });
  }, 60_000);

  it('runs as the package bin', async () => {
    const { bin } = JSON.parse(await readFile('package.json', 'utf8')) as { bin: Record<string, string> };
    const entry = bin['bored-ci']!;
    expect((await readFile(entry, 'utf8')).startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect((await run(process.execPath, [entry, '--version'])).stdout).toBe(`${version}\n`);
    await expect(run(process.execPath, [entry, 'unknown'])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Unknown arguments: unknown.') as unknown,
    });
  });
});
