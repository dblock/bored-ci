import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { message } from './client.js';
import type { Queue } from './queue.js';
import { estimates, known, learn, wholes, parseTimings, slowestFirst, type Timings } from './timings.js';

// The Actions cache, as the coordinator uses it, so that tests can stand in for it.
export interface Cache {
  // Whether the runner has the cache, which some GitHub Enterprise Server instances do not.
  available(): boolean;
  // Restores the newest entry whose key starts with one of the prefixes, returning its key, or undefined if none.
  restore(paths: string[], key: string, prefixes: string[]): Promise<string | undefined>;
  save(paths: string[], key: string): Promise<unknown>;
}

// Each queue's timings are named <timings>-<name>, from the timings and name inputs, such as bored-ci-timings-bored-ci.

// The prefix of every cache key with the timings of a queue's runs. Inputs cannot hold a colon, so the prefix of one
// queue never matches the keys of another, such as bored-ci and bored-ci-2.
export function timingsPrefix(name: string): string {
  return `${name}:`;
}

// Cache entries cannot change, so each run attempt saves its timings under a key of its own, and restoring by the
// prefix finds the newest.
export function timingsKey(
  name: string,
  run = process.env.GITHUB_RUN_ID ?? '0',
  attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1',
): string {
  return `${timingsPrefix(name)}${run}-${attempt}`;
}

// The file that holds the timings while they are saved or restored. The cache ties entries to their paths, so the
// path must be the same in every run.
export function timingsPath(name: string, dir = process.env.RUNNER_TEMP ?? tmpdir()): string {
  return join(dir, `${name}.json`);
}

// Restores the timings of the latest run that saved them, or undefined when no run has.
export async function restoreTimings(
  name: string,
  cache: Cache,
  path = timingsPath(name),
): Promise<Timings | undefined> {
  if ((await cache.restore([path], timingsKey(name), [timingsPrefix(name)])) === undefined) return undefined;
  return parseTimings(await readFile(path, 'utf8'));
}

export async function saveTimings(
  name: string,
  timings: Timings,
  cache: Cache,
  path = timingsPath(name),
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(timings));
  await cache.save([path], timingsKey(name));
}

export interface Log {
  info(line: string): void;
  warning(line: string): void;
}

export interface Ordered {
  tasks: string[];
  // The timings that ordered the tasks, which the queue uses to size auto and time batches.
  timings?: Timings;
}

// Restores the timings of an earlier run and orders the tasks slowest first by them. Without timings for any of the
// tasks, or when the cache fails, the tasks keep the listed order: timings speed a run up, but never fail it.
export async function orderByTimings(
  name: string,
  tasks: string[],
  cache: Cache,
  log: Log,
  path?: string,
): Promise<Ordered> {
  if (!cache.available()) {
    log.info('The Actions cache is not available, so tasks run in the listed order and their timings are not saved.');
    return { tasks };
  }
  let timings: Timings | undefined;
  try {
    timings = await restoreTimings(name, cache, path);
  } catch (error) {
    log.warning(`Could not restore the timings of an earlier run, so tasks run in the listed order: ${message(error)}`);
    return { tasks };
  }
  const estimated = timings && estimates(tasks, timings);
  if (!timings || !estimated) {
    log.info('No earlier run has timings for these tasks, so they run in the listed order.');
    return { tasks };
  }
  log.info(
    `Queued ${tasks.length} task(s) slowest first from the timings of an earlier run, in which each batch took about ${timings.overhead}s beyond its tasks.`,
  );
  return { tasks: slowestFirst(tasks, estimated), timings };
}

// Lists the single tests of the tasks, such as files, whose estimates in the timings of an earlier run reach the
// seconds, in their place, with the split command, which takes those tasks as arguments. A test is in the place of the
// task before its [ or :, and tests of other tasks are left out. Without timings, the tasks stay as they are, but a
// split command that fails fails the coordinator, as the list command does.
export async function splitSlowTasks(
  name: string,
  tasks: string[],
  split: { seconds: number; command: string },
  cache: Cache,
  log: Log,
  list: (command: string, args: string[]) => Promise<string[]>,
  path?: string,
): Promise<string[]> {
  let timings: Timings | undefined;
  try {
    timings = cache.available() ? await restoreTimings(name, cache, path) : undefined;
  } catch (error) {
    log.warning(`Could not restore the timings of an earlier run, so no task is split: ${message(error)}`);
    return tasks;
  }
  const found = timings ? known(tasks, timings) : {};
  const slow = tasks.filter((task) => (found[task] ?? 0) >= split.seconds);
  if (slow.length === 0) {
    log.info(`No task took ${split.seconds}s or more in an earlier run, so none is split into single tests.`);
    return tasks;
  }
  const tests = new Map<string, string[]>(slow.map((task) => [task, []]));
  for (const test of await list(split.command, slow)) {
    // A task that the command prints as itself, such as a file that it cannot split, stays whole.
    tests.get(wholes(test).find((whole) => tests.has(whole)) ?? test)?.push(test);
  }
  // A task whose tests the command did not list stays whole, rather than not running.
  const all = tasks.flatMap((task) => {
    const listed = tests.get(task);
    return listed === undefined || listed.length === 0 ? [task] : listed;
  });
  log.info(
    `Split ${slow.length} task(s) that took ${split.seconds}s or more in an earlier run into single tests, for ${all.length} task(s): ${slow.join(', ')}.`,
  );
  return all;
}

// Learns timings from the batches that workers reported in this run and saves them for the next run, returning them,
// or undefined when no batch was timed or the queue could not list them. Timings that could not be saved are still
// returned, for the summary.
export async function recordTimings(
  name: string,
  queue: Queue,
  tasks: string[],
  previous: Timings | undefined,
  cache: Cache,
  log: Log,
  path?: string,
): Promise<Timings | undefined> {
  if (!cache.available()) return undefined;
  let timings: Timings | undefined;
  try {
    const batches = await queue.batches();
    if (batches.length === 0) return undefined;
    timings = learn(batches, tasks, previous);
    await saveTimings(name, timings, cache, path);
    log.info(`Saved the timings of ${batches.length} batch(es) for the next run.`);
  } catch (error) {
    log.warning(`Could not save the timings of this run: ${message(error)}`);
  }
  return timings;
}
