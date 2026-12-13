import { ArtifactNotFoundError, DefaultArtifactClient, type ArtifactClient } from '@actions/artifact';
import { artifactOf, downloadFile, upload } from './artifacts.js';
import {
  discoverChannelEndpoint,
  parseChannelEndpoint,
  publishChannelEndpoint,
  type Auth,
  type ChannelEndpoint,
} from './channel/endpoint.js';
import type { Endpoint } from './client.js';
import type { Phase } from './phases.js';
import type { Summary } from './queue.js';
import type { Timings } from './timings.js';
import { message } from './client.js';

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

// Where workers find the queue: the kind of store, by name, and how to reach the channel in front of it.
export interface Published extends ChannelEndpoint {
  store: string;
}

export function parseEndpoint(text: string): Published {
  const { extra, ...channel } = parseChannelEndpoint(text);
  if (typeof extra.store !== 'string') throw new Error(`The endpoint artifact holds no endpoint: ${text}`);
  return { ...channel, store: extra.store };
}

export async function publishEndpoint(
  name: string,
  store: string,
  endpoint: Endpoint,
  auth: Auth,
  cert: string | undefined,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  await publishChannelEndpoint(name, endpoint, auth, cert, { store }, artifacts);
}

// Waits for the coordinator to publish where the queue is.
export function discoverEndpoint(
  name: string,
  timeoutMs: number,
  intervalMs: number | ((waitedMs: number) => number),
  log: (line: string) => void,
  client: ArtifactClient = new DefaultArtifactClient(),
): Promise<Published> {
  return discoverChannelEndpoint(name, timeoutMs, intervalMs, log, parseEndpoint, client);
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
