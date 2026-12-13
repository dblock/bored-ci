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
} from './detached.js';
import { discoverChannelEndpoint, parseChannelEndpoint, pollInterval, publishLeft } from './endpoint.js';
import { joinChannel, type JoinOptions } from './index.js';

// A worker's side of the channel that a host job keeps open, in the same three parts as the host's: serveJoin runs in the
// process that startJoin starts detached, and finishJoin, in the post step, tells the host that this worker is done and
// closes the passage.

export interface ServeJoinOptions extends Omit<JoinOptions, 'id'> {
  // The name of the host's channel.
  name: string;
  files: Files;
  // How long to wait for the host to publish its channel, and how often to look.
  discoverTimeoutMs?: number;
  intervalMs?: number | ((waitedMs: number) => number);
  artifacts?: ArtifactClient;
  pid?: number;
}

// Waits for the host's channel, joins it, says in the state which local port reaches the service, and keeps the passage
// open until the stop file appears. When it cannot join, it says why in the state.
export async function serveJoin(options: ServeJoinOptions): Promise<void> {
  const {
    name,
    files,
    discoverTimeoutMs = 600_000,
    intervalMs = pollInterval,
    artifacts,
    pid = process.pid,
    ...join
  } = options;
  await writeState(files.state, { status: 'starting', pid });
  let joined;
  try {
    const channel = await discoverChannelEndpoint(
      name,
      discoverTimeoutMs,
      intervalMs,
      options.log,
      parseChannelEndpoint,
      artifacts,
    );
    joined = await joinChannel(channel, { ...join, id: name });
    await writeState(files.state, { status: 'ready', pid, port: joined.endpoint.port });
  } catch (error) {
    options.log(`Could not join the channel: ${message(error)}`);
    await writeState(files.state, { status: 'failed', pid, error: message(error) });
    return;
  }
  await waitForStop(files.stop);
  joined.close();
}

export interface StartJoinOptions {
  entry: string;
  env: NodeJS.ProcessEnv;
  files: Files;
  startTimeoutMs?: number;
  spawn?: typeof spawnDetached;
}

// Starts the process that joins the channel and waits until it has, and returns the local port that reaches the service.
// Fails with the reason when it cannot join.
export async function startJoin(options: StartJoinOptions): Promise<{ pid: number; port: number }> {
  const { entry, env, files, startTimeoutMs = 660_000, spawn = spawnDetached } = options;
  await removeFiles(files);
  const pid = spawn(entry, env, files.log);
  const state = await waitForState(files.state, pid, startTimeoutMs);
  if (state.status === 'failed' || state.port === undefined)
    throw new Error(state.error ?? 'Could not join the channel.');
  return { pid, port: state.port };
}

export interface FinishJoinOptions {
  name: string;
  files: Files;
  pid: number;
  artifacts?: ArtifactClient;
  graceMs?: number;
}

// Closes the passage, and then tells the host that this worker is done with the channel.
export async function finishJoin(options: FinishJoinOptions): Promise<void> {
  const { name, files, pid, artifacts, graceMs } = options;
  await stopDetached(files, pid, graceMs);
  await publishLeft(name, artifacts);
}
