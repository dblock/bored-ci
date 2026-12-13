import * as actionsCache from '@actions/cache';
import * as core from '@actions/core';
import { message } from '../client.js';
import { listTasks } from '../commands.js';
import { parseList } from '../runners.js';
import { publishDone, publishEndpoint, publishFailure, publishResults } from '../endpoint.js';
import { makeCertificate } from '../channel/certificate.js';
import { openGate, openPassage, type Answer, type Gate, type Passage } from '../channel/gate.js';
import { orderByTimings, recordTimings, splitSlowTasks, type Cache, type Log } from '../history.js';
import {
  parseAuth,
  parseEncrypt,
  parseBatch,
  parseCustomRunner,
  parseInteger,
  parseName,
  parseOptionalInteger,
  parseOptionalName,
  parseStandby,
  parseTimings,
} from '../inputs.js';
import { keyAnswer, keyVerifier, saveKey, type KeyCache } from '../channel/key.js';
import { audience, gated, requestToken, runClaims, verifier } from '../channel/oidc.js';
import { queueKey, type Queue, type QueueOptions, type Registry } from '../queue.js';
import { coordinateQueues, type Held, type Opened } from '../queues.js';
import { describeOptions, queueOptions } from '../settings.js';
import { freePort, pullImage, startContainer, stopContainer, type Container } from '../stores/container.js';
import { busySeconds, renderPhases, Stopwatch, type Phase } from '../phases.js';
import { parseStore } from '../stores/index.js';
import { renderSummary } from '../summary.js';
import type { Timings } from '../timings.js';
import { parseTunnel, type Tunnel } from '../tunnels/index.js';

const cache: Cache = {
  available: () => actionsCache.isFeatureAvailable(),
  restore: (paths, key, prefixes) => actionsCache.restoreCache(paths, key, prefixes),
  save: (paths, key) => actionsCache.saveCache(paths, key),
};

// Entries with a key restore on every system, since workers run on other systems than the coordinator.
const keyCache: KeyCache = {
  restore: (paths, key) => actionsCache.restoreCache(paths, key, [], {}, true),
  save: (paths, key) => actionsCache.saveCache(paths, key, {}, true),
};

// Whether workers have been told where the queue is, or else that the coordinator failed.
let published = false;

// The lines about a queue, which carry its name when workers named it.
function labelled(name: string | undefined): Log {
  const label = (line: string) => (name === undefined ? line : `[${name}] ${line}`);
  return { info: (line: string) => core.info(label(line)), warning: (line: string) => core.warning(label(line)) };
}

// The coordinator's id, by which workers find it, and what to call it in its summary: the name input is the id unless
// the id input is set, when it is only a label.
function identity(): { id: string; label?: string } {
  const name = parseName(core.getInput('name'));
  const id = parseOptionalName(core.getInput('id'), 'id');
  return id === undefined ? { id: name } : { id, ...(name === id || name === 'bored-ci' ? {} : { label: name }) };
}

// A queue that the coordinator filled: the key of its timings, if it has any, how to log about it, and what it was
// filled with.
interface Filled extends Opened {
  key: string | undefined;
  say: Log;
  options: QueueOptions;
  timings: Timings | undefined;
}

// The inputs other than the list of tasks, with the options of every queue whose workers give none of their own.
function inputs() {
  const workers = parseOptionalInteger('workers', core.getInput('workers'), 1);
  const expected = parseOptionalInteger('queues', core.getInput('queues'), 1);
  const batching = parseBatch(core.getInput('batch') || 'auto');
  const retries = parseInteger('retries', core.getInput('retries') || '0', 0);
  const bail = parseInteger('bail', core.getInput('bail') || '0', 0);
  const standby = parseStandby(core.getInput('standby') || '0', workers);
  const timeoutSeconds = parseInteger('timeout', core.getInput('timeout'), 1);
  const store = parseStore(core.getInput('store'));
  const { kind, server } = parseTunnel(core.getInput('tunnel'));
  const auth = parseAuth(core.getInput('auth'));
  const encrypt = parseEncrypt(core.getInput('encrypt'));
  const prefix = parseTimings(core.getInput('timings'));
  const defaults: QueueOptions = { batching, retries, bail, standby, ...(workers === undefined ? {} : { workers }) };
  return { expected, timeoutSeconds, store, kind, server, auth, encrypt, prefix, defaults };
}

// Adds a section for each queue to the job summary, saving the timings that it learned, and returns what each ran.
async function summarize(held: Held<Filled>[], listed: string[], label: string | undefined) {
  const results = [];
  for (const { name, opened: about, outcome } of held) {
    const { queue, key, say, options, timings } = about;
    const summary = await queue.summary();
    const busy = busySeconds(await queue.batches().catch(() => []));
    const learned = key ? await recordTimings(key, queue, listed, timings, cache, say) : undefined;
    const heading = [label, name].filter((part) => part !== undefined).join(' ');
    // A queue that workers named says what it ran with, which its first worker may have set.
    const settings = name === undefined ? undefined : describeOptions(options);
    core.summary.addRaw(renderSummary(summary, listed.length, learned, heading === '' ? undefined : heading, settings));
    results.push({ name, say, outcome, results: { total: listed.length, ...summary, timings: learned, busy } });
  }
  await core.summary.write();
  return results;
}

// Publishes the results of each queue, and which queues are done, and fails the coordinator for those that are not.
async function conclude(
  id: string,
  results: Awaited<ReturnType<typeof summarize>>,
  phases: Phase[],
  missing: string | undefined,
): Promise<void> {
  // Workers that start after this find the queues gone, so tell them which have nothing left to do, while the
  // results upload, before the queues go away.
  const finished = results.filter(({ outcome }) => outcome.ok).map(({ name }) => name ?? '');
  await Promise.all([
    ...results.map(({ name, say, results: found }) =>
      publishResults(queueKey(id, name, '-'), { ...found, phases }).catch((error: unknown) =>
        say.warning(`Could not publish the results: ${message(error)}`),
      ),
    ),
    finished.length > 0 ? publishDone(id, finished).catch((error: unknown) => core.warning(message(error))) : undefined,
  ]);
  for (const { say, outcome } of results) if (outcome.ok) say.info(outcome.message);
  const failures = [
    ...results
      .filter(({ outcome }) => !outcome.ok)
      .map(({ name, outcome }) => (name === undefined ? '' : `[${name}] `) + outcome.message),
    ...(missing === undefined ? [] : [missing]),
  ];
  if (failures.length > 0) core.setFailed(failures.join(' '));
}

async function main(id: string, label: string | undefined): Promise<void> {
  const stopwatch = new Stopwatch();
  const input = core.getInput('list', { required: true });
  const custom = parseCustomRunner(core.getInput('runner'), process.cwd(), process.env.GITHUB_WORKSPACE);
  const { command: list, split } = await parseList(input, process.cwd(), custom);
  const { expected, timeoutSeconds, store, kind, server, auth, encrypt, prefix, defaults } = inputs();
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
  let registry: Registry | undefined;
  const queues: Queue[] = [];
  // Decided before the store starts, so that a coordinator that requires a gate and cannot have one fails at once.
  const how = gated(auth, core.warning, process.env, cache.available());
  // The key that workers prove themselves with, saved before they hear of the queue.
  const key =
    how === 'key'
      ? saveKey(id, keyCache).then((made) => {
          core.setSecret(made);
          core.info(
            'Workers prove that they belong to this run with a key that the coordinator saved in the Actions cache.',
          );
          return made;
        })
      : undefined;
  key?.catch(() => undefined);
  const answer: Answer | undefined =
    how === 'oidc'
      ? (challenge) => requestToken(audience(challenge))
      : key && (async (challenge) => keyAnswer(await key)(challenge));
  const port = await freePort();
  const starting = stopwatch
    .time(
      'pull',
      // An image that only this machine has cannot be pulled, and starts all the same.
      pullImage(store.image).catch(() => undefined),
    )
    .then(() => stopwatch.time('store', startContainer(store.image, store.kind.port, port)))
    .then((started) => (container = started));
  // The gate speaks TLS with a certificate made for this run, which workers trust and no other, so that the tunnel
  // carries bytes that it cannot read or change. Without a gate, there is nothing to speak it.
  const certificate = how === 'none' || !encrypt ? undefined : makeCertificate();
  if (how !== 'none' && !certificate) core.warning("The queue's traffic is not encrypted, since encrypt is false.");
  const opening = (async () => {
    const options = { log: core.info, ...(certificate ? { certificate } : {}) };
    if (how === 'oidc') {
      gate = await openGate({ host: '127.0.0.1', port }, verifier(runClaims(await requestToken('bored-ci'))), options);
    } else if (key) {
      gate = await openGate({ host: '127.0.0.1', port }, keyVerifier(await key), options);
    }
    return (tunnel = await stopwatch.time('tunnel', kind.open(gate?.port ?? port, server, 60_000)));
  })();
  // Whichever fails first fails the coordinator; the others are cleaned up below.
  starting.catch(() => undefined);
  opening.catch(() => undefined);
  try {
    if (list !== input) core.info(`Listing ${input.trim()} with: ${list}`);
    // Fixed batches hold as many tasks as they are told to, so only auto and time batches use timings.
    const timingsName = (name: string | undefined, options: QueueOptions) =>
      prefix !== undefined && options.batching.kind !== 'fixed' ? `${prefix}-${queueKey(id, name, '-')}` : undefined;
    const listed = await stopwatch.time(
      'list',
      (async () => {
        const tasks = await listTasks(list);
        core.info(`Found ${tasks.length} task(s).`);
        if (split === undefined) return tasks;
        // Slow tasks split by the timings of the queue of workers that name none, so that every queue holds them.
        const name = timingsName(undefined, defaults);
        if (name === undefined) {
          core.info(
            `list: ${input.trim()} splits no task, since a queue with fixed batches or timings: false keeps no timings.`,
          );
          return tasks;
        }
        return splitSlowTasks(name, tasks, split, cache, core, (command, args) => listTasks(command, undefined, args));
      })(),
    );
    // Every queue holds the same tasks, in the order of its own timings.
    const order = async (name: string | undefined, options: QueueOptions) => {
      const key = timingsName(name, options);
      const say = labelled(name);
      return { key, say, options, ...(key ? await orderByTimings(key, listed, cache, say) : { tasks: listed }) };
    };
    // The queue of workers that name none is filled before workers hear of the coordinator.
    const first = await order(undefined, defaults);
    const started = await starting;
    core.info(`Started ${store.image} in container ${started.container}.`);
    const fill = async (
      name: string | undefined,
      { key, say, options, tasks, timings }: typeof first,
    ): Promise<Filled> => {
      const queue = await store.kind.connect(started, queueKey(id, name, '/'), 60_000);
      queues.push(queue);
      await queue.fill(tasks, options, timings);
      const waited = options.workers === undefined ? {} : { workers: options.workers };
      return { queue, key, say, options, timings, ...waited };
    };
    const unnamed = await fill(undefined, first);
    const joining = (registry = await store.kind.registry(started, id, 60_000));
    if (expected !== undefined) await joining.limit(expected);
    const opened = await opening;
    // Workers connect the same way, so the queue must answer through the tunnel before they are told about it.
    if (answer) {
      passage = await openPassage(opened, answer, {
        log: core.info,
        ...(certificate ? { trust: certificate.cert } : {}),
      });
      await passage.check();
    }
    queues.push(await store.kind.connect(passage ?? opened, id, 60_000));
    stopwatch.lap('ready');
    const endpoint = `${opened.host}:${opened.port}`;
    core.info(`The ${store.kind.name} store is reachable through ${kind.name} at ${endpoint}.`);
    core.setOutput('endpoint', endpoint);
    core.setOutput('tasks', listed.length);
    await publishEndpoint(id, store.kind.name, opened, how, certificate?.cert);
    published = true;
    stopwatch.lap('publish');

    const { held, missing } = await coordinateQueues({
      registry: joining,
      unnamed,
      // A queue that workers name is filled when its first worker asks for it.
      open: async (name) => {
        // With the options of the coordinator, except where the first worker of the queue gave its own.
        const options = queueOptions(defaults, await joining.settings(name));
        const filled = await fill(name, await order(name, options));
        filled.say.info(
          `Queued ${listed.length} task(s) for the workers that asked for this queue, with ${describeOptions(options)}.`,
        );
        return filled;
      },
      ...(expected === undefined ? {} : { expected }),
      tasks: listed.length,
      timeoutMs: timeoutSeconds * 1000,
      log: (name) => labelled(name).info,
    });
    stopwatch.lap('run');
    const results = await summarize(held, listed, label);
    stopwatch.lap('summary');
    const { phases } = stopwatch;
    core.info(`The coordinator spent its time on: ${renderPhases(phases)}.`);
    await conclude(id, results, phases, missing);
  } finally {
    await Promise.allSettled([starting, opening]);
    queues.forEach((queue) => queue.close());
    registry?.close();
    passage?.close();
    tunnel?.stop();
    gate?.close();
    if (container) await stopContainer(container).catch((error: unknown) => core.warning(message(error)));
  }
}

async function run(): Promise<void> {
  const { id, label } = identity();
  try {
    await main(id, label);
  } catch (error) {
    core.setFailed(message(error));
    if (!published) await publishFailure(id, message(error));
  }
}

run().catch((error: unknown) => core.setFailed(message(error)));
