import { sleep } from './util.js';
import { coordinate, type Outcome } from './coordinator.js';
import type { Queue, Registry } from './queue.js';

// A queue that the coordinator has connected to and filled, with what else it keeps about it.
export interface Opened {
  queue: Queue;
  // The number of workers to wait for in it, if it has one.
  workers?: number;
}

// A queue that the coordinator heard from, by the name that its workers gave, or without one for the queue of workers
// that named none, and how coordinating it went.
export interface Held<T extends Opened> {
  name?: string;
  opened: T;
  outcome: Outcome;
}

export interface QueuesOptions<T extends Opened> {
  registry: Registry;
  // The queue of workers that name none, already filled.
  unnamed: T;
  // Connects to the queue that workers named and fills it.
  open: (name: string) => Promise<T>;
  // The number of queues to wait for. Without it, the coordinator waits for the queues it hears from.
  expected?: number;
  // The queues that passed in an earlier attempt of the run, which a rerun of only the failed jobs does not run again.
  // It waits only for those of them that start again.
  finishedBefore?: ReadonlySet<string>;
  // When it waits for fewer queues than it expects, how long the others may still join, since every job may rerun.
  // Counts from its start. It is the wait, or a minute without one.
  graceMs?: number;
  // The number of tasks in each queue.
  tasks: number;
  timeoutMs: number;
  // How long to wait to hear from the queues that it expects, when that is not the timeout. With it, the timeout counts
  // for each queue from when the coordinator hears from it, so that the wait for a worker to start is not part of it.
  waitMs?: number;
  // Called once when the wait is over and the coordinator stops queues from joining, so that workers that ask later hear
  // why they were refused.
  onWaitOver?: () => Promise<void>;
  pollMs?: number;
  signalSeconds?: number;
  // Whether the coordinator has heard everything that workers sent, as coordinate takes it.
  caughtUp?: () => boolean;
  log: (name: string | undefined) => (line: string) => void;
}

export interface QueuesOutcome<T extends Opened> {
  held: Held<T>[];
  // Why the coordinator stopped before it heard from every queue it expected, if it did.
  missing?: string;
  // Whether the wait ran out before the coordinator heard from every queue that it expects.
  waited?: boolean;
}

interface Running<T extends Opened> {
  name?: string;
  opened: T;
  done: Promise<void>;
  outcome?: Outcome;
  error?: unknown;
}

// Coordinates every queue that workers ask for, filling each when its first worker joins, until as many as expected
// are done, or else until every queue it heard from is done, when it stops more from joining. The queue of workers
// that name none counts once a worker registers with it, or at once when there are no tasks and nothing else to wait
// for. Without a wait, one timeout bounds them all; with one, it bounds the wait for the queues, and each queue has
// the timeout from when its first worker joins.
export async function coordinateQueues<T extends Opened>(options: QueuesOptions<T>): Promise<QueuesOutcome<T>> {
  const {
    registry,
    unnamed,
    open,
    expected,
    finishedBefore = new Set<string>(),
    tasks,
    timeoutMs,
    waitMs,
    graceMs = waitMs ?? 60_000,
    onWaitOver,
    pollMs = 1_000,
    signalSeconds,
    caughtUp,
    log,
  } = options;
  const started = Date.now();
  const deadline = started + (waitMs ?? timeoutMs);
  const running = new Map<string | undefined, Running<T>>();
  const start = (name: string | undefined, opened: T, limitMs?: number): Running<T> => {
    const entry: Running<T> = {
      ...(name === undefined ? {} : { name }),
      opened,
      done: coordinate(opened.queue, {
        workers: opened.workers,
        timeoutMs: limitMs ?? (waitMs === undefined ? Math.max(deadline - Date.now(), 0) : timeoutMs),
        ...(signalSeconds === undefined ? {} : { signalSeconds }),
        ...(caughtUp === undefined ? {} : { caughtUp }),
        log: log(name),
      }).then(
        (outcome) => void (entry.outcome = outcome),
        (error: unknown) => void (entry.error = error),
      ),
    };
    running.set(name, entry);
    return entry;
  };
  const held = () =>
    [...running.values()].map(({ name, opened, outcome, error }) => {
      if (outcome === undefined) throw error;
      return { ...(name === undefined ? {} : { name }), opened, outcome };
    });
  // How many queues it waits to hear from: all but those that passed before and have not started again.
  const required = (): number => {
    if (expected === undefined) return 1;
    const absent = [...finishedBefore].filter((name) => !running.has(name === '' ? undefined : name)).length;
    return Math.max(expected - absent, 1);
  };
  // Fills and starts each queue that workers asked for and the coordinator has yet to hear of.
  const admit = async () => {
    for (const name of await registry.joined()) {
      if (running.has(name)) continue;
      const opened = await open(name);
      await registry.ready(name);
      start(name, opened);
    }
  };
  for (;;) {
    await admit();
    if (!running.has(undefined)) {
      const nothing = tasks === 0 && expected === undefined && running.size === 0;
      if (nothing || (await unnamed.queue.progress()).registered > 0) start(undefined, unnamed);
    }
    const entries = [...running.values()];
    const failed = entries.find((entry) => entry.error !== undefined);
    if (failed) throw failed.error;
    const named = entries.filter((entry) => entry.name !== undefined).length;
    const enough = entries.length >= required();
    // With fewer queues to wait for, it first gives the others time to start, in case every job reruns.
    const settled = required() >= (expected ?? 1) || Date.now() >= started + graceMs;
    if (enough && settled && entries.every((entry) => entry.outcome) && (await registry.finish(named))) {
      return { held: held() };
    }
    // Once it has heard from every queue that it expects, each queue's own timeout bounds the rest.
    if (Date.now() >= deadline && (waitMs === undefined || !enough)) {
      // Without any queue, the one of workers that name none says what it waited for.
      if (entries.length === 0 && expected === undefined) entries.push(start(undefined, unnamed, 0));
      const named = () => [...running.values()].filter((entry) => entry.name !== undefined).length;
      if (waitMs !== undefined) {
        // The queues that are running may take their whole timeout, so refuse more now, at once and with the reason,
        // instead of letting a queue join that nothing would fill. A queue that joined meanwhile still runs.
        await onWaitOver?.().catch(() => undefined);
        do await admit();
        while (!(await registry.finish(named())));
      }
      const all = [...running.values()];
      await Promise.all(all.map((entry) => entry.done));
      await registry.finish(named()).catch(() => false);
      return {
        held: held(),
        ...(all.length < required()
          ? {
              missing: `Timed out having heard from ${all.length} of ${required()} queue(s).`,
              ...(waitMs === undefined ? {} : { waited: true }),
            }
          : {}),
      };
    }
    await sleep(pollMs);
  }
}
