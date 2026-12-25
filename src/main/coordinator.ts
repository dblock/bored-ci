import * as actionsCache from '@actions/cache';
import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import {
  actionsKeyCache,
  hostChannel,
  type HostedChannel,
  parseAllow,
  parseAuth,
  parseEncrypt,
  parseTunnel,
  publishChannelEndpoint,
  publishFailure,
} from 'actions-tunnel';
import { ARTIFACTS, ARTIFACTS_PER_JOB, ArtifactServer, replyCapacityMs } from '../artifact-transport.js';
import { message, runAttempt, type Endpoint } from '../util.js';
import { forward } from '../forward.js';
import { listTasks } from '../commands.js';
import { parseList } from '../runners.js';
import {
  PROTOCOL,
  publishDone,
  publishResults,
  publishWaited,
  queuesFinishedBefore,
  runFields,
  SCOPE,
  STORE_SERVICE,
} from '../endpoint.js';
import { orderByTimings, recordTimings, splitSlowTasks, type Cache, type Log } from '../history.js';
import {
  parseBatch,
  parseCustomRunner,
  parseInteger,
  parseName,
  parseOptionalInteger,
  parseOptionalName,
  parseStandby,
  parseTimings,
} from '../inputs.js';
import { queueKey, type Queue, type QueueOptions, type Registry } from '../queue.js';
import { coordinateQueues, type Held, type Opened } from '../queues.js';
import { describeOptions, queueOptions } from '../settings.js';
import { pullImage, startContainer, stopContainer, type Container } from '../stores/container.js';
import { busySeconds, renderPhases, Stopwatch, type Phase } from '../phases.js';
import { IN_PROCESS, parseStore } from '../stores/index.js';
import { renderSummary } from '../summary.js';
import type { Timings } from '../timings.js';

const cache: Cache = {
  available: () => actionsCache.isFeatureAvailable(),
  restore: (paths, key, prefixes) => actionsCache.restoreCache(paths, key, prefixes),
  save: (paths, key) => actionsCache.saveCache(paths, key),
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

// The shortest wait between the coordinator's replies through the run's artifacts.
const REPLY_MS = 1_000;

// The inputs other than the list of tasks, with the options of every queue whose workers give none of their own.
function inputs() {
  const workers = parseOptionalInteger('workers', core.getInput('workers'), 1);
  const expected = parseOptionalInteger('queues', core.getInput('queues'), 1);
  const batching = parseBatch(core.getInput('batch') || 'auto');
  const retries = parseInteger('retries', core.getInput('retries') || '0', 0);
  const bail = parseInteger('bail', core.getInput('bail') || '0', 0);
  const standby = parseStandby(core.getInput('standby') || '0', workers);
  const timeoutSeconds = parseInteger('timeout', core.getInput('timeout'), 1);
  const waitSeconds = parseOptionalInteger('queue-wait', core.getInput('queue-wait'), 1);
  const store = parseStore(core.getInput('store'));
  const tunnel = parseTunnelInput(core.getInput('tunnel'));
  const auth = parseAuth(core.getInput('auth'));
  const encrypt = parseEncrypt(core.getInput('encrypt'));
  const allow = parseAllow(core.getInput('allow'));
  const prefix = parseTimings(core.getInput('timings'));
  const defaults: QueueOptions = { batching, retries, bail, standby, ...(workers === undefined ? {} : { workers }) };
  if (!tunnel && allow.length > 0) {
    throw new Error(
      "Input allow needs a tunnel, such as tunnel: pinggy, since nobody outside the run can upload the run's artifacts.",
    );
  }
  if (!tunnel) {
    // The inputs of the gate keep their defaults unless they were set, which does nothing through the artifacts.
    const ignored = [
      ['auth', 'auto'],
      ['encrypt', 'true'],
    ].filter(([name, value]) => (core.getInput(name!) || value) !== value);
    if (ignored.length > 0) {
      const names = new Intl.ListFormat('en').format(ignored.map(([name]) => name!));
      core.warning(
        `Tunnel artifacts opens no gate, so it ignores the ${names} ${ignored.length > 1 ? 'inputs' : 'input'}.`,
      );
    }
  }
  return { expected, timeoutSeconds, waitSeconds, store, tunnel, auth, encrypt, allow, prefix, defaults };
}

// Parses the tunnel input, which is undefined for artifacts, through which workers reach the queue with no tunnel.
function parseTunnelInput(value: string): ReturnType<typeof parseTunnel> | undefined {
  if (value.trim() === ARTIFACTS) return undefined;
  try {
    return parseTunnel(value);
  } catch (error) {
    throw new Error(`${message(error)} It may also be artifacts, which opens no tunnel.`, { cause: error });
  }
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
  waited: boolean,
): Promise<void> {
  // Workers that start after this find the queues gone, so tell them which have nothing left to do, while the
  // results upload, before the queues go away.
  const finished = results.filter(({ outcome }) => outcome.ok).map(({ name }) => name ?? '');
  const passed = missing === undefined && finished.length === results.length;
  await Promise.all([
    ...results.map(({ name, say, results: found }) =>
      publishResults(queueKey(id, name, '-'), { ...found, phases }).catch((error: unknown) =>
        say.warning(`Could not publish the results: ${message(error)}`),
      ),
    ),
    // Also when no queue finished, so that a worker that starts later says why it has nothing to run after a timeout, and
    // one of a later attempt knows that this coordinator failed.
    finished.length > 0 || !passed
      ? publishDone(id, finished, { timedOut: missing !== undefined, waited, passed }).catch((error: unknown) =>
          core.warning(message(error)),
        )
      : undefined,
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
  const { expected, timeoutSeconds, waitSeconds, store, tunnel, auth, encrypt, allow, prefix, defaults } = inputs();
  const { image } = store;
  const expiresMinutes = tunnel?.kind.expiresMinutes;
  if (expiresMinutes !== undefined && timeoutSeconds + (waitSeconds ?? 0) >= expiresMinutes * 60) {
    core.warning(
      `Free ${tunnel!.kind.name} tunnels close after ${expiresMinutes} minutes, so workers lose the queue if they run longer than that.`,
    );
  }

  // The store, the tunnel and the list of tasks do not wait for each other: the gate and the tunnel open in front of the
  // store while its image downloads and the tasks list.
  let container: Container | undefined;
  let registry: Registry | undefined;
  const queues: Queue[] = [];
  // A store without an image is in this process, and starts no container. For a tunnel to lead to it, it serves its
  // queues on a port of its own.
  const served = tunnel && image === undefined ? await stopwatch.time('store', store.kind.serve!()) : undefined;
  // The tunnel needs the port of the store before the container has one. A port found free and released could be taken
  // by the time Docker binds it, so the coordinator listens on one itself, keeps it, and passes its connections on to
  // the container once that runs.
  const running = Promise.withResolvers<Endpoint>();
  // A container that does not start fails the coordinator below, not here.
  running.promise.catch(() => undefined);
  const front = tunnel && image !== undefined ? await forward(running.promise) : undefined;
  const port = served?.port ?? front?.port;
  // The channel decides how workers prove themselves before the store starts, so that a coordinator that requires a
  // gate and cannot have one fails at once. The gate and the tunnel open in front of the store while it starts. Through
  // the artifacts, there is no channel: only jobs of the run can upload them.
  let relay: ArtifactServer | undefined;
  let channel: HostedChannel | undefined;
  try {
    channel = tunnel
      ? hostChannel({
          id,
          auth,
          encrypt,
          allow,
          tunnel,
          services: { [STORE_SERVICE]: port! },
          scope: SCOPE,
          keyCache: actionsKeyCache,
          cacheAvailable: cache.available(),
          log: core.info,
          warn: core.warning,
          hide: core.setSecret,
          time: (phase, work) => stopwatch.time(phase, work),
        })
      : undefined;
  } catch (error) {
    // Nothing else has started.
    await served?.close();
    await front?.close();
    throw error;
  }
  const starting =
    image === undefined
      ? Promise.resolve(undefined)
      : stopwatch
          .time(
            'pull',
            // An image that only this machine has cannot be pulled, and starts all the same.
            pullImage(image).catch(() => undefined),
          )
          .then(() => stopwatch.time('store', startContainer(image, store.kind.port!)))
          .then((started) => (container = started));
  // Whichever fails first fails the coordinator; the others are cleaned up below.
  starting.then((started) => started && running.resolve(started), running.reject);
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
    const ran = await starting;
    const started = ran ?? IN_PROCESS;
    core.info(
      ran
        ? `Started ${image} in container ${ran.container}.`
        : `The ${store.kind.name} store keeps the queue in this process.`,
    );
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
    // A rerun of only the failed jobs does not run the jobs of the queues that passed before, so it waits for the rest.
    const finishedBefore =
      expected === undefined ? new Set<string>() : await queuesFinishedBefore(id, Number(runAttempt()), core.warning);
    if (expected !== undefined && finishedBefore.size > 0) {
      const names = [...finishedBefore].map((name) => name || 'the queue of workers that name none');
      core.info(
        `Passed in an earlier attempt of this run: ${names.join(', ')}. This coordinator waits for ${Math.max(expected - finishedBefore.size, 1)} other queue(s), and for any of those that start again.`,
      );
    }
    const extra = { ...runFields(process.env), store: store.kind.name, protocol: String(PROTOCOL) };
    if (channel) {
      const opened = await channel.opened;
      // Workers connect the same way, so the queue must answer through the tunnel before they are told about it.
      (await store.kind.worker((await channel.reach())[STORE_SERVICE]!, id, 60_000)).close();
      stopwatch.lap('ready');
      const endpoint = `${opened.host}:${opened.port}`;
      core.info(`The ${store.kind.name} store is reachable through ${tunnel!.kind.name} at ${endpoint}.`);
      core.setOutput('endpoint', endpoint);
      core.setOutput('tasks', listed.length);
      await channel.publish(extra);
    } else {
      // The replies share the job's artifacts with the endpoint, the done artifact and the results of each queue.
      const budget = ARTIFACTS_PER_JOB - 25 - (expected ?? 0);
      // The last reply only says that there are no more.
      const capacityMinutes = Math.floor(replyCapacityMs(budget - 1, REPLY_MS) / 60_000);
      if (timeoutSeconds > capacityMinutes * 60) {
        core.warning(
          `Through the run's artifacts, the coordinator has replies for about ${capacityMinutes} minutes of workers that ask all the time, less than its timeout of ${Math.round(timeoutSeconds / 60)} minutes, so a longer run slows down and then fails. Use a tunnel, such as tunnel: pinggy, for it.`,
        );
      }
      relay = new ArtifactServer({
        id,
        artifacts: new artifact.DefaultArtifactClient(),
        queue: (name) => store.kind.connect(started, name, 60_000),
        registry: () => store.kind.registry(started, id, 60_000),
        budget,
        replyMs: REPLY_MS,
        warn: core.warning,
        log: core.info,
      });
      relay.start();
      stopwatch.lap('ready');
      core.info(`The ${store.kind.name} store is reachable through the run's artifacts.`);
      core.setOutput('endpoint', ARTIFACTS);
      core.setOutput('tasks', listed.length);
      await publishChannelEndpoint(id, { host: ARTIFACTS, port: 0 }, 'none', [STORE_SERVICE], undefined, {
        ...extra,
        transport: ARTIFACTS,
        heartbeats: 'apart',
        copies: 'once',
      });
    }
    published = true;
    stopwatch.lap('publish');

    const coordinating = coordinateQueues({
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
      finishedBefore,
      tasks: listed.length,
      timeoutMs: timeoutSeconds * 1000,
      ...(waitSeconds === undefined ? {} : { waitMs: waitSeconds * 1000 }),
      onWaitOver: () => publishWaited(id).catch((error: unknown) => core.warning(message(error))),
      // Through the run's artifacts, the heartbeats of workers wait for the coordinator to run them.
      caughtUp: () => relay?.caughtUp() ?? true,
      log: (name) => labelled(name).info,
    });
    // Without replies left, workers can no longer hear from the coordinator, so it fails at once. The queues that it
    // then leaves fail as the cleanup closes their connections, and nothing waits for them any more.
    coordinating.catch(() => undefined);
    const {
      held,
      missing,
      waited = false,
    } = await (relay ? Promise.race([coordinating, relay.exhausted]) : coordinating);
    stopwatch.lap('run');
    const results = await summarize(held, listed, label);
    stopwatch.lap('summary');
    const { phases } = stopwatch;
    core.info(`The coordinator spent its time on: ${renderPhases(phases)}.`);
    await conclude(id, results, phases, missing, waited);
  } finally {
    await Promise.allSettled([starting, channel?.opened]);
    // Workers that wait for an answer get it before the store stops.
    await relay?.stop();
    queues.forEach((queue) => queue.close());
    registry?.close();
    await channel?.close();
    await served?.close();
    await front?.close();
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

// Settles when the coordinator is done, for whoever imports it, such as its tests.
export const finished: Promise<void> = run().catch((error: unknown) => core.setFailed(message(error)));
