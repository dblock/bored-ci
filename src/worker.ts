import type { Queue, Summary, WorkerInfo } from './queue.js';
import { message } from './client.js';

export interface WorkOptions {
  info: WorkerInfo;
  // Runs a batch, returning the tasks in it that failed.
  run: (tasks: string[]) => Promise<string[]>;
  heartbeatSeconds: number;
  heartbeatIntervalMs: number;
  pollMs: number;
  log: (line: string) => void;
}

export interface WorkResult {
  id: string;
  tasks: string[];
  failed: string[];
}

// Registers a worker and runs batches from the queue until it is empty. Tasks that still run elsewhere may be retried or
// put back from a lost worker, so one worker, or as many as the queue's standby option says, stands by for them until every task has a final result, as does a worker
// with a task that is being retried, and the others stop.
export async function work(queue: Queue, options: WorkOptions): Promise<WorkResult> {
  const { info, run, heartbeatSeconds, heartbeatIntervalMs, pollMs, log } = options;
  const { batching, retries } = await queue.options();
  const id = await queue.register(info, heartbeatSeconds);
  log(`Registered as worker ${id}.`);
  const heartbeat = setInterval(() => {
    queue
      .heartbeat(id, heartbeatSeconds)
      .catch((error: unknown) => log(`Could not send a heartbeat: ${message(error)}`));
  }, heartbeatIntervalMs);
  const ran = new Set<string>();
  try {
    for (;;) {
      const batch = await queue.take(id, batching);
      if (batch.length > 0) {
        const failed = await run(batch);
        await queue.complete(id, batch, failed, retries);
        batch.forEach((task) => ran.add(task));
        continue;
      }
      if (await queue.drained()) break;
      // Standing by lasts three polls, so that another worker takes over from one that stopped asking.
      if (!(await queue.standby(id, Math.max(Math.ceil((3 * pollMs) / 1000), 1)))) {
        log('The queue is empty and enough workers stand by for tasks that come back, so this worker is done.');
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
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
  run: (tasks: string[]) => Promise<string[]>,
): Promise<Omit<WorkResult, 'id'>> {
  const tasks = failedTasks(summary);
  return { tasks, failed: tasks.length > 0 ? await run(tasks) : [] };
}
