import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  localWorkerCommand,
  workCommand,
  interrupt,
  parseOs,
  parseWorkers,
  terminalAsk,
  type WorkCommandDeps,
} from '../src/cli/work.js';
import { work } from '../src/worker.js';
import { run } from './helpers/github.js';
import { FakeGithub } from './helpers/github.js';
import { capture, directory } from './helpers/cli.js';
import { fixed, queue } from './valkey.js';

const exec = promisify(execFile);

function deps(overrides: Partial<WorkCommandDeps> = {}, github = new FakeGithub()) {
  const controller = new AbortController();
  const given: WorkCommandDeps = {
    github: async () => github,
    signal: () => controller.signal,
    ask: () => undefined,
    pollMs: 5,
    ...overrides,
  };
  return { given, controller, github };
}

const call = (args: string[], given: WorkCommandDeps, env: Record<string, string | undefined> = {}) =>
  capture(['work', ...args], undefined, env, { work: workCommand(given) });

describe('bored-ci work', () => {
  it('needs a repository as owner/repo', async () => {
    for (const args of [[], ['nonsense'], ['a/b/c']]) {
      const { code, err } = await call(args, deps().given);
      expect(code).toBe(1);
      expect(err).toContain('Pass the repository as owner/repo');
      expect(err).toContain('Usage: bored-ci work');
    }
  });

  it('refuses to run code without asking when there is no terminal and no yes', async () => {
    const { code, err } = await call(['dblock/bored-ci'], deps().given);
    expect(code).toBe(1);
    expect(err).toContain('pass --yes to run without asking');
  });

  it('checks its options', async () => {
    const { given } = deps();
    expect((await call(['o/r', '--yes', '--os', 'plan9'], given)).err).toContain(
      '--os must be linux, macos, windows or any, not "plan9".',
    );
    expect((await call(['o/r', '--yes', '--lease', '5', '--heartbeat', '5'], given)).err).toContain(
      '--heartbeat must be shorter than input lease',
    );
    expect((await call(['o/r', '--yes', '--run', 'x'], given)).err).toContain('--run must be a whole number');
    expect((await call(['o/r', '--yes', '--env', 'NOPE'], given)).err).toContain(
      '--env must be NAME=value, not "NOPE".',
    );
    expect((await call(['o/r', '--yes', '--name', 'not valid!'], given)).err).toContain('--name');
  });

  it('prints the filter that it starts with, and the status while it waits, then stops on the signal', async () => {
    const { given, controller, github } = deps();
    github.runs = [];
    const running = call(
      [
        'dblock/bored-ci',
        '--yes',
        '--author',
        'Octocat',
        '--event',
        'push',
        '--include-default-branch',
        '--branch',
        'x',
        '--login',
        'dblock',
      ],
      given,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    const { code, out } = await running;
    expect(code).toBe(0);
    expect(out).toBe(
      'Looking for runs of pull_request or push or workflow_dispatch events by dblock, octocat.\nNo run of dblock/bored-ci on the branch x is in progress.\n',
    );
  });

  it('says any author, and reports an error that ends it', async () => {
    const { given, github } = deps();
    github.runs = [run({ fork: true, head: 'octocat/bored-ci' })];
    github.artifacts.set(
      'bored-ci-endpoint-1',
      JSON.stringify({
        host: 'h',
        port: 1,
        auth: 'key',
        services: ['store'],
        allow: ['dblock'],
        store: 'valkey',
        sha: 'a'.repeat(40),
        repository: 'dblock/bored-ci',
      }),
    );
    const { code, err } = await call(
      ['dblock/bored-ci', '--yes', '--any-author', '--run', '1', '--os', 'macos'],
      given,
    );
    expect(code).toBe(1);
    expect(err).toContain('the code of a fork is never run on this machine');
  });

  it('asks at a terminal, and runs the work with the options it is given', async () => {
    const { given, github } = deps({ ask: () => async () => false });
    github.runs = [run()];
    github.artifacts.set('bored-ci-endpoint-1', JSON.stringify({ error: 'The tunnel did not open.' }));
    github.artifacts.set('bored-ci-done-1', '{}');
    const { code, err } = await call(['dblock/bored-ci', '--run', '1', '--os', 'any', '--env', 'A=b=c'], given);
    expect(code).toBe(1);
    expect(err).toBe('Run 1 has finished its queue.\n');
  });
});

describe('the terminal and Ctrl-C', () => {
  it('asks only at a terminal, and takes y or yes', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: false });
    expect(terminalAsk(input, new PassThrough())).toBeUndefined();
    for (const [answer, expected] of [
      ['y', true],
      ['YES', true],
      ['n', false],
      ['', false],
    ] as const) {
      const terminal = Object.assign(new PassThrough(), { isTTY: true });
      const output = new PassThrough();
      const ask = terminalAsk(terminal, output)!;
      const asking = ask('Run? ');
      terminal.write(`${answer}\n`);
      expect(await asking).toBe(expected);
      expect(output.read().toString()).toBe('Run? ');
    }
  });

  it('stops on the first Ctrl-C and leaves on the second', () => {
    const target = new EventEmitter();
    const left: number[] = [];
    const signal = interrupt(target, (code) => left.push(code));
    expect(signal.aborted).toBe(false);
    target.emit('SIGINT');
    expect(signal.aborted).toBe(true);
    expect(left).toEqual([]);
    target.emit('SIGINT');
    expect(left).toEqual([130]);
  });
});

describe('the command with its own GitHub', () => {
  it('reads the token from the environment and the API from GITHUB_API_URL', async () => {
    const server = createServer((request, response) => {
      response.writeHead(request.headers.authorization === 'Bearer good' ? 200 : 401).end('{"login":"dblock"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const bad = await capture(['work', 'o/r', '--yes'], undefined, { GH_TOKEN: 'bad', GITHUB_API_URL: api });
      expect(bad).toMatchObject({
        code: 1,
        err: expect.stringContaining('GitHub did not accept the token') as unknown,
      });
      expect(localWorkerCommand.usage).toContain('bored-ci work');
    } finally {
      server.close();
    }
  });
});

describe('parseOs', () => {
  it('names the operating systems, and the platforms that Node reports', () => {
    expect([parseOs('darwin'), parseOs('win32'), parseOs('linux'), parseOs('MacOS'), parseOs('any')]).toEqual([
      'macOS',
      'Windows',
      'Linux',
      'macOS',
      'any OS',
    ]);
    expect(() => parseOs('constructor')).toThrow('--os must be');
  });
});

describe('parseWorkers', () => {
  it('takes half the cores for auto, from 1 to 8', () => {
    expect([1, 2, 3, 4, 7, 16, 17, 100].map((cores) => parseWorkers('auto', cores))).toEqual([1, 1, 1, 2, 3, 8, 8, 8]);
  });

  it('takes a positive whole number, up to 64, and says what is wrong otherwise', () => {
    expect([parseWorkers('1', 8), parseWorkers('12', 8), parseWorkers('64', 8)]).toEqual([1, 12, 64]);
    for (const value of ['0', '-1', '1.5', 'x', '', ' 2', '2x']) {
      expect(() => parseWorkers(value, 8)).toThrow(
        `--workers must be a positive whole number or auto, not "${value}".`,
      );
    }
    expect(() => parseWorkers('65', 8)).toThrow('--workers must be at most 64, not 65.');
  });

  it('reaches the local worker from the command, with auto from the cores of the machine', async () => {
    const published = JSON.stringify({
      host: '127.0.0.1',
      port: 1,
      auth: 'key',
      services: ['store'],
      allow: ['dblock'],
      store: 'valkey',
      sha: 'c'.repeat(40),
      repository: 'dblock/bored-ci',
    });
    const seen: string[] = [];
    const prepare: WorkCommandDeps['prepare'] = async (options) => {
      seen.push(options.dir);
      throw new Error('Stopped here.');
    };
    const root = await directory();
    for (const [args, expected] of [
      [[], 1],
      [['--workers', 'auto'], 5],
      [['--workers', '3'], 3],
    ] as const) {
      const { given, github } = deps({ prepare, cores: () => 10 });
      github.runs = [run()];
      github.artifacts.set('bored-ci-endpoint-1', published);
      const { code, err } = await call(
        ['dblock/bored-ci', '--yes', '--run', '1', '--login', 'dblock', '--root', root, ...args],
        given,
      );
      expect([code, err]).toEqual([1, 'Stopped here.\n']);
      expect(seen.splice(0)).toHaveLength(expected);
    }
    expect((await call(['o/r', '--yes', '--workers', '0'], deps().given)).err).toContain(
      '--workers must be a positive whole number or auto, not "0".',
    );
    expect((await call(['o/r', '--yes', '--workers', '100'], deps().given)).err).toContain(
      '--workers must be at most 64',
    );
  });
});

describe('the options of the root, the checkout and the commands', () => {
  const published = JSON.stringify({
    host: '127.0.0.1',
    port: 1,
    auth: 'key',
    services: ['store'],
    allow: ['dblock'],
    store: 'valkey',
    sha: 'c'.repeat(40),
    repository: 'dblock/bored-ci',
  });

  // Runs until the checkout, which is told to stop, and says where it was asked to put the commit.
  async function where(args: string[], env: Record<string, string> = {}, homeDir?: string) {
    const seen: string[] = [];
    const prepare: WorkCommandDeps['prepare'] = async (options) => {
      seen.push(options.dir);
      throw new Error('Stopped here.');
    };
    const { given, github } = deps({ prepare, ...(homeDir === undefined ? {} : { homeDir }) });
    github.runs = [run()];
    github.artifacts.set('bored-ci-endpoint-1', published);
    const result = await call(['dblock/bored-ci', '--yes', '--run', '1', '--login', 'dblock', ...args], given, env);
    return { seen, ...result };
  }

  it('keeps its directories under the cache directory, XDG_CACHE_HOME, or --root', async () => {
    const home = await directory();
    const xdg = await directory();
    const root = await directory();
    const expected = (base: string) => join(base, 'dblock-bored-ci', '1', 'worker-1', 'checkout');
    expect((await where([], {}, home)).seen).toEqual([expected(join(home, '.cache', 'bored-ci', 'work'))]);
    expect((await where([], { XDG_CACHE_HOME: xdg }, home)).seen).toEqual([expected(join(xdg, 'bored-ci', 'work'))]);
    expect((await where(['--root', root], { XDG_CACHE_HOME: xdg }, home)).seen).toEqual([expected(root)]);
  });

  it('refuses a root that it must not fill, and options that do not fit', async () => {
    const home = await directory();
    const { code, err } = await where(['--root', '/'], {}, home);
    expect([code, err]).toEqual([1, expect.stringContaining('is the root of the file system, which is refused')]);
    expect((await where(['--root', home], {}, home)).err).toContain('is your home directory');
    expect((await where(['--checkout', 'none'])).err).toContain('--checkout none needs --dir');
    expect((await where(['--dir', '/x'])).err).toContain('--dir is for --checkout none');
    expect((await where(['--timeout', '0'])).err).toContain('--timeout');
    expect((await where(['--port', '1x'])).err).toContain('--port must be a name');
    expect((await where(['--setup', 'echo {nope}', '--root', await directory()])).err).toContain(
      'The placeholder {nope} in --setup is unknown here',
    );
  });

  it('passes the checkout, the commands, the ports and the limit on', async () => {
    const root = await directory();
    const result = await where(
      [
        '--root',
        root,
        '--checkout',
        'git clone x {dir}',
        '--before',
        'true',
        '--setup',
        'npm ci',
        '--teardown',
        'true',
        '--port',
        'web',
        '--keep',
        '--timeout',
        '5',
      ],
      { PATH: process.env.PATH! },
    );
    // A checkout command leaves the directory to the command, so the built-in fetch is not used.
    expect(result.seen).toEqual([]);
    expect(result.err).toBe('The checkout exited with an error.\n');
  });
});

describe('work with stop', () => {
  it('takes no more batches once told to stop, and finishes', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(1), retries: 0 });
    let stopped = false;
    const result = await work(q, {
      info: { job: 'local', runner: 'laptop', optional: true },
      run: async () => {
        stopped = true;
        return { failed: [] };
      },
      stop: () => stopped,
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 100,
      pollMs: 10,
      log: () => undefined,
    });
    expect(result.tasks).toEqual(['a']);
    expect((await q.progress()).completed).toBe(1);
  });
});

describe('the bored-ci command as a process', { timeout: 60_000 }, () => {
  const entry = 'cli/dist/index.mjs';
  // Only node on the path, so that no gh finds a token on the machine that runs the tests.
  const env = (extra: Record<string, string> = {}) => ({ PATH: dirname(process.execPath), ...extra });

  it('builds first', async () => {
    await exec(process.execPath, ['build.mjs']);
  });

  it('fails with the usage for a repository that is not one, or without --yes and a terminal', async () => {
    await expect(exec(process.execPath, [entry, 'work', 'nonsense'], { env: env() })).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Pass the repository as owner/repo, not "nonsense".') as unknown,
    });
    await expect(exec(process.execPath, [entry, 'work', 'o/r'], { env: env() })).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('pass --yes to run without asking') as unknown,
    });
    await expect(
      exec(process.execPath, [entry, 'work', 'o/r', '--yes', '--os', 'plan9'], { env: env() }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('--os must be linux, macos, windows or any') as unknown,
    });
  });

  it('says that it has no token, and what GitHub says when the token is wrong', async () => {
    await expect(exec(process.execPath, [entry, 'work', 'o/r', '--yes'], { env: env() })).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('There is no GitHub token') as unknown,
    });
    const server = createServer((_request, response) => response.writeHead(401).end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await expect(
        exec(process.execPath, [entry, 'work', 'o/r', '--yes'], {
          env: env({ GH_TOKEN: 'bad', GITHUB_API_URL: api }),
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('GitHub did not accept the token') as unknown,
      });
    } finally {
      server.close();
    }
  });

  it('is in the list of commands', async () => {
    const { stdout } = await exec(process.execPath, [entry, '--help']);
    expect(stdout).toContain('work');
  });
});
