import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { readRunner } from './runner-files.js';

// The test runners in the runners directory, a file each, which the build compiles in as JSON: see src/runner-files.ts.
declare const BORED_CI_RUNNERS: string;

// A test runner with a recipe for a workflow, as in docs/runners: the steps that set it up, the list commands that the
// coordinator runs and the run command that the workers run. The list input names its list commands by their strategy,
// such as files and tests, and the run input names its run command by the runner's id.
export interface Runner {
  id: string;
  name: string;
  // The list commands by strategy: files lists the test files, or what the runner takes in their place, and tests the
  // single tests, for a runner whose adapter runs them.
  list: Record<string, string>;
  // The strategy that the recipe lists with, which is files unless the runner's file names another.
  default: string;
  run: string;
  // The command that runs tasks again with the seed that ordered them, with the tasks in place of {tasks} and the seed
  // in place of {seed}, for a runner whose adapter orders tests at random.
  reproduce?: string;
  // The command that prints the single tests of the files that it takes as arguments, as "$@", which list: files:60s
  // runs for the files whose estimates reach 60 seconds, for a runner that can list the tests of some files.
  split?: string;
  // The command that runs the runner's adapter in the BORED_CI_ADAPTERS directory, which the serve input names by the
  // runner's id, for a runner that has one.
  serve?: string;
  // Steps after checkout that the coordinator needs to run the list command, as indented YAML.
  coordinator: string;
  // Steps after checkout that the workers need to run the run command, as indented YAML.
  worker: string;
  // The files that show that a project uses this runner, or undefined when it does not.
  detect(cwd: string): Promise<string[] | undefined>;
}

// One way to detect a runner from a project's root directory: all of the files in exists are there, a file whose name
// matches a regular expression is, or a file mentions a regular expression.
type Rule = { exists: string[] } | { matches: RegExp } | { file: string; mentions: RegExp };

async function entries(cwd: string): Promise<Set<string>> {
  try {
    return new Set(await readdir(cwd));
  } catch {
    return new Set();
  }
}

async function mentions(path: string, word: RegExp): Promise<boolean> {
  try {
    return word.test(await readFile(path, 'utf8'));
  } catch {
    return false;
  }
}

const ID = /^[a-z][a-z0-9-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Makes a runner of the data in a runner file, runners/<id>.yml unless it is a custom runner, or fails with what is
// wrong with it.
export function defineRunner(id: string, data: unknown, source = `runners/${id}.yml`): Runner {
  const fail = (problem: string): never => {
    throw new Error(`The runner in ${source} ${problem}.`);
  };
  const text = (value: unknown, field: string): string =>
    typeof value === 'string' && value.trim() !== '' ? value : fail(`needs ${field} to be text`);
  const pattern = (value: unknown, field: string): RegExp => {
    try {
      return new RegExp(text(value, field));
    } catch {
      return fail(`needs ${field} to be a regular expression`);
    }
  };
  const fields = (value: Record<string, unknown>, known: string[], where: string): void => {
    const unknown = Object.keys(value).find((key) => !known.includes(key));
    if (unknown !== undefined) fail(`has an unknown ${where}${unknown}`);
  };

  const template = (value: unknown): string => {
    const command = text(value, 'reproduce');
    if (!command.includes('{tasks}') || !command.includes('{seed}')) fail('needs reproduce to have {tasks} and {seed}');
    return command;
  };

  if (!ID.test(id)) fail('needs a name of lowercase letters, digits and dashes');
  if (!isRecord(data)) return fail('needs to be a mapping');
  fields(data, ['name', 'detect', 'list', 'default', 'run', 'reproduce', 'split', 'serve', 'setup'], '');

  // A runner without rules is never detected, which suits a custom runner that a workflow names.
  const detect = data.detect ?? [];
  if (!Array.isArray(detect) || (data.detect !== undefined && detect.length === 0)) {
    return fail('needs detect to be a list of rules');
  }
  const rules = (detect as unknown[]).map((rule): Rule => {
    if (!isRecord(rule)) return fail('needs each rule of detect to be a mapping');
    const keys = Object.keys(rule).sort().join(' and ');
    if (keys === 'exists') {
      const files = Array.isArray(rule.exists) ? rule.exists : [];
      if (files.length === 0) fail('needs detect.exists to be a list of files');
      return { exists: files.map((file) => text(file, 'each file of detect.exists')) };
    }
    if (keys === 'matches') return { matches: pattern(rule.matches, 'detect.matches') };
    if (keys === 'file and mentions') {
      return { file: text(rule.file, 'detect.file'), mentions: pattern(rule.mentions, 'detect.mentions') };
    }
    return fail('needs each rule of detect to have exists, matches, or file and mentions');
  });

  if (!isRecord(data.list) || data.list.files === undefined) return fail('needs list.files');
  const list: Record<string, string> = {};
  for (const [strategy, command] of Object.entries(data.list)) {
    if (!ID.test(strategy)) fail(`needs the list strategy "${strategy}" to be lowercase letters, digits and dashes`);
    list[strategy] = text(command, `list.${strategy}`);
  }

  const strategy = data.default === undefined ? 'files' : text(data.default, 'default');
  if (!Object.hasOwn(list, strategy))
    fail(`needs default to be one of its list strategies, ${words(Object.keys(list), 'or')}`);

  const setup = data.setup ?? {};
  if (!isRecord(setup)) return fail('needs setup to be a mapping');
  fields(setup, ['coordinator', 'worker'], 'setup.');
  // The steps of a recipe are six spaces in.
  const steps = (job: string): string =>
    setup[job] === undefined ? '' : text(setup[job], `setup.${job}`).replace(/^(?=.)/gm, '      ');

  return {
    id,
    name: text(data.name, 'name'),
    list,
    default: strategy,
    run: text(data.run, 'run'),
    ...(data.reproduce === undefined ? {} : { reproduce: template(data.reproduce) }),
    ...(data.split === undefined ? {} : { split: text(data.split, 'split') }),
    ...(data.serve === undefined ? {} : { serve: text(data.serve, 'serve') }),
    coordinator: steps('coordinator'),
    worker: steps('worker'),
    async detect(cwd) {
      const found = await entries(cwd);
      for (const rule of rules) {
        if ('exists' in rule) {
          if (rule.exists.every((file) => found.has(file))) return rule.exists;
        } else if ('matches' in rule) {
          const file = [...found].sort().find((name) => rule.matches.test(name));
          if (file !== undefined) return [file];
        } else if (await mentions(join(cwd, rule.file), rule.mentions)) {
          return [rule.file];
        }
      }
      return undefined;
    },
  };
}

export const RUNNERS: Runner[] = Object.entries(JSON.parse(BORED_CI_RUNNERS) as Record<string, unknown>).map(
  ([id, data]) => defineRunner(id, data),
);

// Where a project keeps custom runners that a workflow names without their directory: see docs/runners/custom.md.
export const CUSTOM_RUNNERS = '.github/bored-ci/runners';

// The file of the custom runner that a path names, with or without .yml: the first that exists of the path in a
// directory, in the root of the repository and in the root's directory of custom runners, or else undefined and the
// files looked for.
export function findCustomRunner(path: string, cwd: string, root = cwd): { file?: string; candidates: string[] } {
  const name = /\.ya?ml$/.test(path) ? path : `${path}.yml`;
  const candidates = [...new Set([resolve(cwd, name), resolve(root, name), resolve(root, CUSTOM_RUNNERS, name)])];
  const file = candidates.find((candidate) => existsSync(candidate));
  return { ...(file === undefined ? {} : { file }), candidates };
}

// Reads the custom runner that a path names. Its id is the name of the file.
export function customRunner(path: string, cwd: string, root = cwd): Runner {
  const { file, candidates } = findCustomRunner(path, cwd, root);
  if (file === undefined) {
    throw new Error(`There is no runner file ${path}; looked for ${words(candidates, 'and')}.`);
  }
  return defineRunner(basename(file).replace(/\.ya?ml$/, ''), readRunner(file), path);
}

// The runners that come with bored-ci, and a custom runner in place of the one with its id.
function known(custom?: Runner): Runner[] {
  if (custom === undefined) return RUNNERS;
  return [...RUNNERS.filter((runner) => runner.id !== custom.id), custom].sort((a, b) => (a.id < b.id ? -1 : 1));
}

// The runner with an id, the custom runner's or one that comes with bored-ci, if any.
export function lookup(id: string, custom?: Runner): Runner | undefined {
  return known(custom).find((runner) => runner.id === id);
}

export function findRunner(id: string, custom?: Runner): Runner {
  const runner = lookup(id, custom);
  if (!runner) throw new Error(`bored-ci has no runner named "${id}"; the runners are ${runnerIds(custom)}.`);
  return runner;
}

export function runnerIds(custom?: Runner): string {
  return words(
    known(custom).map((runner) => runner.id),
    'and',
  );
}

export interface Detected {
  runner: Runner;
  files: string[];
}

// Finds the runners that a project uses, from the files in its root directory.
export async function detectRunners(cwd: string): Promise<Detected[]> {
  const detected: Detected[] = [];
  for (const runner of RUNNERS) {
    const files = await runner.detect(cwd);
    if (files) detected.push({ runner, files });
  }
  return detected;
}

// The command that the list input runs: the input itself, unless it names a strategy, such as files for the test files
// or tests for the single tests, of the custom runner, else of the runner that the project in a directory uses, or of
// the runner named before a colon, as in minitest:tests. A word that is no strategy of any runner is a command.
// The list input: a list command, or its strategy, such as files, or rspec:files, and then, such as files:60s, the
// estimated seconds from which a file is split into its single tests.
export interface List {
  command: string;
  split?: { seconds: number; command: string };
}

// Reads the list input: a strategy names the list command of a runner, the custom runner, or else the one runner that
// the project's files show; anything else is a list command.
export async function parseList(list: string, cwd: string, custom?: Runner): Promise<List> {
  const [, id, strategy, threshold] =
    /^(?:([a-z][a-z0-9-]*):)?([a-z][a-z0-9-]*)(?::(\d+(?:\.\d+)?)s)?$/.exec(list.trim()) ?? [];
  if (strategy === undefined) return { command: list };
  if (id === undefined && !known(custom).some((runner) => Object.hasOwn(runner.list, strategy))) {
    return { command: list };
  }
  const runner = id === undefined ? (custom ?? (await onlyRunner(strategy, cwd))) : findRunner(id, custom);
  if (!Object.hasOwn(runner.list, strategy)) {
    throw new Error(
      `bored-ci cannot list the ${strategy} of ${runner.name}; use list: ${words(Object.keys(runner.list), 'or')}, or a command that prints them.`,
    );
  }
  const command = runner.list[strategy]!;
  if (threshold === undefined) return { command };
  const named = list.trim().replace(/:[^:]*$/, '');
  if (runner.split === undefined) {
    throw new Error(`bored-ci cannot split the ${strategy} of ${runner.name} into single tests; use list: ${named}.`);
  }
  const seconds = Number(threshold);
  if (seconds <= 0) throw new Error(`The seconds in list: ${list.trim()} must be more than 0.`);
  return { command, split: { seconds, command: runner.split } };
}

// The command that the list input names, without splitting files.
export async function listCommand(list: string, cwd: string, custom?: Runner): Promise<string> {
  return (await parseList(list, cwd, custom)).command;
}

// The command that runs a runner's adapter, for a serve input that starts with the id of a runner that has one.
export function adapterCommand(id: string, custom?: Runner): string | undefined {
  return lookup(id, custom)?.serve;
}

function words(all: string[], last: string): string {
  return all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} ${last} ${all.at(-1)}`;
}

async function onlyRunner(strategy: string, cwd: string): Promise<Runner> {
  const detected = await detectRunners(cwd);
  const [only] = detected;
  if (detected.length === 1 && only) return only.runner;
  throw new Error(
    detected.length === 0
      ? `Could not detect a test runner for list: ${strategy}; name one of ${runnerIds()}, as in list: rspec:${strategy}.`
      : `Detected ${detected.map(({ runner }) => runner.name).join(' and ')} for list: ${strategy}; name one, as in list: ${detected[0]!.runner.id}:${strategy}.`,
  );
}

// The command that the run input runs: the input itself, unless it is the id of a runner, which names its run command.
export function runCommand(run: string, custom?: Runner): string {
  return lookup(run.trim(), custom)?.run ?? run;
}

export interface RecipeOptions {
  workers: number;
  // The coordinator's batch input, left out when it is auto.
  batch: string;
  // Names the runner in the list input, for a project in which the coordinator cannot detect it.
  qualified?: boolean;
  // The path of the runner's file, for a custom runner, which the runner input of both jobs takes.
  custom?: string;
}

// Renders the jobs of a workflow that runs a runner's tests across workers, as in docs/runners.
// It lists with the runner's default strategy, and serves when that is not files and the runner can, since tasks other
// than files, such as single tests, are what an adapter runs.
export function recipe(runner: Runner, { workers, batch, qualified, custom }: RecipeOptions): string {
  const input = custom === undefined ? '' : `          runner: ${custom}\n`;
  const matrix = Array.from({ length: workers }, (_, index) => index + 1).join(', ');
  return `permissions:
  contents: read
  id-token: write

jobs:
  coordinator:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
${runner.coordinator}      - uses: dblock/bored-ci/coordinator@v0
        with:
${input}          list: ${qualified ? `${runner.id}:` : ''}${runner.default}
${batch === 'auto' ? '' : `          batch: ${batch}\n`}
  worker:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        worker: [${matrix}]
    steps:
      - uses: actions/checkout@v7
${runner.worker}      - uses: dblock/bored-ci/worker@v0
        with:
${input}          ${runner.default !== 'files' && runner.serve !== undefined ? 'serve' : 'run'}: ${runner.id}
`;
}

// Renders a complete workflow that runs on pushes to a branch and on pull requests.
export function workflow(runner: Runner, options: RecipeOptions & { branch: string }): string {
  return `name: bored-ci

on:
  push:
    branches: [${options.branch}]
  pull_request:

${recipe(runner, options)}`;
}
