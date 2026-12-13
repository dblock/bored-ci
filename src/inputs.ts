import type { Reproduction } from './reproduce.js';
import {
  adapterCommand,
  customRunner,
  lookup,
  runCommand as namedRunCommand,
  type Runner as TestRunner,
} from './runners.js';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Auth } from './endpoint.js';
import { AUTO_BATCH_MAX, type Batching } from './queue.js';

// What names a coordinator or a queue, and prefixes the keys of timings: characters that are valid in the keys of a
// store, in the names of artifacts and in cache keys, whose prefix a colon ends.
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

// Parses an integer input, with an error that names the input.
export function parseInteger(name: string, value: string, min: number): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed) || Number(trimmed) < min) {
    throw new Error(`Input ${name} must be a whole number of at least ${min}, not "${value}".`);
  }
  return Number(trimmed);
}

// Parses the standby input, how many workers stand by when the queue is empty, which is at most the number of workers
// when that is known.
export function parseStandby(value: string, workers: number | undefined): number {
  const standby = parseInteger('standby', value, 0);
  if (workers !== undefined && standby > workers) {
    throw new Error(`Input standby must be at most the number of workers, ${workers}, not "${value}".`);
  }
  return standby;
}

// Parses an optional integer input, which is undefined when empty.
export function parseOptionalInteger(name: string, value: string, min: number): number | undefined {
  return value.trim() === '' ? undefined : parseInteger(name, value, min);
}

// Parses the processes input, in how many processes a worker runs batches at once: one when empty, a number, or auto
// for one fewer than the cores of the runner, which leaves one for the worker and whatever the tests start, and at
// least one.
export function parseProcesses(value: string, cores = availableParallelism()): number {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '') return 1;
  if (trimmed === 'auto') return Math.max(cores - 1, 1);
  if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) {
    throw new Error(`Input processes must be auto or a whole number of at least 1, not "${value}".`);
  }
  return Number(trimmed);
}

// Parses the batch input: auto for batches that shrink as the queue empties and stop early when their tasks are slow,
// time for batches that shrink by the estimated time of their tasks, either followed by :<max> to change the largest of
// them and by :<seconds>s to limit their estimated time, or a number for batches of that size.
export function parseBatch(value: string): Batching {
  const trimmed = value.trim();
  const shrinking = /^(auto|time)(?::(\d+))?(?::(\d+)s)?$/.exec(trimmed);
  if (shrinking) {
    const max = shrinking[2] === undefined ? AUTO_BATCH_MAX : Number(shrinking[2]);
    const seconds = shrinking[3] === undefined ? undefined : Number(shrinking[3]);
    if (max >= 1 && (seconds === undefined || seconds >= 1)) {
      return { kind: shrinking[1] as 'auto' | 'time', max, ...(seconds === undefined ? {} : { seconds }) };
    }
  } else if (/^\d+$/.test(trimmed) && Number(trimmed) >= 1) {
    return { kind: 'fixed', size: Number(trimmed) };
  }
  throw new Error(
    `Input batch must be auto or time, either followed by the largest batch, such as auto:20, by the most seconds of a batch, such as auto:120s, or by both, such as auto:20:120s, or a whole number of at least 1, not "${value}".`,
  );
}

export const TIMINGS_PREFIX = 'bored-ci-timings';

// Parses the prefix of the file and cache keys that hold the timings of earlier runs: true, or empty, for the default
// prefix, false to turn timings off, or another prefix. Like names, prefixes cannot hold a colon, which ends the
// prefix of a cache key.
export function parseTimings(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'true') return TIMINGS_PREFIX;
  if (trimmed.toLowerCase() === 'false') return undefined;
  if (!NAME.test(trimmed)) {
    throw new Error(
      `Input timings must be true, false, or a prefix that starts with a letter or digit and contain only letters, digits, ".", "_" and "-", not "${value}".`,
    );
  }
  return trimmed;
}

export type Runner = { kind: 'run' | 'serve'; command: string };

// Parses the worker's run and serve inputs, exactly one of which must be set: run starts a command for each batch, and
// serve starts one once that speaks the serve protocol. A run input that is the id of a test runner runs its usual
// command. A serve input that names a test runner with an adapter, with or without arguments for it, runs that adapter.
// The test runners include a custom one.
export function parseRunner(run: string, serve: string, custom?: TestRunner): Runner {
  const [runCommand, serveCommand] = [run.trim(), serve.trim()];
  if ((runCommand === '') === (serveCommand === '')) {
    throw new Error('Set exactly one of the run and serve inputs, not both or neither.');
  }
  if (runCommand !== '') return { kind: 'run', command: namedRunCommand(runCommand, custom) };
  const [, name = '', args = ''] = /^(\S+)(\s.*)?$/s.exec(serveCommand) ?? [];
  const adapter = adapterCommand(name, custom);
  return { kind: 'serve', command: adapter ? `${adapter}${args}` : serveCommand };
}

// How a worker's batches run again: with the command of its run input, or else with the run command and the reproduce
// command of the runner that its serve input names, if any.
export function parseReproduction(run: string, serve: string, custom?: TestRunner): Reproduction {
  if (run.trim() !== '') return { run: namedRunCommand(run.trim(), custom) };
  const named = lookup(/^\S*/.exec(serve.trim())![0], custom);
  if (named === undefined) return {};
  return { run: named.run, ...(named.reproduce !== undefined && { reproduce: named.reproduce }) };
}

export type Role = 'coordinator' | 'worker';

// Which of the two actions the action at the root of the repository runs, from its inputs: the coordinator when list is
// set, and a worker when run or serve is.
export function parseRole(list: string, run: string, serve: string): Role {
  const coordinator = list.trim() !== '';
  const worker = run.trim() !== '' || serve.trim() !== '';
  if (coordinator === worker) {
    throw new Error(
      `Set the list input for a coordinator, or the run or serve input for a worker${coordinator ? ', not both' : ''}.`,
    );
  }
  return coordinator ? 'coordinator' : 'worker';
}

// The directory of the adapters that come with the worker, worker/adapters, from the URL of the bundle that runs: next
// to the dist directory of the worker action, and in worker next to the dist directory of the action at the root of the
// repository.
export function adaptersDirectory(bundle: string): string {
  const beside = fileURLToPath(new URL('../adapters', bundle));
  return existsSync(beside) ? beside : fileURLToPath(new URL('../worker/adapters', bundle));
}

// How workers prove that they belong to the run before they reach the queue: one of the ways that the endpoint names,
// or auto, which takes the strongest that the run has.
export type AuthInput = Auth | 'auto';

const AUTH_INPUTS: AuthInput[] = ['auto', 'oidc', 'key', 'none'];

// Parses how workers prove that they belong to the run before they reach the queue.
export function parseAuth(value: string): AuthInput {
  const trimmed = value.trim();
  if (!(AUTH_INPUTS as string[]).includes(trimmed)) {
    throw new Error(`Input auth must be auto, oidc, key or none, not "${value}".`);
  }
  return trimmed as AuthInput;
}

// Parses whether the queue's traffic is encrypted. An empty input is true, which is the default.
export function parseEncrypt(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  throw new Error(`Input encrypt must be true or false, not "${value}".`);
}

// Parses a key prefix, which also names artifacts, so it is limited to characters valid in both: the name input, or
// another input that names a coordinator or a queue.
export function parseName(value: string, input = 'name'): string {
  const trimmed = value.trim();
  if (!NAME.test(trimmed)) {
    throw new Error(
      `Input ${input} must start with a letter or digit and contain only letters, digits, ".", "_" and "-", not "${value}".`,
    );
  }
  return trimmed;
}

// Parses an input that names a coordinator or a queue when it is set.
export function parseOptionalName(value: string, input: string): string | undefined {
  return value.trim() === '' ? undefined : parseName(value, input);
}

// Reads the runner input of both actions, which names the file of a custom runner, when it is set.
export function parseCustomRunner(path: string, cwd: string, root = cwd): TestRunner | undefined {
  return path.trim() === '' ? undefined : customRunner(path.trim(), cwd, root);
}
