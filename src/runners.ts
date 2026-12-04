import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// A test runner with a recipe for a workflow, as in docs/runners: the steps that set it up, the list command that the
// coordinator runs and the run command that the workers run.
export interface Runner {
  id: string;
  name: string;
  list: string;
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
    worker: `      - uses: ruby/setup-ruby@v1
        with:
          bundler-cache: true
`,
    async detect(cwd) {
      const found = await entries(cwd);
      return found.has('Gemfile') && found.has('spec') ? ['Gemfile', 'spec'] : undefined;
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

export interface RecipeOptions {
  workers: number;
  // The coordinator's batch input, left out when it is auto.
  batch: string;
}

// Renders the jobs of a workflow that runs a runner's tests across workers, as in docs/runners.
export function recipe(runner: Runner, { workers, batch }: RecipeOptions): string {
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
          list: ${runner.list}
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
          run: ${runner.run}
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
