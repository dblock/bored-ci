import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { USAGE } from '../src/cli.js';
import { init } from '../src/cli/init.js';
import { capture, captureAll, directory, HEADER } from './helpers/cli.js';

describe('cli', () => {
  it('prints the version', async () => {
    for (const flag of ['--version', '-v']) expect(await capture([flag])).toEqual({ code: 0, out: '1.2.3\n', err: '' });
  });

  it('prints usage without arguments or with help', async () => {
    for (const args of [[], ['--help'], ['-h']])
      expect(await capture(args)).toEqual({ code: 0, out: `bored-ci 1.2.3\n${USAGE}`, err: '' });
    expect(USAGE).toContain('init     Write a workflow');
  });

  it("prints a command's usage", async () => {
    for (const flag of ['--help', '-h'])
      expect(await capture(['init', flag])).toEqual({ code: 0, out: `bored-ci 1.2.3\n${init.usage}`, err: '' });
  });

  it('prints the version first on the standard error, except when a command prints data for another program', async () => {
    const { code, err } = await captureAll(['init', '--runner', 'rspec', '--output', '-'], await directory());
    expect(code).toBe(0);
    expect(err).toBe('');
    const written = await captureAll(['init', '--runner', 'rspec'], await directory());
    expect(written.err.startsWith(HEADER)).toBe(true);
    expect(written.out).toContain('Wrote');
  });

  it('fails on unknown commands or extra arguments', async () => {
    for (const args of [['unknown'], ['--version', 'extra'], ['--help', 'extra']]) {
      const { code, out, err } = await capture(args);
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toBe(`Unknown arguments: ${args.join(' ')}.\n\n${USAGE}`);
    }
  });

  it("fails on unknown options with the command's usage", async () => {
    for (const args of [
      ['init', '--unknown'],
      ['init', 'positional'],
    ]) {
      const { code, out, err } = await capture(args);
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err.endsWith(`\n\n${init.usage}`)).toBe(true);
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
    const project = await directory();
    await writeFile(join(project, 'go.mod'), 'module example.com/project\n');
    const { stdout } = await run(process.execPath, [resolve(entry), 'init', '--output', '-'], { cwd: project });
    expect(stdout).toContain('run: go\n');
  });
});
