import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

// The serve protocol, between a worker and a runner that it starts once and feeds batches. The runner reads the
// batches on its standard input, each a JSON array of tasks on one line, and writes its replies on file descriptor 3,
// one per line, so that its standard output and error stay free for test output: ready once it can take a batch, then
// for each batch a JSON array of the tasks in it that failed. The worker closes the runner's standard input when there
// is nothing left to run, and the runner then exits.

export interface ServerOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  log: (line: string) => void;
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
    const child = spawn('bash', ['-eo', 'pipefail', '-c', this.command], {
      cwd: this.options.cwd,
      env: { ...(this.options.env ?? process.env), BORED_CI_SERVE: '1' },
      stdio: ['pipe', 'inherit', 'inherit', 'pipe'],
      // In a process group of its own, so that stopping it stops whatever it started.
      detached: true,
    });
    // A runner that exits closes its standard input, and writing a batch to it then fails, which its reply reports.
    child.stdin!.on('error', () => {});
    const exited = new Promise<number>((resolve) => {
      child.on('error', () => resolve(127));
      child.on('close', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
    });
    const running = { child, replies: new Lines(child.stdio[3] as Readable), exited };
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

  // Runs a batch, starting the runner first unless it is running, and returns the tasks in it that failed. Every task
  // in the batch fails when the runner exits or replies with anything else, and the runner then starts again for the
  // next batch.
  async run(tasks: string[]): Promise<string[]> {
    await this.start();
    const running = this.running!;
    running.child.stdin!.write(`${JSON.stringify(tasks)}\n`);
    const line = await running.replies.next();
    const failed = line === undefined ? undefined : parseFailed(line, tasks);
    if (failed) return failed;
    this.running = undefined;
    kill(running.child);
    this.options.log(
      line === undefined
        ? `The serve command exited with ${await running.exited} during a batch, so every task in it failed; it starts again for the next batch.`
        : `The serve command replied "${line}" to a batch, so every task in it failed; it starts again for the next batch.`,
    );
    return tasks;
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

// Stops a runner and whatever it started, in its process group.
function kill(child: ChildProcess): void {
  try {
    process.kill(-child.pid!, 'SIGTERM');
  } catch {
    // It already exited.
  }
}

// Reads a reply to a batch, a JSON array of the tasks in it that failed, keeping only tasks of the batch.
function parseFailed(line: string, tasks: string[]): string[] | undefined {
  let reply: unknown;
  try {
    reply = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!Array.isArray(reply) || !reply.every((task) => typeof task === 'string')) return undefined;
  const failed = new Set(reply as string[]);
  return tasks.filter((task) => failed.has(task));
}
