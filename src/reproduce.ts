// How a developer runs a failed batch again: alone, and after everything that its process ran before it, in order, since
// a test may fail only after another that ran before it in the same process, or only in the order of a seed.

// How a worker's tasks run again: its run command, followed by the tasks and given them in BORED_CI_TASKS, and, for a runner whose adapter orders tests
// at random, the runner's reproduce command, with the tasks in place of {tasks} and the seed in place of {seed}. A
// worker whose serve command names no runner has neither.
export interface Reproduction {
  run?: string;
  reproduce?: string;
}

// A batch that a process of a worker ran: its tasks, those that failed, and the seed that ordered them, if any.
export interface BatchRun {
  process: number;
  tasks: string[];
  failed: string[];
  seed?: number;
}

// Characters that need no quotes in bash or zsh, in which the brackets of an RSpec example id would be a pattern.
const PLAIN = /^[\w./:@%+=,-]+$/;

function quote(task: string): string {
  return PLAIN.test(task) ? task : `'${task.replaceAll("'", `'\\''`)}'`;
}

// The command that runs tasks again with a seed, if the worker has one.
export function command(how: Reproduction, tasks: string[], seed?: number): string | undefined {
  const list = tasks.map(quote).join(' ');
  if (seed !== undefined && how.reproduce !== undefined) {
    return how.reproduce.replaceAll('{tasks}', list).replaceAll('{seed}', String(seed));
  }
  if (how.run === undefined) return undefined;
  if (!how.run.includes('BORED_CI_TASKS')) return `${how.run} ${list}`;
  // A run command that reads the tasks from BORED_CI_TASKS gets them there too, as the worker passes them.
  const script = `export BORED_CI_TASKS="$(printf "%s\\n" "$@")"; ${how.run} "$@"`;
  return `bash -eo pipefail -c ${quote(script)} bored-ci ${list}`;
}

// The lines that run the batch at an index of a worker's batches again, alone and after everything that its process ran
// before it, each after a comment that says which, as in a shell script. A worker without a command lists the tasks.
export function reproduce(how: Reproduction, batches: BatchRun[], index: number): string[] {
  const batch = batches[index]!;
  const before = batches.slice(0, index).filter(({ process }) => process === batch.process);
  const sequence = [...before.flatMap(({ tasks }) => tasks), ...batch.tasks];
  // The seed is in a reproduce command, and else the comment says it.
  const seeded = batch.seed === undefined || how.reproduce !== undefined ? '' : `, with seed ${batch.seed}`;
  const run = (tasks: string[], what: string): string[] => {
    const line = command(how, tasks, batch.seed);
    return line === undefined
      ? [`# ${what}, the tasks in order${seeded}:`, tasks.join(' ')]
      : [`# ${what}${seeded}:`, line];
  };
  const lines = run(batch.tasks, 'The batch');
  if (before.length > 0) lines.push(...run(sequence, 'Everything that its process ran up to it'));
  return lines;
}

// For each batch of a worker in which tasks failed, the process that ran it and the lines that run it again.
export function reproductions(how: Reproduction, batches: BatchRun[]): { process: number; lines: string[] }[] {
  return batches.flatMap((batch, index) =>
    batch.failed.length === 0 ? [] : [{ process: batch.process, lines: reproduce(how, batches, index) }],
  );
}
