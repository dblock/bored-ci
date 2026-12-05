import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRunner } from '../src/inputs.js';
import { Server } from '../src/serve.js';

// A runner that speaks the serve protocol, and misbehaves as MODE and the names of its tasks ask it to.
const RUNNER = `
const fs = require('node:fs');
const mode = process.env.MODE ?? '';
if (mode === 'early') process.exit(2);
if (mode === 'never') return setInterval(() => {}, 1000);
fs.writeFileSync('started', String((Number(fs.existsSync('started') && fs.readFileSync('started', 'utf8')) || 0) + 1));
fs.writeSync(3, mode === 'wrong' ? 'hello\\n' : 'ready\\n');
if (mode === 'hang') setInterval(() => {}, 1000);
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const tasks = JSON.parse(line);
  if (tasks.includes('crash')) process.exit(3);
  if (tasks.includes('garbage')) return fs.writeSync(3, 'nope\\n');
  if (tasks.includes('object')) return fs.writeSync(3, '{"failed":[]}\\n');
  if (tasks.includes('twice')) return fs.writeSync(3, '[]\\n"late"\\n');
  if (tasks.includes('quit')) return fs.writeSync(3, '[]\\n') && process.exit(4);
  console.log('ran ' + tasks.join(' ') + ' with ' + process.env.BORED_CI_SERVE);
  fs.writeSync(3, JSON.stringify([...tasks.filter((task) => task.startsWith('fail')), 'unknown']) + '\\n');
});
lines.on('close', () => mode !== 'hang' && process.exit(mode === 'status' ? 5 : 0));
`;

async function setup(mode = '') {
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
  await writeFile(join(dir, 'runner.cjs'), RUNNER);
  const lines: string[] = [];
  const server = new Server('node runner.cjs', {
    cwd: dir,
    env: { ...process.env, MODE: mode },
    log: (line) => lines.push(line),
  });
  const started = async () => Number(await readFile(join(dir, 'started'), 'utf8'));
  return { server, lines, started };
}

describe('Server', () => {
  it('starts the runner once and returns the failed tasks of each batch', async () => {
    const { server, lines, started } = await setup();
    await server.start();
    await server.start();
    expect(await server.run(['a', 'fail-b', 'c'])).toEqual(['fail-b']);
    expect(await server.run(['d'])).toEqual([]);
    expect(await started()).toBe(1);
    expect(await server.stop()).toBe(0);
    expect(await server.stop()).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it('fails every task of a batch during which the runner exits, and starts it again for the next', async () => {
    const { server, lines, started } = await setup();
    expect(await server.run(['a', 'crash'])).toEqual(['a', 'crash']);
    expect(await server.run(['fail-b'])).toEqual(['fail-b']);
    expect(await started()).toBe(2);
    await server.stop();
    expect(lines).toEqual([
      'The serve command exited with 3 during a batch, so every task in it failed; it starts again for the next batch.',
    ]);
  });

  it('fails every task of a batch that gets another reply, and starts the runner again', async () => {
    const { server, lines, started } = await setup();
    expect(await server.run(['garbage', 'b'])).toEqual(['garbage', 'b']);
    expect(await server.run(['object'])).toEqual(['object']);
    expect(await server.run(['c'])).toEqual([]);
    expect(await started()).toBe(3);
    await server.stop();
    expect(lines).toEqual([
      'The serve command replied "nope" to a batch, so every task in it failed; it starts again for the next batch.',
      'The serve command replied "{"failed":[]}" to a batch, so every task in it failed; it starts again for the next batch.',
    ]);
  });

  it('fails the batch after one that got two replies, and starts the runner again', async () => {
    const { server, lines, started } = await setup();
    expect(await server.run(['twice'])).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await server.run(['a'])).toEqual(['a']);
    expect(await server.run(['b'])).toEqual([]);
    expect(await started()).toBe(2);
    await server.stop();
    expect(lines).toEqual([
      'The serve command replied ""late"" to a batch, so every task in it failed; it starts again for the next batch.',
    ]);
  });

  it('fails every task of a batch that finds the runner gone, and starts it again for the next', async () => {
    const { server, lines, started } = await setup();
    expect(await server.run(['quit'])).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await server.run(['a'])).toEqual(['a']);
    expect(await server.run(['b'])).toEqual([]);
    expect(await started()).toBe(2);
    await server.stop();
    expect(lines).toEqual([
      'The serve command exited with 4 during a batch, so every task in it failed; it starts again for the next batch.',
    ]);
  });

  it('runs the runner with the environment of the worker unless given another', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
    await writeFile(join(dir, 'runner.cjs'), RUNNER);
    const server = new Server('node runner.cjs', { cwd: dir, log: () => {} });
    expect(await server.run(['a', 'fail-b'])).toEqual(['fail-b']);
    expect(await server.stop()).toBe(0);
  });

  it('fails to start a runner that cannot be started at all', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
    const server = new Server('node runner.cjs', { cwd: join(dir, 'missing'), log: () => {} });
    await expect(server.start()).rejects.toThrow('The serve command exited with 127 before it was ready.');
  });

  it('fails to start a runner that exits or writes anything but ready first', async () => {
    await expect((await setup('early')).server.start()).rejects.toThrow(
      'The serve command exited with 2 before it was ready.',
    );
    await expect((await setup('wrong')).server.start()).rejects.toThrow(
      'The serve command wrote "hello" instead of ready.',
    );
  });

  it('stops a runner that is not ready yet, so that it does not outlive the worker', async () => {
    const { server, lines } = await setup('never');
    const start = server.start();
    start.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await server.stop()).toBeUndefined();
    await expect(start).rejects.toThrow('The serve command was stopped before it was ready.');
    expect(await server.stop()).toBeUndefined();
    expect(lines).toEqual([]);
  }, 10_000);

  it('returns the exit status of the runner, and stops one that does not exit', async () => {
    const status = await setup('status');
    await status.server.start();
    expect(await status.server.stop()).toBe(5);
    const hang = await setup('hang');
    await hang.server.start();
    expect(await hang.server.stop(200)).toBe(128);
    expect(hang.lines).toEqual(['The serve command did not exit within 0.2s of the last batch, so it was stopped.']);
  });
});

describe('parseRunner', () => {
  it('takes exactly one of run and serve', () => {
    expect(parseRunner(' rake test ', '')).toEqual({ kind: 'run', command: 'rake test' });
    expect(parseRunner(' rspec ', '')).toEqual({ kind: 'run', command: 'bundle exec rspec' });
    expect(parseRunner('rspec --fail-fast', '')).toEqual({ kind: 'run', command: 'rspec --fail-fast' });
    expect(parseRunner('', 'ruby serve.rb')).toEqual({ kind: 'serve', command: 'ruby serve.rb' });
    expect(parseRunner('', ' rspec ')).toEqual({
      kind: 'serve',
      command: 'bundle exec ruby "$BORED_CI_ADAPTERS/rspec.rb"',
    });
    expect(parseRunner('', 'rspec --tag ~slow')).toEqual({
      kind: 'serve',
      command: 'bundle exec ruby "$BORED_CI_ADAPTERS/rspec.rb" --tag ~slow',
    });
    expect(parseRunner('', 'rspec-queue')).toEqual({ kind: 'serve', command: 'rspec-queue' });
    expect(parseRunner('', 'minitest --seed 1')).toEqual({
      kind: 'serve',
      command: 'bundle exec ruby "$BORED_CI_ADAPTERS/minitest.rb" --seed 1',
    });
    expect(parseRunner('', 'jest --ci')).toEqual({ kind: 'serve', command: 'node "$BORED_CI_ADAPTERS/jest.mjs" --ci' });
    expect(parseRunner('', 'vitest')).toEqual({ kind: 'serve', command: 'node "$BORED_CI_ADAPTERS/vitest.mjs"' });
    expect(parseRunner('', 'toString')).toEqual({ kind: 'serve', command: 'toString' });
    for (const [run, serve] of [
      ['', ' '],
      ['rspec', 'ruby serve.rb'],
    ]) {
      expect(() => parseRunner(run!, serve!)).toThrow(
        'Set exactly one of the run and serve inputs, not both or neither.',
      );
    }
  });
});
