import type { Batching } from './queue.js';

// The size of the next auto batch, as the Valkey store's TAKE script computes it: a share of the queue that leaves each
// active worker about two more batches, from at most max tasks down to one.
export function autoBatchSize(max: number, queued: number, active: number): number {
  return Math.max(Math.min(max, Math.ceil(queued / (2 * Math.max(active, 1)))), 1);
}

// The size of the next time batch when tasks have estimates, as the Valkey store's TAKE script computes it: the tasks
// at the front of the queue, given by their estimates, while they fit in a share of the estimated time left that leaves
// each active worker about two more batches, but never less than the overhead of a batch, from one task to at most max.
export function timedBatchSize(
  max: number,
  front: number[],
  remaining: number,
  active: number,
  overhead: number,
): number {
  const budget = Math.max(overhead, remaining / (2 * Math.max(active, 1)));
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
// each active worker about two more batches, at most the size that the batch has by count. With equal estimates that
// is the size by count.
export function cappedBatchSize(max: number, front: number[], remaining: number, active: number): number {
  const budget = remaining / (2 * Math.max(active, 1));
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
  size: number;
}

export interface Plan {
  // The batches in the order workers take them.
  batches: PlannedBatch[];
  // The number of tasks each worker runs, by worker from 1.
  tasks: number[];
}

// Estimates how workers that start together split the tasks when every task takes as long, and so with timings as
// without: each worker takes its next batch when it finishes the last one, the worker that is free first
// taking first.
export function plan(total: number, workers: number, batching: Batching): Plan {
  const free = Array.from({ length: workers }, () => 0);
  const tasks = Array.from({ length: workers }, () => 0);
  const batches: PlannedBatch[] = [];
  let queued = total;
  while (queued > 0) {
    const worker = free.indexOf(Math.min(...free));
    const size = Math.min(
      queued,
      batching.kind === 'fixed' ? batching.size : autoBatchSize(batching.max, queued, workers),
    );
    batches.push({ worker: worker + 1, size });
    tasks[worker]! += size;
    free[worker]! += size;
    queued -= size;
  }
  return { batches, tasks };
}
