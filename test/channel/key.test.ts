import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openGate, openPassage } from '../../src/channel/gate.js';
import { keyPath, keyAnswer, keyName, keyVerifier, restoreKey, saveKey, sign } from '../../src/channel/key.js';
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
    expect(mine).not.toBe(theirs);
    await expect(restoreKey('queue', cache.in(worker), { workspace: worker, scope: 'cache' })).resolves.toBe(mine);
    await expect(restoreKey('queue', cache.in(worker), { workspace: worker })).resolves.toBe(theirs);
    expect(new Set(cache.paths.flat())).toEqual(new Set(['.cache-key/key', keyPath()]));
    await expect(saveKey('queue', cache, coordinator, 'No')).rejects.toThrow('not "No"');
    await expect(restoreKey('queue', cache, { scope: 'No' })).rejects.toThrow('not "No"');
  });

  it('pass a new key from the coordinator to a worker on another runner, and leave no file behind', async () => {
    const [coordinator, worker] = [workspace(), workspace()];
    const cache = new MemoryCache(coordinator);
    const key = await saveKey('queue', cache, coordinator);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await saveKey('other', cache, coordinator)).not.toBe(key);
    expect(existsSync(join(coordinator, '.bored-ci-key'))).toBe(false);

    await expect(restoreKey('queue', cache.in(worker), { workspace: worker })).resolves.toBe(key);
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
      await expect(restoreKey('queue', cache)).resolves.toBe(key);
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
    await expect(restoreKey('queue', cache, { workspace: dir, attempts: 3, delayMs: 1 })).resolves.toBe(key);
  });

  it('fails when the cache has no key, or holds something else', async () => {
    const dir = workspace();
    const cache = new MemoryCache(dir);
    await expect(restoreKey('queue', cache, { workspace: dir, attempts: 2, delayMs: 1 })).rejects.toThrow(
      'This worker could not restore the key that the coordinator saved in the Actions cache to prove that it belongs to the run.',
    );
    expect(cache.paths).toHaveLength(2);

    cache.entries.set(keyName('queue'), 'not a key');
    await expect(restoreKey('queue', cache, { workspace: dir })).rejects.toThrow(
      'The Actions cache holds no key where the coordinator saved one for this run.',
    );
    expect(existsSync(join(dir, '.bored-ci-key'))).toBe(false);
  });
});

describe('keyAnswer and keyVerifier', () => {
  const key = 'ab'.repeat(32);
  const other = 'cd'.repeat(32);

  it('accept the hash of the challenge with the same key', async () => {
    const answer = await keyAnswer(key)('challenge');
    expect(answer).toBe(sign(key, 'challenge'));
    expect(answer).toMatch(/^[0-9a-f]{64}$/);
    expect(answer).not.toContain(key);
    await expect(keyVerifier(key)(answer, 'challenge')).resolves.toBeUndefined();
  });

  it('refuse an answer for another challenge, made with another key, or of another length', async () => {
    const error = 'The answer was not made with the key of this run.';
    await expect(keyVerifier(key)(sign(key, 'challenge'), 'another')).rejects.toThrow(error);
    await expect(keyVerifier(key)(sign(other, 'challenge'), 'challenge')).rejects.toThrow(error);
    await expect(keyVerifier(key)('', 'challenge')).rejects.toThrow(error);
    await expect(keyVerifier(key)(key, 'challenge')).rejects.toThrow(error);
  });
});

describe('a gate with a key', () => {
  const closers: (() => void)[] = [];
  afterEach(() => closers.splice(0).forEach((close) => close()));

  it('lets a worker with the key through to the store, and refuses one without', async () => {
    const key = 'ab'.repeat(32);
    const gate = await openGate(endpoint, keyVerifier(key), { timeoutMs: 2_000 });
    closers.push(() => gate.close());
    const remote = { host: '127.0.0.1', port: gate.port };

    const passage = await openPassage(remote, keyAnswer(key), { timeoutMs: 2_000 });
    closers.push(() => passage.close());
    await passage.check();
    const queue = await connectValkey(passage, prefix(), 5_000);
    try {
      expect(await queue.summary()).toMatchObject({ workers: [], results: {} });
    } finally {
      await queue.close();
    }

    const outsider = await openPassage(remote, keyAnswer('cd'.repeat(32)), { timeoutMs: 2_000 });
    closers.push(() => outsider.close());
    await expect(outsider.check()).rejects.toThrow('The answer was not made with the key of this run.');
  });
});
