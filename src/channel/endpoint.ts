import { randomUUID } from 'node:crypto';
import { ArtifactNotFoundError, DefaultArtifactClient, type ArtifactClient } from '@actions/artifact';
import { artifactOf, downloadFile, upload } from '../artifacts.js';
import { message, sleep, type Endpoint } from '../client.js';

// How workers prove that they belong to the run through the coordinator's gate: with OIDC tokens, with the key that
// the coordinator saves in the Actions cache, or not at all.
export type Auth = 'oidc' | 'key' | 'none';

const AUTHS: unknown[] = ['oidc', 'key', 'none'] satisfies Auth[];

// Where workers find the channel: its public address, how to get through to it, and, when the gate speaks TLS, the only
// certificate, in PEM, that workers trust it to present.
export interface ChannelEndpoint extends Endpoint {
  auth: Auth;
  cert?: string;
}

// What the coordinator publishes for the channel: its endpoint, and any other strings that its user adds, which workers
// read from the same artifact.
export interface PublishedChannel extends ChannelEndpoint {
  extra: Record<string, string>;
}

// The artifact that carries the endpoint.
export const artifactName = artifactOf('endpoint');

// The coordinator failed before workers could connect, so waiting longer will not help.
export class CoordinatorFailedError extends Error {}

const CERTIFICATE = /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n$/;

const KNOWN = ['host', 'port', 'auth', 'cert'];

export function parseChannelEndpoint(text: string): PublishedChannel {
  const value = JSON.parse(text) as Record<string, unknown>;
  if (typeof value.error === 'string') throw new CoordinatorFailedError(`The coordinator failed: ${value.error}`);
  if (
    typeof value.host !== 'string' ||
    typeof value.port !== 'number' ||
    !AUTHS.includes(value.auth) ||
    (value.cert !== undefined && (typeof value.cert !== 'string' || !CERTIFICATE.test(value.cert)))
  ) {
    throw new Error(`The endpoint artifact holds no endpoint: ${text}`);
  }
  const extra = Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => !KNOWN.includes(entry[0]) && typeof entry[1] === 'string',
    ),
  );
  const published = { host: value.host, port: value.port, auth: value.auth as Auth, extra };
  return value.cert === undefined ? published : { ...published, cert: value.cert as string };
}

export async function publishChannelEndpoint(
  name: string,
  endpoint: Endpoint,
  auth: Auth,
  cert: string | undefined,
  extra: Record<string, string> = {},
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  const published = { ...extra, host: endpoint.host, port: endpoint.port, auth };
  await upload(artifactName(name), cert === undefined ? published : { ...published, cert }, artifacts);
}

// Tells waiting workers that the coordinator failed, so that they fail at once with its error.
export async function publishFailure(
  name: string,
  error: string,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<void> {
  await upload(artifactName(name), { error }, artifacts);
}

// How long a worker waits before it checks again for the coordinator's endpoint, given how long it has waited: every
// second in the first minute, when a coordinator that starts with the workers publishes, then every 5 seconds.
export function pollInterval(waitedMs: number): number {
  return waitedMs < 60_000 ? 1_000 : 5_000;
}

// Waits for the coordinator to publish its endpoint, checking every interval, a number or one given by how long it has
// waited, until the timeout. The parse function reads the artifact, and may reject what it holds.
export async function discoverChannelEndpoint<T>(
  name: string,
  timeoutMs: number,
  intervalMs: number | ((waitedMs: number) => number),
  log: (line: string) => void,
  parse: (text: string) => T,
  client: ArtifactClient = new DefaultArtifactClient(),
): Promise<T> {
  const artifact = artifactName(name);
  const started = Date.now();
  const deadline = started + timeoutMs;
  log(`Waiting for the coordinator to publish ${artifact}.`);
  for (;;) {
    try {
      const { artifact: found } = await client.getArtifact(artifact);
      return parse(await downloadFile(client, found.id));
    } catch (error) {
      if (error instanceof CoordinatorFailedError) throw error;
      if (!(error instanceof ArtifactNotFoundError)) log(`Could not read ${artifact}: ${message(error)}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `The coordinator did not publish ${artifact} within ${Math.round(timeoutMs / 1000)} second(s); check that a coordinator with the same name runs in this workflow.`,
      );
    }
    const interval = typeof intervalMs === 'number' ? intervalMs : intervalMs(Date.now() - started);
    await sleep(interval);
  }
}

// Workers that are done with the channel each upload an artifact of their own under this prefix, so that the host can
// wait for as many as it expects before it closes the channel.
export function leftPrefix(name: string, attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1'): string {
  return `${name}-left-${attempt}-`;
}

// Tells the host that this worker is done with the channel.
export async function publishLeft(
  name: string,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
  id: string = randomUUID(),
): Promise<void> {
  await upload(`${leftPrefix(name)}${id}`, { left: true }, artifacts);
}

// How many workers have said that they are done with the channel.
export async function countLeft(
  name: string,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
): Promise<number> {
  const prefix = leftPrefix(name);
  const { artifacts: found } = await artifacts.listArtifacts();
  return found.filter((artifact) => artifact.name.startsWith(prefix)).length;
}

// Waits until the expected number of workers are done, or the timeout, and returns how many are. A check that fails
// counts as no news, since the next one may work.
export async function waitForLeft(
  name: string,
  expected: number,
  timeoutMs: number,
  log: (line: string) => void,
  artifacts: ArtifactClient = new DefaultArtifactClient(),
  intervalMs = 5_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let count = 0;
  let said = -1;
  for (;;) {
    try {
      count = await countLeft(name, artifacts);
    } catch (error) {
      log(`Could not count the workers that are done: ${message(error)}`);
    }
    if (count !== said) {
      log(`${count} of ${expected} worker(s) are done with the channel.`);
      said = count;
    }
    if (count >= expected || Date.now() >= deadline) return count;
    await sleep(Math.min(intervalMs, Math.max(deadline - Date.now(), 0)));
  }
}
