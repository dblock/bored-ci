import * as actionsCache from '@actions/cache';
import * as core from '@actions/core';
import { message } from '../client.js';
import { listTasks } from '../commands.js';
import { listCommand } from '../runners.js';
import { coordinate } from '../coordinator.js';
import { publishDone, publishEndpoint, publishFailure, publishResults } from '../endpoint.js';
import { openGate, openPassage, type Gate, type Passage } from '../gate.js';
import { orderByTimings, recordTimings, type Cache } from '../history.js';
import {
  parseAuth,
  parseBatch,
  parseCustomRunner,
  parseInteger,
  parseName,
  parseOptionalInteger,
  parseStandby,
  parseTimings,
} from '../inputs.js';
import { audience, canRequestToken, requestToken, runClaims, verifier } from '../oidc.js';
import type { Queue } from '../queue.js';
import { freePort, pullImage, startContainer, stopContainer, type Container } from '../stores/container.js';
import { busySeconds, renderPhases, Stopwatch } from '../phases.js';
import { parseStore } from '../stores/index.js';
import { renderSummary } from '../summary.js';
import { parseTunnel, type Tunnel } from '../tunnels/index.js';

const cache: Cache = {
  available: () => actionsCache.isFeatureAvailable(),
  restore: (paths, key, prefixes) => actionsCache.restoreCache(paths, key, prefixes),
  save: (paths, key) => actionsCache.saveCache(paths, key),
};

const log = { info: (line: string) => core.info(line), warning: (line: string) => core.warning(line) };

// Whether workers have been told where the queue is, or else that the coordinator failed.
let published = false;

async function main(name: string): Promise<void> {
  const stopwatch = new Stopwatch();
  const input = core.getInput('list', { required: true });
  const custom = parseCustomRunner(core.getInput('runner'), process.cwd(), process.env.GITHUB_WORKSPACE);
  const list = await listCommand(input, process.cwd(), custom);
  const workers = parseOptionalInteger('workers', core.getInput('workers'), 1);
  const batching = parseBatch(core.getInput('batch'));
  const retries = parseInteger('retries', core.getInput('retries'), 0);
  const bail = parseInteger('bail', core.getInput('bail') || '0', 0);
  const standby = parseStandby(core.getInput('standby') || '1', workers);
  const timeoutSeconds = parseInteger('timeout', core.getInput('timeout'), 1);
  const store = parseStore(core.getInput('store'));
  const { kind, server } = parseTunnel(core.getInput('tunnel'));
  const auth = parseAuth(core.getInput('auth'));
  // Fixed batches hold as many tasks as they are told to, so only auto and time batches use timings.
  const prefix = parseTimings(core.getInput('timings'));
  const timed = prefix !== undefined && batching.kind !== 'fixed' ? `${prefix}-${name}` : undefined;
  if (kind.expiresMinutes !== undefined && timeoutSeconds >= kind.expiresMinutes * 60) {
    core.warning(
      `Free ${kind.name} tunnels close after ${kind.expiresMinutes} minutes, so workers lose the queue if they run longer than that.`,
    );
  }

  // The store, the tunnel and the list of tasks do not wait for each other: the store listens on a port chosen before
  // it starts, so that the gate and the tunnel can open in front of it while its image downloads and the tasks list.
  let container: Container | undefined;
  let tunnel: Tunnel | undefined;
  let gate: Gate | undefined;
  let passage: Passage | undefined;
  const queues: Queue[] = [];
  const port = await freePort();
  const starting = stopwatch
    .time(
      'pull',
      // An image that only this machine has cannot be pulled, and starts all the same.
      pullImage(store.image).catch(() => undefined),
    )
    .then(() => stopwatch.time('store', startContainer(store.image, store.kind.port, port)))
    .then((started) => (container = started));
  // Jobs get OIDC tokens only with the id-token: write permission, which pull requests from forks never get, so the
  // coordinator puts a gate in front of the store only when asked to and it can get a token itself.
  const oidc = auth === 'oidc' && canRequestToken();
  const opening = (async () => {
    if (oidc) {
      gate = await openGate({ host: '127.0.0.1', port }, verifier(runClaims(await requestToken('bored-ci'))), {
        log: core.info,
      });
    } else if (auth === 'oidc') {
      core.warning(
        "The coordinator cannot get an OIDC token, so workers connect without proving that they belong to this run, and anyone who learns the queue's address can use it; give the coordinator and worker jobs the id-token: write permission, or set auth to none.",
      );
    }
    return (tunnel = await stopwatch.time('tunnel', kind.open(gate?.port ?? port, server, 60_000)));
  })();
  // Whichever fails first fails the coordinator; the others are cleaned up below.
  starting.catch(() => undefined);
  opening.catch(() => undefined);
  try {
    if (list !== input) core.info(`Listing ${input.trim()} with: ${list}`);
    const listed = await stopwatch.time('list', listTasks(list));
    core.info(`Found ${listed.length} task(s).`);
    const { tasks, timings } = timed ? await orderByTimings(timed, listed, cache, log) : { tasks: listed };

    const started = await starting;
    core.info(`Started ${store.image} in container ${started.container}.`);
    const queue = await store.kind.connect(started, name, 60_000);
    queues.push(queue);
    await queue.fill(
      tasks,
      { batching, retries, bail, standby, ...(workers === undefined ? {} : { workers }) },
      timings,
    );
    const opened = await opening;
    // Workers connect the same way, so the queue must answer through the tunnel before they are told about it.
    if (oidc) {
      passage = await openPassage(opened, (challenge) => requestToken(audience(challenge)), { log: core.info });
      await passage.check();
    }
    queues.push(await store.kind.connect(passage ?? opened, name, 60_000));
    stopwatch.lap('ready');
    const endpoint = `${opened.host}:${opened.port}`;
    core.info(`The ${store.kind.name} store is reachable through ${kind.name} at ${endpoint}.`);
    core.setOutput('endpoint', endpoint);
    core.setOutput('tasks', tasks.length);
    await publishEndpoint(name, store.kind.name, opened, oidc ? 'oidc' : 'none');
    published = true;
    stopwatch.lap('publish');

    const outcome = await coordinate(queue, { workers, timeoutMs: timeoutSeconds * 1000, log: core.info });
    stopwatch.lap('run');
    const summary = await queue.summary();
    const busy = busySeconds(await queue.batches().catch(() => []));
    const learned = timed ? await recordTimings(timed, queue, listed, timings, cache, log) : undefined;
    await core.summary.addRaw(renderSummary(summary, tasks.length, learned)).write();
    stopwatch.lap('summary');
    const { phases } = stopwatch;
    core.info(`The coordinator spent its time on: ${renderPhases(phases)}.`);
    // Workers that start after this find the queue gone, so tell them that there is nothing left to do, while the
    // results upload, before the queue goes away.
    await Promise.all([
      publishResults(name, { total: tasks.length, ...summary, timings: learned, phases, busy }).catch(
        (error: unknown) => core.warning(`Could not publish the results: ${message(error)}`),
      ),
      outcome.ok ? publishDone(name).catch((error: unknown) => core.warning(message(error))) : undefined,
    ]);
    if (outcome.ok) core.info(outcome.message);
    else core.setFailed(outcome.message);
  } finally {
    await Promise.allSettled([starting, opening]);
    queues.forEach((queue) => queue.close());
    passage?.close();
    tunnel?.stop();
    gate?.close();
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
