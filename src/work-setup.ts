import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, parse, resolve } from 'node:path';
import { message } from './client.js';
import { captureStep } from './commands.js';

// What `bored-ci work` keeps on the machine and the commands that it runs around the work: where its directories live, the
// ones that it may delete, the placeholders of the commands, the ports that it reserves and how a step is run and limited.

// The file that every directory that the command makes carries. The command deletes only directories that have it.
export const MARKER = '.bored-ci-work';

// Where the command keeps its directories when --root is not given: the cache directory of the user.
export function defaultRoot(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, 'bored-ci', 'work');
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'bored-ci', 'work');
  return join(home, '.cache', 'bored-ci', 'work');
}

// The root as an absolute path, or the reason that it is refused: a directory that the command must never fill and clean.
export function checkRoot(root: string, home: string, cwd: string): string {
  const absolute = resolve(cwd, root);
  const same = (other: string) => absolute === resolve(other);
  if (absolute === parse(absolute).root) {
    throw new Error(
      `The root ${absolute} is the root of the file system, which is refused; pick a directory of its own.`,
    );
  }
  if (same(home)) {
    throw new Error(`The root ${absolute} is your home directory, which is refused; pick a directory of its own.`);
  }
  if (same(cwd)) {
    throw new Error(`The root ${absolute} is the current directory, which is refused; pick a directory of its own.`);
  }
  return absolute;
}

// Makes a directory, and the ones above it that are missing, and marks the directory as the command's own.
export async function makeDirectory(dir: string): Promise<void> {
  const fresh = !existsSync(dir);
  await mkdir(dir, { recursive: true });
  if (fresh)
    await writeFile(join(dir, MARKER), 'Made by bored-ci work, which deletes only directories that have this file.\n');
}

// Deletes a directory only if the command made it. Returns whether it did.
export async function removeMade(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, MARKER))) return false;
  await rm(dir, { recursive: true, force: true });
  return true;
}

// The values that the placeholders of the commands stand for.
export type Values = Record<string, string>;

// The names that a placeholder may have, besides port.<name>.
export const PLACEHOLDERS = ['dir', 'sha', 'repository', 'index', 'root', 'home'];

// Replaces each {name} in a template with its value, once, so that a value is never read for placeholders again. A name
// that has no value is an error. A name that follows a dollar sign is the shell's, such as ${HOME}, and stays. With quote,
// the values are made safe to put in a command.
export function substitute(template: string, values: Values, flag: string, quote = true): string {
  return template.replace(/(\$?)\{([A-Za-z][A-Za-z0-9_.-]*)\}/g, (all, dollar: string, name: string) => {
    if (dollar !== '') return all;
    const value = Object.hasOwn(values, name) ? values[name]! : undefined;
    if (value === undefined) {
      const known = Object.keys(values)
        .map((key) => `{${key}}`)
        .join(', ');
      throw new Error(`The placeholder {${name}} in ${flag} is unknown here; use ${known}.`);
    }
    return quote ? shellQuote(value) : value;
  });
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

// The names of the ports, checked: words that make a variable, each once.
export function portNames(names: string[]): string[] {
  const seen = new Map<string, string>();
  for (const name of names) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
      throw new Error(`--port must be a name of letters, digits, - and _ that starts with a letter, not "${name}".`);
    }
    const variable = portVariable(name);
    if (seen.has(variable)) throw new Error(`--port ${name} and ${seen.get(variable)} would both be ${variable}.`);
    seen.set(variable, name);
  }
  return names;
}

export function portVariable(name: string): string {
  return `BORED_CI_PORT_${name.toUpperCase().replaceAll('-', '_')}`;
}

// A free TCP port of this machine: the one that the system gives a socket that asks for port 0, released at once. Between
// that and the use of the port by a service, another process may take it; nothing here can prevent that.
async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close((error) => (error ? fail(error) : done(port)));
    });
  });
}

// Ports for a worker, one for each name, that differ from those of the others, which are in taken.
export async function reservePorts(names: string[], taken: Set<number>): Promise<Record<string, number>> {
  const ports: Record<string, number> = {};
  for (const name of names) {
    let port = await freePort();
    for (let attempt = 0; taken.has(port) && attempt < 100; attempt++) port = await freePort();
    if (taken.has(port)) throw new Error('Found no free port that another worker does not have.');
    taken.add(port);
    ports[name] = port;
  }
  return ports;
}

export interface StepOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  // The seconds that it may take, after which its process group is stopped, or no limit.
  timeoutSeconds?: number;
  // Stops it early, as Ctrl-C does for the steps that it should end.
  signal?: AbortSignal;
}

export interface StepResult {
  ok: boolean;
  // What the step printed.
  output: string;
  // Why it did not succeed, as a sentence without the name of the step.
  problem?: string;
  interrupted?: boolean;
}

// Runs a command of the user's in a directory, with a time limit, and says how it ended. It never throws.
export async function runStep(command: string, options: StepOptions): Promise<StepResult> {
  const { cwd, env, timeoutSeconds, signal } = options;
  const timeout = timeoutSeconds === undefined ? undefined : AbortSignal.timeout(timeoutSeconds * 1000);
  const signals = [timeout, signal].filter((each) => each !== undefined);
  const both = signals.length === 0 ? undefined : AbortSignal.any(signals);
  try {
    const result = await captureStep(command, { cwd, env, signal: both });
    if (result.aborted && timeout?.aborted) {
      return {
        ok: false,
        output: result.output,
        problem: `did not finish in ${timeoutSeconds} seconds and was stopped`,
      };
    }
    if (result.aborted) return { ok: false, output: result.output, problem: 'was interrupted', interrupted: true };
    return result.passed
      ? { ok: true, output: result.output }
      : { ok: false, output: result.output, problem: 'exited with an error' };
  } catch (error) {
    return { ok: false, output: '', problem: `could not start: ${message(error).replace(/[.\s]+$/, '')}` };
  }
}
