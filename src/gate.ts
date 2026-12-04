import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import type { Endpoint } from './client.js';
import { message } from './client.js';

// Anyone who learns the tunnel's address can open a connection through it, so the coordinator puts a gate in front of
// the store. The gate sends a line with a new challenge, reads one line in answer, and passes the connection on to the
// store only when the answer proves that it comes from a job in the same run. Workers connect to a passage on their
// own runner, which answers the challenge and then carries the store's protocol unchanged.
const GREETING = 'bored-ci-gate 1';
const MAX_LINE = 16 * 1024;

// Checks an answer to a challenge, throwing an error that says why it is refused.
export type Verify = (answer: string, challenge: string) => Promise<void>;
// Answers a challenge.
export type Answer = (challenge: string) => Promise<string>;

export interface GateOptions {
  // How long to wait for each line of the handshake.
  timeoutMs?: number;
  log?: (line: string) => void;
}

export interface Gate {
  port: number;
  close(): void;
}

export interface Passage extends Endpoint {
  // Passes the gate once, throwing the reason when the gate refuses, so that a worker can report it.
  check(): Promise<void>;
  close(): void;
}

interface Line {
  line: string;
  // Bytes that arrived after the line.
  rest: Buffer;
}

// Reads one line from a socket, after any bytes already read from it, leaving it paused, so that what follows can be
// piped elsewhere.
function readLine(socket: Socket, timeoutMs: number, read: Buffer = Buffer.alloc(0)): Promise<Line> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (outcome: Line | Error) => {
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onClose);
      socket.pause();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end >= 0) {
        finish({ line: buffer.subarray(0, end).toString().replace(/\r$/, ''), rest: buffer.subarray(end + 1) });
      } else if (buffer.length > MAX_LINE) finish(new Error('The handshake line is too long.'));
    };
    const onClose = () => finish(new Error('The connection closed during the handshake.'));
    const timer = setTimeout(
      () => finish(new Error(`The handshake took longer than ${timeoutMs / 1000} second(s).`)),
      timeoutMs,
    );
    socket.on('data', onData);
    socket.once('close', onClose);
    onData(read);
    if (settled) return;
    // The other end may have closed while this side was busy, after its last bytes were already read.
    if (socket.destroyed || socket.readableEnded) onClose();
    else socket.resume();
  });
}

// Joins two sockets, so that closing either closes both.
function join(first: Socket, second: Socket, rest: Buffer): void {
  if (rest.length > 0) second.write(rest);
  first.on('close', () => second.destroy());
  second.on('close', () => first.destroy());
  first.pipe(second);
  second.pipe(first);
}

// Opens a socket whose errors close it rather than crash the process, waiting until it connects.
async function open(endpoint: Endpoint, sockets: Set<Socket>): Promise<Socket> {
  const socket = track(connect(endpoint.port, endpoint.host), sockets);
  await once(socket, 'connect');
  return socket;
}

function track(socket: Socket, sockets: Set<Socket>): Socket {
  sockets.add(socket);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => sockets.delete(socket));
  return socket;
}

async function listen(
  handle: (socket: Socket) => void,
  sockets: Set<Socket>,
): Promise<{ port: number; close(): void }> {
  const server = createServer((socket) => handle(track(socket, sockets)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.close();
      sockets.forEach((socket) => socket.destroy());
    },
  };
}

// Opens the gate on a local port, in front of the store at target.
export async function openGate(target: Endpoint, verify: Verify, options: GateOptions = {}): Promise<Gate> {
  const { timeoutMs = 10_000, log = () => undefined } = options;
  const sockets = new Set<Socket>();
  return listen((client) => {
    const challenge = randomBytes(16).toString('hex');
    client.write(`${GREETING} ${challenge}\n`);
    readLine(client, timeoutMs)
      .then(async ({ line, rest }) => {
        await verify(line, challenge);
        const store = await open(target, sockets).catch((error: unknown) => {
          throw new Error(`Could not reach the store: ${message(error)}.`);
        });
        client.write('ok\n');
        join(client, store, rest);
      })
      .catch((error: unknown) => {
        log(`Refused a connection: ${message(error)}`);
        client.end(`refused ${message(error)}\n`);
      });
  }, sockets);
}

// Passes the gate at remote, returning the open socket and any bytes that followed the gate's reply.
async function pass(
  remote: Endpoint,
  answer: Answer,
  timeoutMs: number,
  sockets: Set<Socket>,
): Promise<Line & { socket: Socket }> {
  const socket = await open(remote, sockets);
  try {
    const greeting = await readLine(socket, timeoutMs);
    if (!greeting.line.startsWith(`${GREETING} `)) {
      throw new Error('The queue did not greet this worker as a bored-ci gate does.');
    }
    socket.write(`${await answer(greeting.line.slice(GREETING.length + 1))}\n`);
    const reply = await readLine(socket, timeoutMs, greeting.rest);
    if (reply.line.startsWith('refused '))
      throw new Error(`The coordinator refused the connection: ${reply.line.slice(8)}`);
    if (reply.line !== 'ok') throw new Error(`The coordinator replied with "${reply.line}" to the handshake.`);
    return { ...reply, socket };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

// Opens a passage on a local port that carries each connection through the gate at remote.
export async function openPassage(remote: Endpoint, answer: Answer, options: GateOptions = {}): Promise<Passage> {
  const { timeoutMs = 10_000, log = () => undefined } = options;
  const sockets = new Set<Socket>();
  const server = await listen((local) => {
    // Holds what the client sends until the gate lets the connection through.
    local.pause();
    pass(remote, answer, timeoutMs, sockets)
      .then(({ socket, rest }) => {
        if (rest.length > 0) local.write(rest);
        join(socket, local, Buffer.alloc(0));
        local.resume();
      })
      .catch((error: unknown) => {
        log(message(error));
        local.destroy();
      });
  }, sockets);
  return {
    host: '127.0.0.1',
    port: server.port,
    check: async () => {
      (await pass(remote, answer, timeoutMs, sockets)).socket.destroy();
    },
    close: server.close,
  };
}
