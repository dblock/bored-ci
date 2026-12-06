import { describe, expect, it } from 'vitest';
import { estimates, fitOverhead, learn, parseTimings, slowestFirst, type BatchTime } from '../src/timings.js';

const count = (batch: BatchTime) => batch.tasks.length;

describe('estimates', () => {
  it('gives tasks without an estimate the median of the known ones', () => {
    expect(estimates(['a', 'b', 'c', 'new'], { overhead: 1, tasks: { a: 1, b: 4, c: 10, gone: 100 } })).toEqual({
      a: 1,
      b: 4,
      c: 10,
      new: 4,
    });
    expect(estimates(['a', 'b', 'new'], { overhead: 1, tasks: { a: 1, b: 4 } })).toEqual({ a: 1, b: 4, new: 2.5 });
  });

  it('carries estimates over when a file starts or stops being split into its tests', () => {
    const timings = {
      overhead: 1,
      tasks: { 'a_spec.rb': 9, 'b_spec.rb[1:1]': 2, 'b_spec.rb[1:2]': 3, 'c.rb:test_x': 4 },
    };
    // The tests of a file share its estimate, and a file takes the sum of its tests.
    expect(estimates(['a_spec.rb[1:1]', 'a_spec.rb[1:2]', 'a_spec.rb[2:1]', 'b_spec.rb', 'c.rb'], timings)).toEqual({
      'a_spec.rb[1:1]': 3,
      'a_spec.rb[1:2]': 3,
      'a_spec.rb[2:1]': 3,
      'b_spec.rb': 5,
      'c.rb': 4,
    });
    // A test with an estimate of its own keeps it, and a new test of a split file takes the median.
    expect(estimates(['b_spec.rb[1:1]', 'b_spec.rb[1:3]', 'c.rb:test_x'], timings)).toEqual({
      'b_spec.rb[1:1]': 2,
      'b_spec.rb[1:3]': 3,
      'c.rb:test_x': 4,
    });
  });

  it('is undefined when none of the tasks has an estimate', () => {
    expect(estimates(['new'], { overhead: 1, tasks: { gone: 3 } })).toBeUndefined();
    expect(estimates([], { overhead: 1, tasks: {} })).toBeUndefined();
  });
});

describe('slowestFirst', () => {
  it('orders tasks slowest first, keeping the listed order of ties', () => {
    expect(slowestFirst(['a', 'b', 'c', 'd'], { a: 1, b: 5, c: 1, d: 5 })).toEqual(['b', 'd', 'a', 'c']);
  });
});

describe('fitOverhead', () => {
  it('finds the seconds that each batch takes beyond its tasks', () => {
    const batches = [1, 2, 4].map((size) => ({ tasks: Array.from({ length: size }, String), seconds: 3 + 2 * size }));
    expect(fitOverhead(batches, count, 0)).toBeCloseTo(3);
  });

  it('keeps the previous overhead without two sizes of batch', () => {
    expect(fitOverhead([], count, 2)).toBe(2);
    expect(
      fitOverhead(
        [
          { tasks: ['a'], seconds: 5 },
          { tasks: ['b'], seconds: 9 },
        ],
        count,
        2,
      ),
    ).toBe(2);
  });

  it('is never below zero, nor above the shortest batch', () => {
    const below = [
      { tasks: ['a'], seconds: 1 },
      { tasks: ['a', 'b'], seconds: 10 },
    ];
    expect(fitOverhead(below, count, 5)).toBe(0);
    const above = [
      { tasks: ['a'], seconds: 10 },
      { tasks: ['a', 'b'], seconds: 4 },
    ];
    expect(fitOverhead(above, count, 0)).toBe(4);
  });
});

describe('learn', () => {
  it('splits what each batch took beyond the overhead evenly when there are no earlier timings', () => {
    const batches = [
      { tasks: ['a'], seconds: 5 },
      { tasks: ['b', 'c'], seconds: 7 },
      { tasks: ['d', 'e', 'f', 'g'], seconds: 11 },
    ];
    expect(learn(batches, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])).toEqual({
      overhead: 3,
      tasks: { a: 2, b: 2, c: 2, d: 2, e: 2, f: 2, g: 2 },
    });
  });

  it('splits in proportion to earlier estimates and averages with them', () => {
    const previous = { overhead: 1, tasks: { a: 9, b: 1, c: 4, gone: 50 } };
    const batches = [
      { tasks: ['a', 'b'], seconds: 21 },
      { tasks: ['c'], seconds: 9 },
    ];
    // Sizes 10 and 4 against 21 and 9 seconds fit an overhead of 1, leaving 20 for a and b, split 18 to 2.
    expect(learn(batches, ['a', 'b', 'c', 'd'], previous)).toEqual({
      overhead: 1,
      tasks: { a: 13.5, b: 1.5, c: 6 },
    });
  });

  it('splits in proportion to what the runner measured, rather than to earlier estimates', () => {
    const previous = { overhead: 0, tasks: { a: 1, b: 1, c: 1 } };
    const batches: BatchTime[] = [
      { tasks: ['a', 'b'], seconds: 11, measured: { a: 9, b: 1 } },
      { tasks: ['c'], seconds: 5, measured: { c: 4 } },
    ];
    // Measured sizes 10 and 4 against 11 and 5 seconds fit an overhead of 1, leaving 10 for a and b, split 9 to 1.
    expect(learn(batches, ['a', 'b', 'c'], previous)).toEqual({ overhead: 1, tasks: { a: 5, b: 1, c: 2.5 } });
  });

  it('gives a task that the runner did not measure the median of those it measured in the batch', () => {
    const batches = [{ tasks: ['a', 'b', 'c'], seconds: 12, measured: { a: 2, b: 6 } }];
    // a, b and c take 2, 6 and the median 4 of 12 seconds.
    expect(learn(batches, ['a', 'b', 'c']).tasks).toEqual({ a: 2, b: 6, c: 4 });
  });

  it('keeps earlier estimates of tasks that did not run, and averages a task that ran twice', () => {
    const previous = { overhead: 2, tasks: { a: 4, b: 6 } };
    const batches = [
      { tasks: ['a'], seconds: 4 },
      { tasks: ['a'], seconds: 8 },
    ];
    expect(learn(batches, ['a', 'b'], previous)).toEqual({ overhead: 2, tasks: { a: 4, b: 6 } });
  });

  it('splits evenly when every task is estimated to take no time', () => {
    const previous = { overhead: 0, tasks: { a: 0, b: 0 } };
    expect(learn([{ tasks: ['a', 'b'], seconds: 4 }], ['a', 'b'], previous).tasks).toEqual({ a: 1, b: 1 });
  });

  it('counts tasks when no listed task has an earlier estimate, and never goes below zero', () => {
    const previous = { overhead: 5, tasks: { gone: 3 } };
    expect(learn([{ tasks: ['a'], seconds: 2 }], ['a'], previous)).toEqual({ overhead: 5, tasks: { a: 0 } });
  });
});

describe('parseTimings', () => {
  it('reads saved timings', () => {
    expect(parseTimings('{"overhead":1.5,"tasks":{"a":2}}')).toEqual({ overhead: 1.5, tasks: { a: 2 } });
  });

  it('rejects anything else', () => {
    for (const text of [
      'null',
      '[]',
      '{"tasks":{}}',
      '{"overhead":-1,"tasks":{}}',
      '{"overhead":1}',
      '{"overhead":1,"tasks":{"a":"2"}}',
    ]) {
      expect(() => parseTimings(text), text).toThrow('The timings hold no overhead and estimates of tasks.');
    }
  });
});
