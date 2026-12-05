import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { init, WORKFLOW } from '../src/cli/init.js';
import { listTasks } from '../src/commands.js';
import { findRunner, listCommand, recipe, runCommand, RUNNERS, workflow } from '../src/runners.js';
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
  minitest: [{ Gemfile: '', 'test/': '' }],
  vitest: [{ 'vitest.config.ts': '' }, { 'package.json': '{ "devDependencies": { "vitest": "4.0.0" } }' }],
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

  it('name the list commands of the runner that a project uses as files and tests', async () => {
    const cwd = await project({ Gemfile: '', 'test/': '' });
    expect(await listCommand(' files ', cwd)).toBe(findRunner('minitest').list);
    expect(await listCommand('tests', cwd)).toBe(findRunner('minitest').tests);
    expect(await listCommand('rspec:files', cwd)).toBe(findRunner('rspec').list);
    expect(await listCommand('find test -name files', cwd)).toBe('find test -name files');
    expect(await listCommand('ls tests', cwd)).toBe('ls tests');
  });

  it('list the test files and the single tests of a project', async () => {
    const cwd = 'test/fixtures/minitest';
    const files = await listTasks(await listCommand('minitest:files', cwd), cwd);
    expect(files).toContain('test/pass_test.rb');
    const tests = await listTasks(await listCommand('minitest:tests', cwd), cwd);
    expect(tests).toEqual(expect.arrayContaining(['test/pass_test.rb:test_passes', 'test/fail_test.rb:test_fails']));
    expect(tests.every((task) => /^test\/.+_test\.rb:test_\w+$/.test(task))).toBe(true);
  });

  it('fail to name a list command without one runner, or for a runner that cannot list single tests', async () => {
    await expect(listCommand('files', await project({ 'README.md': '' }))).rejects.toThrow(
      'Could not detect a test runner for list: files; name one of rspec, minitest, jest, vitest, pytest and go, as in list: rspec:files.',
    );
    await expect(listCommand('tests', await project({ 'go.mod': '', 'pytest.ini': '' }))).rejects.toThrow(
      'Detected pytest and Go for list: tests; name one, as in list: pytest:tests.',
    );
    await expect(listCommand('tests', await project({ 'go.mod': '' }))).rejects.toThrow(
      'bored-ci cannot list the single tests of Go; use list: files, or a command that prints them.',
    );
    await expect(listCommand('mocha:files', '.')).rejects.toThrow('bored-ci has no runner named "mocha"');
  });

  it('name the run command of a runner by its id', () => {
    for (const runner of RUNNERS) expect(runCommand(` ${runner.id} `)).toBe(runner.run);
    expect(runCommand('go test -race')).toBe('go test -race');
  });

  it('fail on an unknown runner', () => {
    expect(() => findRunner('mocha')).toThrow(
      'bored-ci has no runner named "mocha"; the runners are rspec, minitest, jest, vitest, pytest and go.',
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
      'package.json': '{ "devDependencies": { "mocha": "11.0.0" } }',
      'README.md': 'pytest',
    });
    const { code, err } = await capture(['init'], cwd);
    expect(code).toBe(1);
    expect(err).toBe(
      `Could not detect a test runner; pass --runner with one of rspec, minitest, jest, vitest, pytest and go.\n\n${init.usage}`,
    );
  });

  it('asks for a runner when it detects more than one', async () => {
    const cwd = await project({ 'go.mod': '', 'pytest.ini': '' });
    const { code, err } = await capture(['init'], cwd);
    expect(code).toBe(1);
    expect(err).toBe(`Detected pytest and Go; pass --runner with one of them.\n\n${init.usage}`);
    expect((await capture(['init', '--runner', 'go', '--output', '-'], cwd)).out).toContain(
      '          list: go:files\n',
    );
  });

  it('names the runner in the list input only when the coordinator could not detect it', async () => {
    const cwd = await project({ 'go.mod': '' });
    expect((await capture(['init', '--runner', 'go', '--output', '-'], cwd)).out).toContain('          list: files\n');
    expect((await capture(['init', '--runner', 'jest', '--output', '-'], cwd)).out).toContain(
      '          list: jest:files\n',
    );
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
    expect(text).toContain('          list: jest:files\n          batch: auto:20\n\n  worker:');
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
      [
        ['--runner', 'mocha'],
        'bored-ci has no runner named "mocha"; the runners are rspec, minitest, jest, vitest, pytest and go.',
      ],
    ]) {
      const { code, out, err } = await capture(['init', ...args!], cwd);
      expect({ code, out, err }).toEqual({ code: 1, out: '', err: `${error as string}\n\n${init.usage}` });
    }
  });
});
