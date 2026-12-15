import { createServer } from 'node:net';

export type { Endpoint } from 'actions-tunnel';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The attempt of the run, which names its artifacts: 1 outside GitHub Actions.
export function runAttempt(): string {
  return process.env.GITHUB_RUN_ATTEMPT ?? '1';
}

// Characters that need no quotes in bash or zsh, in which the brackets of an RSpec example id would be a pattern.
const PLAIN = /^[\w./:@%+=,-]+$/;

// Quotes a word for bash or zsh, unless it needs no quotes.
export function shellQuote(word: string): string {
  return PLAIN.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

// A free TCP port of this machine: the one that the system gives a socket that asks for port 0, released at once. Between
// that and the use of the port by a service, another process may take it; nothing here can prevent that.
export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close((error) => (error ? fail(error) : done(port)));
    });
  });
}
