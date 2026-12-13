import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Endpoint } from '../../src/client.js';
import { makeCertificate, type Certificate } from '../../src/channel/certificate.js';
import { openGate, openPassage, type Gate, type Passage } from '../../src/channel/gate.js';
import { connectValkey } from '../../src/stores/valkey.js';
import { endpoint, fixed, prefix } from '../valkey.js';

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

function track<T extends Gate | Passage>(opened: T): T {
  closers.push(() => opened.close());
  return opened;
}

const local = (port: number): Endpoint => ({ host: '127.0.0.1', port });

// Accepts only the answer derived from its own challenge, as a token issued for that challenge is.
async function gate(
  lines: string[] = [],
  timeoutMs = 2_000,
  target: Endpoint = endpoint,
  certificate?: Certificate,
): Promise<Gate> {
  return track(
    await openGate(
      target,
      async (answer, challenge) => {
        if (answer !== `answer-${challenge}`) throw new Error('Wrong answer.');
      },
      { timeoutMs, log: (line) => lines.push(line), ...(certificate ? { certificate } : {}) },
    ),
  );
}

async function passage(
  remote: Endpoint,
  answer = (challenge: string) => `answer-${challenge}`,
  lines: string[] = [],
  trust?: string,
) {
  return track(
    await openPassage(remote, async (challenge) => answer(challenge), {
      timeoutMs: 2_000,
      log: (line) => lines.push(line),
      ...(trust === undefined ? {} : { trust }),
    }),
  );
}

// Carries the bytes between a client and a server on, as the tunnel does, and keeps what passed in either direction.
async function tap(target: Endpoint): Promise<{ port: number; seen(): string }> {
  let seen = '';
  const server = createServer((client) => {
    const upstream = connect(target.port, target.host);
    client.on('data', (chunk: Buffer) => {
      seen += chunk.toString('latin1');
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      seen += chunk.toString('latin1');
      client.write(chunk);
    });
    for (const [first, second] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      first.on('close', () => second.destroy());
      first.on('error', () => second.destroy());
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closers.push(() => server.close());
  return { port: (server.address() as AddressInfo).port, seen: () => seen };
}

// Sends raw bytes to the gate and returns everything it sends back before closing.
async function raw(port: number, send?: string): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  let received = '';
  socket.on('data', (chunk: Buffer) => (received += chunk.toString()));
  if (send !== undefined) socket.write(send);
  await once(socket, 'close');
  return received;
}

// A server that greets each connection with the given lines, to stand in for something that is not a gate.
async function impostor(lines: string): Promise<Server> {
  const server = createServer((socket) => socket.end(lines));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closers.push(() => server.close());
  return server;
}

describe('openGate and openPassage', () => {
  it('carry the store protocol once the answer checks out', async () => {
    const opened = await gate();
    const through = await passage(local(opened.port));
    await through.check();
    const queue = await connectValkey(through, prefix(), 5_000);
    try {
      await queue.fill(['a', 'b'], { batching: fixed(2), retries: 0 });
      const id = await queue.register({ job: 'worker', runner: 'runner-1' }, 30);
      expect(await queue.take(id, fixed(2))).toEqual(['a', 'b']);
    } finally {
      queue.close();
    }
  });

  it('refuse a wrong answer and say why', async () => {
    const gateLines: string[] = [];
    const passageLines: string[] = [];
    const opened = await gate(gateLines);
    const through = await passage(local(opened.port), () => 'guess', passageLines);
    await expect(through.check()).rejects.toThrow('The coordinator refused the connection: Wrong answer.');
    expect(gateLines).toEqual(['Refused a connection: Wrong answer.']);

    // A client of the passage is cut off rather than left waiting.
    await raw(through.port);
    expect(passageLines).toEqual(['The coordinator refused the connection: Wrong answer.']);
  });

  it('refuse a client that speaks the store protocol without answering', async () => {
    const opened = await gate();
    const received = await raw(opened.port, '*1\r\n$4\r\nPING\r\n');
    expect(received).toMatch(/^bored-ci-gate 1 [0-9a-f]{32}\nrefused Wrong answer\.\n$/);
  });

  it('refuse a client that does not answer in time or sends too much', async () => {
    const opened = await gate([], 50);
    expect(await raw(opened.port)).toMatch(/refused The handshake took longer than 0.05 second\(s\)\.\n$/);
    expect(await raw(opened.port, 'x'.repeat(20_000))).toMatch(/refused The handshake line is too long\.\n$/);
  });

  it('refuse when the store cannot be reached', async () => {
    const closed = await impostor('');
    const port = (closed.address() as AddressInfo).port;
    closed.close();
    const opened = await gate([], 2_000, local(port));
    const through = await passage(local(opened.port));
    await expect(through.check()).rejects.toThrow(
      /^The coordinator refused the connection: Could not reach the store: .+\.$/,
    );
  });

  it('fail against something that is not a gate', async () => {
    const other = await impostor('hello\n');
    await expect((await passage(local((other.address() as AddressInfo).port))).check()).rejects.toThrow(
      'The coordinator did not greet this worker as a bored-ci gate of version 1 does.',
    );
    const odd = await impostor('bored-ci-gate 1 abc\nmaybe\n');
    await expect((await passage(local((odd.address() as AddressInfo).port))).check()).rejects.toThrow(
      'The coordinator replied with "maybe" to the handshake.',
    );
    const silent = await impostor('');
    await expect((await passage(local((silent.address() as AddressInfo).port))).check()).rejects.toThrow(
      'The connection closed during the handshake.',
    );
  });

  it('pass on bytes that arrive together with the handshake', async () => {
    const opened = await gate();
    const socket = connect(opened.port, '127.0.0.1');
    let received = '';
    socket.on('data', (chunk: Buffer) => (received += chunk.toString()));
    await once(socket, 'data');
    const challenge = received.trim().split(' ')[2];
    socket.write(`answer-${challenge}\n*1\r\n$4\r\nPING\r\n`);
    await vi.waitFor(() => expect(received).toMatch(/\nok\n\+PONG\r\n$/));
    socket.destroy();

    const early = await impostor('bored-ci-gate 1 abc\nok\n+early\r\n');
    const through = await passage(local((early.address() as AddressInfo).port));
    expect(await raw(through.port)).toBe('+early\r\n');
  });

  it('fail when the gate closes before replying', async () => {
    const closing = await impostor('bored-ci-gate 1 abc\n');
    await expect((await passage(local((closing.address() as AddressInfo).port))).check()).rejects.toThrow(
      'The connection closed during the handshake.',
    );
  });

  it('work without options', async () => {
    const opened = track(
      await openGate(endpoint, async (answer) => {
        if (answer === 'no') throw new Error('No.');
      }),
    );
    await track(await openPassage(local(opened.port), async () => 'yes')).check();
    expect(await raw(opened.port, 'no\n')).toMatch(/refused No\.\n$/);
    const refused = track(await openPassage(local(opened.port), async () => 'no'));
    expect(await raw(refused.port)).toBe('');
  });

  it('close open connections when closed', async () => {
    const opened = await gate();
    const socket = connect(opened.port, '127.0.0.1');
    await once(socket, 'data');
    opened.close();
    await once(socket, 'close');
  });
});

describe('openGate and openPassage with a certificate', () => {
  // Fills a queue through a passage and a gate with a tap between them, and returns what the tap saw.
  async function carried(certificate?: Certificate): Promise<string> {
    const opened = await gate([], 2_000, endpoint, certificate);
    const wire = await tap(local(opened.port));
    const through = await passage(local(wire.port), undefined, [], certificate?.cert);
    await through.check();
    const queue = await connectValkey(through, prefix(), 5_000);
    try {
      await queue.fill(['private-task-name'], { batching: fixed(1), retries: 0 });
      const id = await queue.register({ job: 'worker', runner: 'runner-1' }, 30);
      expect(await queue.take(id, fixed(1))).toEqual(['private-task-name']);
    } finally {
      queue.close();
    }
    return wire.seen();
  }

  it('carry the store protocol so that the tunnel cannot read it', async () => {
    const plain = await carried();
    expect(plain).toContain('private-task-name');
    expect(plain).toContain('bored-ci-gate 1');

    const private_ = await carried(await makeCertificate());
    expect(private_.length).toBeGreaterThan(0);
    expect(private_).not.toContain('private-task-name');
    expect(private_).not.toContain('bored-ci-gate');
  });

  it('refuse a gate whose certificate is not the one that the passage trusts', async () => {
    const lines: string[] = [];
    const opened = await gate(lines, 2_000, endpoint, await makeCertificate());
    const through = await passage(local(opened.port), undefined, [], (await makeCertificate()).cert);
    await expect(through.check()).rejects.toThrow(
      "Could not open an encrypted connection to the coordinator: the queue's certificate is not the one that the coordinator published, so someone may be in the middle of the connection.",
    );
    await vi.waitFor(() => expect(lines).toEqual([expect.stringMatching(/^Refused a connection: .+\.$/)]));
  });

  it('refuse a client that does not speak TLS, without a greeting', async () => {
    const lines: string[] = [];
    const opened = await gate(lines, 200, endpoint, await makeCertificate());
    expect(await raw(opened.port, 'hello\n')).toBe('');
    await expect((await passage(local(opened.port))).check()).rejects.toThrow(
      'The connection closed during the handshake.',
    );
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(lines).toEqual([
      'Refused a connection: wrong version number.',
      'Refused a connection: TLS handshake timeout.',
    ]);
  });

  it('fail against a gate that does not speak TLS', async () => {
    const opened = await gate();
    const through = await passage(local(opened.port), undefined, [], (await makeCertificate()).cert);
    const error = await through.check().catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Could not open an encrypted connection to the coordinator: wrong version number.',
    );
  });
});

describe('openGate and openPassage with a scope', () => {
  async function scoped(gateScope?: string, passageScope?: string) {
    const opened = await track(
      await openGate(
        endpoint,
        async (answer, challenge) => {
          if (answer !== `answer-${challenge}`) throw new Error('Wrong answer.');
        },
        { timeoutMs: 2_000, ...(gateScope ? { scope: gateScope } : {}) },
      ),
    );
    return track(
      await openPassage(local(opened.port), async (challenge) => `answer-${challenge}`, {
        timeoutMs: 2_000,
        ...(passageScope ? { scope: passageScope } : {}),
      }),
    );
  }

  it('greets with the scope, and a passage with the same scope gets through', async () => {
    const opened = await track(await openGate(endpoint, async () => undefined, { timeoutMs: 2_000, scope: 'cache' }));
    expect(await raw(opened.port, '')).toMatch(/^cache-gate 1 [0-9a-f]{32}\n/);
    await expect((await scoped('cache', 'cache')).check()).resolves.toBeUndefined();
  });

  it('refuses a gate of another scope, and says which it expected', async () => {
    await expect((await scoped('cache')).check()).rejects.toThrow(
      'The coordinator did not greet this worker as a bored-ci gate of version 1 does.',
    );
    await expect((await scoped(undefined, 'cache')).check()).rejects.toThrow(
      'The coordinator did not greet this worker as a cache gate of version 1 does.',
    );
  });

  it('rejects a scope that is not lower case words joined by hyphens', async () => {
    await expect(openGate(endpoint, async () => undefined, { scope: 'Bad Scope' })).rejects.toThrow(
      'The scope of a channel must be lower case words joined by hyphens, not "Bad Scope".',
    );
    await expect(openPassage(endpoint, async () => '', { scope: 'x y' })).rejects.toThrow('not "x y"');
  });
});
