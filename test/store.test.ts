import { describe, expect, it } from 'vitest';
import { connect, waitForPing } from '../src/client.js';
import { startStore, stopStore } from '../src/store.js';

// Starts a real container, so it needs Docker and the image, as the coordinator does.
describe('startStore', () => {
  it('starts Valkey on a local port and stops it', { timeout: 120_000 }, async () => {
    const store = await startStore(process.env.VALKEY_IMAGE ?? 'valkey/valkey:9.2', 6379);
    const client = connect(store);
    try {
      expect(store.host).toBe('127.0.0.1');
      await waitForPing(client, 30_000);
    } finally {
      client.disconnect();
      await stopStore(store);
    }
    // Stopping again is harmless, so cleanup can run whatever happened before.
    await expect(stopStore(store)).resolves.toBeUndefined();
  });

  it('reports a docker failure', async () => {
    await expect(startStore('bored-ci/does-not-exist:none', 6379)).rejects.toThrow('docker run failed');
  });
});
