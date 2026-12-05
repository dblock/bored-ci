import * as core from '@actions/core';
import { message, sleep, type Endpoint } from '../client.js';
import { runTasks } from '../commands.js';
import {
  CoordinatorFailedError,
  discoverEndpoint,
  EVERY_QUEUE,
  finishedQueues,
  pollInterval,
  previousResults,
} from '../endpoint.js';
import { openPassage, type Passage } from '../gate.js';
import {
  adaptersDirectory,
  parseInteger,
  parseName,
  parseCustomRunner,
  parseOptionalInteger,
  parseOptionalName,
  parseRunner,
} from '../inputs.js';
import { audience, requestToken } from '../oidc.js';
import { queueKey, type QueueSettings } from '../queue.js';
import { disagreement, parseSettings } from '../settings.js';
import { Server } from '../serve.js';
import { findStore, type StoreKind } from '../stores/index.js';
import { replay, work } from '../worker.js';

async function main(): Promise<void> {
  // The coordinator's id is the coordinator input, or else the name input, as it is the coordinator's.
  const id = parseOptionalName(core.getInput('coordinator'), 'coordinator') ?? parseName(core.getInput('name'));
  const group = parseOptionalName(core.getInput('queue'), 'queue');
  const settings = parseSettings((name) => core.getInput(name), group);
  const custom = parseCustomRunner(core.getInput('runner'), process.cwd(), process.env.GITHUB_WORKSPACE);
  const runner = parseRunner(core.getInput('run'), core.getInput('serve'), custom);
  const waitSeconds = parseInteger('wait', core.getInput('wait'), 1);
  const replaySeconds = parseInteger('replay', core.getInput('replay'), 0);
  // A runner that starts once loads while the worker waits for the queue, and every batch then skips its start-up.
  const server =
    runner.kind === 'serve'
      ? new Server(runner.command, {
          // The adapters in worker/adapters, which the bundled action finds from where it runs.
          env: { ...process.env, BORED_CI_ADAPTERS: adaptersDirectory(import.meta.url) },
          log: core.info,
        })
      : undefined;
  const ready = server?.start();
  ready?.catch(() => {});
  try {
    await runQueue({ id, group, settings, waitSeconds, replaySeconds, run: runner.command, server, ready });
  } finally {
    const status = await server?.stop();
    // Such as when a hook that the runner runs once, after every batch, failed.
    if (status) core.setFailed(`The serve command exited with ${status} after the last batch.`);
  }
}

// What a worker runs: the queue that it names, if any, of the coordinator with an id, with the settings it gives for
// it, how long it waits for the coordinator, or for one to replay the failed tasks of, and its run command, or else
// the runner that it started and when that is ready.
interface Job {
  id: string;
  group: string | undefined;
  settings: QueueSettings;
  waitSeconds: number;
  replaySeconds: number;
  run: string;
  server: Server | undefined;
  ready: Promise<void> | undefined;
}

async function runQueue({ id, group, settings, waitSeconds, replaySeconds, run, server, ready }: Job): Promise<void> {
  const jobs = parseOptionalInteger('jobs', core.getInput('jobs'), 1);
  const runBatch = (tasks: string[]): Promise<string[]> =>
    core.group(tasks.join(' '), async () => (server ? server.run(tasks) : (await runTasks(run, tasks)) ? [] : tasks));
  // Re-running only failed jobs does not run a coordinator that finished again, so after a short wait for one that
  // does run, the worker replays the tasks that failed in that coordinator's attempt.
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT ?? '1');
  const previous =
    attempt > 1 ? await previousResults(id, attempt, core.info, undefined, queueKey(id, group, '-')) : undefined;
  let endpoint;
  try {
    endpoint = await discoverEndpoint(id, (previous ? replaySeconds : waitSeconds) * 1000, pollInterval, core.info);
  } catch (error) {
    if (!previous || error instanceof CoordinatorFailedError) throw error;
    core.info(
      `No coordinator runs in attempt ${attempt}, so this worker replays the failed tasks of attempt ${previous.attempt}.`,
    );
    await ready;
    const result = await replay(previous.results, runBatch);
    return report(result.tasks, result.failed, `This worker replayed ${result.tasks.length} task(s).`);
  }
  // Whether the coordinator finished this worker's queue, which leaves nothing to run, or finished without it.
  const done = async (): Promise<boolean> => {
    const finished = await finishedQueues(id);
    if (finished === undefined) return false;
    if (finished === EVERY_QUEUE || finished.includes(group ?? '')) return true;
    throw new Error(missed(group));
  };
  if (await done()) return nothingLeft();
  const store = findStore(endpoint.store);
  core.info(`Connecting to the coordinator's ${store.name} store at ${endpoint.host}:${endpoint.port}.`);
  let passage: Passage | undefined;
  let queue;
  try {
    if (endpoint.auth === 'oidc') {
      passage = await openPassage(endpoint, (challenge) => requestToken(audience(challenge)), { log: core.info });
      // Fails with the gate's reason, which connecting to the passage would hide behind its retries.
      await passage.check();
    }
    if (group !== undefined) await join(store, passage ?? endpoint, id, group, settings);
    queue = await store.connect(passage ?? endpoint, queueKey(id, group, '/'), 60_000);
  } catch (error) {
    passage?.close();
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
        ...(jobs === undefined ? {} : { jobs }),
      },
      run: (tasks) => {
        ran += tasks.length;
        return runBatch(tasks);
      },
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 10_000,
      pollMs: 2_000,
      log: core.info,
    });
    report(result.tasks, result.failed, `Worker ${result.id} ran ${result.tasks.length} task(s).`);
  } catch (error) {
    // A worker that registers just as the coordinator stops has run nothing and loses the queue, which is not a failure.
    if (ran === 0 && (await done())) return nothingLeft();
    throw error;
  } finally {
    queue.close();
    passage?.close();
  }
}

// Why a worker whose queue the coordinator finished without cannot run.
function missed(group: string | undefined): string {
  return group === undefined
    ? 'The coordinator finished the queues that its workers named, and this worker names none; set its queue input.'
    : `The coordinator finished without the ${group} queue, whose workers started after its other queues were done; set the coordinator's queues input to the number of queues.`;
}

// Asks the coordinator for the queue that this worker names, with the settings it gives for it, and waits until it
// has filled it. The first worker's settings fill the queue, so a worker that gives others cannot work in it.
async function join(
  store: StoreKind,
  endpoint: Endpoint,
  id: string,
  group: string,
  settings: QueueSettings,
): Promise<void> {
  const registry = await store.registry(endpoint, id, 60_000);
  try {
    const answer = await registry.join(group, settings);
    if (!answer.joined) {
      throw new Error(
        answer.reason === 'finished'
          ? missed(group)
          : `The coordinator has as many queues as its queues input says, ${answer.queues.join(', ')}, so it has none for ${group}.`,
      );
    }
    const differs = disagreement(group, settings, answer.settings);
    if (differs !== undefined) throw new Error(differs);
    const deadline = Date.now() + 120_000;
    while (!(await registry.isReady(group))) {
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

main().catch((error: unknown) => core.setFailed(message(error)));
