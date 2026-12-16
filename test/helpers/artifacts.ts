import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ArtifactNotFoundError, type ArtifactClient } from '@actions/artifact';

// Keeps artifacts in memory, as GitHub keeps them for a run, so that the tests need no Actions runtime.
export class MemoryArtifacts {
  readonly artifacts = new Map<string, { id: number; files: Map<string, string> }>();
  readonly retention: (number | undefined)[] = [];
  failures = 0;
  // The name of every artifact uploaded, deleted or not, in order, which numbers them.
  readonly uploaded: string[] = [];

  async uploadArtifact(name: string, files: string[], _root: string, options?: { retentionDays?: number }) {
    const contents = new Map<string, string>();
    for (const file of files) contents.set(basename(file), await readFile(file, 'utf8'));
    const id = this.uploaded.push(name);
    this.artifacts.set(name, { id, files: contents });
    this.retention.push(options?.retentionDays);
    return { id, size: 0 };
  }

  // The options of each lookup, such as the run to find an artifact in.
  readonly finds: unknown[] = [];

  async getArtifact(name: string, options?: unknown) {
    this.finds.push(options);
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('The artifact service is unavailable.');
    }
    const found = this.artifacts.get(name);
    if (!found) throw new ArtifactNotFoundError(`Artifact not found for name: ${name}`);
    return { artifact: { id: found.id, name, size: 0 } };
  }

  // The ids of artifacts that the list names a moment before they can be downloaded, as GitHub's list sometimes does:
  // the next download of each finds none.
  readonly notReady = new Set<number>();

  // The most artifacts that the list names, the first uploaded, as GitHub lists at most 1,000 of a run.
  listLimit = Infinity;

  async listArtifacts() {
    const listed = [...this.artifacts].map(([name, { id }]) => ({ id, name, size: 0 })).sort((a, b) => a.id - b.id);
    return { artifacts: listed.slice(0, this.listLimit) };
  }

  // How many of the next deletions fail, and how many find no artifact by its name, as GitHub's sometimes do for a
  // moment after it was uploaded.
  deleteFailures = 0;
  deleteMisses = 0;

  async deleteArtifact(name: string) {
    if (this.deleteFailures > 0) {
      this.deleteFailures -= 1;
      throw new Error('The artifact service is unavailable.');
    }
    if (this.deleteMisses > 0) {
      this.deleteMisses -= 1;
      throw new ArtifactNotFoundError(`Artifact not found for name: ${name}`);
    }
    const found = this.artifacts.get(name);
    if (!found) throw new ArtifactNotFoundError(`Artifact not found for name: ${name}`);
    this.artifacts.delete(name);
    return { id: found.id };
  }

  async downloadArtifact(id: number, options?: { path?: string }) {
    if (this.notReady.delete(id)) throw new ArtifactNotFoundError(`No artifacts found for ID: ${id}`);
    const found = [...this.artifacts.values()].find((artifact) => artifact.id === id)!;
    await mkdir(options!.path!, { recursive: true });
    for (const [file, content] of found.files) await writeFile(join(options!.path!, file), content);
    return { downloadPath: options!.path };
  }

  client(): ArtifactClient {
    return this as unknown as ArtifactClient;
  }
}
