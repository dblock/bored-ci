import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import type { Endpoint } from './util.js';

export interface Forward {
  port: number;
  close(): Promise<void>;
}

// Listens on a local port that the system chooses, and keeps it, so that no other process can take it before the service
// behind it starts. Each connection goes on to the target once that is known, and ends when it never is.
export async function forward(target: Promise<Endpoint>): Promise<Forward> {
  const sockets = new Set<Socket>();
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  };
  // A target that fails ends each connection below, and is no failure of its own here.
  target.catch(() => undefined);
  // A side that has said all it will still hears the rest of what the other says.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    track(socket);
    target.then(
      ({ host, port }) => {
        if (socket.destroyed) return;
        const onward = connect({ port, host, allowHalfOpen: true });
        track(onward);
        socket.pipe(onward).pipe(socket);
        // Either end that closes, or fails, closes the other.
        socket.on('close', () => onward.destroy());
        onward.on('close', () => socket.destroy());
      },
      () => socket.destroy(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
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
