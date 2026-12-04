import { describe, expect, it } from 'vitest';
import {
  coordinatorDone,
  CoordinatorFailedError,
  discoverEndpoint,
  doneArtifactName,
  publishDone,
  publishEndpoint,
  publishFailure,
} from '../src/endpoint.js';
import { MemoryArtifacts } from './helpers/artifacts.js';

describe('publishDone and coordinatorDone', () => {
  it('tell workers that the coordinator is done, per run attempt', async () => {
    const artifacts = new MemoryArtifacts();
    expect(await coordinatorDone('done', artifacts.client())).toBe(false);
    await publishDone('done', artifacts.client());
    expect(await coordinatorDone('done', artifacts.client())).toBe(true);
    expect(await coordinatorDone('other', artifacts.client())).toBe(false);
    expect(doneArtifactName('done', '2')).toBe('done-done-2');
    expect(artifacts.retention).toEqual([1]);
  });

  it('count as not done when the artifact service fails', async () => {
    const artifacts = new MemoryArtifacts();
    await publishDone('done', artifacts.client());
    artifacts.failures = 1;
    expect(await coordinatorDone('done', artifacts.client())).toBe(false);
  });
});

describe('publishEndpoint and discoverEndpoint', () => {
  it('pass the store and address from the coordinator to workers for a day', async () => {
    const artifacts = new MemoryArtifacts();
    await publishEndpoint('queue', 'valkey', { host: 'bore.pub', port: 41234 }, 'oidc', artifacts.client());
    expect([...artifacts.artifacts.keys()]).toEqual(['queue-endpoint-1']);
    expect(artifacts.retention).toEqual([1]);

    const lines: string[] = [];
    const endpoint = await discoverEndpoint('queue', 1_000, 10, (line) => lines.push(line), artifacts.client());
    expect(endpoint).toEqual({ store: 'valkey', host: 'bore.pub', port: 41234, auth: 'oidc' });
    expect(lines).toEqual(['Waiting for the coordinator to publish queue-endpoint-1.']);
  });

  it('keep waiting until the coordinator publishes, logging errors other than a missing artifact', async () => {
    const artifacts = new MemoryArtifacts();
    artifacts.failures = 1;
    const lines: string[] = [];
    const discovered = discoverEndpoint('queue', 5_000, 10, (line) => lines.push(line), artifacts.client());
    await new Promise((resolve) => setTimeout(resolve, 50));
    await publishEndpoint('queue', 'valkey', { host: 'bore.pub', port: 41234 }, 'oidc', artifacts.client());
    await expect(discovered).resolves.toEqual({ store: 'valkey', host: 'bore.pub', port: 41234, auth: 'oidc' });
    expect(lines).toEqual([
      'Waiting for the coordinator to publish queue-endpoint-1.',
      'Could not read queue-endpoint-1: The artifact service is unavailable.',
    ]);
  });

  it('fail at once with the error that the coordinator published', async () => {
    const artifacts = new MemoryArtifacts();
    await publishFailure('queue', 'docker run failed.', artifacts.client());
    const discovered = discoverEndpoint('queue', 60_000, 10, () => {}, artifacts.client());
    await expect(discovered).rejects.toThrow(CoordinatorFailedError);
    await expect(discovered).rejects.toThrow('The coordinator failed: docker run failed.');
  });

  it('give up when no coordinator publishes in time', async () => {
    const artifacts = new MemoryArtifacts();
    await expect(discoverEndpoint('queue', 1_000, 100, () => {}, artifacts.client())).rejects.toThrow(
      'The coordinator did not publish queue-endpoint-1 within 1 second(s); check that a coordinator with the same name runs in this workflow.',
    );
  });
});
