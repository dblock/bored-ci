import { randomBytes } from 'node:crypto';
import { afterAll, test } from 'vitest';
import { connect, ValkeyQueue } from '../src/stores/valkey.js';

// Measures the queue's own cost against a local Valkey server, from VALKEY_PORT (default 6379). Through a tunnel,
// each call also pays a network round trip, which these numbers leave out.
const client = connect({ host: '127.0.0.1', port: Number(process.env.VALKEY_PORT ?? 6379) });
const info = { job: 'bench', runner: 'local' };

afterAll(() => {
  client.disconnect();
});

function tasks(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `spec/models/model_${index}_spec.rb`);
}

// Each iteration gets a new queue under its own prefix, sharing one connection so that connecting is not measured.
let queue: ValkeyQueue;
async function fresh(count: number, batchSize: number): Promise<void> {
  queue = new ValkeyQueue(client, `bench-${randomBytes(4).toString('hex')}`);
  await queue.fill(tasks(count), { batchSize, retries: 1 });
}

// Takes and completes batches until the queue is empty, as a worker does, then finishes.
async function drain(batchSize: number): Promise<void> {
  const id = await queue.register(info, 30);
  for (let batch = await queue.take(id, batchSize); batch.length > 0; batch = await queue.take(id, batchSize)) {
    await queue.complete(id, batch, true, 1);
  }
  await queue.finish(id);
}

const workers = (count: number, batchSize: number) =>
  Promise.all(Array.from({ length: count }, () => drain(batchSize))).then(() => undefined);

test('queue', { timeout: 120_000 }, async ({ bench }) => {
  await bench.compare(
    bench('fill 1,000 tasks', () => fresh(1_000, 1)),
    bench('drain 100 tasks, 1 worker, batch 1', { beforeEach: () => fresh(100, 1) }, () => drain(1)),
    bench('drain 100 tasks, 1 worker, batch 10', { beforeEach: () => fresh(100, 10) }, () => drain(10)),
    bench('drain 100 tasks, 4 workers, batch 1', { beforeEach: () => fresh(100, 1) }, () => workers(4, 1)),
    bench(
      'summarize 100 tasks on 4 workers',
      {
        beforeAll: async () => {
          await fresh(100, 1);
          await workers(4, 1);
        },
      },
      () => queue.summary().then(() => undefined),
    ),
  );
});
