import { HostFailedError, pollInterval } from 'actions-tunnel';
import type { Published } from './endpoint.js';
import type { JobState } from './github.js';
import { message } from './util.js';

// How often a waiting worker asks GitHub about the coordinator's job. Every worker of every run of a repository shares
// the 1,000 requests an hour that GitHub allows its token, so this is far less often than it looks for the endpoint.
const CHECK_MS = 60_000;

export interface Wait {
  // The coordinator's id.
  id: string;
  // Looks for the coordinator's endpoint for as long as it is given, then fails.
  discover: (timeoutMs: number, intervalMs: () => number, log: (line: string) => void) => Promise<Published>;
  // How long to wait for the coordinator, and the input that sets it.
  seconds: number;
  input: 'wait' | 'replay';
  // The coordinator's job, by name, and how to ask what it is doing, when the worker knows which job that is.
  job?: { name: string; state: () => Promise<JobState> };
  log: (line: string) => void;
  warn: (line: string) => void;
  checkMs?: number;
}

// Waits for the coordinator to publish where the queue is. When the worker knows the coordinator's job, the time that
// the job waits for a runner does not count, and a job that ended without publishing anything fails the worker at once.
// When GitHub does not say what the job is doing, all the time counts, as it does without a job.
export async function awaitCoordinator(wait: Wait): Promise<Published> {
  const { id, discover, seconds, input, job, log, warn, checkMs = CHECK_MS } = wait;
  const started = Date.now();
  const interval = () => pollInterval(Date.now() - started);
  // Each look for the endpoint logs that it starts, which is worth saying once.
  let last: string | undefined;
  const once = (line: string): void => {
    if (line !== last) log(line);
    last = line;
  };
  let state: JobState = 'unknown';
  let warned = false;
  let left = seconds * 1000;
  for (;;) {
    const looking = Date.now();
    try {
      return await discover(!job ? left : state === 'queued' ? checkMs : Math.min(left, checkMs), interval, once);
    } catch (error) {
      if (error instanceof HostFailedError) throw error;
      const before = state;
      try {
        state = job ? await job.state() : 'unknown';
      } catch (refused) {
        state = 'unknown';
        if (!warned) warn(`Could not tell whether the coordinator's job waits for a runner: ${message(refused)}`);
        warned = true;
      }
      if (state === 'queued') {
        // The job was queued all the while that the worker looked, so none of that counts.
        if (before !== 'queued')
          log(`The coordinator's job, ${job!.name}, still waits for a runner, so this worker waits.`);
        continue;
      }
      if (state === 'failed') {
        // It may have published its endpoint, or why it failed, since the worker last looked.
        return await discover(0, interval, once).catch((gone: unknown) => {
          if (gone instanceof HostFailedError) throw gone;
          throw new HostFailedError(`The coordinator's job, ${job!.name}, ended before it published its queue.`);
        });
      }
      // A job that was queued may have started at any time since the last check, which gets the benefit of the doubt.
      if (before !== 'queued') left -= Date.now() - looking;
      if (left > 0) continue;
      const hint =
        state === 'started'
          ? `its job, ${job!.name}, started, so raise the ${input} input if it was still getting ready`
          : `if its job may still have been waiting for a runner, set the coordinator-job input or raise the ${input} input`;
      throw new Error(
        `The coordinator ${id} did not publish its queue within ${seconds} second(s); check that a coordinator with the same name or id runs in this workflow, or ${hint}.`,
        { cause: error },
      );
    }
  }
}
