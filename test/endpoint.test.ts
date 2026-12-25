import { describe, expect, it } from 'vitest';
import {
  EVERY_QUEUE,
  finishedQueues,
  discoverEndpoint,
  doneArtifactName,
  resultsArtifactName,
  publishDone,
  publishWaited,
  waitedOut,
  previousResults,
  queuesFinishedBefore,
  publishResults,
  type Results,
} from '../src/endpoint.js';
import { HostFailedError, pollInterval, publishChannelEndpoint, publishFailure } from 'actions-tunnel';
import type { Auth, Endpoint } from 'actions-tunnel';
import type { ArtifactClient } from '@actions/artifact';
import { MemoryArtifacts } from './helpers/artifacts.js';

// A certificate in the shape that the endpoint artifact takes.
const CERT = '-----BEGIN CERTIFICATE-----\nMIIBkTCB+wIJAKHBfpegPjMC\n-----END CERTIFICATE-----\n';

// Publishes the endpoint as the coordinator does: the store is the only service, and its kind travels beside it.
const publishEndpoint = (
  name: string,
  store: string,
  endpoint: Endpoint,
  auth: Auth,
  cert: string | undefined,
  artifacts: ArtifactClient,
) => publishChannelEndpoint(name, endpoint, auth, ['store'], cert, { store }, artifacts);

describe('publishDone and finishedQueues', () => {
  it('tell workers that the coordinator is done, per run attempt', async () => {
    const artifacts = new MemoryArtifacts();
    expect(await finishedQueues('done', artifacts.client())).toBeUndefined();
    await publishDone('done', [''], {}, artifacts.client());
    expect(await finishedQueues('done', artifacts.client())).toEqual({ queues: [''], timedOut: false, waited: false });
    expect(await finishedQueues('other', artifacts.client())).toBeUndefined();
    expect(doneArtifactName('done', '2')).toBe('done-done-2');
    // As long as the repository keeps artifacts, for a coordinator that runs again days later.
    expect(artifacts.retention).toEqual([undefined]);
  });

  it('count as not done when the artifact service fails', async () => {
    const artifacts = new MemoryArtifacts();
    await publishDone('done', [''], {}, artifacts.client());
    artifacts.failures = 1;
    expect(await finishedQueues('done', artifacts.client())).toBeUndefined();
  });
});

describe('queuesFinishedBefore', () => {
  // The artifacts of a run, by attempt: the queues that it says are done, and the results of each task of each queue.
  const run = (attempts: { done?: unknown; passed?: boolean; results?: Record<string, string[]> }[]) => {
    const artifacts = new MemoryArtifacts();
    let id = 0;
    const add = (name: string, file: string, content: unknown) =>
      artifacts.artifacts.set(name, { id: ++id, files: new Map([[file, JSON.stringify(content)]]) });
    attempts.forEach(({ done, passed, results = {} }, index) => {
      const attempt = String(index + 1);
      if (done !== undefined)
        add(doneArtifactName('run', attempt), 'endpoint.json', { done: true, queues: done, passed });
      for (const [queue, tasks] of Object.entries(results)) {
        const key = queue === '' ? 'run' : `run-${queue}`;
        add(resultsArtifactName(key, attempt), 'results.json', { results: Object.fromEntries(tasks.entries()) });
      }
    });
    const lines: string[] = [];
    const before = async (attempt = attempts.length + 1) => [
      ...(await queuesFinishedBefore('run', attempt, (line) => lines.push(line), artifacts.client(), 1)),
    ];
    return { artifacts, before, lines };
  };

  it('collects the queues that passed in earlier attempts, also with flaky tasks', async () => {
    const { before, lines } = run([
      {
        done: ['linux', 'windows', 'flaky', ''],
        results: { linux: ['passed'], windows: ['passed', 'failed'], flaky: ['passed', 'flaky'], '': ['passed'] },
      },
      { done: ['macos'], results: { macos: ['passed'] } },
    ]);
    expect(await before(1)).toEqual([]);
    expect(await before(2)).toEqual(['', 'flaky', 'linux']);
    expect(await before(3)).toEqual(['', 'flaky', 'linux', 'macos']);
    expect(lines).toEqual([]);
  });

  it('goes by the latest attempt that has results for a queue', async () => {
    const { before } = run([
      {
        done: ['linux', 'windows', 'macos'],
        results: { linux: ['passed'], windows: ['passed'], macos: ['failed'] },
      },
      // A task of linux failed, not every task of windows ran, so it is not done, and macos passed.
      { done: ['linux', 'macos'], results: { linux: ['failed'], windows: ['passed'], macos: ['passed'] } },
      // An attempt whose coordinator published nothing decides nothing.
      {},
    ]);
    expect(await before()).toEqual(['macos']);
  });

  it('counts only the attempts after a coordinator that passed, since every job ran again', async () => {
    const first = { done: ['linux'], results: { linux: ['passed'] } };
    // A task of windows failed, which does not fail the coordinator. The last attempt replayed it without one.
    const second = { done: ['windows'], passed: true, results: { windows: ['failed'] } };
    expect(await run([first, second, {}]).before()).toEqual([]);
    const third = { done: ['windows'], results: { windows: ['failed'] } };
    expect(await run([first, second, third]).before()).toEqual([]);
    const fourth = { done: ['macos'], results: { macos: ['passed'] } };
    expect(await run([first, second, third, fourth]).before()).toEqual(['macos']);
  });

  it('leaves out queues that it cannot read, and says so', async () => {
    const { before, lines, artifacts } = run([{ done: ['linux'], results: { linux: ['passed'] } }]);
    artifacts.artifacts.get(resultsArtifactName('run-linux', '1'))!.files.set('results.json', 'not JSON');
    expect(await before()).toEqual([]);
    expect(lines).toEqual([expect.stringContaining('Could not read run-linux-results-1: ')]);
    artifacts.failures = 3;
    expect(await before()).toEqual([]);
    expect(lines.at(-1)).toBe('Could not read run-done-1: The artifact service is unavailable.');
  });

  it('tries a read again that fails', async () => {
    const { before, lines, artifacts } = run([{ done: ['linux'], results: { linux: ['passed'] } }]);
    artifacts.failures = 2;
    expect(await before()).toEqual(['linux']);
    expect(lines).toEqual([]);
  });

  it('counts no queue of a coordinator that does not say which it finished', async () => {
    expect(await run([{ done: null, results: { linux: ['passed'] } }]).before()).toEqual([]);
  });
});

describe('publishWaited and waitedOut', () => {
  it('tell workers that the coordinator stopped waiting for queues', async () => {
    const artifacts = new MemoryArtifacts();
    expect(await waitedOut('run', artifacts.client())).toBe(false);
    await publishWaited('run', artifacts.client());
    expect(await waitedOut('run', artifacts.client())).toBe(true);
    expect(await waitedOut('other', artifacts.client())).toBe(false);
    await publishDone('run', ['linux'], { timedOut: true, waited: true }, artifacts.client());
    expect(await finishedQueues('run', artifacts.client())).toEqual({
      queues: ['linux'],
      timedOut: true,
      waited: true,
    });
  });
});

describe('publishEndpoint and discoverEndpoint', () => {
  it('pass the store and address from the coordinator to workers for a day', async () => {
    const artifacts = new MemoryArtifacts();
    await publishEndpoint('queue', 'valkey', { host: 'bore.pub', port: 41234 }, 'oidc', undefined, artifacts.client());
    expect([...artifacts.artifacts.keys()]).toEqual(['queue-endpoint-1']);
    expect(artifacts.retention).toEqual([1]);

    const lines: string[] = [];
    const endpoint = await discoverEndpoint('queue', 1_000, 10, (line) => lines.push(line), artifacts.client());
    expect(endpoint).toEqual({
      store: 'valkey',
      protocol: 1,
      host: 'bore.pub',
      port: 41234,
      auth: 'oidc',
      services: ['store'],
    });
    expect(lines).toEqual(['Waiting for the host to publish queue-endpoint-1.']);
  });

  it('tell workers to prove themselves with the key in the cache, or not at all', async () => {
    for (const auth of ['key', 'none'] as const) {
      const artifacts = new MemoryArtifacts();
      await publishEndpoint('queue', 'valkey', { host: 'bore.pub', port: 41234 }, auth, undefined, artifacts.client());
      const endpoint = await discoverEndpoint('queue', 1_000, 10, () => undefined, artifacts.client());
      expect(endpoint).toEqual({
        store: 'valkey',
        protocol: 1,
        host: 'bore.pub',
        port: 41234,
        auth,
        services: ['store'],
      });
    }
  });

  it('pass the certificate of the gate to workers', async () => {
    const artifacts = new MemoryArtifacts();
    const cert = CERT;
    await publishEndpoint('queue', 'valkey', { host: 'bore.pub', port: 41234 }, 'oidc', cert, artifacts.client());
    const endpoint = await discoverEndpoint('queue', 1_000, 10, () => undefined, artifacts.client());
    expect(endpoint).toEqual({
      store: 'valkey',
      protocol: 1,
      host: 'bore.pub',
      port: 41234,
      auth: 'oidc',
      services: ['store'],
      cert,
    });
    const published = [...artifacts.artifacts.get('queue-endpoint-1')!.files.values()].join('');
    expect(published).toContain('BEGIN CERTIFICATE');
    expect(published).not.toContain('PRIVATE KEY');
  });

  it('keep waiting until the coordinator publishes, logging errors other than a missing artifact', async () => {
    const artifacts = new MemoryArtifacts();
    artifacts.failures = 1;
    const lines: string[] = [];
    const discovered = discoverEndpoint('queue', 5_000, 10, (line) => lines.push(line), artifacts.client());
    await new Promise((resolve) => setTimeout(resolve, 50));
    await publishEndpoint('queue', 'valkey', { host: 'bore.pub', port: 41234 }, 'oidc', undefined, artifacts.client());
    await expect(discovered).resolves.toEqual({
      store: 'valkey',
      protocol: 1,
      host: 'bore.pub',
      port: 41234,
      auth: 'oidc',
      services: ['store'],
    });
    expect(lines).toEqual([
      'Waiting for the host to publish queue-endpoint-1.',
      'Could not read queue-endpoint-1: The artifact service is unavailable.',
    ]);
  });

  it('check again after an interval that depends on how long the worker waited', async () => {
    expect([0, 59_999, 60_000, 600_000].map(pollInterval)).toEqual([1_000, 1_000, 5_000, 5_000]);
    const artifacts = new MemoryArtifacts();
    const waited: number[] = [];
    const interval = (ms: number): number => waited.push(ms) && 10;
    const discovered = discoverEndpoint('queue', 5_000, interval, () => {}, artifacts.client());
    await new Promise((resolve) => setTimeout(resolve, 50));
    await publishEndpoint('queue', 'valkey', { host: 'bore.pub', port: 41234 }, 'oidc', undefined, artifacts.client());
    await expect(discovered).resolves.toMatchObject({ host: 'bore.pub', port: 41234 });
    expect(waited.length).toBeGreaterThan(1);
    expect(waited.at(-1)).toBeGreaterThan(waited[0]!);
  });

  it('fail at once with the error that the coordinator published', async () => {
    const artifacts = new MemoryArtifacts();
    await publishFailure('queue', 'docker run failed.', artifacts.client());
    const discovered = discoverEndpoint('queue', 60_000, 10, () => {}, artifacts.client());
    await expect(discovered).rejects.toThrow(HostFailedError);
    await expect(discovered).rejects.toThrow('The host failed: docker run failed.');
  });

  it('give up when no coordinator publishes in time', async () => {
    const artifacts = new MemoryArtifacts();
    await expect(discoverEndpoint('queue', 1_000, 100, () => {}, artifacts.client())).rejects.toThrow(
      'The host did not publish queue-endpoint-1 within 1 second(s); check that a host with the same name runs in this workflow.',
    );
  });
});

describe('finishedQueues', () => {
  it('reads which queues the coordinator finished', async () => {
    const artifacts = new MemoryArtifacts();
    expect(await finishedQueues('done', artifacts.client())).toBeUndefined();
    await publishDone('done', ['linux', 'windows'], {}, artifacts.client());
    expect(await finishedQueues('done', artifacts.client())).toEqual({
      queues: ['linux', 'windows'],
      timedOut: false,
      waited: false,
    });
    await publishDone('one', [''], {}, artifacts.client());
    expect(await finishedQueues('one', artifacts.client())).toEqual({ queues: [''], timedOut: false, waited: false });
    await publishDone('late', ['linux'], { timedOut: true }, artifacts.client());
    expect(await finishedQueues('late', artifacts.client())).toEqual({
      queues: ['linux'],
      timedOut: true,
      waited: false,
    });
  });

  it('counts every queue as finished when the coordinator does not say which', async () => {
    const artifacts = new MemoryArtifacts();
    await publishDone('done', [''], {}, artifacts.client());
    artifacts.artifacts.get(doneArtifactName('done'))!.files.set('endpoint.json', '{"done":true}');
    expect(await finishedQueues('done', artifacts.client())).toEqual({
      queues: EVERY_QUEUE,
      timedOut: false,
      waited: false,
    });
    artifacts.artifacts.get(doneArtifactName('done'))!.files.set('endpoint.json', 'not JSON');
    expect(await finishedQueues('done', artifacts.client())).toEqual({
      queues: EVERY_QUEUE,
      timedOut: false,
      waited: false,
    });
  });
});

describe('previousResults', () => {
  const results: Results = { total: 2, workers: [], results: { a: 'passed', b: 'failed' } };

  it('finds the latest earlier attempt whose coordinator finished, skipping attempts that replayed', async () => {
    const artifacts = new MemoryArtifacts();
    await publishResults('queue', { ...results, results: { a: 'failed' } }, artifacts.client());
    await publishDone('queue', [''], {}, artifacts.client());
    // Attempt 1's artifacts are named as such, so publish attempt 2's by hand.
    process.env.GITHUB_RUN_ATTEMPT = '2';
    try {
      await publishResults('queue', results, artifacts.client());
      await publishDone('queue', [''], {}, artifacts.client());
    } finally {
      delete process.env.GITHUB_RUN_ATTEMPT;
    }
    const lines: string[] = [];
    expect(await previousResults('queue', 4, (line) => lines.push(line), artifacts.client())).toEqual({
      attempt: 2,
      results,
    });
    // The results of a queue that workers name are under its key, beside the coordinator's done artifact.
    await publishResults('queue-linux', { ...results, total: 7 }, artifacts.client());
    expect((await previousResults('queue', 2, () => {}, artifacts.client(), 'queue-linux'))?.results?.total).toBe(7);
    expect(await previousResults('queue', 2, (line) => lines.push(line), artifacts.client())).toEqual({
      attempt: 1,
      results: { ...results, results: { a: 'failed' } },
    });
    expect(lines).toEqual([]);
  });

  it('takes the results of an earlier attempt when the last coordinator finished without the queue', async () => {
    const artifacts = new MemoryArtifacts();
    await publishResults('queue-linux', results, artifacts.client());
    await publishDone('queue', ['linux'], { passed: false }, artifacts.client());
    process.env.GITHUB_RUN_ATTEMPT = '2';
    try {
      await publishDone('queue', ['windows'], { passed: true }, artifacts.client());
    } finally {
      delete process.env.GITHUB_RUN_ATTEMPT;
    }
    const lines: string[] = [];
    const before = (attempt: number) =>
      previousResults('queue', attempt, (line) => lines.push(line), artifacts.client(), 'queue-linux');
    expect(await before(3)).toEqual({ attempt: 1, results });
    expect(lines).toEqual([expect.stringMatching(/^Could not read queue-linux-results-2: /)]);
    // After a coordinator that failed, one runs again, so the worker waits for it.
    expect(await before(2)).toEqual({ attempt: 1, results, coordinatorFailed: true });
  });

  it('takes no older results in which some tasks did not run', async () => {
    const artifacts = new MemoryArtifacts();
    await publishResults('queue', { ...results, total: 3 }, artifacts.client());
    await publishDone('queue', [], { passed: false }, artifacts.client());
    process.env.GITHUB_RUN_ATTEMPT = '2';
    try {
      await publishDone('queue', [''], { passed: true }, artifacts.client());
    } finally {
      delete process.env.GITHUB_RUN_ATTEMPT;
    }
    const lines: string[] = [];
    // The last coordinator passed, in attempt 2, so none runs for this queue unless every job reruns.
    expect(await previousResults('queue', 3, (line) => lines.push(line), artifacts.client())).toEqual({ attempt: 2 });
    expect(lines.at(-1)).toBe('Not replaying queue-results-1, since not every task in it ran.');
  });

  it('waits for a coordinator after one that failed when the older results miss tasks', async () => {
    const artifacts = new MemoryArtifacts();
    await publishResults('queue', { ...results, total: 3 }, artifacts.client());
    await publishDone('queue', [], { passed: false }, artifacts.client());
    process.env.GITHUB_RUN_ATTEMPT = '2';
    try {
      await publishDone('queue', [], { passed: false }, artifacts.client());
    } finally {
      delete process.env.GITHUB_RUN_ATTEMPT;
    }
    expect(await previousResults('queue', 3, () => {}, artifacts.client())).toBeUndefined();
  });

  it('waits for a coordinator when it cannot read whether the last one passed', async () => {
    const artifacts = new MemoryArtifacts();
    await publishResults('queue', results, artifacts.client());
    await publishDone('queue', [''], { passed: true }, artifacts.client());
    artifacts.artifacts.get('queue-done-1')!.files.set('endpoint.json', 'not JSON');
    const lines: string[] = [];
    expect(await previousResults('queue', 2, (line) => lines.push(line), artifacts.client())).toEqual({
      attempt: 1,
      results,
      coordinatorFailed: true,
    });
    expect(lines).toEqual([expect.stringMatching(/^Could not read queue-done-1: /)]);
  });

  it('finds nothing in a first attempt or when no earlier coordinator finished', async () => {
    const artifacts = new MemoryArtifacts();
    expect(await previousResults('queue', 1, () => {}, artifacts.client())).toBeUndefined();
    await publishResults('queue', results, artifacts.client());
    expect(await previousResults('queue', 3, () => {}, artifacts.client())).toBeUndefined();
  });

  it('finds no results, saying why, when a coordinator passed without them or the artifacts cannot be read', async () => {
    const artifacts = new MemoryArtifacts();
    await publishDone('queue', [''], {}, artifacts.client());
    const lines: string[] = [];
    expect(await previousResults('queue', 2, (line) => lines.push(line), artifacts.client())).toEqual({ attempt: 1 });
    expect(lines).toEqual([
      expect.stringMatching(/^Could not read queue-results-1: /),
      'No earlier attempt has results of this queue.',
    ]);
    artifacts.failures = 1;
    lines.length = 0;
    expect(await previousResults('queue', 2, (line) => lines.push(line), artifacts.client())).toBeUndefined();
    expect(lines).toEqual(['Could not read queue-done-1: The artifact service is unavailable.']);
  });
});
