import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { actions, coordinator, eachRun, published, ran, worker } from '../helpers/actions.js';

eachRun();

describe('the worker action', { timeout: 60_000 }, () => {
  it('fails, and the coordinator does not, when a task fails', async () => {
    const coordinating = await coordinator({}, ['a', 'fail-b']);
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(coordinating.lines).toContain('Completed 2 task(s) on 1 worker(s).');
    expect(working.failures).toEqual(['1 task(s) failed: fail-b.']);
    expect(working.outputs).toEqual({ tasks: 2 });
    expect(published('bored-ci-results-1')).toMatchObject({ results: { a: 'passed', 'fail-b': 'failed' } });
    // A worker with one process runs each batch in a group of the log.
    expect(working.groups.join(' ').split(' ').sort()).toEqual(['a', 'fail-b']);
  });

  it('has nothing to run when it starts after the coordinator finished', async () => {
    const coordinating = await coordinator();
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);
    const late = await worker();
    await late.finished;

    expect(late.failures).toEqual([]);
    expect(late.outputs).toEqual({ tasks: 0 });
    expect(late.lines.at(-1)).toBe('The coordinator already finished every task, so this worker has nothing to run.');
    // One that names a queue learns that the coordinator finished without it.
    const other = await worker({ queue: 'windows' });
    await other.finished;
    expect(other.failures).toEqual([
      "The coordinator finished without the windows queue, whose workers started after its other queues were done; set the coordinator's queues input to the number of queues.",
    ]);
    expect(await ran()).toHaveLength(3);
  });

  it('runs batches in several processes, each of which says which it is', async () => {
    const coordinating = await coordinator({ batch: '1' }, ['a', 'fail-b', 'c', 'd']);
    const working = await worker({ processes: '2' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(working.failures).toEqual(['1 task(s) failed: fail-b.']);
    expect(working.lines).toContain('This worker runs batches in 2 processes.');
    expect(working.lines).toEqual(expect.arrayContaining([expect.stringMatching(/^\[[12]\] Running a\.$/)]));
    expect(working.lines).toEqual(expect.arrayContaining([expect.stringMatching(/^\[[12]\] fail-b failed$/)]));
    expect(working.lines).toEqual(
      expect.arrayContaining([expect.stringMatching(/^\[[12]\] 1 task\(s\) failed: fail-b\.$/)]),
    );
    expect(working.groups).toEqual([]);
    expect((await ran()).sort()).toEqual(['a', 'c', 'd', 'fail-b']);
    expect(published('bored-ci-results-1')).toMatchObject({ workers: [{ processes: 2 }] });
  });

  it('starts the serve command once for each process, and fails when it exits with a status', async () => {
    vi.stubEnv('EXIT', '5');
    const coordinating = await coordinator({ batch: '1' }, ['a', 'fail-b', 'c', 'd']);
    const working = await worker({ run: '', serve: `node ${join(actions.dir, 'server.cjs')}`, processes: '2' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(coordinating.failures).toEqual([]);
    expect(working.failures).toEqual([
      '1 task(s) failed: fail-b.',
      'The serve command exited with 5 after the last batch.',
    ]);
    expect(working.lines).toEqual(expect.arrayContaining([expect.stringMatching(/^\[[12]\] served a$/)]));
    expect((await ran()).sort()).toEqual(['a', 'c', 'd', 'fail-b']);
  });

  it('replays the failed tasks of an earlier attempt when only failed jobs run again', async () => {
    const coordinating = await coordinator({}, ['a', 'fail-b']);
    const working = await worker();
    await Promise.all([coordinating.finished, working.finished]);

    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
    const again = await worker({ replay: '1' });
    await again.finished;

    expect(again.lines).toContain(
      'No coordinator runs in attempt 2, so this worker replays the failed tasks of attempt 1.',
    );
    expect(again.lines.at(-1)).toBe('This worker replayed 1 task(s).');
    expect(again.outputs).toEqual({ tasks: 1 });
    expect(again.failures).toEqual(['1 task(s) failed: fail-b.']);
    expect((await ran()).filter((task) => task === 'fail-b')).toHaveLength(2);
  });

  it('sends heartbeats within the lease that its inputs set', async () => {
    const coordinating = await coordinator({}, ['a']);
    const working = await worker({ lease: '5', heartbeat: '1' });
    await Promise.all([coordinating.finished, working.finished]);

    expect(working.failures).toEqual([]);
    expect(working.outputs).toEqual({ tasks: 1 });
  });

  it('fails when the heartbeat is not shorter than the lease', async () => {
    const working = await worker({ lease: '10', heartbeat: '10' });
    await working.finished;

    expect(working.failures).toEqual([
      'Input heartbeat must be shorter than input lease, which is 10 seconds, not "10".',
    ]);
  });

  it('fails without a run or a serve command', async () => {
    const working = await worker({ run: '' });
    await working.finished;

    expect(working.failures).toEqual(['Set exactly one of the run and serve inputs, not both or neither.']);
  });
});
