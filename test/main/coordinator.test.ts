import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MemoryArtifacts } from '../helpers/artifacts.js';
import { actions, coordinator, eachRun, published, ran, start, worker } from '../helpers/actions.js';

eachRun();

describe('the coordinator action', { timeout: 60_000 }, () => {
  it('runs every task of the list on a worker that proves itself with the key in the cache', async () => {
    const coordinating = await coordinator({ auth: 'key' });
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(working.failures).toEqual([]);
    expect((await ran()).sort()).toEqual(['a', 'b', 'c']);
    expect(coordinating.outputs).toEqual({ endpoint: expect.stringMatching(/^127\.0\.0\.1:\d+$/), tasks: 3 });
    expect(working.outputs).toEqual({ tasks: 3 });
    expect(coordinating.lines).toContain('Found 3 task(s).');
    expect(coordinating.lines).toContain(
      'Workers prove that they belong to this run with a key that the host saved in the Actions cache.',
    );
    expect(coordinating.summary.join('')).toContain('## bored-ci');
    expect(working.lines.at(-1)).toMatch(/^Worker \S+ ran 3 task\(s\)\.$/);
    // Neither job logs the private key of the certificate that workers present.
    expect(coordinating.secrets.length).toBeGreaterThan(0);
    expect(working.secrets).toEqual(coordinating.secrets);
    expect(published('bored-ci-endpoint-1')).toMatchObject({ auth: 'key', store: 'valkey', protocol: '1' });
    expect(published('bored-ci-endpoint-1').cert).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(published('bored-ci-done-1')).toEqual({ done: true, queues: [''], passed: true });
    expect(published('bored-ci-results-1')).toMatchObject({
      total: 3,
      results: { a: 'passed', b: 'passed', c: 'passed' },
    });
  });

  it('fills a queue for the workers that name one, with the settings of its first worker', async () => {
    const coordinating = await coordinator({ name: 'Tests', id: 'ci', queues: '1', workers: '1' }, [
      'long-a',
      'b',
      'c',
    ]);
    const working = await worker({ coordinator: 'ci', queue: 'linux', batch: '3', retries: '1', jobs: '' });
    await vi.waitFor(() => expect(coordinating.lines.join('\n')).toContain('[linux] Queued 3 task(s)'), 30_000);
    // While the queue runs, the coordinator has no queue for another name, and its workers agree on its settings.
    const other = await worker({ coordinator: 'ci', queue: 'windows' });
    const differing = await worker({ coordinator: 'ci', queue: 'linux', batch: '2' });
    await Promise.all([coordinating.finished, working.finished, other.finished, differing.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(working.failures).toEqual([]);
    expect(working.outputs).toEqual({ tasks: 3 });
    expect(coordinating.lines).toContain(
      '[linux] Queued 3 task(s) for the workers that asked for this queue, with 1 worker(s), batch 3, retries 1, bail 0, standby 0.',
    );
    expect(coordinating.lines).toContain('[linux] Completed 3 task(s) on 1 worker(s).');
    // The name input is only a label once the id input is set.
    expect(coordinating.summary.join('')).toContain('## bored-ci: Tests linux');
    expect(coordinating.summary.join('')).toContain('Settings: 1 worker(s), batch 3, retries 1, bail 0, standby 0.');
    expect(published('ci-done-1')).toEqual({ done: true, queues: ['linux'], passed: true });
    expect(published('ci-linux-results-1')).toMatchObject({ total: 3 });
    expect(other.failures).toEqual([
      'The coordinator has as many queues as its queues input says, linux, so it has none for windows.',
    ]);
    expect(differing.failures).toHaveLength(1);
    expect(differing.failures[0]).toContain('batch');
    // A worker that names no queue has none in a coordinator that finished only the queues that workers named.
    const unnamed = await worker({ coordinator: 'ci' });
    await unnamed.finished;
    expect(unnamed.failures).toEqual([
      'The coordinator finished the queues that its workers named, and this worker names none; set its queue input.',
    ]);
  });

  it('splits the files that were slow in an earlier run into single tests', async () => {
    const inputs = { runner: 'custom', list: 'files:1s', timings: 'true' };
    const first = await start('coordinator', inputs);
    const serving = await worker({ run: '', serve: `node ${join(actions.dir, 'server.cjs')}` });
    await Promise.all([first.finished, serving.finished]);

    expect(first.failures).toEqual([]);
    expect(first.lines).toContain("Listing files:1s with: printf '%s\\n' slow.t quick.t");
    expect(first.lines).toContain('No task took 1s or more in an earlier run, so none is split into single tests.');
    expect(first.lines).toContain('No earlier run has timings for these tasks, so they run in the listed order.');
    expect(first.lines).toEqual(expect.arrayContaining([expect.stringMatching(/^Saved the timings of \d batch/)]));
    expect(first.outputs.tasks).toBe(2);
    const { timings } = published('bored-ci-results-1') as { timings: { tasks: Record<string, number> } };
    expect(timings.tasks['slow.t']).toBeGreaterThan(1);
    expect(timings.tasks['quick.t']).toBeLessThan(1);

    // The next run has artifacts of its own, and restores those timings from the cache.
    vi.stubEnv('GITHUB_RUN_ID', '2');
    actions.artifacts = new MemoryArtifacts();
    const second = await start('coordinator', inputs);
    const running = await worker({ runner: 'custom', run: 'custom' });
    await Promise.all([second.finished, running.finished]);

    expect(second.failures).toEqual([]);
    expect(running.failures).toEqual([]);
    expect(second.lines).toContain(
      'Split 1 task(s) that took 1s or more in an earlier run into single tests, for 3 task(s): slow.t.',
    );
    expect(second.outputs.tasks).toBe(3);
    expect((await ran()).slice(2).sort()).toEqual(['quick.t', 'slow.t[1]', 'slow.t[2]']);
  });

  it('fails for tasks that no worker ran', async () => {
    // Fixed batches keep no timings, so nothing says which files to split.
    const coordinating = await start('coordinator', {
      runner: 'custom',
      list: 'files:1s',
      timings: 'true',
      batch: '2',
      tunnel: 'pinggy',
      timeout: '3',
      auth: 'key',
    });
    await vi.waitFor(() => expect(coordinating.outputs.endpoint).toBeDefined(), 30_000);
    // A worker without the key that the coordinator saved cannot pass the gate.
    for (const key of actions.cache.keys()) actions.cache.set(key, 'not a key');
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.lines).toContain(
      'list: files:1s splits no task, since a queue with fixed batches or timings: false keeps no timings.',
    );
    expect(coordinating.failures).toEqual(['Timed out with 0 of 0 worker(s) finished and 0 of 2 task(s) completed.']);
    expect(working.failures).toEqual(['The Actions cache holds no key where the host saved one for this run.']);
    expect(await ran()).toEqual([]);
    expect(published('bored-ci-done-1')).toEqual({ done: true, queues: [], passed: false });
    // A later worker goes on to connect, since no queue finished and none was given up on.
    const late = await worker();
    await late.finished;
    expect(late.failures).toEqual(working.failures);
  });

  it('publishes the commit, repository and ref of its run for workers outside it', async () => {
    vi.stubEnv('GITHUB_SHA', '0123456789abcdef0123456789abcdef01234567');
    vi.stubEnv('GITHUB_REPOSITORY', 'dblock/bored-ci');
    vi.stubEnv('GITHUB_REF', 'refs/heads/dblock/helper');
    const coordinating = await coordinator({}, []);
    await coordinating.finished;

    expect(published('bored-ci-endpoint-1')).toMatchObject({
      store: 'valkey',
      sha: '0123456789abcdef0123456789abcdef01234567',
      repository: 'dblock/bored-ci',
      ref: 'refs/heads/dblock/helper',
    });
  });

  it('publishes the logins that may use the queue from outside the run', async () => {
    const coordinating = await coordinator({ auth: 'key', allow: 'DBlock, octocat' }, []);
    await coordinating.finished;

    expect(coordinating.failures).toEqual([]);
    expect(published('bored-ci-endpoint-1')).toMatchObject({ allow: ['dblock', 'octocat'] });
  });

  it('runs nothing for allowed logins when the queue is open, since a signature needs TLS', async () => {
    const coordinating = await coordinator({ auth: 'none', allow: 'dblock' }, []);
    await coordinating.finished;

    expect(coordinating.failures).toEqual([expect.stringContaining('The allowed logins prove themselves')]);
  });

  it('fails for a login that is not one', async () => {
    const coordinating = await coordinator({ allow: 'not a login' }, []);
    await coordinating.finished;

    expect(coordinating.failures).toEqual([expect.stringContaining('Input allow must list GitHub logins')]);
  });

  it("keeps the queue in its process, with no container, when its store is memory, through the run's artifacts", async () => {
    const tasks = ['a', 'b', 'c', 'd', 'fail-e'];
    const coordinating = await coordinator({ store: 'memory', tunnel: 'artifacts', timeout: '600', batch: '2' }, tasks);
    const working = await worker({ processes: '2' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(coordinating.lines).toContain('The memory store keeps the queue in this process.');
    expect(coordinating.lines).toContain("The memory store is reachable through the run's artifacts.");
    expect(coordinating.lines).toContain('Completed 5 task(s) on 1 worker(s).');
    expect(coordinating.lines.some((line) => line.startsWith('Started '))).toBe(false);
    expect(working.lines).toContain("Reaching the coordinator's memory store through the run's artifacts.");
    expect(working.failures).toEqual(['1 task(s) failed: fail-e.']);
    expect((await ran()).sort()).toEqual(tasks);
    expect(published('bored-ci-endpoint-1')).toMatchObject({
      store: 'memory',
      transport: 'artifacts',
      heartbeats: 'apart',
      copies: 'once',
    });
    expect(published('bored-ci-results-1')).toMatchObject({ results: { a: 'passed', 'fail-e': 'failed' } });
  });

  it('serves the queue of its process through the tunnel when its store is memory, with no container', async () => {
    const tasks = ['a', 'b', 'c', 'd', 'fail-e'];
    const coordinating = await coordinator({ store: 'memory', auth: 'key', queues: '1', batch: '2' }, tasks);
    const working = await worker({ queue: 'linux', processes: '2' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(coordinating.lines).toContain('The memory store keeps the queue in this process.');
    expect(coordinating.lines).toContain('[linux] Completed 5 task(s) on 1 worker(s).');
    expect(coordinating.lines.some((line) => line.startsWith('Started '))).toBe(false);
    expect(coordinating.outputs).toEqual({ endpoint: expect.stringMatching(/^127\.0\.0\.1:\d+$/), tasks: 5 });
    expect(working.lines.some((line) => line.startsWith("Connecting to the coordinator's memory store at "))).toBe(
      true,
    );
    expect(working.failures).toEqual(['1 task(s) failed: fail-e.']);
    expect((await ran()).sort()).toEqual(tasks);
    expect(published('bored-ci-endpoint-1')).toMatchObject({ store: 'memory', auth: 'key' });
    expect(published('bored-ci-endpoint-1').transport).toBeUndefined();
  });

  it("reaches its workers through the run's artifacts, with no tunnel, when its tunnel is artifacts", async () => {
    const tasks = ['a', 'b', 'c', 'd', 'fail-e'];
    // No free tunnel opens to close before the timeout, and the gate's inputs keep their defaults.
    const coordinating = await coordinator({ tunnel: 'artifacts', auth: 'auto', timeout: '3600', batch: '2' }, tasks);
    const working = await worker({ processes: '2' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    // Its replies last a little longer than half an hour of workers that ask all the time.
    expect(coordinating.warnings).toEqual([
      "Through the run's artifacts, the coordinator has replies for about 36 minutes of workers that ask all the time, less than its timeout of 60 minutes, so a longer run slows down and then fails. Use a tunnel, such as tunnel: pinggy, for it.",
    ]);
    expect(coordinating.outputs).toEqual({ endpoint: 'artifacts', tasks: 5 });
    expect(coordinating.lines).toContain("The valkey store is reachable through the run's artifacts.");
    expect(coordinating.lines).toContain('Completed 5 task(s) on 1 worker(s).');
    expect(working.lines).toContain("Reaching the coordinator's valkey store through the run's artifacts.");
    expect(working.failures).toEqual(['1 task(s) failed: fail-e.']);
    expect((await ran()).sort()).toEqual(tasks);
    const endpoint = published('bored-ci-endpoint-1');
    expect(endpoint).toMatchObject({
      host: 'artifacts',
      port: 0,
      auth: 'none',
      store: 'valkey',
      transport: 'artifacts',
    });
    expect(endpoint.cert).toBeUndefined();
    expect(coordinating.secrets).toEqual([]);
    expect(published('bored-ci-results-1')).toMatchObject({ results: { a: 'passed', 'fail-e': 'failed' } });
  });

  it("fills a queue that its workers name through the run's artifacts", async () => {
    // With the gate's inputs at their defaults, which the artifacts ignore without a warning.
    const coordinating = await coordinator({ tunnel: 'artifacts', auth: 'auto', queues: '1' });
    const working = await worker({ queue: 'linux' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(coordinating.warnings).toEqual([]);
    expect(working.failures).toEqual([]);
    expect(working.outputs).toEqual({ tasks: 3 });
    expect(published('bored-ci-done-1')).toEqual({ done: true, queues: ['linux'], passed: true });
  });

  it('tells later workers that it timed out before it heard from every queue', async () => {
    const coordinating = await coordinator({ queues: '2', timeout: '3' });
    const working = await worker({ queue: 'linux' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual(['Timed out having heard from 1 of 2 queue(s).']);
    expect(published('bored-ci-done-1')).toEqual({ done: true, queues: ['linux'], timedOut: true, passed: false });
    const late = await worker({ queue: 'windows' });
    await late.finished;
    expect(late.failures).toEqual([
      'The coordinator timed out before any worker of the windows queue started; raise its timeout input, or run the workflow again.',
    ]);
    const none = await worker();
    await none.finished;
    expect(none.failures[0]).toContain('timed out before it heard from every queue');
  });

  it('gives up on queues that do not start after its queue-wait, not after its timeout', async () => {
    const coordinating = await coordinator({ queues: '2', timeout: '600', 'queue-wait': '2' });
    const working = await worker({ queue: 'linux' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual(['Timed out having heard from 1 of 2 queue(s).']);
    expect(published('bored-ci-done-1')).toEqual({
      done: true,
      queues: ['linux'],
      timedOut: true,
      waited: true,
      passed: false,
    });
    const late = await worker({ queue: 'windows' });
    await late.finished;
    expect(late.failures).toEqual([
      'The coordinator stopped waiting for the windows queue to start after its queue-wait; raise its queue-wait input, or run the workflow again.',
    ]);
  });

  it('tells later workers that its queue-wait ran out when it heard from no queue', async () => {
    const coordinating = await coordinator({ queues: '2', timeout: '600', 'queue-wait': '1' });
    await coordinating.finished;

    expect(coordinating.failures).toEqual(['Timed out having heard from 0 of 2 queue(s).']);
    expect(published('bored-ci-done-1')).toEqual({
      done: true,
      queues: [],
      timedOut: true,
      waited: true,
      passed: false,
    });
    const late = await worker({ queue: 'windows' });
    await late.finished;
    expect(late.failures).toEqual([
      'The coordinator stopped waiting for the windows queue to start after its queue-wait; raise its queue-wait input, or run the workflow again.',
    ]);
  });

  it('waits only for the queues that did not finish in the attempt before, on a rerun of the failed jobs', async () => {
    const first = await coordinator({ queues: '2', timeout: '3' });
    const linux = await worker({ queue: 'linux' });
    await Promise.all([first.finished, linux.finished]);
    expect(first.failures).toEqual(['Timed out having heard from 1 of 2 queue(s).']);

    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
    const again = await coordinator({ queues: '2', timeout: '600' });
    const windows = await worker({ queue: 'windows' });
    await windows.finished;
    // Only the clock moves on, past the minute that it keeps the registry open for queues that start again.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    try {
      await again.finished;
    } finally {
      vi.useRealTimers();
    }

    expect(again.failures).toEqual([]);
    expect(again.lines).toContain(
      'Passed in an earlier attempt of this run: linux. This coordinator waits for 1 other queue(s), and for any of those that start again.',
    );
    expect(published('bored-ci-done-2')).toEqual({ done: true, queues: ['windows'], passed: true });
  });

  it('names the queue of workers that name none among those that passed in the attempt before', async () => {
    const first = await coordinator({ queues: '2', timeout: '3' });
    const unnamed = await worker();
    await Promise.all([first.finished, unnamed.finished]);

    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
    const again = await coordinator({ queues: '2', timeout: '600' });
    const both = [await worker(), await worker({ queue: 'windows' })];
    await Promise.all([again.finished, ...both.map(({ finished }) => finished)]);

    expect(again.failures).toEqual([]);
    expect(again.lines).toContain(
      'Passed in an earlier attempt of this run: the queue of workers that name none. This coordinator waits for 1 other queue(s), and for any of those that start again.',
    );
  });

  it('waits for every queue after a coordinator that passed, since every job reruns', async () => {
    const first = await coordinator({ queues: '2' });
    const passed = [await worker({ queue: 'linux' }), await worker({ queue: 'windows' })];
    await Promise.all([first.finished, ...passed.map(({ finished }) => finished)]);
    expect(first.failures).toEqual([]);

    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
    // Without windows it times out, rather than finish with linux after its queue-wait.
    const again = await coordinator({ queues: '2', 'queue-wait': '5' });
    const linux = await worker({ queue: 'linux' });
    await Promise.all([again.finished, linux.finished]);

    expect(again.failures).toEqual(['Timed out having heard from 1 of 2 queue(s).']);
    expect(again.lines.join('\n')).not.toContain('Passed in an earlier attempt');
  });

  it("warns that the inputs of the gate do nothing through the run's artifacts", async () => {
    const coordinating = await coordinator({ tunnel: 'artifacts', auth: 'none', encrypt: 'false' });
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(coordinating.warnings).toEqual([
      'Tunnel artifacts opens no gate, so it ignores the auth and encrypt inputs.',
    ]);
  });

  it("fails at once, and so do its workers, when it runs out of replies through the run's artifacts", async () => {
    // A job that may upload only 28 artifacts leaves the coordinator 3 replies, the last of which says so.
    vi.doMock('../../src/artifact-transport.js', async (original) => ({
      ...(await original<typeof import('../../src/artifact-transport.js')>()),
      ARTIFACTS_PER_JOB: 28,
    }));
    try {
      const coordinating = await coordinator({ tunnel: 'artifacts', timeout: '60' });
      const working = await worker();
      await Promise.all([coordinating.finished, working.finished]);

      const why =
        "The coordinator uploaded 3 replies through the run's artifacts, as many as it may, so workers can no longer hear from it. Use a tunnel, such as tunnel: pinggy, for runs this long.";
      expect(coordinating.failures).toEqual([why]);
      expect(working.failures).toEqual([why]);
      // It does not wait for its timeout, and what it left running ends without failing anything after it.
      expect(coordinating.lines.join('\n')).not.toContain('Timed out');
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    } finally {
      vi.doUnmock('../../src/artifact-transport.js');
    }
  });

  it('fails for a queue-wait that is not a whole number of seconds', async () => {
    const coordinating = await coordinator({ 'queue-wait': '0' }, []);
    await coordinating.finished;
    expect(coordinating.failures).toEqual(['Input queue-wait must be a whole number of at least 1, not "0".']);
  });

  it("fails for a tunnel that it does not know, and for allowed logins through the run's artifacts", async () => {
    const unknown = await coordinator({ tunnel: 'pigeons' }, []);
    await unknown.finished;
    expect(unknown.failures).toEqual([
      'Input tunnel must be a kind or kind://server, not "pigeons"; the kinds are pinggy, bore. It may also be artifacts, which opens no tunnel.',
    ]);

    // Another run, since GitHub lets a run upload each name once.
    actions.artifacts = new MemoryArtifacts();
    const allowed = await coordinator({ tunnel: 'artifacts', allow: 'dblock' }, []);
    await allowed.finished;
    expect(allowed.failures).toEqual([
      "Input allow needs a tunnel, such as tunnel: pinggy, since nobody outside the run can upload the run's artifacts.",
    ]);
  });

  it('warns that a free tunnel closes before the timeout', async () => {
    const coordinating = await coordinator({ tunnel: 'pinggy', timeout: '3600' }, []);
    await coordinating.finished;

    expect(coordinating.warnings).toEqual([
      'Free pinggy tunnels close after 60 minutes, so workers lose the queue if they run longer than that.',
    ]);
    expect(coordinating.failures).toEqual([]);
    expect(coordinating.outputs.tasks).toBe(0);
  });

  it('tells waiting workers why it failed', async () => {
    actions.tunnelError = 'The tunnel did not open.';
    const coordinating = await coordinator();
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual(['The tunnel did not open.']);
    expect(published('bored-ci-endpoint-1')).toEqual({ error: 'The tunnel did not open.' });
    expect(working.failures).toEqual(['The host failed: The tunnel did not open.']);
    expect(await ran()).toEqual([]);
  });

  it('fails when the list command fails, or when it cannot gate the queue as asked', async () => {
    const failing = await start('coordinator', { list: 'exit 3' });
    await failing.finished;
    expect(failing.failures).toEqual(['The list command exited with 3.']);
    expect(published('bored-ci-endpoint-1')).toEqual({ error: 'The list command exited with 3.' });

    // Another run, since GitHub lets a run upload each name once.
    actions.artifacts = new MemoryArtifacts();
    actions.cacheAvailable = false;
    const open = await coordinator({ auth: 'key' });
    await open.finished;
    expect(open.failures).toEqual([
      'This runner has no Actions cache to keep a key in, and auth is key, so the host runs nothing rather than leave the service open; set auth to auto, oidc or none.',
    ]);
  });

  it('warns, without failing, when the results cannot be published', async () => {
    const upload = actions.artifacts.uploadArtifact.bind(actions.artifacts);
    actions.artifacts.uploadArtifact = (name, ...rest) =>
      /-(results|done)-/.test(name) ? Promise.reject(new Error('No room for artifacts.')) : upload(name, ...rest);
    const coordinating = await coordinator({}, []);
    await coordinating.finished;

    // The results and the list of finished queues upload at once.
    expect(coordinating.warnings.sort()).toEqual([
      'Could not publish the results: No room for artifacts.',
      'No room for artifacts.',
    ]);
    expect(coordinating.failures).toEqual([]);
    expect(coordinating.lines).toContain('Completed 0 task(s) on 0 worker(s).');
  });

  it('fails for a name that it cannot read, without an artifact to tell workers in', async () => {
    const coordinating = await coordinator({ name: 'not a name' });
    await coordinating.finished;

    expect(coordinating.failures).toEqual([
      'Input name must start with a letter or digit and contain only letters, digits, ".", "_" and "-", not "not a name".',
    ]);
    expect(actions.artifacts.artifacts.size).toBe(0);
  });
});
