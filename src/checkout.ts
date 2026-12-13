import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { message } from './client.js';

const exec = promisify(execFile);

export interface FetchOptions {
  repository: string;
  sha: string;
  // The directory to put the commit in, which this creates.
  dir: string;
  // Where to fetch from, in place of the repository on GitHub. For tests, which fetch from a local repository; the
  // command line never sets it.
  url?: string;
  log: (line: string) => void;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    return (await exec('git', args, { cwd, env, maxBuffer: 10 * 1024 * 1024 })).stdout.trim();
  } catch (error) {
    const { stderr } = error as { stderr?: unknown };
    const said = typeof stderr === 'string' && stderr.trim() !== '' ? stderr.trim() : message(error);
    throw new Error(`git ${args[0]} failed: ${said.replace(/[.\s]+$/, '')}.`, { cause: error });
  }
}

// The commit that a directory has checked out.
export function headOf(dir: string): Promise<string> {
  return git(dir, 'rev-parse', 'HEAD');
}

// Fetches exactly one commit into a new repository in a directory, from the repository on GitHub with the user's own git
// credentials, and checks it out detached. The token for GitHub's API plays no part in it.
export async function fetchCommit(options: FetchOptions): Promise<void> {
  const { repository, sha, dir, url, log } = options;
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new Error(`"${sha}" is not the full id of a commit.`);
  await mkdir(dir, { recursive: true });
  await git(dir, 'init', '--quiet');
  const from = url ?? `https://github.com/${repository}.git`;
  log(`Fetching ${sha} from ${from}.`);
  await git(dir, 'fetch', '--quiet', '--depth', '1', from, sha);
  await git(dir, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
  const head = await headOf(dir);
  if (head !== sha) throw new Error(`The checkout is at ${head}, not ${sha}.`);
}
