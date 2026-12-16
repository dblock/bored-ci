import { autoBatchSize } from '../plan.js';
import { estimates, type BatchTime, type Timings } from '../timings.js';
import {
  type Batching,
  type Completion,
  type Joined,
  type Progress,
  type Queue,
  type QueueOptions,
  type QueueSettings,
  type Registry,
  type Summary,
  type TaskResult,
  type Worker,
  type WorkerInfo,
} from '../queue.js';
import type { BatchRun } from '../reproduce.js';

// The key of the batch that a process of a worker took in a slot: the worker's id for its first process, and the id and
// the process number for the others, with ~1 for the second slot of a process, which holds the batch that it takes
// while it runs another.
function batchOf(id: string, process: number, slot = 0): string {
  const batch = process === 1 ? id : `${id}:${process}`;
  return slot === 0 ? batch : `${batch}~1`;
}

// Removes the first of a task from a list, returning whether it held one.
function remove(list: string[], task: string): boolean {
  const index = list.indexOf(task);
  if (index < 0) return false;
  list.splice(index, 1);
  return true;
}

// What the queue keeps of a worker besides what it registered with.
interface Registered {
  info: WorkerInfo;
  status: Worker['status'];
  started: number;
  finished?: number;
  // When its heartbeat runs out, in milliseconds.
  alive: number;
  // The tasks that it took and has yet to report.
  inflight: string[];
  // The tasks that it reported and that counted, and the batches that it ran, in order.
  tasks: string[];
  batches: BatchRun[];
}

// The queue in the memory of the coordinator's process. Each method runs to its end before another starts, since none
// waits for anything, so every change is atomic.
export class MemoryQueue implements Queue {
  private filled?: QueueOptions;
  // The number of jobs in the matrix of the last worker that said, and the overhead of a batch in milliseconds, when
  // the tasks have estimates.
  private jobs?: number;
  private overhead?: number;
  private total = 0;
  private completed = 0;
  private failures = 0;
  private stopped?: number;
  private sequence = 0;
  private queue: string[] = [];
  private retry: string[] = [];
  private results = new Map<string, TaskResult>();
  private attempts = new Map<string, number>();
  // The estimates of tasks, and of all the tasks left on the queue, in milliseconds.
  private estimates = new Map<string, number>();
  private estimated = 0;
  private workers = new Map<string, Registered>();
  private done = new Set<string>();
  // How many processes each worker that is still running has.
  private processes = new Map<string, number>();
  // When each batch was taken, and its tasks, by the key of its process and slot.
  private started = new Map<string, number>();
  private taken = new Map<string, string[]>();
  private timed: { ms: number; tasks: string[]; worker: string; seconds?: Record<string, number> }[] = [];
  // The workers that finished or were lost and that the coordinator has yet to hear of, and what wakes it.
  private signals: string[] = [];
  private waiting: (() => void)[] = [];
  // Until when each worker stands by, in milliseconds.
  private standing = new Map<string, number>();

  close(): void {}

  // Replaces any previous queue with the given tasks, with their estimates in milliseconds when there are timings.
  async fill(tasks: string[], options: QueueOptions, timings?: Timings): Promise<void> {
    Object.assign(this, new MemoryQueue(), { waiting: this.waiting });
    this.queue = [...tasks];
    this.total = tasks.length;
    this.filled = { ...options };
    const estimated = timings && estimates(tasks, timings);
    if (timings && estimated) {
      for (const [task, seconds] of Object.entries(estimated)) this.estimates.set(task, Math.round(seconds * 1000));
      this.estimated = [...this.estimates.values()].reduce((total, value) => total + value, 0);
      this.overhead = Math.round(timings.overhead * 1000);
    }
  }

  async options(): Promise<QueueOptions> {
    if (!this.filled) throw new Error('The queue has not been filled.');
    const { batching, retries, workers, bail } = this.filled;
    return {
      batching: { ...batching },
      retries,
      ...(workers === undefined ? {} : { workers }),
      ...(bail === undefined || bail <= 0 ? {} : { bail }),
    };
  }

  async register(info: WorkerInfo, heartbeatSeconds: number): Promise<string> {
    const id = String((this.sequence += 1));
    if (info.jobs !== undefined) this.jobs = info.jobs;
    this.workers.set(id, {
      info: { ...info },
      status: 'running',
      started: Date.now(),
      alive: Date.now() + heartbeatSeconds * 1000,
      inflight: [],
      tasks: [],
      batches: [],
    });
    this.processes.set(id, info.processes ?? 1);
    return id;
  }

  async heartbeat(id: string, heartbeatSeconds: number): Promise<void> {
    const worker = this.workers.get(id);
    if (worker) worker.alive = Date.now() + heartbeatSeconds * 1000;
  }

  // Takes the next batch for a worker, and nothing once the queue stopped after bail failures. Retried tasks come
  // first, one at a time. An auto batch takes a share of the queue that leaves each worker still running, or expected
  // and not yet finished, about two more batches, so that batches shrink to one task as the queue empties, and no worker
  // is left with a large batch while the others have nothing to do. A worker counts as many times as it runs processes,
  // and one that is expected as many times as the worker that takes the batch. When the tasks have estimates, it also
  // stops once its tasks reach the same share of the estimated time left, so that the slowest tasks do not share a
  // batch. A time batch takes that share of the estimated time left, but never less than the overhead of a batch,
  // taking tasks from the front of the queue while they fit in it, at least one and at most the largest batch; without
  // estimates it is an auto batch.
  async take(id: string, batching: Batching, process = 1, slot = 0): Promise<string[]> {
    if (this.stopped !== undefined) return [];
    const inflight = this.inflight(id);
    const took = (tasks: string[]): string[] => {
      inflight.push(...tasks);
      const batch = batchOf(id, process, slot);
      this.started.set(batch, Date.now());
      this.taken.set(batch, tasks);
      return [...tasks];
    };
    const retried = this.retry.shift();
    if (retried !== undefined) return took([retried]);
    const tasks = this.queue.splice(0, this.size(id, batching));
    if (tasks.length === 0) return [];
    for (const task of tasks) this.estimated -= this.estimates.get(task) ?? 0;
    return took(tasks);
  }

  // How many tasks the next batch of a worker holds.
  private size(id: string, batching: Batching): number {
    if (batching.kind === 'fixed') return batching.size;
    const optional = [...this.done].filter((worker) => this.workers.get(worker)?.info.optional).length;
    const expected = this.filled?.workers ?? this.jobs ?? 0;
    const running = [...this.processes.values()].reduce((total, processes) => total + processes, 0);
    const own = this.processes.get(id) ?? 1;
    const active = Math.max(running, (expected - (this.done.size - optional)) * own, 1);
    const share = autoBatchSize(batching.max, this.queue.length, active);
    if (this.overhead === undefined) return share;
    const timed = batching.kind === 'time';
    let budget = this.estimated / (2 * active);
    if (batching.seconds !== undefined) budget = Math.min(budget, batching.seconds * 1000);
    if (timed) budget = Math.max(this.overhead, budget);
    let count = 0;
    let sum = 0;
    for (const task of this.queue.slice(0, timed ? batching.max : share)) {
      const estimate = this.estimates.get(task) ?? 0;
      if (timed && count > 0 && sum + estimate > budget) break;
      if (!timed && sum > 0 && sum >= budget) break;
      count += 1;
      sum += estimate;
    }
    return Math.max(count, 1);
  }

  // The tasks that a worker took and has yet to report, which a worker that the queue does not know has none of.
  private inflight(id: string): string[] {
    return this.workers.get(id)?.inflight ?? [];
  }

  // Records the result of a batch. A task counts only if the worker still holds it: a lost worker's tasks have already
  // been put back on the queue, so a late result from it is ignored. A failed task goes on the retry list while it has
  // retries left, and is complete when it passes or runs out of retries. The tasks that count are timed, from when the
  // worker's process took them, or by the milliseconds that the worker says the batch ran, with the seconds that the
  // runner measured for each of them, when it did. Once bail tasks have finally failed, the queue stops: it empties the
  // queue and the retry list and records how many tasks failed, so that workers take no more.
  async complete(id: string, tasks: string[], failed: string[], retries: number, ran: Completion = {}): Promise<void> {
    if (tasks.length === 0) return;
    const { process = 1, seconds, seed, slot = 0, elapsedMs } = ran;
    const worker = this.workers.get(id);
    // The batch, as the process ran it, whether or not its tasks are still the worker's.
    worker?.batches.push({ process, tasks, failed, ...(seed !== undefined && { seed }) });
    const failing = new Set(failed);
    const counted: string[] = [];
    for (const task of tasks) {
      if (!worker || !remove(worker.inflight, task)) continue;
      counted.push(task);
      worker.tasks.push(task);
      if (!failing.has(task)) {
        this.results.set(task, (this.attempts.get(task) ?? 0) > 0 ? 'flaky' : 'passed');
        this.completed += 1;
        continue;
      }
      const attempts = (this.attempts.get(task) ?? 0) + 1;
      this.attempts.set(task, attempts);
      if (attempts <= retries) {
        this.retry.push(task);
        this.results.set(task, 'retrying');
        continue;
      }
      this.results.set(task, 'failed');
      this.completed += 1;
      this.failures += 1;
      const bail = this.filled?.bail ?? 0;
      if (bail > 0 && this.failures >= bail && this.stopped === undefined) {
        this.stopped = this.failures;
        this.queue = [];
        this.retry = [];
      }
    }
    const batch = batchOf(id, process, slot);
    const started = this.started.get(batch);
    if (started !== undefined && counted.length > 0) {
      const measured = Object.fromEntries(
        counted.filter((task) => seconds?.[task] !== undefined).map((task) => [task, seconds![task]!]),
      );
      this.timed.push({
        ms: elapsedMs === undefined ? Date.now() - started : Math.round(elapsedMs),
        tasks: counted,
        worker: id,
        ...(Object.keys(measured).length > 0 && { seconds: measured }),
      });
    }
    this.started.delete(batch);
  }

  // Puts back the batch that a process of a worker took in a slot but did not run: each task that the worker still
  // holds goes back on the retry list when it is being retried, and otherwise at the front of the queue, in order, with
  // its estimate added back to the time left, unless the queue stopped after bail failures, which emptied the queue.
  async release(id: string, process: number, slot: number): Promise<void> {
    const batch = batchOf(id, process, slot);
    const tasks = this.taken.get(batch);
    this.started.delete(batch);
    this.taken.delete(batch);
    if (!tasks) return;
    const inflight = this.inflight(id);
    for (const task of [...tasks].reverse()) {
      if (!remove(inflight, task) || this.stopped !== undefined) continue;
      if (this.results.get(task) === 'retrying') {
        this.retry.unshift(task);
      } else {
        this.queue.unshift(task);
        this.estimated += this.estimates.get(task) ?? 0;
      }
    }
  }

  // Marks a worker finished, with a status from the final results of the tasks it ran, and signals the coordinator.
  // Returns the tasks it ran that finally failed.
  async finish(id: string): Promise<string[]> {
    const failed = await this.failedTasks(id);
    const worker = this.workers.get(id);
    if (worker) {
      worker.status = failed.length > 0 ? 'failed' : 'passed';
      worker.finished = Date.now();
    }
    this.end(id);
    return failed;
  }

  // Counts a worker as done and tells the coordinator.
  private end(id: string): void {
    this.done.add(id);
    this.processes.delete(id);
    this.signals.push(id);
    this.waiting.splice(0).forEach((wake) => wake());
  }

  async failedTasks(id: string): Promise<string[]> {
    return [...new Set(this.workers.get(id)?.tasks)].filter((task) => this.results.get(task) === 'failed');
  }

  // Optional workers are left out of the workers that registered and of those that are done.
  async progress(): Promise<Progress> {
    const ids = [...this.workers.keys()];
    const optional = ids.filter((id) => this.workers.get(id)!.info.optional);
    return {
      total: this.total,
      completed: this.completed,
      done: this.done.size - optional.filter((id) => this.done.has(id)).length,
      registered: ids.length - optional.length,
      ...(optional.length > 0 && { optional: optional.length }),
      ...(this.stopped === undefined ? {} : { stopped: this.stopped }),
    };
  }

  // Whether every task has a final result, or the queue stopped after bail failures.
  async drained(): Promise<boolean> {
    return this.completed >= this.total || this.stopped !== undefined;
  }

  // Lets as many workers as the standby option says, one without it, stand by for tasks that come back from lost
  // workers, which each does until it stops asking, and keeps every worker whose own tasks are being retried, since it
  // runs them again or its job fails with them.
  async standby(id: string, seconds: number): Promise<boolean> {
    if (this.workers.get(id)?.tasks.some((task) => this.results.get(task) === 'retrying')) return true;
    const now = Date.now();
    for (const [worker, until] of this.standing) if (until <= now) this.standing.delete(worker);
    if (!this.standing.has(id) && this.standing.size >= (this.filled?.standby ?? 1)) return false;
    this.standing.set(id, now + seconds * 1000);
    return true;
  }

  async waitForSignal(seconds: number): Promise<string | undefined> {
    if (this.signals.length === 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, seconds * 1000);
        this.waiting.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.signals.shift();
  }

  // Puts the tasks of workers whose heartbeat has run out back at the front of the queue, in order, adding their
  // estimates back to the time left, and marks those workers lost and done, returning their ids. Their batches are
  // never timed, since a late report finds no tasks to count, and the batches that their processes took are forgotten.
  async requeueLost(): Promise<string[]> {
    const lost: string[] = [];
    for (const [id, worker] of this.workers) {
      if (this.done.has(id) || worker.alive > Date.now()) continue;
      for (const task of worker.inflight) this.estimated += this.estimates.get(task) ?? 0;
      this.queue.unshift(...worker.inflight.splice(0));
      for (let process = 1; process <= (this.processes.get(id) ?? 1); process += 1) {
        for (const slot of [0, 1]) {
          this.started.delete(batchOf(id, process, slot));
          this.taken.delete(batchOf(id, process, slot));
        }
      }
      worker.status = 'lost';
      this.end(id);
      lost.push(id);
    }
    return lost;
  }

  async batches(): Promise<BatchTime[]> {
    return this.timed.map(({ ms, tasks, worker, seconds }) => ({
      tasks: [...tasks],
      seconds: ms / 1000,
      worker,
      ...(seconds && { measured: { ...seconds } }),
    }));
  }

  async summary(): Promise<Summary> {
    const workers = [...this.workers].map(([id, worker]): Worker => {
      const { job, runner, processes = 1, os, optional, reproduction: { run, reproduce } = {} } = worker.info;
      const reproduction = { ...(run === undefined ? {} : { run }), ...(reproduce === undefined ? {} : { reproduce }) };
      return {
        id,
        job,
        runner,
        ...(processes > 1 && { processes }),
        ...(os === undefined ? {} : { os }),
        ...(optional ? { optional: true } : {}),
        ...(Object.keys(reproduction).length > 0 && { reproduction }),
        status: worker.status,
        started: worker.started,
        finished: worker.finished,
        tasks: [...new Set(worker.tasks)],
        batches: worker.batches.map((batch) => ({ ...batch })),
      };
    });
    return { workers, results: Object.fromEntries(this.results) };
  }
}

// The registry in the memory of the coordinator's process.
export class MemoryRegistry implements Registry {
  private queues = new Set<string>();
  private kept = new Map<string, QueueSettings>();
  private filled = new Set<string>();
  private most?: number;
  private finished = false;

  close(): void {}

  async limit(queues: number): Promise<void> {
    this.most = queues;
  }

  // Adds a queue to those that joined: a queue that joined before always may, and a new one may not once the
  // coordinator finished or has as many queues as it expects. A new queue keeps the settings of the worker that asks,
  // and every worker hears the settings that its queue kept.
  async join(queue: string, settings: QueueSettings = {}): Promise<Joined> {
    if (!this.queues.has(queue)) {
      const full = this.most !== undefined && this.queues.size >= this.most;
      if (this.finished || full) {
        return { joined: false, reason: this.finished ? 'finished' : 'full', queues: [...this.queues].sort() };
      }
      this.queues.add(queue);
      this.kept.set(queue, { ...settings });
    }
    return { joined: true, settings: await this.settings(queue) };
  }

  async settings(queue: string): Promise<QueueSettings> {
    return { ...this.kept.get(queue) };
  }

  async joined(): Promise<string[]> {
    return [...this.queues].sort();
  }

  async ready(queue: string): Promise<void> {
    this.filled.add(queue);
  }

  async isReady(queue: string): Promise<boolean> {
    return this.filled.has(queue);
  }

  // Stops more queues from joining, unless more have joined than the given number, returning whether it did.
  async finish(queues: number): Promise<boolean> {
    if (this.queues.size > queues) return false;
    this.finished = true;
    return true;
  }
}
