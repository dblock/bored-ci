import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { filesOf, isAlive, readState, spawnDetached, type Files } from '../../src/channel/detached.js';
import { finishHost, serveHost, startHost, waitForPort, type ServeHostOptions } from '../../src/channel/host.js';
import { finishJoin, serveJoin, startJoin, type ServeJoinOptions } from '../../src/channel/join.js';
import { countLeft } from '../../src/channel/endpoint.js';
import { connectValkey } from '../../src/stores/valkey.js';
import { freePort } from '../../src/stores/container.js';
import type { TunnelKind } from '../../src/tunnels/index.js';
import { MemoryArtifacts } from '../helpers/artifacts.js';
import { MemoryCache } from '../helpers/memory-cache.js';
import { endpoint, fixed, prefix } from '../valkey.js';

const directory = () => mkdtempSync(join(tmpdir(), 'bored-ci-lifecycle-'));
const served: Promise<void>[] = [];
const pids: number[] = [];
afterEach(async () => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // It already stopped.
    }
  }
  await Promise.allSettled(served.splice(0));
});

const loopback: TunnelKind = {
  name: 'loopback',
  server: 'localhost',
  open: async (port) => ({ host: '127.0.0.1', port, stop: () => undefined }),
};

// Stands in for the detached process: the serving function runs here, and a real process that ends when the stop file
// appears gives it the pid that the step watches, as the detached process would.
function spawnHere(serve: (pid: number) => Promise<void>, files: Files): typeof spawnDetached {
  return (_entry, _env, logFile) => {
    const script = join(directory(), 'watch.cjs');
    writeFileSync(
      script,
      `const fs = require('node:fs'); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(files.stop)})) process.exit(0); }, 20);`,
    );
    const pid = spawnDetached(script, process.env, logFile);
    pids.push(pid);
    served.push(serve(pid));
    return pid;
  };
}

function hosting(overrides: Partial<ServeHostOptions> = {}) {
  const dir = directory();
  const files = filesOf('host', 'share', dir);
  const logs: string[] = [];
  const artifacts = new MemoryArtifacts();
  const options: Omit<ServeHostOptions, 'pid'> = {
    name: 'share',
    files,
    port: endpoint.port,
    auth: 'key',
    encrypt: true,
    tunnel: { kind: loopback, server: 'localhost' },
    keyCache: new MemoryCache(dir),
    cacheAvailable: true,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    hide: () => undefined,
    env: {},
    workspace: dir,
    artifacts: artifacts.client(),
    ...overrides,
  };
  const start = (startTimeoutMs = 10_000) =>
    startHost({
      entry: 'unused',
      env: {},
      files,
      startTimeoutMs,
      spawn: spawnHere((pid) => serveHost({ ...options, pid }), files),
    });
  return { files, logs, artifacts, options, start, cache: options.keyCache as MemoryCache, dir };
}

function joining(host: ReturnType<typeof hosting>, overrides: Partial<ServeJoinOptions> = {}) {
  const dir = directory();
  const files = filesOf('join', 'share', dir);
  const logs: string[] = [];
  const options: Omit<ServeJoinOptions, 'pid'> = {
    name: 'share',
    files,
    keyCache: Object.assign(new MemoryCache(dir), { entries: host.cache.entries }),
    log: (line) => logs.push(line),
    hide: () => undefined,
    workspace: dir,
    artifacts: host.artifacts.client(),
    discoverTimeoutMs: 5_000,
    intervalMs: 10,
    ...overrides,
  };
  const start = (startTimeoutMs = 10_000) =>
    startJoin({
      entry: 'unused',
      env: {},
      files,
      startTimeoutMs,
      spawn: spawnHere((pid) => serveJoin({ ...options, pid }), files),
    });
  return { files, logs, options, start };
}

describe('waitForPort', () => {
  it('returns once something listens, and fails with what to do when nothing does', async () => {
    await expect(waitForPort(endpoint.port, 1_000)).resolves.toBeUndefined();
    const closed = await freePort();
    await expect(waitForPort(closed, 200, 20)).rejects.toThrow(
      `Nothing listens on port ${closed}; start the service before the channel, which waits 0 second(s) for it.`,
    );
  });
});

describe('a host and its workers', () => {
  it('share a service, and the channel closes once the workers are done', async () => {
    const host = hosting();
    const started = await host.start();
    expect(started.state).toMatchObject({ status: 'ready', pid: started.pid });
    expect(started.state.endpoint).toMatch(/^127\.0\.0\.1:\d+$/);

    const [first, second] = [joining(host), joining(host)];
    const [one, two] = [await first.start(), await second.start()];
    expect(one.port).not.toBe(two.port);

    // One worker fills the shared service and the other takes from it, each through its own local port.
    const name = prefix();
    const writer = await connectValkey({ host: '127.0.0.1', port: one.port }, name, 5_000);
    const reader = await connectValkey({ host: '127.0.0.1', port: two.port }, name, 5_000);
    try {
      await writer.fill(['shared-task'], { batching: fixed(1), retries: 0 });
      const id = await reader.register({ job: 'worker', runner: 'runner-2' }, 30);
      expect(await reader.take(id, fixed(1))).toEqual(['shared-task']);
    } finally {
      writer.close();
      reader.close();
    }

    const lines: string[] = [];
    await finishJoin({ name: 'share', files: first.files, pid: one.pid, artifacts: host.artifacts.client() });
    expect(isAlive(one.pid)).toBe(false);
    expect(await countLeft('share', host.artifacts.client())).toBe(1);
    await finishJoin({ name: 'share', files: second.files, pid: two.pid, artifacts: host.artifacts.client() });

    const left = await finishHost({
      name: 'share',
      files: host.files,
      pid: started.pid,
      workers: 2,
      timeoutMs: 5_000,
      intervalMs: 10,
      log: (line) => lines.push(line),
      artifacts: host.artifacts.client(),
    });
    expect(left).toBe(2);
    expect(isAlive(started.pid)).toBe(false);
    await Promise.all(served);
    expect(lines.at(-1)).toBe('2 of 2 worker(s) are done with the channel.');
  });

  it('closes at once when the host expects no number of workers', async () => {
    const host = hosting();
    const started = await host.start();
    await expect(
      finishHost({ name: 'share', files: host.files, pid: started.pid, log: () => undefined }),
    ).resolves.toBeUndefined();
    expect(isAlive(started.pid)).toBe(false);
    await Promise.all(served);
  });

  it('gives up on workers that never finish, and says how many did', async () => {
    const host = hosting();
    const started = await host.start();
    const lines: string[] = [];
    const left = await finishHost({
      name: 'share',
      files: host.files,
      pid: started.pid,
      workers: 3,
      timeoutMs: 80,
      intervalMs: 10,
      log: (line) => lines.push(line),
      artifacts: host.artifacts.client(),
    });
    expect(left).toBe(0);
    expect(lines).toEqual(['0 of 3 worker(s) are done with the channel.']);
    expect(isAlive(started.pid)).toBe(false);
  });

  it('fail at once, with the reason, when nothing listens where the host was told to look', async () => {
    const closed = await freePort();
    const host = hosting({ port: closed, serviceTimeoutMs: 100 });
    await expect(host.start()).rejects.toThrow(`Nothing listens on port ${closed};`);
    expect(await readState(host.files.state)).toMatchObject({ status: 'failed' });
    expect(host.logs.some((line) => line.startsWith('The channel failed: Nothing listens'))).toBe(true);

    // A worker that joins hears why instead of waiting for an address.
    await expect(joining(host).start()).rejects.toThrow(`The coordinator failed: Nothing listens on port ${closed};`);
  });

  it('fail with the reason when the run cannot be gated as asked', async () => {
    const host = hosting({ encrypt: false });
    await expect(host.start()).rejects.toThrow('Workers prove themselves with a certificate when auth is key');
  });

  it('fail to join when the host never publishes', async () => {
    const host = hosting();
    const worker = joining(host, { discoverTimeoutMs: 80 });
    await expect(worker.start()).rejects.toThrow('The coordinator did not publish share-endpoint-1 within 0 second(s)');
    expect(worker.logs.at(-1)).toMatch(/^Could not join the channel: The coordinator did not publish/);
  });
});
