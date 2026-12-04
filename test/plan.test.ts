import { describe, expect, it } from 'vitest';
import { autoBatchSize, plan } from '../src/plan.js';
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
  });

  it('matches the batches that workers take from Valkey', async () => {
    for (const [total, workers, batching] of [
      [42, 3, auto()],
      [200, 5, auto(20)],
      [7, 2, fixed(3)],
    ] as const) {
      const q = queue();
      await q.fill(
        Array.from({ length: total }, (_, index) => `task-${index}`),
        { batching, retries: 0 },
      );
      const ids: string[] = [];
      for (let index = 0; index < workers; index++)
        ids.push(await q.register({ job: 'worker', runner: `r${index}` }, 60));
      for (const { worker, size } of plan(total, workers, batching).batches) {
        const id = ids[worker - 1]!;
        const tasks = await q.take(id, batching);
        expect(tasks, `${total} tasks on ${workers} workers`).toHaveLength(size);
        await q.complete(id, tasks, true, 0);
      }
      expect(await q.drained()).toBe(true);
    }
  });
});
