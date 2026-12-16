import type { Queue } from './queue.js';

export interface CoordinateOptions {
  // The number of workers to wait for. Without it, the coordinator waits for every task to have a final result and
  // every worker that registered to finish or be lost.
  // Optional workers, such as one on a laptop, never count toward it.
  workers?: number;
  timeoutMs: number;
  signalSeconds?: number;
  // Whether the coordinator has heard everything that workers sent, so that a worker without a heartbeat is lost.
  // Without it, it always has. Through the run's artifacts it may be behind, and then it takes no worker for lost.
  caughtUp?: () => boolean;
  log: (line: string) => void;
}

export interface Outcome {
  ok: boolean;
  message: string;
}

// Waits until the workers are done, putting lost workers' tasks back on the queue. The outcome is about coordination,
// not test results: workers fail their own jobs for the tasks that failed.
export async function coordinate(queue: Queue, options: CoordinateOptions): Promise<Outcome> {
  const { workers, timeoutMs, signalSeconds = 5, caughtUp = () => true, log } = options;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    // A heartbeat that the coordinator has yet to hear of is no missing heartbeat.
    for (const id of caughtUp() ? await queue.requeueLost() : []) {
      log(`Worker ${id} stopped sending heartbeats, so its tasks are back on the queue.`);
    }
    const { total, completed, done, registered, optional = 0, stopped } = await queue.progress();
    const expected = workers ?? registered;
    // Optional workers alone are not the workers that the run depends on: one may drain the queue before the first of
    // those starts, and their jobs report the results.
    const only = registered === 0 && optional > 0 && total > 0;
    const line = `Completed ${completed} of ${total} task(s); ${done} of ${expected} worker(s) finished.`;
    if (line !== last) log((last = line));
    // After bail failures, workers finish their batches and take no more, so the tasks left never run.
    if (stopped !== undefined && done >= expected && !only) {
      return {
        ok: false,
        message: `Stopped after ${stopped} task(s) failed, so ${total - completed} task(s) did not run.`,
      };
    }
    if (workers !== undefined && done >= workers) {
      return completed >= total
        ? await unreported(queue, { ok: true, message: `Completed ${total} task(s) on ${workers} worker(s).` })
        : {
            ok: false,
            message: `${total - completed} task(s) did not run, because every worker finished or was lost.`,
          };
    }
    // Without a number of workers, tasks left when every worker is done may yet run on a worker that starts late.
    if (workers === undefined && completed >= total && done >= registered && !only) {
      return await unreported(queue, { ok: true, message: `Completed ${total} task(s) on ${registered} worker(s).` });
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

// Fails an outcome that succeeded when tasks finally failed on an optional worker, since no worker job reports them:
// the job of a worker that the run depends on fails only for its own tasks.
async function unreported(queue: Queue, outcome: Outcome): Promise<Outcome> {
  const { workers, results } = await queue.summary();
  const failed = workers
    .filter((worker) => worker.optional)
    .flatMap((worker) => worker.tasks.filter((task) => results[task] === 'failed'));
  if (failed.length === 0) return outcome;
  return {
    ok: false,
    message: `${failed.length} task(s) failed on an optional worker, which no worker job reports: ${[...new Set(failed)].join(', ')}.`,
  };
}
