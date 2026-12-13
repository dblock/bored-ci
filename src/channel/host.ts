import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ArtifactClient } from '@actions/artifact';
import { message } from '../client.js';
import {
  removeFiles,
  spawnDetached,
  stopDetached,
  waitForState,
  waitForStop,
  writeState,
  type Files,
  type State,
} from './detached.js';
import { publishFailure, waitForLeft } from './endpoint.js';
import { hostChannel, type HostOptions } from './index.js';

// A channel that a workflow's host job keeps open for the rest of the job, in three parts that an action would call:
// serveHost runs in the process that startHost starts detached, and finishHost, in the post step, waits for the workers
// and closes it. They talk through the files of detached.ts.

export interface ServeHostOptions extends Omit<HostOptions, 'id' | 'time' | 'tunnelTimeoutMs'> {
  // The name that workers find the channel by.
  name: string;
  files: Files;
  // How long the service has to start listening on its port.
  serviceTimeoutMs?: number;
  // The pid to record in the state, which is this process unless something else runs it.
  pid?: number;
}

// Waits until something accepts connections on the port, so that a service that is still starting is not mistaken for
// one that is not there.
export async function waitForPort(port: number, timeoutMs: number, intervalMs = 250): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => resolve(true));
      socket.once('error', () => resolve(false));
      socket.on('connect', () => socket.destroy());
      socket.on('error', () => socket.destroy());
    });
    if (open) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Nothing listens on port ${port}; start the service before the channel, which waits ${Math.round(timeoutMs / 1000)} second(s) for it.`,
      );
    }
    await sleep(Math.min(intervalMs, Math.max(deadline - Date.now(), 0)));
  }
}

// Opens the channel in front of the service, checks it through the tunnel as a worker would, publishes it, says so in the
// state, and keeps it open until the stop file appears. When it cannot, it says why in the state and tells waiting
// workers, so that they fail at once.
export async function serveHost(options: ServeHostOptions): Promise<void> {
  const { name, files, serviceTimeoutMs = 60_000, pid = process.pid, ...rest } = options;
  await writeState(files.state, { status: 'starting', pid });
  let channel: ReturnType<typeof hostChannel> | undefined;
  try {
    channel = hostChannel({ ...rest, id: name });
    await waitForPort(options.port, serviceTimeoutMs);
    const opened = await channel.opened;
    await channel.reach();
    await channel.publish();
    await writeState(files.state, { status: 'ready', pid, endpoint: `${opened.host}:${opened.port}` });
  } catch (error) {
    const reason = message(error);
    options.log(`The channel failed: ${reason}`);
    await Promise.allSettled([
      publishFailure(name, reason, options.artifacts),
      writeState(files.state, { status: 'failed', pid, error: reason }),
      channel?.close(),
    ]);
    return;
  }
  await waitForStop(files.stop);
  await channel.close();
}

export interface StartHostOptions {
  // The script that calls serveHost, which runs as the detached process.
  entry: string;
  env: NodeJS.ProcessEnv;
  files: Files;
  startTimeoutMs?: number;
  // Starts the process, which tests replace.
  spawn?: typeof spawnDetached;
}

// Starts the process that serves the channel and waits until it is ready. Fails with its reason when it cannot be.
export async function startHost(options: StartHostOptions): Promise<{ pid: number; state: State }> {
  const { entry, env, files, startTimeoutMs = 180_000, spawn = spawnDetached } = options;
  await removeFiles(files);
  const pid = spawn(entry, env, files.log);
  const state = await waitForState(files.state, pid, startTimeoutMs);
  if (state.status === 'failed') throw new Error(state.error ?? 'The channel failed.');
  return { pid, state };
}

export interface FinishHostOptions {
  name: string;
  files: Files;
  pid: number;
  // How many workers to wait for, and for how long, before the channel closes.
  workers?: number;
  timeoutMs?: number;
  log: (line: string) => void;
  artifacts?: ArtifactClient;
  graceMs?: number;
  intervalMs?: number;
}

// Waits for the workers that are expected to be done, and closes the channel. Returns how many were done, which is
// fewer than expected when the timeout came first.
export async function finishHost(options: FinishHostOptions): Promise<number | undefined> {
  const { name, files, pid, workers, timeoutMs = 3_600_000, log, artifacts, graceMs, intervalMs } = options;
  const left =
    workers === undefined ? undefined : await waitForLeft(name, workers, timeoutMs, log, artifacts, intervalMs);
  await stopDetached(files, pid, graceMs);
  return left;
}
