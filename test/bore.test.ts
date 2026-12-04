import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectValkey } from '../src/stores/valkey.js';
import { installBore, openBore } from '../src/tunnels/bore.js';
import { endpoint, fixed, prefix } from './valkey.js';

// Downloads the real bore release into a temporary tool cache and runs a bore server on this machine, so the tunnel
// carries queue traffic end to end without depending on bore.pub.
const dir = mkdtempSync(join(tmpdir(), 'bored-ci-bore-'));
const saved = { cache: process.env.RUNNER_TOOL_CACHE, temp: process.env.RUNNER_TEMP };
let server: ChildProcess | undefined;

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeAll(() => {
  process.env.RUNNER_TOOL_CACHE = join(dir, 'cache');
  process.env.RUNNER_TEMP = join(dir, 'temp');
});

afterAll(() => {
  server?.kill();
  restore('RUNNER_TOOL_CACHE', saved.cache);
  restore('RUNNER_TEMP', saved.temp);
  rmSync(dir, { recursive: true, force: true });
});

describe('openBore', () => {
  it('downloads bore once and forwards the queue through a bore server', { timeout: 120_000 }, async () => {
    const bore = await installBore();
    expect(bore).toBe(join(dir, 'cache', 'bore', '0.6.0', process.arch, 'bore'));
    expect(await installBore()).toBe(bore);

    server = spawn(bore, ['server', '--min-port', '41000', '--max-port', '41999'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      let output = '';
      const listen = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('server listening')) resolve();
      };
      server!.stdout!.on('data', listen);
      server!.stderr!.on('data', listen);
      server!.on('exit', (code) => reject(new Error(`bore server exited with ${code}: ${output}`)));
    });

    const tunnel = await openBore(endpoint.port, 'localhost', 30_000);
    try {
      expect(tunnel.host).toBe('localhost');
      expect(tunnel.port).toBeGreaterThanOrEqual(41000);
      const queue = await connectValkey(tunnel, prefix(), 30_000);
      try {
        await queue.fill(['a', 'b'], { batching: fixed(1), retries: 0 });
        expect(await queue.progress()).toEqual({ total: 2, completed: 0, done: 0, registered: 0 });
      } finally {
        queue.close();
      }
    } finally {
      tunnel.stop();
    }
  });
});
