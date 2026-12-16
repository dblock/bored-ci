import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ArtifactLink,
  ArtifactQueue,
  ArtifactRegistry,
  ArtifactServer,
  download,
  QUEUE_METHODS,
  REGISTRY_METHODS,
  replyCapacityMs,
  replyInterval,
  type LinkOptions,
  type ServerOptions,
} from '../src/artifact-transport.js';
import type { Queue, Registry } from '../src/queue.js';
import { connect, ValkeyRegistry } from '../src/stores/valkey.js';
import { work } from '../src/worker.js';
import { MemoryArtifacts } from './helpers/artifacts.js';
import { endpoint, fixed, prefix, queue } from './valkey.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A coordinator's transport and its store, with the run's artifacts in memory and short waits. Its queues are the
// test's, and its id is the prefix of their keys.
function transport(overrides: Partial<ServerOptions> = {}) {
  const id = prefix();
  const artifacts = new MemoryArtifacts();
  const queues = new Map<string, Queue>();
  const warnings: string[] = [];
  const server = new ArtifactServer({
    id,
    artifacts: artifacts.client(),
    // Connections of its own, which it closes when it stops.
    queue: async (name) => queue(name),
    registry: async () => new ValkeyRegistry(connect(endpoint), id),
    budget: 450,
    replyMs: 10,
    pollMs: 10,
    warn: (line) => void warnings.push(line),
    ...overrides,
  });
  const link = (options: Partial<LinkOptions> = {}) =>
    new ArtifactLink({ id, artifacts: artifacts.client(), pollMs: 10, gatherMs: 5, ...options });
  // The coordinator's own connection to a queue of it, by the name that workers give.
  const store = async (name = id) => {
    if (!queues.has(name)) queues.set(name, queue(name));
    return queues.get(name)!;
  };
  return { id, artifacts, server, link, store, warnings };
}

// The names of the artifacts of the transport: the calls, with those that the coordinator deleted once it ran them,
// then the replies.
function uploads(artifacts: MemoryArtifacts, id: string) {
  const names = [...artifacts.artifacts.keys(), ...artifacts.deleted];
  return {
    calls: names.filter((name) => name.startsWith(`${id}-calls-1-c-`)),
    replies: names.filter((name) => name.startsWith(`${id}-calls-1-r-`)),
  };
}

describe('replyInterval', () => {
  it('doubles the wait between replies each time half of what is left is spent, and stops at the budget', () => {
    expect([0, 49, 50, 74, 75, 87, 88, 99].map((used) => replyInterval(used, 100, 1_000))).toEqual([
      1_000, 1_000, 2_000, 2_000, 4_000, 4_000, 8_000, 64_000,
    ]);
    expect(replyInterval(100, 100, 1_000)).toBeUndefined();
  });
});

describe('replyCapacityMs', () => {
  it('sums the waits between every reply of a budget', () => {
    expect(replyCapacityMs(4, 1_000)).toBe(1_000 + 1_000 + 2_000 + 4_000);
    expect(Math.floor(replyCapacityMs(475, 1_000) / 60_000)).toBe(36);
  });
});

describe('the artifacts transport', { timeout: 30_000 }, () => {
  it('runs a queue to the end for workers that reach it only through artifacts', async () => {
    const { id, artifacts, server, link, store } = transport();
    const tasks = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'fail-i'];
    await (await store()).fill(tasks, { batching: fixed(2), retries: 0 });
    server.start();
    const ran: string[][] = [];
    const worker = async () => {
      const shared = link();
      const result = await work(new ArtifactQueue(shared, id), {
        info: { job: 'test', runner: 'runner' },
        run: async (batch) => {
          ran.push(batch);
          await sleep(30);
          return { failed: batch.filter((task) => task.startsWith('fail')) };
        },
        heartbeatSeconds: 30,
        heartbeatIntervalMs: 1_000,
        pollMs: 20,
        log: () => {},
      });
      shared.close();
      return result;
    };
    const results = await Promise.all([worker(), worker()]);
    await server.stop();

    expect(ran.flat().sort()).toEqual([...tasks].sort());
    expect(results.flatMap((result) => result.failed)).toEqual(['fail-i']);
    const { results: final } = await (await store()).summary();
    expect(final).toMatchObject({ a: 'passed', 'fail-i': 'failed' });
    // Every call and every reply has a name of its own.
    const { calls, replies } = uploads(artifacts, id);
    expect(new Set(calls).size).toBe(calls.length);
    expect(replies.length).toBe(server.uploaded);
  });

  it('takes the next batch while a batch runs, and times each batch by how long it ran', async () => {
    const { id, server, link, store } = transport();
    await (await store()).fill(['a', 'b', 'c', 'd', 'e'], { batching: fixed(2), retries: 0 });
    server.start();
    const q = new ArtifactQueue(link(), id);
    const worker = await q.register({ job: 'test', runner: 'runner' }, 30);
    expect(await q.take(worker, fixed(2))).toEqual(['a', 'b']);
    // The next batch was asked for with the first, so the store holds it, in the second slot, before the first is
    // reported.
    await sleep(200);
    const client = connect(endpoint);
    expect(Object.keys(await client.hgetall(`${id}:started`)).sort()).toEqual([worker, `${worker}~1`]);
    client.disconnect();
    await sleep(100);
    await q.complete(worker, ['a', 'b'], [], 0);
    expect(await q.take(worker, fixed(2))).toEqual(['c', 'd']);
    await q.complete(worker, ['c', 'd'], [], 0);
    // A batch of one task means that the queue is nearly empty, so the worker takes no batch early after it.
    expect(await q.take(worker, fixed(2))).toEqual(['e']);
    await q.complete(worker, ['e'], [], 0);
    expect(await q.drained()).toBe(true);
    await server.stop();

    const batches = await (await store()).batches();
    expect(batches.map(({ tasks }) => tasks)).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
    // The first batch ran for about 300 milliseconds, from when it started, not from when the worker asked for it.
    expect(batches[0]!.seconds).toBeGreaterThanOrEqual(0.29);
    expect(batches[0]!.seconds).toBeLessThan(1);
  });

  it('sends no call that needs no answer alone, and gets no reply for it', async () => {
    const { id, artifacts, server, link, store } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const shared = link({ gatherMs: 50 });
    const q = new ArtifactQueue(shared, id);
    const worker = await q.register({ job: 'test', runner: 'runner' }, 30);
    const before = server.uploaded;
    // Heartbeats that wait to be sent give way to the last of them.
    await Promise.all([q.heartbeat(worker, 30), q.heartbeat(worker, 30), q.heartbeat(worker, 30)]);
    await sleep(300);
    expect(uploads(artifacts, id).calls).toHaveLength(2);
    expect(server.uploaded).toBe(before);
    await server.stop();
  });

  it('reaches the registry, to join a queue that the worker names', async () => {
    const { id, server, link } = transport();
    server.start();
    const registry = new ArtifactRegistry(link());
    expect(await registry.join('linux', { batch: '2' })).toEqual({ joined: true, settings: { batch: '2' } });
    expect(await registry.settings('linux')).toEqual({ batch: '2' });
    expect(await registry.isReady('linux')).toBe(false);
    const coordinator = new ValkeyRegistry(connect(endpoint), id);
    await coordinator.ready('linux');
    expect(await registry.isReady('linux')).toBe(true);
    coordinator.close();
    await server.stop();
  });

  it('lets workers call only what workers call, on queues of its coordinator', async () => {
    const { id, server, link } = transport();
    server.start();
    const shared = link();
    await expect(shared.call({ queue: id }, 'requeueLost', [], true)).rejects.toThrow(
      'Workers cannot call requeueLost on a queue.',
    );
    await expect(link().call({ queue: 'other' }, 'progress', [], true)).rejects.toThrow(
      `The coordinator ${id} holds no queue other.`,
    );
    await expect(link().call({ registry: true }, 'finish', [1], true)).rejects.toThrow(
      'Workers cannot call finish on the registry.',
    );
    await server.stop();
  });

  it('fails the next call after one that needed no answer failed', async () => {
    const { server, link } = transport();
    server.start();
    const shared = link();
    // A call that needs no answer returns at once, whatever comes of it.
    await new ArtifactQueue(shared, 'elsewhere').heartbeat('1', 30);
    await expect(new ArtifactQueue(shared, 'elsewhere').progress()).rejects.toThrow('holds no queue elsewhere');
    await expect(shared.call({ queue: 'elsewhere' }, 'progress', [], true)).rejects.toThrow('holds no queue elsewhere');
    // A queue reports without waiting even then, and its failure waits for a call that needs an answer.
    await expect(new ArtifactQueue(shared, 'elsewhere').heartbeat('1', 30)).resolves.toBeUndefined();
    await server.stop();
  });

  it('runs the calls of each worker in the order that it sent them, even when they come out of order', async () => {
    const { id, artifacts, server, link, store } = transport();
    await (await store()).fill(['a', 'b'], { batching: fixed(1), retries: 0 });
    const q = new ArtifactQueue(link({ gatherMs: 0 }), id);
    // Two calls go in two artifacts. The coordinator first sees only the second.
    const registered = q.register({ job: 'test', runner: 'runner' }, 30);
    await sleep(20);
    const progress = q.progress();
    await sleep(50);
    const [first] = uploads(artifacts, id).calls;
    const held = artifacts.artifacts.get(first!)!;
    artifacts.artifacts.delete(first!);
    await server.poll();
    expect((await (await store()).progress()).registered).toBe(0);
    artifacts.artifacts.set(first!, held);
    server.start();
    expect(await registered).toBe('1');
    expect((await progress).registered).toBe(1);
    await server.stop();
  });

  it('names a reply for every worker when it answers too many to name', async () => {
    const { id, artifacts, server, link, store } = transport({ replyMs: 1_000 });
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    // The first reply goes at once, then the rest wait for the next, which answers every worker in one.
    const workers = Array.from({ length: 20 }, () => new ArtifactQueue(link(), id));
    server.start();
    await workers[0]!.options();
    const all = await Promise.all(workers.map((worker) => worker.progress()));
    expect(all.every((progress) => progress.total === 1)).toBe(true);
    expect(uploads(artifacts, id).replies.at(-1)).toMatch(/-r-\d+-all$/);
    await server.stop();
  });

  it('answers the calls that wait when it stops, however recently it replied, which the worker waits for quietly', async () => {
    const { id, artifacts, server, link, store } = transport({ replyMs: 60_000 });
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    // The worker's own client, which counts how often it lists the run's artifacts.
    const client = artifacts.client();
    let lists = 0;
    const own = Object.create(client) as typeof client;
    own.listArtifacts = (...args: Parameters<typeof client.listArtifacts>) => {
      lists += 1;
      return client.listArtifacts(...args);
    };
    let stopped = false;
    const q = new ArtifactQueue(link({ artifacts: own, goneMs: 20, gone: async () => stopped }), id);
    const asked = Date.now();
    await q.options();
    // The reply says when the next can come at the earliest, a minute after the coordinator began to upload it.
    const [first] = uploads(artifacts, id).replies;
    const { nextAt } = await download<{ nextAt: number }>(client, artifacts.artifacts.get(first!)!.id);
    expect(nextAt).toBeGreaterThanOrEqual(asked + 60_000);
    expect(nextAt).toBeLessThanOrEqual(Date.now() + 60_000);
    // The reply said that the next comes in a minute, so the worker does not look for it before then.
    const progress = q.progress();
    await sleep(100);
    const quiet = lists;
    await sleep(200);
    expect(lists).toBe(quiet);
    await server.stop();
    stopped = true;
    expect((await progress).total).toBe(1);
  });

  it('fails at once when it has no replies left, and so does every worker that reads its last', async () => {
    const { id, server, link, store, warnings } = transport({ budget: 3 });
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const q = new ArtifactQueue(link(), id);
    await q.options();
    await q.drained();
    const why =
      "The coordinator uploaded 3 replies through the run's artifacts, as many as it may, so workers can no longer hear from it. Use a tunnel, such as tunnel: pinggy, for runs this long.";
    await expect(q.progress()).rejects.toThrow(why);
    await expect(q.drained()).rejects.toThrow(why);
    await expect(server.exhausted).rejects.toThrow(why);
    // A worker that starts later reads the last reply too, though it skips the replies before its first call.
    await expect(new ArtifactQueue(link(), id).progress()).rejects.toThrow(why);
    await server.stop();
    expect(server.uploaded).toBe(3);
    expect(warnings).toEqual([]);
  });

  it('deletes the calls that it ran, so that the run keeps few artifacts', async () => {
    const { id, artifacts, server, link, store, warnings } = transport();
    await (await store()).fill(['a', 'b'], { batching: fixed(1), retries: 0 });
    server.start();
    const q = new ArtifactQueue(link(), id);
    const worker = await q.register({ job: 'test', runner: 'runner' }, 30);
    expect(await q.take(worker, fixed(1))).toEqual(['a']);
    expect((await q.progress()).total).toBe(2);
    await server.stop();
    // Every call ran and is gone, and the replies stay for the workers to read.
    const left = [...artifacts.artifacts.keys()];
    expect(left.filter((name) => name.includes('-c-'))).toEqual([]);
    expect(left.filter((name) => name.includes('-r-')).length).toBeGreaterThan(0);
    expect(artifacts.deleted).toHaveLength(uploads(artifacts, id).calls.length);
    expect(warnings).toEqual([]);
  });

  it('tries again to delete a call that GitHub does not find yet, and leaves one that it never finds', async () => {
    const { id, artifacts, server, link, store, warnings } = transport({ discardMs: 5 });
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    // The first call is found at the third try, and the second never.
    artifacts.notFound = 2;
    server.start();
    const q = new ArtifactQueue(link(), id);
    expect((await q.progress()).total).toBe(1);
    await vi.waitFor(() => expect(artifacts.deleted).toHaveLength(1), { timeout: 10_000, interval: 5 });
    artifacts.notFound = 5;
    expect((await q.progress()).total).toBe(1);
    await vi.waitFor(() => expect(artifacts.notFound).toBe(0), { timeout: 10_000, interval: 5 });
    // It still deletes the calls that follow.
    expect((await q.progress()).total).toBe(1);
    await vi.waitFor(() => expect(artifacts.deleted).toHaveLength(2), { timeout: 10_000, interval: 5 });
    await server.stop();
    expect(warnings).toEqual([]);
  });

  it('keeps the calls that it cannot delete, and says so once', async () => {
    const { id, artifacts, server, link, store, warnings } = transport();
    artifacts.undeletable = true;
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const q = new ArtifactQueue(link(), id);
    const worker = await q.register({ job: 'test', runner: 'runner' }, 30);
    expect(await q.take(worker, fixed(1))).toEqual(['a']);
    expect((await q.progress()).total).toBe(1);
    await server.stop();
    expect(artifacts.deleted).toEqual([]);
    expect(warnings).toEqual([
      "Could not delete the calls of workers that ran, so the run's artifacts add up: Resource not accessible by integration",
    ]);
  });

  it('warns when the run has half of the artifacts that GitHub lists, and fails when it has them all', async () => {
    const { id, artifacts, server, link, store, warnings } = transport({ runArtifacts: 6 });
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    const q = new ArtifactQueue(link(), id);
    // Artifacts of other jobs count too, since the list is the run's.
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-test-'));
    await writeFile(join(dir, 'other.txt'), 'other');
    for (const name of ['one', 'two']) await artifacts.uploadArtifact(name, [join(dir, 'other.txt')], dir);
    server.start();
    // Its reply makes three, since the call is deleted once it ran.
    expect((await q.progress()).total).toBe(1);
    await vi.waitFor(() => expect(warnings).toHaveLength(1), { timeout: 10_000, interval: 5 });
    const fewer =
      'Each worker uploads one for each batch of each process and for each heartbeat, so use fewer workers or processes, larger batches or a longer heartbeat and lease, or a tunnel, such as tunnel: pinggy.';
    expect(warnings[0]).toMatch(
      /^The run has [3-5] of the 6 artifacts that GitHub lists for a run, after about 1 minute\(s\)\. Once it has them all, the coordinator sees no more calls of workers and fails\. /,
    );
    expect(warnings[0]!.endsWith(fewer)).toBe(true);
    for (const name of ['three', 'four', 'five']) await artifacts.uploadArtifact(name, [join(dir, 'other.txt')], dir);
    await expect(server.exhausted).rejects.toThrow(
      `The run has 6 artifacts, as many as GitHub lists for a run, so the coordinator can no longer see the calls of workers. ${fewer}`,
    );
    await server.stop();
    // It said so once.
    expect(warnings).toHaveLength(1);
  });

  it('skips the replies uploaded before its first call, so a worker that starts late downloads none of them', async () => {
    const { id, artifacts, server, link, store } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const early = new ArtifactQueue(link(), id);
    for (let i = 0; i < 5; i += 1) await early.progress();
    const before = new Set([...artifacts.artifacts.values()].map(({ id: artifactId }) => artifactId));
    const downloaded: number[] = [];
    const client = artifacts.client();
    const own = Object.create(client) as typeof client;
    own.downloadArtifact = (artifactId: number, options?: Parameters<typeof client.downloadArtifact>[1]) => {
      downloaded.push(artifactId);
      return client.downloadArtifact(artifactId, options);
    };
    expect((await new ArtifactQueue(link({ artifacts: own }), id).progress()).total).toBe(1);
    expect(downloaded.length).toBeGreaterThan(0);
    expect(downloaded.filter((artifactId) => before.has(artifactId))).toEqual([]);
    await server.stop();
  });

  it('downloads replies that piled up several at a time, and reads them in order', async () => {
    const { id, artifacts, server, link, store } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const client = artifacts.client();
    let downloading = 0;
    let most = 0;
    const own = Object.create(client) as typeof client;
    own.downloadArtifact = async (artifactId: number, options?: Parameters<typeof client.downloadArtifact>[1]) => {
      most = Math.max(most, (downloading += 1));
      await sleep(20);
      downloading -= 1;
      return client.downloadArtifact(artifactId, options);
    };
    const q = new ArtifactQueue(link({ artifacts: own }), id);
    await q.options();
    // Twenty replies for every worker that come while this one waits for none, with nothing for it.
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-test-'));
    await writeFile(join(dir, 'calls.json'), '{}');
    for (let n = 1_000; n < 1_020; n += 1) {
      await artifacts.uploadArtifact(`${id}-calls-1-r-${n}-all`, [join(dir, 'calls.json')], dir);
    }
    expect((await q.progress()).total).toBe(1);
    expect(most).toBe(8);
    await server.stop();
  });

  it('keeps the mark of a worker that stands by for as long as a few round trips take', async () => {
    const { id, server, link, store } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const q = new ArtifactQueue(link(), id);
    const worker = await q.register({ job: 'test', runner: 'runner' }, 30);
    const asked = Date.now();
    expect(await q.standby(worker, 1)).toBe(true);
    const client = connect(endpoint);
    const until = Number(await client.zscore(`${id}:standby`, worker));
    client.disconnect();
    // A second, and three round trips of 5 seconds and twice the wait between replies.
    expect(until - asked).toBeGreaterThan(16_000);
    expect(until - asked).toBeLessThan(18_000);
    await server.stop();
  });

  it("warns once while it cannot list the run's artifacts, and answers once it can again", async () => {
    const { id, artifacts, server, link, store, warnings } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    const flaky = artifacts.client();
    const failing = Object.create(flaky) as typeof flaky;
    let down = true;
    failing.listArtifacts = (...args: Parameters<typeof flaky.listArtifacts>) =>
      down ? Promise.reject(new Error('The artifact service is unavailable.')) : flaky.listArtifacts(...args);
    const coordinator = new ArtifactServer({ ...serverOptions(server), artifacts: failing });
    coordinator.start();
    await sleep(100);
    down = false;
    expect((await new ArtifactQueue(link(), id).progress()).total).toBe(1);
    await coordinator.stop();
    expect(warnings).toEqual(['Could not answer the calls of workers: The artifact service is unavailable.']);
  });

  it('names each worker with 8 random bytes', () => {
    const { link } = transport();
    expect(link().client).toMatch(/^[0-9a-f]{16}$/);
  });

  it('stops waiting when the coordinator finished without answering', async () => {
    const { id, link } = transport();
    let asked = 0;
    const q = new ArtifactQueue(
      link({
        goneMs: 20,
        goneGraceMs: 50,
        gone: async () => {
          asked += 1;
          return asked > 1;
        },
      }),
      id,
    );
    await expect(q.options()).rejects.toThrow('The coordinator finished before it answered this worker.');
    expect(asked).toBe(2);
  });

  it('still takes an answer that comes just after the coordinator finished', async () => {
    const { id, server, link, store } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    const q = new ArtifactQueue(link({ goneMs: 20, goneGraceMs: 5_000, gone: async () => true }), id);
    const progress = q.progress();
    await sleep(200);
    server.start();
    expect((await progress).total).toBe(1);
    await server.stop();
  });

  it('answers a finish in the next reply, however recently it replied', async () => {
    const { id, server, link, store } = transport({ replyMs: 60_000 });
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const q = new ArtifactQueue(link(), id);
    const worker = await q.register({ job: 'test', runner: 'runner' }, 30);
    const started = Date.now();
    expect(await q.finish(worker)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
    await server.stop();
  });

  it('ignores an answer that comes again', async () => {
    const { id, artifacts, server, link, store } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const shared = link();
    const q = new ArtifactQueue(shared, id);
    expect((await q.progress()).total).toBe(1);
    // The answer to the first call again, as a reply holds when its upload failed although it was uploaded.
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-test-'));
    await writeFile(join(dir, 'calls.json'), JSON.stringify({ answers: { [shared.client]: [{ n: 1, value: {} }] } }));
    await artifacts.uploadArtifact(`${id}-calls-1-r-999-${shared.client}`, [join(dir, 'calls.json')], dir);
    expect((await q.progress()).total).toBe(1);
    expect((await q.progress()).total).toBe(1);
    await server.stop();
  });

  it("runs every call of a poll before the next, even when another worker's cannot be downloaded", async () => {
    const { id, artifacts, server, link, store } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    const slow = link({ gatherMs: 0 });
    const broken = link({ gatherMs: 0 });
    void slow.call({ queue: id }, 'register', [{ job: 'test', runner: 'runner' }, 30], false);
    void broken.call({ queue: id }, 'progress', [], false);
    await sleep(50);
    const { calls } = uploads(artifacts, id);
    const idOf = (client: string) => artifacts.artifacts.get(calls.find((name) => name.includes(client))!)!.id;
    const [slowId, brokenId] = [idOf(slow.client), idOf(broken.client)];
    const downloadArtifact = artifacts.downloadArtifact.bind(artifacts);
    let failing = true;
    artifacts.downloadArtifact = async (artifact, options) => {
      if (artifact === brokenId && failing) {
        failing = false;
        throw new Error('The artifact service is unavailable.');
      }
      if (artifact === slowId) await sleep(200);
      return downloadArtifact(artifact, options);
    };
    await expect(server.poll()).rejects.toThrow('The artifact service is unavailable.');
    await server.poll();
    expect((await (await store()).progress()).registered).toBe(1);
    slow.close();
    broken.close();
    await server.stop();
  });

  it('puts back a batch taken early that the worker did not run, when it finishes or the queue stopped', async () => {
    const { id, server, link, store } = transport();
    await (await store()).fill(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], { batching: fixed(2), retries: 0, bail: 1 });
    server.start();
    const client = connect(endpoint);
    try {
      const first = new ArtifactQueue(link(), id);
      const one = await first.register({ job: 'test', runner: 'runner' }, 30);
      expect(await first.take(one, fixed(2))).toEqual(['a', 'b']);
      await first.complete(one, ['a', 'b'], [], 0);
      // The worker finishes without running the batch that it took early.
      expect(await first.finish(one)).toEqual([]);
      await sleep(100);
      expect(await client.lrange(`${id}:queue`, 0, -1)).toEqual(['c', 'd', 'e', 'f', 'g', 'h']);
      expect(await client.lrange(`${id}:inflight:${one}`, 0, -1)).toEqual([]);

      const second = new ArtifactQueue(link(), id);
      const two = await second.register({ job: 'test', runner: 'runner' }, 30);
      expect(await second.take(two, fixed(2))).toEqual(['c', 'd']);
      // A failure stops the queue, which the next reply says, so the batch taken early does not run.
      await second.complete(two, ['c', 'd'], ['c'], 0);
      expect(await second.drained()).toBe(true);
      expect(await second.take(two, fixed(2))).toEqual([]);
      await second.finish(two);
      await sleep(100);
      expect(await client.lrange(`${id}:inflight:${two}`, 0, -1)).toEqual([]);
    } finally {
      client.disconnect();
    }
    await server.stop();
  });

  it('warns when the worker has uploaded most of the artifacts that it may', async () => {
    const { id, artifacts, link } = transport();
    const warnings: string[] = [];
    const shared = link({ gatherMs: 0, uploads: 5, warn: (line) => void warnings.push(line) });
    // A heartbeat replaces one that was not sent yet, so each waits for the upload of the one before it.
    const sent = (count: number) =>
      vi.waitFor(() => expect(uploads(artifacts, id).calls).toHaveLength(count), { timeout: 10_000, interval: 5 });
    for (let i = 1; i <= 5; i += 1) {
      await new ArtifactQueue(shared, id).heartbeat('1', 30);
      await sent(i);
    }
    expect(warnings).toEqual([
      'This worker uploaded 4 of the 5 artifacts that a job may upload, so it fails if it runs much longer. Each batch of each process and each heartbeat costs one, so use larger batches, fewer processes or a longer heartbeat and lease for longer runs.',
    ]);
    // The sixth would be one too many, so it fails the worker's next call.
    await new ArtifactQueue(shared, id).heartbeat('1', 30);
    await expect(new ArtifactQueue(shared, id).progress()).rejects.toThrow(
      'This worker uploaded all 5 artifacts that a job may upload, so it cannot reach the coordinator any more. Each batch of each process and each heartbeat costs one, so use larger batches, fewer processes or a longer heartbeat and lease, or a tunnel, such as tunnel: pinggy, for runs this long.',
    );
  });

  it('fails every call once it cannot send one', async () => {
    const { id, artifacts, link } = transport();
    const client = artifacts.client();
    client.uploadArtifact = () => Promise.reject(new Error('The artifact service is unavailable.'));
    const q = new ArtifactQueue(link({ artifacts: client }), id);
    await expect(q.options()).rejects.toThrow(
      'Could not send calls to the coordinator: The artifact service is unavailable.',
    );
    await expect(q.progress()).rejects.toThrow('Could not send calls');
  });

  it('keeps the answers for the next reply when one cannot be uploaded', async () => {
    const { id, artifacts, server, link, store, warnings } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    const upload = artifacts.uploadArtifact.bind(artifacts);
    let failing = true;
    // The coordinator's own uploads fail once.
    const serverArtifacts = artifacts.client();
    const failingClient = Object.create(serverArtifacts) as typeof serverArtifacts;
    failingClient.uploadArtifact = (...args: Parameters<typeof upload>) => {
      if (failing) {
        failing = false;
        return Promise.reject(new Error('The artifact service is unavailable.'));
      }
      return upload(...args);
    };
    const flaky = new ArtifactServer({ ...serverOptions(server), artifacts: failingClient });
    flaky.start();
    expect((await new ArtifactQueue(link(), id).progress()).total).toBe(1);
    await flaky.stop();
    expect(warnings).toEqual(['Could not answer the calls of workers: The artifact service is unavailable.']);
  });

  it('reads replies in order when several come between two looks, and skips one that holds nothing for it', async () => {
    const { id, artifacts, server, link, store } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    // A reply for every worker that holds nothing for this one.
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-test-'));
    await writeFile(join(dir, 'calls.json'), '{}');
    await artifacts.uploadArtifact(`${id}-calls-1-r-0-all`, [join(dir, 'calls.json')], dir);
    const q = new ArtifactQueue(link({ pollMs: 400, gatherMs: 0 }), id);
    const progress = q.progress();
    await sleep(50);
    const drained = q.drained();
    server.start();
    expect((await progress).total).toBe(1);
    expect(await drained).toBe(false);
    expect(uploads(artifacts, id).replies.length).toBeGreaterThanOrEqual(3);
    expect(await q.failedTasks('1')).toEqual([]);
    await server.stop();
  });

  it('reports a batch that it did not take as taken in the first slot, and fails a batch taken early on failure', async () => {
    const { id, server, link, store } = transport();
    await (await store()).fill(['a', 'b', 'c', 'd'], { batching: fixed(2), retries: 0 });
    server.start();
    const shared = link();
    const q = new ArtifactQueue(shared, id);
    const worker = await q.register({ job: 'test', runner: 'runner' }, 30);
    expect(await q.take(worker, fixed(2))).toEqual(['a', 'b']);
    // Process 2 took nothing, so its report is the first slot's, untimed by the worker.
    await q.complete(worker, ['a'], [], 0, { process: 2 });
    // The batch taken early fails when the transport does.
    shared.close();
    await expect(q.take(worker, fixed(2))).rejects.toThrow('The transport is closed.');
    await server.stop();
  });

  it('closes its connections when it stops, and warns when it cannot answer the last calls', async () => {
    const { id, artifacts, server, link, store, warnings } = transport();
    await (await store()).fill(['a'], { batching: fixed(1), retries: 0 });
    server.start();
    const q = new ArtifactQueue(link(), id);
    await q.options();
    await new ArtifactRegistry(link()).isReady('linux');
    artifacts.listArtifacts = () => Promise.reject(new Error('The artifact service is unavailable.'));
    await server.stop();
    expect(warnings).toContain('Could not answer the last calls of workers: The artifact service is unavailable.');
    // Its connections are closed, so a store that it reached fails.
    const internals = server as unknown as { queues: Map<string, Promise<Queue>>; registry: Promise<Registry> };
    await expect((await internals.queues.get(id)!).progress()).rejects.toThrow('Connection is closed.');
    await expect((await internals.registry).joined()).rejects.toThrow('Connection is closed.');
  });

  it('fails the calls to a store that it cannot reach', async () => {
    const unreachable = () => Promise.reject(new Error('The store does not answer.'));
    const { id, server, link } = transport({ queue: unreachable, registry: unreachable });
    server.start();
    await expect(new ArtifactQueue(link(), id).progress()).rejects.toThrow('The store does not answer.');
    await expect(new ArtifactRegistry(link()).isReady('linux')).rejects.toThrow('The store does not answer.');
    await server.stop();
  });

  it('downloads an artifact that the list named before it was ready', async () => {
    const artifacts = new MemoryArtifacts();
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-test-'));
    await writeFile(join(dir, 'calls.json'), '{"ok":true}');
    const { id } = await artifacts.uploadArtifact('one', [join(dir, 'calls.json')], dir);
    artifacts.notReady.add(id);
    expect(await download(artifacts.client(), id, 2, 1)).toEqual({ ok: true });
    artifacts.notReady.add(id);
    await expect(download(artifacts.client(), id, 1, 1)).rejects.toThrow(`No artifacts found for ID: ${id}`);
    await expect(download(artifacts.client(), 99, 3, 1)).rejects.toThrow();
  });

  it('lets workers call every method that the worker sends, and no other', () => {
    // The methods of a class that send a call, which are all but the class's own.
    const sent = (prototype: object) =>
      Object.getOwnPropertyNames(prototype)
        .filter((name) => !['constructor', 'ask', 'tell', 'close'].includes(name))
        .sort();
    expect(sent(ArtifactQueue.prototype)).toEqual([...QUEUE_METHODS].sort());
    expect(sent(ArtifactRegistry.prototype)).toEqual([...REGISTRY_METHODS].sort());
  });

  it('fails the calls of a transport that closed', async () => {
    const shared = transport().link();
    const q = new ArtifactQueue(shared, 'q');
    const registry = new ArtifactRegistry(shared);
    q.close();
    registry.close();
    shared.close();
    await expect(q.progress()).rejects.toThrow('The transport is closed.');
  });
});

// The options that a server was made with, to make another like it.
function serverOptions(server: ArtifactServer): ServerOptions {
  return (server as unknown as { options: ServerOptions }).options;
}
