import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { PassThrough, type Readable } from 'node:stream';
import { exitStatus } from './commands.js';
import { eachLine } from './processes.js';

// The serve protocol, between a worker and a runner that it starts once and feeds batches. The runner reads the
// batches on its standard input, each a JSON array of tasks on one line, and writes its replies on file descriptor 3,
// one per line, so that its standard output and error stay free for test output: ready once it can take a batch, then
// for each batch a JSON array of the tasks in it that failed, or an object with that array in failed and, in seconds,
// how long each task took, such as {"failed":["a"],"seconds":{"a":1.5,"b":0.2}}, and, in seed, the seed that ordered
// the batch, for a runner that orders tests at random. The worker closes the runner's standard input when there
// is nothing left to run, and the runner then exits.
//
// Windows does not pass file descriptor 3 on to what bash starts, so there the runner replies instead on a connection
// to a port of this machine, whose address it finds in BORED_CI_REPLIES, such as 127.0.0.1:50123.

export interface ServerOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  log: (line: string) => void;
  // Takes what the runner prints, line by line, for a worker that starts several and marks whose each line is; without
  // it the runner prints where the worker does.
  output?: (line: string) => void;
  // Where the runner replies: on file descriptor 3, or on a connection to the address in BORED_CI_REPLIES, which is
  // the default on Windows.
  replies?: 'descriptor' | 'socket';
}

// The lines that a stream gives, one at a time, and then undefined once it closes.
class Lines {
  private readonly lines: string[] = [];
  private readonly waiting: ((line: string | undefined) => void)[] = [];
  private closed = false;

  constructor(stream: Readable) {
    createInterface({ input: stream, crlfDelay: Infinity })
      .on('line', (line) => {
        const waiter = this.waiting.shift();
        if (waiter) waiter(line);
        else this.lines.push(line);
      })
      .on('close', () => {
        this.closed = true;
        this.waiting.splice(0).forEach((waiter) => waiter(undefined));
      });
  }

  next(): Promise<string | undefined> {
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift());
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => this.waiting.push(resolve));
  }
}

// What a batch ran to: the tasks in it that failed, and how many seconds each task took and the seed that ordered it,
// when the runner says.
export interface Ran {
  failed: string[];
  seconds?: Record<string, number>;
  // The seed that ordered the batch, for a runner that orders tests at random and says which.
  seed?: number;
}

interface Running {
  child: ChildProcess;
  replies: Lines;
  exited: Promise<number>;
}

// A runner that speaks the serve protocol, started with bash from the serve command.
export class Server {
  private running?: Running;
  // The runner from when it starts until it is ready, so that it can be stopped before it is.
  private starting?: Running;

  constructor(
    private readonly command: string,
    private readonly options: ServerOptions,
  ) {}

  // Starts the runner, unless it is running, and waits until it is ready to take a batch.
  async start(): Promise<void> {
    if (this.running) return;
    const socket = (this.options.replies ?? (WINDOWS ? 'socket' : 'descriptor')) === 'socket';
    const listener = socket ? await listen() : undefined;
    const { output } = this.options;
    const print = output ? 'pipe' : 'inherit';
    const child = spawn('bash', ['-eo', 'pipefail', '-c', this.command], {
      cwd: this.options.cwd,
      env: {
        ...(this.options.env ?? process.env),
        BORED_CI_SERVE: '1',
        ...(listener && { BORED_CI_REPLIES: listener.address }),
      },
      stdio: listener ? ['pipe', print, print] : ['pipe', print, print, 'pipe'],
      // In a process group of its own, so that stopping it stops whatever it started; on Windows, where there are
      // none, stopping it stops the processes under it instead.
      detached: !WINDOWS,
    });
    // A runner that exits closes its standard input, and writing a batch to it then fails, which its reply reports.
    child.stdin!.on('error', () => {});
    // Everything that the runner printed is passed on before it counts as exited.
    const printed = output ? eachLine([child.stdout, child.stderr], output) : Promise.resolve();
    const exited = new Promise<number>((resolve) => {
      child.on('error', () => resolve(127));
      child.on('close', (code, signal) => void printed.then(() => resolve(exitStatus(code, signal))));
    });
    // A runner that exits without connecting has no more to say.
    if (listener) void exited.then(() => listener.close());
    const running = { child, replies: new Lines(listener?.replies ?? (child.stdio[3] as Readable)), exited };
    this.starting = running;
    const line = await running.replies.next();
    if (this.starting !== running) throw new Error('The serve command was stopped before it was ready.');
    this.starting = undefined;
    if (line?.trim() === 'ready') {
      this.running = running;
      return;
    }
    kill(child);
    if (line === undefined) throw new Error(`The serve command exited with ${await exited} before it was ready.`);
    throw new Error(`The serve command wrote "${line}" instead of ready.`);
  }

  // Runs a batch, starting the runner first unless it is running, and returns the tasks in it that failed.
  async run(tasks: string[]): Promise<string[]> {
    return (await this.runTimed(tasks)).failed;
  }

  // Runs a batch, starting the runner first unless it is running, and returns the tasks in it that failed, with how long
  // each task took when the runner says. Every task in the batch fails when the runner exits or replies with anything
  // else, and the runner then starts again for the next batch.
  async runTimed(tasks: string[]): Promise<Ran> {
    await this.start();
    const running = this.running!;
    running.child.stdin!.write(`${JSON.stringify(tasks)}\n`);
    const line = await running.replies.next();
    const ran = line === undefined ? undefined : parseReply(line, tasks);
    if (ran) return ran;
    this.running = undefined;
    kill(running.child);
    this.options.log(
      line === undefined
        ? `The serve command exited with ${await running.exited} during a batch, so every task in it failed; it starts again for the next batch.`
        : `The serve command replied "${line}" to a batch, so every task in it failed; it starts again for the next batch.`,
    );
    return { failed: tasks };
  }

  // Closes the runner's standard input and waits for it to exit, stopping it after graceMs, and returns its exit
  // status, if it was running. A runner that is still starting has run nothing, and would otherwise become ready and
  // wait for batches that never come, so it is stopped at once.
  async stop(graceMs = 60_000): Promise<number | undefined> {
    const starting = this.starting;
    if (starting) {
      this.starting = undefined;
      kill(starting.child);
      await starting.exited;
      return undefined;
    }
    const running = this.running;
    if (!running) return undefined;
    this.running = undefined;
    running.child.stdin!.end();
    const timer = setTimeout(() => {
      this.options.log(
        `The serve command did not exit within ${graceMs / 1000}s of the last batch, so it was stopped.`,
      );
      kill(running.child);
    }, graceMs);
    try {
      return await running.exited;
    } finally {
      clearTimeout(timer);
    }
  }
}

const WINDOWS = process.platform === 'win32';

// A port of this machine that takes the replies of one runner: its address, what the first connection to it writes,
// and a way to close it for a runner that never connects.
async function listen(): Promise<{ address: string; replies: Readable; close: () => void }> {
  const replies = new PassThrough();
  const server = createServer((connection) => {
    // The runner is the first to connect, and nothing else may reply for it.
    server.close();
    // A runner that is stopped may reset the connection instead of closing it.
    connection.on('error', () => {});
    connection.on('close', () => replies.end());
    connection.pipe(replies, { end: false });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    replies,
    close: () => {
      if (!server.listening) return;
      server.close();
      replies.end();
    },
  };
}

// Stops a runner and whatever it started: its process group, or on Windows the processes under it.
function kill(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (WINDOWS) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    // It already exited.
  }
}

// Reads a reply to a batch, a JSON array of the tasks in it that failed, or an object with that array in failed and the
// seconds of each task in seconds, keeping only tasks of the batch.
function parseReply(line: string, tasks: string[]): Ran | undefined {
  let reply: unknown;
  try {
    reply = JSON.parse(line);
  } catch {
    return undefined;
  }
  const timed = typeof reply === 'object' && reply !== null && !Array.isArray(reply);
  const list: unknown = timed ? (reply as { failed?: unknown }).failed : reply;
  if (!Array.isArray(list) || !list.every((task) => typeof task === 'string')) return undefined;
  const failed = new Set(list as string[]);
  const ran: Ran = { failed: tasks.filter((task) => failed.has(task)) };
  if (!timed) return ran;
  const { seed } = reply as { seed?: unknown };
  if (seed !== undefined) {
    if (!Number.isSafeInteger(seed) || (seed as number) < 0) return undefined;
    ran.seed = seed as number;
  }
  if ((reply as { seconds?: unknown }).seconds === undefined) return ran;
  const seconds = (reply as { seconds: unknown }).seconds;
  if (typeof seconds !== 'object' || seconds === null || Array.isArray(seconds)) return undefined;
  const entries = Object.entries(seconds);
  if (!entries.every(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0))
    return undefined;
  const known = new Set(tasks);
  ran.seconds = Object.fromEntries(entries.filter(([task]) => known.has(task))) as Record<string, number>;
  return ran;
}
