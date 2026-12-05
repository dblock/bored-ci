import * as core from '@actions/core';
import { message } from '../client.js';
import { runTasks } from '../commands.js';
import {
  coordinatorDone,
  CoordinatorFailedError,
  discoverEndpoint,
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
  parseRunner,
} from '../inputs.js';
import { audience, requestToken } from '../oidc.js';
import { Server } from '../serve.js';
import { findStore } from '../stores/index.js';
import { replay, work } from '../worker.js';

async function main(): Promise<void> {
  const name = parseName(core.getInput('name'));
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
    await runQueue(name, waitSeconds, replaySeconds, runner.command, server, ready);
  } finally {
    const status = await server?.stop();
    // Such as when a hook that the runner runs once, after every batch, failed.
    if (status) core.setFailed(`The serve command exited with ${status} after the last batch.`);
  }
}

async function runQueue(
  name: string,
  waitSeconds: number,
  replaySeconds: number,
  run: string,
  server: Server | undefined,
  ready: Promise<void> | undefined,
): Promise<void> {
  const jobs = parseOptionalInteger('jobs', core.getInput('jobs'), 1);
  const runBatch = (tasks: string[]): Promise<string[]> =>
    core.group(tasks.join(' '), async () => (server ? server.run(tasks) : (await runTasks(run, tasks)) ? [] : tasks));
  // Re-running only failed jobs does not run a coordinator that finished again, so after a short wait for one that
  // does run, the worker replays the tasks that failed in that coordinator's attempt.
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT ?? '1');
  const previous = attempt > 1 ? await previousResults(name, attempt, core.info) : undefined;
  let endpoint;
  try {
    endpoint = await discoverEndpoint(name, (previous ? replaySeconds : waitSeconds) * 1000, pollInterval, core.info);
  } catch (error) {
    if (!previous || error instanceof CoordinatorFailedError) throw error;
    core.info(
      `No coordinator runs in attempt ${attempt}, so this worker replays the failed tasks of attempt ${previous.attempt}.`,
    );
    await ready;
    const result = await replay(previous.results, runBatch);
    return report(result.tasks, result.failed, `This worker replayed ${result.tasks.length} task(s).`);
  }
  if (await coordinatorDone(name)) return nothingLeft();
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
    queue = await store.connect(passage ?? endpoint, name, 60_000);
  } catch (error) {
    passage?.close();
    // The coordinator may have finished while this worker was connecting.
    if (await coordinatorDone(name)) return nothingLeft();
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
    if (ran === 0 && (await coordinatorDone(name))) return nothingLeft();
    throw error;
  } finally {
    queue.close();
    passage?.close();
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
