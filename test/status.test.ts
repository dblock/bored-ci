import { execFile } from 'node:child_process';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { statusCommand } from '../src/cli/status.js';
import { publishResults, type Results } from '../src/endpoint.js';
import { MemoryArtifacts } from './helpers/artifacts.js';
import { capture, directory } from './helpers/cli.js';

const exec = promisify(execFile);

const RESULTS: Results = {
  total: 3,
  workers: [
    {
      id: '1',
      job: 'worker (1)',
      runner: 'GitHub Actions 1',
      status: 'passed',
      started: 0,
      finished: 5_000,
      tasks: ['a', 'b'],
    },
    {
      id: '2',
      job: 'worker (2)',
      runner: 'GitHub Actions 2',
      status: 'failed',
      started: 0,
      finished: 3_000,
      tasks: ['c'],
    },
  ],
  results: { a: 'passed', b: 'flaky', c: 'failed' },
};

const RUN = {
  name: 'Test',
  run_attempt: 2,
  status: 'completed',
  conclusion: 'failure',
  html_url: 'https://github.com/o/r/actions/runs/7',
};

// A stand-in for GitHub with a run and the artifacts that its coordinator published for some attempts.
async function github(run: object | number = RUN, published: Record<string, Results> = {}) {
  const artifacts = new MemoryArtifacts();
  for (const [attempt, results] of Object.entries(published)) {
    process.env.GITHUB_RUN_ATTEMPT = attempt;
    await publishResults('bored-ci', results, artifacts.client());
  }
  delete process.env.GITHUB_RUN_ATTEMPT;
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const command = statusCommand({
    artifacts: () => artifacts.client(),
    fetch: async (url, init) => {
      requests.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return typeof run === 'number' ? new Response('{}', { status: run }) : Response.json(run);
    },
  });
  return { artifacts, requests, commands: { status: command } };
}

const ENV = { GH_TOKEN: 'secret' };

afterEach(() => vi.unstubAllGlobals());

describe('status', () => {
  it('reads the run from GitHub when nothing stands in for it', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return new Response('{}', { status: 404 });
    });
    const { code, err } = await capture(['status', 'https://github.com/o/r/actions/runs/7'], await directory(), ENV);
    expect({ code, err }).toEqual({ code: 1, err: 'Could not find run 7 in o/r.\n' });
    expect(urls).toEqual(['https://api.github.com/repos/o/r/actions/runs/7']);
  });

  it('prints the results of a run attempt from its URL', async () => {
    const { artifacts, requests, commands } = await github(RUN, { '1': RESULTS });
    const url = 'https://github.com/o/r/actions/runs/7/attempts/1';
    const { code, out, err } = await capture(['status', url], await directory(), ENV, commands);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toBe(
      'Test run 7, attempt 1, completed with failure: https://github.com/o/r/actions/runs/7\n' +
        'Ran 3 task(s) on 2 worker(s): 1 failed, 1 flaky.\n' +
        '  GitHub Actions 1 (worker (1)): 2 task(s), 0 failed in 5s, passed.\n' +
        '  GitHub Actions 2 (worker (2)): 1 task(s), 1 failed in 3s, failed.\n' +
        'Failed:\n  c\nFlaky:\n  b\n',
    );
    expect(requests).toEqual([
      {
        url: 'https://api.github.com/repos/o/r/actions/runs/7',
        headers: expect.objectContaining({ Authorization: 'Bearer secret' }),
      },
    ]);
    expect(artifacts.finds).toEqual([
      { findBy: { token: 'secret', workflowRunId: 7, repositoryOwner: 'o', repositoryName: 'r' } },
    ]);
  });

  it('prints the timings that the coordinator learned', async () => {
    const timings = { overhead: 2, tasks: { a: 1, b: 3, c: 0.5 } };
    const { commands } = await github(RUN, { '1': { ...RESULTS, timings } });
    const url = 'https://github.com/o/r/actions/runs/7/attempts/1';
    const { code, out } = await capture(['status', url], await directory(), ENV, commands);
    expect(code).toBe(0);
    expect(out).toContain(
      'Each batch takes about 2.0s beyond its tasks; the slowest of 3 task(s) take:\n  3.0s b\n  1.0s a\n  0.5s c\n',
    );
  });

  it('reads the latest attempt and the repository from the origin remote, and prints JSON', async () => {
    const { requests, commands } = await github(RUN, { '1': { ...RESULTS, total: 1 }, '2': RESULTS });
    const cwd = await directory();
    await exec('git', ['init', '-q'], { cwd });
    await exec('git', ['remote', 'add', 'origin', 'git@github.com:owner/repo.git'], { cwd });
    const env = { GITHUB_TOKEN: 'other', GITHUB_API_URL: 'https://ghe.example.com/api/v3' };
    const { code, out } = await capture(['status', '7', '--json'], cwd, env, commands);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(RESULTS);
    expect(requests[0]!.url).toBe('https://ghe.example.com/api/v3/repos/owner/repo/actions/runs/7');
  });

  it('takes the repository, attempt and name from options', async () => {
    const { commands, requests } = await github(RUN, { '1': RESULTS });
    const args = ['status', '7', '--repo', 'a/b.git', '--attempt', '1'];
    expect((await capture(args, await directory(), ENV, commands)).code).toBe(0);
    expect(requests[0]!.url).toBe('https://api.github.com/repos/a/b/actions/runs/7');
    const unit = await capture([...args, '--name', 'unit'], await directory(), ENV, commands);
    expect(unit.err).toContain('It has no unit-results-1 artifact: the coordinator did not finish');
    const queued = await capture([...args, '--queue', 'windows'], await directory(), ENV, commands);
    expect(queued.err).toContain('It has no bored-ci-windows-results-1 artifact: the coordinator did not finish');
    const invalid = await capture([...args, '--queue', 'a/b'], await directory(), ENV, commands);
    expect(invalid.err).toContain('--queue must start with a letter or digit');
  });

  it('explains a run without results', async () => {
    const done = await github(RUN);
    expect(await capture(['status', '7', '--repo', 'o/r'], await directory(), ENV, done.commands)).toEqual({
      code: 1,
      out: '',
      err:
        'Test run 7, attempt 2, completed with failure: https://github.com/o/r/actions/runs/7\n' +
        'It has no bored-ci-results-2 artifact: the coordinator did not finish, has another name or queue, or predates results.\n',
    });
    const running = await github({ ...RUN, status: 'in_progress', conclusion: null });
    expect((await capture(['status', '7', '--repo', 'o/r'], await directory(), ENV, running.commands)).err).toBe(
      'Test run 7, attempt 2, in_progress: https://github.com/o/r/actions/runs/7\n' +
        'It has no bored-ci-results-2 artifact yet; the coordinator publishes it when the workers are done.\n',
    );
  });

  it('keeps the logs of the artifact client out of the output', async () => {
    const { artifacts, commands } = await github(RUN, { '1': RESULTS });
    const download = artifacts.downloadArtifact.bind(artifacts);
    const writes: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((text: string) => writes.push(text) > 0) as typeof process.stdout.write;
    artifacts.downloadArtifact = async (id, options) => {
      process.stdout.write('::debug::Downloading.\n');
      expect(process.noDeprecation).toBe(true);
      return download(id, options);
    };
    try {
      const { code } = await capture(
        ['status', '7', '--repo', 'o/r', '--attempt', '1'],
        await directory(),
        ENV,
        commands,
      );
      expect(code).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    expect(writes).toEqual([]);
    expect(process.noDeprecation).toBeFalsy();
  });

  it('reports GitHub errors', async () => {
    const args = ['status', '7', '--repo', 'o/r'];
    expect((await capture(args, await directory(), ENV, (await github(404)).commands)).err).toBe(
      'Could not find run 7 in o/r.\n',
    );
    expect((await capture(args, await directory(), ENV, (await github(500)).commands)).err).toBe(
      'GitHub answered 500 for run 7.\n',
    );
    const failing = await github(RUN, { '2': RESULTS });
    failing.artifacts.failures = 1;
    expect((await capture(args, await directory(), ENV, failing.commands)).err).toBe(
      'Could not read bored-ci-results-2: The artifact service is unavailable.\n',
    );
  });

  it('gets a token from the GitHub CLI', async () => {
    const { commands } = await github(RUN, { '2': RESULTS });
    const bin = await directory();
    await writeFile(join(bin, 'gh'), '#!/bin/sh\necho "$TOKEN"\n');
    await chmod(join(bin, 'gh'), 0o755);
    const args = ['status', '7', '--repo', 'o/r'];
    expect((await capture(args, await directory(), { PATH: bin, TOKEN: 'from-gh' }, commands)).code).toBe(0);
    const message = 'Set GH_TOKEN or GITHUB_TOKEN, or sign in with gh auth login, to read workflow runs.\n';
    expect((await capture(args, await directory(), { PATH: bin, TOKEN: '' }, commands)).err).toMatch(
      new RegExp(`^${message}`),
    );
    expect((await capture(args, await directory(), { PATH: await directory() }, commands)).err).toMatch(
      new RegExp(`^${message}`),
    );
  });

  it('rejects invalid arguments', async () => {
    const { commands } = await github();
    const errors = async (args: string[], cwd?: string) =>
      (await capture(['status', ...args], cwd ?? (await directory()), ENV, commands)).err.split('\n')[0];
    expect(await errors([])).toBe('Pass the id or URL of a workflow run.');
    expect(await errors(['latest'])).toBe('"latest" is not the id or URL of a workflow run.');
    expect(await errors(['7', '8'])).toBe('Unexpected argument: 8.');
    expect(await errors(['7', '--repo', 'nope'])).toBe('--repo must be owner/repo, not "nope".');
    expect(await errors(['7', '--repo', 'o/r', '--attempt', '0'])).toMatch(/^--attempt /);
    expect(await errors(['7', '--name', 'a b'])).toMatch(/^--name /);
    expect(await errors(['7'])).toBe('Could not find the repository from the origin remote; pass --repo owner/repo.');
    const cwd = await directory();
    await exec('git', ['init', '-q'], { cwd });
    await exec('git', ['remote', 'add', 'origin', 'https://gitlab.com/o/r.git'], { cwd });
    expect(await errors(['7'], cwd)).toBe(
      'Could not find the repository from the origin remote; pass --repo owner/repo.',
    );
  });
});

describe('publishResults', () => {
  it('keeps the results as long as the repository keeps artifacts', async () => {
    const artifacts = new MemoryArtifacts();
    await publishResults('unit', RESULTS, artifacts.client());
    expect(artifacts.retention).toEqual([undefined]);
    expect(JSON.parse(artifacts.artifacts.get('unit-results-1')!.files.get('results.json')!)).toEqual(RESULTS);
  });
});
