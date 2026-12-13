import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { UsageError, type Command, type Context } from './command.js';
import {
  customRunner,
  detectRunners,
  findCustomRunner,
  findRunner,
  runnerIds,
  workflow,
  type Runner,
} from '../runners.js';
import { customRunnerIn, repositoryRoot } from './workflow.js';
import { batch, describeBatch, git, integer, option } from './options.js';

export const WORKFLOW = '.github/workflows/bored-ci.yml';

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

// The branch that pushes run the workflow on: the remote's default branch, else the current one, else main.
async function defaultBranch(cwd: string): Promise<string> {
  const remote = await git(cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
  return remote?.replace(/^origin\//, '') ?? (await git(cwd, 'branch', '--show-current')) ?? 'main';
}

async function chooseRunner(
  id: string | undefined,
  context: Context,
): Promise<{ runner: Runner; reason: string; qualified: boolean; custom?: string }> {
  // The file of a custom runner, when there is one, which the workflow's runner inputs then take.
  if (id !== undefined && findCustomRunner(id, context.cwd, await repositoryRoot(context.cwd)).file !== undefined) {
    const runner = (await customRunnerIn(id, context.cwd))!;
    return { runner, reason: `Using ${runner.name} from ${id}.`, qualified: false, custom: id };
  }
  const detected = await detectRunners(context.cwd);
  const [only] = detected;
  if (id !== undefined) {
    const runner = option(() => {
      // A name with a directory or an extension can only be a file.
      if (/[/.]/.test(id)) customRunner(id, context.cwd);
      return findRunner(id);
    });
    // The coordinator detects the runner as here, so list: files works only when it finds this runner alone.
    return { runner, reason: `Using ${runner.name}.`, qualified: detected.length !== 1 || only?.runner !== runner };
  }
  if (detected.length === 1 && only) {
    return {
      runner: only.runner,
      reason: `Detected ${only.runner.name} (${only.files.join(' and ')}).`,
      qualified: false,
    };
  }
  throw new UsageError(
    detected.length === 0
      ? `Could not detect a test runner; pass --runner with one of ${runnerIds()}, or with the file of a custom runner.`
      : `Detected ${detected.map(({ runner }) => runner.name).join(' and ')}; pass --runner with one of them.`,
  );
}

export const init: Command = {
  summary: 'Write a workflow that runs the tests across worker jobs.',
  usage: `Usage: bored-ci init [options]

Writes a workflow that runs a project's tests across worker jobs, with the recipe for its test runner.

Options:
  --runner <runner>   The test runner, one of ${runnerIds()}, or the file of a custom runner; detected from the project's files by default.
  --workers <n>       The number of worker jobs (default 3).
  --batch <batch>     The coordinator's batch input, such as auto:20 or 5 (default auto).
  --branch <branch>   The branch that pushes run the workflow on (default the repository's default branch).
  --output <path>     Where to write the workflow, or - to print it (default ${WORKFLOW}).
  --force             Overwrite an existing workflow.
`,
  options: {
    runner: { type: 'string' },
    workers: { type: 'string', default: '3' },
    batch: { type: 'string', default: 'auto' },
    branch: { type: 'string' },
    output: { type: 'string', default: WORKFLOW },
    force: { type: 'boolean', default: false },
  },
  pipes: (values) => values.output === '-',
  async run(values, context) {
    const workers = integer('workers', values.workers as string, 1);
    const batching = batch(values.batch as string);
    const { runner, reason, qualified, custom } = await chooseRunner(values.runner as string | undefined, context);
    const branch = (values.branch as string | undefined) ?? (await defaultBranch(context.cwd));
    const text = workflow(runner, { workers, batch: (values.batch as string).trim(), branch, qualified, custom });
    const output = values.output as string;
    if (output === '-') {
      context.out(text);
      return 0;
    }
    const path = resolve(context.cwd, output);
    if (!values.force && (await exists(path))) {
      throw new UsageError(`${relative(context.cwd, path)} already exists; pass --force to overwrite it.`);
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    context.out(
      `${reason}\nWrote ${relative(context.cwd, path)}, which runs the tests on ${workers} worker(s) with batch ${describeBatch(batching)} on pushes to ${branch} and on pull requests.\n`,
    );
    return 0;
  },
};
