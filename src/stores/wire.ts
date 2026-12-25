import { randomUUID } from 'node:crypto';
import { connect as open, createServer, type AddressInfo, type Socket } from 'node:net';
import { QUEUE_METHODS, REGISTRY_METHODS } from '../artifact-transport.js';
import type {
  Batching,
  Completion,
  Joined,
  Progress,
  QueueOptions,
  QueueSettings,
  WorkerInfo,
  WorkerQueue,
  WorkerRegistry,
} from '../queue.js';
import { message, sleep, type Endpoint } from '../util.js';

// How workers call a store that is in the coordinator's process, through the tunnel: each call is a line of JSON, and
// so is its answer. A worker may call the methods of WorkerQueue and WorkerRegistry and no others, as through the run's
// artifacts.

// What a call reaches: a queue, by its key, or the registry of a coordinator, by its id. A call that reaches nothing
// only asks whether the store answers.
type Target = { queue: string } | { registry: string };

// A call, with an id that its answer carries. A worker that lost the answer sends the call again with the same id, and
// the store then answers what it answered before instead of running the call twice.
interface Request {
  id: string;
  target?: Target;
  method?: string;
  args?: unknown[];
}

// The answer to a call: what the method returned, or why it failed.
interface Reply {
  id: string;
  value?: unknown;
  error?: string;
}

// The longest line that the store reads, which no call comes near.
const LINE_LIMIT = 16 * 1024 * 1024;

// How many answers the store remembers for calls that come again.
const REMEMBERED = 10_000;

// The queues and registries that the store serves.
export interface Served {
  queue(name: string): Promise<WorkerQueue>;
  registry(id: string): Promise<WorkerRegistry>;
}

export interface WireServer {
  // The port that it listens on.
  port: number;
  close(): Promise<void>;
}

// Splits what a socket receives into lines, and ends the connection of a peer that sends a line too long to be a call.
function lines(socket: Socket, each: (line: string) => void): void {
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (data: string) => {
    buffered += data;
    for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (line !== '') each(line);
    }
    if (buffered.length > LINE_LIMIT) socket.destroy();
  });
}

// Serves the queues and registries of a store on a local port, which only this machine reaches, for the gate and the
// tunnel to lead to.
export async function serveWire(port: number, served: Served): Promise<WireServer> {
  const answers = new Map<string, Promise<Reply>>();
  const sockets = new Set<Socket>();

  const run = async ({ id, target, method, args = [] }: Request): Promise<Reply> => {
    try {
      if (target === undefined) return { id, value: 'pong' };
      // JSON has no undefined, so arguments that were left out come as null.
      const given = args.map((arg) => (arg === null ? undefined : arg));
      const registry = 'registry' in target;
      if (typeof method !== 'string' || !(registry ? REGISTRY_METHODS : QUEUE_METHODS).has(method)) {
        throw new Error(`Workers cannot call ${String(method)} on ${registry ? 'the registry' : 'a queue'}.`);
      }
      const object: object = registry ? await served.registry(target.registry) : await served.queue(target.queue);
      const fn = (object as Record<string, (...values: unknown[]) => Promise<unknown>>)[method]!;
      return { id, value: await fn.apply(object, given) };
    } catch (error) {
      return { id, error: message(error) };
    }
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setKeepAlive(true, 10_000);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    lines(socket, (line) => {
      let request: Request;
      try {
        request = JSON.parse(line) as Request;
        if (typeof request.id !== 'string') throw new Error('A call has an id.');
      } catch {
        // Not a worker of bored-ci.
        socket.destroy();
        return;
      }
      let answer = answers.get(request.id);
      if (!answer) {
        answers.set(request.id, (answer = run(request)));
        // The oldest answers go first, long after their calls could come again.
        if (answers.size > REMEMBERED) answers.delete(answers.keys().next().value!);
      }
      void answer.then((reply) => {
        if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
}

interface Pending {
  line: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

// How often a worker tries to connect again, and how long it waits between tries at most, when the connection drops,
// such as when the tunnel reconnects: for about a minute, as it does for Valkey.
const RECONNECTS = 30;
const RECONNECT_MS = 2_000;

// A worker's connection to the store. It connects again when the connection drops, and sends again the calls that had
// no answer, which the store answers once.
export class WireClient {
  private socket?: Socket;
  private readonly pending = new Map<string, Pending>();
  private attempts = 0;
  private closed = false;
  private failed?: Error;

  constructor(
    private readonly endpoint: Endpoint,
    private readonly reconnectMs = RECONNECT_MS,
  ) {
    this.connect();
  }

  private connect(): void {
    const socket = open({ host: this.endpoint.host, port: this.endpoint.port });
    this.socket = socket;
    socket.setKeepAlive(true, 10_000);
    socket.on('connect', () => {
      for (const { line } of this.pending.values()) socket.write(line);
    });
    lines(socket, (line) => {
      const reply = JSON.parse(line) as Reply;
      const waiting = this.pending.get(reply.id);
      if (!waiting) return;
      // An answer means that the connection works.
      this.attempts = 0;
      this.pending.delete(reply.id);
      if (reply.error === undefined) waiting.resolve(reply.value);
      else waiting.reject(new Error(reply.error));
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.closed || this.socket !== socket) return;
      this.attempts += 1;
      if (this.attempts > RECONNECTS) {
        this.fail(new Error("Lost the connection to the coordinator's queue."));
        return;
      }
      void sleep(Math.min(this.attempts * 500, this.reconnectMs)).then(() => {
        if (!this.closed) this.connect();
      });
    });
  }

  private fail(error: Error): void {
    this.failed = error;
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  call(target: Target | undefined, method?: string, args: unknown[] = []): Promise<unknown> {
    if (this.failed) return Promise.reject(this.failed);
    if (this.closed) return Promise.reject(new Error("The connection to the coordinator's queue is closed."));
    const id = randomUUID();
    const request: Request = { id, ...(target && { target, method, args }) };
    // Arguments that were left out travel as null, which the store reads as left out.
    const line = `${JSON.stringify(request)}\n`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { line, resolve, reject });
      if (this.socket && !this.socket.connecting && !this.socket.destroyed) this.socket.write(line);
    });
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.fail(new Error("The connection to the coordinator's queue is closed."));
  }
}

// Connects to the store at an endpoint and waits until it answers, so that a store that is still starting, or a tunnel
// that is still opening, is not mistaken for a broken one.
async function connectAndWait(endpoint: Endpoint, timeoutMs: number): Promise<WireClient> {
  const client = new WireClient(endpoint);
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('No answer.')), timeoutMs);
    });
    await Promise.race([client.call(undefined), timeout]);
  } catch (error) {
    client.close();
    throw new Error(
      `The coordinator's queue did not answer within ${Math.round(timeoutMs / 1000)}s: ${message(error)}`,
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }
  return client;
}

// The queue with the given name in the store at an endpoint, once it answers.
export async function connectWire(endpoint: Endpoint, name: string, timeoutMs: number): Promise<WorkerQueue> {
  return new WireQueue(await connectAndWait(endpoint, timeoutMs), name);
}

// The registry of the coordinator with an id in the store at an endpoint, once it answers.
export async function connectWireRegistry(endpoint: Endpoint, id: string, timeoutMs: number): Promise<WorkerRegistry> {
  return new WireRegistry(await connectAndWait(endpoint, timeoutMs), id);
}

// A queue of the store, as a worker calls it.
export class WireQueue implements WorkerQueue {
  constructor(
    private readonly client: WireClient,
    private readonly name: string,
  ) {}

  private ask<T>(method: Exclude<keyof WorkerQueue, 'close'>, ...args: unknown[]): Promise<T> {
    return this.client.call({ queue: this.name }, method, args) as Promise<T>;
  }

  close(): void {
    this.client.close();
  }

  options(): Promise<QueueOptions> {
    return this.ask('options');
  }

  register(info: WorkerInfo, heartbeatSeconds: number): Promise<string> {
    return this.ask('register', info, heartbeatSeconds);
  }

  heartbeat(id: string, heartbeatSeconds: number): Promise<void> {
    return this.ask('heartbeat', id, heartbeatSeconds);
  }

  take(id: string, batching: Batching, process?: number, slot?: number): Promise<string[]> {
    return this.ask('take', id, batching, process, slot);
  }

  complete(id: string, tasks: string[], failed: string[], retries: number, ran?: Completion): Promise<void> {
    return this.ask('complete', id, tasks, failed, retries, ran);
  }

  release(id: string, process: number, slot: number): Promise<void> {
    return this.ask('release', id, process, slot);
  }

  finish(id: string): Promise<string[]> {
    return this.ask('finish', id);
  }

  failedTasks(id: string): Promise<string[]> {
    return this.ask('failedTasks', id);
  }

  progress(): Promise<Progress> {
    return this.ask('progress');
  }

  drained(): Promise<boolean> {
    return this.ask('drained');
  }

  standby(id: string, seconds: number): Promise<boolean> {
    return this.ask('standby', id, seconds);
  }
}

// The registry of a coordinator in the store, as a worker calls it.
export class WireRegistry implements WorkerRegistry {
  constructor(
    private readonly client: WireClient,
    private readonly id: string,
  ) {}

  private ask<T>(method: Exclude<keyof WorkerRegistry, 'close'>, ...args: unknown[]): Promise<T> {
    return this.client.call({ registry: this.id }, method, args) as Promise<T>;
  }

  close(): void {
    this.client.close();
  }

  join(queue: string, settings?: QueueSettings): Promise<Joined> {
    return this.ask('join', queue, settings);
  }

  settings(queue: string): Promise<QueueSettings> {
    return this.ask('settings', queue);
  }

  isReady(queue: string): Promise<boolean> {
    return this.ask('isReady', queue);
  }
}
