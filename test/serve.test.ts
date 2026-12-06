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
// Replies go to file descriptor 3, or to the port in BORED_CI_REPLIES when the worker sets it.
const [host, port] = (process.env.BORED_CI_REPLIES ?? '').split(':');
const socket = port && require('node:net').connect(Number(port), host);
const reply = (text) => (socket ? socket.write(text) : fs.writeSync(3, text));
const exit = (status) => (socket ? socket.end(() => process.exit(status)) : process.exit(status));
if (mode === 'early') process.exit(2);
if (mode === 'never') return setInterval(() => {}, 1000);
fs.writeFileSync('started', String((Number(fs.existsSync('started') && fs.readFileSync('started', 'utf8')) || 0) + 1));
reply(mode === 'wrong' ? 'hello\\n' : 'ready\\n');
if (mode === 'hang') setInterval(() => {}, 1000);
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const tasks = JSON.parse(line);
  if (tasks.includes('crash')) process.exit(3);
  if (tasks.includes('garbage')) return reply('nope\\n');
  if (tasks.includes('object')) return reply('{"failed":"object"}\\n');
  if (tasks.includes('badseconds')) return reply('{"failed":[],"seconds":{"badseconds":-1}}\\n');
  if (tasks.includes('listseconds')) return reply('{"failed":[],"seconds":[1]}\\n');
  if (tasks.includes('badseed')) return reply('{"failed":[],"seed":-1}\\n');
  if (tasks.includes('seeded')) return reply('{"failed":[],"seed":1234}\\n');
  if (tasks.includes('timed')) {
    return reply(JSON.stringify({ failed: ['timed'], seconds: { timed: 1.5, slow: 2, other: 3 } }) + '\\n');
  }
  if (tasks.includes('untimed')) return reply('{"failed":[]}\\n');
  if (tasks.includes('twice')) return reply('[]\\n"late"\\n');
  if (tasks.includes('quit')) return reply('[]\\n') && exit(4);
  console.log('ran ' + tasks.join(' ') + ' with ' + process.env.BORED_CI_SERVE);
  reply(JSON.stringify([...tasks.filter((task) => task.startsWith('fail')), 'unknown']) + '\\n');
});
lines.on('close', () => mode !== 'hang' && process.exit(mode === 'status' ? 5 : 0));
`;

// Where the runner replies: Windows does not pass file descriptor 3 on to it, so there only on a port.
const WINDOWS = process.platform === 'win32';
const REPLIES = WINDOWS ? (['socket'] as const) : (['descriptor', 'socket'] as const);

async function setup(replies: 'descriptor' | 'socket', mode = '') {
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
  await writeFile(join(dir, 'runner.cjs'), RUNNER);
  const lines: string[] = [];
  const server = new Server('node runner.cjs', {
    cwd: dir,
    env: { ...process.env, MODE: mode },
    log: (line) => lines.push(line),
    replies,
  });
  const started = async () => Number(await readFile(join(dir, 'started'), 'utf8'));
  return { server, lines, started };
}

describe.each(REPLIES)('Server with replies on a %s', (replies) => {
  it('starts the runner once and returns the failed tasks of each batch', async () => {
    const { server, lines, started } = await setup(replies);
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
    const { server, lines, started } = await setup(replies);
    expect(await server.run(['a', 'crash'])).toEqual(['a', 'crash']);
    expect(await server.run(['fail-b'])).toEqual(['fail-b']);
    expect(await started()).toBe(2);
    await server.stop();
    expect(lines).toEqual([
      'The serve command exited with 3 during a batch, so every task in it failed; it starts again for the next batch.',
    ]);
  });

  it('fails every task of a batch that gets another reply, and starts the runner again', async () => {
    const { server, lines, started } = await setup(replies);
    expect(await server.run(['garbage', 'b'])).toEqual(['garbage', 'b']);
    expect(await server.run(['object'])).toEqual(['object']);
    expect(await server.run(['badseconds'])).toEqual(['badseconds']);
    expect(await server.run(['listseconds'])).toEqual(['listseconds']);
    expect(await server.run(['badseed'])).toEqual(['badseed']);
    expect(await server.run(['c'])).toEqual([]);
    expect(await started()).toBe(6);
    await server.stop();
    expect(lines).toEqual([
      'The serve command replied "nope" to a batch, so every task in it failed; it starts again for the next batch.',
      'The serve command replied "{"failed":"object"}" to a batch, so every task in it failed; it starts again for the next batch.',
      'The serve command replied "{"failed":[],"seconds":{"badseconds":-1}}" to a batch, so every task in it failed; it starts again for the next batch.',
      'The serve command replied "{"failed":[],"seconds":[1]}" to a batch, so every task in it failed; it starts again for the next batch.',
      'The serve command replied "{"failed":[],"seed":-1}" to a batch, so every task in it failed; it starts again for the next batch.',
    ]);
  });

  it('takes the seconds of each task of the batch from a reply that gives them', async () => {
    const { server, lines } = await setup(replies);
    expect(await server.runTimed(['timed', 'slow'])).toEqual({ failed: ['timed'], seconds: { timed: 1.5, slow: 2 } });
    expect(await server.runTimed(['untimed'])).toEqual({ failed: [] });
    expect(await server.runTimed(['seeded'])).toEqual({ failed: [], seed: 1234 });
    expect(await server.runTimed(['a', 'fail'])).toEqual({ failed: ['fail'] });
    await server.stop();
    expect(lines).toEqual([]);
  });

  it('fails the batch after one that got two replies, and starts the runner again', async () => {
    const { server, lines, started } = await setup(replies);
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
    const { server, lines, started } = await setup(replies);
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

  it('gives what the runner prints line by line when asked to, all of it before it has stopped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
    await writeFile(join(dir, 'runner.cjs'), RUNNER);
    const printed: string[] = [];
    const output = (line: string) => printed.push(line);
    const server = new Server('echo starting >&2; node runner.cjs', { cwd: dir, log: () => {}, output, replies });
    expect(await server.run(['a', 'fail-b'])).toEqual(['fail-b']);
    expect(await server.stop()).toBe(0);
    expect(printed).toEqual(['starting', expect.stringMatching(/^ran a fail-b with /)]);
  });

  it('runs the runner with the environment of the worker unless given another', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
    await writeFile(join(dir, 'runner.cjs'), RUNNER);
    const server = new Server('node runner.cjs', { cwd: dir, log: () => {}, replies });
    expect(await server.run(['a', 'fail-b'])).toEqual(['fail-b']);
    expect(await server.stop()).toBe(0);
  });

  it('fails to start a runner that cannot be started at all', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
    const server = new Server('node runner.cjs', { cwd: join(dir, 'missing'), log: () => {}, replies });
    await expect(server.start()).rejects.toThrow('The serve command exited with 127 before it was ready.');
  });

  it('fails to start a runner that exits or writes anything but ready first', async () => {
    await expect((await setup(replies, 'early')).server.start()).rejects.toThrow(
      'The serve command exited with 2 before it was ready.',
    );
    await expect((await setup(replies, 'wrong')).server.start()).rejects.toThrow(
      'The serve command wrote "hello" instead of ready.',
    );
  });

  it('stops a runner that is not ready yet, so that it does not outlive the worker', async () => {
    const { server, lines } = await setup(replies, 'never');
    const start = server.start();
    start.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await server.stop()).toBeUndefined();
    await expect(start).rejects.toThrow('The serve command was stopped before it was ready.');
    expect(await server.stop()).toBeUndefined();
    expect(lines).toEqual([]);
  }, 10_000);

  it('returns the exit status of the runner, and stops one that does not exit', async () => {
    const status = await setup(replies, 'status');
    await status.server.start();
    expect(await status.server.stop()).toBe(5);
    const hang = await setup(replies, 'hang');
    await hang.server.start();
    // Windows stops the runner with a status of its own rather than with a signal.
    expect(await hang.server.stop(200)).toBe(WINDOWS ? 1 : 128);
    expect(hang.lines).toEqual(['The serve command did not exit within 0.2s of the last batch, so it was stopped.']);
  });
});

describe('Server', () => {
  it('replies on file descriptor 3 by default, and on a port on Windows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
    await writeFile(join(dir, 'runner.cjs'), RUNNER);
    await writeFile(
      join(dir, 'replies.cjs'),
      `require('node:fs').writeFileSync('replies', process.env.BORED_CI_REPLIES ?? '');`,
    );
    const server = new Server('node replies.cjs && node runner.cjs', { cwd: dir, log: () => {} });
    expect(await server.run(['a', 'fail-b'])).toEqual(['fail-b']);
    expect(await server.stop()).toBe(0);
    expect(await readFile(join(dir, 'replies'), 'utf8')).toMatch(WINDOWS ? /^127\.0\.0\.1:\d+$/ : /^$/);
  });

  it('takes the replies of the first connection only, and gives the runner its address', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bored-ci-serve-'));
    // A runner that connects, and then finds that nothing else can: the connection is refused, or reset when it races
    // the worker closing its port.
    await writeFile(
      join(dir, 'runner.cjs'),
      `
const net = require('node:net');
const [host, port] = process.env.BORED_CI_REPLIES.split(':');
const socket = net.connect(Number(port), host, () => {
  net.connect(Number(port), host).on('error', (error) => socket.write(error.code + '\\n'));
});
`,
    );
    const server = new Server('node runner.cjs', { cwd: dir, log: () => {}, replies: 'socket' });
    await expect(server.start()).rejects.toThrow(/^The serve command wrote "ECONN(REFUSED|RESET)" instead of ready\.$/);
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
