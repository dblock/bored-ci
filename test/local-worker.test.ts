import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostChannel, type HostedChannel, type TunnelKind } from 'actions-tunnel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareCheckout } from '../src/checkout.js';
import { captureTasks } from '../src/commands.js';
import { SCOPE, STORE_SERVICE } from '../src/endpoint.js';
import {
  runLocalWorker,
  commandEnvironment,
  expand,
  describeFilter,
  refusal,
  type LocalWorkerOptions,
  type Filter,
} from '../src/local-worker.js';
import { connectValkey } from '../src/stores/valkey.js';
import { coordinate } from '../src/coordinator.js';
import { work } from '../src/worker.js';
import { FakeGithub, run } from './helpers/github.js';
import { MemoryArtifacts } from './helpers/artifacts.js';
import { MemoryCache } from './helpers/memory-cache.js';
import { endpoint, fixed } from './valkey.js';

const temporary = () => mkdtempSync(join(tmpdir(), 'bored-ci-local-test-'));

// A repository with one commit: a workflow with a coordinator and a worker named queue, and the script that the worker runs.
function repository(): { dir: string; sha: string } {
  const dir = temporary();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  writeFileSync(
    join(dir, '.github/workflows/ci.yml'),
    `jobs:
  coordinator:
    steps:
      - uses: dblock/bored-ci/coordinator@v0
        with:
          list: echo a
          name: queue
  worker:
    steps:
      - uses: dblock/bored-ci/worker@v0
        with:
          name: queue
          run: bash check.sh
`,
  );
  writeFileSync(
    join(dir, 'check.sh'),
    `for task in "$@"; do echo "$task|$PWD|$HOME|\${SECRET_TOKEN:-none}|\${RECORD_AS:-}" >> "$RECORD"; done
sleep "\${PAUSE:-0}"
`,
  );
  git('add', '.');
  git('commit', '--quiet', '-m', 'one');
  return { dir, sha: git('rev-parse', 'HEAD') };
}

const loopback: TunnelKind = {
  name: 'loopback',
  server: 'localhost',
  open: async (port) => ({ host: '127.0.0.1', port, stop: () => undefined }),
};

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

// An ssh key of a user, whose public key GitHub would list.
function sshKey() {
  const dir = temporary();
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'key')]);
  const blob = Buffer.from(readFileSync(join(dir, 'key.pub'), 'utf8').split(' ')[1]!, 'base64');
  return { file: join(dir, 'key'), blob };
}

// A coordinator's side of a run: a gate in front of the test store that lets the user in, the endpoint it published, and
// a connection to the queue for the coordinator.
async function hosted(blob: Buffer, extra: Record<string, string>) {
  const artifacts = new MemoryArtifacts();
  const here = temporary();
  const channel: HostedChannel = hostChannel({
    id: 'queue',
    auth: 'key',
    encrypt: true,
    allow: ['dblock'],
    sshKeys: async () => [blob],
    tunnel: { kind: loopback, server: 'localhost' },
    services: { [STORE_SERVICE]: endpoint.port },
    scope: SCOPE,
    keyCache: new MemoryCache(here),
    cacheAvailable: true,
    log: () => undefined,
    warn: () => undefined,
    hide: () => undefined,
    env: {},
    workspace: here,
    artifacts: artifacts.client(),
  });
  closers.push(() => channel.close());
  await channel.publish({ store: 'valkey', ...extra });
  const queue = await connectValkey((await channel.reach())[STORE_SERVICE]!, 'queue', 5_000);
  closers.push(() => queue.close());
  const [published] = [...artifacts.artifacts.values()];
  return { queue, text: [...published!.files.values()][0]!, artifacts };
}

// The options of a local worker that has an ssh key and a record file, on top of what a test gives.
function options(github: FakeGithub, overrides: Partial<LocalWorkerOptions> = {}) {
  const logs: string[] = [];
  const controller = new AbortController();
  const given: LocalWorkerOptions = {
    repository: 'dblock/bored-ci',
    name: 'queue',
    github,
    once: true,
    yes: true,
    env: { PATH: process.env.PATH, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, SECRET_TOKEN: 'hunter2' },
    lease: { leaseSeconds: 2, heartbeatMs: 500 },
    pollMs: 20,
    signal: controller.signal,
    log: (line) => logs.push(line),
    os: 'macOS',
    ...overrides,
  };
  return { given, logs, controller };
}

// Fetches from a local repository, as a stand-in for the repository on GitHub.
function from(dir: string): typeof prepareCheckout {
  return (given) => prepareCheckout({ ...given, url: `file://${dir}` });
}

// Runs until the log says something, then stops the local worker.
async function until(logs: string[], pattern: RegExp, controller: AbortController) {
  await vi.waitFor(() => expect(logs.join('\n')).toMatch(pattern), { timeout: 10_000, interval: 10 });
  controller.abort();
}

describe('help with a run', { timeout: 60_000 }, () => {
  it('runs part of a real queue at the run commit, as an optional worker, with a bare environment', async () => {
    const { dir, sha } = repository();
    const key = sshKey();
    const { queue, text, artifacts } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci', ref: 'refs/x' });
    const record = join(temporary(), 'record');
    const github = new FakeGithub();
    github.runs = [run({ sha })];
    github.artifacts.set('queue-endpoint-1', text);
    const tasks = Array.from({ length: 8 }, (_, index) => `t${index}`);
    await queue.fill(tasks, { batching: fixed(1), retries: 0, standby: 1 });
    const coordinating = coordinate(queue, { workers: 1, timeoutMs: 30_000, signalSeconds: 1, log: () => undefined });
    const { given, logs } = options(github, {
      key: key.file,
      prepare: from(dir),
      environment: { RECORD: record, PAUSE: '0.3', RECORD_AS: 'given' },
    });
    const helping = runLocalWorker(given);
    // The required worker starts once the local worker has taken something.
    await vi.waitFor(() => expect(readFileSync(record, 'utf8')).toContain('|'), { timeout: 20_000, interval: 20 });
    process.env.RECORD = record;
    await work(queue, {
      info: { job: 'worker', runner: 'ci' },
      run: async (batch) => {
        for (const task of batch) writeFileSync(record, `${task}|ci\n`, { flag: 'a' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { failed: [] };
      },
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 1_000,
      pollMs: 20,
      log: () => undefined,
    });
    delete process.env.RECORD;
    expect(await helping).toBe(0);
    expect(await coordinating).toMatchObject({ ok: true });

    const lines = readFileSync(record, 'utf8').trim().split('\n');
    const byLocalWorker = lines.filter((line) => line.endsWith('|given'));
    expect(lines.map((line) => line.split('|')[0]).sort()).toEqual(tasks);
    expect(byLocalWorker.length).toBeGreaterThan(0);
    // It ran in a checkout of the commit, with a home of its own, and without the user's secrets.
    const [, where, home, secret] = byLocalWorker[0]!.split('|');
    expect(where).toMatch(/bored-ci-local-.*checkout$/);
    expect(home).toMatch(/bored-ci-local-.*home$/);
    expect(secret).toBe('none');
    const summary = await queue.summary();
    expect(summary.workers.map(({ job, os, optional }) => [job, os, optional]).sort()).toEqual([
      ['work', 'macOS', true],
      ['worker', undefined, undefined],
    ]);
    expect(summary.workers[0]!.runner).toMatch(/ \(macOS\)$/);
    expect(logs.join('\n')).toContain(`commit: ${sha}`);
    expect(logs.join('\n')).toContain('command: bash check.sh');
    expect(logs.join('\n')).toMatch(/Ran \d+ task\(s\) of run 1\./);
    expect([...artifacts.artifacts.keys()]).toContain('queue-endpoint-1');
  });

  it('goes back to the queue when the local worker vanishes, and the run still completes', async () => {
    const { dir, sha } = repository();
    const key = sshKey();
    const { queue, text } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci' });
    const record = join(temporary(), 'record');
    const github = new FakeGithub();
    github.runs = [run({ sha })];
    github.artifacts.set('queue-endpoint-1', text);
    await queue.fill(['a', 'b', 'c'], { batching: fixed(3), retries: 0 });
    const { given, logs, controller } = options(github, {
      key: key.file,
      prepare: from(dir),
      environment: { RECORD: record, PAUSE: '60' },
    });
    const helping = runLocalWorker(given);
    await vi.waitFor(() => expect(readFileSync(record, 'utf8')).toContain('c|'), { timeout: 20_000, interval: 20 });
    // Ctrl-C: the batch in flight is stopped and not reported, and the local worker stops sending heartbeats.
    controller.abort();
    expect(await helping).toBe(0);
    expect(logs.join('\n')).toContain('goes back to the queue when its lease ends, in about 2 seconds');
    const coordinating = coordinate(queue, { workers: 1, timeoutMs: 30_000, signalSeconds: 1, log: () => undefined });
    const ran: string[] = [];
    await work(queue, {
      info: { job: 'worker', runner: 'ci' },
      run: async (batch) => (ran.push(...batch), { failed: [] }),
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 1_000,
      pollMs: 100,
      log: () => undefined,
    });
    expect(await coordinating).toEqual({ ok: true, message: 'Completed 3 task(s) on 1 worker(s).' });
    expect(ran).toEqual(['a', 'b', 'c']);
    expect((await queue.summary()).workers[0]).toMatchObject({ job: 'work', status: 'lost', optional: true });
  });

  it('reports the tasks that failed on this machine, with their output', async () => {
    const { dir, sha } = repository();
    const key = sshKey();
    const { queue, text } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci' });
    const github = new FakeGithub();
    github.runs = [run({ sha })];
    github.artifacts.set('queue-endpoint-1', text);
    await queue.fill(['a'], { batching: fixed(1), retries: 0 });
    const { given, logs } = options(github, {
      key: key.file,
      prepare: from(dir),
      command: 'echo "broken $@"; exit 1; true',
    });
    expect(await runLocalWorker(given)).toBe(1);
    expect(logs).toContain('Failed: a');
    expect(logs).toContain('broken a');
    expect(logs.join('\n')).toContain('Ran 1 task(s) of run 1, 1 failed.');
  });
});

describe('which runs it helps', () => {
  const sha = 'c'.repeat(40);
  const published = JSON.stringify({
    host: '127.0.0.1',
    port: 1,
    auth: 'key',
    services: ['store'],
    allow: ['dblock'],
    store: 'valkey',
    sha,
    repository: 'dblock/bored-ci',
  });

  function github(runs = [run()], endpoint = published) {
    const fake = new FakeGithub();
    fake.runs = runs;
    fake.artifacts.set('queue-endpoint-1', endpoint);
    return fake;
  }

  // Helps without ever running anything: a stand-in for the checkout fails when it is asked for one, which says that the run
  // qualified. It stops at the first run that qualifies, or at the first status line that matches.
  async function picks(
    fake: FakeGithub,
    overrides: Partial<LocalWorkerOptions> = {},
    filter?: Partial<Filter>,
    pattern = /Could not help run|Skipped|refused/,
  ) {
    const { given, logs, controller } = options(fake, {
      filter: { authors: [], events: ['pull_request'], defaultBranch: false, ...filter },
      prepare: async () => {
        throw new Error('It qualified.');
      },
      once: false,
      ...overrides,
    });
    const helping = runLocalWorker(given);
    await vi.waitFor(() => expect(logs.join('\n')).toMatch(pattern), {
      timeout: 5_000,
      interval: 10,
    });
    controller.abort();
    await helping;
    return logs.join('\n');
  }

  it('helps a pull request that the user opened and started, not on the default branch', async () => {
    const logs = await picks(github());
    expect(logs).toContain('Looking for runs of pull_request events by dblock, not on the default branch.');
    expect(logs).toContain('Could not help run 1: It qualified.');
  });

  it('reads the default branch from GitHub instead of assuming main', async () => {
    const fake = github([run({ branch: 'trunk' })]);
    expect(await picks(fake)).toContain('Skipped 1 run(s) that the filter does not select.');
    expect(fake.asked).toContain('defaultBranch');
    // A branch called main is not the default branch of this repository.
    expect(await picks(github([run({ branch: 'main' })]))).toContain('Could not help run 1');
  });

  it('skips a pull request by another author, or started by another actor, until it is told otherwise', async () => {
    const other = github([run({ pulls: [8] })]);
    other.authors.set(8, 'octocat');
    expect(await picks(other)).toContain('Skipped 1 run(s)');
    expect(await picks(github([run({ actor: 'octocat' })]))).toContain('Skipped 1 run(s)');
    expect(await picks(github([run({ pulls: [] })]))).toContain('Skipped 1 run(s)');
  });

  it('skips events other than pull_request', async () => {
    for (const event of ['push', 'workflow_dispatch', 'schedule']) {
      expect(await picks(github([run({ event })]))).toContain('Skipped 1 run(s)');
    }
  });

  it('helps the pull requests of another author with author, in lower case, and any author with any-author', async () => {
    const other = github([run({ pulls: [8], actor: 'octocat' })]);
    other.authors.set(8, 'OctoCat');
    expect(await picks(other, {}, { authors: ['octocat'] })).toContain('Could not help run 1');
    // The actor must be listed too, so a run that someone else started is skipped.
    const started = github([run({ pulls: [8], actor: 'hubot' })]);
    started.authors.set(8, 'octocat');
    expect(await picks(started, {}, { authors: ['octocat'] })).toContain('Skipped 1 run(s)');
    expect(await picks(other, {}, { authors: 'any' })).toContain('by any author of the repository');
    expect(await picks(other, {}, { authors: 'any' })).toContain('Could not help run 1');
  });

  it('helps runs on the default branch with include-default-branch, and other events with event', async () => {
    const pushed = run({ event: 'push', branch: 'trunk', pulls: [] });
    expect(await picks(github([pushed]), {}, { defaultBranch: true, events: ['pull_request', 'push'] })).toContain(
      'Could not help run 1',
    );
    expect(await picks(github([pushed]), {}, { defaultBranch: true })).toContain('Skipped 1');
    expect(await picks(github([pushed]), {}, { events: ['pull_request', 'push'] })).toContain('Skipped 1');
    expect(describeFilter({ authors: [], events: ['pull_request', 'push'], defaultBranch: true }, 'dblock')).toBe(
      'Looking for runs of pull_request or push events by dblock.',
    );
  });

  it('does not filter a run that the user names, but never runs a fork', async () => {
    const named = github([run({ branch: 'trunk', event: 'push' })]);
    const { given } = options(named, {
      run: 1,
      prepare: async () => {
        throw new Error('It qualified.');
      },
    });
    await expect(runLocalWorker(given)).rejects.toThrow('It qualified.');
    const fork = github([run({ head: 'octocat/bored-ci', fork: true })]);
    await expect(runLocalWorker(options(fork, { run: 1 }).given)).rejects.toThrow(
      'Run 1 is of a commit from octocat/bored-ci, not from dblock/bored-ci, so it is refused: the code of a fork is never run on this machine.',
    );
    // Whatever the flags say.
    const anyone = options(fork, { filter: { authors: 'any', events: ['pull_request', 'push'], defaultBranch: true } });
    await expect(runLocalWorker({ ...anyone.given, run: 1 })).rejects.toThrow('is refused');
    expect(await picks(fork, {}, { authors: 'any', events: ['pull_request'], defaultBranch: true })).toContain(
      'is refused',
    );
  });

  it('refuses a different repository, a deleted fork, and an endpoint without a commit', () => {
    const endpointOf = (extra: object) => ({ ...JSON.parse(published), extra: {}, ...extra }) as never;
    expect(refusal('dblock/bored-ci', run(), endpointOf({ repository: 'octocat/other' }))).toBe(
      'Run 1 publishes the repository octocat/other, not dblock/bored-ci, so it is refused.',
    );
    expect(refusal('dblock/bored-ci', run({ repository: 'octocat/other' }), endpointOf({}))).toBe(
      'Run 1 belongs to octocat/other, not dblock/bored-ci, so it is refused.',
    );
    expect(refusal('dblock/bored-ci', run({ head: undefined }), endpointOf({}))).toContain(
      'a repository that GitHub no longer has',
    );
    expect(refusal('dblock/bored-ci', run(), endpointOf({ sha: undefined }))).toContain(
      'publishes no repository and commit',
    );
    expect(refusal('DBlock/Bored-CI', run(), endpointOf({}))).toBeUndefined();
  });

  it('says why no run is helped, once, and keeps waiting', async () => {
    const said = (extra: object) => JSON.stringify({ ...JSON.parse(published), ...extra });
    expect(await picks(github([run()], said({ allow: ['octocat'] })), {}, {}, /does not allow/)).toContain(
      'Run 1 does not allow dblock; it allows octocat.',
    );
    expect(await picks(github([run()], said({ allow: undefined })), {}, {}, /allows no logins/)).toContain(
      'set the allow input of its coordinator to dblock',
    );
    expect(await picks(github([run()], said({ repository: 'octocat/other' })), {}, {}, /refused/)).toContain(
      'publishes the repository octocat/other',
    );
    expect(
      await picks(github([run()], '{"error":"The tunnel did not open."}'), {}, {}, /no usable endpoint/),
    ).toContain('The host failed: The tunnel did not open.');
    expect(await picks(github([]), {}, {}, /No run of/)).toContain('No run of dblock/bored-ci is in progress.');
    const finished = github();
    finished.artifacts.set('queue-done-1', '{}');
    expect(await picks(finished, {}, {}, /finished its queue/)).toContain('Run 1 has finished its queue.');
    const starting = github();
    starting.artifacts.clear();
    expect(await picks(starting, {}, {}, /no endpoint named queue yet/)).toContain(
      'Run 1 has no endpoint named queue yet.',
    );
  });

  it('repeats a status line only when it changes', async () => {
    const fake = github([]);
    const { given, logs, controller } = options(fake, { once: false, pollMs: 5, branch: 'topic' });
    const helping = runLocalWorker(given);
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await helping;
    expect(logs).toEqual(['No run of dblock/bored-ci on the branch topic is in progress.']);
  });

  it('raises the error for a run that the user named when it can never be helped', async () => {
    const finished = github();
    finished.artifacts.set('queue-done-1', '{}');
    await expect(runLocalWorker(options(finished, { run: 1 }).given)).rejects.toThrow('Run 1 has finished its queue.');
    await expect(runLocalWorker(options(github(), { run: 99 }).given)).rejects.toThrow('GitHub has no run 99');
  });

  it("proves the login that it is given, or else the token's", async () => {
    const fake = github(
      [run({ actor: 'octocat', pulls: [8] })],
      JSON.stringify({ ...JSON.parse(published), allow: ['octocat'] }),
    );
    fake.user = 'octocat';
    fake.authors.set(8, 'octocat');
    const logs = await picks(fake, {
      prepare: async () => {
        throw new Error('It qualified.');
      },
    });
    expect(logs).toContain('by octocat');
    expect(logs).toContain('as octocat.');
  });
});

describe('before it runs anything', { timeout: 60_000 }, () => {
  const setup = async () => {
    const { dir, sha } = repository();
    const key = sshKey();
    const { queue, text } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci' });
    const fake = new FakeGithub();
    fake.runs = [run({ sha })];
    fake.artifacts.set('queue-endpoint-1', text);
    await queue.fill(['a'], { batching: fixed(1), retries: 0 });
    return { dir, sha, key, queue, fake };
  };

  it('refuses to run when it cannot ask and was not told yes', async () => {
    const { dir, key, queue, fake } = await setup();
    const { given } = options(fake, { yes: false, key: key.file, prepare: from(dir), command: 'true' });
    await expect(runLocalWorker(given)).rejects.toThrow(
      'The standard input is not a terminal, so there is nobody to ask; pass --yes to run without asking.',
    );
    expect((await queue.summary()).workers).toEqual([]);
  });

  it('asks, and takes nothing when the answer is no', async () => {
    const { dir, sha, key, queue, fake } = await setup();
    const questions: string[] = [];
    const { given, logs } = options(fake, {
      yes: false,
      key: key.file,
      prepare: from(dir),
      command: 'true',
      ask: async (question) => (questions.push(question), false),
    });
    expect(await runLocalWorker(given)).toBe(0);
    expect(questions).toEqual(['Run the tasks of run 1 here? [y/N] ']);
    expect(logs.join('\n')).toContain(`commit: ${sha}`);
    expect(logs.join('\n')).toContain('repository: dblock/bored-ci');
    expect(logs.join('\n')).toContain('run: https://github.com/dblock/bored-ci/actions/runs/1');
    expect(logs).toContain('Declined run 1.');
    expect((await queue.summary()).workers).toEqual([]);
    expect((await queue.progress()).completed).toBe(0);
  });

  it('runs after a yes, and finds the command in the workflow of that commit', async () => {
    const { dir, key, queue, fake } = await setup();
    const record = join(temporary(), 'record');
    const { given, logs } = options(fake, {
      yes: false,
      key: key.file,
      prepare: from(dir),
      environment: { RECORD: record },
      ask: async () => true,
    });
    expect(await runLocalWorker(given)).toBe(0);
    expect(logs.join('\n')).toContain('command: bash check.sh');
    expect(readFileSync(record, 'utf8')).toMatch(/^a\|/);
    expect((await queue.progress()).completed).toBe(1);
  });

  it('says when the workflow has no command to run, and the local worker was not given one', async () => {
    const { key, fake } = await setup();
    const empty = repository();
    execFileSync('git', ['rm', '-q', '-r', '.github'], { cwd: empty.dir });
    execFileSync('git', ['commit', '-q', '-m', 'two'], { cwd: empty.dir });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: empty.dir, encoding: 'utf8' }).trim();
    const text = JSON.stringify({ ...JSON.parse(fake.artifacts.get('queue-endpoint-1')!), sha });
    fake.artifacts.set('queue-endpoint-1', text);
    await expect(runLocalWorker(options(fake, { key: key.file, prepare: from(empty.dir) }).given)).rejects.toThrow(
      `Found no worker with a run input for the queue coordinator in the workflows of ${sha}; pass --command`,
    );
  });

  it('reports a key that the gate does not accept', async () => {
    const { dir, fake } = await setup();
    const other = sshKey();
    const { given } = options(fake, { key: other.file, prepare: from(dir), command: 'true' });
    await expect(runLocalWorker(given)).rejects.toThrow('The ssh answer is not accepted.');
  });

  it('goes on to the next run when one fails, unless it was asked for one run', async () => {
    const { key, fake } = await setup();
    const { given, logs, controller } = options(fake, {
      key: key.file,
      prepare: from('/nonexistent'),
      once: false,
      command: 'true',
    });
    const helping = runLocalWorker(given);
    await until(logs, /Could not help run 1: /, controller);
    expect(await helping).toBe(1);
  });
});

describe('keeping on', { timeout: 60_000 }, () => {
  it('goes back to waiting after a run, unless it was told to help one', async () => {
    const { dir, sha } = repository();
    const key = sshKey();
    const { queue, text } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci' });
    const github = new FakeGithub();
    github.runs = [run({ sha })];
    github.artifacts.set('queue-endpoint-1', text);
    await queue.fill(['a'], { batching: fixed(1), retries: 0 });
    const { given, logs, controller } = options(github, {
      key: key.file,
      prepare: from(dir),
      command: 'true',
      once: false,
    });
    const helping = runLocalWorker(given);
    await until(logs, /Waiting for the next run\./, controller);
    expect(await helping).toBe(0);
    expect(logs.filter((line) => line.startsWith('Helping run'))).toHaveLength(1);
  });

  it('fails when the command cannot start at all', async () => {
    const { dir, sha } = repository();
    const key = sshKey();
    const { queue, text } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci' });
    const github = new FakeGithub();
    github.runs = [run({ sha })];
    github.artifacts.set('queue-endpoint-1', text);
    await queue.fill(['a'], { batching: fixed(1), retries: 0 });
    const { given } = options(github, {
      key: key.file,
      prepare: from(dir),
      command: 'true',
      environment: { PATH: '/nonexistent' },
    });
    await expect(runLocalWorker(given)).rejects.toThrow('ENOENT');
  });
});

describe('prepareCheckout', () => {
  it('fetches from the repository on GitHub', async () => {
    const { dir, sha } = repository();
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${dir}.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.com/o/r.git');
    const logs: string[] = [];
    const checkout = await prepareCheckout({ repository: 'o/r', sha, log: (line) => logs.push(line) });
    vi.unstubAllEnvs();
    expect(logs[0]).toBe(`Fetching ${sha} from https://github.com/o/r.git.`);
    expect(readFileSync(join(checkout.dir, 'check.sh'), 'utf8')).toContain('RECORD');
    await checkout.remove();
  });

  it('checks out exactly one commit in a throwaway directory, with a home of its own', async () => {
    const { dir, sha } = repository();
    writeFileSync(join(dir, 'later.txt'), 'later');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'two'], { cwd: dir });
    const logs: string[] = [];
    const checkout = await prepareCheckout({
      repository: 'dblock/bored-ci',
      sha,
      url: `file://${dir}`,
      log: (line) => logs.push(line),
    });
    expect(readFileSync(join(checkout.dir, 'check.sh'), 'utf8')).toContain('RECORD');
    expect(() => readFileSync(join(checkout.dir, 'later.txt'))).toThrow();
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout.dir, encoding: 'utf8' }).trim()).toBe(sha);
    expect(checkout.home).not.toBe(checkout.dir);
    expect(logs[0]).toBe(`Fetching ${sha} from file://${dir}.`);
    await checkout.remove();
    expect(() => readFileSync(join(checkout.dir, 'check.sh'))).toThrow();
  });

  it('refuses what is not a commit id, and says when git cannot find the commit', async () => {
    const { dir } = repository();
    const log = () => undefined;
    await expect(prepareCheckout({ repository: 'o/r', sha: 'main', url: `file://${dir}`, log })).rejects.toThrow(
      '"main" is not the full id of a commit.',
    );
    await expect(
      prepareCheckout({ repository: 'o/r', sha: 'd'.repeat(40), url: `file://${dir}`, log }),
    ).rejects.toThrow('git fetch failed');
    await expect(
      prepareCheckout({ repository: 'o/r', sha: 'd'.repeat(40), url: 'file:///nonexistent', log }),
    ).rejects.toThrow('git');
  });
});

describe('what the commands get', () => {
  it("is a small environment with a home of its own, and nothing of the user's", () => {
    const env = commandEnvironment(
      {
        PATH: '/bin',
        HOME: '/home/user',
        LANG: 'C',
        TERM: 'xterm',
        GITHUB_TOKEN: 'secret',
        AWS_SECRET_ACCESS_KEY: 'x',
      },
      { dir: '/work', home: '/work-home' },
      { RECORD: '/r' },
    );
    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/work-home',
      TMPDIR: '/work-home',
      CI: 'true',
      LANG: 'C',
      TERM: 'xterm',
      RECORD: '/r',
      BORED_CI_PROCESS: '1',
      BORED_CI_PROCESSES: '1',
    });
    expect(commandEnvironment({}, { dir: '/w', home: '/h' }).PATH).toBe('');
  });

  it('tells each of several workers apart, and leaves a lone worker as it is', () => {
    const tree = { dir: '/w', home: '/h' };
    const env = commandEnvironment({ PATH: '/bin' }, tree, {}, { index: 2, count: 3 });
    expect(env).toMatchObject({ BORED_CI_WORKER_INDEX: '2', TEST_ENV_NUMBER: '2' });
    expect(commandEnvironment({ PATH: '/bin' }, tree, {}, { index: 1, count: 1 })).toEqual(
      commandEnvironment({ PATH: '/bin' }, tree),
    );
    // What the user gives wins.
    expect(commandEnvironment({}, tree, { TEST_ENV_NUMBER: 'x' }, { index: 2, count: 3 }).TEST_ENV_NUMBER).toBe('x');
  });

  it('replaces {index} in what the user gives, and nothing else', () => {
    expect(expand({ DATABASE: 'app_test_{index}', TWICE: '{index}-{index}', PLAIN: 'a{b}' }, 3)).toEqual({
      DATABASE: 'app_test_3',
      TWICE: '3-3',
      PLAIN: 'a{b}',
    });
  });
});

describe('captureTasks with a signal', () => {
  it('stops the command and what it started when the signal aborts', async () => {
    const controller = new AbortController();
    const running = captureTasks('sleep 30 & echo started; wait', [], { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    expect(await running).toMatchObject({ passed: false, aborted: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    const before = new AbortController();
    before.abort();
    expect(await captureTasks('sleep 30', [], { signal: before.signal })).toMatchObject({ aborted: true });
    expect(await captureTasks('exit 0', [], { signal: new AbortController().signal })).toEqual({
      passed: true,
      output: '',
    });
  });
});

describe('several workers', { timeout: 90_000 }, () => {
  // Records, for each task, who ran it: the index, the directories, the variables, and the files that it can see of the
  // other workers.
  const recording =
    'touch "written-$BORED_CI_WORKER_INDEX"; sleep 0.3; for t in "$@"; do echo "$t|$PWD|$HOME|$TMPDIR|$BORED_CI_WORKER_INDEX|$TEST_ENV_NUMBER|$DATABASE|$(ls | grep written | tr "\\n" ,)" >> "$RECORD"; done; :';

  async function setup(tasks: string[], batching = fixed(1), extra: Record<string, unknown> = {}) {
    const { dir, sha } = repository();
    const key = sshKey();
    const { queue, text } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci' });
    const github = new FakeGithub();
    github.runs = [run({ sha })];
    github.artifacts.set('queue-endpoint-1', text);
    await queue.fill(tasks, { batching, retries: 0, ...extra });
    const record = join(temporary(), 'record');
    return { dir, sha, key, queue, github, record };
  }

  const rows = (record: string) =>
    readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split('|'));

  it('drain a real queue together, each in a checkout and with an environment of its own', async () => {
    const tasks = Array.from({ length: 18 }, (_, index) => `t${index}`);
    const { dir, key, queue, github, record } = await setup(tasks);
    const { given, logs } = options(github, {
      key: key.file,
      prepare: from(dir),
      command: recording,
      workers: 3,
      environment: { RECORD: record, DATABASE: 'app_test_{index}' },
    });
    expect(await runLocalWorker(given)).toBe(0);

    const ran = rows(record);
    expect(ran.map((row) => row[0]).sort()).toEqual([...tasks].sort());
    const indexes = [...new Set(ran.map((row) => row[4]))].sort();
    expect(indexes).toEqual(['1', '2', '3']);
    for (const index of indexes) {
      const mine = ran.filter((row) => row[4] === index);
      expect(new Set(mine.map((row) => row[1])).size).toBe(1);
      expect(mine[0]![1]).toMatch(new RegExp(`worker-${index}/checkout$`));
      expect(mine[0]![2]).toMatch(new RegExp(`worker-${index}/home$`));
      expect(mine[0]![3]).toBe(mine[0]![2]);
      expect(mine[0]![5]).toBe(index);
      expect(mine[0]![6]).toBe(`app_test_${index}`);
      // It sees the file that it wrote and none that another worker wrote.
      expect(mine.map((row) => row[7])).toEqual(mine.map(() => `written-${index},`));
    }
    for (const field of [1, 2])
      expect(new Set(indexes.map((index) => ran.find((row) => row[4] === index)![field])).size).toBe(3);

    const summary = await queue.summary();
    expect(summary.workers.map(({ job, os, optional }) => [job, os, optional]).sort()).toEqual([
      ['work #1', 'macOS', true],
      ['work #2', 'macOS', true],
      ['work #3', 'macOS', true],
    ]);
    expect(new Set(summary.workers.map(({ runner }) => runner)).size).toBe(3);
    expect(summary.workers.map(({ runner }) => runner.replace(/^.* \(/, '(')).sort()).toEqual([
      '(macOS) #1',
      '(macOS) #2',
      '(macOS) #3',
    ]);
    const text = logs.join('\n');
    expect(text).toContain('  workers: 3');
    expect(text).toMatch(/\[work #2\] Registered as worker/);
    expect(text).toMatch(/\[work #1\] Ran \d+ task\(s\) in \d+ batch\(es\) of run 1\./);
    // One confirmation, one tunnel, one fetch for all of them.
    expect(text.match(/About to run/g)).toHaveLength(1);
    expect(text.match(/Fetching/g)).toHaveLength(1);
  });

  it('never count toward the workers that the coordinator waits for', async () => {
    const { dir, key, queue, github, record } = await setup(['a', 'b', 'c', 'd']);
    const coordinating = coordinate(queue, { workers: 1, timeoutMs: 30_000, signalSeconds: 1, log: () => undefined });
    let settled = false;
    void coordinating.then(() => (settled = true));
    const { given } = options(github, {
      key: key.file,
      prepare: from(dir),
      command: recording,
      workers: 3,
      environment: { RECORD: record },
    });
    expect(await runLocalWorker(given)).toBe(0);
    expect(rows(record)).toHaveLength(4);
    // Three local workers registered, none of them is the worker that the run depends on, so it is not done yet.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(settled).toBe(false);
    await work(queue, {
      info: { job: 'worker', runner: 'ci' },
      run: async () => ({ failed: [] }),
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 1_000,
      pollMs: 20,
      log: () => undefined,
    });
    expect(await coordinating).toMatchObject({ ok: true });
  });

  it('end alone when one fails, and its batch goes back to the queue when its lease ends', async () => {
    const tasks = ['a', 'b', 'c', 'd', 'e', 'f'];
    const { dir, key, queue, github, record } = await setup(tasks, fixed(1), { standby: 1 });
    // The coordinator puts back the batch of a worker that it loses.
    const coordinating = coordinate(queue, { workers: 1, timeoutMs: 30_000, signalSeconds: 1, log: () => undefined });
    const { given, logs } = options(github, {
      key: key.file,
      command: recording,
      workers: 3,
      environment: { RECORD: record },
      // The second worker's directory disappears, so its command cannot start.
      prepare: async (prepared) => {
        const checkout = await from(dir)(prepared);
        rmSync(checkout.trees[1]!.dir, { recursive: true, force: true });
        return checkout;
      },
    });
    expect(await runLocalWorker(given)).toBe(0);
    const text = logs.join('\n');
    expect(text).toMatch(
      /\[work #2\] Ended with an error, and its batch goes back to the queue when its lease ends: .*ENOENT/,
    );
    expect(text).toMatch(/\[work #1\] Ran \d+ task\(s\)/);
    expect(text).toMatch(/\[work #3\] Ran \d+ task\(s\)/);
    expect(text).not.toMatch(/\[work #2\] Ran/);
    const missing = tasks.filter((task) => !rows(record).some((row) => row[0] === task));
    expect(missing).toHaveLength(1);
    // A worker that the run depends on waits for the lease and runs it.
    const ran: string[] = [];
    await work(queue, {
      info: { job: 'worker', runner: 'ci' },
      run: async (batch) => (ran.push(...batch), { failed: [] }),
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 1_000,
      pollMs: 100,
      log: () => undefined,
    });
    expect(ran).toEqual(missing);
    expect(await coordinating).toMatchObject({ ok: true });
    expect((await queue.progress()).completed).toBe(6);
    expect((await queue.summary()).workers.find(({ job }) => job === 'work #2')).toMatchObject({ status: 'lost' });
  });

  it('fail with the last error when every worker does', async () => {
    const { dir, key, github } = await setup(['a', 'b']);
    const { given, logs } = options(github, {
      key: key.file,
      prepare: from(dir),
      command: 'true',
      workers: 2,
      environment: { PATH: '/nonexistent' },
    });
    await expect(runLocalWorker(given)).rejects.toThrow('ENOENT');
    expect(logs.join('\n')).toMatch(/\[work #1\] Ended with an error/);
    expect(logs.join('\n')).toMatch(/\[work #2\] Ended with an error/);
  });

  it('stop together on Ctrl-C, without reporting their batches, and remove every checkout', async () => {
    const { dir, key, queue, github, record } = await setup(['a', 'b', 'c', 'd']);
    const { given, logs, controller } = options(github, {
      key: key.file,
      prepare: from(dir),
      command: 'echo "$BORED_CI_WORKER_INDEX" >> "$RECORD"; sleep 60; :',
      workers: 2,
      environment: { RECORD: record },
    });
    const helping = runLocalWorker(given);
    await vi.waitFor(() => expect(readFileSync(record, 'utf8').trim().split('\n').sort()).toEqual(['1', '2']), {
      timeout: 20_000,
      interval: 20,
    });
    const directories = [...logs.join('\n').matchAll(/directory of worker \d: (.*)/g)].map((match) => match[1]!);
    expect(directories).toHaveLength(2);
    for (const directory of directories) expect(existsSync(directory)).toBe(true);
    const started = Date.now();
    controller.abort();
    expect(await helping).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(logs.join('\n')).toContain('Stopped.');
    for (const directory of directories) expect(existsSync(directory)).toBe(false);
    expect((await queue.progress()).completed).toBe(0);
  });
});

describe('prepareCheckout for several workers', () => {
  it('makes a detached worktree of the commit for each, from one fetch, and removes them all', async () => {
    const { dir, sha } = repository();
    const logs: string[] = [];
    const checkout = await prepareCheckout({
      repository: 'dblock/bored-ci',
      sha,
      url: `file://${dir}`,
      workers: 3,
      log: (line) => logs.push(line),
    });
    expect(logs.filter((line) => line.startsWith('Fetching'))).toHaveLength(1);
    expect(checkout.trees).toHaveLength(3);
    expect(new Set(checkout.trees.flatMap((tree) => [tree.dir, tree.home])).size).toBe(6);
    for (const tree of checkout.trees) {
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tree.dir, encoding: 'utf8' }).trim()).toBe(sha);
      expect(() => execFileSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: tree.dir, stdio: 'pipe' })).toThrow();
    }
    writeFileSync(join(checkout.trees[0]!.dir, 'mine.txt'), 'x');
    expect(existsSync(join(checkout.trees[1]!.dir, 'mine.txt'))).toBe(false);
    const alone = await prepareCheckout({ repository: 'o/r', sha, url: `file://${dir}`, log: () => undefined });
    expect(alone.trees).toEqual([{ dir: alone.dir, home: alone.home }]);
    await alone.remove();
    await checkout.remove();
    for (const tree of checkout.trees) expect(existsSync(tree.dir)).toBe(false);
  });
});
