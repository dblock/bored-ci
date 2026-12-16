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

  it('takes no worker for lost while it has not heard everything that workers sent', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(2), retries: 0 });
    const late = await q.register({ job: 'worker', runner: 'late' }, 1);
    await q.take(late, fixed(2));
    const lines: string[] = [];
    let caughtUp = false;
    const coordinating = coordinate(q, {
      workers: 1,
      timeoutMs: 10_000,
      signalSeconds: 1,
      caughtUp: () => caughtUp,
      log: (line) => lines.push(line),
    });
    // Its lease of a second ran out, but its heartbeats may be among what the coordinator has yet to hear.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(lines).toEqual(['Completed 0 of 2 task(s); 0 of 1 worker(s) finished.']);
    // Once the coordinator has caught up and still has no heartbeat, the worker is lost.
    caughtUp = true;
    expect(await coordinating).toEqual({
      ok: false,
      message: '2 task(s) did not run, because every worker finished or was lost.',
    });
    expect(lines).toContain(`Worker ${late} stopped sending heartbeats, so its tasks are back on the queue.`);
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

describe('coordinate with optional workers', () => {
  const quiet = { timeoutMs: 10_000, signalSeconds: 1, log: () => {} };
  const ok = { failed: [] };

  it('does not count an optional worker toward the workers that it waits for, and stops without it', async () => {
    const q = queue();
    await q.fill(['a', 'b', 'c', 'd'], { batching: fixed(1), retries: 0 });
    const lines: string[] = [];
    const coordinating = coordinate(q, { ...quiet, workers: 1, log: (line) => lines.push(line) });
    // The optional worker finishing must not use up the slot of the one worker that the run expects.
    const local = await q.register({ job: 'local', runner: 'laptop', optional: true }, 30);
    await q.finish(local);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(lines.at(-1)).toBe('Completed 0 of 4 task(s); 0 of 1 worker(s) finished.');
    await work(q, { ...workOptions, info: { job: 'worker', runner: 'ci' }, run: async () => ok });
    expect(await coordinating).toEqual({ ok: true, message: 'Completed 4 task(s) on 1 worker(s).' });
  });

  it('does not stop for optional workers alone, which may drain the queue before the others start', async () => {
    const q = queue();
    await q.fill(['a'], { batching: fixed(1), retries: 0 });
    await work(q, { ...workOptions, info: { job: 'local', runner: 'laptop', optional: true }, run: async () => ok });
    expect(await coordinate(q, { ...quiet, timeoutMs: 1_200 })).toEqual({
      ok: false,
      message: 'Timed out with 0 of 0 worker(s) finished and 1 of 1 task(s) completed.',
    });
    const coordinating = coordinate(q, quiet);
    await work(q, { ...workOptions, info: { job: 'worker', runner: 'ci' }, run: async () => ok });
    expect(await coordinating).toEqual({ ok: true, message: 'Completed 1 task(s) on 1 worker(s).' });
  });

  it('does not fail when an optional worker is lost, since its tasks run on another worker', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(2), retries: 0 });
    const lost = await q.register({ job: 'local', runner: 'laptop', optional: true }, 1);
    await q.take(lost, fixed(2));
    const lines: string[] = [];
    const coordinating = coordinate(q, { ...quiet, log: (line) => lines.push(line) });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await work(q, { ...workOptions, info: { job: 'worker', runner: 'ci' }, run: async () => ok });
    expect(await coordinating).toEqual({ ok: true, message: 'Completed 2 task(s) on 1 worker(s).' });
    expect(lines).toContain(`Worker ${lost} stopped sending heartbeats, so its tasks are back on the queue.`);
  });

  it('fails for the tasks that finally failed on an optional worker, which no worker job reports', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(1), retries: 0 });
    await work(q, {
      ...workOptions,
      info: { job: 'local', runner: 'laptop', optional: true },
      run: async (batch) => ({ failed: batch.filter((task) => task === 'a') }),
    });
    const coordinating = coordinate(q, { ...quiet, workers: 1 });
    await work(q, { ...workOptions, info: { job: 'worker', runner: 'ci' }, run: async () => ok });
    expect(await coordinating).toEqual({
      ok: false,
      message: '1 task(s) failed on an optional worker, which no worker job reports: a.',
    });
  });

  it('does not stop after bail failures while only optional workers have registered', async () => {
    const q = queue();
    await q.fill(['a', 'b'], { batching: fixed(1), retries: 0, bail: 1 });
    await work(q, {
      ...workOptions,
      info: { job: 'local', runner: 'laptop', optional: true },
      run: async (batch) => ({ failed: batch }),
    });
    expect(await coordinate(q, { ...quiet, timeoutMs: 1_200 })).toMatchObject({
      message: 'Timed out with 0 of 0 worker(s) finished and 1 of 2 task(s) completed.',
    });
  });
});
