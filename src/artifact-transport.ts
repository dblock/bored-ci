import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactNotFoundError, type ArtifactClient } from '@actions/artifact';
import { message, runAttempt, sleep } from './util.js';
import type {
  Batching,
  Completion,
  Joined,
  Progress,
  Queue,
  QueueOptions,
  QueueSettings,
  Registry,
  WorkerInfo,
  WorkerQueue,
  WorkerRegistry,
} from './queue.js';

// The artifacts transport: workers reach the coordinator's store through the run's artifacts instead of a tunnel.
// Only jobs of the run can upload artifacts to it, in pull requests from forks too, so nothing outside the run can send
// the coordinator a call, and there is no tunnel, gate, key or certificate. The coordinator keeps its store and its Lua
// scripts as they are, and runs each call that a worker sends against them.
//
// Artifact names are not unique across the jobs of a run, so no two jobs ever upload under the same name: each worker
// uploads its calls under names that only it writes, in order, and the coordinator alone uploads replies. A reply
// answers every call that waited for one, of every worker, and is named for the workers it answers, so that each
// downloads only its own.
//
// GitHub lists at most 1,000 artifacts of a run, and in a run that had more, it listed those uploaded first, so a call
// uploaded after them went unseen. So the coordinator deletes each call once it has run it, a few at once, and the run
// keeps only the replies, which are fewer than a job may upload, and the calls that wait to be run.
//
// A job can upload only 500 artifacts, so the coordinator spends replies sparingly: calls that need no answer, such as
// heartbeats and results, get none unless they fail, and the wait between replies doubles each time half of what is
// left is spent, which stretches the replies over about half an hour of workers that ask all the time. A round trip
// takes seconds, so a worker hides it: it takes its next batch while it runs one, and reports a batch without waiting
// for the answer.

// The value of the coordinator's tunnel input that selects this transport, and of the transport field of the endpoint
// artifact that tells workers to use it.
export const ARTIFACTS = 'artifacts';

// The most artifacts that a job can upload, as GitHub limits them.
export const ARTIFACTS_PER_JOB = 500;

// The most artifacts of a run that GitHub lists.
export const ARTIFACTS_LISTED = 1_000;

// The share of the artifacts that GitHub lists that the run holds before the coordinator warns that calls may go unseen.
const LISTED_WARNING = 0.8;

// How many calls the coordinator deletes at once, each of which takes two requests.
const DELETIONS = 4;

// How long the coordinator waits for the deletions of the last calls when it stops, since the run ends anyway.
const DELETIONS_WAIT_MS = 5_000;

// How often the coordinator tries to delete a call that GitHub does not find by its name, and how long it waits between
// tries. For a few seconds after an artifact is uploaded, GitHub may not find it by its name.
const DELETE_ATTEMPTS = 5;
const DELETE_RETRY_MS = 2_000;

// The lease of a worker, in seconds, until the coordinator hears of one, and how long a poll takes before the
// coordinator says so.
const DEFAULT_LEASE_SECONDS = 30;

// How much longer the lease of a worker lasts through the run's artifacts than the worker asks for: in runs with 22
// workers, heartbeats of live workers on slow runners arrived up to 10 seconds after a lease of 30 seconds ran out.
const LEASE_PAD_MS = 20_000;
const SLOW_POLL_MS = 5_000;

// The share of its artifacts that a worker uploads before it warns that it runs out.
const UPLOADS_WARNING = 0.8;

// The file in each artifact of the transport.
const FILE = 'calls.json';

// The longest name of a reply that names the workers it answers. A longer one is named for every worker.
const NAME_LIMIT = 120;

// The suffix of a reply that answers too many workers to name.
const EVERY = 'all';

// The suffix of the last reply, which says that there are no more, and which every worker reads, also one that starts
// after it.
const LAST = 'end';

// How long a round trip takes beyond the wait between replies: an upload, a list and a download.
const ROUND_TRIP_MS = 5_000;

// How many replies a worker downloads at once, such as those that piled up while it ran a batch.
const DOWNLOADS = 8;

// The names of the artifacts of a coordinator's transport, in an attempt of the run: the calls of each worker, and the
// replies of the coordinator.
function names(id: string, attempt: string) {
  const base = `${id}-calls-${attempt}-`;
  const calls = `${base}c-`;
  const replies = `${base}r-`;
  const beats = `${base}h-`;
  return {
    calls,
    replies,
    // A worker that sends a call again uploads it under the name of its next copy, since an upload that failed may have
    // left the name taken.
    call: (client: string, seq: number, copy = 0) => `${calls}${client}-${seq}${copy > 0 ? `.${copy}` : ''}`,
    // A heartbeat of a worker, which it uploads apart from its other calls.
    beat: (client: string, seq: number) => `${beats}${client}-${seq}`,
    parseBeat: (name: string): { client: string } | undefined => {
      const match = /^([0-9a-f]+)-(\d+)$/.exec(name.slice(beats.length));
      return name.startsWith(beats) && match ? { client: match[1]! } : undefined;
    },
    reply: (n: number, clients: string[] | typeof LAST) => {
      const named = `${replies}${n}-${clients === LAST ? LAST : clients.join('_')}`;
      return named.length <= NAME_LIMIT ? named : `${replies}${n}-${EVERY}`;
    },
    // The worker, the number of a call and which copy of it it is, from its name.
    parseCall: (name: string): { client: string; seq: number; copy: number } | undefined => {
      const match = /^([0-9a-f]+)-(\d+)(?:\.(\d+))?$/.exec(name.slice(calls.length));
      return name.startsWith(calls) && match
        ? { client: match[1]!, seq: Number(match[2]), copy: Number(match[3] ?? 0) }
        : undefined;
    },
    // The number of a reply, and the workers it answers, from its name.
    parseReply: (name: string): { n: number; clients: string[] } | undefined => {
      const match = /^(\d+)-([0-9a-z_]+)$/.exec(name.slice(replies.length));
      return name.startsWith(replies) && match ? { n: Number(match[1]), clients: match[2]!.split('_') } : undefined;
    },
  };
}

// A reply: the answers for each worker that it names, the queues that stopped after bail failures, so that a worker
// does not run a batch that it took early from one of them, and the time before which the coordinator sends no other
// reply, from before it uploaded this one, so that workers do not look for it sooner. The last reply holds instead why there are no more, which fails every
// worker that reads it.
interface Reply {
  answers?: Record<string, Answer[]>;
  stopped?: string[];
  nextAt?: number;
  error?: string;
}

// What a call reaches: a queue of the coordinator, by its key, or its registry.
export type Target = { queue: string } | { registry: true };

// A call that a worker sends: its number, what it reaches, the method and its arguments, and whether it waits for an
// answer.
interface Call {
  n: number;
  target: Target;
  method: string;
  args: unknown[];
  reply: boolean;
}

// The answer to a call: its number, and what the method returned or why it failed.
interface Answer {
  n: number;
  value?: unknown;
  error?: string;
}

// The methods that workers may call: those of WorkerQueue and WorkerRegistry, each of which must be named here to
// compile. The coordinator calls the others itself. Starting is a call of this transport alone, which no store has.
const QUEUE_CALLS: Record<Exclude<keyof WorkerQueue, 'close' | 'start'>, true> = {
  options: true,
  register: true,
  heartbeat: true,
  take: true,
  complete: true,
  release: true,
  finish: true,
  failedTasks: true,
  progress: true,
  drained: true,
  standby: true,
};
const REGISTRY_CALLS: Record<Exclude<keyof WorkerRegistry, 'close'>, true> = {
  join: true,
  settings: true,
  isReady: true,
};
export const QUEUE_METHODS: ReadonlySet<string> = new Set(Object.keys(QUEUE_CALLS));

// What a worker does when it starts, in one call, since each call that waits for an answer takes seconds here: it
// reads the options of the queue, registers, and takes the first batch of each of its processes.
const START = 'start';

interface Started {
  options: QueueOptions;
  id: string;
  batches: string[][];
}

async function start(queue: WorkerQueue, info: WorkerInfo, heartbeatSeconds: number): Promise<Started> {
  const options = await queue.options();
  const id = await queue.register(info, heartbeatSeconds);
  const batches: string[][] = [];
  for (let process = 1; process <= (info.processes ?? 1); process += 1) {
    batches.push(await queue.take(id, options.batching, process, 0));
  }
  return { options, id, batches };
}
export const REGISTRY_METHODS: ReadonlySet<string> = new Set(Object.keys(REGISTRY_CALLS));

async function upload(artifacts: ArtifactClient, name: string, content: unknown): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-calls-'));
  try {
    await writeFile(join(dir, FILE), JSON.stringify(content));
    await artifacts.uploadArtifact(name, [join(dir, FILE)], dir, { retentionDays: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Whether a request failed because of the network or a busy server, and so may work when tried again. A request that
// GitHub refuses, such as for a name that exists, will not.
export function transient(error: unknown): boolean {
  // The blob storage that holds the content gives its status apart from its message.
  const { statusCode } = (error ?? {}) as { statusCode?: unknown };
  if (typeof statusCode === 'number' && (statusCode === 429 || statusCode >= 500)) return true;
  return /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|socket hang up|timed out|request timeout|progress stalled|did not respond|failed after \d+ retries|failed to make request after \d+ attempts|maximum total retry wait|\((5\d\d|429)\)/i.test(
    message(error),
  );
}

// Whether an upload failed because its name is taken. Only one worker uses the names of its calls, so an earlier try
// landed, such as one whose answer was lost before the client of GitHub's API sent it again by itself.
function taken(error: unknown): boolean {
  return /\(409\)/.test(message(error));
}

// Downloads what an artifact holds. The list of artifacts can name one a moment before it can be downloaded, so a
// download that finds none tries again.
export async function download<T>(artifacts: ArtifactClient, id: number, attempts = 10, delayMs = 500): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-calls-'));
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await artifacts.downloadArtifact(id, { path: dir });
        return JSON.parse(await readFile(join(dir, FILE), 'utf8')) as T;
      } catch (error) {
        const missing = error instanceof ArtifactNotFoundError || /No artifacts found/.test(message(error));
        if (!missing || attempt >= attempts) throw error;
        await sleep(delayMs);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// How long the coordinator waits between replies once it has uploaded `used` of a budget of them, or undefined when it
// has none left: the wait doubles each time half of what is left is spent.
export function replyInterval(used: number, budget: number, baseMs: number): number | undefined {
  if (used >= budget) return undefined;
  return baseMs * 2 ** Math.floor(Math.log2(budget / (budget - used)));
}

// How long a budget of replies lasts while workers wait for an answer all the time: the sum of the waits between them.
export function replyCapacityMs(budget: number, baseMs: number): number {
  let total = 0;
  for (let used = 0; used < budget; used += 1) total += replyInterval(used, budget, baseMs)!;
  return total;
}

export interface ServerOptions {
  // The coordinator's id, which names the artifacts, and the queues that workers may reach.
  id: string;
  attempt?: string;
  artifacts: ArtifactClient;
  // Connects to a queue of the coordinator, by its key, and to its registry.
  queue: (name: string) => Promise<Queue>;
  registry: () => Promise<Registry>;
  // How many replies the coordinator may upload, which leaves room for its other artifacts.
  budget: number;
  // The shortest wait between replies, and how often the coordinator looks for calls.
  replyMs?: number;
  pollMs?: number;
  // How many artifacts of the run GitHub lists at most, how long the coordinator waits between tries of a deletion that
  // finds no artifact, and how long it waits for its last deletions.
  listed?: number;
  deleteRetryMs?: number;
  deletionsWaitMs?: number;
  // How recently the coordinator must have listed the calls that it ran to be caught up, unless a third of the
  // shortest lease of the workers says, and how long a poll may take before the coordinator says that it did.
  caughtUpMs?: number;
  slowPollMs?: number;
  // How much longer the lease of a worker lasts than the worker asks for.
  leasePadMs?: number;
  warn: (line: string) => void;
  log?: (line: string) => void;
}

// The coordinator's end of the transport: it looks for calls, runs them against its store, and uploads the answers.
export class ArtifactServer {
  private readonly names: ReturnType<typeof names>;
  // The number of the next call of each worker, whose calls run in the order that it sent them.
  private readonly next = new Map<string, number>();
  // The answers that wait for a reply, by worker.
  private answers = new Map<string, Answer[]>();
  private readonly queues = new Map<string, Promise<Queue>>();
  private registry?: Promise<Registry>;
  private replies = 0;
  private lastReply = 0;
  private stopping = false;
  private loop?: Promise<void>;
  // Whether the coordinator could not reach the run's artifacts at its last poll, which it warns about once.
  private failing = false;
  // Fails once the coordinator has no replies left, or once the run has as many artifacts as GitHub lists, so that it
  // fails at once instead of waiting for its timeout.
  private exhaust!: (error: Error) => void;
  readonly exhausted = new Promise<never>((_, reject) => (this.exhaust = reject));
  // Whether a worker waits for the answer to its finish, which goes in the next reply however recently the last went,
  // so that the worker has it before the coordinator finishes.
  private urgent = false;
  // The queues that stopped after bail failures, which never start again.
  private readonly stopped = new Set<string>();
  // The calls that the coordinator ran and has yet to delete, and the deleters that delete them, a few at once, which
  // it waits for a while when it stops.
  private doomed: string[] = [];
  // The names of every call that it deleted or means to, so that none goes twice when the list still names one.
  private readonly scheduled = new Set<string>();
  private readonly deleters = new Set<Promise<void>>();
  // How many deleters still take calls to delete, which they stop doing at once when none is left.
  private deleting = 0;
  // Whether the coordinator could not delete a call that it ran, and whether the run's artifacts nearly filled the list,
  // which it each warns about once.
  private undeleted = false;
  private crowded = false;
  // The heartbeats that the coordinator ran, by the names of their artifacts, which it may list again before they are
  // deleted.
  private readonly beaten = new Set<string>();
  // The heartbeat of each worker, as its first one said it.
  private readonly beat = new Map<string, Call[]>();
  // When the last poll that ran every call it listed began, and the shortest lease that a worker asked for, in
  // seconds, from which the coordinator knows whether it is caught up.
  private listedAt = 0;
  private lease?: number;

  constructor(private readonly options: ServerOptions) {
    this.names = names(options.id, options.attempt ?? runAttempt());
    // Whoever does not wait for it need not hear of it.
    this.exhausted.catch(() => undefined);
  }

  // How many replies the coordinator uploaded.
  get uploaded(): number {
    return this.replies;
  }

  start(): void {
    this.loop ??= this.run();
  }

  // Stops looking for calls, after answering those that came, at once.
  async stop(): Promise<void> {
    this.stopping = true;
    await this.loop;
    try {
      await this.poll();
      await this.reply(true);
    } catch (error) {
      this.options.warn(`Could not answer the last calls of workers: ${message(error)}`);
    }
    await this.deleted();
    for (const queue of this.queues.values()) (await queue.catch(() => undefined))?.close();
    (await this.registry?.catch(() => undefined))?.close();
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      try {
        const began = Date.now();
        await this.poll();
        // It ran every call that the run held when the poll began.
        this.listedAt = began;
        const took = Date.now() - began;
        if (took >= (this.options.slowPollMs ?? SLOW_POLL_MS)) {
          this.options.log?.(
            `The coordinator took ${Math.round(took / 1000)} seconds to run the calls of workers, so it heard of their heartbeats late, and takes none for lost until it has caught up.`,
          );
        }
        await this.reply(false);
        this.failing = false;
      } catch (error) {
        // An outage of the artifacts API fails every poll until it ends, so it is said once.
        if (!this.failing) this.options.warn(`Could not answer the calls of workers: ${message(error)}`);
        this.failing = true;
      }
      await sleep(this.options.pollMs ?? 500);
    }
  }

  // Whether the coordinator ran, a moment ago, every call that workers had sent. A worker's heartbeat is a call, and
  // its lease starts when the coordinator runs it, so while the coordinator is behind, a worker whose lease ran out
  // may have sent heartbeats that it has yet to run, and is not lost. The moment is a third of the shortest lease of
  // the workers, which leaves the rest for a heartbeat to be sent and uploaded.
  caughtUp(): boolean {
    const moment = this.options.caughtUpMs ?? ((this.lease ?? DEFAULT_LEASE_SECONDS) * 1000) / 3;
    return Date.now() - this.listedAt <= moment;
  }

  // Runs the calls that workers sent since the last poll, each worker's in order.
  async poll(): Promise<void> {
    const { artifacts } = await this.options.artifacts.listArtifacts();
    const listed = this.options.listed ?? ARTIFACTS_LISTED;
    if (artifacts.length >= Math.floor(listed * LISTED_WARNING) && !this.crowded) {
      this.crowded = true;
      const replies = artifacts.filter((artifact) => this.names.parseReply(artifact.name)).length;
      const calls = artifacts.filter(({ name }) => this.names.parseCall(name) ?? this.names.parseBeat(name)).length;
      this.options.warn(
        `The run has ${artifacts.length} artifacts, and GitHub lists only ${listed}, so the coordinator may not see the calls of workers that come after them. ${replies} are the coordinator's replies, ${calls} are calls of workers that it has yet to run and delete, one for each heartbeat and batch, and ${artifacts.length - replies - calls} come from the run's other jobs. Have those jobs upload fewer artifacts, or use a tunnel, such as tunnel: pinggy.`,
      );
    }
    if (artifacts.length >= listed) {
      // GitHub lists no more than these, so the calls that follow are missing from the list. Without them the
      // coordinator would take its workers for lost, so it fails at once and says why.
      this.exhaust(
        new Error(
          `The run has ${listed} artifacts, as many as GitHub lists, so the coordinator can no longer see the calls of workers. Have the run's other jobs upload fewer artifacts, or use a tunnel, such as tunnel: pinggy.`,
        ),
      );
      return;
    }
    // Heartbeats come apart from the other calls of a worker, in no order, so that a call that is late holds none back.
    const beats = artifacts.flatMap((artifact) => {
      const beat = this.names.parseBeat(artifact.name);
      return beat && !this.beaten.has(artifact.name) ? [{ ...beat, id: artifact.id, name: artifact.name }] : [];
    });
    // A worker's heartbeats all say the same, so the coordinator downloads the first and runs it again for each that
    // follows, by its name alone: downloads take most of a poll while many workers run.
    await Promise.all(
      beats.map(async ({ client, id, name }) => {
        let calls = this.beat.get(client);
        if (!calls) {
          const body = await download<{ calls: Call[] }>(this.options.artifacts, id);
          calls = body.calls.filter((call) => call.method === 'heartbeat');
          this.beat.set(client, calls);
        }
        this.beaten.add(name);
        for (const call of calls) await this.run1(client, call);
        this.delete(name);
      }),
    );
    const byClient = new Map<string, { seq: number; copy: number; id: number; name: string }[]>();
    for (const artifact of artifacts) {
      const call = this.names.parseCall(artifact.name);
      if (!call) continue;
      // A call that ran, or a copy of one that a worker sent again after an upload that seemed to fail, is run once.
      if (call.seq < (this.next.get(call.client) ?? 1)) {
        this.delete(artifact.name);
        continue;
      }
      const found = { seq: call.seq, copy: call.copy, id: artifact.id, name: artifact.name };
      byClient.set(call.client, [...(byClient.get(call.client) ?? []), found]);
    }
    // Every worker's calls are run before the next poll, even when another's fail, so that none runs twice.
    const runs = await Promise.allSettled(
      [...byClient].map(async ([client, found]) => {
        // Only the calls that follow those already run, without a gap, since a later one may depend on an earlier.
        const ordered = [];
        const firsts: typeof found = [];
        for (const call of found.sort((a, b) => a.seq - b.seq || a.copy - b.copy)) {
          if (firsts.at(-1)?.seq === call.seq) this.delete(call.name);
          else firsts.push(call);
        }
        for (const call of firsts) {
          if (call.seq !== (this.next.get(client) ?? 1) + ordered.length) break;
          ordered.push(call);
        }
        const bodies = await Promise.all(
          ordered.map((call) => download<{ calls: Call[] }>(this.options.artifacts, call.id)),
        );
        for (const [index, body] of bodies.entries()) {
          for (const call of body.calls) await this.run1(client, call);
          this.next.set(client, (this.next.get(client) ?? 1) + 1);
          this.delete(ordered[index]!.name);
        }
      }),
    );
    for (const run of runs) if (run.status === 'rejected') throw run.reason;
  }

  // Deletes a call that the coordinator ran, without waiting for it, so that the run keeps few enough artifacts for
  // GitHub to list them all. A call that it could not delete stays, and the coordinator skips it, since it ran.
  private delete(name: string): void {
    if (this.scheduled.has(name)) return;
    this.scheduled.add(name);
    this.doomed.push(name);
    if (this.deleting >= DELETIONS) return;
    this.deleting += 1;
    const deleter: Promise<void> = this.deleter();
    this.deleters.add(deleter);
    void deleter.then(() => this.deleters.delete(deleter));
  }

  // Deletes calls one at a time until none is left.
  private async deleter(): Promise<void> {
    for (let name = this.doomed.shift(); name !== undefined; name = this.doomed.shift()) {
      try {
        await this.deleteCall(name);
      } catch (error) {
        // An outage of the artifacts API fails every deletion until it ends, so it is said once.
        if (!this.undeleted) this.options.warn(`Could not delete a call that the coordinator ran: ${message(error)}`);
        this.undeleted = true;
      }
    }
    this.deleting -= 1;
  }

  // Deletes a call, and tries again a few times while GitHub does not find it by its name, as it may not for a few
  // seconds after it was uploaded.
  private async deleteCall(name: string): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.options.artifacts.deleteArtifact(name);
        return;
      } catch (error) {
        const missing = error instanceof ArtifactNotFoundError || /Artifact not found/.test(message(error));
        if (!missing || attempt >= DELETE_ATTEMPTS) throw error;
        await sleep(this.options.deleteRetryMs ?? DELETE_RETRY_MS);
      }
    }
  }

  // Waits for the deletions of the last calls, but not for long, since the run ends anyway, and then deletes no more.
  private async deleted(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.options.deletionsWaitMs ?? DELETIONS_WAIT_MS);
    });
    await Promise.race([Promise.all(this.deleters), waited]);
    clearTimeout(timer);
    this.doomed = [];
  }

  private async run1(client: string, call: Call): Promise<void> {
    let answer: Answer;
    try {
      answer = { n: call.n, value: await this.dispatch(call) };
    } catch (error) {
      answer = { n: call.n, error: message(error) };
    }
    // A call that waits for no answer gets one only when it failed.
    if (call.reply || answer.error !== undefined) {
      this.answers.set(client, [...(this.answers.get(client) ?? []), answer]);
      if (call.method === 'finish') this.urgent = true;
    }
  }

  private async dispatch({ target, method, args }: Call): Promise<unknown> {
    // JSON has no undefined, so arguments that were left out come as null.
    const given = args.map((arg) => (arg === null ? undefined : arg));
    // A worker that stands by renews its mark after three round trips and a poll, which take far longer here than
    // through a tunnel, and longer as replies grow apart, so the mark lasts for that too, as long as the wait between
    // replies could double.
    // A heartbeat takes an upload and a poll to arrive here, where one through a tunnel takes a moment, and a slow
    // runner sends it late besides, so the lease lasts for that too.
    if ((method === 'register' || method === 'heartbeat' || method === START) && typeof given[1] === 'number') {
      this.lease = Math.min(this.lease ?? Infinity, given[1]);
      given[1] += Math.ceil((this.options.leasePadMs ?? LEASE_PAD_MS) / 1000);
    }
    if (method === 'standby' && typeof given[1] === 'number') {
      const roundTripMs = 2 * (this.interval() ?? 0) + ROUND_TRIP_MS;
      given[1] += Math.ceil((3 * roundTripMs) / 1000);
    }
    let object: object;
    if ('registry' in target) {
      if (!REGISTRY_METHODS.has(method)) throw new Error(`Workers cannot call ${method} on the registry.`);
      object = await (this.registry ??= this.options.registry());
    } else {
      const { id } = this.options;
      if (target.queue !== id && !target.queue.startsWith(`${id}/`)) {
        throw new Error(`The coordinator ${id} holds no queue ${target.queue}.`);
      }
      if (method !== START && !QUEUE_METHODS.has(method)) {
        throw new Error(`Workers cannot call ${method} on a queue.`);
      }
      let queue = this.queues.get(target.queue);
      if (!queue) this.queues.set(target.queue, (queue = this.options.queue(target.queue)));
      object = await queue;
      if (method === START) return start(await queue, given[0] as WorkerInfo, given[1] as number);
    }
    const fn = (object as Record<string, (...values: unknown[]) => Promise<unknown>>)[method]!;
    return fn.apply(object, given);
  }

  // How long the coordinator waits before its next reply, or undefined when it has none left but the last. The last
  // reply is kept to tell every worker that there are no more.
  private interval(): number | undefined {
    return replyInterval(this.replies, this.options.budget - 1, this.options.replyMs ?? 1_000);
  }

  // Uploads the answers that wait, unless the last reply was too recent, or, when forced, at once. Without replies
  // left, it uploads the last, which fails every worker that reads it, and fails the coordinator.
  async reply(force: boolean): Promise<void> {
    if (this.answers.size === 0) return;
    const interval = this.interval();
    if (interval === undefined) return this.farewell();
    if (!force && !this.urgent && Date.now() - this.lastReply < interval) return;
    const answers = this.answers;
    this.answers = new Map();
    this.replies += 1;
    try {
      const stopped = await this.stoppedQueues();
      // The next reply waits from when this one is uploaded, which is later than now.
      const next = this.interval();
      const reply: Reply = {
        answers: Object.fromEntries(answers),
        stopped,
        ...(next === undefined ? {} : { nextAt: Date.now() + next }),
      };
      await upload(this.options.artifacts, this.names.reply(this.replies, [...answers.keys()]), reply);
    } catch (error) {
      // The answers wait for the next reply.
      for (const [client, held] of answers) this.answers.set(client, [...held, ...(this.answers.get(client) ?? [])]);
      throw error;
    }
    this.urgent = false;
    this.lastReply = Date.now();
  }

  private farewell(): Promise<void> {
    const error = new Error(
      `The coordinator uploaded ${this.options.budget} replies through the run's artifacts, as many as it may, so workers can no longer hear from it. Use a tunnel, such as tunnel: pinggy, for runs this long.`,
    );
    this.exhaust(error);
    if (this.replies >= this.options.budget) return Promise.resolve();
    this.replies += 1;
    return upload(this.options.artifacts, this.names.reply(this.replies, LAST), { error: error.message });
  }

  // The queues that workers reached that stopped after bail failures.
  private async stoppedQueues(): Promise<string[]> {
    await Promise.all(
      [...this.queues].map(async ([name, queue]) => {
        if (this.stopped.has(name)) return;
        const progress = await queue.then((opened) => opened.progress()).catch(() => undefined);
        if (progress?.stopped !== undefined) this.stopped.add(name);
      }),
    );
    return [...this.stopped].sort();
  }
}

export interface LinkOptions {
  id: string;
  attempt?: string;
  artifacts: ArtifactClient;
  // How often a worker that waits for an answer looks for replies, and how long it waits before sending calls, so that
  // calls made together go together.
  pollMs?: number;
  gatherMs?: number;
  // How long a worker waits for an answer, and whether the coordinator finished, which it checks while it waits. Once
  // the coordinator finished, the worker still looks for an answer for a while, since the coordinator answers the
  // last calls as it stops.
  timeoutMs?: number;
  gone?: () => Promise<boolean>;
  goneMs?: number;
  goneGraceMs?: number;
  // How many artifacts the worker may upload, and where it warns that it runs out of them.
  uploads?: number;
  warn?: (line: string) => void;
  // Whether the coordinator runs heartbeats that come apart from the other calls, as its endpoint says.
  beats?: boolean;
  // Whether the coordinator runs a call once however many copies of it come, as its endpoint says. Without it, a worker
  // uploads each call once, since the coordinator would not see a copy.
  copies?: boolean;
  // How long a worker tries a request again when the network fails, and the first pause between tries.
  retryMs?: number;
  retryDelayMs?: number;
}

// What a worker says that it could not do when the network fails.
const SEND = 'Could not send calls to the coordinator';
const HEAR = 'Could not read replies from the coordinator';

// A worker's end of the transport, which its queue and registry share: it sends calls in order, and waits for the
// answers to those that need one.
export class ArtifactLink {
  // The worker's name in the transport, which no other worker has.
  readonly client = randomBytes(8).toString('hex');
  private readonly names: ReturnType<typeof names>;
  private n = 0;
  private seq = 0;
  // How many artifacts the worker uploaded, how many of them heartbeats, and whether one of those failed.
  private uploaded = 0;
  private beats = 0;
  private unbeaten = false;
  private pending: Call[] = [];
  private readonly waiting = new Map<
    number,
    { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly read = new Set<number>();
  // Whether the replies uploaded before the worker's first call were marked read, which none of them can answer.
  private caughtUp = false;
  // Before when the coordinator sends no reply, as its last reply said.
  private quietUntil = 0;
  private sending = false;
  private listening = false;
  private failure?: Error;
  private waitedSince = 0;
  // The queues that the coordinator said stopped after bail failures.
  private readonly stoppedQueues = new Set<string>();

  constructor(private readonly options: LinkOptions) {
    this.names = names(options.id, options.attempt ?? runAttempt());
  }

  // Sends a call, and returns its answer, or, for one that needs no answer, nothing, at once. A heartbeat replaces one
  // that has not been sent yet. Once a call fails, every later call fails with it.
  call(target: Target, method: string, args: unknown[], reply: boolean): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const n = ++this.n;
    if (method === 'heartbeat' && this.options.beats) {
      this.beat({ n, target, method, args, reply: false });
      return Promise.resolve(undefined);
    }
    if (method === 'heartbeat') {
      const same = JSON.stringify(target);
      this.pending = this.pending.filter((call) => call.method !== 'heartbeat' || JSON.stringify(call.target) !== same);
    }
    this.pending.push({ n, target, method, args, reply });
    const answer = reply
      ? new Promise<unknown>((resolve, reject) => {
          if (this.waiting.size === 0) this.waitedSince = Date.now();
          this.waiting.set(n, { method, resolve, reject });
        })
      : Promise.resolve(undefined);
    this.send();
    if (reply) this.listen();
    return answer;
  }

  // Whether the coordinator said that a queue stopped after bail failures.
  stopped(queue: string): boolean {
    return this.stoppedQueues.has(queue);
  }

  close(): void {
    this.fail(new Error('The transport is closed.'));
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const { reject } of this.waiting.values()) reject(this.failure);
    this.waiting.clear();
    this.pending = [];
  }

  // Counts an artifact that the worker is about to upload, and fails the worker when a job may upload no more.
  private spend(): boolean {
    this.uploaded += 1;
    const { uploads = ARTIFACTS_PER_JOB, warn } = this.options;
    if (this.uploaded > uploads) {
      this.fail(
        new Error(
          `This worker uploaded all ${uploads} artifacts that a job may upload, so it cannot reach the coordinator any more. Each batch of each process and each heartbeat costs one, so use larger batches, fewer processes or a longer heartbeat and lease, or a tunnel, such as tunnel: pinggy, for runs this long.`,
        ),
      );
      return false;
    }
    if (this.uploaded === Math.floor(uploads * UPLOADS_WARNING)) {
      warn?.(
        `This worker uploaded ${this.uploaded} of the ${uploads} artifacts that a job may upload, so it fails if it runs much longer. Each batch of each process and each heartbeat costs one, so use larger batches, fewer processes or a longer heartbeat and lease for longer runs.`,
      );
    }
    return true;
  }

  // Uploads a heartbeat in an artifact of its own, without waiting for it or for the calls before it: an upload that
  // hangs, as uploads to GitHub sometimes do for minutes, then holds back no heartbeat, and the worker is not taken for
  // lost. One that fails is said once, and the next heartbeat follows it.
  private beat(call: Call): void {
    if (this.failure || !this.spend()) return;
    this.beats += 1;
    upload(this.options.artifacts, this.names.beat(this.client, this.beats), { calls: [call] }).catch(
      (error: unknown) => {
        if (!this.unbeaten) this.options.warn?.(`Could not send a heartbeat to the coordinator: ${message(error)}`);
        this.unbeaten = true;
      },
    );
  }

  private send(): void {
    if (this.sending || this.failure) return;
    this.sending = true;
    void (async () => {
      try {
        while (this.pending.length > 0 && !this.failure) {
          await sleep(this.options.gatherMs ?? 100);
          const calls = this.pending;
          this.pending = [];
          this.seq += 1;
          if (!this.spend()) break;
          if (!this.caughtUp) await this.catchUp();
          await this.upload(this.seq, { calls });
        }
      } catch (error) {
        this.fail(new Error(`${SEND}: ${message(error)}`));
      } finally {
        // Nothing runs between the end of the loop and here, so no call can wait unsent.
        this.sending = false;
      }
    })();
  }

  // Uploads a worker's calls. Each try uses the name of the next copy of the call, since a try that failed may have left
  // its name taken. The coordinator runs the first copy that it finds and deletes the others. Each try counts as an
  // upload, since GitHub may count one that failed.
  private upload(seq: number, content: unknown): Promise<void> {
    if (!this.options.copies) return upload(this.options.artifacts, this.names.call(this.client, seq), content);
    return this.retry(
      SEND,
      async (copy) => {
        if (copy > 0 && !this.spend()) throw this.failure!;
        await upload(this.options.artifacts, this.names.call(this.client, seq, copy), content);
      },
      (error) => taken(error) || transient(error),
    );
  }

  private async list() {
    const { artifacts } = await this.retry(HEAR, () => this.options.artifacts.listArtifacts());
    return artifacts;
  }

  // Makes a request, and tries it again while the network fails, for up to two minutes after the first failure, with a
  // pause that doubles. The first try does not count, since it may take minutes to time out. Stops once the link fails
  // or closes.
  private async retry<T>(
    failed: string,
    request: (copy: number) => Promise<T>,
    again: (error: unknown) => boolean = transient,
  ): Promise<T> {
    const { retryMs = 120_000, retryDelayMs = 1_000, warn } = this.options;
    let until: number | undefined;
    for (let copy = 0, delay = retryDelayMs; ; copy += 1, delay = Math.min(delay * 2, 15_000)) {
      try {
        return await request(copy);
      } catch (error) {
        until ??= Date.now() + retryMs;
        if (this.failure || !again(error) || Date.now() + delay > until) throw error;
        if (copy === 0) {
          warn?.(
            `${failed}, so this worker tries again for up to ${Math.round(retryMs / 1000)} seconds: ${message(error)}`,
          );
        }
        await sleep(delay);
        if (this.failure) throw this.failure;
      }
    }
  }

  private listen(): void {
    if (this.listening || this.failure) return;
    this.listening = true;
    void (async () => {
      const { pollMs = 500, timeoutMs = 600_000, gone, goneMs = 15_000, goneGraceMs = 20_000 } = this.options;
      let checked = Date.now();
      let goneSince: number | undefined;
      try {
        while (this.waiting.size > 0) {
          await sleep(pollMs);
          // The coordinator answers a finish at once, and the rest as it stops, but otherwise sends no reply before
          // the time that its last said, so the worker lists the run's artifacts only after it.
          const finishing = [...this.waiting.values()].some(({ method }) => method === 'finish');
          if (finishing || goneSince !== undefined || Date.now() >= this.quietUntil) await this.receive();
          if (this.waiting.size === 0) break;
          if (Date.now() - this.waitedSince >= timeoutMs) {
            throw new Error(`The coordinator did not answer within ${Math.round(timeoutMs / 1000)} seconds.`);
          }
          if (goneSince !== undefined && Date.now() - goneSince >= goneGraceMs) {
            throw new Error('The coordinator finished before it answered this worker.');
          }
          if (goneSince === undefined && gone && Date.now() - checked >= goneMs) {
            checked = Date.now();
            if (await gone()) goneSince = Date.now();
          }
        }
      } catch (error) {
        this.fail(new Error(message(error)));
      } finally {
        // The loop ends only once no call waits, so none is left without a listener.
        this.listening = false;
      }
    })();
  }

  // Marks read the replies that were uploaded before the worker's first call, since none of them can answer it, so that
  // a worker that starts late does not download them all.
  private async catchUp(): Promise<void> {
    for (const artifact of await this.list()) {
      const reply = this.names.parseReply(artifact.name);
      if (reply && !reply.clients.includes(LAST)) this.read.add(artifact.id);
    }
    this.caughtUp = true;
  }

  // Reads the replies that answer this worker, in order, once those from before its first call are marked read.
  private async receive(): Promise<void> {
    if (!this.caughtUp) return;
    const replies = (await this.list())
      .map((artifact) => ({ id: artifact.id, reply: this.names.parseReply(artifact.name) }))
      .filter(({ id, reply }) => reply && !this.read.has(id))
      .filter(({ reply }) => [this.client, EVERY, LAST].some((name) => reply!.clients.includes(name)))
      .sort((a, b) => a.reply!.n - b.reply!.n);
    // Replies for every worker pile up while this one runs a batch and waits for none, so it downloads several at
    // once, and reads them in order.
    for (let start = 0; start < replies.length; start += DOWNLOADS) {
      const chunk = replies.slice(start, start + DOWNLOADS);
      const bodies = await this.retry(HEAR, () =>
        Promise.all(chunk.map(({ id }) => download<Reply>(this.options.artifacts, id))),
      );
      for (const [index, { answers, stopped, nextAt, error }] of bodies.entries()) {
        this.read.add(chunk[index]!.id);
        if (error !== undefined) throw new Error(error);
        if (nextAt !== undefined) this.quietUntil = Math.max(this.quietUntil, nextAt);
        for (const queue of stopped ?? []) this.stoppedQueues.add(queue);
        for (const answer of answers?.[this.client] ?? []) this.settle(answer);
      }
    }
  }

  private settle({ n, value, error }: Answer): void {
    const waiter = this.waiting.get(n);
    // A call that waited for no answer gets one only when it failed, which fails the calls after it. An answer that
    // comes again, as after a reply that was uploaded although its upload failed, is already settled.
    if (!waiter) {
      if (error !== undefined) this.fail(new Error(error));
      return;
    }
    this.waiting.delete(n);
    if (this.waiting.size > 0) this.waitedSince = Date.now();
    if (error === undefined) waiter.resolve(value);
    else waiter.reject(new Error(error));
  }
}

// A batch that a process of the worker took: the slot of the store that holds it, and when it started.
interface Running {
  slot: number;
  started: number;
}

// The queue as a worker reaches it through the transport. It takes the next batch of a process while the process runs
// one, as long as batches hold more than one task, which they stop doing as the queue empties, and reports a batch
// without waiting. A process then holds two batches at once, so it takes them in turn in the two slots that the store
// keeps for each process, and its report says how long the batch ran, so that it is timed from when it started, not
// from when it was taken. A batch taken early that the process does not run, because the queue stopped after bail
// failures or the worker finished first, goes back to the store.
export class ArtifactQueue implements WorkerQueue {
  private readonly running = new Map<number, Running>();
  private readonly early = new Map<number, Promise<{ slot: number; tasks: string[] }>>();
  // Whether the queue was drained, as the coordinator said with each batch that came back empty.
  private readonly emptied: boolean[] = [];

  constructor(
    private readonly link: ArtifactLink,
    private readonly name: string,
  ) {}

  private ask<T>(method: string, args: unknown[]): Promise<T> {
    return this.link.call({ queue: this.name }, method, args, true) as Promise<T>;
  }

  private tell(method: string, args: unknown[]): Promise<void> {
    // Its failure fails the next call that waits for an answer.
    return this.link.call({ queue: this.name }, method, args, false).then(
      () => undefined,
      () => undefined,
    );
  }

  options(): Promise<QueueOptions> {
    return this.ask('options', []);
  }

  register(info: WorkerInfo, heartbeatSeconds: number): Promise<string> {
    return this.ask('register', [info, heartbeatSeconds]);
  }

  // Reads the options, registers and takes the first batch of each process in one call, which saves the worker two
  // round trips before its first test. A coordinator from before that call refuses it, and the worker then asks for
  // each as it did.
  async start(info: WorkerInfo, heartbeatSeconds: number): Promise<{ options: QueueOptions; id: string }> {
    let started: Started;
    try {
      started = await this.ask<Started>(START, [info, heartbeatSeconds]);
    } catch (error) {
      if (!message(error).includes(`Workers cannot call ${START}`)) throw error;
      const options = await this.options();
      return { options, id: await this.register(info, heartbeatSeconds) };
    }
    started.batches.forEach((tasks, index) => this.early.set(index + 1, Promise.resolve({ slot: 0, tasks })));
    return { options: started.options, id: started.id };
  }

  // Takes a batch, and asks in the same call whether the queue is drained, which the worker asks next when the batch
  // is empty.
  private async taking(id: string, batching: Batching, process: number, slot: number): Promise<string[]> {
    const [tasks, drained] = await Promise.all([
      this.ask<string[]>('take', [id, batching, process, slot]),
      this.ask<boolean>('drained', []),
    ]);
    if (tasks.length === 0) this.emptied.push(drained);
    return tasks;
  }

  heartbeat(id: string, heartbeatSeconds: number): Promise<void> {
    return this.tell('heartbeat', [id, heartbeatSeconds]);
  }

  async take(id: string, batching: Batching, process = 1): Promise<string[]> {
    const early = this.early.get(process);
    this.early.delete(process);
    const { slot, tasks } = (await early) ?? {
      slot: 0,
      tasks: await this.taking(id, batching, process, 0),
    };
    if (tasks.length === 0) return tasks;
    // The queue stopped after the batch was taken early, so it does not run.
    if (early && this.link.stopped(this.name)) {
      void this.release(id, process, slot);
      return [];
    }
    this.running.set(process, { slot, started: Date.now() });
    // Batches of one task mean that the queue is nearly empty, when a task taken early may wait for a worker that is
    // busy while another has nothing to do.
    if (tasks.length > 1) {
      const other = 1 - slot;
      const next = this.taking(id, batching, process, other).then((taken) => ({
        slot: other,
        tasks: taken,
      }));
      next.catch(() => undefined);
      this.early.set(process, next);
    }
    return tasks;
  }

  complete(id: string, tasks: string[], failed: string[], retries: number, ran: Completion = {}): Promise<void> {
    const running = this.running.get(ran.process ?? 1);
    const elapsedMs = running ? Date.now() - running.started : undefined;
    return this.tell('complete', [id, tasks, failed, retries, { ...ran, slot: running?.slot ?? 0, elapsedMs }]);
  }

  // Puts back a batch that a process took early but did not run.
  release(id: string, process: number, slot: number): Promise<void> {
    return this.tell('release', [id, process, slot]);
  }

  // Puts back the batches that processes took early but did not run, before the worker finishes.
  async finish(id: string): Promise<string[]> {
    const early = [...this.early];
    this.early.clear();
    for (const [process, taken] of early) {
      const { slot, tasks } = await taken.catch(() => ({ slot: 0, tasks: [] }));
      if (tasks.length > 0) void this.release(id, process, slot);
    }
    return this.ask('finish', [id]);
  }

  failedTasks(id: string): Promise<string[]> {
    return this.ask('failedTasks', [id]);
  }

  progress(): Promise<Progress> {
    return this.ask('progress', []);
  }

  // What the coordinator said with a batch that came back empty, or else what it says now.
  drained(): Promise<boolean> {
    const known = this.emptied.shift();
    return known === undefined ? this.ask('drained', []) : Promise.resolve(known);
  }

  standby(id: string, seconds: number): Promise<boolean> {
    return this.ask('standby', [id, seconds]);
  }

  close(): void {}
}

// The registry as a worker reaches it through the transport.
export class ArtifactRegistry implements WorkerRegistry {
  constructor(private readonly link: ArtifactLink) {}

  private ask<T>(method: string, args: unknown[]): Promise<T> {
    return this.link.call({ registry: true }, method, args, true) as Promise<T>;
  }

  join(queue: string, settings: QueueSettings = {}): Promise<Joined> {
    return this.ask('join', [queue, settings]);
  }

  settings(queue: string): Promise<QueueSettings> {
    return this.ask('settings', [queue]);
  }

  isReady(queue: string): Promise<boolean> {
    return this.ask('isReady', [queue]);
  }

  close(): void {}
}
