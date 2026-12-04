import * as core from '@actions/core';
import { connect, message, waitForPing } from '../client.js';
import { listTasks } from '../commands.js';
import { coordinate } from '../coordinator.js';
import { publishEndpoint, publishFailure } from '../endpoint.js';
import { parseInteger, parseName } from '../inputs.js';
import { Queue } from '../queue.js';
import { startStore, stopStore, type Store } from '../store.js';
import { renderSummary } from '../summary.js';
import { openTunnel, parseTunnel, PINGGY_MINUTES, type Tunnel } from '../tunnel.js';

// Whether workers have been told where the queue is, or else that the coordinator failed.
let published = false;

async function main(name: string): Promise<void> {
  const list = core.getInput('list', { required: true });
  const workers = parseInteger('workers', core.getInput('workers', { required: true }), 1);
  const batchSize = parseInteger('batch-size', core.getInput('batch-size'), 1);
  const retries = parseInteger('retries', core.getInput('retries'), 0);
  const timeoutMinutes = parseInteger('timeout-minutes', core.getInput('timeout-minutes'), 1);
  const image = core.getInput('image');
  const port = parseInteger('port', core.getInput('port'), 1);
  const kind = parseTunnel(core.getInput('tunnel'));
  if (kind === 'pinggy' && timeoutMinutes >= PINGGY_MINUTES) {
    core.warning(
      `Free Pinggy tunnels close after ${PINGGY_MINUTES} minutes, so workers lose the queue if they run longer than that.`,
    );
  }

  const tasks = await listTasks(list);
  core.info(`Found ${tasks.length} task(s).`);

  let store: Store | undefined;
  let tunnel: Tunnel | undefined;
  const clients: ReturnType<typeof connect>[] = [];
  try {
    store = await startStore(image, port);
    core.info(`Started ${image} in container ${store.container}.`);
    const client = connect(store);
    clients.push(client);
    await waitForPing(client, 60_000);
    const queue = new Queue(client, name);
    await queue.fill(tasks, { batchSize, retries });

    tunnel = await openTunnel(kind, store.port, {
      boreVersion: core.getInput('bore-version'),
      boreServer: core.getInput('bore-server'),
      pinggyServer: core.getInput('pinggy-server'),
      timeoutMs: 60_000,
    });
    const remote = connect(tunnel);
    clients.push(remote);
    await waitForPing(remote, 60_000);
    const endpoint = `${tunnel.host}:${tunnel.port}`;
    core.info(`Valkey is reachable through ${kind} at ${endpoint}.`);
    core.setOutput('endpoint', endpoint);
    core.setOutput('tasks', tasks.length);
    await publishEndpoint(name, tunnel);
    published = true;

    const blocking = client.duplicate();
    clients.push(blocking);
    const outcome = await coordinate(queue, blocking, { workers, timeoutMs: timeoutMinutes * 60_000, log: core.info });
    const summary = await queue.summary();
    await core.summary.addRaw(renderSummary(summary, tasks.length)).write();
    if (outcome.ok) core.info(outcome.message);
    else core.setFailed(outcome.message);
  } finally {
    clients.forEach((client) => client.disconnect());
    tunnel?.stop();
    if (store) await stopStore(store).catch((error: unknown) => core.warning(message(error)));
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
