import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { forward } from '../src/forward.js';
import type { Endpoint } from '../src/util.js';

const closing: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

// A service that answers each line with the same line in upper case.
async function shouting(): Promise<{ endpoint: Endpoint; server: Server; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    socket.on('data', (data) => socket.write(data.toString().toUpperCase()));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  closing.push(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
  return { endpoint: { host: '127.0.0.1', port: (server.address() as AddressInfo).port }, server, sockets };
}

async function dial(port: number): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  closing.push(() => socket.destroy());
  await once(socket, 'connect');
  return socket;
}

describe('forward', () => {
  it('keeps a port, and passes what connections say on to a target that is known later, and back', async () => {
    const target = Promise.withResolvers<Endpoint>();
    const front = await forward(target.promise);
    closing.push(() => front.close());
    expect(front.port).toBeGreaterThan(0);
    // Nothing else can take the port while the target starts.
    const other = createServer();
    other.listen(front.port, '127.0.0.1');
    const [error] = (await once(other, 'error')) as [NodeJS.ErrnoException];
    expect(error.code).toBe('EADDRINUSE');

    // What a connection says before the target is known waits for it.
    const early = await dial(front.port);
    early.write('early\n');
    const service = await shouting();
    target.resolve(service.endpoint);
    expect(String((await once(early, 'data'))[0])).toBe('EARLY\n');

    const late = await dial(front.port);
    late.write('late\n');
    expect(String((await once(late, 'data'))[0])).toBe('LATE\n');
  });

  it('closes each side of a connection when the other closes', async () => {
    const service = await shouting();
    const front = await forward(Promise.resolve(service.endpoint));
    closing.push(() => front.close());

    const first = await dial(front.port);
    first.write('a\n');
    await once(first, 'data');
    service.sockets[0]!.destroy();
    await once(first, 'close');

    const second = await dial(front.port);
    second.write('b\n');
    await once(second, 'data');
    const closed = once(service.sockets[1]!, 'close');
    second.destroy();
    await closed;
  });

  it('ends connections when the target never starts, and opens none for those that closed before it did', async () => {
    const failed = await forward(Promise.reject(new Error('The store did not start.')));
    closing.push(() => failed.close());
    await once(await dial(failed.port), 'close');

    // A connection that closed before the target was known goes nowhere.
    const service = await shouting();
    const target = Promise.withResolvers<Endpoint>();
    const slow = await forward(target.promise);
    closing.push(() => slow.close());
    const gone = await dial(slow.port);
    gone.resetAndDestroy();
    await once(gone, 'close');
    await new Promise((done) => setTimeout(done, 50));
    target.resolve(service.endpoint);
    await new Promise((done) => setTimeout(done, 50));
    expect(service.sockets).toHaveLength(0);
  });

  it('closes its connections when it closes', async () => {
    const service = await shouting();
    const front = await forward(Promise.resolve(service.endpoint));
    const socket = await dial(front.port);
    socket.write('a\n');
    await once(socket, 'data');
    const closed = once(socket, 'close');
    await front.close();
    await closed;
  });
});
