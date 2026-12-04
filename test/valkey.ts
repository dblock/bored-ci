import { randomBytes } from 'node:crypto';
import { afterAll } from 'vitest';
import type { Batching } from '../src/queue.js';
import { connect, ValkeyQueue } from '../src/stores/valkey.js';

// Tests share one Valkey server, from VALKEY_PORT (default 6379), and isolate themselves with a unique key prefix.
export const endpoint = { host: '127.0.0.1', port: Number(process.env.VALKEY_PORT ?? 6379) };

const queues: ValkeyQueue[] = [];

export function prefix(): string {
  return `test-${randomBytes(4).toString('hex')}`;
}

export function queue(name = prefix()): ValkeyQueue {
  const created = new ValkeyQueue(connect(endpoint), name);
  queues.push(created);
  return created;
}

afterAll(() => {
  queues.forEach((created) => created.close());
});

// Batches of a fixed size, which most tests use so that each batch is predictable.
export function fixed(size: number): Batching {
  return { kind: 'fixed', size };
}
