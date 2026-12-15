import { describe, expect, it } from 'vitest';
import { autoBatchSize, cappedBatchSize, plan, timedBatchSize } from '../src/plan.js';
import { AUTO_BATCH_MAX, type Batching } from '../src/queue.js';
import { fixed, queue } from './valkey.js';

const auto = (max = AUTO_BATCH_MAX): Batching => ({ kind: 'auto', max });

describe('plan', () => {
  it('takes auto batches that shrink as the queue drains', () => {
    const { batches, tasks } = plan(42, 3, auto());
    expect(batches.map(({ size }) => size)).toEqual([7, 6, 5, 4, 4, 3, 3, 2, 2, 1, 1, 1, 1, 1, 1]);
    expect(batches.map(({ worker }) => worker)).toEqual([1, 2, 3, 3, 2, 1, 3, 1, 2, 1, 2, 3, 1, 2, 3]);
    expect(tasks).toEqual([14, 14, 14]);
    expect(autoBatchSize(10, 1000, 3)).toBe(10);
    expect(autoBatchSize(10, 0, 0)).toBe(1);
  });

  it('takes fixed batches, the last one smaller', () => {
    const { batches, tasks } = plan(7, 2, fixed(3));
    expect(batches.map(({ size }) => size)).toEqual([3, 3, 1]);
    expect(tasks).toEqual([4, 3]);
  });

  it('gives the next batch to the worker that is free first', () => {
    expect(plan(5, 2, fixed(2)).batches.map(({ worker }) => worker)).toEqual([1, 2, 1]);
    expect(plan(3, 4, fixed(1)).tasks).toEqual([1, 1, 1, 0]);
    expect(plan(0, 2, auto())).toEqual({ batches: [], tasks: [0, 0] });
    // Two workers with two processes each: every worker's first process takes a batch before any second one.
    expect(plan(5, 2, fixed(1), 2).batches.map(({ worker, process }) => `${worker}.${process}`)).toEqual([
      '1.1',
      '2.1',
      '1.2',
      '2.2',
      '1.1',
    ]);
    expect(plan(40, 1, auto(), 4).batches[0]).toEqual({ worker: 1, process: 1, size: 5 });
    expect(plan(42, 3, { kind: 'time', max: AUTO_BATCH_MAX })).toEqual(plan(42, 3, auto()));
  });

  it('takes timed batches up to a share of the time left, from one task to the largest batch', () => {
    expect(timedBatchSize(10, [8, 4, 2], 14, 1, 1)).toBe(1);
    expect(timedBatchSize(10, [2, 1, 1, 1], 5, 1, 3)).toBe(2);
    expect(timedBatchSize(2, [1, 1, 1], 30, 1, 0)).toBe(2);
    expect(timedBatchSize(10, [50], 50, 0, 0)).toBe(1);
  });

  it('takes timed batches up to the ceiling, but at least the overhead', () => {
    expect(timedBatchSize(10, [1, 1, 1, 1, 1, 1, 1, 1], 80, 1, 0)).toBe(8);
    expect(timedBatchSize(10, [1, 1, 1, 1, 1, 1, 1, 1], 80, 1, 0, 3)).toBe(3);
    expect(timedBatchSize(10, [1, 1, 1, 1, 1, 1, 1, 1], 80, 1, 5, 3)).toBe(5);
  });

  it('stops auto batches at the ceiling when it is below the share of the time left', () => {
    expect(cappedBatchSize(10, [5, 5, 5, 5, 5, 5, 5], 35, 1, 10)).toBe(2);
    expect(cappedBatchSize(10, [5, 5, 5, 5, 5, 5, 5], 35, 1, 100)).toBe(4);
  });

  it('stops auto batches at a share of the time left, at most their size by count', () => {
    expect(cappedBatchSize(10, [90, 40, 5, 5, 5, 5], 150, 3)).toBe(1);
    expect(cappedBatchSize(10, [5, 5, 5, 5, 5, 5, 5], 35, 1)).toBe(4);
    expect(cappedBatchSize(2, [1, 1, 1, 1, 1, 1], 6, 1)).toBe(2);
    expect(cappedBatchSize(10, [0, 0, 0, 0], 0, 1)).toBe(2);
    expect(cappedBatchSize(10, [50], 50, 0)).toBe(1);
  });

  it('matches the capped auto batches that workers take from Valkey', async () => {
    const seconds = [30, 24, 20, 12, 9, 7, 5, 4, 3, 3, 2, 2, 1, 1, 1, 0.5, 0.5, 0.2];
    for (const { workers, max, ceiling } of [
      { workers: 3, max: AUTO_BATCH_MAX },
      { workers: 2, max: 3 },
      { workers: 5, max: AUTO_BATCH_MAX },
      { workers: 2, max: AUTO_BATCH_MAX, ceiling: 6 },
    ]) {
      const batching = { ...auto(max), ...(ceiling === undefined ? {} : { seconds: ceiling }) };
      const tasks = seconds.map((_, index) => `task-${index}`);
      const ms = seconds.map((value) => value * 1000);
      const q = queue();
      await q.fill(
        tasks,
        { batching, retries: 0 },
        { overhead: 2, tasks: Object.fromEntries(tasks.map((t, i) => [t, seconds[i]!])) },
      );
      const ids: string[] = [];
      for (let index = 0; index < workers; index++)
        ids.push(await q.register({ job: 'worker', runner: `r${index}` }, 60));
      for (let taken = 0, turn = 0; taken < tasks.length; turn++) {
        const front = ms.slice(taken);
        const remaining = front.reduce((total, value) => total + value, 0);
        const size = cappedBatchSize(max, front, remaining, workers, (ceiling ?? Infinity) * 1000);
        const batch = await q.take(ids[turn % workers]!, batching);
        expect(batch, `${workers} workers, ${taken} taken`).toEqual(tasks.slice(taken, taken + size));
        taken += size;
      }
    }
  });

  it('matches the timed batches that workers take from Valkey', async () => {
    const seconds = [30, 24, 20, 12, 9, 7, 5, 4, 3, 3, 2, 2, 1, 1, 1, 0.5, 0.5, 0.2];
    const runs: { workers: number; max: number; overhead: number; ceiling?: number }[] = [
      { workers: 3, max: AUTO_BATCH_MAX, overhead: 2 },
      { workers: 2, max: 3, overhead: 0 },
      { workers: 5, max: AUTO_BATCH_MAX, overhead: 4 },
      { workers: 2, max: AUTO_BATCH_MAX, overhead: 1, ceiling: 5 },
    ];
    for (const { workers, max, overhead, ceiling } of runs) {
      const batching = { kind: 'time' as const, max, ...(ceiling === undefined ? {} : { seconds: ceiling }) };
      const tasks = seconds.map((_, index) => `task-${index}`);
      const ms = seconds.map((value) => value * 1000);
      const q = queue();
      await q.fill(
        tasks,
        { batching, retries: 0 },
        { overhead, tasks: Object.fromEntries(tasks.map((t, i) => [t, seconds[i]!])) },
      );
      const ids: string[] = [];
      for (let index = 0; index < workers; index++)
        ids.push(await q.register({ job: 'worker', runner: `r${index}` }, 60));
      for (let taken = 0, turn = 0; taken < tasks.length; turn++) {
        const front = ms.slice(taken);
        const remaining = front.reduce((total, value) => total + value, 0);
        const size = timedBatchSize(max, front, remaining, workers, overhead * 1000, (ceiling ?? Infinity) * 1000);
        const batch = await q.take(ids[turn % workers]!, batching);
        expect(batch, `${workers} workers, ${taken} taken`).toEqual(tasks.slice(taken, taken + size));
        taken += size;
      }
    }
  });

  it('matches the batches that workers take from Valkey', async () => {
    for (const [total, workers, batching, processes] of [
      [42, 3, auto(), 1],
      [200, 5, auto(20), 1],
      [7, 2, fixed(3), 1],
      [42, 1, auto(), 3],
      [200, 2, auto(20), 4],
      [7, 2, fixed(2), 2],
    ] as const) {
      const q = queue();
      await q.fill(
        Array.from({ length: total }, (_, index) => `task-${index}`),
        { batching, retries: 0 },
      );
      const ids: string[] = [];
      for (let index = 0; index < workers; index++)
        ids.push(await q.register({ job: 'worker', runner: `r${index}`, processes }, 60));
      for (const { worker, process, size } of plan(total, workers, batching, processes).batches) {
        const id = ids[worker - 1]!;
        const tasks = await q.take(id, batching, process);
        expect(tasks, `${total} tasks on ${workers} workers with ${processes} processes`).toHaveLength(size);
        await q.complete(id, tasks, [], 0, { process });
      }
      expect(await q.drained()).toBe(true);
    }
  });
});
