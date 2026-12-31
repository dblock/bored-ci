import { HostFailedError } from 'actions-tunnel';
import { describe, expect, it } from 'vitest';
import { awaitCoordinator, type Wait } from '../src/coordinator-job.js';
import type { Published } from '../src/endpoint.js';
import type { JobState } from '../src/github.js';
import { sleep } from '../src/util.js';

const ENDPOINT = { store: 'valkey' } as Published;

// A worker that waits for a coordinator which publishes on the given look, if any, whose job is in each state in turn,
// the last one from then on. An error stands for a GitHub that does not answer.
function waiting(
  states: (JobState | Error)[] | undefined,
  options: Partial<Wait> & { found?: number; why?: Error } = {},
) {
  const { found, why, ...rest } = options;
  const lines: string[] = [];
  const warnings: string[] = [];
  const looks: number[] = [];
  let asked = 0;
  const result = awaitCoordinator({
    id: 'bored-ci',
    seconds: 0.05,
    input: 'wait',
    checkMs: 20,
    log: (line) => lines.push(line),
    warn: (line) => warnings.push(line),
    discover: async (timeoutMs, intervalMs, log) => {
      looks.push(timeoutMs);
      expect(intervalMs()).toBe(1_000);
      log('Waiting for the host.');
      if (looks.length === found) {
        if (why) throw why;
        return ENDPOINT;
      }
      await sleep(timeoutMs);
      throw new Error('The host did not publish.');
    },
    ...(states && {
      job: {
        name: 'Queue',
        state: () => {
          const state = states[Math.min(asked++, states.length - 1)]!;
          return state instanceof Error ? Promise.reject(state) : Promise.resolve(state);
        },
      },
    }),
    ...rest,
  });
  return { result, lines, warnings, looks };
}

describe('awaitCoordinator', () => {
  it('looks once for as long as it may without a job, and says what to check', async () => {
    const { result, looks } = waiting(undefined);
    await expect(result).rejects.toThrow(
      'The coordinator bored-ci did not publish its queue within 0.05 second(s); check that a coordinator with the same name or id runs in this workflow, or if its job may still have been waiting for a runner, set the coordinator-job input or raise the wait input.',
    );
    expect(looks).toEqual([50]);
  });

  it('does not count the time that the job waits for a runner', async () => {
    const { result, lines, looks } = waiting(['queued'], { found: 12 });
    expect(await result).toBe(ENDPOINT);
    expect(looks).toHaveLength(12);
    // Each is said once, however often the worker looks.
    expect(lines).toEqual([
      'Waiting for the host.',
      "The coordinator's job, Queue, still waits for a runner, so this worker waits.",
    ]);
  });

  it('keeps looking while the job is queued when it may wait for no time at all', async () => {
    const { result, looks } = waiting(['queued'], { seconds: 0, input: 'replay', found: 3 });
    expect(await result).toBe(ENDPOINT);
    expect(looks).toEqual([0, 20, 20]);
  });

  it('counts the time once the job started', async () => {
    const { result, looks } = waiting(['queued', 'queued', 'queued', 'started'], { input: 'replay' });
    await expect(result).rejects.toThrow(
      'or its job, Queue, started, so raise the replay input if it was still getting ready.',
    );
    expect(looks.length).toBeGreaterThan(4);
  });

  it('counts the time of a job that the run does not have', async () => {
    const { result, warnings } = waiting(['unknown']);
    await expect(result).rejects.toThrow('did not publish its queue within 0.05 second(s)');
    expect(warnings).toEqual([]);
  });

  it('warns once and counts the time when GitHub does not say', async () => {
    const { result, warnings, looks } = waiting([new Error('GitHub refused the token.')]);
    await expect(result).rejects.toThrow('did not publish its queue within 0.05 second(s)');
    expect(looks.length).toBeGreaterThan(1);
    expect(warnings).toEqual([
      "Could not tell whether the coordinator's job waits for a runner: GitHub refused the token.",
    ]);
  });

  it('fails at once when the job ended without publishing anything', async () => {
    const { result, looks } = waiting(['failed'], { seconds: 600 });
    await expect(result).rejects.toThrow(
      new HostFailedError("The coordinator's job, Queue, ended before it published its queue."),
    );
    // It looks once more, for what the job may have published since.
    expect(looks).toEqual([20, 0]);
  });

  it('fails with the reason that the job published as it ended', async () => {
    const why = new HostFailedError('The host failed: no tasks.');
    await expect(waiting(['failed'], { seconds: 600, found: 2, why }).result).rejects.toBe(why);
    await expect(waiting(undefined, { found: 1, why }).result).rejects.toBe(why);
  });
});
