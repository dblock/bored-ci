import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ArtifactNotFoundError, DefaultArtifactClient, type ArtifactClient } from '@actions/artifact';
import { message } from '../client.js';
import { RESULTS_FILE, resultsArtifactName, type Results } from '../endpoint.js';
import { parseName } from '../inputs.js';
import { queueKey } from '../queue.js';
import { renderText } from '../summary.js';
import { UsageError, type Command, type Context } from './command.js';
import { git, integer, option } from './options.js';

const exec = promisify(execFile);

// What status reads from GitHub, so that tests can stand in for it.
export interface GitHub {
  artifacts(): ArtifactClient;
  fetch: typeof fetch;
}

interface Target {
  owner: string;
  repo: string;
  run: number;
  attempt?: number;
}

interface Run {
  name: string;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  html_url: string;
}

const RUN_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(?:[/?#].*)?$/;

function parseRepo(value: string): { owner: string; repo: string } | undefined {
  const match = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(value);
  return match ? { owner: match[1]!, repo: match[2]! } : undefined;
}

// Reads the run from its id or URL, and the repository from --repo, else the URL, else the origin remote.
async function target(run: string | undefined, repo: string | undefined, cwd: string): Promise<Target> {
  if (run === undefined) throw new UsageError('Pass the id or URL of a workflow run.');
  const url = RUN_URL.exec(run);
  if (!url && !/^\d+$/.test(run)) throw new UsageError(`"${run}" is not the id or URL of a workflow run.`);
  let found: { owner: string; repo: string } | undefined;
  if (repo !== undefined) {
    found = parseRepo(repo);
    if (!found) throw new UsageError(`--repo must be owner/repo, not "${repo}".`);
  } else if (url) {
    found = { owner: url[1]!, repo: url[2]! };
  } else {
    const remote = await git(cwd, 'remote', 'get-url', 'origin');
    const match = remote && /github\.com[:/](.+)$/.exec(remote);
    found = match ? parseRepo(match[1]!) : undefined;
    if (!found) throw new UsageError('Could not find the repository from the origin remote; pass --repo owner/repo.');
  }
  return { ...found, run: Number(url?.[3] ?? run), attempt: url?.[4] === undefined ? undefined : Number(url[4]) };
}

// A token from GH_TOKEN or GITHUB_TOKEN, else from the GitHub CLI.
async function token(context: Context): Promise<string> {
  const variable = context.env.GH_TOKEN || context.env.GITHUB_TOKEN;
  if (variable) return variable;
  try {
    const output = (await exec('gh', ['auth', 'token'], { env: context.env as NodeJS.ProcessEnv })).stdout.trim();
    if (output) return output;
  } catch {
    // Reported below.
  }
  throw new UsageError('Set GH_TOKEN or GITHUB_TOKEN, or sign in with gh auth login, to read workflow runs.');
}

async function readRun(github: GitHub, context: Context, target: Target, auth: string): Promise<Run> {
  const api = context.env.GITHUB_API_URL ?? 'https://api.github.com';
  const url = `${api}/repos/${target.owner}/${target.repo}/actions/runs/${target.run}`;
  const response = await github.fetch(url, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${auth}`, 'User-Agent': 'bored-ci' },
  });
  if (response.status === 404) {
    throw new Error(`Could not find run ${target.run} in ${target.owner}/${target.repo}.`);
  }
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for run ${target.run}.`);
  return (await response.json()) as Run;
}

// Runs the artifact client without its logs, which @actions/core writes to stdout as workflow commands, and without
// the deprecation warnings of its bundled dependencies, so that the output stays the command's own.
async function quietly<T>(action: () => Promise<T>): Promise<T> {
  const write = process.stdout.write;
  const noDeprecation = process.noDeprecation;
  process.stdout.write = () => true;
  process.noDeprecation = true;
  try {
    return await action();
  } finally {
    process.stdout.write = write;
    process.noDeprecation = noDeprecation;
  }
}

// Downloads the results artifact of a run attempt, or returns undefined when the run has none.
async function readResults(github: GitHub, target: Target, artifact: string, auth: string) {
  const findBy = {
    token: auth,
    workflowRunId: target.run,
    repositoryOwner: target.owner,
    repositoryName: target.repo,
  };
  const client = github.artifacts();
  let id: number;
  try {
    id = (await client.getArtifact(artifact, { findBy })).artifact.id;
  } catch (error) {
    if (error instanceof ArtifactNotFoundError) return undefined;
    throw error;
  }
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-'));
  try {
    await client.downloadArtifact(id, { path: dir, findBy });
    return JSON.parse(await readFile(join(dir, RESULTS_FILE), 'utf8')) as Results;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function statusCommand(github: GitHub): Command {
  return {
    summary: 'Print the results of a workflow run.',
    usage: `Usage: bored-ci status [options] <run>

Prints the results that the coordinator of a workflow run published, from the run's id or URL, such as
https://github.com/owner/repo/actions/runs/123. Reads the run with a token from GH_TOKEN or GITHUB_TOKEN, else from
the GitHub CLI.

Options:
  --repo <owner/repo>  The repository (default the one in the URL, else the origin remote's).
  --attempt <n>        The run attempt (default the one in the URL, else the latest).
  --name <name>        The coordinator's id input, or else its name input (default bored-ci).
  --queue <queue>      The queue input of the workers, when they name their queue.
  --json               Print the results as JSON.
`,
    arguments: 1,
    options: {
      repo: { type: 'string' },
      attempt: { type: 'string' },
      name: { type: 'string', default: 'bored-ci' },
      queue: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    async run(values, context, [run]) {
      const name = option(() =>
        queueKey(
          parseName(values.name as string),
          values.queue === undefined ? undefined : parseName(values.queue as string, 'queue'),
          '-',
        ),
      );
      const found = await target(run, values.repo as string | undefined, context.cwd);
      if (values.attempt !== undefined) found.attempt = integer('attempt', values.attempt as string, 1);
      const auth = await token(context);
      const details = await readRun(github, context, found, auth);
      const attempt = found.attempt ?? details.run_attempt;
      const artifact = resultsArtifactName(name, String(attempt));
      const state = details.status === 'completed' ? `completed with ${details.conclusion}` : details.status;
      const heading = `${details.name} run ${found.run}, attempt ${attempt}, ${state}: ${details.html_url}\n`;
      let results: Results | undefined;
      try {
        results = await quietly(() => readResults(github, found, artifact, auth));
      } catch (error) {
        throw new Error(`Could not read ${artifact}: ${message(error)}`, { cause: error });
      }
      if (!results) {
        context.err(
          heading +
            (details.status === 'completed'
              ? `It has no ${artifact} artifact: the coordinator did not finish, has another name or queue, or predates results.\n`
              : `It has no ${artifact} artifact yet; the coordinator publishes it when the workers are done.\n`),
        );
        return 1;
      }
      context.out(
        values.json
          ? `${JSON.stringify(results, null, 2)}\n`
          : heading + renderText(results, results.total, results.timings),
      );
      return 0;
    },
  };
}

export const status = statusCommand({
  artifacts: () => new DefaultArtifactClient(),
  fetch: (...args) => fetch(...args),
});
