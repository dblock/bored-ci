import { Valkey } from 'iovalkey';

export interface Endpoint {
  host: string;
  port: number;
}

// Connects to Valkey, retrying for a while when the connection drops, such as when the tunnel reconnects.
export function connect(endpoint: Endpoint): Valkey {
  const client = new Valkey({
    host: endpoint.host,
    port: endpoint.port,
    connectTimeout: 10_000,
    maxRetriesPerRequest: 20,
    retryStrategy: (times) => (times > 30 ? null : Math.min(times * 500, 2_000)),
  });
  // Errors are reported by the commands that fail; without a listener, each reconnection attempt is logged.
  client.on('error', () => {});
  return client;
}

// Waits until Valkey answers, so that a store that is still starting is not mistaken for a broken one.
export async function waitForPing(client: Valkey, timeoutMs: number, intervalMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let timer: NodeJS.Timeout | undefined;
    try {
      // A ping can wait for the client's own reconnection attempts, so it gets no more than the time left.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('No answer.')), Math.max(deadline - Date.now(), 0));
      });
      if ((await Promise.race([client.ping(), timeout])) === 'PONG') return;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw new Error(`Valkey did not answer within ${Math.round(timeoutMs / 1000)}s: ${message(error)}`, {
          cause: error,
        });
      }
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
