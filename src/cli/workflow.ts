import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { parseCustomRunner, parseName } from '../inputs.js';
import { listCommand, type Runner } from '../runners.js';
import type { Batching } from '../queue.js';
import { UsageError, type Values } from './command.js';
import { batch, git, integer, option } from './options.js';

// The coordinator and worker settings in a workflow, for commands that run or plan what the workflow would.
export interface Settings {
  path: string;
  // The coordinator's inputs and the worker's run input, without those that use expressions.
  inputs: Record<string, string>;
  // The number of worker jobs, from the coordinator's workers input or the worker job's matrix.
  workers?: number;
  // In how many processes each worker runs batches, from the worker's processes input when it is a number.
  processes?: number;
}

const WORKFLOWS = '.github/workflows';

type Step = { uses?: unknown; with?: Record<string, unknown> };
type Job = { steps?: Step[]; strategy?: { matrix?: unknown } };

function uses(step: Step, action: 'coordinator' | 'worker'): boolean {
  return (
    typeof step.uses === 'string' && (step.uses.startsWith(`dblock/bored-ci/${action}@`) || step.uses === `./${action}`)
  );
}

function inputs(step: Step): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [key, value] of Object.entries(step.with ?? {})) {
    // Trimmed as the actions read their inputs, so a block scalar loses its final newline.
    const text = String(value).trim();
    if (value !== null && !text.includes('${{')) found[key] = text;
  }
  return found;
}

// The number of jobs in a matrix with one list of values, such as worker: [1, 2, 3].
function matrixSize(matrix: unknown): number | undefined {
  if (typeof matrix !== 'object' || matrix === null) return undefined;
  const values = Object.values(matrix);
  return values.length === 1 && Array.isArray(values[0]) ? values[0].length : undefined;
}

function find(document: unknown, name: string): Omit<Settings, 'path'> | undefined {
  const jobs = Object.values((document as { jobs?: Record<string, Job> } | null)?.jobs ?? {});
  // A coordinator is found by its id input, or else its name, and its workers by their coordinator input, or else
  // their name.
  const id = (step: Step, input: 'id' | 'coordinator') =>
    (inputs(step)[input] ?? inputs(step).name ?? 'bored-ci') === name;
  const steps = (job: Job) => (Array.isArray(job.steps) ? job.steps : []);
  const coordinator = jobs.flatMap(steps).find((step) => uses(step, 'coordinator') && id(step, 'id'));
  if (!coordinator) return undefined;
  const settings: Omit<Settings, 'path'> = { inputs: inputs(coordinator) };
  const mine = (step: Step) => uses(step, 'worker') && id(step, 'coordinator');
  const workerJob = jobs.find((job) => steps(job).some(mine));
  const worker = workerJob && steps(workerJob).find(mine);
  const given = worker ? inputs(worker) : {};
  if (given.run !== undefined) settings.inputs.run = given.run;
  // Workers that name their queue may give its batch and its number of workers in place of the coordinator's.
  if (given.batch !== undefined) settings.inputs.batch = given.batch;
  const count = given.workers ?? settings.inputs.workers;
  const workers = count === undefined ? undefined : Number(count);
  // A matrix of workers that name their queues holds the workers of every queue, as many for each unless the workers
  // say how many their queue has, as in an expression, which only the run knows.
  const queues = worker?.with?.queue === undefined ? 1 : Number(settings.inputs.queues ?? 1);
  const jobsInMatrix = worker?.with?.workers === undefined ? matrixSize(workerJob?.strategy?.matrix) : undefined;
  const each =
    jobsInMatrix !== undefined && Number.isInteger(jobsInMatrix / queues) ? jobsInMatrix / queues : undefined;
  settings.workers = Number.isInteger(workers) ? workers : each;
  if (/^[1-9]\d*$/.test(given.processes ?? '')) settings.processes = Number(given.processes);
  delete settings.inputs.workers;
  return settings;
}

// Reads the settings of the coordinator with the given name from a workflow, or else from the only workflow in
// .github/workflows that has one, or returns undefined when none has.
export async function readSettings(
  cwd: string,
  workflow: string | undefined,
  name: string,
): Promise<Settings | undefined> {
  const paths = workflow
    ? [resolve(cwd, workflow)]
    : await readdir(join(cwd, WORKFLOWS)).then(
        (files) =>
          files
            .filter((file) => /\.ya?ml$/.test(file))
            .sort()
            .map((file) => join(cwd, WORKFLOWS, file)),
        () => [],
      );
  const found: Settings[] = [];
  for (const path of paths) {
    let document: unknown;
    try {
      document = parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (workflow) throw new UsageError(`Could not read ${workflow}: ${(error as Error).message}`);
      continue;
    }
    const settings = find(document, name);
    if (settings) found.push({ path: relative(cwd, path), ...settings });
  }
  if (workflow && found.length === 0) throw new UsageError(`${workflow} has no ${name} coordinator.`);
  if (found.length > 1) {
    throw new UsageError(
      `Found the ${name} coordinator in ${found.map(({ path }) => path).join(' and ')}; pass --workflow with one of them.`,
    );
  }
  return found[0];
}

// The options that commands which run or plan what the workflow would share, with their help.
export const WORKFLOW_OPTIONS = {
  list: { type: 'string' },
  runner: { type: 'string' },
  workers: { type: 'string' },
  processes: { type: 'string' },
  batch: { type: 'string' },
  workflow: { type: 'string' },
  name: { type: 'string', default: 'bored-ci' },
} as const;

export const WORKFLOW_HELP = `  --list <command>    The list command (default the coordinator's list input).
  --runner <path>     The file of a custom runner (default the coordinator's runner input).
  --workers <n>       The number of worker jobs (default the workflow's, else 3).
  --processes <n>     In how many processes each worker runs batches (default the worker's, else 1).
  --batch <batch>     The batch input, such as auto:20 or 5 (default the coordinator's, else auto).
  --workflow <path>   The workflow to read (default the one in .github/workflows with the coordinator).
  --name <name>       The coordinator's id input, or else its name input (default bored-ci).
`;

export interface Resolved {
  name: string;
  settings?: Settings;
  list: string;
  // The custom runner that the runner option or the coordinator's runner input names.
  custom?: Runner;
  workers: number;
  processes: number;
  batching: Batching;
}

// The root of the repository that a directory is in, where the actions run, or else the directory.
export async function repositoryRoot(cwd: string): Promise<string> {
  return (await git(cwd, 'rev-parse', '--show-toplevel')) ?? cwd;
}

// Reads the custom runner that a path names, looked for from the directory and then from the root of the repository.
export async function customRunnerIn(path: string, cwd: string): Promise<Runner | undefined> {
  const root = await repositoryRoot(cwd);
  return option(() => parseCustomRunner(path, cwd, root));
}

// Resolves the list command, number of workers and batching from the options, else the workflow, else the defaults.
export async function resolveSettings(values: Values, cwd: string): Promise<Resolved> {
  const name = option(() => parseName(values.name as string));
  const settings = await readSettings(cwd, values.workflow as string | undefined, name);
  const list = (values.list as string | undefined) ?? settings?.inputs.list;
  if (list === undefined) {
    throw new UsageError(
      settings
        ? `The ${name} coordinator in ${settings.path} has no list input; pass --list with the list command.`
        : `Found no ${name} coordinator in .github/workflows; pass --list with the list command.`,
    );
  }
  const workers =
    values.workers === undefined ? (settings?.workers ?? 3) : integer('workers', values.workers as string, 1);
  const processes =
    values.processes === undefined ? (settings?.processes ?? 1) : integer('processes', values.processes as string, 1);
  const batching = batch((values.batch as string | undefined) ?? settings?.inputs.batch ?? 'auto');
  const custom = await customRunnerIn((values.runner as string | undefined) ?? settings?.inputs.runner ?? '', cwd);
  return {
    name,
    settings,
    list: await listCommand(list, cwd, custom).catch((error: unknown) =>
      option(() => {
        throw error;
      }),
    ),
    ...(custom ? { custom } : {}),
    workers,
    processes,
    batching,
  };
}
