import type { ArtifactClient } from '@actions/artifact';
import * as actionsCache from '@actions/cache';
import type { Endpoint } from '../client.js';
import type { TunnelSpec } from '../tunnels/index.js';
import { makeCertificate, type Certificate } from './certificate.js';
import { publishChannelEndpoint, type Auth, type ChannelEndpoint } from './endpoint.js';
import { openGate, openPassage, type Answer, type Gate, type Passage } from './gate.js';
import { certificateAnswer, certificateVerifier, restoreKey, saveKey, secretLines, type KeyCache } from './key.js';
import type { AuthInput } from './inputs.js';
import { checkScope, DEFAULT_SCOPE } from './scope.js';
import { audience, gated, requestToken, runClaims, verifier } from './oidc.js';

// A private channel between the jobs of a run. The coordinator hosts it in front of a service on its own runner, such
// as the queue's store, and workers join it, to reach that service as if it were local. It is the only way that the
// coordinator and the workers reach each other, and it holds all of what keeps others out:
//
// - a tunnel, which gives the coordinator's runner a public address;
// - a gate in front of the service, which lets in only the jobs of the run, by their OIDC tokens or by a key that the
//   coordinator saved in the Actions cache;
// - TLS with a certificate that the coordinator made for the run, which workers trust and no other, so that whoever
//   runs the tunnel can neither read nor change what passes;
// - a passage on each worker's runner, which answers the gate for the worker's own processes.
//
// Nothing here knows what the service is. The code that uses a channel keeps its own state and protocol.

// Entries with a key restore on every system, since workers run on other systems than the coordinator.
export const actionsKeyCache: KeyCache = {
  restore: (paths, key) => actionsCache.restoreCache(paths, key, [], {}, true),
  save: (paths, key) => actionsCache.saveCache(paths, key, {}, true),
};

export interface HostOptions {
  // The coordinator's id, which names the key in the cache and the artifact that publishes the endpoint.
  id: string;
  auth: AuthInput;
  encrypt: boolean;
  tunnel: TunnelSpec;
  // The local port of the service to put the channel in front of.
  port: number;
  keyCache: KeyCache;
  // Whether this runner has the Actions cache, which holds the key.
  cacheAvailable: boolean;
  log: (line: string) => void;
  warn: (line: string) => void;
  // Keeps a value out of the job's logs.
  hide: (secret: string) => void;
  // Times how long a phase takes, such as opening the tunnel.
  time?: <T>(phase: string, work: Promise<T>) => Promise<T>;
  env?: NodeJS.ProcessEnv;
  workspace?: string;
  tunnelTimeoutMs?: number;
  // What the channel puts on the wire and in the cache, which workers must share. Defaults to bored-ci.
  scope?: string;
  // Where the endpoint is published, unless the run's own artifacts.
  artifacts?: ArtifactClient;
}

export interface HostedChannel {
  // How workers prove that they belong to the run, and whether the channel is encrypted.
  auth: Auth;
  encrypted: boolean;
  // The public address, once the gate and the tunnel are open.
  opened: Promise<Endpoint>;
  // Connects as a worker would, to check that the service answers through the tunnel. Returns the local address that
  // the coordinator's own connections use.
  reach(): Promise<Endpoint>;
  // Tells workers where the channel is, with any strings that the caller adds, such as which store is behind it.
  publish(extra?: Record<string, string>): Promise<void>;
  close(): Promise<void>;
}

// Hosts a channel in front of the service on a local port. It starts opening at once, and it throws at once when the
// run cannot be gated as auth asks, before the service starts.
export function hostChannel(options: HostOptions): HostedChannel {
  const { id, encrypt, tunnel, port, keyCache, log, warn, hide, env = process.env } = options;
  const { time = (_phase, work) => work, workspace, tunnelTimeoutMs = 60_000, scope = DEFAULT_SCOPE } = options;
  checkScope(scope);
  const auth = gated(options.auth, warn, env, options.cacheAvailable);
  if (auth === 'key' && !encrypt) {
    throw new Error(
      'Workers prove themselves with a certificate when auth is key, which takes TLS, so the coordinator runs nothing rather than send the queue in the clear; set encrypt to true, or auth to oidc or none.',
    );
  }
  // The certificate and key that workers prove themselves with, saved before they hear of the channel.
  const key =
    auth === 'key'
      ? saveKey(id, keyCache, workspace, scope).then((made) => {
          secretLines(made.key).forEach(hide);
          log('Workers prove that they belong to this run with a key that the coordinator saved in the Actions cache.');
          return made;
        })
      : undefined;
  key?.catch(() => undefined);
  const answer: Answer | undefined =
    auth === 'oidc' ? (challenge) => requestToken(audience(challenge, scope)) : key && certificateAnswer;
  // The gate speaks TLS with a certificate made for this run. Without a gate, there is nothing to speak it.
  const encrypted = auth !== 'none' && encrypt;
  const certificate = encrypted ? makeCertificate(new Date(), scope) : undefined;
  certificate?.catch(() => undefined);
  if (auth !== 'none' && !encrypted) warn("The queue's traffic is not encrypted, since encrypt is false.");

  let gate: Gate | undefined;
  let tunneled: Awaited<ReturnType<typeof tunnel.kind.open>> | undefined;
  let passage: Passage | undefined;
  const opened = (async (): Promise<Endpoint> => {
    const made = await certificate;
    const gateOptions = { log, scope, ...(made ? { certificate: made } : {}) };
    const target = { host: '127.0.0.1', port };
    if (auth === 'oidc') {
      gate = await openGate(target, verifier(runClaims(await requestToken(scope)), undefined, scope), gateOptions);
    } else if (key) {
      gate = await openGate(target, certificateVerifier, { ...gateOptions, clients: (await key).cert });
    }
    return (tunneled = await time('tunnel', tunnel.kind.open(gate?.port ?? port, tunnel.server, tunnelTimeoutMs)));
  })();
  // Whoever awaits it sees the failure, and the others are cleaned up by close.
  opened.catch(() => undefined);

  return {
    auth,
    encrypted,
    opened,
    async reach() {
      const address = await opened;
      if (!answer) return address;
      const trust = (await certificate)?.cert;
      const identity = await key;
      passage = await openPassage(address, answer, {
        log,
        scope,
        ...(trust === undefined ? {} : { trust }),
        ...(identity ? { identity } : {}),
      });
      await passage.check();
      return passage;
    },
    async publish(extra = {}) {
      await publishChannelEndpoint(id, await opened, auth, (await certificate)?.cert, extra, options.artifacts);
    },
    async close() {
      await Promise.allSettled([opened]);
      passage?.close();
      tunneled?.stop();
      gate?.close();
    },
  };
}

export interface JoinOptions {
  // The coordinator's id, which names the key in the cache.
  id: string;
  keyCache: KeyCache;
  log: (line: string) => void;
  hide: (secret: string) => void;
  workspace?: string;
  // The scope of the channel that the coordinator hosts. Defaults to bored-ci.
  scope?: string;
}

export interface JoinedChannel {
  // The local address that reaches the service, through a passage when the channel has a gate.
  endpoint: Endpoint;
  close(): void;
}

// Joins the channel that the coordinator published. Fails with the gate's reason when it refuses this job, which
// connecting to the passage would hide behind its retries.
export async function joinChannel(channel: ChannelEndpoint, options: JoinOptions): Promise<JoinedChannel> {
  const { id, keyCache, log, hide, workspace, scope = DEFAULT_SCOPE } = options;
  checkScope(scope);
  if (channel.auth === 'none') return { endpoint: channel, close: () => undefined };
  let answer: Answer;
  let identity: Certificate | undefined;
  if (channel.auth === 'oidc') {
    answer = (challenge) => requestToken(audience(challenge, scope));
  } else {
    identity = await restoreKey(id, keyCache, { scope, ...(workspace === undefined ? {} : { workspace }) });
    secretLines(identity.key).forEach(hide);
    answer = certificateAnswer;
  }
  const passage = await openPassage(channel, answer, {
    log,
    scope,
    ...(channel.cert === undefined ? {} : { trust: channel.cert }),
    ...(identity ? { identity } : {}),
  });
  try {
    await passage.check();
  } catch (error) {
    passage.close();
    throw error;
  }
  return { endpoint: passage, close: () => passage.close() };
}
