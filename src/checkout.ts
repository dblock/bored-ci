import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { message } from './client.js';

const exec = promisify(execFile);

// A throwaway copy of one commit of a repository, with a home directory of its own for the processes that run in it.
export interface Checkout {
  // The directory with the commit checked out, where the work runs.
  dir: string;
  // An empty directory to give the work as HOME and TMPDIR, so that it does not find the user's own.
  home: string;
  remove(): Promise<void>;
}

export interface CheckoutOptions {
  repository: string;
  sha: string;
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

// Fetches exactly one commit into a new repository in a throwaway directory, from the repository on GitHub with the
// user's own git credentials, and checks it out detached. The token for GitHub's API plays no part in it.
export async function prepareCheckout(options: CheckoutOptions): Promise<Checkout> {
  const { repository, sha, url, log } = options;
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new Error(`"${sha}" is not the full id of a commit.`);
  const parent = await mkdtemp(join(tmpdir(), 'bored-ci-local-'));
  const dir = join(parent, 'checkout');
  const home = join(parent, 'home');
  const remove = () => rm(parent, { recursive: true, force: true });
  try {
    await Promise.all([mkdir(dir), mkdir(home)]);
    await git(dir, 'init', '--quiet');
    const from = url ?? `https://github.com/${repository}.git`;
    log(`Fetching ${sha} from ${from}.`);
    await git(dir, 'fetch', '--quiet', '--depth', '1', from, sha);
    await git(dir, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
    const head = await git(dir, 'rev-parse', 'HEAD');
    if (head !== sha) throw new Error(`The checkout is at ${head}, not ${sha}.`);
    return { dir, home, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
