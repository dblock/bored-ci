import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeSizes } from '../src/cli/list.js';
import { capture, directory } from './helpers/cli.js';

// A directory with workflows, by file name.
async function project(workflows: Record<string, string>): Promise<string> {
  const cwd = await directory();
  await mkdir(join(cwd, '.github/workflows'), { recursive: true });
  for (const [name, text] of Object.entries(workflows)) await writeFile(join(cwd, '.github/workflows', name), text);
  return cwd;
}

const WORKFLOW = `jobs:
  coordinator:
    steps:
      - uses: dblock/bored-ci/coordinator@v0
        with:
          list: seq 42
          batch: auto:8
  worker:
    strategy:
      matrix:
        worker: [1, 2, 3, 4]
    steps:
      - uses: dblock/bored-ci/worker@v0
        with:
          run: echo
`;

describe('list', () => {
  it('plans the batches from the workflow', async () => {
    const cwd = await project({ 'ci.yml': WORKFLOW, 'other.yaml': 'jobs:\n  lint:\n    steps:\n      - run: true\n' });
    const { code, out, err } = await capture(['list'], cwd);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toBe(
      'Listed 42 tasks with seq 42 from .github/workflows/ci.yml.\n' +
        '4 workers with batch auto (up to 8) would take 18 batches of 6, 5, 4 ×2, 3 ×3, 2 ×3, 1 ×8 tasks, in that order.\n' +
        'Each worker would run 11, 11, 10, 10 tasks, if every task took as long.\n',
    );
  });

  it('counts the processes of each worker, from the workflow or the option', async () => {
    const cwd = await project({ 'ci.yml': WORKFLOW.replace('run: echo', 'run: echo\n          processes: 2') });
    const { out } = await capture(['list'], cwd);
    expect(out).toContain('4 workers in 2 processes each with batch auto (up to 8) would take ');
    expect((await capture(['list', '--processes', '1'], cwd)).out).toContain(
      '4 workers with batch auto (up to 8) would take 18 batches',
    );
    const auto = await project({ 'ci.yml': WORKFLOW.replace('run: echo', 'run: echo\n          processes: auto') });
    expect((await capture(['list'], auto)).out).toContain('4 workers with batch auto (up to 8) would take 18 batches');
    expect((await capture(['list', '--workers', '1', '--processes', '3', '--batch', '2'], auto)).out).toContain(
      '1 worker in 3 processes each with batch 2 would take 21 batches of 2 ×21 tasks, in that order.\nEach worker would run 42 tasks',
    );
    expect((await capture(['list', '--processes', '0'], cwd)).err).toMatch(/^--processes /);
  });

  it('lets options override the workflow', async () => {
    const cwd = await project({ 'ci.yml': WORKFLOW });
    expect((await capture(['list', '--workers', '2', '--batch', '20'], cwd)).out).toContain(
      '2 workers with batch 20 would take 3 batches of 20 ×2, 2 tasks, in that order.\nEach worker would run 22, 20 tasks',
    );
    expect((await capture(['list', '--list', 'seq 3', '--workers', '1'], cwd)).out).toBe(
      'Listed 3 tasks with seq 3.\n1 worker with batch auto (up to 8) would take 2 batches of 2, 1 tasks, in that order.\nEach worker would run 3 tasks, if every task took as long.\n',
    );
  });

  it('prints only the tasks', async () => {
    expect(await capture(['list', '--list', 'printf "b\\na\\n"', '--tasks'], await directory())).toEqual({
      code: 0,
      out: 'b\na\n',
      err: '',
    });
  });

  it('reads the workers input, a named coordinator and a chosen workflow', async () => {
    const named = `jobs:
  coordinator:
    steps:
      - uses: ./coordinator
        with:
          name: unit
          list: seq 4
          workers: 2
          batch: \${{ inputs.batch }}
`;
    const cwd = await project({ 'a.yml': WORKFLOW, 'b.yml': named });
    expect((await capture(['list', '--name', 'unit'], cwd)).out).toContain(
      'from .github/workflows/b.yml.\n2 workers with batch auto (up to 10)',
    );
    expect((await capture(['list', '--workflow', '.github/workflows/b.yml', '--name', 'unit'], cwd)).code).toBe(0);
  });

  it('finds a coordinator by its id, and counts the workers of one of its queues', async () => {
    const queues = `jobs:
  coordinator:
    steps:
      - uses: dblock/bored-ci/coordinator@v0
        with:
          id: suites
          name: Suites
          queues: 2
          list: seq 12
  worker:
    strategy:
      matrix:
        entry:
          - { os: linux, worker: 1 }
          - { os: linux, worker: 2 }
          - { os: windows, worker: 1 }
          - { os: windows, worker: 2 }
    steps:
      - uses: dblock/bored-ci/worker@v0
        with:
          coordinator: suites
          queue: \${{ matrix.entry.os }}
          run: echo
`;
    const cwd = await project({ 'a.yml': WORKFLOW, 'b.yml': queues });
    expect((await capture(['list', '--name', 'suites'], cwd)).out).toContain(
      'from .github/workflows/b.yml.\n2 workers with batch auto (up to 10)',
    );
    expect((await capture(['list', '--name', 'Suites'], cwd)).err).toContain('Found no Suites coordinator');
    // Without a number of queues, the matrix does not say how many workers each has.
    const unknown = await project({
      'b.yml': queues.replace('          queues: 2\n', '').replace('worker: 2 }', 'w: 3 }'),
    });
    expect((await capture(['list', '--name', 'suites'], unknown)).out).toContain('4 workers with batch');
    // Workers that give the batch and the number of workers of their queue replace the coordinator's.
    const settings = (lines: string) => queues.replace('          run: echo\n', `          run: echo\n${lines}`);
    const own = await project({ 'b.yml': settings('          workers: 5\n          batch: 4\n') });
    expect((await capture(['list', '--name', 'suites'], own)).out).toContain('5 workers with batch 4');
    // In an expression, only the run knows how many workers a queue has.
    const varying = await project({ 'b.yml': settings('          workers: ${{ matrix.entry.workers }}\n') });
    expect((await capture(['list', '--name', 'suites'], varying)).out).toContain('3 workers with batch auto');
  });

  it('falls back to 3 workers when the workflow does not say how many', async () => {
    const cwd = await project({
      'ci.yml': `jobs:
  setup:
    runs-on: ubuntu-latest
  coordinator:
    steps:
      - uses: dblock/bored-ci/coordinator@v0
        with:
          list: seq 6
          batch:
  worker:
    strategy:
      matrix:
        os: [linux, macos]
        worker: [1, 2]
    steps:
      - uses: dblock/bored-ci/worker@v0
`,
    });
    expect((await capture(['list'], cwd)).out).toContain('3 workers with batch auto (up to 10)');
    const scalar = await project({ 'ci.yml': WORKFLOW.replace('worker: [1, 2, 3, 4]', 'worker: 1') });
    expect((await capture(['list'], scalar)).out).toContain('3 workers');
    const nojobs = await project({ 'ci.yml': 'on: push\n', 'empty.yml': '' });
    expect((await capture(['list'], nojobs)).err).toMatch(/^Found no bored-ci coordinator/);
  });

  it('lists no tasks', async () => {
    expect((await capture(['list', '--list', 'true'], await directory())).out).toBe('Listed 0 tasks with true.\n');
  });

  it('explains what it cannot find', async () => {
    const empty = await directory();
    expect((await capture(['list'], empty)).err).toMatch(
      /^Found no bored-ci coordinator in .github\/workflows; pass --list with the list command.\n\nUsage: bored-ci list/,
    );
    const cwd = await project({ 'a.yml': WORKFLOW, 'b.yml': WORKFLOW, 'bad.yml': 'jobs: [' });
    expect((await capture(['list'], cwd)).err).toMatch(
      /^Found the bored-ci coordinator in .github\/workflows\/a.yml and .github\/workflows\/b.yml; pass --workflow/,
    );
    expect((await capture(['list', '--workflow', '.github/workflows/bad.yml'], cwd)).err).toMatch(
      /^Could not read .github\/workflows\/bad.yml: /,
    );
    expect((await capture(['list', '--workflow', '.github/workflows/a.yml', '--name', 'unit'], cwd)).err).toMatch(
      /^.github\/workflows\/a.yml has no unit coordinator.\n/,
    );
    const nolist = await project({ 'ci.yml': WORKFLOW.replace('list: seq 42', 'list: ${{ inputs.list }}') });
    expect((await capture(['list'], nolist)).err).toMatch(
      /^The bored-ci coordinator in .github\/workflows\/ci.yml has no list input; pass --list/,
    );
  });

  it('rejects invalid options and failing list commands', async () => {
    const cwd = await directory();
    expect((await capture(['list', '--list', 'seq 3', '--workers', '0'], cwd)).err).toMatch(/^--workers /);
    expect((await capture(['list', '--list', 'seq 3', '--batch', 'many'], cwd)).err).toMatch(/^--batch /);
    expect((await capture(['list', '--name', 'a b'], cwd)).err).toMatch(/^--name /);
    const failed = await capture(['list', '--list', 'exit 3'], cwd);
    expect(failed.code).toBe(1);
  });
});

describe('describeSizes', () => {
  it('collapses repeated sizes', () => {
    expect(describeSizes([3, 3, 2, 1, 1, 1, 1])).toBe('3 ×2, 2, 1 ×4');
    expect(describeSizes([])).toBe('');
  });

  it('lists with a named strategy', async () => {
    const cwd = await directory();
    await mkdir(join(cwd, 'spec'));
    for (const file of ['Gemfile', 'spec/b_spec.rb', 'spec/a_spec.rb']) await writeFile(join(cwd, file), '');
    expect((await capture(['list', '--list', 'files', '--tasks'], cwd)).out).toBe('spec/a_spec.rb\nspec/b_spec.rb\n');
    const { code, err } = await capture(['list', '--list', 'rspec:suites', '--tasks'], cwd);
    expect(code).toBe(1);
    expect(err).toContain(
      'bored-ci cannot list the suites of RSpec; use list: files or tests, or a command that prints them.',
    );
  });
});
