import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { IN_PROCESS, memoryStore } from '../src/stores/index.js';
import { connectWire, connectWireRegistry, WireClient, type WireServer } from '../src/stores/wire.js';
import { freePort } from '../src/util.js';
import { work } from '../src/worker.js';
import { fixed } from './valkey.js';

const info = { job: 'worker', runner: 'runner-1' };
const closing: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

// A memory store that serves its queues on a local port.
async function served() {
  const store = memoryStore();
  const port = await freePort();
  const server: WireServer = await store.serve!(port);
  closing.push(() => server.close());
  const endpoint = { host: '127.0.0.1', port };
  return { store, endpoint, server };
}

// A proxy to the store that can lose an answer. When told to, it closes the connection instead of passing on the next
// answer, which is what a worker sees when the tunnel reconnects after the store ran its call.
async function lossy(port: number): Promise<{ port: number; lose: () => void }> {
  let losing = false;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    const upstream = createConnection({ host: '127.0.0.1', port });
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
  closing.push(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
  return {
    port: (server.address() as AddressInfo).port,
    lose: () => {
      losing = true;
    },
  };
}

describe('the wire of a store in the coordinator', () => {
  it('lets a worker run the tasks of a queue in the memory of the coordinator', async () => {
    const { store, endpoint } = await served();
    const coordinator = await store.connect(IN_PROCESS, 'ci', 1);
    await coordinator.fill(['a', 'b', 'c', 'd', 'e'], { batching: fixed(2), retries: 1 });
    const queue = await connectWire(endpoint, 'ci', 5_000);
    closing.push(() => queue.close());
    const batches: string[][] = [];
    const result = await work(queue, {
      info,
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 50,
      pollMs: 20,
      log: () => {},
      run: async (batch) => {
        batches.push(batch);
        return { failed: batch.filter((task) => task === 'e') };
      },
    });
    expect(batches).toEqual([['a', 'b'], ['c', 'd'], ['e'], ['e']]);
    expect(result.failed).toEqual(['e']);
    expect(await coordinator.progress()).toEqual({ total: 5, completed: 5, done: 1, registered: 1 });
    expect((await coordinator.summary()).results).toEqual({
      a: 'passed',
      b: 'passed',
      c: 'passed',
      d: 'passed',
      e: 'failed',
    });
  });

  it('passes the arguments that a worker leaves out, and those that it gives', async () => {
    const { store, endpoint } = await served();
    const coordinator = await store.connect(IN_PROCESS, 'ci', 1);
    await coordinator.fill(['a', 'b', 'c', 'd'], { batching: fixed(1), retries: 0, bail: 3 });
    const queue = await connectWire(endpoint, 'ci', 5_000);
    closing.push(() => queue.close());
    expect(await queue.options()).toEqual({ batching: fixed(1), retries: 0, bail: 3 });
    const id = await queue.register({ ...info, processes: 2 }, 30);
    await queue.heartbeat(id, 30);
    expect(await queue.take(id, fixed(1))).toEqual(['a']);
    expect(await queue.take(id, fixed(2), 2, 1)).toEqual(['b', 'c']);
    await queue.complete(id, ['a'], [], 0);
    await queue.complete(id, ['b', 'c'], ['c'], 0, { process: 2, slot: 1, seed: 7, elapsedMs: 2_000 });
    expect(await queue.take(id, fixed(1), 2, 0)).toEqual(['d']);
    await queue.release(id, 2, 0);
    expect(await queue.drained()).toBe(false);
    expect(await queue.standby(id, 5)).toBe(true);
    expect(await queue.failedTasks(id)).toEqual(['c']);
    expect(await queue.progress()).toEqual({ total: 4, completed: 3, done: 0, registered: 1 });
    expect(await queue.finish(id)).toEqual(['c']);
    const [worker] = (await coordinator.summary()).workers;
    expect(worker!.batches).toEqual([
      { process: 1, tasks: ['a'], failed: [] },
      { process: 2, tasks: ['b', 'c'], failed: ['c'], seed: 7 },
    ]);
    expect((await coordinator.batches()).map(({ seconds }) => seconds)[1]).toBe(2);
  });

  it('lets workers join the queues of a registry', async () => {
    const { store, endpoint } = await served();
    const coordinator = await store.registry(IN_PROCESS, 'ci', 1);
    await coordinator.limit(1);
    const registry = await connectWireRegistry(endpoint, 'ci', 5_000);
    closing.push(() => registry.close());
    expect(await registry.join('linux', { workers: '2' })).toEqual({ joined: true, settings: { workers: '2' } });
    expect(await registry.join('linux')).toEqual({ joined: true, settings: { workers: '2' } });
    expect(await registry.join('windows')).toEqual({ joined: false, reason: 'full', queues: ['linux'] });
    expect(await registry.settings('linux')).toEqual({ workers: '2' });
    expect(await registry.isReady('linux')).toBe(false);
    await coordinator.ready('linux');
    expect(await registry.isReady('linux')).toBe(true);
    expect(await coordinator.joined()).toEqual(['linux']);
  });

  it('answers once a call that a worker sends again after it lost the answer', async () => {
    const { store, endpoint } = await served();
    const coordinator = await store.connect(IN_PROCESS, 'ci', 1);
    await coordinator.fill(['a', 'b', 'c', 'd'], { batching: fixed(2), retries: 0 });
    const proxy = await lossy(endpoint.port);
    const queue = await connectWire({ host: '127.0.0.1', port: proxy.port }, 'ci', 5_000);
    closing.push(() => queue.close());
    const id = await queue.register(info, 30);
    proxy.lose();
    // The store ran the call and took the batch, and the worker got the same batch when it asked again.
    expect(await queue.take(id, fixed(2))).toEqual(['a', 'b']);
    expect(await queue.take(id, fixed(2), 1, 1)).toEqual(['c', 'd']);
    proxy.lose();
    expect(await queue.register(info, 30)).toBe('2');
    expect((await coordinator.progress()).registered).toBe(2);
  });

  it('lets workers call only what workers may', async () => {
    const { store, endpoint } = await served();
    await (await store.connect(IN_PROCESS, 'ci', 1)).fill(['a'], { batching: fixed(1), retries: 0 });
    const client = new WireClient(endpoint);
    closing.push(() => client.close());
    expect(await client.call(undefined)).toBe('pong');
    await expect(client.call({ queue: 'ci' }, 'fill', [[], { batching: fixed(1), retries: 0 }])).rejects.toThrow(
      'Workers cannot call fill on a queue.',
    );
    await expect(client.call({ queue: 'ci' }, 'summary')).rejects.toThrow('Workers cannot call summary on a queue.');
    await expect(client.call({ registry: 'ci' }, 'finish', [0])).rejects.toThrow(
      'Workers cannot call finish on the registry.',
    );
    await expect(client.call({ queue: 'ci' })).rejects.toThrow('Workers cannot call undefined on a queue.');
    // What the queue throws comes back as the reason.
    await expect(client.call({ queue: 'none' }, 'options')).rejects.toThrow('The queue has not been filled.');
    expect((await client.call({ queue: 'ci' }, 'progress')) as object).toMatchObject({ total: 1 });
  });

  it('ends the connection of a peer that sends no call', async () => {
    const { endpoint } = await served();
    for (const line of ['GET / HTTP/1.1\n', '{"method":"progress"}\n']) {
      const socket = createConnection(endpoint);
      socket.on('error', () => {});
      const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
      socket.write(line);
      await closed;
    }
  });

  it('fails when the store does not answer, and for calls after it closed', async () => {
    await expect(connectWire({ host: '127.0.0.1', port: 1 }, 'ci', 300)).rejects.toThrow(
      "The coordinator's queue did not answer within 0s: No answer.",
    );
    const { endpoint } = await served();
    const queue = await connectWire(endpoint, 'ci', 5_000);
    queue.close();
    await expect(queue.progress()).rejects.toThrow("The connection to the coordinator's queue is closed.");
  });

  it('fails the calls that wait once the store is gone for good', async () => {
    const { endpoint, server } = await served();
    const client = new WireClient(endpoint, 1);
    closing.push(() => client.close());
    expect(await client.call(undefined)).toBe('pong');
    await server.close();
    await expect(client.call(undefined)).rejects.toThrow("Lost the connection to the coordinator's queue.");
    await expect(client.call(undefined)).rejects.toThrow("Lost the connection to the coordinator's queue.");
  }, 30_000);
});
