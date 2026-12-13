import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { connect as connectTls, createServer as createTlsServer } from 'node:tls';
import type { Certificate } from './certificate.js';
import { checkScope, DEFAULT_SCOPE } from './scope.js';
import type { Endpoint } from '../client.js';
import { message } from '../client.js';

// Anyone who learns the tunnel's address can open a connection through it, so the coordinator puts a gate in front of
// the store. The gate sends a line with a new challenge, reads one line in answer, and passes the connection on to the
// store only when the answer proves that it comes from a job in the same run. Workers connect to a passage on their
// own runner, which answers the challenge and then carries the store's protocol unchanged.
//
// The tunnel is not private: whoever runs it can read and change what passes. So the gate can speak TLS, with the
// certificate that the coordinator made for the run, and the passage then trusts that certificate and no other. The
// handshake and the store's protocol both go inside it, and the tunnel only carries bytes that it cannot read or change.
// The greeting names the protocol and its version, which changes when the handshake changes incompatibly.
const VERSION = 2;

const CLOSED = 'The connection closed during the handshake.';
const greetingOf = (scope: string) => `${scope}-gate ${VERSION}`;
const MAX_LINE = 16 * 1024;

// Checks an answer to a challenge, throwing an error that says why it is refused.
export type Verify = (answer: string, challenge: string) => Promise<void>;
// Answers a challenge.
export type Answer = (challenge: string) => Promise<string>;

export interface GateOptions {
  // How long to wait for each line of the handshake.
  timeoutMs?: number;
  log?: (line: string) => void;
  // The certificate and key that the gate speaks TLS with. Without them, it speaks the plain protocol.
  certificate?: Certificate;
  // The only client certificate, in PEM, that the gate lets through the TLS handshake. Without it, any client may go on
  // to the handshake of lines. It needs a certificate to speak TLS with.
  clients?: string;
  // The first word of the greeting, which the passage must have too.
  scope?: string;
}

export interface PassageOptions extends Omit<GateOptions, 'certificate' | 'clients'> {
  // The only certificate, in PEM, that the passage trusts the gate to present. Without it, the passage speaks the
  // plain protocol.
  trust?: string;
  // The certificate and key that the passage shows the gate, when the gate asks clients for one.
  identity?: Certificate;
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
    const onClose = () => finish(new Error(CLOSED));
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

// Opens a socket whose errors close it rather than crash the process, waiting until it connects, and with TLS until the
// certificate has checked out: only the one given is trusted, whatever name the endpoint has, since the certificate
// stands for the coordinator and the tunnel's host is not its name.
async function open(endpoint: Endpoint, sockets: Set<Socket>, trust?: string, identity?: Certificate): Promise<Socket> {
  if (trust === undefined) {
    const socket = track(connect(endpoint.port, endpoint.host), sockets);
    await once(socket, 'connect');
    return socket;
  }
  const socket = track(
    connectTls({
      host: endpoint.host,
      port: endpoint.port,
      ca: trust,
      ...(identity ? { cert: identity.cert, key: identity.key } : {}),
      minVersion: 'TLSv1.3',
      checkServerIdentity: () => undefined,
    }),
    sockets,
  );
  await once(socket, 'secureConnect').catch((error: unknown) => {
    throw new Error(`Could not open an encrypted connection to the coordinator: ${reason(error)}.`);
  });
  return socket;
}

// Why a TLS connection failed, in words that say what it means: OpenSSL's say little, and differ between versions.
function reason(error: unknown): string {
  const { code = '', reason: why } = error as NodeJS.ErrnoException & { reason?: string };
  if (/^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT|CERT_|UNABLE_TO_)/.test(code)) {
    return "the queue's certificate is not the one that the coordinator published, so someone may be in the middle of the connection";
  }
  return (why ?? message(error)).replace(/[.\s]+$/, '');
}

function track(socket: Socket, sockets: Set<Socket>): Socket {
  sockets.add(socket);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => sockets.delete(socket));
  return socket;
}

interface Listening {
  certificate?: Certificate | undefined;
  // The only client certificate that the TLS handshake lets through.
  clients?: string | undefined;
  // How long a client has to finish the TLS handshake, which it need not do before it sends its first line.
  timeoutMs: number;
  // Called with a client that fails the TLS handshake, which no connection then follows.
  refused?: (error: Error) => void;
}

async function listen(
  handle: (socket: Socket) => void,
  sockets: Set<Socket>,
  { certificate, clients, timeoutMs, refused }: Listening,
): Promise<{ port: number; close(): void }> {
  const connection = (socket: Socket) => handle(track(socket, sockets));
  const server: Server = certificate
    ? createTlsServer(
        {
          cert: certificate.cert,
          key: certificate.key,
          minVersion: 'TLSv1.3',
          handshakeTimeout: timeoutMs,
          ...(clients === undefined ? {} : { requestCert: true, rejectUnauthorized: true, ca: clients }),
        },
        connection,
      ).on('tlsClientError', (error, socket) => {
        refused?.(error);
        // With a listener, the server leaves the socket open, so that a client that never starts the handshake would
        // hold it for ever.
        socket.destroy();
      })
    : createServer(connection);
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
  const { timeoutMs = 10_000, log = () => undefined, certificate, clients, scope = DEFAULT_SCOPE } = options;
  if (clients !== undefined && !certificate)
    throw new Error('A gate that checks the certificates of clients must speak TLS.');
  const greeting = greetingOf(checkScope(scope));
  const sockets = new Set<Socket>();
  const refused = (error: Error) => log(`Refused a connection: ${reason(error)}.`);
  return listen(
    (client) => {
      const challenge = randomBytes(16).toString('hex');
      client.write(`${greeting} ${challenge}\n`);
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
    },
    sockets,
    { certificate, clients, timeoutMs, refused },
  );
}

// Passes the gate at remote, returning the open socket and any bytes that followed the gate's reply.
async function pass(
  remote: Endpoint,
  answer: Answer,
  timeoutMs: number,
  sockets: Set<Socket>,
  scope: string,
  trust?: string,
  identity?: Certificate,
): Promise<Line & { socket: Socket }> {
  const socket = await open(remote, sockets, trust, identity);
  try {
    const greeting = await readLine(socket, timeoutMs).catch((error: unknown) => {
      // A gate that checks certificates closes the connection of a client that has none, or the wrong one, before any line.
      if (trust !== undefined && message(error) === CLOSED) {
        throw new Error(
          `The coordinator closed the connection before it greeted this worker, which it does when it does not accept the certificate of this job${identity ? '' : ', which has none'}.`,
        );
      }
      throw error;
    });
    const expected = greetingOf(scope);
    if (!greeting.line.startsWith(`${expected} `)) {
      throw new Error(`The coordinator did not greet this worker as a ${scope} gate of version ${VERSION} does.`);
    }
    socket.write(`${await answer(greeting.line.slice(expected.length + 1))}\n`);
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
export async function openPassage(remote: Endpoint, answer: Answer, options: PassageOptions = {}): Promise<Passage> {
  const { timeoutMs = 10_000, log = () => undefined, trust, identity, scope = DEFAULT_SCOPE } = options;
  checkScope(scope);
  const sockets = new Set<Socket>();
  const server = await listen(
    (local) => {
      // Holds what the client sends until the gate lets the connection through.
      local.pause();
      pass(remote, answer, timeoutMs, sockets, scope, trust, identity)
        .then(({ socket, rest }) => {
          if (rest.length > 0) local.write(rest);
          join(socket, local, Buffer.alloc(0));
          local.resume();
        })
        .catch((error: unknown) => {
          log(message(error));
          local.destroy();
        });
    },
    sockets,
    { timeoutMs },
  );
  return {
    host: '127.0.0.1',
    port: server.port,
    check: async () => {
      (await pass(remote, answer, timeoutMs, sockets, scope, trust, identity)).socket.destroy();
    },
    close: server.close,
  };
}
