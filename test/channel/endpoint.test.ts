import { describe, expect, it } from 'vitest';
import {
  artifactName,
  CoordinatorFailedError,
  countLeft,
  discoverChannelEndpoint,
  leftPrefix,
  parseChannelEndpoint,
  publishChannelEndpoint,
  publishFailure,
  publishLeft,
  waitForLeft,
} from '../../src/channel/endpoint.js';
import { MemoryArtifacts } from '../helpers/artifacts.js';

describe('the channel endpoint', () => {
  it('names the artifact after the coordinator and the run attempt', () => {
    expect(artifactName('bored-ci', '2')).toBe('bored-ci-endpoint-2');
  });

  it('carries the strings that its user adds, beside its own fields', async () => {
    const artifacts = new MemoryArtifacts();
    await publishChannelEndpoint(
      'cache',
      { host: 'bore.pub', port: 41234 },
      'key',
      undefined,
      { store: 'valkey', note: 'hello' },
      artifacts.client(),
    );
    const published = JSON.parse([...artifacts.artifacts.get('cache-endpoint-1')!.files.values()][0]!) as object;
    expect(published).toEqual({ store: 'valkey', note: 'hello', host: 'bore.pub', port: 41234, auth: 'key' });

    const found = await discoverChannelEndpoint(
      'cache',
      1_000,
      10,
      () => undefined,
      parseChannelEndpoint,
      artifacts.client(),
    );
    expect(found).toEqual({ host: 'bore.pub', port: 41234, auth: 'key', extra: { store: 'valkey', note: 'hello' } });
  });

  it('keeps the fields of the channel out of what its user adds, and ignores what is not a string', () => {
    const text = JSON.stringify({ host: 'h', port: 1, auth: 'none', store: 'valkey', count: 3, nested: { a: 'b' } });
    expect(parseChannelEndpoint(text)).toEqual({ host: 'h', port: 1, auth: 'none', extra: { store: 'valkey' } });
  });

  it('holds nothing that belongs to a queue: it publishes and finds an endpoint with no extra at all', async () => {
    const artifacts = new MemoryArtifacts();
    await publishChannelEndpoint('bare', { host: 'h', port: 2 }, 'oidc', undefined, undefined, artifacts.client());
    const found = await discoverChannelEndpoint(
      'bare',
      1_000,
      10,
      () => undefined,
      parseChannelEndpoint,
      artifacts.client(),
    );
    expect(found).toEqual({ host: 'h', port: 2, auth: 'oidc', extra: {} });
  });

  it('lets its user reject what it finds, and keeps looking only for an artifact that is not there yet', async () => {
    const artifacts = new MemoryArtifacts();
    await publishChannelEndpoint('picky', { host: 'h', port: 2 }, 'none', undefined, {}, artifacts.client());
    const lines: string[] = [];
    const parse = (text: string) => {
      const value = parseChannelEndpoint(text);
      if (value.extra.store === undefined) throw new Error('No store.');
      return value;
    };
    await expect(
      discoverChannelEndpoint('picky', 100, 10, (line) => lines.push(line), parse, artifacts.client()),
    ).rejects.toThrow('The coordinator did not publish picky-endpoint-1 within 0 second(s)');
    expect(lines).toContain('Could not read picky-endpoint-1: No store.');
  });

  it('fails at once with the error that the coordinator published', async () => {
    const artifacts = new MemoryArtifacts();
    await publishFailure('broken', 'docker run failed.', artifacts.client());
    await expect(
      discoverChannelEndpoint('broken', 60_000, 10, () => undefined, parseChannelEndpoint, artifacts.client()),
    ).rejects.toThrow(CoordinatorFailedError);
  });

  it('counts the workers that are done by the artifacts that they leave, for this attempt alone', async () => {
    const artifacts = new MemoryArtifacts();
    expect(leftPrefix('cache', '2')).toBe('cache-left-2-');
    expect(await countLeft('cache', artifacts.client())).toBe(0);
    await publishLeft('cache', artifacts.client());
    await publishLeft('cache', artifacts.client(), 'second');
    await publishLeft('other', artifacts.client());
    await artifacts.uploadArtifact('cache-left-9-old', [], '', {});
    expect(await countLeft('cache', artifacts.client())).toBe(2);
    expect([...artifacts.artifacts.keys()]).toContain('cache-left-1-second');
  });

  it('waits until the workers that it expects are done, and says how many are', async () => {
    const artifacts = new MemoryArtifacts();
    const lines: string[] = [];
    const waiting = waitForLeft('cache', 2, 5_000, (line) => lines.push(line), artifacts.client(), 10);
    await publishLeft('cache', artifacts.client(), 'a');
    await new Promise((resolve) => setTimeout(resolve, 30));
    await publishLeft('cache', artifacts.client(), 'b');
    await expect(waiting).resolves.toBe(2);
    expect(lines.at(-1)).toBe('2 of 2 worker(s) are done with the channel.');
    expect(lines[0]).toBe('0 of 2 worker(s) are done with the channel.');
  });

  it('gives up at the timeout and says how many were done, and goes on when a count fails', async () => {
    const artifacts = new MemoryArtifacts();
    await publishLeft('cache', artifacts.client(), 'a');
    const lines: string[] = [];
    await expect(waitForLeft('cache', 3, 60, (line) => lines.push(line), artifacts.client(), 10)).resolves.toBe(1);

    const broken = artifacts.client();
    let calls = 0;
    const flaky = {
      ...broken,
      listArtifacts: async () => {
        if (calls++ === 0) throw new Error('The artifact service is unavailable.');
        return broken.listArtifacts();
      },
    } as unknown as typeof broken;
    const more: string[] = [];
    await expect(waitForLeft('cache', 1, 5_000, (line) => more.push(line), flaky, 10)).resolves.toBe(1);
    expect(more[0]).toBe('Could not count the workers that are done: The artifact service is unavailable.');
  });
});
