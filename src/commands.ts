import { spawn } from 'node:child_process';

// Runs the list command with bash, in a directory if given, and returns the tasks it prints, one per line, without blank lines.
export async function listTasks(command: string, cwd?: string): Promise<string[]> {
  const child = spawn('bash', ['-eo', 'pipefail', '-c', command], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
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
// BORED_CI_TASKS. Returns whether it succeeded.
export async function runTasks(command: string, tasks: string[]): Promise<boolean> {
  const child = spawn('bash', ['-eo', 'pipefail', '-c', `${command} "$@"`, 'bored-ci', ...tasks], {
    stdio: 'inherit',
    env: { ...process.env, BORED_CI_TASKS: tasks.join('\n') },
  });
  return (await exit(child)) === 0;
}

function exit(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}
