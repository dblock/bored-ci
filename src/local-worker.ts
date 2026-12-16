import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { HostFailedError, joinOutside, sshAnswer } from 'actions-tunnel';
import { fetchCommit, headOf } from './checkout.js';
import {
  checkRoot,
  makeDirectory,
  portNames,
  portVariable,
  removeMade,
  reservePorts,
  runStep,
  substitute,
  type Values,
} from './work-setup.js';
import { message, sleep, type Endpoint } from './util.js';
import { captureTasks } from './commands.js';
import { artifactOf } from './artifacts.js';
import { FILE } from './artifacts.js';
import { ARTIFACTS } from './artifact-transport.js';
import { checkProtocol, parseEndpoint, SCOPE, STORE_SERVICE, type Published } from './endpoint.js';
import type { Github, Run } from './github.js';
import type { Lease } from './inputs.js';
import { queueKey, type WorkerQueue } from './queue.js';
import { processEnv } from './processes.js';
import { runCommand } from './runners.js';
import { findStore } from './stores/index.js';
import { work } from './worker.js';
import { readZipFile } from './zip.js';
import { customRunnerIn, readSettings } from './cli/workflow.js';

// The local worker: a worker that the run does not depend on, which takes batches of a run that is in progress from a
// machine outside it. It proves itself to the run's gate with an ssh key that GitHub lists for the user, runs the commit
// that the run tests in a throwaway checkout, and registers as optional, so that losing it, or finishing early, never
// changes what the run needs.

const endpointArtifact = artifactOf('endpoint');
const doneArtifact = artifactOf('done');

// Stops a batch that was running when the user pressed Ctrl-C. The batch is not reported, so it goes back to the queue
// when the worker's lease ends.
class Interrupted extends Error {}

// How the local worker reaches the queue of a run: the local address of its store, and how to leave.
export interface Joined {
  address: Endpoint;
  close(): void;
}

export interface JoinOptions {
  login: string;
  key?: string;
  env: Readonly<Record<string, string | undefined>>;
  log: (line: string) => void;
}

export type Join = (published: Published, options: JoinOptions) => Promise<Joined>;

// Joins the run's channel from outside it, answering the gate's challenges with an ssh signature of the user.
export const joinWithSsh: Join = async (published, { login, key, env, log }) => {
  const joined = await joinOutside(published, {
    log,
    scope: SCOPE,
    answer: (service) =>
      sshAnswer({
        login,
        service,
        cert: published.cert ?? '',
        ...(key === undefined ? {} : { key }),
        env: env as NodeJS.ProcessEnv,
      }),
  });
  return { address: joined.services[STORE_SERVICE]!, close: () => joined.close() };
};

export interface LocalWorkerOptions {
  // The repository to help, as owner/repo, and the id of its coordinator.
  repository: string;
  name: string;
  github: Github;
  // The run to help, or else the latest in progress that has an endpoint and allows the login, and the branch to look on.
  run?: number;
  branch?: string;
  // The GitHub login to prove, or the one that the token belongs to, and the ssh key file to sign with.
  login?: string;
  key?: string;
  // The command to run in place of the workflow's.
  command?: string;
  // Stop after one run.
  once: boolean;
  // What the commands of the run get besides the little that the local worker gives them.
  environment?: Record<string, string>;
  // The process's own environment, which finds the ssh agent and the token, and never reaches the commands.
  env: Readonly<Record<string, string | undefined>>;
  lease: Lease;
  pollMs: number;
  signal: AbortSignal;
  log: (line: string) => void;
  join?: Join;
  prepare?: typeof fetchCommit;
  // The name that the local worker's worker shows in the summary.
  runner?: string;
  // How many workers to run on this machine, each in a checkout of its own (default 1).
  workers?: number;
  // Where the command keeps its directories, which it never deletes unless it made them, and the home directory and
  // current directory that it refuses as the root, which tests may replace.
  root: string;
  homeDir?: string;
  cwd?: string;
  // Keep the directories of a run after it.
  keep?: boolean;
  // How the code gets into the directory of a worker: a command, or none to use the existing directory in dir, in place
  // of the built-in fetch of the run's commit. The directory must have the run's commit checked out.
  checkout?: string;
  dir?: string;
  // Commands of the user's: before the run, and for each worker after its checkout and after its work. They get the
  // environment of the batches, and setupTimeout seconds each (default 300).
  before?: string;
  setup?: string;
  teardown?: string;
  setupTimeout?: number;
  // The names of the ports to reserve for each worker.
  ports?: string[];
  // The operating system that the local worker says it runs on, as the summary shows it, such as macOS or any OS.
  os?: string;
  // Which runs it helps when it picks one; a run that the user names is not filtered, and a fork's never runs.
  filter?: Filter;
}

// Which runs the local worker picks by default: those that the user made, in pull requests, not on the default branch.
export interface Filter {
  // The logins besides the user's own whose pull requests and runs qualify, in lower case, or any to let in every author
  // of the repository.
  authors: string[] | 'any';
  // The events of the runs that qualify.
  events: string[];
  // Whether runs on the default branch qualify too.
  defaultBranch: boolean;
}

// Says what a filter selects, for the local worker to print when it starts.
export function describeFilter(filter: Filter, login: string): string {
  const authors =
    filter.authors === 'any' ? 'by any author of the repository' : `by ${[login, ...filter.authors].join(', ')}`;
  return `Looking for runs of ${filter.events.join(' or ')} events ${authors}${filter.defaultBranch ? '' : ', not on the default branch'}.`;
}

// Why no run can be helped now: what to say while it waits, and whether that is final for a run that the user named.
interface Reason {
  text: string;
  final: boolean;
  // The run has not published its endpoint yet, which says nothing that the other runs of a busy repository do not.
  waiting?: boolean;
  // The run is one that this worker helped, which is not news: the line that says that it waits for the next run does.
  helped?: boolean;
}

// What the local worker found: a run whose endpoint it may use.
interface Candidate {
  run: Run;
  published: Published;
}

function key(run: Run): string {
  return `${run.id}/${run.attempt}`;
}

// The text of a file that a run's artifact holds, or nothing when the run has no such artifact.
async function readArtifact(github: Github, repo: string, run: Run, name: string): Promise<string | undefined> {
  const id = await github.artifactId(repo, run.id, name);
  return id === undefined ? undefined : readZipFile(await github.download(repo, id), FILE).toString('utf8');
}

// Why a run's commit is not to be run on this machine, if it is not: a different repository than the one that was asked
// for, or a commit from a fork, whose code the repository's owners did not write.
export function refusal(repository: string, run: Run, published: Published): string | undefined {
  const same = (first: string | undefined, second: string) => first?.toLowerCase() === second.toLowerCase();
  if (published.repository === undefined || published.sha === undefined) {
    return `Run ${run.id} publishes no repository and commit, so there is nothing to check out; it needs a newer bored-ci coordinator.`;
  }
  if (!same(published.repository, repository)) {
    return `Run ${run.id} publishes the repository ${published.repository}, not ${repository}, so it is refused.`;
  }
  if (!same(run.repository, repository)) {
    return `Run ${run.id} belongs to ${run.repository}, not ${repository}, so it is refused.`;
  }
  if (run.fork || !same(run.head, repository)) {
    return `Run ${run.id} is of a commit from ${run.head ?? 'a repository that GitHub no longer has'}, not from ${repository}, so it is refused: the code of a fork is never run on this machine.`;
  }
  return undefined;
}

// Finds the latest run in progress that publishes an endpoint which lists the login, or says why there is none.
async function find(
  options: LocalWorkerOptions,
  login: string,
  skipped: Map<string, Reason>,
  qualify: (run: Run) => Promise<boolean>,
): Promise<{ found: Candidate } | { reason: Reason }> {
  const { github, repository, name, run: wanted, branch } = options;
  const runs =
    wanted === undefined ? await github.runsInProgress(repository, branch) : [await github.run(repository, wanted)];
  if (runs.length === 0) {
    return {
      reason: {
        final: false,
        text: `Waiting for a run of ${repository}${branch === undefined ? '' : ` on the branch ${branch}`} to start.`,
      },
    };
  }
  const reasons: Reason[] = [];
  let filtered = 0;
  let helped = 0;
  for (const run of runs) {
    const earlier = skipped.get(key(run));
    if (earlier) {
      if (earlier.helped) helped += 1;
      else reasons.push(earlier);
      continue;
    }
    if (wanted === undefined && !(await qualify(run))) {
      filtered += 1;
      continue;
    }
    const skip = (text: string, final: boolean): void => {
      reasons.push({ text, final });
      if (final) skipped.set(key(run), { text, final });
    };
    const text = await readArtifact(github, repository, run, endpointArtifact(name, String(run.attempt)));
    if (text === undefined) {
      reasons.push({ final: false, waiting: true, text: `Run ${run.id} has not started its queue yet.` });
      continue;
    }
    if ((await github.artifactId(repository, run.id, doneArtifact(name, String(run.attempt)))) !== undefined) {
      skip(`Run ${run.id} has finished its queue.`, true);
      continue;
    }
    let published: Published;
    try {
      published = parseEndpoint(text);
    } catch (error) {
      skip(`Run ${run.id} has no usable endpoint: ${message(error)}`, error instanceof HostFailedError);
      continue;
    }
    // A coordinator of another version would answer this machine's calls wrongly.
    checkProtocol(published);
    // Nothing outside the run can upload its artifacts, so this machine could never help it.
    if (published.transport === ARTIFACTS) {
      throw new Error(
        `Run ${run.id} reaches its queue through the run's artifacts, which only jobs of the run can upload. Local workers need its coordinator to open a tunnel, such as tunnel: pinggy.`,
      );
    }
    if (!published.allow?.includes(login.toLowerCase())) {
      const allowed = published.allow?.join(', ');
      skip(
        allowed === undefined
          ? `Run ${run.id} allows no logins; set the allow input of its coordinator to ${login}.`
          : `Run ${run.id} does not allow ${login}; it allows ${allowed}.`,
        true,
      );
      continue;
    }
    const refused = refusal(repository, run, published);
    if (refused !== undefined) {
      skip(refused, true);
      continue;
    }
    return { found: { run, published } };
  }
  // A run that the user named is final when it will never be helped, and not before.
  const named = wanted === undefined ? undefined : reasons[0];
  const counted = filtered === 0 ? [] : [`Skipped ${filtered} run(s) that the filter does not select.`];
  if (named !== undefined) return { reason: named };
  // Runs that have no endpoint yet are most of the runs of a repository, and they come and go. One sentence says it for
  // all of them, so that the line does not change, and is not printed again, each time that one starts or ends.
  if (reasons.some(({ waiting }) => waiting)) {
    const others = reasons.filter(({ waiting }) => !waiting).map(({ text }) => text);
    const waiting = `A run of ${repository} has started; waiting for it to open ${name === 'bored-ci' ? 'its queue' : `the queue named ${name}`}.`;
    return { reason: { final: false, text: [...others, waiting].join(' ') } };
  }
  const said = [...reasons.map(({ text }) => text), ...counted];
  return {
    reason: { final: false, text: said.length === 0 && helped > 0 ? 'Waiting for the next run.' : said.join(' ') },
  };
}

// What the commands of a run get: a small environment of the local worker's own, never the user's. The home and temporary
// directories are empty ones, so that the work does not find the user's files by the usual names.
export function commandEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  checkout: { home: string },
  extra: Record<string, string> = {},
  // Which of several workers on this machine the command is for, counted from 1. A worker that is alone gets neither.
  worker?: { index: number; count: number },
): NodeJS.ProcessEnv {
  const given: NodeJS.ProcessEnv = { PATH: env.PATH ?? '', HOME: checkout.home, TMPDIR: checkout.home, CI: 'true' };
  for (const variable of ['LANG', 'LC_ALL', 'TERM']) if (env[variable]) given[variable] = env[variable];
  if (worker !== undefined && worker.count > 1) {
    given.BORED_CI_WORKER_INDEX = String(worker.index);
    given.TEST_ENV_NUMBER = String(worker.index);
  }
  return processEnv({ ...given, ...extra }, 1, 1);
}

// The command to run for a commit: the one that the user gave, else the run input of the coordinator's worker in the
// workflows of that commit.
async function commandOf(options: LocalWorkerOptions, dir: string, sha: string): Promise<string> {
  if (options.command !== undefined) return options.command;
  const settings = await readSettings(dir, undefined, options.name).catch(() => undefined);
  const run = settings?.inputs.run;
  if (run === undefined) {
    throw new Error(
      `Found no worker with a run input for the ${options.name} coordinator in the workflows of ${sha}; pass --command with the command that runs a batch.`,
    );
  }
  return runCommand(run, await customRunnerIn(settings?.inputs.runner ?? '', dir).catch(() => undefined));
}

// Replaces {index} in the values that the user gave with the number of the worker.
export function expand(environment: Record<string, string>, index: number): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).map(([name, value]) => [name, value.replaceAll('{index}', String(index))]),
  );
}

const DEFAULT_SETUP_TIMEOUT = 300;

// Checks what can be checked before anything runs: that the root is allowed, and that every placeholder of the commands
// and of --dir is one that exists where it is used. Returns the root as an absolute path.
export function validate(options: LocalWorkerOptions): string {
  const root = checkRoot(options.root, options.homeDir ?? homedir(), options.cwd ?? process.cwd());
  const run: Values = { sha: 'sha', repository: options.repository, root };
  const worker: Values = { ...run, index: '1', home: 'home' };
  for (const name of portNames(options.ports ?? [])) worker[`port.${name}`] = '0';
  const check = (template: string | undefined, flag: string, values: Values) => {
    if (template !== undefined) substitute(template, values, flag);
  };
  check(options.before, '--before', run);
  if (options.dir !== undefined) substitute(options.dir, worker, '--dir', false);
  const full = { ...worker, dir: 'dir' };
  if (options.checkout !== 'none') check(options.checkout, '--checkout', full);
  check(options.setup, '--setup', full);
  check(options.teardown, '--teardown', full);
  return root;
}

// One worker of this machine: where it works, what its commands get and how far it has come.
interface Slot {
  index: number;
  // The directory of the worker, which holds its home and, with the built-in checkout, its checkout.
  base: string;
  dir: string;
  home: string;
  ports: Record<string, number>;
  values: Values;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  // Whether its teardown has run, which happens once, whatever ended it.
  finished: boolean;
}

// Runs the batches of one run until its queue is empty. Returns the tasks that failed on this machine.
async function help(
  options: LocalWorkerOptions,
  login: string,
  { run, published }: Candidate,
): Promise<string[] | 'interrupted'> {
  const { log, signal, root } = options;
  const count = options.workers ?? 1;
  const sha = published.sha!;
  const timeoutSeconds = options.setupTimeout ?? DEFAULT_SETUP_TIMEOUT;
  const parent = join(root, options.repository.replace('/', '-'));
  const runDir = join(parent, String(run.id));
  const shared: Values = { sha, repository: options.repository, root };
  const tagged = (index: number) => (line: string) =>
    log(
      count === 1
        ? line
        : line
            .split('\n')
            .map((text) => `[work #${index}] ${text}`)
            .join('\n'),
    );
  const slots: Slot[] = [];

  // Prints what a step said, then its failure, if it failed.
  const step = async (
    name: string,
    flag: string,
    template: string,
    slot: Slot | undefined,
    cwd: string,
    stoppable: boolean,
    limited = true,
  ): Promise<void> => {
    const say = slot?.log ?? log;
    const who = slot === undefined || count === 1 ? '' : ` of worker ${slot.index}`;
    const command = substitute(template, slot?.values ?? shared, flag);
    say(`Running the ${name}${who}: ${command}`);
    const result = await runStep(command, {
      cwd,
      env: slot?.env ?? commandEnvironment(options.env, { home: join(runDir, 'home') }, options.environment),
      ...(limited ? { timeoutSeconds } : {}),
      ...(stoppable ? { signal } : {}),
    });
    if (result.output.trim() !== '') say(result.output.trimEnd());
    if (!result.ok) throw new StepFailed(`The ${name}${who} ${result.problem}.`, result.interrupted === true);
  };

  // Runs the teardown of a worker and removes its directories, once.
  const finish = async (slot: Slot): Promise<void> => {
    if (slot.finished) return;
    slot.finished = true;
    if (options.teardown !== undefined) {
      try {
        await step(
          'teardown',
          '--teardown',
          options.teardown,
          slot,
          existsSync(slot.dir) ? slot.dir : slot.base,
          false,
        );
      } catch (error) {
        slot.log(`Warning: ${message(error)} The directory is removed all the same.`);
      }
    }
    if (!options.keep) await removeMade(slot.base);
  };

  const starting = async (slot: Slot): Promise<void> => {
    if (options.checkout === undefined) {
      await (options.prepare ?? fetchCommit)({ repository: options.repository, sha, dir: slot.dir, log: slot.log });
      return;
    }
    if (options.checkout !== 'none')
      await step('checkout', '--checkout', options.checkout, slot, slot.base, true, false);
    const head = await headOf(slot.dir).catch(() => 'nothing');
    if (head !== sha) {
      throw new StepFailed(
        `The directory ${slot.dir} has ${head === 'nothing' ? 'no commit' : `the commit ${head}`} checked out, not the commit ${sha} of the run, so it is refused.`,
        false,
      );
    }
  };

  // Stale directories of an earlier run with --keep go; anything else in the way is not ours to delete.
  if (existsSync(runDir) && !(await removeMade(runDir))) {
    throw new Error(`The directory ${runDir} exists and was not made by this command, so it is left alone.`);
  }
  await makeDirectory(root);
  await makeDirectory(parent);
  await makeDirectory(runDir);
  try {
    if (options.before !== undefined) {
      await mkdir(join(runDir, 'home'));
      await step('before command', '--before', options.before, undefined, runDir, true);
    }
    const taken = new Set<number>();
    for (let index = 1; index <= count; index++) {
      const base = join(runDir, `worker-${index}`);
      const home = join(base, 'home');
      await makeDirectory(base);
      await mkdir(home);
      const ports = await reservePorts(portNames(options.ports ?? []), taken);
      const values: Values = { ...shared, index: String(index), home };
      for (const [name, port] of Object.entries(ports)) values[`port.${name}`] = String(port);
      const dir =
        options.checkout === 'none'
          ? resolve(options.cwd ?? process.cwd(), substitute(options.dir!, values, '--dir', false))
          : join(base, 'checkout');
      values.dir = dir;
      const variables = Object.fromEntries(
        Object.entries(ports).map(([name, port]) => [portVariable(name), String(port)]),
      );
      slots.push({
        index,
        base,
        dir,
        home,
        ports,
        values,
        log: tagged(index),
        finished: false,
        env: commandEnvironment(
          options.env,
          { home },
          { ...variables, ...expand(options.environment ?? {}, index) },
          { index, count },
        ),
      });
    }
    // Each worker checks out and may fail alone, and the others go on.
    const failures = new Map<Slot, Error>();
    await Promise.all(
      slots.map(async (slot) => {
        try {
          await starting(slot);
        } catch (error) {
          failures.set(slot, error as Error);
          if (count > 1) slot.log(`Failed to start: ${message(error)}`);
        }
      }),
    );
    const ready = slots.filter((slot) => !failures.has(slot));
    if (ready.length === 0) throw failures.get(slots[slots.length - 1]!)!;
    const command = await commandOf(options, ready[0]!.dir, sha);
    log(confirmation(options, run.id, run.url, sha, command, slots));
    const joined = await (options.join ?? joinWithSsh)(published, {
      login,
      ...(options.key === undefined ? {} : { key: options.key }),
      env: options.env,
      log,
    });
    log(`Connected to the queue of run ${run.id} of ${options.repository} as ${login}.`);
    try {
      // Each worker has its own connection and registration, and ends alone: one that fails leaves the others running.
      const ended = await Promise.all(
        slots.map(async (slot): Promise<Ended> => {
          const failure = failures.get(slot);
          try {
            if (failure !== undefined) return { failed: [], interrupted: false, error: failure };
            if (options.setup !== undefined) {
              try {
                await step('setup', '--setup', options.setup, slot, slot.dir, true);
              } catch (error) {
                if (error instanceof StepFailed && error.interrupted) return { failed: [], interrupted: true };
                if (count > 1) slot.log(`Failed to start: ${message(error)}`);
                return { failed: [], interrupted: false, error };
              }
            }
            return await localWorker(options, { run, published, command, slot, count, address: joined.address });
          } finally {
            await finish(slot);
          }
        }),
      );
      if (ended.every((end) => end.error !== undefined)) throw ended[ended.length - 1]!.error;
      if (signal.aborted && ended.some((end) => end.interrupted)) return 'interrupted';
      return ended.flatMap((end) => end.failed);
    } finally {
      joined.close();
    }
  } finally {
    await Promise.all(slots.map(finish));
    if (options.keep) log(`Kept ${runDir}, which holds the checkouts of this run.`);
    else await removeMade(runDir);
  }
}

// A step that did not succeed, and whether Ctrl-C stopped it.
class StepFailed extends Error {
  constructor(
    text: string,
    readonly interrupted: boolean,
  ) {
    super(text);
  }
}

// What the user sees before the first batch: where, what and with which commands the code of the commit runs.
function confirmation(
  options: LocalWorkerOptions,
  id: number,
  url: string,
  sha: string,
  command: string,
  slots: Slot[],
): string {
  const count = slots.length;
  const timeout = options.setupTimeout ?? DEFAULT_SETUP_TIMEOUT;
  const steps = (
    [
      ['before', options.before],
      [
        'checkout',
        options.checkout === undefined
          ? undefined
          : options.checkout === 'none'
            ? 'none, the directories exist'
            : options.checkout,
      ],
      ['setup', options.setup],
      ['teardown', options.teardown],
    ] as const
  ).filter(([, text]) => text !== undefined);
  return [
    `Running the tasks of run ${id} on this machine:`,
    `  repository: ${options.repository}`,
    `  commit: ${sha}`,
    `  command: ${command}`,
    `  root: ${options.root}`,
    ...(count === 1
      ? [`  directory: ${slots[0]!.dir}`]
      : [`  workers: ${count}`, ...slots.map((slot) => `  directory of worker ${slot.index}: ${slot.dir}`)]),
    ...steps.map(([name, text]) => `  ${name}: ${text}`),
    ...(options.ports === undefined || options.ports.length === 0 ? [] : [`  ports: ${options.ports.join(', ')}`]),
    ...(options.before !== undefined || options.setup !== undefined || options.teardown !== undefined
      ? [`  limit of each of before, setup and teardown: ${timeout} seconds`]
      : []),
    `  run: ${url}`,
  ].join('\n');
}

// How one worker ended: the tasks that failed on it, whether Ctrl-C stopped it, or the error that did.
interface Ended {
  failed: string[];
  interrupted: boolean;
  error?: unknown;
}

// One worker of this machine, in its own directory: registers, takes batches and runs them until the queue is empty.
async function localWorker(
  options: LocalWorkerOptions,
  {
    run,
    published,
    command,
    slot,
    count,
    address,
  }: {
    run: Run;
    published: Published;
    command: string;
    slot: Slot;
    count: number;
    address: Endpoint;
  },
): Promise<Ended> {
  const { signal, lease } = options;
  const { index, log, env } = slot;
  const job = count === 1 ? 'work' : `work #${index}`;
  let batches = 0;
  let queue: WorkerQueue | undefined;
  try {
    queue = await findStore(published.store).worker(address, queueKey(options.name, undefined, '/'), 60_000);
    const result = await work(queue, {
      info: {
        job,
        runner: `${options.runner ?? hostname()}${options.os === undefined ? '' : ` (${options.os})`}${count === 1 ? '' : ` #${index}`}`,
        ...(options.os === undefined ? {} : { os: options.os }),
        optional: true,
        reproduction: { run: command },
      },
      heartbeatSeconds: lease.leaseSeconds,
      heartbeatIntervalMs: lease.heartbeatMs,
      pollMs: 2_000,
      stop: () => signal.aborted,
      log,
      run: async (tasks) => {
        if (signal.aborted) throw new Interrupted();
        const { passed, output, aborted } = await captureTasks(command, tasks, { cwd: slot.dir, env, signal });
        if (aborted) throw new Interrupted();
        batches += 1;
        log(`${passed ? 'Passed' : 'Failed'}: ${tasks.join(' ')}`);
        if (!passed) log(output.trimEnd());
        return { failed: passed ? [] : tasks };
      },
    });
    log(
      `Ran ${result.tasks.length} task(s)${count === 1 ? '' : ` in ${batches} batch(es)`} of run ${run.id}${result.failed.length > 0 ? `, ${result.failed.length} failed` : ''}.`,
    );
    return { failed: result.failed, interrupted: false };
  } catch (error) {
    if (error instanceof Interrupted) return { failed: [], interrupted: true };
    if (count > 1)
      log(`Ended with an error, and its batch goes back to the queue when its lease ends: ${message(error)}`);
    return { failed: [], interrupted: false, error };
  } finally {
    queue?.close();
  }
}

// Helps runs of a repository, one after another, until the signal aborts, or after one run with once. Returns the exit
// code: 0 unless a task failed on this machine or a run that was asked for could not be helped.
export async function runLocalWorker(given: LocalWorkerOptions): Promise<number> {
  const options = { ...given, root: validate(given) };
  const { github, log, signal, once, pollMs, lease } = options;
  const login = options.login ?? (await github.login());
  const skipped = new Map<string, Reason>();
  const filter = options.filter;
  if (filter !== undefined && options.run === undefined) log(describeFilter(filter, login));
  // What the filter needs from GitHub, which does not change while the local worker waits.
  let defaultBranch: string | undefined;
  const authors = new Map<number, string>();
  const qualify = async (run: Run): Promise<boolean> => {
    if (filter === undefined) return true;
    if (!filter.events.includes(run.event)) return false;
    if (!filter.defaultBranch) {
      defaultBranch ??= await github.defaultBranch(options.repository);
      if (run.branch === defaultBranch) return false;
    }
    if (filter.authors === 'any') return true;
    const allowed = [login.toLowerCase(), ...filter.authors];
    if (!allowed.includes(run.actor.toLowerCase())) return false;
    // A pull request is by the person who opened it, whoever started its run.
    if (run.event === 'pull_request') {
      const [number] = run.pulls;
      if (number === undefined) return false;
      if (!authors.has(number)) authors.set(number, await github.pullAuthor(options.repository, number));
      return allowed.includes(authors.get(number)!.toLowerCase());
    }
    return true;
  };
  let last = '';
  let failed = false;
  const say = (text: string): void => {
    if (text !== last) log((last = text));
  };
  while (!signal.aborted) {
    const found = await find(options, login, skipped, qualify);
    if ('reason' in found) {
      if (found.reason.final && options.run !== undefined) throw new Error(found.reason.text);
      say(found.reason.text);
      await waitFor(pollMs, signal);
      continue;
    }
    last = '';
    const { run } = found.found;
    skipped.set(key(run), { final: true, helped: true, text: `Run ${run.id} has been helped.` });
    log(`Helping run ${run.id} of ${options.repository}, attempt ${run.attempt}, as ${login}.`);
    let outcome: string[] | 'interrupted';
    try {
      outcome = await help(options, login, found.found);
    } catch (error) {
      if (once || options.run !== undefined) throw error;
      log(`Could not help run ${run.id}: ${message(error)}`);
      failed = true;
      continue;
    }
    if (outcome === 'interrupted') {
      log(
        `Stopped. The batch that was running goes back to the queue when its lease ends, in about ${lease.leaseSeconds} seconds.`,
      );
      break;
    }
    failed ||= outcome.length > 0;
    // A run that the user named is the only one that they asked for.
    if (once || options.run !== undefined) break;
    say('Waiting for the next run.');
  }
  return failed ? 1 : 0;
}

// Sleeps until the time is up or the signal aborts.
async function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await Promise.race([
    sleep(ms),
    new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
  ]);
}
