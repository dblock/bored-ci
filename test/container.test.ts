import { describe, expect, it } from 'vitest';
import { startContainer, stopContainer } from '../src/stores/container.js';
import { STORES } from '../src/stores/index.js';
import { fixed } from './valkey.js';

// Starts a real container, so it needs Docker and the image, as the coordinator does.
describe('startContainer', () => {
  it('starts each store on a local port, connects to its queue, and stops it', { timeout: 120_000 }, async () => {
    for (const kind of Object.values(STORES)) {
      const container = await startContainer(`${kind.image}:${kind.tag}`, kind.port);
      try {
        expect(container.host).toBe('127.0.0.1');
        const queue = await kind.connect(container, 'test', 30_000);
        try {
          await queue.fill(['a'], { batching: fixed(1), retries: 0 });
          expect(await queue.progress()).toEqual({ total: 1, completed: 0, done: 0, registered: 0 });
        } finally {
          queue.close();
        }
      } finally {
        await stopContainer(container);
      }
      // Stopping again is harmless, so cleanup can run whatever happened before.
      await expect(stopContainer(container)).resolves.toBeUndefined();
    }
  });

  it('reports a docker failure', async () => {
    await expect(startContainer('bored-ci/does-not-exist:none', 6379)).rejects.toThrow('docker run failed');
  });
});
