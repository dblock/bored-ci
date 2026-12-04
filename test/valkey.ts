import { randomBytes } from 'node:crypto';
import { afterAll } from 'vitest';
import { connect } from '../src/client.js';
import { Queue } from '../src/queue.js';

// Tests share one Valkey server, from VALKEY_PORT (default 6379), and isolate themselves with a unique key prefix.
export const endpoint = { host: '127.0.0.1', port: Number(process.env.VALKEY_PORT ?? 6379) };

const clients: ReturnType<typeof connect>[] = [];

export function client() {
  const created = connect(endpoint);
  clients.push(created);
  return created;
}

export function prefix(): string {
  return `test-${randomBytes(4).toString('hex')}`;
}

export function queue(name = prefix()): Queue {
  return new Queue(client(), name);
}

afterAll(() => {
  clients.forEach((created) => created.disconnect());
});
