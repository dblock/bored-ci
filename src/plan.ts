import type { Batching } from './queue.js';

// The size of the next auto batch, as the Valkey store's TAKE script computes it: a share of the queue that leaves each
// active worker about two more batches, from at most max tasks down to one.
export function autoBatchSize(max: number, queued: number, active: number): number {
  return Math.max(Math.min(max, Math.ceil(queued / (2 * Math.max(active, 1)))), 1);
}

// The size of the next time batch when tasks have estimates, as the Valkey store's TAKE script computes it: the tasks
// at the front of the queue, given by their estimates, while they fit in a share of the estimated time left that leaves
// each active worker about two more batches, and at most the ceiling, but never less than the overhead of a batch, from
// one task to at most max.
export function timedBatchSize(
  max: number,
  front: number[],
  remaining: number,
  active: number,
  overhead: number,
  ceiling = Infinity,
): number {
  const budget = Math.max(overhead, Math.min(remaining / (2 * Math.max(active, 1)), ceiling));
  let count = 0;
  let sum = 0;
  for (const estimate of front.slice(0, max)) {
    if (count > 0 && sum + estimate > budget) break;
    count += 1;
    sum += estimate;
  }
  return Math.max(count, 1);
}

// The size of the next auto batch when tasks have estimates, as the Valkey store's TAKE script computes it: the tasks
// at the front of the queue, given by their estimates, until they reach a share of the estimated time left that leaves
// each active worker about two more batches, or the ceiling, at most the size that the batch has by count. With equal
// estimates and no ceiling that is the size by count.
export function cappedBatchSize(
  max: number,
  front: number[],
  remaining: number,
  active: number,
  ceiling = Infinity,
): number {
  const budget = Math.min(remaining / (2 * Math.max(active, 1)), ceiling);
  let count = 0;
  let sum = 0;
  for (const estimate of front.slice(0, autoBatchSize(max, front.length, active))) {
    if (sum > 0 && sum >= budget) break;
    count += 1;
    sum += estimate;
  }
  return Math.max(count, 1);
}

export interface PlannedBatch {
  // The worker that takes the batch, from 1.
  worker: number;
  // The process of the worker that takes it, from 1.
  process: number;
  size: number;
}

export interface Plan {
  // The batches in the order workers take them.
  batches: PlannedBatch[];
  // The number of tasks each worker runs, by worker from 1.
  tasks: number[];
}

// Estimates how workers that start together split the tasks when every task takes as long, and so with timings as
// without: each process of each worker takes its next batch when it finishes the last one, the one that is free first
// taking first, and the first processes of the workers before their second ones.
export function plan(total: number, workers: number, batching: Batching, processes = 1): Plan {
  const free = Array.from({ length: workers * processes }, () => 0);
  const tasks = Array.from({ length: workers }, () => 0);
  const batches: PlannedBatch[] = [];
  let queued = total;
  while (queued > 0) {
    const turn = free.indexOf(Math.min(...free));
    const worker = turn % workers;
    const size = Math.min(
      queued,
      batching.kind === 'fixed' ? batching.size : autoBatchSize(batching.max, queued, free.length),
    );
    batches.push({ worker: worker + 1, process: Math.floor(turn / workers) + 1, size });
    tasks[worker]! += size;
    free[turn]! += size;
    queued -= size;
  }
  return { batches, tasks };
}
