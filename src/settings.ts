import { parseBatch, parseInteger, parseStandby } from './inputs.js';
import { SETTINGS, type Batching, type QueueOptions, type QueueSettings } from './queue.js';

// Reads the settings that a worker gives for its queue from its inputs, checked as the coordinator's inputs are. They
// take the place of the coordinator's for one queue, so a worker that names no queue cannot give any.
export function parseSettings(read: (name: string) => string, queue: string | undefined): QueueSettings {
  const settings: QueueSettings = {};
  for (const name of SETTINGS) {
    const value = read(name).trim();
    if (value !== '') settings[name] = value;
  }
  const [first] = Object.keys(settings);
  if (first !== undefined && queue === undefined) {
    throw new Error(
      `Input ${first} sets it for the queue that a worker names, so it needs the queue input; without one, set it on the coordinator.`,
    );
  }
  const workers = settings.workers === undefined ? undefined : parseInteger('workers', settings.workers, 1);
  if (settings.batch !== undefined) parseBatch(settings.batch);
  if (settings.retries !== undefined) parseInteger('retries', settings.retries, 0);
  if (settings.bail !== undefined) parseInteger('bail', settings.bail, 0);
  if (settings.standby !== undefined) parseStandby(settings.standby, workers);
  return settings;
}

// The options of a queue: the coordinator's, except where the first worker of the queue gave its own. No more workers
// stand by than the queue has, which the coordinator's number may exceed in a queue with fewer workers.
export function queueOptions(defaults: QueueOptions, settings: QueueSettings): QueueOptions {
  const number = <T extends number | undefined>(name: 'retries' | 'bail' | 'standby', value: T) =>
    settings[name] === undefined ? value : parseInteger(name, settings[name], 0);
  const workers = settings.workers === undefined ? defaults.workers : parseInteger('workers', settings.workers, 1);
  const [bail, standby] = [number('bail', defaults.bail), number('standby', defaults.standby)];
  return {
    batching: settings.batch === undefined ? defaults.batching : parseBatch(settings.batch),
    retries: number('retries', defaults.retries),
    ...(workers === undefined ? {} : { workers }),
    ...(bail === undefined ? {} : { bail }),
    ...(standby === undefined ? {} : { standby: workers === undefined ? standby : Math.min(standby, workers) }),
  };
}

// Why a worker cannot work in a queue whose first worker gave other settings than it does, if it did.
export function disagreement(queue: string, mine: QueueSettings, first: QueueSettings): string | undefined {
  const name = SETTINGS.find((setting) => mine[setting] !== first[setting]);
  if (name === undefined) return undefined;
  const here = mine[name] === undefined ? `does not set the ${name} input` : `sets the ${name} input to ${mine[name]}`;
  const there = first[name] === undefined ? 'did not set it' : `set it to ${first[name]}`;
  return `This worker ${here}, but the first worker of the ${queue} queue ${there}; give every worker of a queue the same workers, batch, retries, bail and standby inputs.`;
}

function batch(batching: Batching): string {
  if (batching.kind === 'fixed') return String(batching.size);
  return `${batching.kind}:${batching.max}${batching.seconds === undefined ? '' : `:${batching.seconds}s`}`;
}

// Describes the options of a queue, for the log and the queue's summary.
export function describeOptions(options: QueueOptions): string {
  return [
    ...(options.workers === undefined ? [] : [`${options.workers} worker(s)`]),
    `batch ${batch(options.batching)}`,
    `retries ${options.retries}`,
    `bail ${options.bail ?? 0}`,
    `standby ${options.standby ?? 0}`,
  ].join(', ');
}
