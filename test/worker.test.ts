import { describe, expect, it } from 'vitest';
import { failedTasks, replay, work } from '../src/worker.js';
import type { Ran } from '../src/serve.js';
import { fixed, queue } from './valkey.js';

const options = { heartbeatSeconds: 30, heartbeatIntervalMs: 50, pollMs: 20, log: () => {} };

describe('work as an optional worker', () => {
  it('leaves the tasks that come back to the others instead of standing by', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(1), retries: 0, standby: 1 });
    // Another worker holds a task that may come back, so a worker that is not optional would stand by.
    const holder = await q.register({ job: 'worker', runner: 'ci' }, 30);
    await q.take(holder, fixed(1));
    const started = Date.now();
    const result = await work(q, {
      ...options,
      info: { job: 'local', runner: 'laptop', optional: true },
      run: async () => ({ failed: [] }),
    });
    expect(result.tasks).toEqual(['b']);
    expect(Date.now() - started).toBeLessThan(1_000);
    // It took no place among the workers that stand by.
    expect(await q.standby(holder, 1)).toBe(true);
  });
});

describe('work', () => {
  it('shares the queue between workers until every task is done', async () => {
    const q = queue();
    const tasks = Array.from({ length: 20 }, (_, i) => `spec/${i}_spec.rb`);
    await q.fill(tasks, { batching: fixed(3), retries: 0 });
    const batches: string[][] = [];
    const run = async (batch: string[]) => {
      batches.push(batch);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { failed: [] };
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
      run: async (batch) => ({ failed: batch.filter((task) => task === 'fail') }),
    });
    expect(result.tasks).toEqual(['pass', 'fail']);
    expect(result.failed).toEqual(['fail']);
    expect((await q.summary()).workers[0]?.status).toBe('failed');
  });

  it('passes on how long each task took when the runner says', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(2), retries: 0 });
    await work(q, {
      ...options,
      info: { job: 'worker', runner: 'runner' },
      run: async () => ({ failed: [], seconds: { a: 2, b: 0.5 } }),
    });
    expect((await q.batches()).map(({ measured }) => measured)).toEqual([{ a: 2, b: 0.5 }]);
  });

  it('says how to run a batch in which tasks failed again, with its seed', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(1), retries: 0 });
    const lines: string[] = [];
    await work(q, {
      ...options,
      info: { job: 'worker', runner: 'runner', reproduction: { run: 'run', reproduce: 'run {tasks} --seed {seed}' } },
      log: (line) => lines.push(line),
      run: async (batch) => ({ failed: batch.filter((task) => task === 'b'), seed: 3 }),
    });
    expect(lines.slice(1, 6)).toEqual([
      '1 task(s) failed in a batch. To run it again:',
      '  # The batch:',
      '  run b --seed 3',
      '  # Everything that its process ran up to it:',
      '  run a b --seed 3',
    ]);
    expect((await q.summary()).workers[0]?.batches?.map(({ seed }) => seed)).toEqual([3, 3, 3]);
  });

  it('does not fail for a task that passes when retried', async () => {
    const q = queue();
    await q.fill(['flaky'], { batching: fixed(1), retries: 1 });
    let attempts = 0;
    const result = await work(q, {
      ...options,
      info: { job: 'worker', runner: 'runner' },
      run: async (batch) => ({ failed: ++attempts > 1 ? [] : batch }),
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
    const running = work(q, {
      ...options,
      info: { job: 'worker', runner: 'alive' },
      run: async () => ({ failed: [] }),
    });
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
    const standing = work(q, {
      ...options,
      info: { job: 'worker', runner: 'standing' },
      run: async () => ({ failed: [] }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const lines: string[] = [];
    const idle = await work(q, {
      ...options,
      info: { job: 'worker', runner: 'idle' },
      log: (line) => lines.push(line),
      run: async () => ({ failed: [] }),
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
        return { failed: (await q.requeueLost()).length === 0 ? [] : ['slow'] };
      },
    });
    expect(result.failed).toEqual([]);
  });

  it('runs a batch in each of its processes at once, as one worker', async () => {
    const q = queue();
    const tasks = Array.from({ length: 12 }, (_, i) => `spec/${i}_spec.rb`);
    await q.fill(tasks, { batching: fixed(1), retries: 0 });
    const lines: string[] = [];
    const used = new Set<number>();
    let running = 0;
    let most = 0;
    const result = await work(q, {
      ...options,
      info: { job: 'worker', runner: 'runner', processes: 3 },
      log: (line) => lines.push(line),
      run: async (_batch, process) => {
        used.add(process);
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
        return { failed: [] };
      },
    });
    expect([...result.tasks].sort()).toEqual([...tasks].sort());
    expect([...used].sort()).toEqual([1, 2, 3]);
    expect(most).toBe(3);
    expect(await q.progress()).toEqual({ total: 12, completed: 12, done: 1, registered: 1 });
    expect(lines).toEqual([`Registered as worker ${result.id}.`]);
  });

  it('says once that it is done when others stand by, whatever its processes', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const other = await q.register({ job: 'worker', runner: 'other' }, 30);
    await q.take(other, fixed(1));
    expect(await q.standby(other, 30)).toBe(true);
    const lines: string[] = [];
    await work(q, {
      ...options,
      info: { job: 'worker', runner: 'runner', processes: 3 },
      log: (line) => lines.push(line),
      run: async () => ({ failed: [] }),
    });
    expect(lines.filter((line) => line.startsWith('The queue is empty'))).toHaveLength(1);
  });

  it('stops its other processes and fails when one cannot run a batch', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c', 'd', 'e', 'f'], { batching: fixed(1), retries: 0 });
    const ran: string[] = [];
    const working = work(q, {
      ...options,
      info: { job: 'worker', runner: 'runner', processes: 2 },
      run: async (batch, process) => {
        ran.push(...batch);
        if (process === 2) throw new Error('The runner broke.');
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { failed: [] };
      },
    });
    await expect(working).rejects.toThrow('The runner broke.');
    // The first process finished the batch that it was running and took no other.
    expect(ran).toEqual(['a', 'b']);
    expect((await q.progress()).completed).toBe(1);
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
      run: () => new Promise((resolve) => setTimeout(() => resolve({ failed: [] }), 150)),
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
      return { failed: tasks.filter((task) => task === 'd') };
    });
    expect(batches).toEqual([['b', 'd']]);
    expect(result).toEqual({ tasks: ['b', 'd'], failed: ['d'] });
  });

  it('runs nothing when no task failed', async () => {
    const run = async (): Promise<Ran> => {
      throw new Error('ran');
    };
    expect(await replay({ results: { a: 'passed' } }, run)).toEqual({ tasks: [], failed: [] });
  });
});
