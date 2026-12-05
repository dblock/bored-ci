import { describe, expect, it } from 'vitest';
import { busySeconds, renderPhases, Stopwatch } from '../src/phases.js';

describe('Stopwatch', () => {
  it('times consecutive phases from when it started', () => {
    const times = [1_000, 1_400, 4_500];
    const stopwatch = new Stopwatch(() => times.shift()!);
    stopwatch.lap('list');
    stopwatch.lap('store');
    expect(stopwatch.phases).toEqual([
      { name: 'list', started: 1_000, finished: 1_400 },
      { name: 'store', started: 1_400, finished: 4_500 },
    ]);
    expect(renderPhases(stopwatch.phases)).toBe('list 0.4s, store 3.1s');
  });

  it('times work that runs alongside others, whether it succeeds or fails', async () => {
    const times = [0, 100, 100, 300, 900];
    const stopwatch = new Stopwatch(() => times.shift()!);
    const slow = stopwatch.time('pull', new Promise((resolve) => setTimeout(() => resolve('pulled'), 20)));
    const failing = stopwatch.time('tunnel', Promise.reject(new Error('The tunnel failed.')));
    await expect(failing).rejects.toThrow('The tunnel failed.');
    expect(await slow).toBe('pulled');
    expect(stopwatch.phases).toEqual([
      { name: 'tunnel', started: 100, finished: 300 },
      { name: 'pull', started: 100, finished: 900 },
    ]);
  });
});

describe('busySeconds', () => {
  it('adds up the batches of each worker, leaving out batches without one', () => {
    expect(
      busySeconds([
        { tasks: ['a'], seconds: 1.1, worker: '1' },
        { tasks: ['b'], seconds: 2.2, worker: '2' },
        { tasks: ['c'], seconds: 0.2, worker: '1' },
        { tasks: ['d'], seconds: 5 },
      ]),
    ).toEqual({ '1': 1.3, '2': 2.2 });
  });
});
