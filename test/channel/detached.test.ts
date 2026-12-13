import { mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  filesOf,
  isAlive,
  readState,
  removeFiles,
  spawnDetached,
  stopDetached,
  waitForState,
  waitForStop,
  writeState,
} from '../../src/channel/detached.js';

const directory = () => mkdtempSync(join(tmpdir(), 'bored-ci-detached-'));
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // It already stopped.
    }
  }
});

// A process that writes its state, then waits for its stop file, as the process of a channel does.
function serving(dir: string, behavior: 'ready' | 'failed' | 'silent' | 'crash' | 'stubborn'): string {
  const script = join(dir, 'serve.cjs');
  writeFileSync(
    script,
    `
    const fs = require('node:fs');
    const { state, stop } = JSON.parse(process.env.FILES);
    console.log('serving ${behavior}');
    if ('${behavior}' === 'crash') process.exit(3);
    if ('${behavior}' === 'ready') fs.writeFileSync(state, JSON.stringify({ status: 'ready', pid: process.pid, port: 4242 }));
    if ('${behavior}' === 'failed') { fs.writeFileSync(state, JSON.stringify({ status: 'failed', error: 'No tunnel.' })); process.exit(0); }
    if ('${behavior}' === 'stubborn') setInterval(() => {}, 1000);
    const timer = setInterval(() => { if ('${behavior}' !== 'stubborn' && fs.existsSync(stop)) { console.log('stopping'); process.exit(0); } }, 20);
    setTimeout(() => clearInterval(timer), 60000);
    `,
  );
  return script;
}

describe('filesOf', () => {
  it('names the state, the log and the stop file after the side and the channel', () => {
    expect(filesOf('host', 'cache', '/tmp/x')).toEqual({
      state: join('/tmp/x', 'bored-ci-channel-host-cache.json'),
      log: join('/tmp/x', 'bored-ci-channel-host-cache.log'),
      stop: join('/tmp/x', 'bored-ci-channel-host-cache.stop'),
    });
    expect(filesOf('join', 'cache', '/tmp/x').state).not.toBe(filesOf('host', 'cache', '/tmp/x').state);
    expect(filesOf('host', 'cache').state.startsWith(process.env.RUNNER_TEMP ?? tmpdir())).toBe(true);
  });
});

describe('writeState and readState', () => {
  it('round trip, and read nothing from a file that is missing or is not JSON', async () => {
    const files = filesOf('host', 'cache', directory());
    expect(await readState(files.state)).toBeUndefined();
    await writeState(files.state, { status: 'ready', port: 1, endpoint: 'bore.pub:2' });
    expect(await readState(files.state)).toEqual({ status: 'ready', port: 1, endpoint: 'bore.pub:2' });
    writeFileSync(files.state, 'not JSON');
    expect(await readState(files.state)).toBeUndefined();
  });
});

describe('spawnDetached, waitForState and stopDetached', () => {
  async function start(behavior: 'ready' | 'failed' | 'silent' | 'crash' | 'stubborn') {
    const dir = directory();
    const files = filesOf('host', 'cache', dir);
    const pid = spawnDetached(serving(dir, behavior), { ...process.env, FILES: JSON.stringify(files) }, files.log);
    pids.push(pid);
    return { files, pid };
  }

  it('starts a process that outlives the call, hears when it is ready, and stops it with its file', async () => {
    const { files, pid } = await start('ready');
    expect(isAlive(pid)).toBe(true);
    await expect(waitForState(files.state, pid, 10_000, 20)).resolves.toMatchObject({ status: 'ready', port: 4242 });
    await stopDetached(files, pid, 5_000, 20);
    expect(isAlive(pid)).toBe(false);
    const log = await readFile(files.log, 'utf8');
    expect(log).toContain('serving ready');
    expect(log).toContain('stopping');
  });

  it('passes on why a process failed', async () => {
    const { files, pid } = await start('failed');
    await expect(waitForState(files.state, pid, 10_000, 20)).resolves.toEqual({
      status: 'failed',
      error: 'No tunnel.',
    });
  });

  it('stops waiting for a process that crashed, or that says nothing for too long', async () => {
    const crashed = await start('crash');
    await expect(waitForState(crashed.files.state, crashed.pid, 10_000, 20)).rejects.toThrow(
      'The process that serves the channel stopped before it was ready.',
    );
    const silent = await start('silent');
    await expect(waitForState(silent.files.state, silent.pid, 100, 20)).rejects.toThrow(
      'The process that serves the channel was not ready within 0 second(s).',
    );
  });

  it('ends a process that ignores its stop file, once the time that it is given has passed', async () => {
    const { files, pid } = await start('stubborn');
    await waitForState(files.state, pid, 100, 20).catch(() => undefined);
    const started = Date.now();
    await stopDetached(files, pid, 300, 20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    // A process that was killed leaves the table a moment later.
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false));
  });

  it('waits for a stop file, and removes the files of a side', async () => {
    const files = filesOf('join', 'cache', directory());
    const waiting = waitForStop(files.stop, 10);
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(files.stop, '');
    await expect(waiting).resolves.toBeUndefined();
    writeFileSync(files.state, '{}');
    await removeFiles(files);
    expect(await readState(files.state)).toBeUndefined();
    await expect(readFile(files.stop)).rejects.toThrow();
  });
});
