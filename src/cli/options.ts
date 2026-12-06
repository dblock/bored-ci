import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { UsageError } from './command.js';
import { message } from '../client.js';
import { parseBatch, parseInteger } from '../inputs.js';
import type { Batching } from '../queue.js';

const exec = promisify(execFile);

// Parses an option with the parser of the action input of the same name, naming the option in its error.
export function option<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new UsageError(message(error).replace(/^Input (\w+)/, '--$1'));
  }
}

export function integer(name: string, value: string, min: number): number {
  return option(() => parseInteger(name, value, min));
}

export function batch(value: string): Batching {
  return option(() => parseBatch(value));
}

// Counts a noun, such as 1 task or 2 tasks.
export function plural(count: number, noun: string, nouns = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : nouns}`;
}

// Describes batching as the batch input would, such as auto (up to 10), time (up to 10 and 120s) or 5.
export function describeBatch(batching: Batching): string {
  if (batching.kind === 'fixed') return String(batching.size);
  return `${batching.kind} (up to ${batching.max}${batching.seconds === undefined ? '' : ` and ${batching.seconds}s`})`;
}

// Runs git in a directory, returning its output, or undefined when it fails, such as outside a repository.
export async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    const output = (await exec('git', args, { cwd })).stdout.trim();
    return output === '' ? undefined : output;
  } catch {
    return undefined;
  }
}
