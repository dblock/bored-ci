import type { Queue } from './queue.js';

export interface CoordinateOptions {
  // The number of workers to wait for. Without it, the coordinator waits for every task to have a final result and
  // every worker that registered to finish or be lost.
  workers?: number;
  timeoutMs: number;
  signalSeconds?: number;
  log: (line: string) => void;
}

export interface Outcome {
  ok: boolean;
  message: string;
}

// Waits until the workers are done, putting lost workers' tasks back on the queue. The outcome is about coordination,
// not test results: workers fail their own jobs for the tasks that failed.
export async function coordinate(queue: Queue, options: CoordinateOptions): Promise<Outcome> {
  const { workers, timeoutMs, signalSeconds = 5, log } = options;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    for (const id of await queue.requeueLost()) {
      log(`Worker ${id} stopped sending heartbeats, so its tasks are back on the queue.`);
    }
    const { total, completed, done, registered, stopped } = await queue.progress();
    const expected = workers ?? registered;
    const line = `Completed ${completed} of ${total} task(s); ${done} of ${expected} worker(s) finished.`;
    if (line !== last) log((last = line));
    // After bail failures, workers finish their batches and take no more, so the tasks left never run.
    if (stopped !== undefined && done >= expected) {
      return {
        ok: false,
        message: `Stopped after ${stopped} task(s) failed, so ${total - completed} task(s) did not run.`,
      };
    }
    if (workers !== undefined && done >= workers) {
      return completed >= total
        ? { ok: true, message: `Completed ${total} task(s) on ${workers} worker(s).` }
        : {
            ok: false,
            message: `${total - completed} task(s) did not run, because every worker finished or was lost.`,
          };
    }
    // Without a number of workers, tasks left when every worker is done may yet run on a worker that starts late.
    if (workers === undefined && completed >= total && done >= registered) {
      return { ok: true, message: `Completed ${total} task(s) on ${registered} worker(s).` };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ok: false,
        message: `Timed out with ${done} of ${expected} worker(s) finished and ${completed} of ${total} task(s) completed.`,
      };
    }
    await queue.waitForSignal(Math.max(1, Math.min(signalSeconds, Math.ceil(remaining / 1000))));
  }
}
