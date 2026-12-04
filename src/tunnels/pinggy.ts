import { execFile } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Endpoint } from '../client.js';
import { startTunnel, type Tunnel } from './process.js';

// Reads the public address from a line that Pinggy prints, such as `tcp://abc.run.pinggy-free.link:41234`.
export function parsePinggyAddress(line: string): Endpoint | undefined {
  const match = /tcp:\/\/([^\s:/]+):(\d+)/.exec(line);
  return match ? { host: match[1]!, port: Number(match[2]) } : undefined;
}

// The ssh arguments that open a Pinggy TCP tunnel to a local port, without prompts, and keep it alive. Pinggy's free
// tunnels accept any key, so ssh offers only a key made for the tunnel, never the runner's own keys or agent.
export function pinggyArgs(localPort: number, server: string, identity: string): string[] {
  const options = [
    'IdentitiesOnly=yes',
    'IdentityAgent=none',
    'StrictHostKeyChecking=no',
    'UserKnownHostsFile=/dev/null',
    'BatchMode=yes',
    'ExitOnForwardFailure=yes',
    'ServerAliveInterval=30',
  ];
  return [
    '-F',
    '/dev/null',
    '-T',
    '-p',
    '443',
    '-i',
    identity,
    ...options.flatMap((option) => ['-o', option]),
    '-R',
    `0:127.0.0.1:${localPort}`,
    `tcp@${server}`,
  ];
}

// Makes a key without a passphrase for one tunnel and returns the path to its private half.
export async function createIdentity(): Promise<string> {
  const identity = join(await mkdtemp(join(tmpdir(), 'bored-ci-ssh-')), 'key');
  await promisify(execFile)('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-C', 'bored-ci', '-f', identity]);
  return identity;
}

// Opens an ssh tunnel through a Pinggy server.
export async function openPinggy(localPort: number, server: string, timeoutMs: number): Promise<Tunnel> {
  const args = pinggyArgs(localPort, server, await createIdentity());
  return startTunnel('ssh', 'ssh', args, parsePinggyAddress, timeoutMs);
}
