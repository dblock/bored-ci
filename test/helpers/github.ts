import { deflateRawSync, crc32 } from 'node:zlib';
import type { Github, Run } from '../../src/github.js';

// A zip archive with one file, stored or deflated, as GitHub serves an artifact.
export function zipOf(name: string, content: string, deflate = false): Buffer {
  const data = Buffer.from(content);
  const body = deflate ? deflateRawSync(data) : data;
  const fileName = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(deflate ? 8 : 0, 8);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(deflate ? 8 : 0, 10);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  const directory = Buffer.concat([central, fileName]);
  const start = local.length + fileName.length + body.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(start, 16);
  return Buffer.concat([local, fileName, body, directory, end]);
}

// A run that belongs to dblock/bored-ci, from a branch of it, started by dblock for a pull request.
export function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 1,
    attempt: 1,
    url: 'https://github.com/dblock/bored-ci/actions/runs/1',
    branch: 'dblock/topic',
    event: 'pull_request',
    sha: 'a'.repeat(40),
    repository: 'dblock/bored-ci',
    head: 'dblock/bored-ci',
    fork: false,
    actor: 'dblock',
    pulls: [7],
    ...overrides,
  };
}

// GitHub, with the runs and artifacts that a test gives it, and a record of what was asked.
export class FakeGithub implements Github {
  runs: Run[] = [];
  // The text of each artifact by name, for every run.
  artifacts = new Map<string, string>();
  authors = new Map<number, string>([[7, 'dblock']]);
  branch = 'trunk';
  user = 'dblock';
  asked: string[] = [];

  async login() {
    return this.user;
  }

  async defaultBranch() {
    this.asked.push('defaultBranch');
    return this.branch;
  }

  async pullAuthor(_repo: string, number: number) {
    this.asked.push(`pull ${number}`);
    return this.authors.get(number) ?? 'nobody';
  }

  async run(_repo: string, id: number) {
    const found = this.runs.find((candidate) => candidate.id === id);
    if (!found) throw new Error(`GitHub has no run ${id} of dblock/bored-ci, or the token cannot see it.`);
    return found;
  }

  async runsInProgress() {
    return [...this.runs].sort((first, second) => second.id - first.id);
  }

  async artifactId(_repo: string, _run: number, name: string) {
    return this.artifacts.has(name) ? [...this.artifacts.keys()].indexOf(name) + 1 : undefined;
  }

  async download(_repo: string, id: number) {
    return zipOf('endpoint.json', [...this.artifacts.values()][id - 1]!);
  }
}
