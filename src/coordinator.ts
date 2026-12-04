import type { Valkey } from 'iovalkey';
import type { Queue } from './queue.js';

export interface CoordinateOptions {
  workers: number;
  timeoutMs: number;
  signalSeconds?: number;
  log: (line: string) => void;
}

export interface Outcome {
  ok: boolean;
  message: string;
}

// Waits until every expected worker has finished or been lost, putting lost workers' tasks back on the queue. The
// outcome is about coordination, not test results: workers fail their own jobs for the tasks that failed.
export async function coordinate(queue: Queue, blocking: Valkey, options: CoordinateOptions): Promise<Outcome> {
  const { workers, timeoutMs, signalSeconds = 5, log } = options;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    for (const id of await queue.requeueLost()) {
      log(`Worker ${id} stopped sending heartbeats, so its tasks are back on the queue.`);
    }
    const { total, completed, done } = await queue.progress();
    const line = `Completed ${completed} of ${total} task(s); ${done} of ${workers} worker(s) finished.`;
    if (line !== last) log((last = line));
    if (done >= workers) {
      return completed >= total
        ? { ok: true, message: `Completed ${total} task(s) on ${workers} worker(s).` }
        : {
            ok: false,
            message: `${total - completed} task(s) did not run, because every worker finished or was lost.`,
          };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ok: false,
        message: `Timed out with ${done} of ${workers} worker(s) finished and ${completed} of ${total} task(s) completed.`,
      };
    }
    await queue.waitForSignal(blocking, Math.max(1, Math.min(signalSeconds, Math.ceil(remaining / 1000))));
  }
}
