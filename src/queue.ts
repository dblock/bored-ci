// The task queue and worker registry that the coordinator hosts and the workers share. Each kind of store in
// src/stores implements it.

export type TaskResult = 'passed' | 'failed' | 'flaky' | 'retrying';
export type WorkerStatus = 'running' | 'passed' | 'failed' | 'lost';

export interface QueueOptions {
  batchSize: number;
  retries: number;
}

export interface WorkerInfo {
  job: string;
  runner: string;
}

export interface Worker extends WorkerInfo {
  id: string;
  status: WorkerStatus;
  started: number;
  finished?: number;
  tasks: string[];
}

export interface Progress {
  total: number;
  completed: number;
  // Workers that finished or were lost.
  done: number;
  // Workers that registered, including those that are done.
  registered: number;
}

export interface Summary {
  workers: Worker[];
  results: Record<string, TaskResult>;
}

export interface Queue {
  // Replaces any previous queue with the given tasks.
  fill(tasks: string[], options: QueueOptions): Promise<void>;
  options(): Promise<QueueOptions>;
  // Registers a worker and starts its heartbeat, returning its id.
  register(info: WorkerInfo, heartbeatSeconds: number): Promise<string>;
  heartbeat(id: string, heartbeatSeconds: number): Promise<void>;
  // Takes the next batch for a worker, retried tasks first, one at a time.
  take(id: string, batchSize: number): Promise<string[]>;
  // Records the result of a batch, ignoring tasks that are no longer the worker's.
  complete(id: string, tasks: string[], passed: boolean, retries: number): Promise<void>;
  // Marks a worker done and wakes the coordinator, returning the tasks that failed on it.
  finish(id: string): Promise<string[]>;
  failedTasks(id: string): Promise<string[]>;
  progress(): Promise<Progress>;
  // Whether every task has a final result.
  drained(): Promise<boolean>;
  // Waits up to the given number of seconds for a worker to finish, returning its id, if any.
  waitForSignal(seconds: number): Promise<string | undefined>;
  // Puts the tasks of workers whose heartbeat has expired back on the queue, returning the ids of those workers.
  requeueLost(): Promise<string[]>;
  summary(): Promise<Summary>;
  close(): void;
}
