import { afterAll, describe, expect, it } from 'vitest';
import { queueKey, type Queue, type QueueSettings, type Registry } from '../src/queue.js';
import { coordinateQueues, type Opened } from '../src/queues.js';
import { queueOptions } from '../src/settings.js';
import { MemoryRegistry } from '../src/stores/memory.js';
import { connect, connectValkeyRegistry, ValkeyRegistry } from '../src/stores/valkey.js';
import { work } from '../src/worker.js';
import { endpoint, fixed, prefix, queue } from './valkey.js';

const registries: ValkeyRegistry[] = [];

function valkeyRegistry(id: string): ValkeyRegistry {
  const created = new ValkeyRegistry(connect(endpoint), id);
  registries.push(created);
  return created;
}

afterAll(() => registries.forEach((created) => created.close()));

describe('queueKey', () => {
  it('is the id for workers that name no queue, and the id and the queue otherwise', () => {
    expect(queueKey('bored-ci', undefined, '/')).toBe('bored-ci');
    expect(queueKey('bored-ci', 'windows', '/')).toBe('bored-ci/windows');
    expect(queueKey('bored-ci', 'windows', '-')).toBe('bored-ci-windows');
  });
});

// Every store runs the same tests, except those of Valkey's keys and connection.
const REGISTRIES: [string, (id: string) => Registry][] = [
  ['ValkeyRegistry', valkeyRegistry],
  ['MemoryRegistry', () => new MemoryRegistry()],
];

describe.each(REGISTRIES)('%s', (kind, registry) => {
  const valkey = kind === 'ValkeyRegistry';

  it('lets queues join until the coordinator has as many as it expects', async () => {
    const r = registry(prefix());
    await r.limit(2);
    expect(await r.joined()).toEqual([]);
    expect(await r.join('windows')).toEqual({ joined: true, settings: {} });
    expect(await r.join('linux')).toEqual({ joined: true, settings: {} });
    expect(await r.join('windows')).toEqual({ joined: true, settings: {} });
    expect(await r.join('macos')).toEqual({ joined: false, reason: 'full', queues: ['linux', 'windows'] });
    expect(await r.joined()).toEqual(['linux', 'windows']);
  });

  it.runIf(valkey)('keeps its keys apart from those of a queue named registry', async () => {
    const id = prefix();
    const r = registry(id);
    await r.limit(1);
    expect(await r.join('registry')).toEqual({ joined: true, settings: {} });
    const q = queue(queueKey(id, 'registry', '/'));
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    expect(await r.joined()).toEqual(['registry']);
    expect((await q.progress()).total).toBe(1);
  });

  it('keeps the settings of the first worker of a queue, and tells them to its other workers', async () => {
    const r = registry(prefix());
    expect(await r.settings('linux')).toEqual({});
    expect(await r.join('linux', { workers: '5', batch: 'auto:5' })).toEqual({
      joined: true,
      settings: { workers: '5', batch: 'auto:5' },
    });
    expect(await r.join('linux', { workers: '2' })).toEqual({
      joined: true,
      settings: { workers: '5', batch: 'auto:5' },
    });
    expect(await r.join('linux')).toEqual({ joined: true, settings: { workers: '5', batch: 'auto:5' } });
    expect(await r.join('windows')).toEqual({ joined: true, settings: {} });
    expect(await r.settings('linux')).toEqual({ workers: '5', batch: 'auto:5' });
    expect(await r.settings('windows')).toEqual({});
  });

  it('tells workers when the coordinator has filled a queue', async () => {
    const r = registry(prefix());
    await r.join('linux');
    expect(await r.isReady('linux')).toBe(false);
    await r.ready('linux');
    expect(await r.isReady('linux')).toBe(true);
    expect(await r.isReady('windows')).toBe(false);
  });

  it('finishes unless a queue has joined that the coordinator does not know of', async () => {
    const r = registry(prefix());
    await r.join('linux');
    expect(await r.finish(0)).toBe(false);
    expect(await r.join('windows')).toEqual({ joined: true, settings: {} });
    expect(await r.finish(2)).toBe(true);
    expect(await r.join('macos')).toEqual({ joined: false, reason: 'finished', queues: ['linux', 'windows'] });
    // A worker of a queue that joined before may still ask for it.
    expect(await r.join('linux')).toEqual({ joined: true, settings: {} });
  });

  it.runIf(valkey)('connects once Valkey answers, and fails when it does not', async () => {
    const connected = await connectValkeyRegistry(endpoint, prefix(), 5_000);
    expect(await connected.joined()).toEqual([]);
    connected.close();
    await expect(connectValkeyRegistry({ host: '127.0.0.1', port: 1 }, 'none', 300)).rejects.toThrow(
      'Valkey did not answer within 0s',
    );
  });
});

const TASKS = ['a', 'b', 'c'];
const workOptions = { heartbeatSeconds: 30, heartbeatIntervalMs: 50, pollMs: 20, log: () => {} };

// A coordinator with an id, the queue of workers that name none, filled, and what it takes to coordinate its queues.
async function coordinator(tasks = TASKS) {
  const id = prefix();
  const unnamed = queue(id);
  await unnamed.fill(tasks, { batching: fixed(1), retries: 0 });
  const lines: string[] = [];
  const opened: string[] = [];
  return {
    id,
    unnamed,
    lines,
    opened,
    options: {
      registry: valkeyRegistry(id),
      unnamed: { queue: unnamed } as Opened,
      // As the coordinator does, with its options except where the first worker of the queue gave its own.
      open: async (name: string) => {
        opened.push(name);
        const named = queue(queueKey(id, name, '/'));
        const options = queueOptions({ batching: fixed(1), retries: 0 }, await valkeyRegistry(id).settings(name));
        await named.fill(tasks, options);
        return { queue: named as Queue, ...(options.workers === undefined ? {} : { workers: options.workers }) };
      },
      tasks: tasks.length,
      timeoutMs: 10_000,
      pollMs: 20,
      signalSeconds: 1,
      log: (name: string | undefined) => (line: string) => lines.push(name === undefined ? line : `[${name}] ${line}`),
    },
  };
}

// A worker that asks the coordinator for a queue, waits until it is filled, and runs its tasks.
async function worker(id: string, name: string, failing: string[] = [], settings: QueueSettings = {}) {
  const r = valkeyRegistry(id);
  expect(await r.join(name, settings)).toEqual({ joined: true, settings });
  while (!(await r.isReady(name))) await new Promise((resolve) => setTimeout(resolve, 10));
  return work(queue(queueKey(id, name, '/')), {
    ...workOptions,
    info: { job: name, runner: name },
    run: async (batch) => ({ failed: batch.filter((task) => failing.includes(task)) }),
  });
}

describe('coordinateQueues', () => {
  it('fills a queue for each name that workers ask for, and waits for as many as it expects', async () => {
    const { id, options, opened, lines } = await coordinator();
    await options.registry.limit(2);
    const coordinating = coordinateQueues({ ...options, expected: 2 });
    const linux = await worker(id, 'linux', ['b']);
    // The first queue is done, and the coordinator waits for the other.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const windows = await worker(id, 'windows');
    const { held, missing } = await coordinating;
    expect(missing).toBeUndefined();
    expect(opened).toEqual(['linux', 'windows']);
    expect(linux.tasks.sort()).toEqual(TASKS);
    expect(linux.failed).toEqual(['b']);
    expect(windows.tasks.sort()).toEqual(TASKS);
    expect(held.map(({ name, outcome }) => [name, outcome])).toEqual([
      ['linux', { ok: true, message: 'Completed 3 task(s) on 1 worker(s).' }],
      ['windows', { ok: true, message: 'Completed 3 task(s) on 1 worker(s).' }],
    ]);
    expect(lines).toContain('[windows] Completed 3 of 3 task(s); 1 of 1 worker(s) finished.');
    expect(await options.registry.join('macos')).toEqual({
      joined: false,
      reason: 'finished',
      queues: ['linux', 'windows'],
    });
  });

  it('fills each queue with the settings of its workers, and waits for as many workers as each says', async () => {
    const { id, options, lines } = await coordinator(['a', 'b', 'c', 'd']);
    const coordinating = coordinateQueues({ ...options, expected: 2 });
    const settings = { workers: '2', batch: '2', retries: '1', bail: '3', standby: '1' };
    const linux = await Promise.all([worker(id, 'linux', [], settings), worker(id, 'linux', [], settings)]);
    const windows = await worker(id, 'windows');
    const { held } = await coordinating;
    expect(linux.flatMap(({ tasks }) => tasks).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(windows.tasks).toHaveLength(4);
    expect(held.map(({ name, opened: { workers }, outcome }) => [name, workers, outcome])).toEqual([
      ['linux', 2, { ok: true, message: 'Completed 4 task(s) on 2 worker(s).' }],
      ['windows', undefined, { ok: true, message: 'Completed 4 task(s) on 1 worker(s).' }],
    ]);
    expect(await queue(queueKey(id, 'linux', '/')).options()).toMatchObject({
      batching: fixed(2),
      retries: 1,
      workers: 2,
      bail: 3,
    });
    expect(await queue(queueKey(id, 'windows', '/')).options()).toEqual({ batching: fixed(1), retries: 0 });
    expect(lines).toContain('[linux] Completed 4 of 4 task(s); 2 of 2 worker(s) finished.');
  });

  it('finishes when every queue it has heard from is done, without a number to expect', async () => {
    const { id, options } = await coordinator();
    const coordinating = coordinateQueues(options);
    await worker(id, 'linux');
    const { held, missing } = await coordinating;
    expect(missing).toBeUndefined();
    expect(held.map(({ name }) => name)).toEqual(['linux']);
    // Workers that ask for another queue after that hear that the coordinator finished without it.
    expect(await options.registry.join('windows')).toEqual({ joined: false, reason: 'finished', queues: ['linux'] });
  });

  it('coordinates the queue of workers that name none, as a coordinator with one queue does', async () => {
    const { unnamed, options, opened } = await coordinator();
    const coordinating = coordinateQueues({ ...options, unnamed: { ...options.unnamed, workers: 1 } });
    const result = await work(unnamed, {
      ...workOptions,
      info: { job: 'worker', runner: '1' },
      run: async () => ({ failed: [] }),
    });
    expect(result.tasks.sort()).toEqual(TASKS);
    const { held } = await coordinating;
    expect(opened).toEqual([]);
    expect(held).toEqual([
      {
        opened: { ...options.unnamed, workers: 1 },
        outcome: { ok: true, message: 'Completed 3 task(s) on 1 worker(s).' },
      },
    ]);
  });

  it('finishes at once without tasks, and fills a queue that asks in the meantime', async () => {
    const empty = await coordinator([]);
    const { held } = await coordinateQueues(empty.options);
    expect(held.map(({ name, outcome }) => [name, outcome.ok])).toEqual([[undefined, true]]);
    const asked = await coordinator([]);
    await asked.options.registry.join('linux');
    expect((await coordinateQueues(asked.options)).held.map(({ name }) => name)).toEqual(['linux']);
  });

  it('times out when it hears from fewer queues than it expects', async () => {
    const { id, options } = await coordinator();
    const coordinating = coordinateQueues({ ...options, expected: 2, timeoutMs: 1_500 });
    await worker(id, 'linux');
    const { held, missing } = await coordinating;
    expect(missing).toBe('Timed out having heard from 1 of 2 queue(s).');
    expect(held.map(({ name, outcome }) => [name, outcome.ok])).toEqual([['linux', true]]);
  });

  it('counts the timeout for each queue from its first worker when it has a wait', async () => {
    const { id, options } = await coordinator();
    const coordinating = coordinateQueues({ ...options, expected: 2, timeoutMs: 600, waitMs: 8_000 });
    await worker(id, 'linux');
    // The second queue starts after the timeout would have passed without a wait.
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    await worker(id, 'windows');
    const { held, missing } = await coordinating;
    expect(missing).toBeUndefined();
    expect(held.map(({ name, outcome }) => [name, outcome.ok])).toEqual([
      ['linux', true],
      ['windows', true],
    ]);
  });

  it('refuses queues that join after the wait is over, while another still runs', async () => {
    const { id, options } = await coordinator();
    // The first queue has no worker, so it runs until its timeout, which is well after the wait.
    await options.registry.limit(2);
    await options.registry.join('linux');
    let over = 0;
    const coordinating = coordinateQueues({
      ...options,
      expected: 2,
      timeoutMs: 3_000,
      waitMs: 300,
      onWaitOver: async () => void (over += 1),
    });
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(over).toBe(1);
    expect(await valkeyRegistry(id).join('macos')).toEqual({ joined: false, reason: 'finished', queues: ['linux'] });
    const { held, missing, waited } = await coordinating;
    expect(missing).toBe('Timed out having heard from 1 of 2 queue(s).');
    expect(waited).toBe(true);
    expect(held.map(({ name, outcome }) => [name, outcome.ok])).toEqual([['linux', false]]);
  });

  it('stops waiting for queues that do not start after the wait', async () => {
    const { id, options } = await coordinator();
    const started = Date.now();
    const coordinating = coordinateQueues({ ...options, expected: 2, timeoutMs: 10_000, waitMs: 400 });
    await worker(id, 'linux');
    const { held, missing } = await coordinating;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(missing).toBe('Timed out having heard from 1 of 2 queue(s).');
    expect(held.map(({ name, outcome }) => [name, outcome.ok])).toEqual([['linux', true]]);
  });

  it('times out a queue that started with no worker finishing, after the timeout and not the wait', async () => {
    const { options } = await coordinator();
    await options.registry.join('linux');
    const started = Date.now();
    const { held, missing } = await coordinateQueues({ ...options, expected: 1, timeoutMs: 200, waitMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(missing).toBeUndefined();
    expect(held.map(({ name, outcome }) => [name, outcome.ok])).toEqual([['linux', false]]);
  });

  it('gives up after the wait, not after the timeout, when no worker comes and it expects no number of queues', async () => {
    const { options } = await coordinator();
    const started = Date.now();
    const { missing } = await coordinateQueues({
      ...options,
      unnamed: { ...options.unnamed, workers: 2 },
      timeoutMs: 20_000,
      waitMs: 300,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(missing).toBeUndefined();
  });

  it('waits for fewer queues when others finished in an earlier attempt, as for a rerun of the failed jobs', async () => {
    const { id, options } = await coordinator();
    const coordinating = coordinateQueues({
      ...options,
      expected: 3,
      finishedBefore: new Set(['linux', 'windows']),
      graceMs: 0,
    });
    await worker(id, 'macos');
    const { held, missing } = await coordinating;
    expect(missing).toBeUndefined();
    expect(held.map(({ name, outcome }) => [name, outcome.ok])).toEqual([['macos', true]]);
  });

  it('waits for a queue that passed before and starts again, as for a rerun of every job', async () => {
    const { id, options } = await coordinator();
    const coordinating = coordinateQueues({ ...options, expected: 2, finishedBefore: new Set(['linux']) });
    // The queue that failed starts with one that passed before, which a rerun of every job runs again.
    await options.registry.join('macos');
    await options.registry.join('linux');
    await Promise.all([worker(id, 'macos'), worker(id, 'linux')]);
    const { held, missing } = await coordinating;
    expect(missing).toBeUndefined();
    expect(held.map(({ name }) => name).sort()).toEqual(['linux', 'macos']);
  });

  it('waits only for the queues that start again of those that passed before', async () => {
    const { id, options } = await coordinator();
    const coordinating = coordinateQueues({
      ...options,
      expected: 3,
      finishedBefore: new Set(['linux', 'windows']),
      graceMs: 0,
    });
    // A job of linux failed although its queue passed, so it runs again, and windows does not.
    await options.registry.join('linux');
    await options.registry.join('macos');
    await Promise.all([worker(id, 'linux'), worker(id, 'macos')]);
    const { held, missing } = await coordinating;
    expect(missing).toBeUndefined();
    expect(held.map(({ name }) => name).sort()).toEqual(['linux', 'macos']);
  });

  it('lets queues that passed before join for as long as its wait', async () => {
    const { id, options } = await coordinator();
    const started = Date.now();
    const coordinating = coordinateQueues({
      ...options,
      expected: 2,
      finishedBefore: new Set(['linux']),
      waitMs: 20_000,
    });
    await worker(id, 'macos');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await worker(id, 'linux');
    const { held, missing } = await coordinating;
    expect(missing).toBeUndefined();
    expect(held.map(({ name }) => name).sort()).toEqual(['linux', 'macos']);
    // Every queue that it expects is done, so it does not wait any longer.
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('keeps the registry open for the grace period when it waits for fewer queues, and counts the unnamed queue', async () => {
    const { id, options } = await coordinator();
    const started = Date.now();
    // The queue of workers that name none finished before, and the one that failed runs alone.
    const coordinating = coordinateQueues({ ...options, expected: 2, finishedBefore: new Set(['']), graceMs: 600 });
    await worker(id, 'macos');
    const { held } = await coordinating;
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
    expect(held.map(({ name }) => name)).toEqual(['macos']);
  });

  it('times out as a coordinator with one queue does when no worker comes', async () => {
    const { options } = await coordinator();
    const unnamed = { ...options.unnamed, workers: 2 };
    const { held, missing } = await coordinateQueues({ ...options, unnamed, timeoutMs: 100 });
    expect(missing).toBeUndefined();
    expect(held).toEqual([
      {
        opened: unnamed,
        outcome: { ok: false, message: 'Timed out with 0 of 2 worker(s) finished and 0 of 3 task(s) completed.' },
      },
    ]);
  });

  it('fails when a queue cannot be filled or coordinated', async () => {
    const unfilled = await coordinator();
    await unfilled.options.registry.join('linux');
    const open = async () => Promise.reject(new Error('The store is full.'));
    await expect(coordinateQueues({ ...unfilled.options, open })).rejects.toThrow('The store is full.');
    const broken = await coordinator();
    await broken.options.registry.join('linux');
    const progress = async () => Promise.reject(new Error('The store is gone.'));
    const failing = async () => ({ queue: { ...broken.options.unnamed.queue, requeueLost: progress } as Queue });
    await expect(coordinateQueues({ ...broken.options, open: failing })).rejects.toThrow('The store is gone.');
  });
});
