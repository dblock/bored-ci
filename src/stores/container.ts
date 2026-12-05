import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import type { Endpoint } from '../client.js';

const exec = promisify(execFile);

export interface Container extends Endpoint {
  container: string;
}

async function docker(...args: string[]): Promise<string> {
  try {
    return (await exec('docker', args)).stdout.trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`docker ${args[0]} failed${stderr ? `: ${stderr}` : '.'}`, { cause: error });
  }
}

// Parses the first address that `docker port` prints, such as 127.0.0.1:32768.
export function parsePort(output: string): number {
  const match = /:(\d+)\s*$/m.exec(output.split('\n')[0] ?? '');
  if (!match) throw new Error(`Could not read the published port from "${output}".`);
  return Number(match[1]);
}

// Finds a local port that nothing listens on, for a container whose address must be known before it starts.
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

// Pulls an image, which starting a container otherwise does when the machine does not have it.
export async function pullImage(image: string): Promise<void> {
  await docker('pull', '--quiet', image);
}

// Starts a container with its port published on a local port, a random one unless given, reachable only from this
// machine.
export async function startContainer(image: string, port: number, localPort?: number): Promise<Container> {
  const container = `bored-ci-${randomBytes(4).toString('hex')}`;
  await docker(
    'run',
    '--detach',
    '--rm',
    '--name',
    container,
    '--publish',
    `127.0.0.1:${localPort ?? ''}:${port}`,
    image,
  );
  return {
    container,
    host: '127.0.0.1',
    port: localPort ?? parsePort(await docker('port', container, `${port}/tcp`)),
  };
}

export async function stopContainer(container: Container): Promise<void> {
  await docker('rm', '--force', container.container);
}
