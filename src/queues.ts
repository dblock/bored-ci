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
  // The number of tasks in each queue.
  tasks: number;
  timeoutMs: number;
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
// for. One timeout bounds them all.
export async function coordinateQueues<T extends Opened>(options: QueuesOptions<T>): Promise<QueuesOutcome<T>> {
  const { registry, unnamed, open, expected, tasks, timeoutMs, pollMs = 1_000, signalSeconds, caughtUp, log } = options;
  const deadline = Date.now() + timeoutMs;
  const running = new Map<string | undefined, Running<T>>();
  const start = (name: string | undefined, opened: T): Running<T> => {
    const entry: Running<T> = {
      ...(name === undefined ? {} : { name }),
      opened,
      done: coordinate(opened.queue, {
        workers: opened.workers,
        timeoutMs: Math.max(deadline - Date.now(), 0),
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
  for (;;) {
    for (const name of await registry.joined()) {
      if (running.has(name)) continue;
      const opened = await open(name);
      await registry.ready(name);
      start(name, opened);
    }
    if (!running.has(undefined)) {
      const nothing = tasks === 0 && expected === undefined && running.size === 0;
      if (nothing || (await unnamed.queue.progress()).registered > 0) start(undefined, unnamed);
    }
    const entries = [...running.values()];
    const failed = entries.find((entry) => entry.error !== undefined);
    if (failed) throw failed.error;
    const named = entries.filter((entry) => entry.name !== undefined).length;
    const enough = entries.length >= (expected ?? 1);
    if (enough && entries.every((entry) => entry.outcome) && (await registry.finish(named))) return { held: held() };
    if (Date.now() >= deadline) {
      // Without any queue, the one of workers that name none says what it waited for.
      if (entries.length === 0 && expected === undefined) entries.push(start(undefined, unnamed));
      await Promise.all(entries.map((entry) => entry.done));
      await registry.finish(named).catch(() => false);
      return {
        held: held(),
        ...(entries.length < (expected ?? 1)
          ? { missing: `Timed out having heard from ${entries.length} of ${expected} queue(s).` }
          : {}),
      };
    }
    await sleep(pollMs);
  }
}
