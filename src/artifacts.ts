import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArtifactClient, FindOptions } from '@actions/artifact';
import { runAttempt } from './util.js';

export const FILE = 'endpoint.json';

// Names the artifacts of one kind, each unique to a run attempt, so that re-running all jobs starts afresh.
export function artifactOf(kind: string) {
  return (name: string, attempt = runAttempt()): string => `${name}-${kind}-${attempt}`;
}

// Uploads an artifact with one JSON file, kept for a day unless given another retention, or null for the
// repository's default.
export async function upload(
  artifact: string,
  content: object,
  artifacts: ArtifactClient,
  file = FILE,
  retentionDays: number | null = 1,
): Promise<void> {
  await inTemporaryDirectory(async (dir) => {
    await writeFile(join(dir, file), JSON.stringify(content));
    await artifacts.uploadArtifact(artifact, [join(dir, file)], dir, retentionDays === null ? {} : { retentionDays });
  });
}

async function inTemporaryDirectory<T>(action: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'bored-ci-'));
  try {
    return await action(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Downloads the artifact with an id, as getArtifact finds it, in another run when given one, and returns the text of
// the JSON file that it holds.
export async function downloadFile(
  client: ArtifactClient,
  id: number,
  file = FILE,
  findBy?: FindOptions['findBy'],
): Promise<string> {
  return inTemporaryDirectory(async (dir) => {
    await client.downloadArtifact(id, { path: dir, ...(findBy ? { findBy } : {}) });
    return readFile(join(dir, file), 'utf8');
  });
}
