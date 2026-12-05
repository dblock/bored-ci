import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { init, WORKFLOW } from '../src/cli/init.js';
import { listTasks } from '../src/commands.js';
import { parse } from 'yaml';
import { defineRunner, findRunner, listCommand, recipe, runCommand, RUNNERS, workflow } from '../src/runners.js';
import { loadRunners } from '../scripts/runners.ts';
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
    expect(await listCommand(' files ', cwd)).toBe(findRunner('minitest').list.files);
    expect(await listCommand('tests', cwd)).toBe(findRunner('minitest').list.tests);
    expect(await listCommand('rspec:files', cwd)).toBe(findRunner('rspec').list.files);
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
      'Could not detect a test runner for list: files; name one of go, jest, minitest, pytest, rspec and vitest, as in list: rspec:files.',
    );
    await expect(listCommand('tests', await project({ 'go.mod': '', 'pytest.ini': '' }))).rejects.toThrow(
      'Detected Go and pytest for list: tests; name one, as in list: go:tests.',
    );
    await expect(listCommand('tests', await project({ 'go.mod': '' }))).rejects.toThrow(
      'bored-ci cannot list the tests of Go; use list: files, or a command that prints them.',
    );
    await expect(listCommand('minitest:suites', '.')).rejects.toThrow(
      'bored-ci cannot list the suites of Minitest; use list: files or tests, or a command that prints them.',
    );
    expect(await listCommand('suites', '.')).toBe('suites');
    await expect(listCommand('mocha:files', '.')).rejects.toThrow('bored-ci has no runner named "mocha"');
  });

  it('name the run command of a runner by its id', () => {
    for (const runner of RUNNERS) expect(runCommand(` ${runner.id} `)).toBe(runner.run);
    expect(runCommand('go test -race')).toBe('go test -race');
  });

  it('fail on an unknown runner', () => {
    expect(() => findRunner('mocha')).toThrow(
      'bored-ci has no runner named "mocha"; the runners are go, jest, minitest, pytest, rspec and vitest.',
    );
  });

  it('are the files in the runners directory', () => {
    const files = loadRunners();
    expect(Object.keys(files)).toEqual(RUNNERS.map((runner) => runner.id));
    for (const runner of RUNNERS)
      expect(defineRunner(runner.id, files[runner.id]).list, runner.id).toEqual(runner.list);
    expect(() => loadRunners('test/fixtures/runners')).toThrow(/^test\/fixtures\/runners\/broken\.yml: /);
  });

  it('name adapters that come with the worker, and are all named by the inputs that take them', async () => {
    const worker = parse(await readFile('worker/action.yml', 'utf8')) as {
      inputs: Record<string, { description: string }>;
    };
    const named = (input: string): string[] =>
      RUNNERS.filter(({ id }) => new RegExp(String.raw`\b${id}\b`).test(worker.inputs[input]!.description)).map(
        ({ id }) => id,
      );
    expect(named('run')).toEqual(RUNNERS.map((runner) => runner.id));
    expect(named('serve')).toEqual(RUNNERS.filter((runner) => runner.serve).map((runner) => runner.id));
    for (const { serve } of RUNNERS) {
      if (serve === undefined) continue;
      const [, adapter] = /"\$BORED_CI_ADAPTERS\/([^"]+)"$/.exec(serve) ?? [];
      await access(`worker/adapters/${adapter}`);
    }
  });

  it('take a list strategy, an adapter and setup steps from data alone', async () => {
    const mocha = defineRunner('mocha', {
      name: 'Mocha',
      detect: [{ matches: String.raw`^\.mocharc\.(json|yml)$` }, { file: 'package.json', mentions: '"mocha"' }],
      list: { files: 'find test -name "*.test.js"', suites: 'ls test' },
      run: 'npx mocha',
      serve: 'node mocha.mjs',
      setup: { worker: '- run: npm ci\n- run: npm run build\n' },
    });
    expect(mocha.list.suites).toBe('ls test');
    expect(mocha.serve).toBe('node mocha.mjs');
    expect(mocha.coordinator).toBe('');
    expect(mocha.worker).toBe('      - run: npm ci\n      - run: npm run build\n');
    expect(await mocha.detect(await project({ '.mocharc.yml': '', '.mocharc.json': '' }))).toEqual(['.mocharc.json']);
    expect(await mocha.detect(await project({ 'package.json': '{ "mocha": {} }' }))).toEqual(['package.json']);
    expect(await mocha.detect(await project({ 'package.json': '{}' }))).toBeUndefined();
    expect(await mocha.detect('/nonexistent')).toBeUndefined();
  });

  it('fail on data that is not a runner', () => {
    const valid = { name: 'Mocha', detect: [{ exists: ['.mocharc.yml'] }], list: { files: 'ls' }, run: 'npx mocha' };
    expect(defineRunner('mocha', valid).id).toBe('mocha');
    for (const [id, data, problem] of [
      ['Mocha', valid, 'needs a name of lowercase letters, digits and dashes'],
      ['mocha', 'npx mocha', 'needs to be a mapping'],
      ['mocha', { ...valid, command: 'mocha' }, 'has an unknown command'],
      ['mocha', { ...valid, name: ' ' }, 'needs name to be text'],
      ['mocha', { ...valid, run: 1 }, 'needs run to be text'],
      ['mocha', { ...valid, serve: [] }, 'needs serve to be text'],
      ['mocha', { ...valid, detect: [] }, 'needs detect to be a list of rules'],
      ['mocha', { ...valid, detect: ['.mocharc.yml'] }, 'needs each rule of detect to be a mapping'],
      ['mocha', { ...valid, detect: [{ exists: [] }] }, 'needs detect.exists to be a list of files'],
      ['mocha', { ...valid, detect: [{ exists: [1] }] }, 'needs each file of detect.exists to be text'],
      ['mocha', { ...valid, detect: [{ matches: '(' }] }, 'needs detect.matches to be a regular expression'],
      [
        'mocha',
        { ...valid, detect: [{ file: 'a', mentions: '[' }] },
        'needs detect.mentions to be a regular expression',
      ],
      [
        'mocha',
        { ...valid, detect: [{ file: 'package.json' }] },
        'needs each rule of detect to have exists, matches, or file and mentions',
      ],
      ['mocha', { ...valid, list: { tests: 'ls' } }, 'needs list.files'],
      [
        'mocha',
        { ...valid, list: { files: 'ls', 'By Name': 'ls' } },
        'needs the list strategy "By Name" to be lowercase',
      ],
      ['mocha', { ...valid, list: { files: '' } }, 'needs list.files to be text'],
      ['mocha', { ...valid, setup: [] }, 'needs setup to be a mapping'],
      ['mocha', { ...valid, setup: { workers: '' } }, 'has an unknown setup.workers'],
      ['mocha', { ...valid, setup: { worker: 1 } }, 'needs setup.worker to be text'],
    ] as const) {
      expect(() => defineRunner(id, data), problem).toThrow(`The runner in runners/${id}.yml ${problem}`);
    }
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
      `Could not detect a test runner; pass --runner with one of go, jest, minitest, pytest, rspec and vitest.\n\n${init.usage}`,
    );
  });

  it('asks for a runner when it detects more than one', async () => {
    const cwd = await project({ 'go.mod': '', 'pytest.ini': '' });
    const { code, err } = await capture(['init'], cwd);
    expect(code).toBe(1);
    expect(err).toBe(`Detected Go and pytest; pass --runner with one of them.\n\n${init.usage}`);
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
        'bored-ci has no runner named "mocha"; the runners are go, jest, minitest, pytest, rspec and vitest.',
      ],
    ]) {
      const { code, out, err } = await capture(['init', ...args!], cwd);
      expect({ code, out, err }).toEqual({ code: 1, out: '', err: `${error as string}\n\n${init.usage}` });
    }
  });
});
