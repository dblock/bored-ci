import { describe, expect, it } from 'vitest';
import { findToken, GithubApi } from '../src/github.js';
import { readZipFile } from '../src/zip.js';
import { zipOf } from './helpers/github.js';

describe('readZipFile', () => {
  it('reads stored and deflated files', () => {
    expect(readZipFile(zipOf('endpoint.json', '{"a":1}'), 'endpoint.json').toString()).toBe('{"a":1}');
    expect(readZipFile(zipOf('endpoint.json', '{"a":1}'.repeat(50), true), 'endpoint.json').toString()).toBe(
      '{"a":1}'.repeat(50),
    );
  });

  it('says when the file is not there, or the archive is not one', () => {
    expect(() => readZipFile(zipOf('other.json', '{}'), 'endpoint.json')).toThrow('The artifact has no endpoint.json.');
    expect(() => readZipFile(Buffer.from('not a zip'), 'endpoint.json')).toThrow('not a zip archive');
    const cut = zipOf('endpoint.json', '{"a":1}');
    cut.writeUInt32LE(99999, cut.length - 6);
    expect(() => readZipFile(cut, 'endpoint.json')).toThrow('not a zip archive');
    const strange = zipOf('endpoint.json', '{}');
    strange.writeUInt16LE(12, strange.readUInt32LE(strange.length - 6) + 10);
    expect(() => readZipFile(strange, 'endpoint.json')).toThrow('in a way that bored-ci cannot read');
    const damaged = zipOf('endpoint.json', '{"a":1}'.repeat(50), true);
    damaged.fill(0xff, 40, 50);
    expect(() => readZipFile(damaged, 'endpoint.json')).toThrow('not a zip archive');
  });
});

// A GitHub that answers each URL with a response of its own, and remembers what it was asked with.
function fetching(answers: Record<string, () => Response>) {
  const calls: { url: string; authorization: string | undefined }[] = [];
  const fetcher = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, authorization: init.headers.Authorization });
    const answer = answers[url.replace('https://api.github.com', '')] ?? answers[url];
    return answer ? answer() : new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  return { calls, api: new GithubApi({ token: 'secret', fetch: fetcher }) };
}

const json = (value: unknown) => () => new Response(JSON.stringify(value));

describe('GithubApi', () => {
  it('reads the user, the repository, pull requests and runs', async () => {
    const runJson = {
      id: 5,
      run_attempt: 2,
      html_url: 'https://github.com/o/r/actions/runs/5',
      head_branch: 'topic',
      head_sha: 'b'.repeat(40),
      event: 'pull_request',
      actor: { login: 'dblock' },
      pull_requests: [{ number: 3 }],
      repository: { full_name: 'o/r' },
      head_repository: { full_name: 'o/r', fork: false },
    };
    const { api, calls } = fetching({
      '/user': json({ login: 'dblock' }),
      '/repos/o/r': json({ default_branch: 'trunk' }),
      '/repos/o/r/pulls/3': json({ user: { login: 'octocat' } }),
      '/repos/o/r/actions/runs/5': json(runJson),
      '/repos/o/r/actions/runs?status=in_progress&per_page=30&branch=a%2Fb': json({
        workflow_runs: [{ ...runJson, id: 4, head_branch: null, head_repository: null, actor: undefined }, runJson],
      }),
    });
    expect(await api.login()).toBe('dblock');
    expect(await api.defaultBranch('o/r')).toBe('trunk');
    expect(await api.pullAuthor('o/r', 3)).toBe('octocat');
    expect(await api.run('o/r', 5)).toEqual({
      id: 5,
      attempt: 2,
      url: 'https://github.com/o/r/actions/runs/5',
      branch: 'topic',
      event: 'pull_request',
      sha: 'b'.repeat(40),
      repository: 'o/r',
      head: 'o/r',
      fork: false,
      actor: 'dblock',
      pulls: [3],
    });
    const runs = await api.runsInProgress('o/r', 'a/b');
    expect(runs.map((found) => found.id)).toEqual([5, 4]);
    expect(runs[1]).toMatchObject({ branch: '', head: undefined, actor: '', pulls: [3] });
    expect(calls.every(({ authorization }) => authorization === 'Bearer secret')).toBe(true);
  });

  it('finds an artifact that has not expired, and downloads it without sending the token elsewhere', async () => {
    const { api, calls } = fetching({
      '/repos/o/r/actions/runs/5/artifacts?name=x': json({
        artifacts: [
          { id: 1, name: 'x', expired: true },
          { id: 2, name: 'x', expired: false },
        ],
      }),
      '/repos/o/r/actions/runs/6/artifacts?name=x': json({ artifacts: [] }),
      '/repos/o/r/actions/artifacts/2/zip': () =>
        new Response(null, { status: 302, headers: { location: 'https://storage.example/zip' } }),
      'https://storage.example/zip': () => new Response('zip bytes'),
      '/repos/o/r/actions/artifacts/3/zip': () => new Response('direct'),
    });
    expect(await api.artifactId('o/r', 5, 'x')).toBe(2);
    expect(await api.artifactId('o/r', 6, 'x')).toBeUndefined();
    expect((await api.download('o/r', 2)).toString()).toBe('zip bytes');
    expect((await api.download('o/r', 3)).toString()).toBe('direct');
    const elsewhere = calls.find(({ url }) => url.startsWith('https://storage.example'));
    expect(elsewhere?.authorization).toBeUndefined();
  });

  it('says what a job of an attempt is doing, on whichever page it is', async () => {
    const job = (name: string, status: string, conclusion: string | null = null) => ({ name, status, conclusion });
    const others = Array.from({ length: 100 }, (_, index) => job(`test (${index})`, 'in_progress'));
    const jobs = '/repos/o/r/actions/runs/5/attempts/2/jobs?per_page=100';
    const { api } = fetching({
      [`${jobs}&page=1`]: json({ jobs: others }),
      [`${jobs}&page=2`]: json({
        jobs: [
          job('Queue', 'queued'),
          job('Held', 'waiting'),
          job('Started', 'in_progress'),
          job('Passed', 'completed', 'success'),
          job('Cancelled', 'completed', 'cancelled'),
        ],
      }),
    });
    const states = ['Queue', 'Held', 'Started', 'Passed', 'Cancelled', 'Missing'].map((name) =>
      api.jobState('o/r', 5, 2, name),
    );
    expect(await Promise.all(states)).toEqual(['queued', 'queued', 'started', 'started', 'failed', 'unknown']);
    await expect(api.jobState('o/r', 6, 1, 'Queue')).rejects.toThrow('GitHub has no jobs of run 6 of o/r');
  });

  it('says what GitHub did when it refuses', async () => {
    const status = (code: number) => () => new Response('', { status: code });
    const { api } = fetching({
      '/user': status(401),
      '/repos/o/r': status(403),
      '/repos/o/r/pulls/1': status(404),
      '/repos/o/r/actions/runs/1': status(410),
      '/repos/o/r/actions/runs/2': status(500),
    });
    await expect(api.login()).rejects.toThrow('GitHub did not accept the token');
    await expect(api.defaultBranch('o/r')).rejects.toThrow('GitHub refused the token for repository o/r');
    await expect(api.pullAuthor('o/r', 1)).rejects.toThrow('GitHub has no pull request 1 of o/r, or the token');
    await expect(api.run('o/r', 1)).rejects.toThrow('GitHub no longer has run 1 of o/r, since it expired.');
    await expect(api.run('o/r', 2)).rejects.toThrow('GitHub answered 500 for run 2 of o/r.');
  });

  it('says when it cannot reach GitHub, and uses the API address it is given', async () => {
    const urls: string[] = [];
    const api = new GithubApi({
      token: 't',
      apiUrl: 'https://github.example/api/',
      fetch: (async (url: string) => {
        urls.push(url);
        throw new Error('offline');
      }) as unknown as typeof fetch,
    });
    await expect(api.login()).rejects.toThrow('Could not reach GitHub at https://github.example: offline.');
    expect(urls).toEqual(['https://github.example/api/user']);
  });
});

describe('findToken', () => {
  it('takes the environment first, then the GitHub CLI, and says when there is none', async () => {
    const gh = async () => 'from gh';
    expect(await findToken({ GITHUB_TOKEN: 'a', GH_TOKEN: 'b' }, gh)).toBe('a');
    expect(await findToken({ GH_TOKEN: 'b' }, gh)).toBe('b');
    expect(await findToken({}, gh)).toBe('from gh');
    await expect(findToken({}, async () => '')).rejects.toThrow('There is no GitHub token');
    await expect(findToken({ PATH: '/nonexistent' })).rejects.toThrow('There is no GitHub token');
  });
});
