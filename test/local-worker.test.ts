import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostChannel, type HostedChannel, type TunnelKind } from 'actions-tunnel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchCommit, headOf } from '../src/checkout.js';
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
import { IN_PROCESS, memoryStore } from '../src/stores/index.js';
import { connectValkey } from '../src/stores/valkey.js';
import type { Queue } from '../src/queue.js';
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
async function hosted(blob: Buffer, extra: Record<string, string>, memory = false) {
  // The memory store serves its queues on a port of its own, where the test store of Valkey listens on its.
  const store = memoryStore();
  const server = memory ? await store.serve!() : undefined;
  if (server) closers.push(() => server.close());
  const port = server?.port ?? endpoint.port;
  const artifacts = new MemoryArtifacts();
  const here = temporary();
  const channel: HostedChannel = hostChannel({
    id: 'queue',
    auth: 'key',
    encrypt: true,
    allow: ['dblock'],
    sshKeys: async () => [blob],
    tunnel: { kind: loopback, server: 'localhost' },
    services: { [STORE_SERVICE]: port },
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
  await channel.publish({ store: memory ? 'memory' : 'valkey', ...extra });
  const queue = memory
    ? await store.connect(IN_PROCESS, 'queue', 5_000)
    : await connectValkey((await channel.reach())[STORE_SERVICE]!, 'queue', 5_000);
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
    env: { PATH: process.env.PATH, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, SECRET_TOKEN: 'hunter2' },
    lease: { leaseSeconds: 2, heartbeatMs: 500 },
    pollMs: 20,
    signal: controller.signal,
    log: (line) => logs.push(line),
    os: 'macOS',
    root: temporary(),
    ...overrides,
  };
  return { given, logs, controller };
}

// Fetches from a local repository, as a stand-in for the repository on GitHub.
function from(dir: string): typeof fetchCommit {
  return (given) => fetchCommit({ ...given, url: `file://${dir}` });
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

  it('helps a run whose store is in the memory of its coordinator, through the gate, and goes back to its queue', async () => {
    // This test timed out now and then, and its timeout said nothing of where it stopped (#199). So it gives up before
    // its timeout does, and fails with the step that it was in and what each side logged until then.
    const started = Date.now();
    const steps: string[] = [];
    const step = (name: string) => steps.push(`${Date.now() - started}ms ${name}`);
    const said = { coordinator: [] as string[], worker: [] as string[], local: [] as string[] };
    let held: Queue | undefined;
    const body = async () => {
      step('hosting the run');
      const { dir, sha } = repository();
      const key = sshKey();
      const { queue, text } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci' }, true);
      held = queue;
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
      said.local = logs;
      step('waiting for the local worker to run the last task of its batch');
      const helping = runLocalWorker(given);
      await vi.waitFor(() => expect(readFileSync(record, 'utf8')).toContain('c|'), { timeout: 20_000, interval: 20 });
      // Ctrl-C: the batch in flight is stopped and not reported, and the local worker stops sending heartbeats.
      step('waiting for the local worker to stop');
      controller.abort();
      expect(await helping).toBe(0);
      expect(logs.join('\n')).toContain('goes back to the queue when its lease ends, in about 2 seconds');
      step('waiting for a worker of the run to run the batch that went back to the queue');
      const coordinating = coordinate(queue, {
        workers: 1,
        timeoutMs: 30_000,
        signalSeconds: 1,
        log: (line) => said.coordinator.push(line),
      });
      void coordinating.then(
        (result) => step(`the coordinator finished: ${JSON.stringify(result)}`),
        () => undefined,
      );
      const ran: string[] = [];
      await work(queue, {
        info: { job: 'worker', runner: 'ci' },
        run: async (batch) => (ran.push(...batch), { failed: [] }),
        heartbeatSeconds: 30,
        heartbeatIntervalMs: 1_000,
        pollMs: 100,
        log: (line) => said.worker.push(line),
      });
      step('waiting for the coordinator to finish');
      expect(await coordinating).toEqual({ ok: true, message: 'Completed 3 task(s) on 1 worker(s).' });
      expect(ran).toEqual(['a', 'b', 'c']);
      expect((await queue.summary()).workers[0]).toMatchObject({ job: 'work', status: 'lost', optional: true });
    };
    let timer: NodeJS.Timeout | undefined;
    const stuck = new Promise<never>((_, fail) => {
      timer = setTimeout(() => {
        void (async () => {
          // The queue may be what hangs, so its state gets a few seconds.
          const state = await Promise.race([
            Promise.all([held?.progress(), held?.summary()]).catch((error: unknown) => String(error)),
            new Promise((done) => setTimeout(() => done('did not answer in 3 seconds'), 3_000)),
          ]);
          fail(
            new Error(
              [
                'Stopped for 50 seconds. Steps:',
                ...steps,
                `The local worker said: ${JSON.stringify(said.local)}`,
                `The coordinator said: ${JSON.stringify(said.coordinator)}`,
                `The worker said: ${JSON.stringify(said.worker)}`,
                `The queue: ${JSON.stringify(state)}`,
              ].join('\n'),
            ),
          );
        })();
      }, 50_000);
    });
    try {
      await Promise.race([body(), stuck]);
    } finally {
      clearTimeout(timer);
    }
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

  it('fails for a run whose coordinator speaks another protocol', async () => {
    const said = JSON.stringify({ ...JSON.parse(published), protocol: '2' });
    const { given } = options(github([run()], said), {
      filter: { authors: [], events: ['pull_request'], defaultBranch: false },
      once: false,
    });
    await expect(runLocalWorker(given)).rejects.toThrow(
      'The coordinator speaks protocol 2 of bored-ci, and this worker speaks protocol 1. Use the same version of bored-ci for the coordinator and its workers.',
    );
  });

  it("fails for a run whose workers reach its queue through the run's artifacts", async () => {
    const said = JSON.stringify({ ...JSON.parse(published), transport: 'artifacts' });
    const { given } = options(github([run()], said), {
      filter: { authors: [], events: ['pull_request'], defaultBranch: false },
      once: false,
    });
    await expect(runLocalWorker(given)).rejects.toThrow(
      "Run 1 reaches its queue through the run's artifacts, which only jobs of the run can upload. Local workers need its coordinator to open a tunnel, such as tunnel: pinggy.",
    );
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
    expect(await picks(github([]), {}, {}, /Waiting for a run of/)).toContain(
      'Waiting for a run of dblock/bored-ci to start.',
    );
    const finished = github();
    finished.artifacts.set('queue-done-1', '{}');
    expect(await picks(finished, {}, {}, /finished its queue/)).toContain('Run 1 has finished its queue.');
    const starting = github();
    starting.artifacts.clear();
    expect(await picks(starting, {}, {}, /has started; waiting/)).toContain(
      'A run of dblock/bored-ci has started; waiting for it to open the queue named queue.',
    );
    const named = github();
    named.artifacts.clear();
    expect(await picks(named, { run: 1 }, {}, /has not started its queue/)).toContain(
      'Run 1 has not started its queue yet.',
    );
  });

  it('says one sentence for any number of runs that have no endpoint yet', async () => {
    const busy = github([run(), run({ id: 2 }), run({ id: 3 })]);
    busy.artifacts.clear();
    const said = await picks(busy, {}, {}, /has started; waiting/);
    expect(said).toContain('A run of dblock/bored-ci has started; waiting for it to open the queue named queue.');
    expect(said).not.toContain('Run 2');
  });

  it('repeats a status line only when it changes', async () => {
    const fake = github([]);
    const { given, logs, controller } = options(fake, { once: false, pollMs: 5, branch: 'topic' });
    const helping = runLocalWorker(given);
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await helping;
    expect(logs).toEqual(['Waiting for a run of dblock/bored-ci on the branch topic to start.']);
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

  it('finds the command in the workflow of that commit', async () => {
    const { dir, key, queue, fake } = await setup();
    const record = join(temporary(), 'record');
    const { given, logs } = options(fake, {
      key: key.file,
      prepare: from(dir),
      environment: { RECORD: record },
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
    await vi.waitFor(() => expect(logs.join('\n')).toMatch(/Waiting for the next run\./), { timeout: 10_000 });
    // The run is still in progress, so the worker polls it again; that says nothing new.
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    expect(await helping).toBe(0);
    expect(logs.filter((line) => line === 'Waiting for the next run.')).toHaveLength(1);
    expect(logs.join('\n')).not.toContain('has been helped');
    expect(logs.filter((line) => line.startsWith('Helping run'))).toHaveLength(1);
    expect(
      logs.filter((line) => line.startsWith('Connected to the queue of run 1 of dblock/bored-ci as')),
    ).toHaveLength(1);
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

describe('fetchCommit', () => {
  it('fetches from the repository on GitHub', async () => {
    const { dir, sha } = repository();
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${dir}.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.com/o/r.git');
    const logs: string[] = [];
    const into = join(temporary(), 'checkout');
    await fetchCommit({ repository: 'o/r', sha, dir: into, log: (line) => logs.push(line) });
    vi.unstubAllEnvs();
    expect(logs[0]).toBe(`Fetching ${sha} from https://github.com/o/r.git.`);
    expect(readFileSync(join(into, 'check.sh'), 'utf8')).toContain('RECORD');
  });

  it('checks out exactly one commit, detached', async () => {
    const { dir, sha } = repository();
    writeFileSync(join(dir, 'later.txt'), 'later');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'two'], { cwd: dir });
    const into = join(temporary(), 'checkout');
    await fetchCommit({ repository: 'o/r', sha, dir: into, url: `file://${dir}`, log: () => undefined });
    expect(readFileSync(join(into, 'check.sh'), 'utf8')).toContain('RECORD');
    expect(() => readFileSync(join(into, 'later.txt'))).toThrow();
    expect(await headOf(into)).toBe(sha);
    expect(() => execFileSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: into, stdio: 'pipe' })).toThrow();
  });

  it('refuses what is not a commit id, and says when git cannot find the commit', async () => {
    const { dir } = repository();
    const log = () => undefined;
    const into = () => join(temporary(), 'checkout');
    await expect(
      fetchCommit({ repository: 'o/r', sha: 'main', dir: into(), url: `file://${dir}`, log }),
    ).rejects.toThrow('"main" is not the full id of a commit.');
    await expect(
      fetchCommit({ repository: 'o/r', sha: 'd'.repeat(40), dir: into(), url: `file://${dir}`, log }),
    ).rejects.toThrow(/^git fetch failed: [\s\S]*\.$/);
    await expect(
      fetchCommit({ repository: 'o/r', sha: 'd'.repeat(40), dir: into(), url: 'file:///nonexistent', log }),
    ).rejects.toThrow(/^git fetch failed: /);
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
      { home: '/work-home' },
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
    expect(commandEnvironment({}, { home: '/h' }).PATH).toBe('');
  });

  it('tells each of several workers apart, and leaves a lone worker as it is', () => {
    const tree = { home: '/h' };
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
    // One confirmation and one tunnel for all of them, and a fetch for each.
    expect(text.match(/Running/g)).toHaveLength(1);
    expect(text.match(/Fetching/g)).toHaveLength(3);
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
        await from(dir)(prepared);
        if (prepared.dir.includes('worker-2')) rmSync(prepared.dir, { recursive: true, force: true });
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

describe('the root, the checkout and the commands around the work', { timeout: 90_000 }, () => {
  async function setup(tasks = ['a', 'b', 'c', 'd']) {
    const { dir, sha } = repository();
    const key = sshKey();
    const { queue, text } = await hosted(key.blob, { sha, repository: 'dblock/bored-ci' });
    const github = new FakeGithub();
    github.runs = [run({ sha })];
    github.artifacts.set('queue-endpoint-1', text);
    await queue.fill(tasks, { batching: fixed(1), retries: 0 });
    const record = join(temporary(), 'record');
    const root = temporary();
    const lines = () => (existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n') : []);
    const base = { key: key.file, prepare: from(dir), root, environment: { RECORD: record } };
    return { dir, sha, key, queue, github, record, root, lines, base };
  }
  const note = (what: string) =>
    `echo "${what}|$BORED_CI_WORKER_INDEX|$PWD|$HOME|$BORED_CI_PORT_WEB|$SECRET_TOKEN" >> "$RECORD"`;
  const runDirOf = (root: string) => join(root, 'dblock-bored-ci', '1');

  it('runs before, then per worker setup, the batches and teardown, in the environment of the batches, and cleans up', async () => {
    const { github, base, lines, root, sha } = await setup();
    const { given, logs } = options(github, {
      ...base,
      command: note('batch'),
      before: note('before') + '; echo "before says hello"',
      setup: note('setup') + '; echo "setup says {sha} {repository} {index}"',
      teardown: note('teardown'),
      ports: ['web'],
    });
    expect(await runLocalWorker(given)).toBe(0);
    const rows = lines().map((line) => line.split('|'));
    const kinds = rows.map((row) => row[0]);
    expect(kinds[0]).toBe('before');
    {
      const mine = rows.filter((row) => row[0] !== 'before').map((row) => row[0]);
      expect(mine[0]).toBe('setup');
      expect(mine[mine.length - 1]).toBe('teardown');
      expect(mine.filter((kind) => kind === 'batch')).toHaveLength(4);
    }
    // The user's secrets never reach any step, and the port is exposed as a variable.
    for (const row of rows) expect(row[5]).not.toContain('hunter2');
    const [, , where, home, port] = rows.find((row) => row[0] === 'setup')!;
    expect(where!.replace(/^\/private/, '')).toBe(join(runDirOf(root), 'worker-1', 'checkout'));
    expect(home).toBe(join(runDirOf(root), 'worker-1', 'home'));
    expect(Number(port)).toBeGreaterThan(0);
    expect(rows.find((row) => row[0] === 'before')![3]).toBe(join(runDirOf(root), 'home'));
    const text = logs.join('\n');
    expect(text).toContain('before says hello');
    expect(text).toContain(`setup says ${sha} dblock/bored-ci 1`);
    expect(text).toContain('  before: ');
    expect(text).toContain('  setup: ');
    expect(text).toContain('  teardown: ');
    expect(text).toContain('  ports: web');
    expect(text).toContain(`  root: ${root}`);
    expect(text).toContain('limit of each of before, setup and teardown: 300 seconds');
    expect(text).not.toContain('the directories are removed');
    expect(existsSync(runDirOf(root))).toBe(false);
  });

  it('keeps the directories with keep, replaces a kept run, and never deletes what it did not make', async () => {
    const { github, base, root } = await setup();
    const { given, logs } = options(github, { ...base, command: 'true', keep: true });
    expect(await runLocalWorker(given)).toBe(0);
    const run1 = runDirOf(root);
    expect(logs.join('\n')).toContain(`Kept ${run1}`);
    expect(existsSync(join(run1, '.bored-ci-work'))).toBe(true);
    expect(existsSync(join(run1, 'worker-1', '.bored-ci-work'))).toBe(true);
    expect(existsSync(join(run1, 'worker-1', 'checkout', 'check.sh'))).toBe(true);
    // A kept run of the same id is replaced.
    const again = await setup();
    const second = options(again.github, { ...again.base, root, command: 'true' });
    expect(await runLocalWorker(second.given)).toBe(0);
    expect(existsSync(run1)).toBe(false);
    // A directory of the same name that it did not make is left alone.
    mkdirSync(run1, { recursive: true });
    writeFileSync(join(run1, 'precious.txt'), 'mine');
    const third = await setup();
    await expect(runLocalWorker(options(third.github, { ...third.base, root, command: 'true' }).given)).rejects.toThrow(
      `The directory ${run1} exists and was not made by this command, so it is left alone.`,
    );
    expect(readFileSync(join(run1, 'precious.txt'), 'utf8')).toBe('mine');
  });

  it('refuses a root that it must not fill and clean, and a placeholder that does not exist', async () => {
    const { github, base } = await setup();
    const home = temporary();
    const cwd = temporary();
    const given = (extra: Partial<LocalWorkerOptions>) =>
      options(github, { ...base, command: 'true', homeDir: home, cwd, ...extra }).given;
    await expect(runLocalWorker(given({ root: '/' }))).rejects.toThrow(
      'is the root of the file system, which is refused',
    );
    await expect(runLocalWorker(given({ root: home }))).rejects.toThrow('is your home directory, which is refused');
    await expect(runLocalWorker(given({ root: cwd }))).rejects.toThrow('is the current directory, which is refused');
    await expect(runLocalWorker(given({ root: '.' }))).rejects.toThrow('is the current directory, which is refused');
    await expect(runLocalWorker(given({ setup: 'echo {nope}' }))).rejects.toThrow(
      'The placeholder {nope} in --setup is unknown here; use {sha}',
    );
    await expect(runLocalWorker(given({ before: 'echo {index}' }))).rejects.toThrow(
      'The placeholder {index} in --before is unknown here; use {sha}, {repository}, {root}.',
    );
    await expect(runLocalWorker(given({ checkout: 'none', dir: '{dir}' }))).rejects.toThrow(
      'The placeholder {dir} in --dir is unknown here',
    );
  });

  it('fills every placeholder, gives each worker ports of its own, and checks out with a command', async () => {
    const { github, base, lines, root, sha, dir } = await setup(['a', 'b', 'c', 'd', 'e', 'f']);
    const { given } = options(github, {
      ...base,
      workers: 2,
      command: 'sleep 0.2; true',
      ports: ['web', 'data-base'],
      checkout: `git clone --quiet file://${dir} {dir} && git -C {dir} checkout --quiet {sha}`,
      setup:
        'echo "{dir}|{sha}|{repository}|{index}|{root}|{home}|{port.web}|{port.data-base}|$BORED_CI_PORT_WEB|$BORED_CI_PORT_DATA_BASE|${HOME}" >> "$RECORD"',
    });
    expect(await runLocalWorker(given)).toBe(0);
    const rows = lines().map((line) => line.split('|'));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const index = row[3]!;
      const base = join(runDirOf(root), `worker-${index}`);
      expect(row.slice(0, 7)).toEqual([
        join(base, 'checkout'),
        sha,
        'dblock/bored-ci',
        index,
        root,
        join(base, 'home'),
        row[6],
      ]);
      expect(row[8]).toBe(row[6]);
      expect(row[9]).toBe(row[7]);
      expect(row[10]).toBe(join(base, 'home'));
    }
    const ports = rows.flatMap((row) => [row[6], row[7]]);
    expect(new Set(ports).size).toBe(4);
  });

  it('runs in an existing directory with checkout none and a directory for each worker, and never removes it', async () => {
    const { github, base, lines, sha, dir } = await setup();
    const parent = temporary();
    for (const index of [1, 2]) {
      execFileSync('git', ['clone', '--quiet', `file://${dir}`, join(parent, `copy-${index}`)]);
      execFileSync('git', ['checkout', '--quiet', sha], { cwd: join(parent, `copy-${index}`) });
    }
    const { given, logs } = options(github, {
      ...base,
      workers: 2,
      checkout: 'none',
      dir: join(parent, 'copy-{index}'),
      command: 'sleep 0.2; echo "$PWD" >> "$RECORD"; true',
    });
    expect(await runLocalWorker(given)).toBe(0);
    expect(new Set(lines().map((line) => realpathSync(line)))).toEqual(
      new Set([realpathSync(join(parent, 'copy-1')), realpathSync(join(parent, 'copy-2'))]),
    );
    expect(logs.join('\n')).toContain(`directory of worker 2: ${join(parent, 'copy-2')}`);
    expect(logs.join('\n')).toContain('checkout: none');
    expect(existsSync(join(parent, 'copy-1', 'check.sh'))).toBe(true);
  });

  it('refuses a directory at another commit, or none', async () => {
    const { github, base, dir, sha } = await setup();
    const parent = temporary();
    const other = join(parent, 'other');
    execFileSync('git', ['clone', '--quiet', `file://${dir}`, other]);
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: other });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: other });
    execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'later'], { cwd: other });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim();
    expect(head).not.toBe(sha);
    const given = (extra: Partial<LocalWorkerOptions>) =>
      options(github, { ...base, checkout: 'none', command: 'true', ...extra });
    await expect(runLocalWorker(given({ dir: other }).given)).rejects.toThrow(
      `The directory ${other} has the commit ${head} checked out, not the commit ${sha} of the run, so it is refused.`,
    );
    const empty = join(parent, 'empty');
    mkdirSync(empty);
    await expect(runLocalWorker(given({ dir: empty }).given)).rejects.toThrow('has no commit checked out');
    // A checkout command that leaves the wrong commit is refused too.
    await expect(
      runLocalWorker(
        options(github, { ...base, command: 'true', checkout: `git clone --quiet file://${dir} {dir}` }).given,
      ),
    ).resolves.toBe(0);
    await expect(
      runLocalWorker(
        options(github, { ...base, command: 'true', checkout: `git clone --quiet file://${other} {dir}` }).given,
      ),
    ).rejects.toThrow('not the commit');
    await expect(
      runLocalWorker(options(github, { ...base, command: 'true', checkout: 'exit 3' }).given),
    ).rejects.toThrow('The checkout exited with an error.');
  });

  it('ends the attempt when before fails, with its output, and runs no worker', async () => {
    const { github, base, lines, root } = await setup();
    const { given, logs } = options(github, {
      ...base,
      command: note('batch'),
      before: 'echo "no database"; exit 2',
      setup: note('setup'),
      teardown: note('teardown'),
    });
    await expect(runLocalWorker(given)).rejects.toThrow('The before command exited with an error.');
    expect(logs).toContain('no database');
    expect(lines()).toEqual([]);
    expect(existsSync(runDirOf(root))).toBe(false);
  });

  it('stops only the worker whose setup fails, tears it down, and never registers it', async () => {
    const { github, base, lines, queue } = await setup(['a', 'b', 'c', 'd', 'e', 'f']);
    const { given, logs } = options(github, {
      ...base,
      workers: 3,
      command: 'sleep 0.2; true',
      setup: '[ "$BORED_CI_WORKER_INDEX" != 2 ] || { echo "no npm"; exit 1; }',
      teardown: 'echo "teardown $BORED_CI_WORKER_INDEX" >> "$RECORD"',
    });
    expect(await runLocalWorker(given)).toBe(0);
    const text = logs.join('\n');
    expect(text).toContain('[work #2] no npm');
    expect(text).toContain('[work #2] Failed to start: The setup of worker 2 exited with an error.');
    expect(text).toMatch(/\[work #1\] Ran \d+ task/);
    expect(text).not.toMatch(/\[work #2\] Ran/);
    expect(lines().sort()).toEqual(['teardown 1', 'teardown 2', 'teardown 3']);
    expect((await queue.summary()).workers.map(({ job }) => job).sort()).toEqual(['work #1', 'work #3']);
    expect((await queue.progress()).completed).toBe(6);
  });

  it('fails when the only setup fails, and a failing teardown only warns', async () => {
    const { github, base, lines } = await setup();
    const { given, logs } = options(github, {
      ...base,
      command: 'true',
      setup: 'exit 1',
      teardown: 'echo torn >> "$RECORD"; exit 4',
    });
    await expect(runLocalWorker(given)).rejects.toThrow('The setup exited with an error.');
    expect(lines()).toEqual(['torn']);
    expect(logs.join('\n')).toContain(
      'Warning: The teardown exited with an error. The directory is removed all the same.',
    );
    const fine = await setup();
    const quiet = options(fine.github, { ...fine.base, command: 'true', teardown: 'exit 4' });
    expect(await runLocalWorker(quiet.given)).toBe(0);
    expect(quiet.logs.join('\n')).toContain('Warning: The teardown exited with an error.');
  });

  it('runs the teardown on Ctrl-C, also in the middle of a setup, before the directory is removed', async () => {
    const { github, base, lines, root } = await setup();
    const { given, controller } = options(github, {
      ...base,
      command: 'echo batch >> "$RECORD"; sleep 60; :',
      teardown: 'echo "torn $(ls ..| tr "\\n" " ")" >> "$RECORD"',
    });
    const helping = runLocalWorker(given);
    await vi.waitFor(() => expect(lines()).toContain('batch'), { timeout: 20_000, interval: 20 });
    controller.abort();
    expect(await helping).toBe(0);
    expect(lines().filter((line) => line.startsWith('torn'))).toHaveLength(1);
    expect(existsSync(runDirOf(root))).toBe(false);
    const slow = await setup();
    const during = options(slow.github, {
      ...slow.base,
      command: 'true',
      setup: 'echo setting >> "$RECORD"; sleep 60',
      teardown: 'echo torn >> "$RECORD"',
    });
    const helpingSlow = runLocalWorker(during.given);
    await vi.waitFor(() => expect(slow.lines()).toContain('setting'), { timeout: 20_000, interval: 20 });
    const started = Date.now();
    during.controller.abort();
    expect(await helpingSlow).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(slow.lines()).toEqual(['setting', 'torn']);
  });

  it('kills a setup that outlasts the limit, with its process tree, and counts it as failed', async () => {
    const { github, base, lines } = await setup();
    const marker = join(temporary(), 'child');
    const { given } = options(github, {
      ...base,
      command: 'true',
      setupTimeout: 1,
      setup: `(sleep 3; touch ${marker}) & wait`,
      teardown: 'echo torn >> "$RECORD"',
    });
    const started = Date.now();
    await expect(runLocalWorker(given)).rejects.toThrow('The setup did not finish in 1 seconds and was stopped.');
    expect(Date.now() - started).toBeLessThan(10_000);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(existsSync(marker)).toBe(false);
    expect(lines()).toEqual(['torn']);
  });

  it('leaves other things in an existing root alone', async () => {
    const { github, base, root } = await setup();
    writeFileSync(join(root, 'mine.txt'), 'x');
    expect(await runLocalWorker(options(github, { ...base, command: 'true' }).given)).toBe(0);
    expect(readdirSync(root).sort()).toEqual(['dblock-bored-ci', 'mine.txt']);
  });
});
