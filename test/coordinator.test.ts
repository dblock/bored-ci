import { describe, expect, it } from 'vitest';
import { coordinate } from '../src/coordinator.js';
import { work } from '../src/worker.js';
import { fixed, queue } from './valkey.js';

const workOptions = { heartbeatSeconds: 30, heartbeatIntervalMs: 50, pollMs: 20, log: () => {} };

describe('coordinate', () => {
  it('succeeds once every worker finishes every task, whatever the results', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(1), retries: 0 });
    const lines: string[] = [];
    const coordinating = coordinate(q, {
      workers: 2,
      timeoutMs: 10_000,
      signalSeconds: 1,
      log: (line) => lines.push(line),
    });
    await Promise.all(
      [1, 2].map((n) =>
        work(q, {
          ...workOptions,
          info: { job: 'worker', runner: `${n}` },
          run: async (batch) => ({ failed: batch.filter((task) => task === 'b') }),
        }),
      ),
    );
    expect(await coordinating).toEqual({ ok: true, message: 'Completed 3 task(s) on 2 worker(s).' });
    expect(lines.at(-1)).toBe('Completed 3 of 3 task(s); 2 of 2 worker(s) finished.');
  });

  it('fails once bail tasks have failed and every worker has finished its batch', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c', 'd', 'e', 'f'], { batching: fixed(1), retries: 0, bail: 1 });
    const coordinating = coordinate(q, { workers: 2, timeoutMs: 10_000, signalSeconds: 1, log: () => {} });
    const results = await Promise.all(
      [1, 2].map((n) =>
        work(q, {
          ...workOptions,
          info: { job: 'worker', runner: `${n}` },
          run: async (batch) => ({ failed: batch.filter((task) => task === 'b') }),
        }),
      ),
    );
    expect(results.flatMap((result) => result.failed)).toEqual(['b']);
    const { total, completed } = await q.progress();
    expect(completed).toBeLessThan(total);
    expect(await coordinating).toEqual({
      ok: false,
      message: `Stopped after 1 task(s) failed, so ${total - completed} task(s) did not run.`,
    });
  });

  it('puts a lost worker back on the queue and fails if no worker is left to run its tasks', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(2), retries: 0 });
    const lost = await q.register({ job: 'worker', runner: 'lost' }, 1);
    await q.take(lost, fixed(2));
    const lines: string[] = [];
    const outcome = await coordinate(q, {
      workers: 1,
      timeoutMs: 10_000,
      signalSeconds: 1,
      log: (line) => lines.push(line),
    });
    expect(outcome).toEqual({
      ok: false,
      message: '2 task(s) did not run, because every worker finished or was lost.',
    });
    expect(lines).toContain(`Worker ${lost} stopped sending heartbeats, so its tasks are back on the queue.`);
  });

  it('without a number of workers, succeeds once every task is final and every registered worker is done', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c'], { batching: fixed(1), retries: 0 });
    const lines: string[] = [];
    const coordinating = coordinate(q, { timeoutMs: 10_000, signalSeconds: 1, log: (line) => lines.push(line) });
    await Promise.all(
      [1, 2].map((n) =>
        work(q, { ...workOptions, info: { job: 'worker', runner: `${n}` }, run: async () => ({ failed: [] }) }),
      ),
    );
    expect(await coordinating).toEqual({ ok: true, message: 'Completed 3 task(s) on 2 worker(s).' });
    expect(lines.at(-1)).toBe('Completed 3 of 3 task(s); 2 of 2 worker(s) finished.');
  });

  it('without a number of workers, waits for a registered worker that has not finished', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const idle = await q.register({ job: 'worker', runner: 'idle' }, 30);
    await work(q, { ...workOptions, info: { job: 'worker', runner: 'busy' }, run: async () => ({ failed: [] }) });
    const outcome = await coordinate(q, { timeoutMs: 1_000, signalSeconds: 1, log: () => {} });
    expect(outcome).toEqual({
      ok: false,
      message: 'Timed out with 1 of 2 worker(s) finished and 1 of 1 task(s) completed.',
    });
    await q.finish(idle);
    expect(await coordinate(q, { timeoutMs: 1_000, signalSeconds: 1, log: () => {} })).toEqual({
      ok: true,
      message: 'Completed 1 task(s) on 2 worker(s).',
    });
  });

  it('without a number of workers, waits for a worker to start when tasks are left', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const lost = await q.register({ job: 'worker', runner: 'lost' }, 1);
    await q.take(lost, fixed(1));
    const outcome = await coordinate(q, { timeoutMs: 2_500, signalSeconds: 1, log: () => {} });
    expect(outcome).toEqual({
      ok: false,
      message: 'Timed out with 1 of 1 worker(s) finished and 0 of 1 task(s) completed.',
    });
  });

  it('times out when workers do not finish', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    const outcome = await coordinate(q, { workers: 1, timeoutMs: 1_000, signalSeconds: 1, log: () => {} });
    expect(outcome).toEqual({
      ok: false,
      message: 'Timed out with 0 of 1 worker(s) finished and 0 of 1 task(s) completed.',
    });
  });
});
