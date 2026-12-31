import * as artifact from '@actions/artifact';
import * as core from '@actions/core';
import { actionsKeyCache, HostFailedError, joinChannel, type JoinedChannel } from 'actions-tunnel';
import { ARTIFACTS, ArtifactLink, ArtifactQueue, ArtifactRegistry } from '../artifact-transport.js';
import { message, runAttempt, sleep } from '../util.js';
import { runTasks } from '../commands.js';
import { awaitCoordinator } from '../coordinator-job.js';
import {
  checkProtocol,
  discoverEndpoint,
  EVERY_QUEUE,
  finishedQueues,
  waitedOut,
  previousResults,
  SCOPE,
  STORE_SERVICE,
} from '../endpoint.js';
import { GithubApi, type JobState } from '../github.js';
import {
  adaptersDirectory,
  parseInteger,
  parseLease,
  parseName,
  parseCustomRunner,
  parseOptionalInteger,
  parseOptionalName,
  parseProcesses,
  parseReproduction,
  parseRunner,
  type Lease,
} from '../inputs.js';
import { queueKey, type QueueSettings, type WorkerQueue, type WorkerRegistry } from '../queue.js';
import type { Reproduction } from '../reproduce.js';
import { processEnv, tagged } from '../processes.js';
import { disagreement, parseSettings } from '../settings.js';
import { Server, type Ran } from '../serve.js';
import { findStore } from '../stores/index.js';
import { replay, work } from '../worker.js';

// How often a worker that stands by asks for tasks through the run's artifacts.
const ARTIFACTS_POLL_MS = 15_000;

async function main(): Promise<void> {
  // The coordinator's id is the coordinator input, or else the name input, as it is the coordinator's.
  const id = parseOptionalName(core.getInput('coordinator'), 'coordinator') ?? parseName(core.getInput('name'));
  const group = parseOptionalName(core.getInput('queue'), 'queue');
  const settings = parseSettings((name) => core.getInput(name), group);
  const custom = parseCustomRunner(core.getInput('runner'), process.cwd(), process.env.GITHUB_WORKSPACE);
  const runner = parseRunner(core.getInput('run'), core.getInput('serve'), custom);
  const reproduction = parseReproduction(core.getInput('run'), core.getInput('serve'), custom);
  const lease = parseLease(core.getInput('lease'), core.getInput('heartbeat'));
  const waitSeconds = parseInteger('wait', core.getInput('wait'), 1);
  const replaySeconds = parseInteger('replay', core.getInput('replay'), 0);
  const count = parseProcesses(core.getInput('processes'));
  if (count > 1) core.info(`This worker runs batches in ${count} processes.`);
  // Each process knows which one it is, and with several, each line that one prints or that is about it says so.
  const processes = Array.from({ length: count }, (_, index): Process => {
    const say = count > 1 ? (line: string) => core.info(tagged(index + 1, line)) : core.info;
    return { env: processEnv(process.env, index + 1, count), say, ...(count > 1 && { output: say }) };
  });
  // A runner that starts once loads while the worker waits for the queue, and every batch then skips its start-up.
  const servers =
    runner.kind === 'serve'
      ? processes.map(
          ({ env, say, output }) =>
            new Server(runner.command, {
              // The adapters in worker/adapters, which the bundled action finds from where it runs.
              env: { ...env, BORED_CI_ADAPTERS: adaptersDirectory(import.meta.url) },
              log: say,
              ...(output && { output }),
            }),
        )
      : undefined;
  const ready = servers && Promise.all(servers.map((server) => server.start())).then(() => undefined);
  ready?.catch(() => {});
  try {
    await runQueue({
      id,
      group,
      settings,
      waitSeconds,
      replaySeconds,
      lease,
      run: runner.command,
      reproduction,
      processes,
      servers,
      ready,
    });
  } finally {
    const statuses = await Promise.all((servers ?? []).map((server) => server.stop()));
    // Such as when a hook that the runner runs once, after every batch, failed.
    const status = statuses.find((exited) => exited);
    if (status) core.setFailed(`The serve command exited with ${status} after the last batch.`);
  }
}

// One of the processes that a worker runs batches in: its environment, how to log about it, and where what it prints
// goes when the worker has several.
interface Process {
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  output?: (line: string) => void;
}

// What a worker runs: the queue that it names, if any, of the coordinator with an id, with the settings it gives for
// it, how long it waits for the coordinator, or for one to replay the failed tasks of, the processes that it runs
// batches in, and its run command, or else the runner that it started for each process and when they are ready, and how
// its batches run again.
interface Job {
  id: string;
  group: string | undefined;
  settings: QueueSettings;
  waitSeconds: number;
  replaySeconds: number;
  lease: Lease;
  run: string;
  reproduction: Reproduction;
  processes: Process[];
  servers: Server[] | undefined;
  ready: Promise<void> | undefined;
}

// The coordinator's job, when the coordinator-job input names it, and how to ask GitHub what it is doing.
function coordinatorJob(attempt: number): { name: string; state: () => Promise<JobState> } | undefined {
  const name = core.getInput('coordinator-job');
  if (name === '') return undefined;
  const { GITHUB_REPOSITORY: repo = '', GITHUB_RUN_ID: run = '', GITHUB_API_URL: apiUrl } = process.env;
  const github = new GithubApi({ token: core.getInput('github-token'), ...(apiUrl && { apiUrl }) });
  return { name, state: () => github.jobState(repo, Number(run), attempt, name) };
}

async function runQueue(job: Job): Promise<void> {
  const { id, group, settings, waitSeconds, replaySeconds, lease, run, reproduction, processes, servers, ready } = job;
  const jobs = parseOptionalInteger('jobs', core.getInput('jobs'), 1);
  const runBatch = async (tasks: string[], process = 1): Promise<Ran> => {
    const { env, say, output } = processes[process - 1]!;
    const batch = async (): Promise<Ran> => {
      if (servers) return servers[process - 1]!.runTimed(tasks);
      return { failed: (await runTasks(run, tasks, { env, ...(output && { output }) })) ? [] : tasks };
    };
    // Batches that run at once cannot each have a group in the log, so each says when it starts and what failed in it.
    if (processes.length === 1) return core.group(tasks.join(' '), batch);
    say(`Running ${tasks.join(' ')}.`);
    const ran = await batch();
    if (ran.failed.length > 0) say(`${ran.failed.length} task(s) failed: ${ran.failed.join(', ')}.`);
    return ran;
  };
  // Re-running only failed jobs does not run a coordinator that passed again, so after a short wait for one that
  // does run, the worker replays the tasks that failed in that coordinator's attempt. With no results to replay, say
  // of a queue that started after that coordinator finished, it fails after the short wait and says to re-run all jobs.
  const attempt = Number(runAttempt());
  const previous =
    attempt > 1 ? await previousResults(id, attempt, core.info, undefined, queueKey(id, group, '-')) : undefined;
  let endpoint;
  try {
    const replays = previous && !previous.coordinatorFailed;
    const job = coordinatorJob(attempt);
    endpoint = await awaitCoordinator({
      id,
      discover: (timeoutMs, intervalMs, log) => discoverEndpoint(id, timeoutMs, intervalMs, log),
      seconds: replays ? replaySeconds : waitSeconds,
      input: replays ? 'replay' : 'wait',
      ...(job && { job }),
      log: core.info,
      warn: core.warning,
    });
  } catch (error) {
    if (!previous || error instanceof HostFailedError) throw error;
    if (!previous.results) {
      throw new Error(
        `No coordinator started within ${replaySeconds} second(s) in attempt ${attempt}, and the one of attempt ${previous.attempt} passed without results of this worker's queue to replay. Re-run all jobs, or raise the replay input if a coordinator was still starting.`,
        { cause: error },
      );
    }
    core.info(
      `No coordinator runs in attempt ${attempt}, so this worker replays the failed tasks of attempt ${previous.attempt}.`,
    );
    await ready;
    const result = await replay(previous.results, runBatch);
    return report(result.tasks, result.failed, `This worker replayed ${result.tasks.length} task(s).`);
  }
  checkProtocol(endpoint);
  // Whether the coordinator finished this worker's queue, which leaves nothing to run, or finished without it.
  const done = async (): Promise<boolean> => {
    const finished = await finishedQueues(id);
    if (finished === undefined) return false;
    // A coordinator that failed without finishing a queue or timing out leaves nothing to say about this one.
    if (finished.passed === false && !finished.timedOut && finished.queues.length === 0) return false;
    if (finished.queues === EVERY_QUEUE || finished.queues.includes(group ?? '')) return true;
    throw new Error(missed(group, finished));
  };
  if (await done()) return nothingLeft();
  const store = findStore(endpoint.store);
  let channel: JoinedChannel | undefined;
  let link: ArtifactLink | undefined;
  let queue: WorkerQueue;
  try {
    if (endpoint.transport === ARTIFACTS) {
      core.info(`Reaching the coordinator's ${store.name} store through the run's artifacts.`);
      // While it waits for an answer, the worker checks whether the coordinator finished without it, which fails with
      // the reason when the coordinator finished without this worker's queue.
      link = new ArtifactLink({
        id,
        artifacts: new artifact.DefaultArtifactClient(),
        gone: done,
        warn: core.warning,
        ...(endpoint.beats && { beats: true }),
        ...(endpoint.copies && { copies: true }),
      });
      if (group !== undefined) await join(new ArtifactRegistry(link), id, group, settings);
      queue = new ArtifactQueue(link, queueKey(id, group, '/'));
    } else {
      core.info(`Connecting to the coordinator's ${store.name} store at ${endpoint.host}:${endpoint.port}.`);
      channel = await joinChannel(endpoint, {
        id,
        keyCache: actionsKeyCache,
        log: core.info,
        hide: core.setSecret,
        scope: SCOPE,
        services: [STORE_SERVICE],
      });
      const address = channel.services[STORE_SERVICE]!;
      if (group !== undefined) await join(await store.workerRegistry(address, id, 60_000), id, group, settings);
      queue = await store.worker(address, queueKey(id, group, '/'), 60_000);
    }
  } catch (error) {
    channel?.close();
    link?.close();
    // The coordinator may have finished while this worker was connecting.
    if (await done()) return nothingLeft();
    throw error;
  }
  let ran = 0;
  try {
    await ready;
    const result = await work(queue, {
      info: {
        job: process.env.GITHUB_JOB ?? '',
        runner: process.env.RUNNER_NAME ?? '',
        reproduction,
        ...(jobs === undefined ? {} : { jobs }),
        ...(processes.length > 1 && { processes: processes.length }),
      },
      run: (tasks, process) => {
        ran += tasks.length;
        return runBatch(tasks, process);
      },
      heartbeatSeconds: lease.leaseSeconds,
      heartbeatIntervalMs: lease.heartbeatMs,
      // Each poll through the run's artifacts costs uploads and round trips of seconds, so it comes less often.
      pollMs: link ? ARTIFACTS_POLL_MS : 2_000,
      log: core.info,
    });
    report(result.tasks, result.failed, `Worker ${result.id} ran ${result.tasks.length} task(s).`);
  } catch (error) {
    // A worker that registers just as the coordinator stops has run nothing and loses the queue, which is not a failure.
    if (ran === 0 && (await done())) return nothingLeft();
    throw error;
  } finally {
    queue.close();
    channel?.close();
    link?.close();
  }
}

// What a coordinator that is done says about why it left a queue out: that it timed out, and whether the wait for
// queues that its queue-wait sets was what ran out.
interface Missed {
  timedOut: boolean;
  waited: boolean;
}

// Why a worker whose queue the coordinator finished without cannot run.
function missed(group: string | undefined, { timedOut, waited }: Missed): string {
  if (waited) {
    return group === undefined
      ? 'The coordinator stopped waiting for queues after its queue-wait, and this worker names none; raise its queue-wait input, or run the workflow again.'
      : `The coordinator stopped waiting for the ${group} queue to start after its queue-wait; raise its queue-wait input, or run the workflow again.`;
  }
  if (group === undefined && timedOut)
    return 'The coordinator timed out before it heard from every queue, and this worker names none; raise its timeout input, or run the workflow again.';
  if (group === undefined)
    return 'The coordinator finished the queues that its workers named, and this worker names none; set its queue input.';
  return timedOut
    ? `The coordinator timed out before any worker of the ${group} queue started; raise its timeout input, or run the workflow again.`
    : `The coordinator finished without the ${group} queue, whose workers started after its other queues were done; set the coordinator's queues input to the number of queues, or, on a rerun, its queue-wait input to a longer wait.`;
}

// Asks the coordinator's registry for the queue that this worker names, with the settings it gives for it, and waits
// until it has filled it. The first worker's settings fill the queue, so a worker that gives others cannot work in it.
async function join(registry: WorkerRegistry, id: string, group: string, settings: QueueSettings): Promise<void> {
  try {
    const deadline = Date.now() + 120_000;
    // Together, since each waits for an answer: a queue that other workers joined before is ready.
    const [answer, filled] = await Promise.all([registry.join(group, settings), registry.isReady(group)]);
    if (!answer.joined) {
      throw new Error(
        answer.reason === 'finished'
          ? missed(group, { timedOut: false, waited: await waitedOut(id) })
          : `The coordinator has as many queues as its queues input says, ${answer.queues.join(', ')}, so it has none for ${group}.`,
      );
    }
    const differs = disagreement(group, settings, answer.settings);
    if (differs !== undefined) throw new Error(differs);
    while (!filled && !(await registry.isReady(group))) {
      if (Date.now() >= deadline)
        throw new Error(`The coordinator did not fill the ${group} queue within 120 seconds.`);
      await sleep(250);
    }
  } finally {
    registry.close();
  }
}

// Sets the tasks output and fails the job when any task failed.
function report(tasks: string[], failed: string[], line: string): void {
  core.setOutput('tasks', tasks.length);
  core.info(line);
  if (failed.length > 0) core.setFailed(`${failed.length} task(s) failed: ${failed.join(', ')}.`);
}

// A worker that starts after the coordinator finished has nothing to run, which is not a failure.
function nothingLeft(): void {
  core.setOutput('tasks', 0);
  core.info('The coordinator already finished every task, so this worker has nothing to run.');
}

// Settles when the worker is done, for whoever imports it, such as its tests.
export const finished: Promise<void> = main().catch((error: unknown) => core.setFailed(message(error)));
