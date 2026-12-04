import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { UsageError } from './command.js';

// The coordinator and worker settings in a workflow, for commands that run or plan what the workflow would.
export interface Settings {
  path: string;
  // The coordinator's inputs and the worker's run input, without those that use expressions.
  inputs: Record<string, string>;
  // The number of worker jobs, from the coordinator's workers input or the worker job's matrix.
  workers?: number;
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
    const text = String(value);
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
  const named = (step: Step) => (inputs(step).name ?? 'bored-ci') === name;
  const steps = (job: Job) => (Array.isArray(job.steps) ? job.steps : []);
  const coordinator = jobs.flatMap(steps).find((step) => uses(step, 'coordinator') && named(step));
  if (!coordinator) return undefined;
  const settings: Omit<Settings, 'path'> = { inputs: inputs(coordinator) };
  const workerJob = jobs.find((job) => steps(job).some((step) => uses(step, 'worker') && named(step)));
  const worker = workerJob && steps(workerJob).find((step) => uses(step, 'worker') && named(step));
  if (worker?.with?.run !== undefined && inputs(worker).run !== undefined) settings.inputs.run = inputs(worker).run!;
  const workers = settings.inputs.workers === undefined ? undefined : Number(settings.inputs.workers);
  settings.workers = Number.isInteger(workers) ? workers : matrixSize(workerJob?.strategy?.matrix);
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
