import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkRoot,
  defaultRoot,
  makeDirectory,
  MARKER,
  portNames,
  portVariable,
  removeMade,
  reservePorts,
  runStep,
  substitute,
} from '../src/work-setup.js';

const temporary = () => mkdtempSync(join(tmpdir(), 'bored-ci-setup-test-'));

describe('the default root', () => {
  it('is under the cache directory of the user, or XDG_CACHE_HOME', () => {
    expect(defaultRoot({}, '/home/me', 'linux')).toBe('/home/me/.cache/bored-ci/work');
    expect(defaultRoot({ XDG_CACHE_HOME: '/x/cache' }, '/home/me', 'darwin')).toBe('/x/cache/bored-ci/work');
    expect(defaultRoot({ XDG_CACHE_HOME: '' }, '/home/me', 'darwin')).toBe('/home/me/.cache/bored-ci/work');
  });

  it('is under the local application data on Windows', () => {
    expect(defaultRoot({ LOCALAPPDATA: '/c/Local' }, '/home/me', 'win32')).toBe('/c/Local/bored-ci/work');
    expect(defaultRoot({}, '/home/me', 'win32')).toBe('/home/me/AppData/Local/bored-ci/work');
    expect(defaultRoot({ XDG_CACHE_HOME: '/x' }, '/home/me', 'win32')).toBe('/x/bored-ci/work');
  });
});

describe('checkRoot', () => {
  it('refuses the file system root, the home directory and the current directory', () => {
    expect(() => checkRoot('/', '/home/me', '/work')).toThrow('is the root of the file system, which is refused');
    expect(() => checkRoot('/home/me/', '/home/me', '/work')).toThrow('is your home directory, which is refused');
    expect(() => checkRoot('.', '/home/me', '/work')).toThrow('is the current directory, which is refused');
    expect(() => checkRoot('/work', '/home/me', '/work')).toThrow('is the current directory, which is refused');
  });

  it('makes the root absolute', () => {
    expect(checkRoot('cache', '/home/me', '/work')).toBe('/work/cache');
    expect(checkRoot('/home/me/.cache', '/home/me', '/work')).toBe('/home/me/.cache');
  });
});

describe('marked directories', () => {
  it('marks the directories that it makes, and deletes only those', async () => {
    const parent = temporary();
    const made = join(parent, 'a', 'b');
    await makeDirectory(made);
    expect(existsSync(join(made, MARKER))).toBe(true);
    // The directories above it that it had to make are not marked, and an existing directory is not either.
    expect(existsSync(join(parent, 'a', MARKER))).toBe(false);
    writeFileSync(join(made, 'file'), 'x');
    expect(await removeMade(made)).toBe(true);
    expect(existsSync(made)).toBe(false);
    const theirs = join(parent, 'theirs');
    mkdirSync(theirs);
    writeFileSync(join(theirs, 'file'), 'x');
    await makeDirectory(theirs);
    expect(existsSync(join(theirs, MARKER))).toBe(false);
    expect(await removeMade(theirs)).toBe(false);
    expect(readFileSync(join(theirs, 'file'), 'utf8')).toBe('x');
    expect(await removeMade(join(parent, 'missing'))).toBe(false);
  });
});

describe('substitute', () => {
  const values = { dir: '/a b/c', sha: 'abc', index: '2', 'port.web': '4000' };

  it('replaces every placeholder once, and quotes what a shell would split', () => {
    expect(substitute('{sha} {sha}-{index} {port.web}', values, '--setup')).toBe('abc abc-2 4000');
    expect(substitute('cd {dir}', values, '--setup')).toBe("cd '/a b/c'");
    expect(substitute('{dir}', values, '--dir', false)).toBe('/a b/c');
    expect(substitute('{x}', { x: "it's" }, '--setup')).toBe("'it'\\''s'");
  });

  it('does not read the values for placeholders, and leaves shell syntax alone', () => {
    expect(substitute('{index}', { index: '{sha}', sha: 'no' }, '--setup', false)).toBe('{sha}');
    expect(substitute('echo ${HOME} {a,b} {1..3} { sha }', values, '--setup')).toBe(
      'echo ${HOME} {a,b} {1..3} { sha }',
    );
  });

  it('says which placeholder is unknown, and what is known', () => {
    expect(() => substitute('{nope}', values, '--setup')).toThrow(
      'The placeholder {nope} in --setup is unknown here; use {dir}, {sha}, {index}, {port.web}.',
    );
    expect(() => substitute('{constructor}', values, '--setup')).toThrow('{constructor}');
  });
});

describe('ports', () => {
  it('names a variable for each, upper case, and refuses bad names and clashes', () => {
    expect(portVariable('data-base')).toBe('BORED_CI_PORT_DATA_BASE');
    expect(portNames(['web', 'db'])).toEqual(['web', 'db']);
    expect(() => portNames(['1x'])).toThrow('--port must be a name of letters');
    expect(() => portNames(['a-b', 'a_b'])).toThrow('--port a_b and a-b would both be BORED_CI_PORT_A_B.');
  });

  it('reserves free ports that differ between workers', async () => {
    const taken = new Set<number>();
    const first = await reservePorts(['web', 'db'], taken);
    const second = await reservePorts(['web', 'db'], taken);
    const all = [first.web, first.db, second.web, second.db] as number[];
    expect(new Set(all).size).toBe(4);
    // They are free: a server can bind one.
    await new Promise<void>((done, fail) => {
      const server = createServer().once('error', fail);
      server.listen(all[0]!, '127.0.0.1', () => server.close(() => done()));
    });
    expect(await reservePorts([], taken)).toEqual({});
  });

  it('gives up when the system keeps handing out ports that are taken', async () => {
    const taken = new Proxy(new Set<number>(), {
      get: (target, key) => (key === 'has' ? () => true : Reflect.get(target, key)),
    });
    await expect(reservePorts(['web'], taken)).rejects.toThrow('Found no free port');
  });
});

describe('runStep', () => {
  const env = { PATH: process.env.PATH };

  it('says how a command ended, with its output', async () => {
    const cwd = temporary();
    expect(await runStep('echo hi; pwd', { cwd, env, timeoutSeconds: 5 })).toMatchObject({ ok: true });
    expect((await runStep('echo hi', { cwd, env })).output).toBe('hi\n');
    expect(await runStep('echo bad; exit 2', { cwd, env, timeoutSeconds: 5 })).toEqual({
      ok: false,
      output: 'bad\n',
      problem: 'exited with an error',
    });
    const missing = await runStep('true', { cwd: join(cwd, 'missing'), env, timeoutSeconds: 5 });
    expect(missing).toMatchObject({ ok: false });
    expect(missing.problem).toMatch(/^could not start: .*ENOENT/);
  });

  it('stops a command that outlasts its limit, and what it started', async () => {
    const cwd = temporary();
    const marker = join(cwd, 'child');
    const started = Date.now();
    const result = await runStep(`(sleep 3; touch ${marker}) & wait`, { cwd, env, timeoutSeconds: 1 });
    expect(result).toMatchObject({ ok: false, problem: 'did not finish in 1 seconds and was stopped' });
    expect(Date.now() - started).toBeLessThan(2_500);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(existsSync(marker)).toBe(false);
  });

  it('stops a command when told to, and says that it was interrupted', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const result = await runStep('sleep 30', { cwd: temporary(), env, timeoutSeconds: 60, signal: controller.signal });
    expect(result).toMatchObject({ ok: false, problem: 'was interrupted', interrupted: true });
  });
});
