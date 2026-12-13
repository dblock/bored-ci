import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { KeyCache } from '../../src/channel/key.js';

// Stands in for the Actions cache: keeps what the file held when it was saved, for any workspace to restore.
export class MemoryCache implements KeyCache {
  entries = new Map<string, string>();
  paths: string[][] = [];
  // How many restores find nothing before one does.
  misses = 0;
  refuses = false;

  constructor(private workspace: string) {}

  in(workspace: string): this {
    this.workspace = workspace;
    return this;
  }

  async restore(paths: string[], key: string): Promise<string | undefined> {
    this.paths.push(paths);
    const held = this.entries.get(key);
    if (held === undefined || this.misses-- > 0) return undefined;
    const file = join(this.workspace, paths[0]!);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, held);
    return key;
  }

  async save(paths: string[], key: string): Promise<number> {
    this.paths.push(paths);
    if (this.refuses) return -1;
    this.entries.set(key, await readFile(join(this.workspace, paths[0]!), 'utf8'));
    return 1;
  }
}
