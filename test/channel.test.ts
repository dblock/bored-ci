import { X509Certificate } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hostChannel,
  joinChannel,
  type HostedChannel,
  type HostOptions,
  type JoinedChannel,
  type TunnelKind,
} from 'actions-tunnel';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverEndpoint, SCOPE, STORE_SERVICE } from '../src/endpoint.js';
import { connectValkey } from '../src/stores/valkey.js';
import { MemoryArtifacts } from './helpers/artifacts.js';
import { MemoryCache } from './helpers/memory-cache.js';
import { endpoint, fixed, prefix } from './valkey.js';

// The coordinator and the workers reach the Valkey store only through the channel that actions-tunnel provides, so
// these tests run the queue through its gate, as the actions do, with a tunnel that goes nowhere.

const workspace = () => mkdtempSync(join(tmpdir(), 'bored-ci-channel-'));

// A tunnel whose public address is the local port that it is given.
const loopback: TunnelKind = {
  name: 'loopback',
  server: 'localhost',
  open: async (port) => ({ host: '127.0.0.1', port, stop: () => undefined }),
};

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

// Hosts a channel in front of the test Valkey as the coordinator does, with the key cache in memory.
function host(extra: Partial<HostOptions> = {}) {
  const logs: string[] = [];
  const hidden: string[] = [];
  const artifacts = new MemoryArtifacts();
  const here = workspace();
  const cache = new MemoryCache(here);
  const channel = hostChannel({
    id: 'queue',
    auth: 'key',
    encrypt: true,
    tunnel: { kind: loopback, server: 'localhost' },
    services: { [STORE_SERVICE]: endpoint.port },
    scope: SCOPE,
    keyCache: cache,
    cacheAvailable: true,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    hide: (secret) => hidden.push(secret),
    env: {},
    workspace: here,
    artifacts: artifacts.client(),
    ...extra,
  });
  closers.push(() => channel.close());
  return { channel, logs, hidden, artifacts, cache };
}

// Joins as a worker does: from the endpoint that the coordinator published, on another workspace.
async function joinedBy(hosted: ReturnType<typeof host>) {
  const published = await discoverEndpoint('queue', 1_000, 10, () => undefined, hosted.artifacts.client());
  const elsewhere = workspace();
  const joined = await joinChannel(published, {
    id: 'queue',
    keyCache: hosted.cache.in(elsewhere),
    log: () => undefined,
    hide: () => undefined,
    workspace: elsewhere,
    scope: SCOPE,
    services: [STORE_SERVICE],
  });
  closers.push(() => joined.close());
  return { joined, published };
}

// Fills a queue on the coordinator's side of the channel, and takes its task on a worker's.
async function exchange(hosted: HostedChannel, joined: JoinedChannel): Promise<string[]> {
  const name = prefix();
  const coordinator = await connectValkey((await hosted.reach())[STORE_SERVICE]!, name, 5_000);
  const worker = await connectValkey(joined.services[STORE_SERVICE]!, name, 5_000);
  try {
    await coordinator.fill(['task-one'], { batching: fixed(1), retries: 0 });
    const id = await worker.register({ job: 'worker', runner: 'runner-1' }, 30);
    return await worker.take(id, fixed(1));
  } finally {
    coordinator.close();
    worker.close();
  }
}

describe('the queue through the channel', () => {
  it('goes through a gate that the cache key opens, with TLS, under the scope of bored-ci', async () => {
    const hosted = host();
    expect(hosted.channel).toMatchObject({ auth: 'key', encrypted: true });
    await hosted.channel.publish({ store: 'valkey' });
    const { joined, published } = await joinedBy(hosted);

    expect(published).toMatchObject({ store: 'valkey', auth: 'key', host: '127.0.0.1', services: ['store'] });
    expect(published.port).not.toBe(endpoint.port);
    expect(joined.services[STORE_SERVICE]!.port).not.toBe(published.port);
    await expect(exchange(hosted.channel, joined)).resolves.toEqual(['task-one']);

    expect([...hosted.cache.entries.keys()]).toEqual([expect.stringMatching(/^bored-ci-key-queue:/)]);
    expect(new X509Certificate(published.cert!).subject).toBe('CN=bored-ci');
    // The private key stays out of the logs and out of what is published.
    expect(hosted.hidden.length).toBeGreaterThan(0);
    for (const line of hosted.hidden) {
      expect(JSON.stringify([hosted.logs, published])).not.toContain(line);
    }
  });

  it('goes through the gate without a key when auth is none', async () => {
    const hosted = host({ auth: 'none' });
    await hosted.channel.publish({ store: 'valkey' });
    const { joined, published } = await joinedBy(hosted);
    expect(published).toMatchObject({ auth: 'none', services: ['store'] });
    await expect(exchange(hosted.channel, joined)).resolves.toEqual(['task-one']);
  });

  it('refuses a worker that has a scope of its own', async () => {
    const hosted = host();
    await hosted.channel.publish({ store: 'valkey' });
    const published = await discoverEndpoint('queue', 1_000, 10, () => undefined, hosted.artifacts.client());
    const elsewhere = workspace();
    await expect(
      joinChannel(published, {
        id: 'queue',
        keyCache: hosted.cache.in(elsewhere),
        log: () => undefined,
        hide: () => undefined,
        workspace: elsewhere,
        scope: 'other',
      }),
    ).rejects.toThrow();
  });
});
