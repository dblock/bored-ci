import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { init, WORKFLOW } from '../src/cli/init.js';
import { findRunner, recipe, RUNNERS, workflow } from '../src/runners.js';
import { capture, directory } from './helpers/cli.js';

const exec = promisify(execFile);

// A project directory with the given files, where a name ending with / is a directory.
async function project(files: Record<string, string>): Promise<string> {
  const cwd = await directory();
  for (const [name, content] of Object.entries(files)) {
    if (name.endsWith('/')) await mkdir(join(cwd, name), { recursive: true });
    else await writeFile(join(cwd, name), content);
  }
  return cwd;
}

const PROJECTS: Record<string, Record<string, string>[]> = {
  rspec: [{ Gemfile: '', 'spec/': '' }],
  jest: [{ 'jest.config.ts': '' }, { 'package.json': '{ "devDependencies": { "jest": "30.0.0" } }' }],
  pytest: [
    { 'pytest.ini': '' },
    { 'conftest.py': '' },
    { 'pyproject.toml': '[tool.pytest.ini_options]\n' },
    { 'requirements.txt': 'pytest==9.0.0\n' },
  ],
  go: [{ 'go.mod': 'module example.com/project\n' }],
};

describe('runners', () => {
  it('match the recipes in docs/runners', async () => {
    for (const runner of RUNNERS) {
      const docs = await readFile(`docs/runners/${runner.id}.md`, 'utf8');
      const yaml = /```yaml\n([\s\S]*?)```/.exec(docs)?.[1];
      expect(recipe(runner, { workers: 3, batch: 'auto' }), runner.id).toBe(yaml);
    }
  });

  it('fail on an unknown runner', () => {
    expect(() => findRunner('mocha')).toThrow(
      'bored-ci has no runner named "mocha"; the runners are rspec, jest, pytest and go.',
    );
  });
});

describe('init', () => {
  it('detects each runner and writes its workflow', async () => {
    for (const [id, projects] of Object.entries(PROJECTS)) {
      for (const files of projects) {
        const cwd = await project(files);
        const { code, out, err } = await capture(['init'], cwd);
        expect({ code, err }, id).toEqual({ code: 0, err: '' });
        const runner = findRunner(id);
        expect(out).toBe(
          `Detected ${runner.name} (${Object.keys(files)
            .map((file) => file.replace(/\/$/, ''))
            .join(' and ')}).\n` +
            `Wrote ${WORKFLOW}, which runs the tests on 3 worker(s) with batch auto (up to 10) on pushes to main and on pull requests.\n`,
        );
        expect(await readFile(join(cwd, WORKFLOW), 'utf8')).toBe(
          workflow(runner, { workers: 3, batch: 'auto', branch: 'main' }),
        );
      }
    }
  });

  it('does not detect a runner from unrelated files', async () => {
    const cwd = await project({
      Gemfile: '',
      'package.json': '{ "devDependencies": { "vitest": "4.0.0" } }',
      'README.md': 'pytest',
    });
    const { code, err } = await capture(['init'], cwd);
    expect(code).toBe(1);
    expect(err).toBe(
      `Could not detect a test runner; pass --runner with one of rspec, jest, pytest and go.\n\n${init.usage}`,
    );
  });

  it('asks for a runner when it detects more than one', async () => {
    const cwd = await project({ 'go.mod': '', 'pytest.ini': '' });
    const { code, err } = await capture(['init'], cwd);
    expect(code).toBe(1);
    expect(err).toBe(`Detected pytest and Go; pass --runner with one of them.\n\n${init.usage}`);
    expect((await capture(['init', '--runner', 'go', '--output', '-'], cwd)).out).toContain('run: go test');
  });

  it('applies the options', async () => {
    const cwd = await directory();
    const { code, out } = await capture(
      ['init', '--runner', 'jest', '--workers', '5', '--batch', ' auto:20 ', '--branch', 'trunk', '--output', 'ci.yml'],
      cwd,
    );
    expect(code).toBe(0);
    expect(out).toBe(
      'Using Jest.\nWrote ci.yml, which runs the tests on 5 worker(s) with batch auto (up to 20) on pushes to trunk and on pull requests.\n',
    );
    const text = await readFile(join(cwd, 'ci.yml'), 'utf8');
    expect(text).toContain('    branches: [trunk]\n');
    expect(text).toContain('        worker: [1, 2, 3, 4, 5]\n');
    expect(text).toContain(
      '          list: npx jest --listTests | sed "s|^$PWD/||" | sort\n          batch: auto:20\n\n  worker:',
    );
  });

  it('describes a fixed batch', async () => {
    const cwd = await project({ 'go.mod': '' });
    const { out } = await capture(['init', '--batch', '5'], cwd);
    expect(out).toContain('with batch 5 on pushes');
    expect(await readFile(join(cwd, WORKFLOW), 'utf8')).toContain('          batch: 5\n');
  });

  it('uses the branch of the repository', async () => {
    const cwd = await project({ 'go.mod': '' });
    await exec('git', ['init', '--quiet', '--initial-branch', 'trunk'], { cwd });
    expect((await capture(['init', '--output', '-'], cwd)).out).toContain('    branches: [trunk]\n');
    const clone = await directory();
    await exec('git', ['clone', '--quiet', '--bare', cwd, join(clone, 'origin.git')]);
    await exec('git', ['-C', cwd, 'remote', 'add', 'origin', join(clone, 'origin.git')]);
    await exec('git', ['-C', cwd, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop']);
    expect((await capture(['init', '--output', '-'], cwd)).out).toContain('    branches: [develop]\n');
  });

  it('refuses to overwrite a workflow without --force', async () => {
    const cwd = await project({ 'go.mod': '', '.github/workflows/': '' });
    await writeFile(join(cwd, WORKFLOW), 'existing');
    const { code, err } = await capture(['init'], cwd);
    expect(code).toBe(1);
    expect(err).toBe(`${WORKFLOW} already exists; pass --force to overwrite it.\n\n${init.usage}`);
    expect(await readFile(join(cwd, WORKFLOW), 'utf8')).toBe('existing');
    expect((await capture(['init', '--force'], cwd)).code).toBe(0);
    expect(await readFile(join(cwd, WORKFLOW), 'utf8')).toContain('name: bored-ci');
  });

  it('fails on invalid options', async () => {
    const cwd = await project({ 'go.mod': '' });
    for (const [args, error] of [
      [['--workers', '0'], '--workers must be a whole number of at least 1, not "0".'],
      [
        ['--batch', 'many'],
        '--batch must be auto or time, either followed by the largest batch, such as auto:20, or a whole number of at least 1, not "many".',
      ],
      [['--runner', 'mocha'], 'bored-ci has no runner named "mocha"; the runners are rspec, jest, pytest and go.'],
    ]) {
      const { code, out, err } = await capture(['init', ...args!], cwd);
      expect({ code, out, err }).toEqual({ code: 1, out: '', err: `${error as string}\n\n${init.usage}` });
    }
  });
});
