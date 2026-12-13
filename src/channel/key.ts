import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeCertificate, type Certificate } from './certificate.js';
import type { Answer, Verify } from './gate.js';
import { checkScope, DEFAULT_SCOPE } from './scope.js';

// Jobs that cannot get OIDC tokens, as in pull requests from forks, prove that they belong to a run with a client
// certificate that the coordinator makes for the run and saves, with its private key, in the Actions cache. Only jobs can
// restore from the cache, and an entry that a pull request's run saved only runs of that pull request can restore, so the
// certificate reaches the workers and nobody outside. The gate asks every client for it in the TLS handshake, and trusts
// that certificate and no other, so a client that does not have it is refused before it can send a line. The private key
// never crosses the tunnel, and TLS does not let a signature be used twice.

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

// Makes the client certificate and its key and saves them in the cache for the workers of this attempt of the run. The
// file is gone when this returns, so that nothing a later step runs can read it.
export async function saveKey(
  id: string,
  cache: KeyCache,
  workspace = process.env.GITHUB_WORKSPACE ?? process.cwd(),
  scope = DEFAULT_SCOPE,
): Promise<Certificate> {
  checkScope(scope);
  const credential = await makeCertificate(new Date(), `${scope}-worker`);
  const file = keyFile(workspace, scope);
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, JSON.stringify(credential), { mode: 0o600 });
    if ((await cache.save([keyPath(scope)], keyName(id, undefined, undefined, scope))) < 0) {
      throw new Error(
        'The coordinator could not save the key that workers prove themselves with in the Actions cache, so it runs nothing rather than leave the queue open; set auth to none to run without it.',
      );
    }
  } finally {
    await rm(dirname(file), { recursive: true, force: true });
  }
  return credential;
}

export interface RestoreOptions {
  workspace?: string;
  scope?: string;
  // How often to look for the key, and how long to wait in between: the coordinator saves it before it publishes its
  // address, but the cache may take a moment to list a new entry.
  attempts?: number;
  delayMs?: number;
}

// Restores the certificate and key that the coordinator saved for this attempt of the run.
export async function restoreKey(id: string, cache: KeyCache, options: RestoreOptions = {}): Promise<Certificate> {
  const { workspace = process.env.GITHUB_WORKSPACE ?? process.cwd(), attempts = 5, delayMs = 2000 } = options;
  const scope = checkScope(options.scope ?? DEFAULT_SCOPE);
  const file = keyFile(workspace, scope);
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if ((await cache.restore([keyPath(scope)], keyName(id, undefined, undefined, scope))) !== undefined) {
        const credential = parseCredential(await readFile(file, 'utf8'));
        if (credential) return credential;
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

// What a file in the cache holds, if it is a certificate and its private key, in PEM.
function parseCredential(text: string): Certificate | undefined {
  try {
    const { cert, key } = JSON.parse(text) as Partial<Certificate>;
    if (typeof cert === 'string' && typeof key === 'string' && CERT.test(cert) && PRIVATE_KEY.test(key)) {
      return { cert, key };
    }
  } catch {
    // Anything that is not JSON is not a credential.
  }
  return undefined;
}

const CERT = /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n$/;
const PRIVATE_KEY = /^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END PRIVATE KEY-----\n$/;

// The lines of a private key that a job's logs must never show: GitHub masks a secret that spans lines only line by line.
export function secretLines(key: string): string[] {
  return key.split('\n').filter((line) => /^[A-Za-z0-9+/=]{8,}$/.test(line));
}

// The answer to a challenge. The gate has already checked the client's certificate in the TLS handshake, so the answer
// only says that the client has one.
export const certificateAnswer: Answer = () => Promise.resolve('certificate');

// Accepts that answer, from a client that the TLS handshake let through.
export const certificateVerifier: Verify = (answer) =>
  answer === 'certificate'
    ? Promise.resolve()
    : Promise.reject(new Error('The client did not answer with the certificate of this run.'));
