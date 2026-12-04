import { execFile, spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as tc from '@actions/tool-cache';
import type { Endpoint } from './client.js';

export const TUNNELS = ['pinggy', 'bore'] as const;
export type TunnelKind = (typeof TUNNELS)[number];

export function parseTunnel(value: string): TunnelKind {
  const kind = value.trim() as TunnelKind;
  if (!TUNNELS.includes(kind)) throw new Error(`Input tunnel must be one of ${TUNNELS.join(', ')}, not "${value}".`);
  return kind;
}

// Free Pinggy tunnels close after an hour.
export const PINGGY_MINUTES = 60;

const TARGETS: Record<string, string> = {
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
};

// The URL of the bore release archive for a platform and architecture, as Node names them.
export function boreUrl(version: string, platform: string, arch: string): string {
  const target = TARGETS[`${platform}-${arch}`];
  if (!target) throw new Error(`bored-ci cannot run a coordinator on ${platform} ${arch}; use a Linux runner.`);
  const tag = version.startsWith('v') ? version : `v${version}`;
  return `https://github.com/ekzhang/bore/releases/download/${tag}/bore-${tag}-${target}.tar.gz`;
}

// Downloads bore once per runner and returns the path to its binary.
export async function installBore(version: string): Promise<string> {
  const cached = tc.find('bore', version);
  if (cached) return join(cached, 'bore');
  const archive = await tc.downloadTool(boreUrl(version, process.platform, process.arch));
  const dir = await tc.cacheDir(await tc.extractTar(archive), 'bore', version);
  return join(dir, 'bore');
}

function stripColors(line: string): string {
  // eslint-disable-next-line no-control-regex -- bore colors its log output.
  return line.replace(/\x1b\[[0-9;]*m/g, '');
}

// Reads the public address from a line that bore logs, such as `INFO bore_cli::client: listening at bore.pub:41234`.
export function parseBoreAddress(line: string): Endpoint | undefined {
  const match = /listening at ([^\s:]+):(\d+)/.exec(stripColors(line));
  return match ? { host: match[1]!, port: Number(match[2]) } : undefined;
}

// Reads the public address from a line that Pinggy prints, such as `tcp://abc.run.pinggy-free.link:41234`.
export function parsePinggyAddress(line: string): Endpoint | undefined {
  const match = /tcp:\/\/([^\s:/]+):(\d+)/.exec(stripColors(line));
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

export interface Tunnel extends Endpoint {
  stop(): void;
}

export interface TunnelOptions {
  boreVersion: string;
  boreServer: string;
  pinggyServer: string;
  timeoutMs: number;
}

// Opens a tunnel of a kind to a local port and resolves with its public address.
export async function openTunnel(kind: TunnelKind, localPort: number, options: TunnelOptions): Promise<Tunnel> {
  if (kind === 'bore') {
    const bore = await installBore(options.boreVersion);
    const args = ['local', String(localPort), '--to', options.boreServer];
    return startTunnel('bore', bore, args, parseBoreAddress, options.timeoutMs);
  }
  const args = pinggyArgs(localPort, options.pinggyServer, await createIdentity());
  return startTunnel('ssh', 'ssh', args, parsePinggyAddress, options.timeoutMs);
}

// Runs a tunnel command and resolves once it prints a public address, which parse reads from a line of its output.
export function startTunnel(
  label: string,
  command: string,
  args: string[],
  parse: (line: string) => Endpoint | undefined,
  timeoutMs: number,
): Promise<Tunnel> {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = () => {
    child.kill();
  };
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      stop();
      reject(new Error(`${label} did not report a public address within ${timeoutMs / 1000}s.${tail(output)}`));
    }, timeoutMs);
    const read = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      for (const line of output.split('\n')) {
        const address = parse(line);
        if (!address) continue;
        clearTimeout(timer);
        resolve({ ...address, stop });
        return;
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start ${label}: ${error.message}`));
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited with ${code} before reporting a public address.${tail(output)}`));
    });
  });
}

function tail(output: string): string {
  const text = output.trim();
  return text ? `\n${text.split('\n').slice(-10).join('\n')}` : '';
}
