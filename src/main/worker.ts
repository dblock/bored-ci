import { fileURLToPath } from 'node:url';
import * as core from '@actions/core';
import { message } from '../client.js';
import { runTasks } from '../commands.js';
import { coordinatorDone, discoverEndpoint } from '../endpoint.js';
import { openPassage, type Passage } from '../gate.js';
import { parseInteger, parseName, parseRunner } from '../inputs.js';
import { audience, requestToken } from '../oidc.js';
import { Server } from '../serve.js';
import { findStore } from '../stores/index.js';
import { work } from '../worker.js';

async function main(): Promise<void> {
  const name = parseName(core.getInput('name'));
  const runner = parseRunner(core.getInput('run'), core.getInput('serve'));
  const waitSeconds = parseInteger('wait', core.getInput('wait'), 1);
  // A runner that starts once loads while the worker waits for the queue, and every batch then skips its start-up.
  const server =
    runner.kind === 'serve'
      ? new Server(runner.command, {
          // The adapters next to the bundled action, in worker/adapters.
          env: { ...process.env, BORED_CI_ADAPTERS: fileURLToPath(new URL('../adapters', import.meta.url)) },
          log: core.info,
        })
      : undefined;
  const ready = server?.start();
  ready?.catch(() => {});
  try {
    await runQueue(name, waitSeconds, runner.command, server, ready);
  } finally {
    const status = await server?.stop();
    if (status) core.warning(`The serve command exited with ${status} after the last batch.`);
  }
}

async function runQueue(
  name: string,
  waitSeconds: number,
  run: string,
  server: Server | undefined,
  ready: Promise<void> | undefined,
): Promise<void> {
  const endpoint = await discoverEndpoint(name, waitSeconds * 1000, 5_000, core.info);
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
      info: { job: process.env.GITHUB_JOB ?? '', runner: process.env.RUNNER_NAME ?? '' },
      run: (tasks) => {
        ran += tasks.length;
        return core.group(tasks.join(' '), async () =>
          server ? server.run(tasks) : (await runTasks(run, tasks)) ? [] : tasks,
        );
      },
      heartbeatSeconds: 30,
      heartbeatIntervalMs: 10_000,
      pollMs: 2_000,
      log: core.info,
    });
    core.setOutput('tasks', result.tasks.length);
    core.info(`Worker ${result.id} ran ${result.tasks.length} task(s).`);
    if (result.failed.length > 0) {
      core.setFailed(`${result.failed.length} task(s) failed: ${result.failed.join(', ')}.`);
    }
  } catch (error) {
    // A worker that registers just as the coordinator stops has run nothing and loses the queue, which is not a failure.
    if (ran === 0 && (await coordinatorDone(name))) return nothingLeft();
    throw error;
  } finally {
    queue.close();
    passage?.close();
  }
}

// A worker that starts after the coordinator finished has nothing to run, which is not a failure.
function nothingLeft(): void {
  core.setOutput('tasks', 0);
  core.info('The coordinator already finished every task, so this worker has nothing to run.');
}

main().catch((error: unknown) => core.setFailed(message(error)));
