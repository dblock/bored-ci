import { execFile } from 'node:child_process';
import { access, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { init, WORKFLOW } from '../src/cli/init.js';
import { listTasks } from '../src/commands.js';
import { parseCustomRunner, parseReproduction, parseRunner } from '../src/inputs.js';
import { parse } from 'yaml';
import {
  defineRunner,
  findRunner,
  listCommand,
  parseList,
  CUSTOM_RUNNERS,
  customRunner,
  recipe,
  runCommand,
  runnerIds,
  RUNNERS,
  workflow,
} from '../src/runners.js';
import { defineRunners, loadRunners } from '../src/runner-files.js';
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
  playwright: [
    { 'playwright.config.ts': '' },
    { 'package.json': '{ "devDependencies": { "@playwright/test": "1.66.0" } }' },
  ],
  jest: [{ 'jest.config.ts': '' }, { 'package.json': '{ "devDependencies": { "jest": "30.0.0" } }' }],
  pytest: [
    { 'pytest.ini': '' },
    { 'conftest.py': '' },
    { 'pyproject.toml': '[tool.pytest.ini_options]\n' },
    { 'requirements.txt': 'pytest==9.0.0\n' },
  ],
  go: [{ 'go.mod': 'module example.com/project\n' }],
  cargo: [{ 'Cargo.toml': '[package]\nname = "project"\n' }],
};

describe('runners', () => {
  it('match the recipes in docs/runners, which link to them', async () => {
    for (const runner of RUNNERS) {
      const docs = await readFile(`docs/runners/${runner.id}.md`, 'utf8');
      const yaml = /```yaml\n([\s\S]*?)```/.exec(docs)?.[1];
      expect(recipe(runner, { workers: 3, batch: 'auto' }), runner.id).toBe(yaml);
      expect(docs, runner.id).toContain(`[\`runners/${runner.id}.yml\`](../../runners/${runner.id}.yml)`);
    }
  });

  it('list with their default strategy in their recipes, and then serve when they can', () => {
    const minitest = recipe(findRunner('minitest'), { workers: 2, batch: 'auto', qualified: true });
    expect(minitest).toContain('          list: minitest:tests\n');
    expect(minitest).toContain('          serve: minitest\n');
    expect(findRunner('rspec')).toMatchObject({ default: 'files', list: { tests: expect.any(String) } });
    const rspec = recipe(findRunner('rspec'), { workers: 2, batch: 'auto' });
    expect(rspec).toContain('          list: files\n');
    expect(rspec).toContain('          run: rspec\n');
    const data = { name: 'pytest', list: { files: 'ls', tests: 'cat tests' }, run: 'pytest', default: 'tests' };
    const pytest = recipe(defineRunner('pytest', data), { workers: 2, batch: 'auto' });
    expect(pytest).toContain('          list: tests\n');
    expect(pytest).toContain('          run: pytest\n');
    expect(() => defineRunner('pytest', { ...data, default: 'suites' })).toThrow(
      'The runner in runners/pytest.yml needs default to be one of its list strategies, files or tests.',
    );
  });

  it('have tests with the real test runner, which a job of an adapters workflow runs', async () => {
    const workflows = (await readdir('.github/workflows')).filter((file) => /^adapters-.+\.yml$/.test(file));
    const tested = new Set<string>();
    for (const file of workflows) {
      const { jobs } = parse(await readFile(join('.github/workflows', file), 'utf8')) as {
        jobs: Record<string, { strategy?: { matrix?: { entry?: { test?: string }[] } } }>;
      };
      for (const job of Object.values(jobs)) {
        for (const entry of job.strategy?.matrix?.entry ?? []) if (entry.test !== undefined) tested.add(entry.test);
      }
    }
    for (const { id } of RUNNERS) {
      const tests = await readFile(`test/adapters/${id}.test.ts`, 'utf8').catch(() => '');
      expect(tests, `test/adapters/${id}.test.ts needs describeRunner('${id}', ...).`).toContain(
        `describeRunner('${id}', {`,
      );
      expect([...tested], `An adapters workflow needs a matrix entry with test: ${id}.`).toContain(id);
    }
  });

  it('name the list commands of the runner that a project uses as files and tests', async () => {
    const cwd = await project({ Gemfile: '', 'test/': '' });
    expect(await listCommand(' files ', cwd)).toBe(findRunner('minitest').list.files);
    expect(await listCommand('tests', cwd)).toBe(findRunner('minitest').list.tests);
    expect(await listCommand('rspec:files', cwd)).toBe(findRunner('rspec').list.files);
    expect(await listCommand('find test -name files', cwd)).toBe('find test -name files');
    expect(await listCommand('ls tests', cwd)).toBe('ls tests');
    // A number of seconds after the strategy splits the files whose estimates reach it into their single tests.
    expect(await listCommand('files:60s', cwd)).toBe(findRunner('minitest').list.files);
    expect(await parseList('files:60s', cwd)).toEqual({
      command: findRunner('minitest').list.files,
      split: { seconds: 60, command: findRunner('minitest').split },
    });
    expect(await parseList(' rspec:files:1.5s ', cwd)).toEqual({
      command: findRunner('rspec').list.files,
      split: { seconds: 1.5, command: findRunner('rspec').split },
    });
    expect(await parseList('rspec:files', cwd)).toEqual({ command: findRunner('rspec').list.files });
    expect(await parseList('ls files:60s', cwd)).toEqual({ command: 'ls files:60s' });
    await expect(parseList('jest:files:60s', cwd)).rejects.toThrow(
      'bored-ci cannot split the files of Jest into single tests; use list: jest:files.',
    );
    await expect(parseList('rspec:files:0s', cwd)).rejects.toThrow(
      'The seconds in list: rspec:files:0s must be more than 0.',
    );
  });

  it('list the test files and the single tests of a project', async () => {
    const cwd = 'test/fixtures/minitest';
    const files = await listTasks(await listCommand('minitest:files', cwd), cwd);
    expect(files).toContain('test/pass_test.rb');
    const tests = await listTasks(await listCommand('minitest:tests', cwd), cwd);
    expect(tests).toEqual(expect.arrayContaining(['test/pass_test.rb:test_passes', 'test/fail_test.rb:test_fails']));
    // A file that declares tests another way, or that has none, is a task whole, so that none of its tests is missed.
    expect(tests).toEqual([
      'test/broken_test.rb',
      'test/fail_test.rb:test_fails',
      'test/fail_test.rb:test_passes',
      'test/nested/spec_test.rb',
      'test/pass_test.rb:test_passes',
    ]);
    // The split command lists the single tests of the files that it takes.
    const split = await listTasks(findRunner('minitest').split!, cwd, [
      'test/fail_test.rb',
      'test/nested/spec_test.rb',
    ]);
    expect(split).toEqual([
      'test/fail_test.rb:test_fails',
      'test/fail_test.rb:test_passes',
      'test/nested/spec_test.rb',
    ]);
  });

  it('fail to name a list command without one runner, or for a runner that cannot list single tests', async () => {
    await expect(listCommand('files', await project({ 'README.md': '' }))).rejects.toThrow(
      'Could not detect a test runner for list: files; name one of cargo, go, jest, minitest, playwright, pytest, rspec and vitest, as in list: rspec:files.',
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
      'bored-ci has no runner named "mocha"; the runners are cargo, go, jest, minitest, playwright, pytest, rspec and vitest.',
    );
  });

  it('are the files in the runners directory', () => {
    const files = loadRunners();
    expect(Object.keys(files)).toEqual(RUNNERS.map((runner) => runner.id));
    for (const runner of RUNNERS)
      expect(defineRunner(runner.id, files[runner.id]).list, runner.id).toEqual(runner.list);
    for (const id of Object.keys(files)) expect(files[id], id).toHaveProperty('detect');
    expect(() => loadRunners('test/fixtures/runners')).toThrow(/^test\/fixtures\/runners\/broken\.yml: /);
  });

  it('are compiled into the code as JSON, from the runner files of a directory alone', async () => {
    const cwd = await directory();
    await writeFile(
      join(cwd, 'mocha.yml'),
      'name: Mocha\nrun: npx mocha\nsetup:\n  node:\n    uses: actions/setup-node@v6\n',
    );
    await writeFile(join(cwd, 'README.md'), '# Runners\n');
    const { BORED_CI_RUNNERS, ...rest } = defineRunners(cwd);
    expect(rest).toEqual({});
    expect(JSON.parse(JSON.parse(BORED_CI_RUNNERS!) as string)).toEqual({
      mocha: { name: 'Mocha', run: 'npx mocha', setup: { node: 'uses: actions/setup-node@v6\n' } },
    });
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
    expect(defineRunner('mocha', { ...valid, detect: undefined }, 'ci/mocha.yml').id).toBe('mocha');
    expect(defineRunner('mocha', { ...valid, reproduce: 'npx mocha --seed {seed} {tasks}' }).reproduce).toBe(
      'npx mocha --seed {seed} {tasks}',
    );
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
      ['mocha', { ...valid, detect: [{ exists: '.mocharc.yml' }] }, 'needs detect.exists to be a list of files'],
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
      ['mocha', { ...valid, reproduce: 'npx mocha {tasks}' }, 'needs reproduce to have {tasks} and {seed}'],
      ['mocha', { ...valid, reproduce: 1 }, 'needs reproduce to be text'],
      ['mocha', { ...valid, split: '' }, 'needs split to be text'],
    ] as const) {
      expect(() => defineRunner(id, data), problem).toThrow(`The runner in runners/${id}.yml ${problem}`);
    }
  });
});

describe('custom runners', () => {
  const MOCHA = `name: Mocha
list:
  files: find test -name '*.test.js' | sort
  suites: ls -d test/*/
run: npx mocha
serve: node mocha-serve.mjs
setup:
  worker:
    - run: npm ci
`;

  // A project with the given files, of which those that end with .yml may be in directories.
  async function withFiles(files: Record<string, string>): Promise<string> {
    const cwd = await realpath(await directory());
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, name)), { recursive: true });
      await writeFile(join(cwd, name), content);
    }
    return cwd;
  }

  it('are found in the directory, then in the root, then in the directory of custom runners', async () => {
    const cwd = await withFiles({
      'app/ci/mocha.yml': MOCHA.replace('Mocha', 'In the Directory'),
      'ci/mocha.yml': MOCHA.replace('Mocha', 'In the Root'),
      'ci/jasmine.yaml': MOCHA.replace('Mocha', 'Jasmine'),
      [`${CUSTOM_RUNNERS}/mocha.yml`]: MOCHA,
    });
    const app = join(cwd, 'app');
    expect(customRunner('ci/mocha.yml', app, cwd).name).toBe('In the Directory');
    expect(customRunner('ci/mocha', app, cwd).name).toBe('In the Directory');
    expect(customRunner('ci/mocha.yml', cwd).name).toBe('In the Root');
    expect(customRunner('ci/jasmine.yaml', app, cwd)).toMatchObject({ id: 'jasmine', name: 'Jasmine' });
    expect(customRunner('mocha', app, cwd)).toMatchObject({ id: 'mocha', name: 'Mocha' });
    expect(customRunner('mocha.yml', cwd).name).toBe('Mocha');
    expect(customRunner(join(cwd, 'ci/mocha.yml'), app, cwd).name).toBe('In the Root');
    expect(() => customRunner('ci/karma', app, cwd)).toThrow(
      `There is no runner file ci/karma; looked for ${join(app, 'ci/karma.yml')}, ${join(cwd, 'ci/karma.yml')} and ${join(cwd, CUSTOM_RUNNERS, 'ci/karma.yml')}.`,
    );
    expect(parseCustomRunner(' ', cwd)).toBeUndefined();
    expect(parseCustomRunner(' mocha ', cwd)?.id).toBe('mocha');
  });

  it('are named like the ones that come with bored-ci, and are the runner of list strategies', async () => {
    const cwd = await withFiles({ 'ci/mocha.yml': MOCHA, Gemfile: '', 'spec/a_spec.rb': '' });
    const mocha = customRunner('ci/mocha.yml', cwd);
    expect(runnerIds(mocha)).toBe('cargo, go, jest, minitest, mocha, playwright, pytest, rspec and vitest');
    expect(await mocha.detect(cwd)).toBeUndefined();
    expect(await listCommand('files', cwd, mocha)).toBe("find test -name '*.test.js' | sort");
    expect(await listCommand('suites', cwd, mocha)).toBe('ls -d test/*/');
    expect(await listCommand('mocha:suites', cwd, mocha)).toBe('ls -d test/*/');
    expect(await listCommand('rspec:files', cwd, mocha)).toBe(findRunner('rspec').list.files);
    await expect(listCommand('tests', cwd, mocha)).rejects.toThrow(
      'bored-ci cannot list the tests of Mocha; use list: files or suites, or a command that prints them.',
    );
    expect(await listCommand('files', cwd)).toBe(findRunner('rspec').list.files);
    expect(await listCommand('suites', cwd)).toBe('suites');
    expect(runCommand('mocha', mocha)).toBe('npx mocha');
    expect(parseRunner('mocha', '', mocha)).toEqual({ kind: 'run', command: 'npx mocha' });
    expect(parseRunner('', 'mocha --bail', mocha)).toEqual({ kind: 'serve', command: 'node mocha-serve.mjs --bail' });
    expect(parseRunner('rspec', '', mocha)).toEqual({ kind: 'run', command: 'bundle exec rspec' });
    expect(parseRunner('mocha', '')).toEqual({ kind: 'run', command: 'mocha' });
    // A worker runs its batches again with its run command, or that of the runner that its serve input names.
    expect(parseReproduction('mocha', '', mocha)).toEqual({ run: 'npx mocha' });
    expect(parseReproduction('', 'mocha --bail', mocha)).toEqual({ run: 'npx mocha' });
    expect(parseReproduction('', 'rspec', mocha)).toEqual({
      run: 'bundle exec rspec',
      reproduce: 'bundle exec rspec {tasks} --seed {seed}',
    });
    expect(parseReproduction('', 'node serve.mjs', mocha)).toEqual({});
  });

  it('replace one that comes with bored-ci', async () => {
    const cwd = await withFiles({
      [`${CUSTOM_RUNNERS}/rspec.yml`]: "name: RSpec\nlist:\n  files: find engines -name '*_spec.rb'\nrun: bin/rspec\n",
    });
    const rspec = customRunner('rspec', cwd);
    expect(runnerIds(rspec)).toBe(runnerIds());
    expect(await listCommand('rspec:files', cwd, rspec)).toBe("find engines -name '*_spec.rb'");
    expect(runCommand('rspec', rspec)).toBe('bin/rspec');
    expect(findRunner('rspec', rspec).serve).toBeUndefined();
    expect(findRunner('rspec').run).toBe('bundle exec rspec');
  });

  it('are written by init, and read from the workflow by list', async () => {
    const cwd = await withFiles({ 'ci/mocha.yml': MOCHA, 'test/a.test.js': '', 'test/b.test.js': '' });
    const { code, out, err } = await capture(['init', '--runner', 'ci/mocha.yml'], cwd);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toContain('Using Mocha from ci/mocha.yml.\n');
    const written = await readFile(join(cwd, WORKFLOW), 'utf8');
    expect(written).toBe(
      workflow(customRunner('ci/mocha.yml', cwd), {
        workers: 3,
        batch: 'auto',
        branch: 'main',
        custom: 'ci/mocha.yml',
      }),
    );
    expect(written).toContain('        with:\n          runner: ci/mocha.yml\n          list: files\n');
    expect(written).toContain(
      '      - run: npm ci\n      - uses: dblock/bored-ci/worker@v0\n        with:\n          runner: ci/mocha.yml\n          run: mocha\n',
    );
    expect((await capture(['list', '--tasks'], cwd)).out).toBe('test/a.test.js\ntest/b.test.js\n');
    expect((await capture(['list', '--tasks', '--list', 'suites', '--runner', 'ci/mocha'], cwd)).out).toBe('');
  });

  it('fail with what is wrong with a file, or that there is none', async () => {
    const cwd = await withFiles({
      'ci/mocha.yml': 'name: Mocha\nrun: npx mocha\n',
      'ci/broken.yml': 'name: [Broken\n',
    });
    expect(() => customRunner('ci/mocha.yml', cwd)).toThrow('The runner in ci/mocha.yml needs list.files.');
    expect(() => customRunner('ci/broken.yml', cwd)).toThrow(`${join(cwd, 'ci/broken.yml')}: `);
    const listed = await capture(['list', '--list', 'files', '--runner', 'ci/mocha.yml'], cwd);
    expect(listed.code).toBe(1);
    expect(listed.err).toContain('The runner in ci/mocha.yml needs list.files.');
    const written = await capture(['init', '--runner', 'ci/karma.yml'], cwd);
    expect(written.code).toBe(1);
    expect(written.err).toContain('There is no runner file ci/karma.yml; looked for ');
    expect((await capture(['init', '--runner', 'karma'], cwd)).err).toContain('bored-ci has no runner named "karma"');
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
      `Could not detect a test runner; pass --runner with one of cargo, go, jest, minitest, playwright, pytest, rspec and vitest, or with the file of a custom runner.\n\n${init.usage}`,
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

  it('asks for a runner in a project that configures Playwright and Vitest, and names Playwright in its workflow', async () => {
    const cwd = await project({ 'playwright.config.ts': '', 'vitest.config.ts': '' });
    const { code, err } = await capture(['init'], cwd);
    expect(code).toBe(1);
    expect(err).toBe(`Detected Playwright and Vitest; pass --runner with one of them.\n\n${init.usage}`);
    const { out } = await capture(['init', '--runner', 'playwright', '--output', '-'], cwd);
    expect(out).toContain('          list: playwright:files\n');
    expect(out).toContain('          run: playwright\n');
    expect(out).toContain('      - run: npx playwright install --with-deps\n');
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
        '--batch must be auto or time, either followed by the largest batch, such as auto:20, by the most seconds of a batch, such as auto:120s, or by both, such as auto:20:120s, or a whole number of at least 1, not "many".',
      ],
      [
        ['--runner', 'mocha'],
        'bored-ci has no runner named "mocha"; the runners are cargo, go, jest, minitest, playwright, pytest, rspec and vitest.',
      ],
    ]) {
      const { code, out, err } = await capture(['init', ...args!], cwd);
      expect({ code, out, err }).toEqual({ code: 1, out: '', err: `${error as string}\n\n${init.usage}` });
    }
  });
});
