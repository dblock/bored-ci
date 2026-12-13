import { listTasks } from '../commands.js';
import { plan } from '../plan.js';
import type { Command } from './command.js';
import { describeBatch, plural } from './options.js';
import { resolveSettings, WORKFLOW_HELP, WORKFLOW_OPTIONS } from './workflow.js';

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
${WORKFLOW_HELP}  --tasks             Print only the tasks, one per line.
`,
  options: { ...WORKFLOW_OPTIONS, tasks: { type: 'boolean', default: false } },
  pipes: (values) => values.tasks === true,
  async run(values, context) {
    const { settings, list: command, workers, processes, batching } = await resolveSettings(values, context.cwd);
    const tasks = await listTasks(command, context.cwd);
    if (values.tasks) {
      context.out(tasks.map((task) => `${task}\n`).join(''));
      return 0;
    }
    const source = values.list === undefined ? ` from ${settings!.path}` : '';
    context.out(`Listed ${plural(tasks.length, 'task')} with ${command}${source}.\n`);
    if (tasks.length === 0) return 0;
    const { batches, tasks: counts } = plan(tasks.length, workers, batching, processes);
    context.out(
      `${plural(workers, 'worker')}${processes > 1 ? ` in ${processes} processes each` : ''} with batch ${describeBatch(batching)} would take ${plural(batches.length, 'batch', 'batches')} of ${describeSizes(batches.map(({ size }) => size))} tasks, in that order.\n` +
        `Each worker would run ${counts.join(', ')} tasks, if every task took as long.\n`,
    );
    return 0;
  },
};
