import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { Queue } from '../src/queue.js';
import { MemoryQueue } from '../src/stores/memory.js';
import { connect, ValkeyQueue } from '../src/stores/valkey.js';
import { endpoint, fixed, prefix, queue as valkeyQueue } from './valkey.js';

// Every store runs the same tests, except those that read the keys of Valkey.
const STORES: [string, (name?: string) => Queue][] = [
  ['ValkeyQueue', (name) => valkeyQueue(name)],
  ['MemoryQueue', () => new MemoryQueue()],
];

const info = { job: 'worker', runner: 'runner-1' };

// A proxy to Valkey that can lose a reply. When told to, it closes the connection instead of passing on the next reply,
// which is what a worker sees when the tunnel reconnects after the server ran its command.
async function lossy(): Promise<{ port: number; lose: () => void; close: () => void }> {
  let losing = false;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    const upstream = createConnection(endpoint);
    sockets.add(socket).add(upstream);
    socket.on('data', (data) => upstream.write(data));
    upstream.on('data', (data) => {
      if (!losing) return void socket.write(data);
      losing = false;
      socket.destroy();
      upstream.destroy();
    });
    socket.on('error', () => {});
    upstream.on('error', () => {});
    socket.on('close', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    lose: () => {
      losing = true;
    },
    close: () => {
      sockets.forEach((socket) => socket.destroy());
      server.close();
    },
  };
}

describe.each(STORES)('optional workers of %s', (_, queue) => {
  it('count toward neither the registered nor the done workers, and show in the summary', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(1), retries: 0 });
    const required = await q.register({ job: 'worker', runner: 'ci' }, 30);
    const optional = await q.register({ job: 'local', runner: 'laptop', optional: true }, 30);
    expect(await q.progress()).toEqual({ total: 2, completed: 0, done: 0, registered: 1, optional: 1 });
    await q.finish(optional);
    expect(await q.progress()).toEqual({ total: 2, completed: 0, done: 0, registered: 1, optional: 1 });
    await q.finish(required);
    expect(await q.progress()).toEqual({ total: 2, completed: 0, done: 1, registered: 1, optional: 1 });
    const { workers } = await q.summary();
    expect(workers.map(({ runner, optional: flag }) => [runner, flag])).toEqual([
      ['ci', undefined],
      ['laptop', true],
    ]);
  });

  it('leave the batches of the others as large as if they were not done', async () => {
    // With 3 workers expected and 40 tasks, an auto batch is a share of 40 / (2 * 3), so 7 tasks.
    const sized = async (optionalDone: boolean) => {
      const q = queue();
      await q.fill(
        Array.from({ length: 40 }, (_, i) => `t${i}`),
        {
          batching: { kind: 'auto', max: 10 },
          retries: 0,
          workers: 3,
        },
      );
      const local = await q.register({ job: 'local', runner: 'laptop', optional: true }, 30);
      if (optionalDone) await q.finish(local);
      const worker = await q.register({ job: 'worker', runner: 'ci' }, 30);
      return (await q.take(worker, { kind: 'auto', max: 10 })).length;
    };
    expect(await sized(true)).toBe(await sized(false));
  });

  it('are put back when lost, without counting as a worker that finished', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(2), retries: 0 });
    const local = await q.register({ job: 'local', runner: 'laptop', optional: true }, 1);
    expect(await q.take(local, fixed(2))).toEqual(['a', 'b']);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await q.requeueLost()).toEqual([local]);
    expect(await q.progress()).toEqual({ total: 2, completed: 0, done: 0, registered: 0, optional: 1 });
    expect((await q.summary()).workers[0]).toMatchObject({ status: 'lost', optional: true });
  });
});

describe.each(STORES)('%s', (kind, queue) => {
  const valkey = kind === 'ValkeyQueue';

  it('rejects reading options before the queue is filled', async () => {
    await expect(queue().options()).rejects.toThrow('The queue has not been filled.');
  });

  it('reports no progress before the queue is filled, and completes a batch without tasks', async () => {
    const q = queue();
    expect(await q.progress()).toEqual({ total: 0, completed: 0, done: 0, registered: 0 });
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const id = await q.register(info, 30);
    await q.complete(id, [], [], 0);
    expect(await q.progress()).toEqual({ total: 1, completed: 0, done: 0, registered: 1 });
  });

  it('stores options and replaces a previous queue', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(2), retries: 0 });
    const id = await q.register(info, 30);
    await q.fill(['c'], { batching: fixed(3), retries: 1 });
    expect(await q.options()).toEqual({ batching: fixed(3), retries: 1 });
    expect(await q.take(id, fixed(3))).toEqual(['c']);
    expect((await q.summary()).workers).toEqual([]);
  });

  it('hands out tasks in batches, in order, until the queue is empty', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c', 'd', 'e'], { batching: fixed(2), retries: 0 });
    const id = await q.register(info, 30);
    expect(await q.take(id, fixed(2))).toEqual(['a', 'b']);
    expect(await q.take(id, fixed(2))).toEqual(['c', 'd']);
    expect(await q.take(id, fixed(2))).toEqual(['e']);
    expect(await q.take(id, fixed(2))).toEqual([]);
  });

  it('counts completed tasks and reports progress', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(2), retries: 0 });
    const id = await q.register(info, 30);
    await q.complete(id, await q.take(id, fixed(2)), [], 0);
    expect(await q.progress()).toEqual({ total: 3, completed: 2, done: 0, registered: 1 });
    expect(await q.drained()).toBe(false);
    await q.complete(id, await q.take(id, fixed(2)), ['c'], 0);
    expect(await q.drained()).toBe(true);
    expect(await q.finish(id)).toEqual(['c']);
    expect(await q.progress()).toEqual({ total: 3, completed: 3, done: 1, registered: 1 });
  });

  it('stops handing out tasks once bail tasks have failed after their retries', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c', 'd', 'e'], { batching: fixed(1), retries: 1, bail: 2 });
    expect(await q.options()).toEqual({ batching: fixed(1), retries: 1, bail: 2 });
    const first = await q.register(info, 30);
    const second = await q.register({ job: 'worker', runner: 'runner-2' }, 30);
    await q.complete(first, await q.take(first, fixed(1)), ['a'], 1);
    // A task that is retried has not failed yet.
    expect(await q.take(first, fixed(1))).toEqual(['a']);
    await q.complete(first, ['a'], ['a'], 1);
    expect(await q.drained()).toBe(false);
    expect(await q.take(first, fixed(1))).toEqual(['b']);
    expect(await q.take(second, fixed(1))).toEqual(['c']);
    await q.complete(first, ['b'], ['b'], 1);
    await q.complete(first, await q.take(first, fixed(1)), ['b'], 1);
    expect(await q.drained()).toBe(true);
    expect(await q.take(second, fixed(1))).toEqual([]);
    // A batch that was running when the queue stopped still counts.
    await q.complete(second, ['c'], [], 1);
    expect(await q.progress()).toEqual({ total: 5, completed: 3, done: 0, registered: 2, stopped: 2 });
    expect((await q.summary()).results).toEqual({ a: 'failed', b: 'failed', c: 'passed' });
  });

  it('stores auto batching with its largest batch', async () => {
    const q = queue();
    await q.fill(['a'], { batching: { kind: 'auto', max: 7 }, retries: 2 });
    expect(await q.options()).toEqual({ batching: { kind: 'auto', max: 7 }, retries: 2 });
  });

  it('stores the most seconds of a time batch', async () => {
    const q = queue();
    await q.fill(['a'], { batching: { kind: 'time', max: 7, seconds: 90 }, retries: 0 });
    expect(await q.options()).toEqual({ batching: { kind: 'time', max: 7, seconds: 90 }, retries: 0 });
  });

  it('shrinks auto batches as the queue empties, leaving each active worker about two more', async () => {
    const q = queue();
    const tasks = Array.from({ length: 40 }, (_, index) => `t${index}`);
    const batching = { kind: 'auto', max: 10 } as const;
    await q.fill(tasks, { batching, retries: 0 });
    const id = await q.register(info, 30);
    await q.register({ job: 'worker', runner: 'runner-2' }, 30);
    const sizes: number[] = [];
    for (let batch = await q.take(id, batching); batch.length > 0; batch = await q.take(id, batching)) {
      sizes.push(batch.length);
    }
    expect(sizes).toEqual([10, 8, 6, 4, 3, 3, 2, 1, 1, 1, 1]);
  });

  it('sizes auto batches by the workers still running, and by one worker when none are', async () => {
    const q = queue();
    const tasks = Array.from({ length: 20 }, (_, index) => `t${index}`);
    const batching = { kind: 'auto', max: 50 } as const;
    await q.fill(tasks, { batching, retries: 0 });
    expect(await q.take('unregistered', batching)).toHaveLength(10);
    const first = await q.register(info, 30);
    const second = await q.register({ job: 'worker', runner: 'runner-2' }, 30);
    expect(await q.take(first, batching)).toHaveLength(3);
    await q.finish(second);
    expect(await q.take(first, batching)).toHaveLength(4);
  });

  it('counts expected workers that have not finished, even before they register', async () => {
    const q = queue();
    const tasks = Array.from({ length: 40 }, (_, index) => `t${index}`);
    const batching = { kind: 'auto', max: 50 } as const;
    await q.fill(tasks, { batching, retries: 0, workers: 4 });
    expect(await q.options()).toEqual({ batching, retries: 0, workers: 4 });
    const first = await q.register(info, 30);
    expect(await q.take(first, batching)).toHaveLength(5);
    const second = await q.register({ job: 'worker', runner: 'runner-2' }, 30);
    await q.finish(second);
    expect(await q.take(first, batching)).toHaveLength(6);
  });

  it("counts the jobs of the first worker's matrix, unless the coordinator has a number of workers", async () => {
    const tasks = Array.from({ length: 40 }, (_, index) => `t${index}`);
    const batching = { kind: 'auto', max: 50 } as const;
    const q = queue();
    await q.fill(tasks, { batching, retries: 0 });
    const first = await q.register({ ...info, jobs: 4 }, 30);
    expect(await q.options()).toEqual({ batching, retries: 0 });
    expect(await q.take(first, batching)).toHaveLength(5);
    const set = queue();
    await set.fill(tasks, { batching, retries: 0, workers: 2 });
    expect(await set.take(await set.register({ ...info, jobs: 4 }, 30), batching)).toHaveLength(10);
    const alone = queue();
    await alone.fill(tasks, { batching, retries: 0 });
    expect(await alone.take(await alone.register(info, 30), batching)).toHaveLength(20);
  });

  it('gives the first worker of several a time batch that is its share of the estimated time', async () => {
    const q = queue();
    const batching = { kind: 'time', max: 10 } as const;
    const tasks = ['a', 'b', 'c', 'd', 'e', 'f'];
    const timings = { overhead: 0, tasks: { a: 2, b: 2, c: 2, d: 2, e: 2, f: 2 } };
    await q.fill(tasks, { batching, retries: 0 }, timings);
    const alone = await q.register(info, 30);
    expect(await q.take(alone, batching)).toEqual(['a', 'b', 'c']);
    await q.fill(tasks, { batching, retries: 0, workers: 3 }, timings);
    const first = await q.register(info, 30);
    expect(await q.take(first, batching)).toEqual(['a']);
  });

  it('lets one worker stand by, then another when it stops asking, and every worker with a task that is retried', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 1 });
    const [first, second, third] = [await q.register(info, 30), await q.register(info, 30), await q.register(info, 30)];
    expect(await q.standby(first, 1)).toBe(true);
    expect(await q.standby(first, 1)).toBe(true);
    expect(await q.standby(second, 1)).toBe(false);
    expect(await q.take(third, fixed(1))).toEqual(['a']);
    await q.complete(third, ['a'], ['a'], 1);
    expect(await q.standby(third, 1)).toBe(true);
    expect(await q.standby(second, 1)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await q.standby(second, 1)).toBe(true);
    expect(await q.standby(first, 1)).toBe(false);
  });

  it('lets as many workers stand by as the standby option says', async () => {
    const none = queue();
    await none.fill(['a'], { batching: fixed(1), retries: 0, standby: 0 });
    expect(await none.standby(await none.register(info, 30), 1)).toBe(false);
    const two = queue();
    await two.fill(['a'], { batching: fixed(1), retries: 0, standby: 2 });
    const ids = [await two.register(info, 30), await two.register(info, 30), await two.register(info, 30)];
    expect(await two.standby(ids[0]!, 1)).toBe(true);
    expect(await two.standby(ids[1]!, 1)).toBe(true);
    expect(await two.standby(ids[2]!, 1)).toBe(false);
    expect(await two.standby(ids[0]!, 1)).toBe(true);
  });

  it('is drained at once when there are no tasks', async () => {
    const q = queue();
    await q.fill([], { batching: fixed(4), retries: 0 });
    expect(await q.drained()).toBe(true);
  });

  it('retries each task of a failed batch on its own, ahead of the queue, and marks tasks that then pass flaky', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(2), retries: 1 });
    const first = await q.register(info, 30);
    const second = await q.register({ job: 'worker', runner: 'runner-2' }, 30);
    await q.complete(first, await q.take(first, fixed(2)), ['a', 'b'], 1);
    expect(await q.drained()).toBe(false);
    expect(await q.take(second, fixed(2))).toEqual(['a']);
    await q.complete(second, ['a'], [], 1);
    expect(await q.take(second, fixed(2))).toEqual(['b']);
    await q.complete(second, ['b'], ['b'], 1);
    expect(await q.take(second, fixed(2))).toEqual(['c']);
    await q.complete(second, ['c'], [], 1);
    expect(await q.drained()).toBe(true);
    // The first worker's failures were retried: a passed elsewhere, so only b counts against both workers.
    expect(await q.finish(first)).toEqual(['b']);
    expect(await q.finish(second)).toEqual(['b']);
    expect((await q.summary()).results).toEqual({ a: 'flaky', b: 'failed', c: 'passed' });
  });

  it('takes time batches up to a share of the estimated time left, never less than the overhead', async () => {
    const q = queue();
    const batching = { kind: 'time', max: 10 } as const;
    const timings = { overhead: 3, tasks: { a: 8, b: 4, c: 2, d: 1, e: 1, f: 1 } };
    await q.fill(['a', 'b', 'c', 'd', 'e', 'f'], { batching, retries: 0 }, timings);
    const id = await q.register(info, 30);
    const batches: string[][] = [];
    for (let batch = await q.take(id, batching); batch.length > 0; batch = await q.take(id, batching)) {
      batches.push(batch);
    }
    expect(batches).toEqual([['a'], ['b'], ['c', 'd'], ['e', 'f']]);
    const one = { kind: 'time', max: 1 } as const;
    await q.fill(['d', 'e', 'f'], { batching: one, retries: 0 }, timings);
    expect(await q.take(id, one)).toEqual(['d']);
  });

  it('stops an auto batch once its tasks reach a share of the estimated time left', async () => {
    const q = queue();
    const batching = { kind: 'auto', max: 10 } as const;
    const timings = {
      overhead: 3,
      tasks: { a: 90, b: 40, c: 5, d: 5, e: 5, f: 5, g: 5, h: 5, i: 5, j: 5, k: 5, l: 5 },
    };
    await q.fill(Object.keys(timings.tasks), { batching, retries: 0, workers: 3 }, timings);
    expect(await q.options()).toEqual({ batching, retries: 0, workers: 3 });
    const id = await q.register(info, 30);
    const batches: string[][] = [];
    for (let batch = await q.take(id, batching); batch.length > 0; batch = await q.take(id, batching)) {
      batches.push(batch);
    }
    expect(batches).toEqual([['a'], ['b'], ['c', 'd'], ['e', 'f'], ['g'], ['h'], ['i'], ['j'], ['k'], ['l']]);
  });

  it('sizes auto batches by count when the estimates are equal or zero', async () => {
    const batching = { kind: 'auto', max: 10 } as const;
    const tasks = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    for (const seconds of [2, 0]) {
      const q = queue();
      const timings = { overhead: 3, tasks: Object.fromEntries(tasks.map((task) => [task, seconds])) };
      await q.fill(tasks, { batching, retries: 0 }, timings);
      const id = await q.register(info, 30);
      expect(await q.take(id, batching), `${seconds}s`).toEqual(['a', 'b', 'c', 'd']);
      expect(await q.take(id, batching), `${seconds}s`).toEqual(['e', 'f']);
    }
  });

  it('puts the estimates of a lost worker back in the time left', async () => {
    const q = queue();
    const batching = { kind: 'time', max: 10 } as const;
    await q.fill(['a', 'b', 'c', 'd'], { batching, retries: 0 }, { overhead: 0, tasks: { a: 1, b: 1, c: 1, d: 1 } });
    const lost = await q.register(info, 1);
    const alive = await q.register(info, 30);
    expect(await q.take(lost, batching)).toEqual(['a']);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await q.requeueLost()).toEqual([lost]);
    expect(await q.take(alive, batching)).toEqual(['a', 'b']);
  });

  it('sizes time batches by count without timings for any of the tasks', async () => {
    const q = queue();
    const batching = { kind: 'time', max: 10 } as const;
    await q.fill(['a', 'b', 'c', 'd'], { batching, retries: 0 }, { overhead: 1, tasks: { gone: 1 } });
    expect(await q.options()).toEqual({ batching, retries: 0 });
    const id = await q.register(info, 30);
    expect(await q.take(id, batching)).toEqual(['a', 'b']);
  });

  it('times each batch from taking it to reporting it, leaving out the batches of lost workers', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(2), retries: 1 });
    const lost = await q.register(info, 1);
    const alive = await q.register(info, 30);
    expect(await q.batches()).toEqual([]);
    const batch = await q.take(alive, fixed(2));
    // Longer than the 50 milliseconds that the batch must take, since timers and the store's clock round differently.
    await new Promise((resolve) => setTimeout(resolve, 75));
    await q.complete(alive, batch, batch, 1);
    expect(await q.take(lost, fixed(2))).toEqual(['a']);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await q.requeueLost();
    await q.complete(lost, ['a'], [], 1);
    await q.complete(alive, await q.take(alive, fixed(2)), [], 1);
    await q.complete(alive, await q.take(alive, fixed(2)), [], 1);
    const batches = await q.batches();
    expect(batches.map(({ tasks }) => tasks)).toEqual([['a', 'b'], ['b'], ['a', 'c']]);
    expect(batches.map(({ worker }) => worker)).toEqual([alive, alive, alive]);
    expect(batches[0]!.seconds).toBeGreaterThanOrEqual(0.05);
    await q.complete(alive, ['c'], [], 1);
    expect(await q.batches()).toHaveLength(3);
  });

  it('takes the next batch of a process in its second slot, and times a batch by the milliseconds the worker says', async () => {
    const name = prefix();
    const q = queue(name);
    await q.fill(['a', 'b', 'c', 'd', 'e', 'f'], { batching: fixed(2), retries: 0 });
    const id = await q.register({ ...info, processes: 2 }, 30);
    const first = await q.take(id, fixed(2), 2, 0);
    // The second slot holds a batch of its own while the first runs.
    const second = await q.take(id, fixed(2), 2, 1);
    expect([first, second]).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    await q.complete(id, first, [], 0, { process: 2, slot: 0, elapsedMs: 4_000 });
    await q.complete(id, second, ['d'], 0, { process: 2, seed: 7, slot: 1, elapsedMs: 1_500.4 });
    const batches = await q.batches();
    expect(batches.map(({ tasks, seconds }) => ({ tasks, seconds }))).toEqual([
      { tasks: ['a', 'b'], seconds: 4 },
      { tasks: ['c', 'd'], seconds: 1.5 },
    ]);
    // Both batches belong to the process that ran them, whatever slot it took them in.
    const { workers } = await q.summary();
    expect(workers[0]!.batches).toEqual([
      { process: 2, tasks: ['a', 'b'], failed: [] },
      { process: 2, tasks: ['c', 'd'], failed: ['d'], seed: 7 },
    ]);
  });

  it.runIf(valkey)(
    'puts back a batch that a process took but did not run, retried tasks on the retry list',
    async () => {
      const name = prefix();
      const q = queue(name);
      const timings = { overhead: 0, tasks: { a: 1, b: 2, c: 3, d: 4 } };
      await q.fill(['a', 'b', 'c', 'd'], { batching: fixed(2), retries: 1 }, timings);
      const id = await q.register(info, 30);
      expect(await q.take(id, fixed(2), 1, 0)).toEqual(['a', 'b']);
      await q.complete(id, ['a', 'b'], ['a'], 1);
      // The retried task, then the next batch, each in a slot that the process does not run.
      expect(await q.take(id, fixed(2), 1, 1)).toEqual(['a']);
      expect(await q.take(id, fixed(2), 1, 0)).toEqual(['c', 'd']);
      const client = connect(endpoint);
      try {
        const left = await client.get(`${name}:estimated`);
        await q.release(id, 1, 0);
        await q.release(id, 1, 1);
        expect(await client.lrange(`${name}:queue`, 0, -1)).toEqual(['c', 'd']);
        expect(await client.lrange(`${name}:retry`, 0, -1)).toEqual(['a']);
        expect(await client.lrange(`${name}:inflight:${id}`, 0, -1)).toEqual([]);
        expect(Number(await client.get(`${name}:estimated`))).toBe(Number(left) + 3_000 + 4_000);
        expect(await client.hgetall(`${name}:started`)).toEqual({});
        expect(await client.hgetall(`${name}:taken`)).toEqual({});
        // A slot that holds nothing puts nothing back.
        await q.release(id, 1, 0);
        expect(await client.lrange(`${name}:queue`, 0, -1)).toEqual(['c', 'd']);
      } finally {
        client.disconnect();
      }
    },
  );

  it.runIf(valkey)('drops a batch that a process took but did not run once the queue stopped', async () => {
    const name = prefix();
    const q = queue(name);
    await q.fill(['a', 'b', 'c', 'd', 'e'], { batching: fixed(2), retries: 0, bail: 1 });
    const id = await q.register(info, 30);
    expect(await q.take(id, fixed(2), 1, 0)).toEqual(['a', 'b']);
    expect(await q.take(id, fixed(2), 1, 1)).toEqual(['c', 'd']);
    await q.complete(id, ['a', 'b'], ['a'], 0);
    await q.release(id, 1, 1);
    const client = connect(endpoint);
    try {
      expect(await client.lrange(`${name}:queue`, 0, -1)).toEqual([]);
      expect(await client.lrange(`${name}:inflight:${id}`, 0, -1)).toEqual([]);
    } finally {
      client.disconnect();
    }
    expect(await q.drained()).toBe(true);
  });

  it('takes again what a process put back, retried tasks first, and nothing from a slot that holds nothing', async () => {
    const q = queue();
    const timings = { overhead: 0, tasks: { a: 1, b: 2, c: 3, d: 4 } };
    await q.fill(['a', 'b', 'c', 'd'], { batching: fixed(2), retries: 1 }, timings);
    const id = await q.register(info, 30);
    expect(await q.take(id, fixed(2), 1, 0)).toEqual(['a', 'b']);
    await q.complete(id, ['a', 'b'], ['a'], 1);
    expect(await q.take(id, fixed(2), 1, 1)).toEqual(['a']);
    expect(await q.take(id, fixed(2), 1, 0)).toEqual(['c', 'd']);
    await q.release(id, 1, 0);
    await q.release(id, 1, 1);
    await q.release(id, 1, 0);
    // A late result for what it put back counts for nothing.
    await q.complete(id, ['c', 'd'], [], 1);
    expect((await q.progress()).completed).toBe(1);
    expect(await q.take(id, fixed(2), 1, 0)).toEqual(['a']);
    // The estimates of the tasks that came back are in the time left, so a time batch takes them one at a time.
    expect(await q.take(id, { kind: 'time', max: 2 }, 1, 1)).toEqual(['c']);
    expect(await q.take(id, fixed(2), 1, 1)).toEqual(['d']);
  });

  it('puts nothing back once the queue stopped', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c', 'd', 'e'], { batching: fixed(2), retries: 0, bail: 1 });
    const id = await q.register(info, 30);
    expect(await q.take(id, fixed(2), 1, 0)).toEqual(['a', 'b']);
    expect(await q.take(id, fixed(2), 1, 1)).toEqual(['c', 'd']);
    await q.complete(id, ['a', 'b'], ['a'], 0);
    await q.release(id, 1, 1);
    expect(await q.take(id, fixed(2))).toEqual([]);
    expect(await q.drained()).toBe(true);
    expect(await q.progress()).toMatchObject({ total: 5, completed: 2, stopped: 1 });
  });

  it.runIf(valkey)('forgets both slots of every process of a lost worker', async () => {
    const name = prefix();
    const q = queue(name);
    await q.fill(['a', 'b', 'c', 'd', 'e', 'f'], { batching: fixed(1), retries: 0 });
    const lost = await q.register({ ...info, processes: 2 }, 1);
    for (const [process, slot] of [
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ] as const) {
      await q.take(lost, fixed(1), process, slot);
    }
    const client = connect(endpoint);
    try {
      expect(Object.keys(await client.hgetall(`${name}:started`)).sort()).toEqual([
        lost,
        `${lost}:2`,
        `${lost}:2~1`,
        `${lost}~1`,
      ]);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect(await q.requeueLost()).toEqual([lost]);
      expect(await client.hgetall(`${name}:started`)).toEqual({});
      expect(await client.hgetall(`${name}:taken`)).toEqual({});
    } finally {
      client.disconnect();
    }
  });

  it('keeps the seconds that the runner measured for the tasks of a batch that count', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c', 'd'], { batching: fixed(2), retries: 0 });
    const id = await q.register(info, 30);
    await q.complete(id, await q.take(id, fixed(2)), ['b'], 0, { seconds: { a: 1.25, b: 0.5, other: 9 } });
    await q.complete(id, await q.take(id, fixed(2)), [], 0, { seconds: { other: 9 } });
    const batches = await q.batches();
    expect(batches.map(({ tasks, measured }) => ({ tasks, measured }))).toEqual([
      { tasks: ['a', 'b'], measured: { a: 1.25, b: 0.5 } },
      { tasks: ['c', 'd'], measured: undefined },
    ]);
    expect('measured' in batches[1]!).toBe(false);
  });

  it('records the tasks of a batch that passed and failed separately, ignoring others', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(3), retries: 1 });
    const id = await q.register(info, 30);
    await q.complete(id, await q.take(id, fixed(3)), ['b', 'other'], 1);
    expect((await q.summary()).results).toEqual({ a: 'passed', b: 'retrying', c: 'passed' });
    expect(await q.take(id, fixed(3))).toEqual(['b']);
    expect((await q.batches()).map(({ tasks }) => tasks)).toEqual([['a', 'b', 'c']]);
  });

  it('records each worker and its status', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(1), retries: 0 });
    const passing = await q.register(info, 30);
    const failing = await q.register({ job: 'worker', runner: 'runner-2' }, 30);
    await q.complete(passing, await q.take(passing, fixed(1)), [], 0);
    await q.complete(failing, await q.take(failing, fixed(1)), ['b'], 0);
    await q.finish(passing);
    await q.finish(failing);
    const { workers } = await q.summary();
    expect(workers.map(({ id, runner, status, tasks }) => ({ id, runner, status, tasks }))).toEqual([
      { id: passing, runner: 'runner-1', status: 'passed', tasks: ['a'] },
      { id: failing, runner: 'runner-2', status: 'failed', tasks: ['b'] },
    ]);
    expect(workers[0]!.finished).toBeGreaterThanOrEqual(workers[0]!.started);
  });

  it('puts the tasks of a worker whose heartbeat expired back at the front of the queue', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(2), retries: 0 });
    const lost = await q.register(info, 1);
    const alive = await q.register(info, 30);
    expect(await q.take(lost, fixed(2))).toEqual(['a', 'b']);
    expect(await q.requeueLost()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await q.requeueLost()).toEqual([lost]);
    expect(await q.requeueLost()).toEqual([]);
    expect(await q.take(alive, fixed(3))).toEqual(['a', 'b', 'c']);
    expect(await q.progress()).toMatchObject({ done: 1 });
    expect((await q.summary()).workers.find((worker) => worker.id === lost)?.status).toBe('lost');
  });

  it('ignores a late result from a lost worker whose tasks were put back', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const lost = await q.register(info, 1);
    const alive = await q.register(info, 30);
    await q.take(lost, fixed(1));
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await q.requeueLost();
    await q.complete(lost, ['a'], ['a'], 0);
    expect(await q.progress()).toMatchObject({ completed: 0 });
    await q.complete(alive, await q.take(alive, fixed(1)), [], 0);
    expect(await q.progress()).toMatchObject({ completed: 1 });
    expect((await q.summary()).results).toEqual({ a: 'passed' });
  });

  it('keeps a worker alive while it sends heartbeats', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const id = await q.register(info, 1);
    await new Promise((resolve) => setTimeout(resolve, 600));
    await q.heartbeat(id, 1);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await q.requeueLost()).toEqual([]);
  });

  it('wakes a waiting coordinator when a worker finishes', async () => {
    const name = prefix();
    const q = queue(name);
    await q.fill([], { batching: fixed(1), retries: 0 });
    const id = await q.register(info, 30);
    const waiting = q.waitForSignal(5);
    await q.finish(id);
    expect(await waiting).toBe(id);
    expect(await q.waitForSignal(1)).toBeUndefined();
  });

  it('lets each process of a worker take a batch, and times each', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(1), retries: 0 });
    const id = await q.register({ ...info, processes: 2 }, 30);
    expect(await q.take(id, fixed(1), 1)).toEqual(['a']);
    expect(await q.take(id, fixed(1), 2)).toEqual(['b']);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await q.complete(id, ['b'], ['b'], 0, { process: 2 });
    expect(await q.take(id, fixed(1), 2)).toEqual(['c']);
    await q.complete(id, ['a'], [], 0, { process: 1 });
    await q.complete(id, ['c'], [], 0, { process: 2 });
    const batches = await q.batches();
    expect(batches.map(({ tasks, worker }) => [tasks, worker])).toEqual([
      [['b'], id],
      [['a'], id],
      [['c'], id],
    ]);
    // The first process ran its batch all along, and the second took another one meanwhile.
    expect(batches[0]!.seconds).toBeGreaterThanOrEqual(0.04);
    expect(batches[1]!.seconds).toBeGreaterThanOrEqual(batches[0]!.seconds);
    expect(batches[2]!.seconds).toBeLessThan(batches[1]!.seconds);
    expect(await q.finish(id)).toEqual(['b']);
    const [worker] = (await q.summary()).workers;
    expect(worker).toMatchObject({ id, processes: 2, status: 'failed', tasks: ['b', 'a', 'c'] });
    expect(await q.progress()).toEqual({ total: 3, completed: 3, done: 1, registered: 1 });
  });

  it("keeps each worker's batches in order, with their seeds, and how they run again", async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(1), retries: 0 });
    const reproduction = { run: 'bundle exec rspec', reproduce: 'bundle exec rspec {tasks} --seed {seed}' };
    const id = await q.register({ ...info, processes: 2, reproduction }, 30);
    const plain = await q.register(info, 30);
    for (const [process, failed, seed] of [
      [2, [], 7],
      [1, ['b'], 8],
      [2, [], undefined],
    ] as const) {
      const batch = await q.take(id, fixed(1), process);
      await q.complete(id, batch, failed.length > 0 ? batch : [], 0, { process, seed });
    }
    const [worker, other] = (await q.summary()).workers;
    expect(worker).toMatchObject({
      reproduction,
      batches: [
        { process: 2, tasks: ['a'], failed: [], seed: 7 },
        { process: 1, tasks: ['b'], failed: ['b'], seed: 8 },
        { process: 2, tasks: ['c'], failed: [] },
      ],
    });
    expect(other).not.toHaveProperty('reproduction');
    expect(other!.batches).toEqual([]);
    expect(other!.id).toBe(plain);
  });

  it('counts the processes of workers when it sizes auto batches', async () => {
    const batching = { kind: 'auto', max: 10 } as const;
    const tasks = Array.from({ length: 40 }, (_, index) => `task-${index}`);
    const q = queue();
    await q.fill(tasks, { batching, retries: 0 });
    const single = await q.register(info, 30);
    // One worker with one process takes the largest batch, a share of 40 tasks that leaves it two more.
    expect(await q.take(single, batching)).toHaveLength(10);
    const several = await q.register({ ...info, processes: 4 }, 30);
    // Five processes share the 30 tasks left.
    expect(await q.take(several, batching, 1)).toHaveLength(3);
    // A worker that finished no longer counts, and neither do its processes.
    await q.finish(several);
    expect(await q.take(single, batching)).toHaveLength(10);
  });

  it('counts each expected worker as many times as the worker that takes a batch has processes', async () => {
    const batching = { kind: 'auto', max: 10 } as const;
    const q = queue();
    await q.fill(
      Array.from({ length: 40 }, (_, index) => `task-${index}`),
      { batching, retries: 0, workers: 2 },
    );
    const first = await q.register({ ...info, processes: 2 }, 30);
    // The worker that has yet to start is expected to run two processes too.
    expect(await q.take(first, batching, 1)).toHaveLength(5);
  });

  it('puts back the batches of every process of a lost worker, which then no longer counts', async () => {
    const batching = { kind: 'auto', max: 10 } as const;
    const q = queue();
    await q.fill(
      Array.from({ length: 16 }, (_, index) => `task-${index}`),
      { batching, retries: 0 },
    );
    const lost = await q.register({ ...info, processes: 4 }, 1);
    expect(await q.take(lost, batching, 1)).toEqual(['task-0', 'task-1']);
    expect(await q.take(lost, batching, 3)).toEqual(['task-2', 'task-3']);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await q.requeueLost()).toEqual([lost]);
    // A late report from one of its processes counts no tasks and times no batch.
    await q.complete(lost, ['task-2', 'task-3'], [], 0, { process: 3 });
    expect(await q.batches()).toEqual([]);
    const next = await q.register(info, 30);
    // All 16 tasks are back, in order, for one process.
    expect(await q.take(next, batching)).toEqual(Array.from({ length: 8 }, (_, index) => `task-${index}`));
  });

  it.runIf(valkey)('returns the same batch when the reply is lost and the client repeats the request', async () => {
    const proxy = await lossy();
    const q = new ValkeyQueue(connect({ host: '127.0.0.1', port: proxy.port }), prefix());
    try {
      await q.fill(['a', 'b', 'c', 'd', 'e'], { batching: fixed(2), retries: 1 });
      const id = await q.register(info, 30);
      proxy.lose();
      expect(await q.take(id, fixed(2))).toEqual(['a', 'b']);
      await q.complete(id, ['a', 'b'], ['b'], 1);
      // A retried task, which is taken on its own, is returned again too.
      proxy.lose();
      expect(await q.take(id, fixed(2))).toEqual(['b']);
      await q.complete(id, ['b'], [], 1);
      expect(await q.take(id, fixed(2))).toEqual(['c', 'd']);
      // A new request takes another batch, even before the last one is reported.
      expect(await q.take(id, fixed(2))).toEqual(['e']);
      await q.complete(id, ['c', 'd', 'e'], [], 1);
      expect(await q.drained()).toBe(true);
    } finally {
      q.close();
      proxy.close();
    }
  });

  it.runIf(valkey)('forgets the batches of a lost worker', async () => {
    const name = prefix();
    const q = queue(name);
    const client = connect(endpoint);
    try {
      await q.fill(['a', 'b', 'c'], { batching: fixed(1), retries: 0 });
      const lost = await q.register({ ...info, processes: 2 }, 1);
      const kept = await q.register(info, 30);
      await q.take(lost, fixed(1), 1);
      await q.take(lost, fixed(1), 2);
      await q.take(kept, fixed(1));
      expect(Object.keys(await client.hgetall(`${name}:taken`)).sort()).toEqual([lost, `${lost}:2`, kept].sort());
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect(await q.requeueLost()).toEqual([lost]);
      expect(Object.keys(await client.hgetall(`${name}:taken`))).toEqual([kept]);
    } finally {
      client.disconnect();
    }
  });
});
