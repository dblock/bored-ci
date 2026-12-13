import { X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeCertificate } from '../../src/channel/certificate.js';
import { openGate, openPassage } from '../../src/channel/gate.js';
import {
  certificateAnswer,
  certificateVerifier,
  keyName,
  keyPath,
  restoreKey,
  saveKey,
  secretLines,
} from '../../src/channel/key.js';
import { connectValkey } from '../../src/stores/valkey.js';
import { MemoryCache } from '../helpers/memory-cache.js';
import { endpoint, prefix } from '../valkey.js';

const workspace = () => mkdtempSync(join(tmpdir(), 'bored-ci-key-'));

describe('keyName', () => {
  it('names a key for each attempt of a run, under the name of the coordinator', () => {
    expect(keyName('queue', '12', '3')).toBe('bored-ci-key-queue:12-3');
    expect(keyName('queue')).toBe(
      `bored-ci-key-queue:${process.env.GITHUB_RUN_ID ?? '0'}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}`,
    );
  });

  it('takes the name of its scope, and so does the path of its file', () => {
    expect(keyName('queue', '12', '3', 'cache')).toBe('cache-key-queue:12-3');
    expect(keyPath()).toBe('.bored-ci-key/key');
    expect(keyPath('cache')).toBe('.cache-key/key');
  });
});

describe('saveKey and restoreKey', () => {
  it('keep the keys of two scopes with the same id apart', async () => {
    const [coordinator, worker] = [workspace(), workspace()];
    const cache = new MemoryCache(coordinator);
    const mine = await saveKey('queue', cache, coordinator, 'cache');
    const theirs = await saveKey('queue', cache, coordinator);
    expect(mine).not.toEqual(theirs);
    await expect(restoreKey('queue', cache.in(worker), { workspace: worker, scope: 'cache' })).resolves.toEqual(mine);
    await expect(restoreKey('queue', cache.in(worker), { workspace: worker })).resolves.toEqual(theirs);
    expect(new Set(cache.paths.flat())).toEqual(new Set(['.cache-key/key', keyPath()]));
    await expect(saveKey('queue', cache, coordinator, 'No')).rejects.toThrow('not "No"');
    await expect(restoreKey('queue', cache, { scope: 'No' })).rejects.toThrow('not "No"');
  });

  it('pass a new key from the coordinator to a worker on another runner, and leave no file behind', async () => {
    const [coordinator, worker] = [workspace(), workspace()];
    const cache = new MemoryCache(coordinator);
    const key = await saveKey('queue', cache, coordinator);
    expect(key.cert).toMatch(/^-----BEGIN CERTIFICATE-----\n/);
    expect(key.key).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
    expect(new X509Certificate(key.cert).subject).toBe('CN=bored-ci-worker');
    expect(await saveKey('other', cache, coordinator)).not.toEqual(key);
    expect(existsSync(join(coordinator, '.bored-ci-key'))).toBe(false);

    await expect(restoreKey('queue', cache.in(worker), { workspace: worker })).resolves.toEqual(key);
    expect(existsSync(join(worker, '.bored-ci-key'))).toBe(false);
    // The cache ties entries to their paths, so every system gives the same one.
    expect(new Set(cache.paths.flat())).toEqual(new Set([keyPath()]));
  });

  it('uses the workspace of the job', async () => {
    const dir = workspace();
    const previous = process.env.GITHUB_WORKSPACE;
    process.env.GITHUB_WORKSPACE = dir;
    try {
      const cache = new MemoryCache(dir);
      const key = await saveKey('queue', cache);
      await expect(restoreKey('queue', cache)).resolves.toEqual(key);
    } finally {
      if (previous === undefined) delete process.env.GITHUB_WORKSPACE;
      else process.env.GITHUB_WORKSPACE = previous;
    }
  });

  it('fails rather than leave the queue open when the cache does not take the key', async () => {
    const dir = workspace();
    const cache = new MemoryCache(dir);
    cache.refuses = true;
    await expect(saveKey('queue', cache, dir)).rejects.toThrow(
      'The coordinator could not save the key that workers prove themselves with in the Actions cache, so it runs nothing rather than leave the queue open; set auth to none to run without it.',
    );
    expect(existsSync(join(dir, '.bored-ci-key'))).toBe(false);
  });

  it('looks again for a key that the cache does not list yet', async () => {
    const dir = workspace();
    const cache = new MemoryCache(dir);
    const key = await saveKey('queue', cache, dir);
    cache.misses = 2;
    await expect(restoreKey('queue', cache, { workspace: dir, attempts: 3, delayMs: 1 })).resolves.toEqual(key);
  });

  it('fails when the cache has no key, or holds something else', async () => {
    const dir = workspace();
    const cache = new MemoryCache(dir);
    await expect(restoreKey('queue', cache, { workspace: dir, attempts: 2, delayMs: 1 })).rejects.toThrow(
      'This worker could not restore the key that the coordinator saved in the Actions cache to prove that it belongs to the run.',
    );
    expect(cache.paths).toHaveLength(2);

    for (const held of ['not a key', '{}', JSON.stringify({ cert: 'x', key: 'y' })]) {
      cache.entries.set(keyName('queue'), held);
      await expect(restoreKey('queue', cache, { workspace: dir })).rejects.toThrow(
        'The Actions cache holds no key where the coordinator saved one for this run.',
      );
    }
    cache.entries.set(keyName('queue'), 'not a key');
    await expect(restoreKey('queue', cache, { workspace: dir })).rejects.toThrow(
      'The Actions cache holds no key where the coordinator saved one for this run.',
    );
    expect(existsSync(join(dir, '.bored-ci-key'))).toBe(false);
  });
});

describe('secretLines', () => {
  it('are the lines of the private key, and not its header or footer', async () => {
    const { key } = await makeCertificate();
    const lines = secretLines(key);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('')).toBe(
      key
        .split('\n')
        .filter((line) => !line.startsWith('-----') && line !== '')
        .join(''),
    );
    expect(lines.every((line) => !line.includes('-----'))).toBe(true);
  });
});

describe('certificateAnswer and certificateVerifier', () => {
  it('accept the answer that says the client has a certificate, and nothing else', async () => {
    const answer = await certificateAnswer('challenge');
    await expect(certificateVerifier(answer, 'challenge')).resolves.toBeUndefined();
    for (const wrong of ['', 'password', 'certificate ']) {
      await expect(certificateVerifier(wrong, 'challenge')).rejects.toThrow(
        'The client did not answer with the certificate of this run.',
      );
    }
  });
});

describe('a gate with a client certificate', () => {
  const closers: (() => void)[] = [];
  afterEach(() => closers.splice(0).forEach((close) => close()));

  async function opened() {
    const server = await makeCertificate();
    const client = await makeCertificate(new Date(), 'bored-ci-worker');
    const gate = await openGate(endpoint, certificateVerifier, {
      timeoutMs: 2_000,
      certificate: server,
      clients: client.cert,
    });
    closers.push(() => gate.close());
    return { server, client, remote: { host: '127.0.0.1', port: gate.port } };
  }

  it('lets a worker with the certificate through to the store', async () => {
    const { server, client, remote } = await opened();
    const passage = await openPassage(remote, certificateAnswer, {
      timeoutMs: 2_000,
      trust: server.cert,
      identity: client,
    });
    closers.push(() => passage.close());
    await passage.check();
    const queue = await connectValkey(passage, prefix(), 5_000);
    try {
      expect(await queue.summary()).toMatchObject({ workers: [], results: {} });
    } finally {
      await queue.close();
    }
  });

  it('has to speak TLS to check certificates', async () => {
    const { cert } = await makeCertificate();
    await expect(openGate(endpoint, certificateVerifier, { clients: cert })).rejects.toThrow(
      'A gate that checks the certificates of clients must speak TLS.',
    );
  });

  it('refuses a worker without one, and one with another, before it can send a line', async () => {
    const { server, remote } = await opened();
    const stranger = await makeCertificate(new Date(), 'bored-ci-worker');
    const expected = (suffix: string) =>
      `The coordinator closed the connection before it greeted this worker, which it does when it does not accept the certificate of this job${suffix}.`;
    for (const [identity, suffix] of [
      [undefined, ', which has none'],
      [stranger, ''],
    ] as const) {
      const outsider = await openPassage(remote, certificateAnswer, {
        timeoutMs: 2_000,
        trust: server.cert,
        ...(identity ? { identity } : {}),
      });
      closers.push(() => outsider.close());
      await expect(outsider.check()).rejects.toThrow(expected(suffix));
    }
  });
});
