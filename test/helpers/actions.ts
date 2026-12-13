import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as artifact from '@actions/artifact';
import { afterEach, beforeEach, vi } from 'vitest';
import { parse } from 'yaml';
import { MemoryArtifacts } from './artifacts.js';

// Runs the coordinator and worker actions in this process as their bundles run them, with a real store in a container.
// Only what GitHub Actions and the tunnel services provide is replaced: the inputs, logs and outputs of each job, the
// run's artifacts and cache, and the tunnel, which here is the local port itself.

// What a job read and wrote through @actions/core.
interface Job {
  inputs: Record<string, string>;
  lines: string[];
  warnings: string[];
  failures: string[];
  outputs: Record<string, unknown>;
  secrets: string[];
  groups: string[];
  summary: string[];
}

// What stands in for GitHub Actions and the tunnel services in a test.
export const actions = {
  // The run's artifacts.
  artifacts: new MemoryArtifacts(),
  // The run's cache: what each file held when it was saved, by key.
  cache: new Map<string, string>(),
  cacheAvailable: true,
  // Why no tunnel opens, if none does.
  tunnelError: undefined as string | undefined,
  // The workspace of every job, which holds run.sh, server.cjs and custom.yml.
  dir: '',
};

// The @actions/core of one job.
function core(job: Job) {
  const summary = {
    addRaw: (text: string) => (job.summary.push(text), summary),
    write: () => Promise.resolve(summary),
  };
  return {
    getInput: (name: string, options?: { required?: boolean }) => {
      const value = job.inputs[name] ?? '';
      if (options?.required && value === '') throw new Error(`Input required and not supplied: ${name}`);
      return value.trim();
    },
    info: (line: string) => void job.lines.push(line),
    warning: (line: string) => void job.warnings.push(line),
    setFailed: (line: string) => void job.failures.push(line),
    setOutput: (name: string, value: unknown) => void (job.outputs[name] = value),
    setSecret: (secret: string) => void job.secrets.push(secret),
    group: (name: string, work: () => Promise<unknown>) => (job.groups.push(name), work()),
    summary,
  };
}

// The run's artifacts, in place of the ones that GitHub keeps.
const artifactModule = {
  ...artifact,
  DefaultArtifactClient: class {
    constructor() {
      return actions.artifacts;
    }
  },
};

// The run's cache, whose paths are in the workspace unless they are absolute.
const file = (paths: string[]) => resolve(actions.dir, paths[0]!);
const cacheModule = {
  isFeatureAvailable: () => actions.cacheAvailable,
  restoreCache: async (paths: string[], key: string, prefixes: string[] = []) => {
    const newest = [...actions.cache.keys()].reverse();
    const found = actions.cache.has(key) ? key : newest.find((held) => prefixes.some((p) => held.startsWith(p)));
    if (found === undefined) return undefined;
    await mkdir(dirname(file(paths)), { recursive: true });
    await writeFile(file(paths), actions.cache.get(found)!);
    return found;
  },
  saveCache: async (paths: string[], key: string) => {
    actions.cache.set(key, await readFile(file(paths), 'utf8'));
    return 1;
  },
};

// A tunnel that needs no service: its public address is the local port.
const open = (port: number) =>
  actions.tunnelError === undefined
    ? Promise.resolve({ host: '127.0.0.1', port, stop: () => undefined })
    : Promise.reject(new Error(actions.tunnelError));

// The defaults of an action's inputs, as GitHub gives them to it.
function defaults(action: string): Record<string, string> {
  const { inputs } = parse(readFileSync(`${action}/action.yml`, 'utf8')) as {
    inputs: Record<string, { default?: string }>;
  };
  return Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.default ?? '']));
}

const DEFAULTS = {
  // No test waits half an hour, and none reaches a tunnel service or GitHub's OIDC provider.
  coordinator: { ...defaults('coordinator'), timeout: '30', tunnel: 'bore', auth: 'none', timings: 'false' },
  // GitHub replaces the default of jobs with the number of jobs in the matrix.
  worker: { ...defaults('worker'), wait: '30', jobs: '1' },
};

// A runner that speaks the serve protocol. It records its tasks and fails those that start with fail. A batch with a
// task that starts with slow takes over a second, most of which it says that task took. It exits with EXIT.
const SERVER = `
const fs = require('node:fs');
const { join } = require('node:path');
// Replies go to file descriptor 3, or to the port in BORED_CI_REPLIES when the worker sets it.
const [host, port] = (process.env.BORED_CI_REPLIES ?? '').split(':');
const socket = port && require('node:net').connect(Number(port), host);
const reply = (text) => (socket ? socket.write(text) : fs.writeSync(3, text));
const exit = (status) => (socket ? socket.end(() => process.exit(status)) : process.exit(status));
reply('ready\\n');
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const tasks = JSON.parse(line);
  for (const task of tasks) fs.appendFileSync(join(__dirname, 'ran'), task + '\\n');
  console.log('served ' + tasks.join(' '));
  const seconds = Object.fromEntries(tasks.map((task) => [task, task.startsWith('slow') ? 2 : 0.1]));
  const answer = JSON.stringify({ failed: tasks.filter((task) => task.startsWith('fail')), seconds }) + '\\n';
  // Timings follow how long the batch took, so a slow task takes a while.
  setTimeout(() => reply(answer), tasks.some((task) => task.startsWith('slow')) ? 1500 : 0);
});
lines.on('close', () => exit(Number(process.env.EXIT ?? 0)));
`;

// A custom runner, whose files split into two tests each.
const CUSTOM = `name: Custom
list:
  files: printf '%s\\n' slow.t quick.t
split: for file in "$@"; do printf '%s\\n' "$file[1]" "$file[2]"; done
run: bash "$GITHUB_WORKSPACE/run.sh"
`;

// Starts an action, as a job of the run, and returns what it read and wrote, and when it is done. Each job loads the
// action afresh, with an @actions/core of its own, as each job runs its own bundle. Start jobs one after the other.
export async function start(action: 'coordinator' | 'worker', inputs: Record<string, string> = {}) {
  const job: Job = {
    inputs: { ...DEFAULTS[action], ...inputs },
    lines: [],
    warnings: [],
    failures: [],
    outputs: {},
    secrets: [],
    groups: [],
    summary: [],
  };
  vi.resetModules();
  vi.doMock('@actions/core', () => core(job));
  vi.doMock('@actions/artifact', () => artifactModule);
  vi.doMock('@actions/cache', () => cacheModule);
  // The tunnels go nowhere: the library's own kinds open the local port instead.
  vi.doMock('actions-tunnel', async (original) => {
    const actual = await original<typeof import('actions-tunnel')>();
    for (const kind of Object.values(actual.TUNNELS)) kind.open = open;
    return actual;
  });
  const { finished } = (await (action === 'coordinator'
    ? import('../../src/main/coordinator.js')
    : import('../../src/main/worker.js'))) as { finished: Promise<void> };
  return { ...job, finished };
}

// A coordinator that lists tasks, three unless given others.
export const coordinator = (inputs: Record<string, string> = {}, tasks = ['a', 'b', 'c']) =>
  start('coordinator', { list: `printf '%s\\n' ${tasks.join(' ')}`, ...inputs });

// A worker whose run command records the tasks it is given. A task that starts with long takes 2 seconds, and one
// that starts with fail fails.
export const worker = (inputs: Record<string, string> = {}) =>
  start('worker', { run: `bash ${join(actions.dir, 'run.sh')}`, ...inputs });

// The tasks that workers ran, in order.
export async function ran(): Promise<string[]> {
  const text = await readFile(join(actions.dir, 'ran'), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line !== '');
}

// What an artifact of the run holds.
export function published(name: string): Record<string, unknown> {
  const [content] = [...actions.artifacts.artifacts.get(name)!.files.values()];
  return JSON.parse(content!) as Record<string, unknown>;
}

// Gives each test a run of its own: a workspace, artifacts and a cache.
export function eachRun(): void {
  beforeEach(async () => {
    const dir = (actions.dir = await mkdtemp(join(tmpdir(), 'bored-ci-actions-')));
    await writeFile(
      join(dir, 'run.sh'),
      `for task in "$@"; do echo "$task" >> "${join(dir, 'ran')}"; done
for task in "$@"; do case "$task" in long*) sleep 2 ;; esac; done
for task in "$@"; do case "$task" in fail*) echo "$task failed"; exit 1 ;; esac; done
`,
    );
    await writeFile(join(dir, 'server.cjs'), SERVER);
    await writeFile(join(dir, 'custom.yml'), CUSTOM);
    actions.artifacts = new MemoryArtifacts();
    actions.cache.clear();
    actions.cacheAvailable = true;
    actions.tunnelError = undefined;
    vi.stubEnv('GITHUB_WORKSPACE', dir);
    vi.stubEnv('RUNNER_TEMP', dir);
    vi.stubEnv('GITHUB_JOB', 'test');
    vi.stubEnv('RUNNER_NAME', 'runner');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });
}
