import { captureTasks, listTasks } from '../commands.js';
import type { Queue } from '../queue.js';
import { startContainer, stopContainer } from '../stores/container.js';
import { IN_PROCESS, parseStore } from '../stores/index.js';
import { runCommand } from '../runners.js';
import { renderText } from '../summary.js';
import { work } from '../worker.js';
import { UsageError, type Command } from './command.js';
import { describeBatch, integer, option, plural } from './options.js';
import { processEnv } from '../processes.js';
import { resolveSettings, WORKFLOW_HELP, WORKFLOW_OPTIONS } from './workflow.js';

export const run: Command = {
  summary: 'Run the tests on local workers from a queue in a local store.',
  usage: `Usage: bored-ci run [options]

Runs the tests as the workflow would, on local workers that take batches from a queue in a store that runs in Docker.
The settings come from the options, else from the coordinator and worker in the workflow.

Options:
  --run <command>     The run command (default the worker's run input).
${WORKFLOW_HELP}  --retries <n>       How many times to retry a failed task (default the coordinator's, else 0).
  --bail <n>          How many tasks may fail before workers stop taking tasks (default the coordinator's, else 0 for none).
  --store <store>     The store, such as valkey, valkey:8.1, valkey=<image> or memory (default the coordinator's, else valkey).
  --verbose           Print the output of every batch, not only of those that fail.
`,
  options: {
    ...WORKFLOW_OPTIONS,
    run: { type: 'string' },
    retries: { type: 'string' },
    bail: { type: 'string' },
    store: { type: 'string' },
    verbose: { type: 'boolean', default: false },
  },
  async run(values, context) {
    const { name, settings, list, custom, workers, processes, batching } = await resolveSettings(values, context.cwd);
    const command = (values.run as string | undefined) ?? settings?.inputs.run;
    if (command === undefined) {
      throw new UsageError(
        settings
          ? `The ${name} worker in ${settings.path} has no run input; pass --run with the run command.`
          : `Found no ${name} worker in .github/workflows; pass --run with the run command.`,
      );
    }
    const retries = integer('retries', (values.retries as string | undefined) ?? settings?.inputs.retries ?? '0', 0);
    const bail = integer('bail', (values.bail as string | undefined) ?? settings?.inputs.bail ?? '0', 0);
    const store = option(() => parseStore((values.store as string | undefined) ?? settings?.inputs.store ?? 'valkey'));
    const tasks = await listTasks(list, context.cwd);
    if (tasks.length === 0) {
      context.out(`Listed 0 tasks with ${list}.\n`);
      return 0;
    }
    context.out(
      `Running ${plural(tasks.length, 'task')} on ${plural(workers, 'worker')}${processes > 1 ? ` in ${processes} processes each` : ''} with batch ${describeBatch(batching)} and ${plural(retries, 'retry', 'retries')}.\n`,
    );
    // A store without an image keeps the queue in this process, and needs no container.
    const container = store.image === undefined ? undefined : await startContainer(store.image, store.kind.port!);
    const stop = async () => {
      if (container) await stopContainer(container);
    };
    const queues: Queue[] = [];
    const interrupted = () => void stop().finally(() => process.exit(130));
    process.once('SIGINT', interrupted);
    try {
      const connect = async () => {
        const queue = await store.kind.connect(container ?? IN_PROCESS, name, 30_000);
        queues.push(queue);
        return queue;
      };
      const coordinator = await connect();
      await coordinator.fill(tasks, { batching, retries, workers, bail });
      const env = { ...context.env } as NodeJS.ProcessEnv;
      await Promise.all(
        Array.from({ length: workers }, async (_, index) => {
          const runner = `worker ${index + 1}`;
          await work(await connect(), {
            info: {
              job: 'local',
              runner,
              reproduction: { run: runCommand(command, custom) },
              ...(processes > 1 && { processes }),
            },
            heartbeatSeconds: 60,
            heartbeatIntervalMs: 10_000,
            pollMs: 200,
            log: () => {},
            run: async (batch, process) => {
              const { passed, output } = await captureTasks(runCommand(command, custom), batch, {
                cwd: context.cwd,
                env: processEnv(env, process, processes),
              });
              context.out(`[${runner}] ${passed ? 'passed' : 'failed'}: ${batch.join(' ')}\n`);
              if (!passed || values.verbose)
                context.out(output.endsWith('\n') || output === '' ? output : `${output}\n`);
              return { failed: passed ? [] : batch };
            },
          });
        }),
      );
      const summary = await coordinator.summary();
      context.out(renderText(summary, tasks.length));
      const { total, completed, stopped } = await coordinator.progress();
      if (stopped !== undefined) {
        context.out(`Stopped after ${stopped} task(s) failed, so ${total - completed} task(s) did not run.\n`);
      }
      return Object.values(summary.results).includes('failed') ? 1 : 0;
    } finally {
      process.removeListener('SIGINT', interrupted);
      queues.forEach((queue) => queue.close());
      await stop();
    }
  },
};
