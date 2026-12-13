import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ArtifactNotFoundError, type ArtifactClient } from '@actions/artifact';

// Keeps artifacts in memory, as GitHub keeps them for a run, so that the tests need no Actions runtime.
export class MemoryArtifacts {
  readonly artifacts = new Map<string, { id: number; files: Map<string, string> }>();
  readonly retention: (number | undefined)[] = [];
  failures = 0;

  async uploadArtifact(name: string, files: string[], _root: string, options?: { retentionDays?: number }) {
    const contents = new Map<string, string>();
    for (const file of files) contents.set(basename(file), await readFile(file, 'utf8'));
    const id = this.artifacts.size + 1;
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

  async listArtifacts() {
    return { artifacts: [...this.artifacts].map(([name, { id }]) => ({ id, name, size: 0 })) };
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
