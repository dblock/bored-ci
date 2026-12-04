import * as core from '@actions/core';
import { message } from '../client.js';
import { listTasks } from '../commands.js';
import { coordinate } from '../coordinator.js';
import { publishDone, publishEndpoint, publishFailure } from '../endpoint.js';
import { parseInteger, parseName, parseOptionalInteger } from '../inputs.js';
import type { Queue } from '../queue.js';
import { startContainer, stopContainer, type Container } from '../stores/container.js';
import { parseStore } from '../stores/index.js';
import { renderSummary } from '../summary.js';
import { parseTunnel, type Tunnel } from '../tunnels/index.js';

// Whether workers have been told where the queue is, or else that the coordinator failed.
let published = false;

async function main(name: string): Promise<void> {
  const list = core.getInput('list', { required: true });
  const workers = parseOptionalInteger('workers', core.getInput('workers'), 1);
  const batchSize = parseInteger('batch-size', core.getInput('batch-size'), 1);
  const retries = parseInteger('retries', core.getInput('retries'), 0);
  const timeoutMinutes = parseInteger('timeout-minutes', core.getInput('timeout-minutes'), 1);
  const store = parseStore(core.getInput('store'));
  const { kind, server } = parseTunnel(core.getInput('tunnel'));
  if (kind.expiresMinutes !== undefined && timeoutMinutes >= kind.expiresMinutes) {
    core.warning(
      `Free ${kind.name} tunnels close after ${kind.expiresMinutes} minutes, so workers lose the queue if they run longer than that.`,
    );
  }

  const tasks = await listTasks(list);
  core.info(`Found ${tasks.length} task(s).`);

  let container: Container | undefined;
  let tunnel: Tunnel | undefined;
  const queues: Queue[] = [];
  try {
    container = await startContainer(store.image, store.kind.port);
    core.info(`Started ${store.image} in container ${container.container}.`);
    const queue = await store.kind.connect(container, name, 60_000);
    queues.push(queue);
    await queue.fill(tasks, { batchSize, retries });

    tunnel = await kind.open(container.port, server, 60_000);
    // Workers connect the same way, so the queue must answer through the tunnel before they are told about it.
    queues.push(await store.kind.connect(tunnel, name, 60_000));
    const endpoint = `${tunnel.host}:${tunnel.port}`;
    core.info(`The ${store.kind.name} store is reachable through ${kind.name} at ${endpoint}.`);
    core.setOutput('endpoint', endpoint);
    core.setOutput('tasks', tasks.length);
    await publishEndpoint(name, store.kind.name, tunnel);
    published = true;

    const outcome = await coordinate(queue, { workers, timeoutMs: timeoutMinutes * 60_000, log: core.info });
    const summary = await queue.summary();
    await core.summary.addRaw(renderSummary(summary, tasks.length)).write();
    if (outcome.ok) {
      // Workers that start after this find the queue gone, so tell them first that there is nothing left to do.
      await publishDone(name).catch((error: unknown) => core.warning(message(error)));
      core.info(outcome.message);
    } else core.setFailed(outcome.message);
  } finally {
    queues.forEach((queue) => queue.close());
    tunnel?.stop();
    if (container) await stopContainer(container).catch((error: unknown) => core.warning(message(error)));
  }
}

async function run(): Promise<void> {
  const name = parseName(core.getInput('name'));
  try {
    await main(name);
  } catch (error) {
    core.setFailed(message(error));
    if (!published) await publishFailure(name, message(error));
  }
}

run().catch((error: unknown) => core.setFailed(message(error)));
