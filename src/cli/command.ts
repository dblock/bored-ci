import type { ParseArgsConfig } from 'node:util';

export interface Output {
  out(text: string): void;
  err(text: string): void;
}

// What a command reads and writes besides its arguments, so that tests can run it in a directory of their own.
export interface Context extends Output {
  version: string;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
}

// An error in how a command was called, reported with the command's usage.
export class UsageError extends Error {}

export type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

export interface Command {
  summary: string;
  usage: string;
  options: NonNullable<ParseArgsConfig['options']>;
  run(values: Values, context: Context): Promise<number>;
}
