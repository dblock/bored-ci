import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactNotFoundError, DefaultArtifactClient, type ArtifactClient, type FindOptions } from '@actions/artifact';
import type { Endpoint } from './client.js';
import type { Phase } from './phases.js';
import type { Summary } from './queue.js';
import type { Timings } from './timings.js';
import { message, sleep } from './client.js';

const FILE = 'endpoint.json';

// Names the artifacts of one kind, each unique to a run attempt, so that re-running all jobs starts afresh.
function artifactOf(kind: string) {
  return (name: string, attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1'): string => `${name}-${kind}-${attempt}`;
}

// The artifact that carries the endpoint.
export const artifactName = artifactOf('endpoint');

// The artifact that the coordinator publishes when it stops, so that workers that start later exit at once.
export const doneArtifactName = artifactOf('done');

// The artifact that holds the results of a run attempt, which bored-ci status reads.
export const resultsArtifactName = artifactOf('results');

export const RESULTS_FILE = 'results.json';

// What the results artifact holds: the number of tasks, the queue's summary, and the timings that the coordinator
// learned from the run, if any; and, to show where a run spends its time, the phases of the coordinator's work and the
// seconds that each worker spent on batches, by its id.
export interface Results extends Summary {
  total: number;
  timings?: Timings;
  phases?: Phase[];
  busy?: Record<string, number>;
}

// The coordinator failed before workers could connect, so waiting longer will not help.
export class CoordinatorFailedError extends Error {}

// How workers prove that they belong to the run through the coordinator's gate: with OIDC tokens, with the key that
// the coordinator saves in the Actions cache, or not at all.
export type Auth = 'oidc' | 'key' | 'none';

const AUTHS: unknown[] = ['oidc', 'key', 'none'] satisfies Auth[];

// Where workers find the queue: the kind of store, by name, its public address, how to get through to it, and, when the
// gate speaks TLS, the only certificate, in PEM, that workers trust it to present.
export interface Published extends Endpoint {
  store: string;
  auth: Auth;
  cert?: string;
}

const CERTIFICATE = /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n$/;

export function parseEndpoint(text: string): Published {
  const value = JSON.parse(text) as Partial<Published> & { error?: unknown };
  if (typeof value.error === 'string') throw new CoordinatorFailedError(`The coordinator failed: ${value.error}`);
  if (
    typeof value.store !== 'string' ||
    typeof value.host !== 'string' ||
    typeof value.port !== 'number' ||
    !AUTHS.includes(value.auth) ||
    (value.cert !== undefined && (typeof value.cert !== 'string' || !CERTIFICATE.test(value.cert)))
  ) {
    throw new Error(`The endpoint artifact holds no endpoint: ${text}`);
  }
  const published = { store: value.store, host: value.host, port: value.port, auth: value.auth as Auth };
  return value.cert === undefined ? published : { ...published, cert: value.cert };
}

// Uploads an artifact with one JSON file, kept for a day unless given another retention, or null for the
// repository's default.
async function upload(
  artifact: string,
  content: object,
  artifacts: ArtifactClient,
  file = FILE,
  retentionDays: number | null = 1,
): Promise<void> {
  await inTemporaryDirectory(async (dir) => {
    await writeFile(join(dir, file), JSON.stringify(content));
    await artifacts.uploadArtifact(artifact, [join(dir, file)], dir, retentionDays === null ? {} : { retentionDays });
  });
}

async function inTemporaryDirectory<T>(action: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-'));
  try {
    return await action(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Downloads the artifact with an id, as getArtifact finds it, in another run when given one, and returns the text of
// the JSON file that it holds.
export async function downloadFile(
  client: ArtifactClient,
  id: number,
  file = FILE,
  findBy?: FindOptions['findBy'],
): Promise<string> {
  return inTemporaryDirectory(async (dir) => {
    await client.downloadArtifact(id, { path: dir, ...(findBy ? { findBy } : {}) });
    return readFile(join(dir, file), 'utf8');
  });
}

export async function publishEndpoint(
  name: string,
  store: string,
  endpoint: Endpoint,
  auth: Auth,
  cert: string | undefined,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  const published = { store, host: endpoint.host, port: endpoint.port, auth };
  await upload(artifactName(name), cert === undefined ? published : { ...published, cert }, artifacts);
}

// Tells waiting workers that the coordinator failed, so that they fail at once with its error.
export async function publishFailure(
  name: string,
  error: string,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  await upload(artifactName(name), { error }, artifacts);
}

// Tells workers that start later that every task has a final result and the coordinator's queues are going away:
// the queues that workers named, and '' for the one of workers that named none.
export async function publishDone(
  name: string,
  queues: string[],
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  await upload(doneArtifactName(name), { done: true, queues }, artifacts);
}

// Publishes the results of the run attempt, kept as long as the repository keeps artifacts, for bored-ci status.
export async function publishResults(
  name: string,
  results: Results,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  await upload(resultsArtifactName(name), results, artifacts, RESULTS_FILE, null);
}

// Every queue, when a coordinator that is done does not say which queues it finished.
export const EVERY_QUEUE = 'every';

// The queues that a coordinator that is done finished, with '' for the one of workers that named none, or every queue
// when it does not say, and undefined when it has not published that it is done. Any error in finding that it is done
// counts as not done, so that a worker goes on to connect and reports what it finds.
export async function finishedQueues(
  name: string,
  client: ArtifactClient = new DefaultArtifactClient(),
): Promise<string[] | typeof EVERY_QUEUE | undefined> {
  let id;
  try {
    ({
      artifact: { id },
    } = await client.getArtifact(doneArtifactName(name)));
  } catch {
    return undefined;
  }
  try {
    const { queues } = JSON.parse(await downloadFile(client, id)) as { queues?: unknown };
    return Array.isArray(queues) ? queues.map(String) : EVERY_QUEUE;
  } catch {
    return EVERY_QUEUE;
  }
}

// How long a worker waits before it checks again for the coordinator's endpoint, given how long it has waited: every
// second in the first minute, when a coordinator that starts with the workers publishes, then every 5 seconds.
export function pollInterval(waitedMs: number): number {
  return waitedMs < 60_000 ? 1_000 : 5_000;
}

// Waits for the coordinator to publish its endpoint, checking every interval, a number or one given by how long it has
// waited, until the timeout.
export async function discoverEndpoint(
  name: string,
  timeoutMs: number,
  intervalMs: number | ((waitedMs: number) => number),
  log: (line: string) => void,
  client: ArtifactClient = new DefaultArtifactClient(),
): Promise<Published> {
  const artifact = artifactName(name);
  const started = Date.now();
  const deadline = started + timeoutMs;
  log(`Waiting for the coordinator to publish ${artifact}.`);
  for (;;) {
    try {
      const { artifact: found } = await client.getArtifact(artifact);
      return parseEndpoint(await downloadFile(client, found.id));
    } catch (error) {
      if (error instanceof CoordinatorFailedError) throw error;
      if (!(error instanceof ArtifactNotFoundError)) log(`Could not read ${artifact}: ${message(error)}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `The coordinator did not publish ${artifact} within ${Math.round(timeoutMs / 1000)} second(s); check that a coordinator with the same name runs in this workflow.`,
      );
    }
    const interval = typeof intervalMs === 'number' ? intervalMs : intervalMs(Date.now() - started);
    await sleep(interval);
  }
}

// The results of an earlier attempt whose coordinator finished, and which attempt that was.
export interface Previous {
  attempt: number;
  results: Results;
}

// Finds the results of the latest attempt before this one whose coordinator finished. Re-running only failed jobs
// does not run that coordinator again, so the workers that failed can replay its failed tasks. Any error counts as no
// earlier results, so that a worker goes on to wait for a coordinator as before. The results of a queue that workers
// name are under the key of that queue.
export async function previousResults(
  name: string,
  attempt: number,
  log: (line: string) => void,
  client: ArtifactClient = new DefaultArtifactClient(),
  key = name,
): Promise<Previous | undefined> {
  for (let earlier = attempt - 1; earlier >= 1; earlier -= 1) {
    try {
      await client.getArtifact(doneArtifactName(name, String(earlier)));
    } catch (error) {
      if (error instanceof ArtifactNotFoundError) continue;
      log(`Could not read ${doneArtifactName(name, String(earlier))}: ${message(error)}`);
      return undefined;
    }
    const artifact = resultsArtifactName(key, String(earlier));
    try {
      const { artifact: found } = await client.getArtifact(artifact);
      const results = JSON.parse(await downloadFile(client, found.id, RESULTS_FILE)) as Results;
      return { attempt: earlier, results };
    } catch (error) {
      log(`Could not read ${artifact}: ${message(error)}`);
      return undefined;
    }
  }
  return undefined;
}
