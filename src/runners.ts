import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// A test runner with a recipe for a workflow, as in docs/runners: the steps that set it up, the list command that the
// coordinator runs and the run command that the workers run. The list input names these commands as files and tests,
// and the run input by the runner's id.
export interface Runner {
  id: string;
  name: string;
  // Lists the test files, or what the runner takes in their place.
  list: string;
  // Lists single tests, for a runner whose adapter runs them.
  tests?: string;
  run: string;
  // Steps after checkout that the coordinator needs to run the list command, as indented YAML.
  coordinator: string;
  // Steps after checkout that the workers need to run the run command, as indented YAML.
  worker: string;
  // The files that show that a project uses this runner, or undefined when it does not.
  detect(cwd: string): Promise<string[] | undefined>;
}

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

const RUBY = `      - uses: ruby/setup-ruby@v1
        with:
          bundler-cache: true
`;

const NODE = `      - uses: actions/setup-node@v7
        with:
          cache: npm
      - run: npm ci
`;

export const RUNNERS: Runner[] = [
  {
    id: 'rspec',
    name: 'RSpec',
    list: "find spec -name '*_spec.rb' | sort",
    run: 'bundle exec rspec',
    coordinator: '',
    worker: RUBY,
    async detect(cwd) {
      const found = await entries(cwd);
      return found.has('Gemfile') && found.has('spec') ? ['Gemfile', 'spec'] : undefined;
    },
  },
  {
    id: 'minitest',
    name: 'Minitest',
    list: "find test -name '*_test.rb' | sort",
    tests: "grep -H -o 'def test_[A-Za-z0-9_?!]*' $(find test -name '*_test.rb' | sort) | sed 's/:def /:/'",
    run: "bundle exec ruby -Itest -Ilib -e 'ARGV.each { |file| require File.expand_path(file) }'",
    coordinator: '',
    worker: RUBY,
    async detect(cwd) {
      const found = await entries(cwd);
      return found.has('Gemfile') && found.has('test') ? ['Gemfile', 'test'] : undefined;
    },
  },
  {
    id: 'jest',
    name: 'Jest',
    list: 'npx jest --listTests | sed "s|^$PWD/||" | sort',
    run: 'npx jest --runTestsByPath',
    coordinator: NODE,
    worker: NODE,
    async detect(cwd) {
      const config = [...(await entries(cwd))].find((file) => /^jest\.config\.(js|ts|mjs|cjs|json)$/.test(file));
      if (config) return [config];
      return (await mentions(join(cwd, 'package.json'), /"jest"\s*:/)) ? ['package.json'] : undefined;
    },
  },
  {
    id: 'vitest',
    name: 'Vitest',
    list: 'npx vitest list --filesOnly | sort',
    run: 'npx vitest run',
    coordinator: NODE,
    worker: NODE,
    async detect(cwd) {
      const config = [...(await entries(cwd))].find((file) => /^vitest\.config\.(js|ts|mjs|cjs|mts|cts)$/.test(file));
      if (config) return [config];
      return (await mentions(join(cwd, 'package.json'), /"vitest"\s*:/)) ? ['package.json'] : undefined;
    },
  },
  {
    id: 'pytest',
    name: 'pytest',
    list: "find tests -name 'test_*.py' | sort",
    run: 'pytest',
    coordinator: '',
    worker: `      - uses: actions/setup-python@v7
        with:
          python-version: '3.x'
          cache: pip
      - run: pip install -r requirements.txt
`,
    async detect(cwd) {
      const found = await entries(cwd);
      for (const file of ['pytest.ini', 'conftest.py']) if (found.has(file)) return [file];
      for (const file of ['pyproject.toml', 'requirements.txt', 'setup.cfg']) {
        if (await mentions(join(cwd, file), /\bpytest\b/)) return [file];
      }
      return undefined;
    },
  },
  {
    id: 'go',
    name: 'Go',
    list: String.raw`find . -name '*_test.go' -not -path './vendor/*' -exec dirname {} \; | sort -u`,
    run: 'go test',
    coordinator: '',
    worker: `      - uses: actions/setup-go@v7
        with:
          go-version-file: go.mod
`,
    async detect(cwd) {
      return (await entries(cwd)).has('go.mod') ? ['go.mod'] : undefined;
    },
  },
];

export function findRunner(id: string): Runner {
  const runner = RUNNERS.find((candidate) => candidate.id === id);
  if (!runner) throw new Error(`bored-ci has no runner named "${id}"; the runners are ${runnerIds()}.`);
  return runner;
}

export function runnerIds(): string {
  const ids = RUNNERS.map((runner) => runner.id);
  return `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}`;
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

// The command that the list input runs: the input itself, unless it names a strategy, files for the test files or tests
// for the single tests of the runner that the project in a directory uses, or of the runner named before a colon, as in
// minitest:tests.
export async function listCommand(list: string, cwd: string): Promise<string> {
  const [, id, strategy] = /^(?:([a-z]+):)?(files|tests)$/.exec(list.trim()) ?? [];
  if (strategy === undefined) return list;
  const runner = id === undefined ? await onlyRunner(strategy, cwd) : findRunner(id);
  if (strategy === 'files') return runner.list;
  if (runner.tests === undefined) {
    throw new Error(
      `bored-ci cannot list the single tests of ${runner.name}; use list: files, or a command that prints them.`,
    );
  }
  return runner.tests;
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
export function runCommand(run: string): string {
  return RUNNERS.find((runner) => runner.id === run.trim())?.run ?? run;
}

export interface RecipeOptions {
  workers: number;
  // The coordinator's batch input, left out when it is auto.
  batch: string;
  // Names the runner in the list input, for a project in which the coordinator cannot detect it.
  qualified?: boolean;
}

// Renders the jobs of a workflow that runs a runner's tests across workers, as in docs/runners.
export function recipe(runner: Runner, { workers, batch, qualified }: RecipeOptions): string {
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
          list: ${qualified ? `${runner.id}:` : ''}files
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
          run: ${runner.id}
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
