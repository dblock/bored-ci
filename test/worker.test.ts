import { describe, expect, it } from 'vitest';
import { failedTasks, replay, work } from '../src/worker.js';
import { fixed, queue } from './valkey.js';

const options = { heartbeatSeconds: 30, heartbeatIntervalMs: 50, pollMs: 20, log: () => {} };

describe('work', () => {
  it('shares the queue between workers until every task is done', async () => {
    const q = queue();
    const tasks = Array.from({ length: 20 }, (_, i) => `spec/${i}_spec.rb`);
    await q.fill(tasks, { batching: fixed(3), retries: 0 });
    const batches: string[][] = [];
    const run = async (batch: string[]) => {
      batches.push(batch);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return [];
    };
    const results = await Promise.all(
      [1, 2, 3].map((n) => work(q, { ...options, info: { job: 'worker', runner: `runner-${n}` }, run })),
    );
    expect(results.flatMap((result) => result.tasks).sort()).toEqual([...tasks].sort());
    expect(results.every((result) => result.failed.length === 0)).toBe(true);
    expect(Math.max(...batches.map((batch) => batch.length))).toBe(3);
    expect(await q.progress()).toEqual({ total: 20, completed: 20, done: 3, registered: 3 });
  });

  it('reports the tasks that failed on this worker', async () => {
    const q = queue();
    await q.fill(['pass', 'fail'], { batching: fixed(1), retries: 0 });
    const result = await work(q, {
      ...options,
      info: { job: 'worker', runner: 'runner' },
      run: async (batch) => batch.filter((task) => task === 'fail'),
    });
    expect(result.tasks).toEqual(['pass', 'fail']);
    expect(result.failed).toEqual(['fail']);
    expect((await q.summary()).workers[0]?.status).toBe('failed');
  });

  it('does not fail for a task that passes when retried', async () => {
    const q = queue();
    await q.fill(['flaky'], { batching: fixed(1), retries: 1 });
    let attempts = 0;
    const result = await work(q, {
      ...options,
      info: { job: 'worker', runner: 'runner' },
      run: async (batch) => (++attempts > 1 ? [] : batch),
    });
    expect(attempts).toBe(2);
    expect(result.failed).toEqual([]);
    expect((await q.summary()).results).toEqual({ flaky: 'flaky' });
  });

  it('waits for tasks that are still running elsewhere, and runs them if they come back', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const lost = await q.register({ job: 'worker', runner: 'lost' }, 1);
    await q.take(lost, fixed(1));
    const running = work(q, { ...options, info: { job: 'worker', runner: 'alive' }, run: async () => [] });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await q.requeueLost()).toEqual([lost]);
    const result = await running;
    expect(result.tasks).toEqual(['a']);
  });

  it('stops when the queue is empty and another worker stands by', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const lost = await q.register({ job: 'worker', runner: 'lost' }, 1);
    await q.take(lost, fixed(1));
    const standing = work(q, { ...options, info: { job: 'worker', runner: 'standing' }, run: async () => [] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const lines: string[] = [];
    const idle = await work(q, {
      ...options,
      info: { job: 'worker', runner: 'idle' },
      log: (line) => lines.push(line),
      run: async () => [],
    });
    expect(idle.tasks).toEqual([]);
    expect(lines).toContain(
      'The queue is empty and enough workers stand by for tasks that come back, so this worker is done.',
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await q.requeueLost()).toEqual([lost]);
    expect((await standing).tasks).toEqual(['a']);
  });

  it('sends heartbeats while running a batch', async () => {
    const q = queue();
    await q.fill(['slow'], { batching: fixed(1), retries: 0 });
    const result = await work(q, {
      ...options,
      heartbeatSeconds: 1,
      heartbeatIntervalMs: 200,
      info: { job: 'worker', runner: 'runner' },
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return (await q.requeueLost()).length === 0 ? [] : ['slow'];
      },
    });
    expect(result.failed).toEqual([]);
  });

  it('logs heartbeats that fail and goes on working', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const lines: string[] = [];
    const failing = Object.create(q) as typeof q;
    failing.heartbeat = async () => {
      throw new Error('Connection lost.');
    };
    await work(failing, {
      ...options,
      info: { job: 'worker', runner: 'runner' },
      log: (line) => lines.push(line),
      run: () => new Promise((resolve) => setTimeout(() => resolve([]), 150)),
    });
    expect(lines).toContain('Could not send a heartbeat: Connection lost.');
  });
});

describe('replay', () => {
  const results = { a: 'passed', b: 'failed', c: 'flaky', d: 'failed' } as const;

  it('runs the tasks that finally failed as one batch and returns those that fail again', async () => {
    expect(failedTasks({ results })).toEqual(['b', 'd']);
    const batches: string[][] = [];
    const result = await replay({ results }, async (tasks) => {
      batches.push(tasks);
      return tasks.filter((task) => task === 'd');
    });
    expect(batches).toEqual([['b', 'd']]);
    expect(result).toEqual({ tasks: ['b', 'd'], failed: ['d'] });
  });

  it('runs nothing when no task failed', async () => {
    const run = async (): Promise<string[]> => {
      throw new Error('ran');
    };
    expect(await replay({ results: { a: 'passed' } }, run)).toEqual({ tasks: [], failed: [] });
  });
});
