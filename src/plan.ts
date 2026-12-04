import type { Batching } from './queue.js';

// The size of the next auto batch, as the Valkey store's TAKE script computes it: a share of the queue that leaves each
// active worker about two more batches, from at most max tasks down to one.
export function autoBatchSize(max: number, queued: number, active: number): number {
  return Math.max(Math.min(max, Math.ceil(queued / (2 * Math.max(active, 1)))), 1);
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

// Estimates how workers that start together split the tasks when every task takes as long: each worker takes its next
// batch when it finishes the last one, the worker that is free first taking first.
export function plan(total: number, workers: number, batching: Batching): Plan {
  const free = Array.from({ length: workers }, () => 0);
  const tasks = Array.from({ length: workers }, () => 0);
  const batches: PlannedBatch[] = [];
  let queued = total;
  while (queued > 0) {
    const worker = free.indexOf(Math.min(...free));
    const size = Math.min(
      queued,
      batching.kind === 'auto' ? autoBatchSize(batching.max, queued, workers) : batching.size,
    );
    batches.push({ worker: worker + 1, size });
    tasks[worker]! += size;
    free[worker]! += size;
    queued -= size;
  }
  return { batches, tasks };
}
