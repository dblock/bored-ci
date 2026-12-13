import { X509Certificate } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hostChannel,
  joinChannel,
  type HostedChannel,
  type HostOptions,
  type JoinedChannel,
} from '../../src/channel/index.js';
import { discoverEndpoint } from '../../src/endpoint.js';
import { connectValkey } from '../../src/stores/valkey.js';
import type { TunnelKind } from '../../src/tunnels/index.js';
import { MemoryArtifacts } from '../helpers/artifacts.js';
import { MemoryCache } from '../helpers/memory-cache.js';
import { endpoint, fixed, prefix } from '../valkey.js';

const workspace = () => mkdtempSync(join(tmpdir(), 'bored-ci-channel-'));

// A tunnel that goes nowhere: its public address is the local port that it is given, and it counts how often it stops.
function loopback() {
  const tunnel = { opened: [] as number[], stops: 0 };
  const kind: TunnelKind = {
    name: 'loopback',
    server: 'localhost',
    open: async (port) => {
      tunnel.opened.push(port);
      return { host: '127.0.0.1', port, stop: () => tunnel.stops++ };
    },
  };
  return { kind, tunnel };
}

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

// Hosts a channel in front of the test Valkey, with the key cache in memory, and publishes where workers look.
function host(extra: Partial<HostOptions> = {}) {
  const logs: string[] = [];
  const warnings: string[] = [];
  const hidden: string[] = [];
  const artifacts = new MemoryArtifacts();
  const { kind, tunnel } = loopback();
  const here = workspace();
  const cache = new MemoryCache(here);
  const channel = hostChannel({
    id: 'queue',
    auth: 'key',
    encrypt: true,
    tunnel: { kind, server: 'localhost' },
    port: endpoint.port,
    keyCache: cache,
    cacheAvailable: true,
    log: (line) => logs.push(line),
    warn: (line) => warnings.push(line),
    hide: (secret) => hidden.push(secret),
    env: {},
    workspace: here,
    artifacts: artifacts.client(),
    ...extra,
  });
  closers.push(() => channel.close());
  return { channel, logs, warnings, hidden, artifacts, tunnel, cache };
}

async function joinedBy(hosted: ReturnType<typeof host>, id = 'queue', scope?: string) {
  const published = await discoverEndpoint(id, 1_000, 10, () => undefined, hosted.artifacts.client());
  const elsewhere = workspace();
  const hidden: string[] = [];
  const joined = await joinChannel(published, {
    id,
    keyCache: hosted.cache.in(elsewhere),
    log: () => undefined,
    hide: (secret) => hidden.push(secret),
    workspace: elsewhere,
    ...(scope === undefined ? {} : { scope }),
  });
  closers.push(() => joined.close());
  return { joined, published, hidden };
}

// Fills a queue on the coordinator's side of the channel, and takes its task on a worker's.
async function exchange(hosted: HostedChannel, joined: JoinedChannel): Promise<string[]> {
  const name = prefix();
  const coordinator = await connectValkey(await hosted.reach(), name, 5_000);
  const worker = await connectValkey(joined.endpoint, name, 5_000);
  try {
    await coordinator.fill(['task-one'], { batching: fixed(1), retries: 0 });
    const id = await worker.register({ job: 'worker', runner: 'runner-1' }, 30);
    return await worker.take(id, fixed(1));
  } finally {
    coordinator.close();
    worker.close();
  }
}

describe('hostChannel and joinChannel', () => {
  it('carry a queue from the coordinator to a worker through a gate that the cache key opens, with TLS', async () => {
    const hosted = host();
    expect(hosted.channel).toMatchObject({ auth: 'key', encrypted: true });
    await hosted.channel.publish({ store: 'valkey' });
    const { joined, published, hidden } = await joinedBy(hosted);

    expect(published).toMatchObject({ store: 'valkey', auth: 'key', host: '127.0.0.1' });
    expect(published.port).not.toBe(endpoint.port);
    expect(published.cert).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(joined.endpoint.port).not.toBe(published.port);
    await expect(exchange(hosted.channel, joined)).resolves.toEqual(['task-one']);

    // The key stays out of the logs of both sides.
    expect(hosted.hidden).toHaveLength(1);
    expect(hidden).toEqual(hosted.hidden);
    expect(JSON.stringify([hosted.logs, hosted.warnings, published])).not.toContain(hosted.hidden[0]);
    expect(hosted.logs).toContain(
      'Workers prove that they belong to this run with a key that the coordinator saved in the Actions cache.',
    );
    expect(hosted.tunnel.opened).toHaveLength(1);
  });

  it('puts its names under the scope that it is given, which workers must share', async () => {
    const hosted = host({ scope: 'cache' });
    await hosted.channel.publish({ store: 'valkey' });
    const { joined, published } = await joinedBy(hosted, 'queue', 'cache');
    await expect(exchange(hosted.channel, joined)).resolves.toEqual(['task-one']);
    expect([...hosted.cache.entries.keys()]).toEqual([expect.stringMatching(/^cache-key-queue:/)]);
    expect(published.cert).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(new X509Certificate(published.cert!).subject).toBe('CN=cache');
  });

  it('rejects a scope that is not lower case words joined by hyphens, on either side', async () => {
    expect(() => host({ scope: 'Cache' })).toThrow('not "Cache"');
    const hosted = host();
    await hosted.channel.publish({ store: 'valkey' });
    const published = await discoverEndpoint('queue', 1_000, 10, () => undefined, hosted.artifacts.client());
    await expect(
      joinChannel(published, {
        id: 'queue',
        keyCache: hosted.cache,
        log: () => undefined,
        hide: () => undefined,
        scope: 'a b',
      }),
    ).rejects.toThrow('not "a b"');
  });

  it('keeps the gate but sends the traffic plain with encrypt false, and warns', async () => {
    const hosted = host({ encrypt: false });
    expect(hosted.channel).toMatchObject({ auth: 'key', encrypted: false });
    expect(hosted.warnings).toEqual(["The queue's traffic is not encrypted, since encrypt is false."]);
    await hosted.channel.publish({ store: 'valkey' });
    const { joined, published } = await joinedBy(hosted);
    expect(published).toMatchObject({ auth: 'key' });
    expect(published.cert).toBeUndefined();
    await expect(exchange(hosted.channel, joined)).resolves.toEqual(['task-one']);
  });

  it('puts nothing in front of the queue with auth none, and joining returns the public address', async () => {
    const hosted = host({ auth: 'none' });
    expect(hosted.channel).toMatchObject({ auth: 'none', encrypted: false });
    expect(hosted.warnings).toEqual([]);
    await hosted.channel.publish({ store: 'valkey' });
    const { joined, published } = await joinedBy(hosted);
    expect(published).toMatchObject({ auth: 'none', port: endpoint.port });
    expect(published.cert).toBeUndefined();
    expect(joined.endpoint).toEqual(published);
    expect(await hosted.channel.reach()).toMatchObject({ host: '127.0.0.1', port: endpoint.port });
    await expect(exchange(hosted.channel, joined)).resolves.toEqual(['task-one']);
    expect(() => joined.close()).not.toThrow();
  });

  it('fails at once when the run cannot be gated as auth asks, before it opens anything', () => {
    const { kind, tunnel } = loopback();
    expect(() =>
      hostChannel({
        id: 'queue',
        auth: 'key',
        encrypt: true,
        tunnel: { kind, server: 'localhost' },
        port: endpoint.port,
        keyCache: new MemoryCache(workspace()),
        cacheAvailable: false,
        log: () => undefined,
        warn: () => undefined,
        hide: () => undefined,
        env: {},
      }),
    ).toThrow('This runner has no Actions cache to keep a key in, and auth is key');
    expect(tunnel.opened).toEqual([]);
  });

  it('times the tunnel, and stops it and the gate when it closes', async () => {
    const phases: string[] = [];
    const hosted = host({
      time: async (phase, work) => {
        phases.push(phase);
        return work;
      },
    });
    await hosted.channel.opened;
    expect(phases).toEqual(['tunnel']);
    await hosted.channel.close();
    expect(hosted.tunnel.stops).toBe(1);
    await hosted.channel.close();
  });

  it('passes on why the tunnel failed, and cleans up after it', async () => {
    const failing: TunnelKind = {
      name: 'failing',
      server: 'localhost',
      open: async () => {
        throw new Error('The tunnel did not open.');
      },
    };
    const hosted = host({ tunnel: { kind: failing, server: 'localhost' } });
    await expect(hosted.channel.opened).rejects.toThrow('The tunnel did not open.');
    await expect(hosted.channel.publish({ store: 'valkey' })).rejects.toThrow('The tunnel did not open.');
    await expect(hosted.channel.close()).resolves.toBeUndefined();
  });

  it('refuses a worker that is given another certificate than the coordinator made', async () => {
    const hosted = host();
    await hosted.channel.publish({ store: 'valkey' });
    const other = host();
    await other.channel.publish({ store: 'valkey' });
    const published = await discoverEndpoint('queue', 1_000, 10, () => undefined, hosted.artifacts.client());
    const stranger = await discoverEndpoint('queue', 1_000, 10, () => undefined, other.artifacts.client());
    const elsewhere = workspace();
    await expect(
      joinChannel(
        { ...published, ...(stranger.cert === undefined ? {} : { cert: stranger.cert }) },
        {
          id: 'queue',
          keyCache: hosted.cache.in(elsewhere),
          log: () => undefined,
          hide: () => undefined,
          workspace: elsewhere,
        },
      ),
    ).rejects.toThrow(
      "Could not open an encrypted connection to the coordinator: the queue's certificate is not the one",
    );
  });
});
