import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  orderByTimings,
  recordTimings,
  restoreTimings,
  saveTimings,
  splitSlowTasks,
  timingsKey,
  timingsPath,
  type Cache,
} from '../src/history.js';
import type { Queue } from '../src/queue.js';
import type { Timings } from '../src/timings.js';
import { queue } from './valkey.js';

// A stand-in for the Actions cache that keeps entries in a directory and restores the newest by prefix.
class MemoryCache implements Cache {
  readonly entries: { key: string; file: string }[] = [];
  readonly saved: string[] = [];

  constructor(
    private readonly dir: string,
    private readonly ok = true,
  ) {}

  available(): boolean {
    return this.ok;
  }

  async restore(paths: string[], key: string, prefixes: string[]): Promise<string | undefined> {
    const found = [...this.entries]
      .reverse()
      .find((entry) => entry.key === key || prefixes.some((p) => entry.key.startsWith(p)));
    if (!found) return undefined;
    await mkdir(dirname(paths[0]!), { recursive: true });
    await copyFile(found.file, paths[0]!);
    return found.key;
  }

  async save(paths: string[], key: string): Promise<number> {
    const file = join(this.dir, `${this.entries.length}.json`);
    await copyFile(paths[0]!, file);
    this.entries.push({ key, file });
    this.saved.push(key);
    return this.entries.length;
  }

  async put(key: string, content: string): Promise<void> {
    const file = join(this.dir, `${this.entries.length}.json`);
    await writeFile(file, content);
    this.entries.push({ key, file });
  }
}

async function setup(ok = true) {
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-history-'));
  const lines: string[] = [];
  return {
    cache: new MemoryCache(dir, ok),
    path: join(dir, 'restored', 'timings.json'),
    lines,
    log: { info: (line: string) => lines.push(line), warning: (line: string) => lines.push(`warning: ${line}`) },
  };
}

const TIMINGS: Timings = { overhead: 2, tasks: { a: 1, b: 9, c: 4 } };

afterEach(() => {
  delete process.env.GITHUB_RUN_ID;
  delete process.env.GITHUB_RUN_ATTEMPT;
  delete process.env.RUNNER_TEMP;
});

describe('timingsKey', () => {
  it('names a run attempt under a prefix that other names never match', () => {
    expect(timingsKey('bored-ci-timings-bored-ci', '7', '2')).toBe('bored-ci-timings-bored-ci:7-2');
    process.env.GITHUB_RUN_ID = '8';
    process.env.GITHUB_RUN_ATTEMPT = '3';
    expect(timingsKey('bored-ci-timings-unit')).toBe('bored-ci-timings-unit:8-3');
    delete process.env.GITHUB_RUN_ID;
    delete process.env.GITHUB_RUN_ATTEMPT;
    expect(timingsKey('bored-ci-timings-unit')).toBe('bored-ci-timings-unit:0-1');
  });

  it('keeps the file in the runner temporary directory', () => {
    process.env.RUNNER_TEMP = '/runner/temp';
    expect(timingsPath('bored-ci-timings-unit')).toBe('/runner/temp/bored-ci-timings-unit.json');
    delete process.env.RUNNER_TEMP;
    expect(timingsPath('bored-ci-timings-unit')).toBe(join(tmpdir(), 'bored-ci-timings-unit.json'));
  });
});

describe('restoreTimings and saveTimings', () => {
  it('restores the newest timings of the same name', async () => {
    const { cache, path } = await setup();
    expect(await restoreTimings('bored-ci-timings-unit', cache, path)).toBeUndefined();
    await saveTimings('bored-ci-timings-unit', { overhead: 1, tasks: {} }, cache, path);
    await saveTimings('bored-ci-timings-unit', TIMINGS, cache, path);
    await cache.put('bored-ci-timings-unit-2:9-1', '{"overhead":5,"tasks":{}}');
    expect(await restoreTimings('bored-ci-timings-unit', cache, path)).toEqual(TIMINGS);
    expect(cache.saved).toEqual(['bored-ci-timings-unit:0-1', 'bored-ci-timings-unit:0-1']);
  });
});

describe('orderByTimings', () => {
  it('orders tasks slowest first from the timings of an earlier run', async () => {
    const { cache, path, lines, log } = await setup();
    await cache.put('bored-ci-timings-unit:1-1', JSON.stringify(TIMINGS));
    expect(await orderByTimings('bored-ci-timings-unit', ['a', 'b', 'c', 'new'], cache, log, path)).toEqual({
      tasks: ['b', 'c', 'new', 'a'],
      timings: TIMINGS,
    });
    expect(lines).toEqual([
      'Queued 4 task(s) slowest first from the timings of an earlier run, in which each batch took about 2s beyond its tasks.',
    ]);
  });

  it('keeps the listed order without timings for the tasks', async () => {
    const { cache, path, lines, log } = await setup();
    expect(await orderByTimings('bored-ci-timings-unit', ['b', 'a'], cache, log, path)).toEqual({ tasks: ['b', 'a'] });
    await cache.put('bored-ci-timings-unit:1-1', JSON.stringify(TIMINGS));
    expect(await orderByTimings('bored-ci-timings-unit', ['new'], cache, log, path)).toEqual({ tasks: ['new'] });
    expect(lines).toEqual([
      'No earlier run has timings for these tasks, so they run in the listed order.',
      'No earlier run has timings for these tasks, so they run in the listed order.',
    ]);
  });

  it('keeps the listed order when the cache is unavailable or holds something else', async () => {
    const unavailable = await setup(false);
    expect(await orderByTimings('bored-ci-timings-unit', ['b', 'a'], unavailable.cache, unavailable.log)).toEqual({
      tasks: ['b', 'a'],
    });
    expect(unavailable.lines).toEqual([
      'The Actions cache is not available, so tasks run in the listed order and their timings are not saved.',
    ]);
    const broken = await setup();
    await broken.cache.put('bored-ci-timings-unit:1-1', '{}');
    expect(await orderByTimings('bored-ci-timings-unit', ['b', 'a'], broken.cache, broken.log, broken.path)).toEqual({
      tasks: ['b', 'a'],
    });
    expect(broken.lines).toEqual([
      'warning: Could not restore the timings of an earlier run, so tasks run in the listed order: The timings hold no overhead and estimates of tasks.',
    ]);
  });
});

describe('splitSlowTasks', () => {
  const split = { seconds: 10, command: 'split' };
  // Lists the tests of the files that it takes, as the split command of a runner does.
  const tests: Record<string, string[]> = {
    'a.rb': ['a.rb[1:1]', 'a.rb[1:2]'],
    'b.rb': ['b.rb:test_x', 'other.rb:test_y'],
    'c.rb': ['c.rb'],
    'd.rb': [],
  };
  const calls: string[][] = [];
  const list = async (command: string, files: string[]) => {
    expect(command).toBe('split');
    calls.push(files);
    return files.flatMap((file) => tests[file] ?? []);
  };

  it('lists the single tests of the tasks that took the seconds or more in place of them', async () => {
    const { cache, path, lines, log } = await setup();
    const timings = {
      overhead: 1,
      tasks: { 'a.rb': 12, 'b.rb:test_x': 6, 'b.rb:test_z': 6, 'c.rb': 30, 'd.rb': 10, 'e.rb': 9 },
    };
    await cache.put('bored-ci-timings-unit:1-1', JSON.stringify(timings));
    const tasks = ['e.rb', 'a.rb', 'b.rb', 'c.rb', 'd.rb'];
    expect(await splitSlowTasks('bored-ci-timings-unit', tasks, split, cache, log, list, path)).toEqual([
      'e.rb',
      'a.rb[1:1]',
      'a.rb[1:2]',
      'b.rb:test_x',
      'c.rb',
      'd.rb',
    ]);
    expect(calls.at(-1)).toEqual(['a.rb', 'b.rb', 'c.rb', 'd.rb']);
    expect(lines).toEqual([
      'Split 4 task(s) that took 10s or more in an earlier run into single tests, for 6 task(s): a.rb, b.rb, c.rb, d.rb.',
    ]);
  });

  it('splits nothing without timings that reach the seconds', async () => {
    const { cache, path, lines, log } = await setup();
    calls.length = 0;
    expect(await splitSlowTasks('bored-ci-timings-unit', ['a.rb'], split, cache, log, list, path)).toEqual(['a.rb']);
    await cache.put('bored-ci-timings-unit:1-1', JSON.stringify({ overhead: 1, tasks: { 'a.rb': 9 } }));
    expect(await splitSlowTasks('bored-ci-timings-unit', ['a.rb'], split, cache, log, list, path)).toEqual(['a.rb']);
    const unavailable = await setup(false);
    expect(await splitSlowTasks('bored-ci-timings-unit', ['a.rb'], split, unavailable.cache, log, list)).toEqual([
      'a.rb',
    ]);
    const broken = await setup();
    await broken.cache.put('bored-ci-timings-unit:1-1', '{}');
    expect(
      await splitSlowTasks('bored-ci-timings-unit', ['a.rb'], split, broken.cache, broken.log, list, broken.path),
    ).toEqual(['a.rb']);
    expect(calls).toEqual([]);
    expect(lines).toEqual([
      'No task took 10s or more in an earlier run, so none is split into single tests.',
      'No task took 10s or more in an earlier run, so none is split into single tests.',
      'No task took 10s or more in an earlier run, so none is split into single tests.',
    ]);
    expect(broken.lines).toEqual([
      'warning: Could not restore the timings of an earlier run, so no task is split: The timings hold no overhead and estimates of tasks.',
    ]);
  });
});

describe('recordTimings', () => {
  it('learns from the batches of the run and saves the timings for the next', async () => {
    const { cache, path, lines, log } = await setup();
    const q = queue();
    const batching = { kind: 'auto', max: 10 } as const;
    await q.fill(['a', 'b'], { batching, retries: 0 });
    const id = await q.register({ job: 'worker', runner: 'r1' }, 30);
    await q.complete(id, await q.take(id, batching), [], 0);
    await q.complete(id, await q.take(id, batching), [], 0);
    const learned = await recordTimings('bored-ci-timings-unit', q, ['a', 'b'], undefined, cache, log, path);
    expect(Object.keys(learned!.tasks)).toEqual(['a', 'b']);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(learned);
    expect(cache.saved).toEqual(['bored-ci-timings-unit:0-1']);
    expect(lines).toEqual(['Saved the timings of 2 batch(es) for the next run.']);
  });

  it('saves nothing without timed batches or the cache', async () => {
    const { cache, path, lines, log } = await setup();
    const q = queue();
    await q.fill(['a'], { batching: { kind: 'auto', max: 10 }, retries: 0 });
    expect(await recordTimings('bored-ci-timings-unit', q, ['a'], undefined, cache, log, path)).toBeUndefined();
    const unavailable = await setup(false);
    expect(
      await recordTimings('bored-ci-timings-unit', q, ['a'], undefined, unavailable.cache, log, path),
    ).toBeUndefined();
    expect(cache.saved).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('warns when the timings cannot be saved, and still returns them', async () => {
    const { path, lines, log } = await setup();
    const failing: Cache = {
      available: () => true,
      restore: async () => undefined,
      save: async () => {
        throw new Error('Cache service unavailable.');
      },
    };
    const batches = [{ tasks: ['a'], seconds: 3 }];
    const learned = await recordTimings(
      'bored-ci-timings-unit',
      { batches: async () => batches } as Queue,
      ['a'],
      undefined,
      failing,
      log,
      path,
    );
    expect(learned).toEqual({ overhead: 0, tasks: { a: 3 } });
    expect(lines).toEqual(['warning: Could not save the timings of this run: Cache service unavailable.']);
  });
});
