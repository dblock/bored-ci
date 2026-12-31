import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { message } from './util.js';

// The little of GitHub's REST API that a person outside a run needs to find the runs of a repository and the endpoint
// that one of them published, and that a worker needs to find what the coordinator's job is doing. The token is for
// GitHub's API alone: it goes only to the API's address, never to a redirect and never to the tunnel.

const run = promisify(execFile);

// A workflow run, with where its commit came from.
export interface Run {
  id: number;
  attempt: number;
  url: string;
  branch: string;
  event: string;
  sha: string;
  // The repository that the run belongs to, and the one that its commit comes from, which differs for a fork.
  repository: string;
  head: string | undefined;
  fork: boolean;
  // The login of the user who started the run, and the numbers of the pull requests of its branch.
  actor: string;
  pulls: number[];
}

interface RunJson {
  id: number;
  run_attempt: number;
  html_url: string;
  head_branch: string | null;
  head_sha: string;
  event: string;
  actor?: { login: string };
  pull_requests?: { number: number }[];
  repository?: { full_name: string };
  head_repository?: { full_name: string; fork?: boolean } | null;
}

function runOf(json: RunJson, repo: string): Run {
  return {
    id: json.id,
    attempt: json.run_attempt,
    url: json.html_url,
    branch: json.head_branch ?? '',
    event: json.event,
    sha: json.head_sha,
    repository: json.repository?.full_name ?? repo,
    head: json.head_repository?.full_name,
    fork: json.head_repository?.fork === true,
    actor: json.actor?.login ?? '',
    pulls: (json.pull_requests ?? []).map(({ number }) => number),
  };
}

// What a job of a run is doing: waiting for a runner, or for whatever else holds it back; started, or passed; or failed,
// which includes cancelled. It is unknown when the run has no job of that name, such as one that still needs another.
export type JobState = 'queued' | 'started' | 'failed' | 'unknown';

interface JobJson {
  name: string;
  status: string;
  conclusion: string | null;
}

const JOBS_PER_PAGE = 100;

export interface GithubOptions {
  token: string;
  apiUrl?: string;
  fetch?: typeof fetch;
}

// What a command reads from GitHub, so that tests can stand in for it.
export interface Github {
  login(): Promise<string>;
  defaultBranch(repo: string): Promise<string>;
  pullAuthor(repo: string, number: number): Promise<string>;
  run(repo: string, id: number): Promise<Run>;
  runsInProgress(repo: string, branch?: string): Promise<Run[]>;
  artifactId(repo: string, run: number, name: string): Promise<number | undefined>;
  download(repo: string, artifact: number): Promise<Buffer>;
}

export class GithubApi implements Github {
  private readonly apiUrl: string;
  private readonly get: typeof fetch;

  constructor(private readonly options: GithubOptions) {
    this.apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.get = options.fetch ?? fetch;
  }

  private async request(url: string, authorized: boolean, accept: string): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: accept,
      'User-Agent': 'bored-ci',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (authorized) headers.Authorization = `Bearer ${this.options.token}`;
    try {
      return await this.get(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new Error(`Could not reach GitHub at ${new URL(url).origin}: ${message(error)}.`, { cause: error });
    }
  }

  // Fails with a sentence that says what GitHub answered, for what the caller asked for.
  private check(response: Response, what: string): Response {
    if (response.status >= 200 && response.status < 300) return response;
    if (response.status === 401) {
      throw new Error('GitHub did not accept the token; check GH_TOKEN or GITHUB_TOKEN, or run gh auth login.');
    }
    if (response.status === 403) {
      throw new Error(`GitHub refused the token for ${what}; it needs read access to the repository's Actions.`);
    }
    if (response.status === 404) throw new Error(`GitHub has no ${what}, or the token cannot see it.`);
    if (response.status === 410) throw new Error(`GitHub no longer has ${what}, since it expired.`);
    throw new Error(`GitHub answered ${response.status} for ${what}.`);
  }

  private async json<T>(path: string, what: string): Promise<T> {
    const response = await this.request(`${this.apiUrl}${path}`, true, 'application/vnd.github+json');
    return (await this.check(response, what).json()) as T;
  }

  // The login that the token belongs to.
  async login(): Promise<string> {
    return (await this.json<{ login: string }>('/user', 'user for the token')).login;
  }

  async defaultBranch(repo: string): Promise<string> {
    return (await this.json<{ default_branch: string }>(`/repos/${repo}`, `repository ${repo}`)).default_branch;
  }

  // The login of the author of a pull request.
  async pullAuthor(repo: string, number: number): Promise<string> {
    return (
      await this.json<{ user: { login: string } }>(
        `/repos/${repo}/pulls/${number}`,
        `pull request ${number} of ${repo}`,
      )
    ).user.login;
  }

  async run(repo: string, id: number): Promise<Run> {
    return runOf(await this.json<RunJson>(`/repos/${repo}/actions/runs/${id}`, `run ${id} of ${repo}`), repo);
  }

  // The runs that are in progress, the latest first, of a branch when there is one.
  async runsInProgress(repo: string, branch?: string): Promise<Run[]> {
    const query = `status=in_progress&per_page=30${branch === undefined ? '' : `&branch=${encodeURIComponent(branch)}`}`;
    const { workflow_runs } = await this.json<{ workflow_runs: RunJson[] }>(
      `/repos/${repo}/actions/runs?${query}`,
      `runs of ${repo}`,
    );
    return workflow_runs.map((json) => runOf(json, repo)).sort((first, second) => second.id - first.id);
  }

  // What the job of an attempt of a run that has this name is doing.
  async jobState(repo: string, run: number, attempt: number, name: string): Promise<JobState> {
    for (let page = 1; ; page += 1) {
      const { jobs } = await this.json<{ jobs: JobJson[] }>(
        `/repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=${JOBS_PER_PAGE}&page=${page}`,
        `jobs of run ${run} of ${repo}`,
      );
      const job = jobs.find((one) => one.name === name);
      if (job) {
        if (job.status === 'in_progress') return 'started';
        if (job.status !== 'completed') return 'queued';
        return job.conclusion === 'success' ? 'started' : 'failed';
      }
      if (jobs.length < JOBS_PER_PAGE) return 'unknown';
    }
  }

  // The id of the artifact of a run that has this name, or nothing.
  async artifactId(repo: string, run: number, name: string): Promise<number | undefined> {
    const { artifacts } = await this.json<{ artifacts: { id: number; name: string; expired: boolean }[] }>(
      `/repos/${repo}/actions/runs/${run}/artifacts?name=${encodeURIComponent(name)}`,
      `artifacts of run ${run} of ${repo}`,
    );
    return artifacts.find((artifact) => artifact.name === name && !artifact.expired)?.id;
  }

  // Downloads an artifact, as a zip. GitHub answers with a redirect to where it keeps the bytes, which is another server
  // that must not get the token, so the redirect is followed without it.
  async download(repo: string, artifact: number): Promise<Buffer> {
    const what = `artifact ${artifact} of ${repo}`;
    let response = await this.request(
      `${this.apiUrl}/repos/${repo}/actions/artifacts/${artifact}/zip`,
      true,
      'application/vnd.github+json',
    );
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location !== null) {
      response = await this.request(new URL(location, this.apiUrl).href, false, 'application/zip');
    }
    return Buffer.from(await this.check(response, what).arrayBuffer());
  }
}

// The token to call GitHub's API with: the environment's, or the one that the GitHub CLI has.
export async function findToken(
  env: Readonly<Record<string, string | undefined>>,
  gh: (env: NodeJS.ProcessEnv) => Promise<string> = async (given) => {
    try {
      return (await run('gh', ['auth', 'token'], { env: given })).stdout.trim();
    } catch {
      return '';
    }
  },
): Promise<string> {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN || (await gh(env as NodeJS.ProcessEnv));
  if (!token) throw new Error('There is no GitHub token; set GH_TOKEN or GITHUB_TOKEN, or run gh auth login.');
  return token;
}
