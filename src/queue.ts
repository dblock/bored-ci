import type { BatchRun, Reproduction } from './reproduce.js';
import type { BatchTime, Timings } from './timings.js';

// The task queue and worker registry that the coordinator hosts and the workers share. Each kind of store in
// src/stores implements it.

export type TaskResult = 'passed' | 'failed' | 'flaky' | 'retrying';
export type WorkerStatus = 'running' | 'passed' | 'failed' | 'lost';

// How a worker sizes its batches: auto batches shrink as the queue empties, from at most max tasks down to one, so
// that workers finish close together, and stop early at a share of the estimated time left; time batches shrink the
// same way by the estimated time of their tasks, and by count without estimates; fixed batches always hold size tasks,
// except the last.
// Auto and time batches take at most max tasks and, with estimates, at most seconds of them when it is given.
export type Batching = { kind: 'auto' | 'time'; max: number; seconds?: number } | { kind: 'fixed'; size: number };

// The most tasks that a batch holds: the size of fixed batches, or the largest auto or time batch.
export function batchLimit(batching: Batching): number {
  return batching.kind === 'fixed' ? batching.size : batching.max;
}

// The largest auto or time batch unless the batch input names another.
export const AUTO_BATCH_MAX = 10;

export interface QueueOptions {
  batching: Batching;
  retries: number;
  // The number of workers expected to take batches, which auto and time batches count as running until they finish,
  // so that the first workers to start do not take large batches meant for a queue shared by one.
  workers?: number;
  // How many tasks may finally fail before workers stop taking tasks; without it, every task runs.
  bail?: number;
  // How many workers stand by when the queue is empty, for tasks that come back from lost workers; one without it.
  standby?: number;
}

export interface WorkerInfo {
  job: string;
  runner: string;
  // How the worker's batches run again.
  reproduction?: Reproduction;
  // The number of jobs in the worker's matrix, which batches count as workers when the coordinator was given no number.
  jobs?: number;
  // The number of processes in which the worker runs batches at once, one without it.
  processes?: number;
  // Whether the worker is a help that the run does not depend on, such as one on a laptop. It counts toward neither
  // the workers that the coordinator waits for nor the number that it was told to expect, its loss never fails the run,
  // and it never stands by for tasks that come back.
  optional?: boolean;
  // The operating system that the worker says it runs on, for the summary; the queue does not route by it.
  os?: string;
}

export interface Worker extends WorkerInfo {
  id: string;
  status: WorkerStatus;
  started: number;
  finished?: number;
  tasks: string[];
  // The batches that the worker ran, in order.
  batches?: BatchRun[];
}

export interface Progress {
  total: number;
  completed: number;
  // Workers that finished or were lost, not counting optional ones.
  done: number;
  // Workers that registered, including those that are done, not counting optional ones.
  registered: number;
  // The optional workers that registered, none without it.
  optional?: number;
  // How many tasks had finally failed when the queue stopped, after bail failures, if it did.
  stopped?: number;
}

export interface Summary {
  workers: Worker[];
  results: Record<string, TaskResult>;
}

// How a batch ran, for the queue to record with its result.
export interface Completion {
  // The process of the worker that ran it, 1 unless the worker says.
  process?: number;
  // How many seconds each task took, when the runner said.
  seconds?: Record<string, number>;
  // The seed that ordered the tasks, when the runner said.
  seed?: number;
  // The slot that the process took the batch in, 0 unless the worker says.
  slot?: number;
  // How many milliseconds the batch ran, for a worker that took it before it started it. The batch is otherwise timed
  // from when it was taken.
  elapsedMs?: number;
}

// What a worker asks of a queue. A worker reaches it in a store or through the artifacts transport, which lets workers
// call these methods and no others.
export interface WorkerQueue {
  options(): Promise<QueueOptions>;
  // Registers a worker and starts its heartbeat, returning its id.
  register(info: WorkerInfo, heartbeatSeconds: number): Promise<string>;
  // The options and the registration in one call, where each call is slow: a worker uses it in place of the two.
  start?(info: WorkerInfo, heartbeatSeconds: number): Promise<{ options: QueueOptions; id: string }>;
  heartbeat(id: string, heartbeatSeconds: number): Promise<void>;
  // Takes the next batch for a worker, retried tasks first, one at a time, for one of its processes, counted from 1,
  // each of which runs a batch at a time. A process may take its next batch while it runs one, in the other of its two
  // slots, 0 and 1, and reports each batch with the slot that it took it in.
  take(id: string, batching: Batching, process?: number, slot?: number): Promise<string[]>;
  // Records the result of a batch that a worker took, in which the given tasks failed and the others passed, ignoring
  // tasks that are no longer the worker's. The worker's batches keep it, in order.
  complete(id: string, tasks: string[], failed: string[], retries: number, ran?: Completion): Promise<void>;
  // Puts back the batch that a process of a worker took in a slot but did not run, retried tasks on the retry list and
  // the others at the front of the queue, unless the queue stopped after bail failures.
  release(id: string, process: number, slot: number): Promise<void>;
  // Marks a worker done and wakes the coordinator, returning the tasks that failed on it.
  finish(id: string): Promise<string[]>;
  failedTasks(id: string): Promise<string[]>;
  progress(): Promise<Progress>;
  // Whether every task has a final result, or the queue stopped after bail failures.
  drained(): Promise<boolean>;
  // Whether a worker that found the queue empty waits for tasks to come back: as many workers as the standby option says
  // stand by, for the given number of seconds unless they ask again, and so does every worker with a task that is being
  // retried.
  standby(id: string, seconds: number): Promise<boolean>;
  close(): void;
}

// A queue, with what only its coordinator does. Each kind of store in src/stores implements it.
export interface Queue extends WorkerQueue {
  // Replaces any previous queue with the given tasks, which auto and time batches size with their estimates when there
  // are timings.
  fill(tasks: string[], options: QueueOptions, timings?: Timings): Promise<void>;
  // Waits up to the given number of seconds for a worker to finish, returning its id, if any.
  waitForSignal(seconds: number): Promise<string | undefined>;
  // Puts the tasks of workers whose heartbeat has expired back on the queue, returning the ids of those workers.
  requeueLost(): Promise<string[]>;
  // The batches that workers reported, with how long each took, leaving out those of lost workers.
  batches(): Promise<BatchTime[]>;
  summary(): Promise<Summary>;
}

// The queue that a worker's queue input names, of the coordinator with an id, in a store and in the names of artifacts
// and timings. Names hold no slash, so the key of a queue in the store is never that of another coordinator.
export function queueKey(id: string, queue: string | undefined, separator: '/' | '-'): string {
  return queue === undefined ? id : `${id}${separator}${queue}`;
}

// The inputs with which the workers of a queue set its options in place of the coordinator's.
export const SETTINGS = ['workers', 'batch', 'retries', 'bail', 'standby'] as const;

// What the first worker of a queue gave for those inputs, as their text, without the ones it left unset.
export type QueueSettings = Partial<Record<(typeof SETTINGS)[number], string>>;

// What a worker hears when it joins a coordinator with the name of its queue: that the coordinator holds the queue,
// with the settings of its first worker, or that it does not, with the queues it holds, because it has as many queues
// as it expects, or has finished.
export type Joined =
  { joined: true; settings: QueueSettings } | { joined: false; reason: 'full' | 'finished'; queues: string[] };

// What a worker asks of the registry of a coordinator, in a store or through the artifacts transport.
export interface WorkerRegistry {
  // Asks for a queue, which the coordinator then fills with the settings of the first worker to ask.
  join(queue: string, settings?: QueueSettings): Promise<Joined>;
  // The settings of the first worker of a queue that joined.
  settings(queue: string): Promise<QueueSettings>;
  isReady(queue: string): Promise<boolean>;
  close(): void;
}

// The queues that workers ask a coordinator for by name, which it fills as it hears of them. Each kind of store in
// src/stores implements it.
export interface Registry extends WorkerRegistry {
  // Limits how many queues may join.
  limit(queues: number): Promise<void>;
  // The queues that workers have asked for.
  joined(): Promise<string[]>;
  // Tells workers that a queue is filled.
  ready(queue: string): Promise<void>;
  // Stops more queues from joining, unless more have joined than the given number, returning whether it did.
  finish(queues: number): Promise<boolean>;
}
