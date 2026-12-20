import { ArtifactNotFoundError, DefaultArtifactClient, type ArtifactClient } from '@actions/artifact';
import { discoverChannelEndpoint, parseChannelEndpoint, type ChannelEndpoint } from 'actions-tunnel';
import { artifactOf, downloadFile, upload } from './artifacts.js';
import type { Phase } from './phases.js';
import type { Summary } from './queue.js';
import type { Timings } from './timings.js';
import { message } from './util.js';

// The one service that the channel puts in front of the coordinator's runner: the store that holds the queue.
export const STORE_SERVICE = 'store';

// What the channel puts on the wire and in the Actions cache, which every coordinator and worker of bored-ci shares.
export const SCOPE = 'bored-ci';

// The artifact that the coordinator publishes when it stops, so that workers that start later exit at once.
export const doneArtifactName = artifactOf('done');

// The artifact that the coordinator publishes when its queue-wait is over and it refuses more queues, while the queues
// that it heard from still run, so that workers it refuses say why.
export const waitedArtifactName = artifactOf('waited');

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

// The protocol that a coordinator and its workers speak: the calls of the queue, their arguments and what they answer,
// and the keys of the store. It grows by one with every change that a worker or a coordinator of the protocol before
// would not understand. An endpoint that names none is of a coordinator from before endpoints named one, which spoke 1.
export const PROTOCOL = 1;

// Where workers find the queue: the kind of store, by name, and how to reach the channel in front of it. The coordinator
// also says which commit its run is of, the repository and the ref, when it runs in GitHub Actions, for a worker that
// does not check the repository out itself, such as one on a laptop.
export interface Published extends ChannelEndpoint {
  store: string;
  // The protocol that the coordinator speaks.
  protocol: number;
  // How workers reach the store: through the run's artifacts, when it is artifacts, or else through the channel.
  transport?: string;
  // Whether the coordinator runs heartbeats that workers upload apart from their other calls, through the artifacts.
  beats?: boolean;
  // Whether the coordinator runs a call once however many copies of it workers upload through the artifacts.
  copies?: boolean;
  sha?: string;
  repository?: string;
  ref?: string;
}

// What the coordinator adds to the endpoint artifact besides the kind of store: the commit, repository and ref of its run
// that the environment names.
export function runFields(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [field, name] of [
    ['sha', 'GITHUB_SHA'],
    ['repository', 'GITHUB_REPOSITORY'],
    ['ref', 'GITHUB_REF'],
  ] as const) {
    const value = env[name];
    if (value) fields[field] = value;
  }
  return fields;
}

// Fails a worker whose coordinator speaks another protocol, which is a worker of another version of bored-ci, such as
// one installed from npm on a laptop. Without it, the worker would send calls that the coordinator answers wrongly.
export function checkProtocol({ protocol }: Pick<Published, 'protocol'>): void {
  if (protocol === PROTOCOL) return;
  throw new Error(
    `The coordinator speaks protocol ${protocol} of bored-ci, and this worker speaks protocol ${PROTOCOL}. Use the same version of bored-ci for the coordinator and its workers.`,
  );
}

export function parseEndpoint(text: string): Published {
  const { extra, ...channel } = parseChannelEndpoint(text);
  if (typeof extra.store !== 'string') throw new Error(`The endpoint artifact holds no endpoint: ${text}`);
  const { sha, repository, ref, transport } = extra;
  const protocol = extra.protocol === undefined ? 1 : Number(extra.protocol);
  if (!Number.isInteger(protocol) || protocol < 1) throw new Error(`The endpoint artifact holds no endpoint: ${text}`);
  return {
    ...channel,
    store: extra.store,
    protocol,
    ...(transport === undefined ? {} : { transport }),
    ...(extra.heartbeats === 'apart' ? { beats: true } : {}),
    ...(extra.copies === 'once' ? { copies: true } : {}),
    ...(sha === undefined ? {} : { sha }),
    ...(repository === undefined ? {} : { repository }),
    ...(ref === undefined ? {} : { ref }),
  };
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
// the queues that workers named, and '' for the one of workers that named none. It also says whether it gave up
// waiting for queues, rather than finishing every one that it heard from.
export async function publishDone(
  name: string,
  queues: string[],
  why: { timedOut?: boolean; waited?: boolean } = {},
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  await upload(
    doneArtifactName(name),
    { done: true, queues, ...(why.timedOut && { timedOut: true }), ...(why.waited && { waited: true }) },
    artifacts,
  );
}

// Tells workers that the coordinator's queue-wait is over, so that the queues it has not heard from will not start.
export async function publishWaited(
  name: string,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  await upload(waitedArtifactName(name), { waited: true }, artifacts);
}

// Whether the coordinator published that its queue-wait is over. Any error counts as no.
export async function waitedOut(name: string, client: ArtifactClient = new DefaultArtifactClient()): Promise<boolean> {
  try {
    await client.getArtifact(waitedArtifactName(name));
    return true;
  } catch {
    return false;
  }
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

// What a coordinator that is done finished: its queues, with '' for the one of workers that named none, or every queue
// when it does not say, and whether it timed out before it heard from all of them.
export interface Finished {
  queues: string[] | typeof EVERY_QUEUE;
  timedOut: boolean;
  // Whether it was the coordinator's queue-wait that ran out.
  waited: boolean;
}

// What a coordinator that is done finished, and undefined when it has not published that it is done. Any error in
// finding that it is done counts as not done, so that a worker goes on to connect and reports what it finds.
export async function finishedQueues(
  name: string,
  client: ArtifactClient = new DefaultArtifactClient(),
): Promise<Finished | undefined> {
  let id;
  try {
    ({
      artifact: { id },
    } = await client.getArtifact(doneArtifactName(name)));
  } catch {
    return undefined;
  }
  try {
    const { queues, timedOut, waited } = JSON.parse(await downloadFile(client, id)) as {
      queues?: unknown;
      timedOut?: unknown;
      waited?: unknown;
    };
    return {
      queues: Array.isArray(queues) ? queues.map(String) : EVERY_QUEUE,
      timedOut: timedOut === true,
      waited: waited === true,
    };
  } catch {
    return { queues: EVERY_QUEUE, timedOut: false, waited: false };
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
