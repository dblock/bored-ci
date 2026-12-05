import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactNotFoundError, DefaultArtifactClient, type ArtifactClient } from '@actions/artifact';
import type { Endpoint } from './client.js';
import type { Phase } from './phases.js';
import type { Summary } from './queue.js';
import type { Timings } from './timings.js';
import { message } from './client.js';

const FILE = 'endpoint.json';

// The artifact that carries the endpoint, unique to a run attempt, so that re-running all jobs starts afresh.
export function artifactName(name: string, attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1'): string {
  return `${name}-endpoint-${attempt}`;
}

// The artifact that the coordinator publishes when it stops, so that workers that start later exit at once.
export function doneArtifactName(name: string, attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1'): string {
  return `${name}-done-${attempt}`;
}

// The artifact that holds the results of a run attempt, which bored-ci status reads.
export function resultsArtifactName(name: string, attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1'): string {
  return `${name}-results-${attempt}`;
}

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

// How workers prove that they belong to the run: with OIDC tokens through the coordinator's gate, or not at all.
export type Auth = 'oidc' | 'none';

// Where workers find the queue: the kind of store, by name, its public address, and how to get through to it.
export interface Published extends Endpoint {
  store: string;
  auth: Auth;
}

export function parseEndpoint(text: string): Published {
  const value = JSON.parse(text) as Partial<Published> & { error?: unknown };
  if (typeof value.error === 'string') throw new CoordinatorFailedError(`The coordinator failed: ${value.error}`);
  if (
    typeof value.store !== 'string' ||
    typeof value.host !== 'string' ||
    typeof value.port !== 'number' ||
    (value.auth !== 'oidc' && value.auth !== 'none')
  ) {
    throw new Error(`The endpoint artifact holds no endpoint: ${text}`);
  }
  return { store: value.store, host: value.host, port: value.port, auth: value.auth };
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
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-'));
  await writeFile(join(dir, file), JSON.stringify(content));
  await artifacts.uploadArtifact(artifact, [join(dir, file)], dir, retentionDays === null ? {} : { retentionDays });
}

export async function publishEndpoint(
  name: string,
  store: string,
  endpoint: Endpoint,
  auth: Auth,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  await upload(artifactName(name), { store, host: endpoint.host, port: endpoint.port, auth }, artifacts);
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
  artifacts: ArtifactClient = new DefaultArtifactClient(),
  queues: string[] = [''],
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

// Whether the coordinator has published that it is done. Errors other than a missing artifact count as not done, so
// that a worker goes on to connect and reports what it finds.
export async function coordinatorDone(
  name: string,
  client: ArtifactClient = new DefaultArtifactClient(),
): Promise<boolean> {
  return (await finishedQueues(name, client)) !== undefined;
}

// Every queue, when a coordinator that is done does not say which queues it finished.
export const EVERY_QUEUE = 'every';

// The queues that a coordinator that is done finished, with '' for the one of workers that named none, or every queue
// when it does not say, and undefined when it has not published that it is done.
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
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-'));
    await client.downloadArtifact(id, { path: dir });
    const { queues } = JSON.parse(await readFile(join(dir, FILE), 'utf8')) as { queues?: unknown };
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
      const dir = await mkdtemp(join(tmpdir(), 'bored-ci-'));
      await client.downloadArtifact(found.id, { path: dir });
      return parseEndpoint(await readFile(join(dir, FILE), 'utf8'));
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
    await new Promise((resolve) => setTimeout(resolve, interval));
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
      const dir = await mkdtemp(join(tmpdir(), 'bored-ci-'));
      await client.downloadArtifact(found.id, { path: dir });
      return { attempt: earlier, results: JSON.parse(await readFile(join(dir, RESULTS_FILE), 'utf8')) as Results };
    } catch (error) {
      log(`Could not read ${artifact}: ${message(error)}`);
      return undefined;
    }
  }
  return undefined;
}
