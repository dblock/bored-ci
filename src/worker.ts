import type { Summary, WorkerInfo, WorkerQueue } from './queue.js';
import { message, sleep } from './util.js';
import { reproduce, type BatchRun } from './reproduce.js';
import type { Ran } from './serve.js';

export interface WorkOptions {
  info: WorkerInfo;
  // Runs a batch in one of the worker's processes, counted from 1, returning the tasks in it that failed, and how long
  // each took when the runner says.
  run: (tasks: string[], process: number) => Promise<Ran>;
  heartbeatSeconds: number;
  heartbeatIntervalMs: number;
  pollMs: number;
  // Whether the worker should take no more batches, such as after a Ctrl-C; a batch that it is running is not stopped by it.
  stop?: () => boolean;
  log: (line: string) => void;
}

export interface WorkResult {
  id: string;
  tasks: string[];
  failed: string[];
}

// Registers a worker and runs batches from the queue until it is empty. Tasks that still run elsewhere may be retried or
// put back from a lost worker, so one worker, or as many as the queue's standby option says, stands by for them until
// every task has a final result, as does a worker with a task that is being retried, and the others stop. A worker
// with several processes takes a batch for each, and is done when none of them has more to run.
export async function work(queue: WorkerQueue, options: WorkOptions): Promise<WorkResult> {
  const { info, run, heartbeatSeconds, heartbeatIntervalMs, pollMs, stop, log } = options;
  // In one call where the queue has one, since each call takes seconds through the run's artifacts.
  const started = await queue.start?.(info, heartbeatSeconds);
  const { batching, retries } = started?.options ?? (await queue.options());
  const id = started?.id ?? (await queue.register(info, heartbeatSeconds));
  log(`Registered as worker ${id}.`);
  const heartbeat = setInterval(() => {
    queue
      .heartbeat(id, heartbeatSeconds)
      .catch((error: unknown) => log(`Could not send a heartbeat: ${message(error)}`));
  }, heartbeatIntervalMs);
  const ran = new Set<string>();
  // The batches that the worker ran, in order, from which it says how to run one that failed again.
  const history: BatchRun[] = [];
  // Whether a process failed for a reason other than its tasks, after which the others take no more batches.
  let broken = false;
  let relieved = false;
  const batches = async (process: number): Promise<void> => {
    try {
      while (!broken && !stop?.()) {
        const batch = await queue.take(id, batching, process);
        if (batch.length > 0) {
          const { failed, seconds, seed } = await run(batch, process);
          await queue.complete(id, batch, failed, retries, { process, seconds, seed });
          batch.forEach((task) => ran.add(task));
          history.push({ process, tasks: batch, failed, ...(seed !== undefined && { seed }) });
          if (failed.length > 0) {
            const where = (info.processes ?? 1) > 1 ? ` in process ${process}` : '';
            log(`${failed.length} task(s) failed in a batch${where}. To run it again:`);
            reproduce(info.reproduction ?? {}, history, history.length - 1).forEach((line) => log(`  ${line}`));
          }
          continue;
        }
        if (await queue.drained()) break;
        // An optional worker leaves the tasks that come back to the workers that the run depends on.
        if (info.optional) break;
        // Standing by lasts three polls, so that another worker takes over from one that stopped asking.
        if (!(await queue.standby(id, Math.max(Math.ceil((3 * pollMs) / 1000), 1)))) {
          if (!relieved)
            log('The queue is empty and enough workers stand by for tasks that come back, so this worker is done.');
          relieved = true;
          break;
        }
        await sleep(pollMs);
      }
    } catch (error) {
      broken = true;
      throw error;
    }
  };
  try {
    const ended = await Promise.allSettled(
      Array.from({ length: info.processes ?? 1 }, (_, index) => batches(index + 1)),
    );
    for (const end of ended) if (end.status === 'rejected') throw end.reason;
  } finally {
    clearInterval(heartbeat);
  }
  return { id, tasks: [...ran], failed: await queue.finish(id) };
}

// The tasks that finally failed in an earlier attempt.
export function failedTasks(summary: Pick<Summary, 'results'>): string[] {
  return Object.entries(summary.results)
    .filter(([, result]) => result === 'failed')
    .map(([task]) => task);
}

// Runs the tasks that failed in an earlier attempt as one batch, without a queue, returning the ones that fail again.
export async function replay(
  summary: Pick<Summary, 'results'>,
  run: (tasks: string[]) => Promise<Ran>,
): Promise<Omit<WorkResult, 'id'>> {
  const tasks = failedTasks(summary);
  return { tasks, failed: tasks.length > 0 ? (await run(tasks)).failed : [] };
}
