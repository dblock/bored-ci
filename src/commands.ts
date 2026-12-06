import { spawn, type SpawnOptions } from 'node:child_process';
import { eachLine } from './processes.js';

// Runs the list command with bash, in a directory and with arguments, as "$@", if given, and returns the tasks it prints, one per line, without
// blank lines.
export async function listTasks(command: string, cwd?: string, args: string[] = []): Promise<string[]> {
  const child = spawn('bash', ['-eo', 'pipefail', '-c', command, 'bored-ci', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  const code = await exit(child);
  if (code !== 0) throw new Error(`The list command exited with ${code}.`);
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// Runs the run command with bash, passing the tasks as arguments after the command and, one per line, in
// BORED_CI_TASKS, in an environment if given. Returns whether it succeeded. What it prints goes where the worker's own
// output goes, or else line by line to the output function, for a worker that runs several at once and marks whose
// each line is; it then reads nothing, as it would otherwise share the worker's standard input with the others.
export async function runTasks(
  command: string,
  tasks: string[],
  options: { env?: NodeJS.ProcessEnv; output?: (line: string) => void } = {},
): Promise<boolean> {
  const { env, output } = options;
  if (!output) return (await exit(spawnRun(command, tasks, { env, stdio: 'inherit' }))) === 0;
  const child = spawnRun(command, tasks, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const [code] = await Promise.all([exit(child), eachLine([child.stdout, child.stderr], output)]);
  return code === 0;
}

export interface RunOutput {
  passed: boolean;
  // What the command printed to standard output and standard error, interleaved.
  output: string;
}

// Runs the run command as runTasks does, in a directory and environment, capturing what it prints.
export async function captureTasks(
  command: string,
  tasks: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<RunOutput> {
  const child = spawnRun(command, tasks, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream!.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  return { passed: (await exit(child)) === 0, output };
}

function spawnRun(command: string, tasks: string[], options: SpawnOptions) {
  return spawn('bash', ['-eo', 'pipefail', '-c', `${command} "$@"`, 'bored-ci', ...tasks], {
    ...options,
    env: { ...(options.env ?? process.env), BORED_CI_TASKS: tasks.join('\n') },
  });
}

// The exit status of a process that closed: its code, or 128 when a signal ended it.
export function exitStatus(code: number | null, signal: NodeJS.Signals | null): number {
  return code ?? (signal ? 128 : 1);
}

function exit(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(exitStatus(code, signal)));
  });
}
