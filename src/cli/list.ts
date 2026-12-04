import { listTasks } from '../commands.js';
import { parseName } from '../inputs.js';
import { plan } from '../plan.js';
import { UsageError, type Command } from './command.js';
import { batch, describeBatch, integer, option } from './options.js';
import { readSettings } from './workflow.js';

function plural(count: number, noun: string, nouns = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : nouns}`;
}

// Describes batch sizes in order, collapsing repeated sizes, such as 3 ×2, 2, 1 ×4.
export function describeSizes(sizes: number[]): string {
  const runs: { size: number; count: number }[] = [];
  for (const size of sizes) {
    const last = runs.at(-1);
    if (last?.size === size) last.count += 1;
    else runs.push({ size, count: 1 });
  }
  return runs.map(({ size, count }) => (count === 1 ? String(size) : `${size} ×${count}`)).join(', ');
}

export const list: Command = {
  summary: 'List the tasks and estimate how workers would take them.',
  usage: `Usage: bored-ci list [options]

Runs the list command and estimates the batches that workers would take, as if every task took as long. The list
command, batch and number of workers come from the options, else from the coordinator in the workflow.

Options:
  --list <command>    The list command (default the coordinator's list input).
  --workers <n>       The number of worker jobs (default the workflow's, else 3).
  --batch <batch>     The batch input, such as auto:20 or 5 (default the coordinator's, else auto).
  --workflow <path>   The workflow to read (default the one in .github/workflows with the coordinator).
  --name <name>       The coordinator's name input (default bored-ci).
  --tasks             Print only the tasks, one per line.
`,
  options: {
    list: { type: 'string' },
    workers: { type: 'string' },
    batch: { type: 'string' },
    workflow: { type: 'string' },
    name: { type: 'string', default: 'bored-ci' },
    tasks: { type: 'boolean', default: false },
  },
  async run(values, context) {
    const name = option(() => parseName(values.name as string));
    const settings = await readSettings(context.cwd, values.workflow as string | undefined, name);
    const command = (values.list as string | undefined) ?? settings?.inputs.list;
    if (command === undefined) {
      throw new UsageError(
        settings
          ? `The ${name} coordinator in ${settings.path} has no list input; pass --list with the list command.`
          : `Found no ${name} coordinator in .github/workflows; pass --list with the list command.`,
      );
    }
    const workers =
      values.workers === undefined ? (settings?.workers ?? 3) : integer('workers', values.workers as string, 1);
    const batching = batch((values.batch as string | undefined) ?? settings?.inputs.batch ?? 'auto');
    const tasks = await listTasks(command, context.cwd);
    if (values.tasks) {
      context.out(tasks.map((task) => `${task}\n`).join(''));
      return 0;
    }
    const source = values.list === undefined ? ` from ${settings!.path}` : '';
    context.out(`Listed ${plural(tasks.length, 'task')} with ${command}${source}.\n`);
    if (tasks.length === 0) return 0;
    const { batches, tasks: counts } = plan(tasks.length, workers, batching);
    context.out(
      `${plural(workers, 'worker')} with batch ${describeBatch(batching)} would take ${plural(batches.length, 'batch', 'batches')} of ${describeSizes(batches.map(({ size }) => size))} tasks, in that order.\n` +
        `Each worker would run ${counts.join(', ')} tasks, if every task took as long.\n`,
    );
    return 0;
  },
};
