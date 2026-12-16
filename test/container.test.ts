import { describe, expect, it } from 'vitest';
import { pullImage, startContainer, stopContainer } from '../src/stores/container.js';
import { freePort } from '../src/util.js';
import { STORES } from '../src/stores/index.js';
import { fixed } from './valkey.js';

// Starts a real container, so it needs Docker and the image, as the coordinator does.
describe('startContainer', () => {
  it('starts each store on a local port, connects to its queue, and stops it', { timeout: 120_000 }, async () => {
    // The stores that run an image.
    for (const kind of Object.values(STORES).filter(({ image }) => image !== undefined)) {
      const container = await startContainer(`${kind.image}:${kind.tag}`, kind.port!);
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

  it(
    'starts a store on a local port chosen before it starts, after pulling its image',
    { timeout: 120_000 },
    async () => {
      const kind = STORES.valkey!;
      const image = `${kind.image}:${kind.tag}`;
      const port = await freePort();
      await pullImage(image);
      const container = await startContainer(image, kind.port!, port);
      try {
        expect(container.port).toBe(port);
        const queue = await kind.connect({ host: '127.0.0.1', port }, 'test', 30_000);
        queue.close();
      } finally {
        await stopContainer(container);
      }
    },
  );

  it('reports an image that cannot be pulled', async () => {
    await expect(pullImage('bored-ci/does-not-exist:none')).rejects.toThrow('docker pull failed');
  });

  it('reports that docker cannot run at all', async () => {
    const path = process.env.PATH;
    process.env.PATH = '';
    try {
      await expect(pullImage('valkey/valkey')).rejects.toThrow(/^docker pull failed\.$/);
    } finally {
      process.env.PATH = path;
    }
  });

  it('reports a docker failure', async () => {
    await expect(startContainer('bored-ci/does-not-exist:none', 6379)).rejects.toThrow('docker run failed');
  });
});
