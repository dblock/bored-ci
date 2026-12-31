import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Registry } from '../../src/queue.js';
import { actions, coordinator, eachRun, published, ran, worker } from '../helpers/actions.js';

eachRun();

describe('the worker action', { timeout: 60_000 }, () => {
  it('fails, and the coordinator does not, when a task fails', async () => {
    const coordinating = await coordinator({}, ['a', 'fail-b']);
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(coordinating.lines).toContain('Completed 2 task(s) on 1 worker(s).');
    expect(working.failures).toEqual(['1 task(s) failed: fail-b.']);
    expect(working.outputs).toEqual({ tasks: 2 });
    expect(published('bored-ci-results-1')).toMatchObject({ results: { a: 'passed', 'fail-b': 'failed' } });
    // A worker with one process runs each batch in a group of the log.
    expect(working.groups.join(' ').split(' ').sort()).toEqual(['a', 'fail-b']);
  });

  it('has nothing to run when it starts after the coordinator finished', async () => {
    const coordinating = await coordinator();
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);
    const late = await worker();
    await late.finished;

    expect(late.failures).toEqual([]);
    expect(late.outputs).toEqual({ tasks: 0 });
    expect(late.lines.at(-1)).toBe('The coordinator already finished every task, so this worker has nothing to run.');
    // One that names a queue learns that the coordinator finished without it.
    const other = await worker({ queue: 'windows' });
    await other.finished;
    expect(other.failures).toEqual([
      "The coordinator finished without the windows queue, whose workers started after its other queues were done; set the coordinator's queues input to the number of queues, or, on a rerun, its queue-wait input to a longer wait.",
    ]);
    expect(await ran()).toHaveLength(3);
  });

  it('says that the coordinator timed out when it gave up before its queue started', async () => {
    const coordinating = await coordinator();
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);
    // The coordinator that timed out publishes the same queues as one that finished, and says so.
    const [file] = [...actions.artifacts.artifacts.get('bored-ci-done-1')!.files.keys()] as [string];
    actions.artifacts.artifacts.get('bored-ci-done-1')!.files.set(file, '{"done":true,"queues":[""],"timedOut":true}');
    const other = await worker({ queue: 'windows' });
    await other.finished;

    expect(other.failures).toEqual([
      'The coordinator timed out before any worker of the windows queue started; raise its timeout input, or run the workflow again.',
    ]);
  });

  it('runs batches in several processes, each of which says which it is', async () => {
    const coordinating = await coordinator({ batch: '1' }, ['a', 'fail-b', 'c', 'd']);
    const working = await worker({ processes: '2' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(working.failures).toEqual(['1 task(s) failed: fail-b.']);
    expect(working.lines).toContain('This worker runs batches in 2 processes.');
    expect(working.lines).toEqual(expect.arrayContaining([expect.stringMatching(/^\[[12]\] Running a\.$/)]));
    expect(working.lines).toEqual(expect.arrayContaining([expect.stringMatching(/^\[[12]\] fail-b failed$/)]));
    expect(working.lines).toEqual(
      expect.arrayContaining([expect.stringMatching(/^\[[12]\] 1 task\(s\) failed: fail-b\.$/)]),
    );
    expect(working.groups).toEqual([]);
    expect((await ran()).sort()).toEqual(['a', 'c', 'd', 'fail-b']);
    expect(published('bored-ci-results-1')).toMatchObject({ workers: [{ processes: 2 }] });
  });

  it('starts the serve command once for each process, and fails when it exits with a status', async () => {
    vi.stubEnv('EXIT', '5');
    const coordinating = await coordinator({ batch: '1' }, ['a', 'fail-b', 'c', 'd']);
    const working = await worker({ run: '', serve: `node ${join(actions.dir, 'server.cjs')}`, processes: '2' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(working.failures).toEqual([
      '1 task(s) failed: fail-b.',
      'The serve command exited with 5 after the last batch.',
    ]);
    expect(working.lines).toEqual(expect.arrayContaining([expect.stringMatching(/^\[[12]\] served a$/)]));
    expect((await ran()).sort()).toEqual(['a', 'c', 'd', 'fail-b']);
  });

  it('replays the failed tasks of an earlier attempt when only failed jobs run again', async () => {
    const coordinating = await coordinator({}, ['a', 'fail-b']);
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
    const again = await worker({ replay: '1' });
    await again.finished;

    expect(again.lines).toContain(
      'No coordinator runs in attempt 2, so this worker replays the failed tasks of attempt 1.',
    );
    expect(again.lines.at(-1)).toBe('This worker replayed 1 task(s).');
    expect(again.outputs).toEqual({ tasks: 1 });
    expect(again.failures).toEqual(['1 task(s) failed: fail-b.']);
    expect((await ran()).filter((task) => task === 'fail-b')).toHaveLength(2);
  });

  it('fails after replay, saying to re-run all jobs, when the last coordinator passed without its queue', async () => {
    const coordinating = await coordinator({}, ['a']);
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    // A queue that started after the coordinator finished has no results, and no coordinator runs for it again.
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
    const started = Date.now();
    const late = await worker({ queue: 'windows', replay: '1', wait: '60' });
    await late.finished;

    expect(late.lines).toContain('No earlier attempt has results of this queue.');
    expect(late.failures).toEqual([
      "No coordinator started within 1 second(s) in attempt 2, and the one of attempt 1 passed without results of this worker's queue to replay. Re-run all jobs, or raise the replay input if a coordinator was still starting.",
    ]);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it('waits for the next coordinator, past replay, when the last one failed', async () => {
    // Its task never runs, so it times out, and publishes that it failed.
    const first = await coordinator({ queues: '2', timeout: '1' }, ['a']);
    await first.finished;

    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
    // Attempt 1 has no results of this queue to replay, so give it some.
    actions.artifacts.artifacts.set('bored-ci-linux-results-1', {
      id: 9_999,
      files: new Map([['results.json', '{"total":1,"workers":[],"results":{"a":"failed"}}']]),
    });
    const working = await worker({ queue: 'linux', replay: '0' });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const second = await coordinator({ queues: '1' }, ['b']);
    await Promise.all([second.finished, working.finished]);

    expect(working.failures).toEqual([]);
    expect(await ran()).toEqual(['b']);
  });

  it('fails when the job that coordinator-job names ended without a coordinator, asking GitHub with its token', async () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'o/r');
    vi.stubEnv('GITHUB_RUN_ID', '5');
    vi.stubEnv('GITHUB_API_URL', 'https://github.example/api/v3');
    const jobs = { jobs: [{ name: 'Queue', status: 'completed', conclusion: 'cancelled' }] };
    const asked = vi.fn<(url: string, init: { headers: Record<string, string> }) => Promise<Response>>(() =>
      Promise.resolve(new Response(JSON.stringify(jobs))),
    );
    vi.stubGlobal('fetch', asked);
    try {
      const working = await worker({ wait: '1', 'coordinator-job': 'Queue', 'github-token': 'secret' });
      await working.finished;

      expect(working.failures).toEqual(["The coordinator's job, Queue, ended before it published its queue."]);
      const [url, { headers }] = asked.mock.calls[0]!;
      expect(url).toBe('https://github.example/api/v3/repos/o/r/actions/runs/5/attempts/1/jobs?per_page=100&page=1');
      expect(headers.Authorization).toBe('Bearer secret');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('asks GitHub about no job, and says which inputs help, when it finds no coordinator', async () => {
    const asked = vi.fn();
    vi.stubGlobal('fetch', asked);
    try {
      const working = await worker({ wait: '1' });
      await working.finished;

      expect(working.failures).toEqual([
        expect.stringContaining('set the coordinator-job input or raise the wait input'),
      ]);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends heartbeats within the lease that its inputs set', async () => {
    const coordinating = await coordinator({}, ['a']);
    // Outside GitHub Actions, the worker has no job or runner to say.
    vi.stubEnv('GITHUB_JOB', undefined);
    vi.stubEnv('RUNNER_NAME', undefined);
    const working = await worker({ lease: '5', heartbeat: '1' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(working.failures).toEqual([]);
    expect(working.outputs).toEqual({ tasks: 1 });
    expect(published('bored-ci-results-1')).toMatchObject({ workers: [{ job: '', runner: '' }] });
  });

  it('fails when the heartbeat is not shorter than the lease', async () => {
    const working = await worker({ lease: '10', heartbeat: '10' });
    await working.finished;

    expect(working.failures).toEqual([
      'Input heartbeat must be shorter than input lease, which is 10 seconds, not "10".',
    ]);
  });

  it('fails when its serve command exits before it is ready, while the coordinator runs', async () => {
    await writeFile(join(actions.dir, 'broken.cjs'), 'process.exit(4);\n');
    const coordinating = await coordinator({}, ['a', 'b']);
    const broken = await worker({ run: '', serve: `node ${join(actions.dir, 'broken.cjs')}` });
    await broken.finished;
    // Another worker runs the tasks, so that the coordinator finishes.
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    expect(broken.failures).toEqual(['The serve command exited with 4 before it was ready.']);
    expect(broken.outputs).toEqual({});
    expect(coordinating.failures).toEqual([]);
    expect((await ran()).sort()).toEqual(['a', 'b']);
  });

  it('has nothing to run when its serve command exits before it is ready, after the coordinator finished', async () => {
    // A runner that exits without saying that it is ready once the test lets it, or after a minute, so that it never
    // outlives the test.
    const release = join(actions.dir, 'release');
    await writeFile(
      join(actions.dir, 'late.cjs'),
      `setInterval(() => require('node:fs').existsSync(${JSON.stringify(release)}) && process.exit(1), 50);\nsetTimeout(() => process.exit(1), 60_000);\n`,
    );
    const coordinating = await coordinator({}, ['a', 'b']);
    const late = await worker({ run: '', serve: `node ${join(actions.dir, 'late.cjs')}` });
    // The late worker reached the queue and waits for its runner while another worker runs every task.
    await vi.waitFor(() => expect(late.lines.some((line) => line.startsWith('Connecting to'))).toBe(true), {
      timeout: 30_000,
      interval: 50,
    });
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);
    await writeFile(release, '');
    await late.finished;

    expect(late.lines).toContain('The coordinator already finished every task, so this worker has nothing to run.');
    expect(late.failures).toEqual([]);
    expect(late.outputs).toEqual({ tasks: 0 });
  });

  it('fails when the coordinator does not fill the queue that it names in time', async () => {
    const coordinating = await coordinator({ queues: '1' });
    // The worker's registry never hears that the queue is filled, as with a coordinator that hangs.
    let asked = 0;
    const working = await withRegistry(
      (registry) => (registry.isReady = async () => (asked += 1) < 0),
      () => worker({ queue: 'linux' }),
    );
    try {
      await vi.waitFor(() => expect(asked).toBeGreaterThan(0), { timeout: 30_000, interval: 50 });
      // Only the clock moves on, past the two minutes that the worker waits.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 121_000 });
      await working.finished;
    } finally {
      vi.useRealTimers();
    }

    expect(working.failures).toEqual(['The coordinator did not fill the linux queue within 120 seconds.']);
    // The coordinator stops too, before the next test starts.
    await coordinating.finished;
  });

  it('fails when the coordinator finished its queues just before this worker asked for one', async () => {
    const coordinating = await coordinator({ queues: '1' });
    const working = await withRegistry(
      (registry) => (registry.join = async () => ({ joined: false, reason: 'finished', queues: [] })),
      () => worker({ queue: 'linux' }),
    );
    await working.finished;

    expect(working.failures).toEqual([
      "The coordinator finished without the linux queue, whose workers started after its other queues were done; set the coordinator's queues input to the number of queues, or, on a rerun, its queue-wait input to a longer wait.",
    ]);
    // Another worker runs the queue, so that the coordinator finishes.
    const other = await worker({ queue: 'linux' });
    await Promise.all([coordinating.finished, other.finished]);
    expect(other.failures).toEqual([]);
  });

  it('has nothing to run when the coordinator finished while it was connecting', async () => {
    const coordinating = await coordinator();
    // The worker loses the coordinator's store while it connects, once another worker has run every task.
    let lose!: () => void;
    const lost = new Promise<void>((resolve) => (lose = resolve));
    const late = await withStore(
      () => ({
        connectValkey: async () => {
          await lost;
          throw new Error('The connection is closed.');
        },
      }),
      () => worker(),
    );
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);
    lose();
    await late.finished;

    expect(late.failures).toEqual([]);
    expect(late.outputs).toEqual({ tasks: 0 });
    expect(late.lines.at(-1)).toBe('The coordinator already finished every task, so this worker has nothing to run.');
  });

  it('fails without a run or a serve command', async () => {
    const working = await worker({ run: '' });
    await working.finished;

    expect(working.failures).toEqual(['Set exactly one of the run and serve inputs, not both or neither.']);
  });
});

type Store = typeof import('../../src/stores/valkey.js');

// Starts a job whose store, as the worker reaches it, is changed as given, as when the coordinator misbehaves.
async function withStore<T>(change: (actual: Store) => Partial<Store>, start: () => Promise<T>): Promise<T> {
  vi.doMock('../../src/stores/valkey.js', async (original) => {
    const actual = await original<Store>();
    return { ...actual, ...change(actual) };
  });
  try {
    return await start();
  } finally {
    vi.doUnmock('../../src/stores/valkey.js');
  }
}

// Starts a job whose registry, as the worker reaches it, is changed as given.
function withRegistry<T>(change: (registry: Registry) => void, start: () => Promise<T>): Promise<T> {
  return withStore(
    (actual) => ({
      connectValkeyRegistry: async (...args) => {
        const registry = await actual.connectValkeyRegistry(...args);
        change(registry);
        return registry;
      },
    }),
    start,
  );
}
