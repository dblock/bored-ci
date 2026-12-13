import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Answer, Verify } from './gate.js';
import { checkScope, DEFAULT_SCOPE } from './scope.js';

// Jobs that cannot get OIDC tokens, as in pull requests from forks, prove that they belong to a run with a key that the
// coordinator makes for the run and saves in the Actions cache. Only jobs can restore from the cache, and an entry that
// a pull request's run saved only by runs of that pull request, so the key reaches the workers and nobody outside.
// Each answer to the gate's challenge is a hash of the challenge with the key, so the key never crosses the tunnel, and
// an answer seen on its way through cannot be used again.

// The Actions cache, as the key uses it, so that tests can stand in for it. Entries restore on every system, since
// workers run on other systems than the coordinator.
export interface KeyCache {
  // Restores the entry with the key, returning the key, or undefined when there is none.
  restore(paths: string[], key: string): Promise<string | undefined>;
  // Saves the entry, returning its id, or -1 when the cache did not take it.
  save(paths: string[], key: string): Promise<number>;
}

// The file that holds the key while it is saved or restored, in the workspace. The cache ties entries to their paths,
// so the path is the same on every system, which a path outside the workspace is not.
export function keyPath(scope = DEFAULT_SCOPE): string {
  return `.${scope}-key/key`;
}

const KEY_BYTES = 32;

// Each attempt of a run has a key of its own, under the coordinator's name, since a run can have several.
export function keyName(
  id: string,
  run = process.env.GITHUB_RUN_ID ?? '0',
  attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1',
  scope = DEFAULT_SCOPE,
): string {
  return `${scope}-key-${id}:${run}-${attempt}`;
}

function keyFile(workspace: string, scope: string): string {
  return join(workspace, keyPath(scope));
}

// Makes a key and saves it in the cache for the workers of this attempt of the run. The file is gone when this
// returns, so that nothing a later step runs can read it.
export async function saveKey(
  id: string,
  cache: KeyCache,
  workspace = process.env.GITHUB_WORKSPACE ?? process.cwd(),
  scope = DEFAULT_SCOPE,
): Promise<string> {
  checkScope(scope);
  const key = randomBytes(KEY_BYTES).toString('hex');
  const file = keyFile(workspace, scope);
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, key, { mode: 0o600 });
    if ((await cache.save([keyPath(scope)], keyName(id, undefined, undefined, scope))) < 0) {
      throw new Error(
        'The coordinator could not save the key that workers prove themselves with in the Actions cache, so it runs nothing rather than leave the queue open; set auth to none to run without it.',
      );
    }
  } finally {
    await rm(dirname(file), { recursive: true, force: true });
  }
  return key;
}

export interface RestoreOptions {
  workspace?: string;
  scope?: string;
  // How often to look for the key, and how long to wait in between: the coordinator saves it before it publishes its
  // address, but the cache may take a moment to list a new entry.
  attempts?: number;
  delayMs?: number;
}

// Restores the key that the coordinator saved for this attempt of the run.
export async function restoreKey(id: string, cache: KeyCache, options: RestoreOptions = {}): Promise<string> {
  const { workspace = process.env.GITHUB_WORKSPACE ?? process.cwd(), attempts = 5, delayMs = 2000 } = options;
  const scope = checkScope(options.scope ?? DEFAULT_SCOPE);
  const file = keyFile(workspace, scope);
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if ((await cache.restore([keyPath(scope)], keyName(id, undefined, undefined, scope))) !== undefined) {
        const key = (await readFile(file, 'utf8')).trim();
        if (/^[0-9a-f]+$/.test(key) && key.length === KEY_BYTES * 2) return key;
        throw new Error('The Actions cache holds no key where the coordinator saved one for this run.');
      }
      if (attempt < attempts) await sleep(delayMs);
    }
  } finally {
    await rm(dirname(file), { recursive: true, force: true });
  }
  throw new Error(
    'This worker could not restore the key that the coordinator saved in the Actions cache to prove that it belongs to the run.',
  );
}

// The answer to a challenge: its hash with the key.
export function sign(key: string, challenge: string): string {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(challenge).digest('hex');
}

export function keyAnswer(key: string): Answer {
  return (challenge) => Promise.resolve(sign(key, challenge));
}

// Accepts the hash of the challenge with the same key.
export function keyVerifier(key: string): Verify {
  return (answer, challenge) => {
    const expected = Buffer.from(sign(key, challenge));
    const given = Buffer.from(answer);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return Promise.reject(new Error('The answer was not made with the key of this run.'));
    }
    return Promise.resolve();
  };
}
