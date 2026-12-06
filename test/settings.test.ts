import { describe, expect, it } from 'vitest';
import type { QueueOptions } from '../src/queue.js';
import { describeOptions, disagreement, parseSettings, queueOptions } from '../src/settings.js';

const read = (inputs: Record<string, string>) => (name: string) => inputs[name] ?? '';

describe('parseSettings', () => {
  it('reads the inputs that are set, trimmed, and none without any', () => {
    expect(parseSettings(read({}), 'linux')).toEqual({});
    expect(parseSettings(read({}), undefined)).toEqual({});
    expect(
      parseSettings(read({ workers: ' 5 ', batch: 'auto:5', retries: '1', bail: '0', standby: '5' }), 'linux'),
    ).toEqual({ workers: '5', batch: 'auto:5', retries: '1', bail: '0', standby: '5' });
    expect(parseSettings(read({ batch: '20', jobs: '3' }), 'linux')).toEqual({ batch: '20' });
  });

  it('needs the queue input, since the coordinator sets them for workers that name no queue', () => {
    expect(() => parseSettings(read({ retries: '1', standby: '1' }), undefined)).toThrow(
      'Input retries sets it for the queue that a worker names, so it needs the queue input; without one, set it on the coordinator.',
    );
  });

  it('checks each input as the coordinator does', () => {
    const failure = (inputs: Record<string, string>) => () => parseSettings(read(inputs), 'linux');
    expect(failure({ workers: '0' })).toThrow('Input workers must be a whole number of at least 1, not "0".');
    expect(failure({ batch: 'some' })).toThrow('Input batch must be auto or time');
    expect(failure({ retries: '-1' })).toThrow('Input retries must be a whole number of at least 0, not "-1".');
    expect(failure({ bail: 'x' })).toThrow('Input bail must be a whole number of at least 0, not "x".');
    expect(failure({ standby: 'x' })).toThrow('Input standby must be a whole number of at least 0, not "x".');
    expect(failure({ workers: '2', standby: '3' })).toThrow(
      'Input standby must be at most the number of workers, 2, not "3".',
    );
  });
});

describe('queueOptions', () => {
  const defaults: QueueOptions = { batching: { kind: 'auto', max: 10 }, retries: 1, workers: 3, bail: 0, standby: 3 };

  it("is the coordinator's options for a queue whose workers set none", () => {
    expect(queueOptions(defaults, {})).toEqual(defaults);
    expect(queueOptions({ batching: { kind: 'fixed', size: 2 }, retries: 0 }, {})).toEqual({
      batching: { kind: 'fixed', size: 2 },
      retries: 0,
    });
  });

  it('takes what the workers of the queue set in place of them', () => {
    expect(queueOptions(defaults, { workers: '5', batch: 'time:20', retries: '0', bail: '2', standby: '1' })).toEqual({
      batching: { kind: 'time', max: 20 },
      retries: 0,
      workers: 5,
      bail: 2,
      standby: 1,
    });
    expect(queueOptions({ batching: { kind: 'fixed', size: 2 }, retries: 0 }, { batch: '4', standby: '9' })).toEqual({
      batching: { kind: 'fixed', size: 4 },
      retries: 0,
      standby: 9,
    });
  });

  it('lets no more workers stand by than the queue has', () => {
    expect(queueOptions(defaults, { workers: '2' })).toMatchObject({ workers: 2, standby: 2 });
    expect(queueOptions(defaults, { workers: '5' })).toMatchObject({ workers: 5, standby: 3 });
  });
});

describe('disagreement', () => {
  const every = 'give every worker of a queue the same workers, batch, retries, bail and standby inputs.';

  it('is none between workers that set the same', () => {
    expect(disagreement('linux', {}, {})).toBeUndefined();
    expect(disagreement('linux', { workers: '2', batch: 'auto' }, { batch: 'auto', workers: '2' })).toBeUndefined();
  });

  it('names the first input that differs, with both values', () => {
    expect(disagreement('linux', { workers: '2', batch: '5' }, { workers: '2', batch: '10' })).toBe(
      `This worker sets the batch input to 5, but the first worker of the linux queue set it to 10; ${every}`,
    );
    expect(disagreement('linux', {}, { workers: '2', retries: '1' })).toBe(
      `This worker does not set the workers input, but the first worker of the linux queue set it to 2; ${every}`,
    );
    expect(disagreement('windows', { standby: '1' }, {})).toBe(
      `This worker sets the standby input to 1, but the first worker of the windows queue did not set it; ${every}`,
    );
  });
});

describe('describeOptions', () => {
  it('lists the options of a queue', () => {
    expect(describeOptions({ batching: { kind: 'auto', max: 5 }, retries: 1, workers: 5, bail: 2, standby: 1 })).toBe(
      '5 worker(s), batch auto:5, retries 1, bail 2, standby 1',
    );
    expect(describeOptions({ batching: { kind: 'time', max: 5, seconds: 60 }, retries: 0 })).toBe(
      'batch time:5:60s, retries 0, bail 0, standby 0',
    );
    expect(describeOptions({ batching: { kind: 'fixed', size: 4 }, retries: 0 })).toBe(
      'batch 4, retries 0, bail 0, standby 0',
    );
  });
});
