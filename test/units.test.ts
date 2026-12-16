import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { message } from '../src/util.js';
import { SETTINGS } from '../src/queue.js';
import { listTasks, runTasks } from '../src/commands.js';
import { HostFailedError } from 'actions-tunnel';
import { checkProtocol, parseEndpoint, PROTOCOL, runFields } from '../src/endpoint.js';
import {
  adaptersDirectory,
  parseBatch,
  parseInteger,
  parseLease,
  parseName,
  parseOptionalName,
  parseOptionalInteger,
  parseProcesses,
  parseStandby,
  parseRole,
  parseTimings,
} from '../src/inputs.js';
import { describeBatch, git } from '../src/cli/options.js';
import { eachLine, processEnv, tagged } from '../src/processes.js';
import { parsePort } from '../src/stores/container.js';
import { findStore, IN_PROCESS, parseStore, STORES } from '../src/stores/index.js';
import { connect, connectValkey, waitForPing } from '../src/stores/valkey.js';
import { renderSummary, renderText } from '../src/summary.js';

describe('parseInteger', () => {
  it('parses whole numbers at or above a minimum', () => {
    expect(parseInteger('workers', ' 3 ', 1)).toBe(3);
    expect(parseInteger('retries', '0', 0)).toBe(0);
  });

  it.each(['', '0', '-1', '1.5', 'two'])('rejects %j', (value) => {
    expect(() => parseInteger('workers', value, 1)).toThrow(
      `Input workers must be a whole number of at least 1, not "${value}".`,
    );
  });
});

describe('parseOptionalInteger', () => {
  it('is undefined when empty and parses whole numbers otherwise', () => {
    expect(parseOptionalInteger('workers', ' ', 1)).toBeUndefined();
    expect(parseOptionalInteger('workers', '2', 1)).toBe(2);
    expect(() => parseOptionalInteger('workers', '0', 1)).toThrow(
      'Input workers must be a whole number of at least 1, not "0".',
    );
  });
});

describe('parseLease', () => {
  it('reads the lease and the heartbeat in seconds, and gives the heartbeat in milliseconds', () => {
    expect(parseLease('30', '10')).toEqual({ leaseSeconds: 30, heartbeatMs: 10_000 });
    expect(parseLease(' 2 ', '1')).toEqual({ leaseSeconds: 2, heartbeatMs: 1_000 });
  });

  it('wants a heartbeat that is shorter than the lease', () => {
    expect(() => parseLease('10', '10')).toThrow(
      'Input heartbeat must be shorter than input lease, which is 10 seconds, not "10".',
    );
    expect(() => parseLease('10', '20')).toThrow('Input heartbeat must be shorter than input lease');
  });

  it('rejects numbers that are too small, and anything else', () => {
    expect(() => parseLease('1', '1')).toThrow('Input lease must be a whole number of at least 2, not "1".');
    expect(() => parseLease('30', '0')).toThrow('Input heartbeat must be a whole number of at least 1, not "0".');
    expect(() => parseLease('soon', '10')).toThrow('Input lease must be a whole number of at least 2, not "soon".');
  });
});

describe('parseProcesses', () => {
  it('is one when empty, a number, or one fewer than the cores for auto', () => {
    expect(parseProcesses('')).toBe(1);
    expect(parseProcesses(' 3 ')).toBe(3);
    expect(parseProcesses('auto', 4)).toBe(3);
    expect(parseProcesses(' Auto ', 3)).toBe(2);
    expect(parseProcesses('auto', 1)).toBe(1);
    expect(parseProcesses('auto')).toBeGreaterThanOrEqual(1);
  });

  it('rejects anything else', () => {
    for (const value of ['0', '-1', '1.5', 'many']) {
      expect(() => parseProcesses(value)).toThrow(
        `Input processes must be auto or a whole number of at least 1, not "${value}".`,
      );
    }
  });
});

describe('processEnv', () => {
  it('tells a process which one it is, and of how many', () => {
    expect(processEnv({ HOME: '/home' }, 1, 1)).toEqual({
      HOME: '/home',
      BORED_CI_PROCESS: '1',
      BORED_CI_PROCESSES: '1',
    });
    expect(processEnv({}, 1, 3)).toEqual({ BORED_CI_PROCESS: '1', BORED_CI_PROCESSES: '3', TEST_ENV_NUMBER: '' });
    expect(processEnv({}, 3, 3)).toEqual({ BORED_CI_PROCESS: '3', BORED_CI_PROCESSES: '3', TEST_ENV_NUMBER: '3' });
  });

  it('keeps a TEST_ENV_NUMBER that the job set', () => {
    expect(processEnv({ TEST_ENV_NUMBER: '7' }, 2, 3).TEST_ENV_NUMBER).toBe('7');
    expect(processEnv({ TEST_ENV_NUMBER: '' }, 2, 3).TEST_ENV_NUMBER).toBe('');
  });
});

describe('tagged', () => {
  it('puts the process in front of a line, but not of a workflow command', () => {
    expect(tagged(2, 'ok')).toBe('[2] ok');
    expect(tagged(2, '')).toBe('[2] ');
    expect(tagged(2, '::error file=a.rb::broke')).toBe('::error file=a.rb::broke');
  });
});

describe('eachLine', () => {
  it('resolves at once without streams', async () => {
    const lines: string[] = [];
    await eachLine([null, undefined], (line) => lines.push(line));
    expect(lines).toEqual([]);
  });
});

describe('parseRole', () => {
  it('is the coordinator with list', () => {
    expect(parseRole("find spec -name '*_spec.rb'", '', '')).toBe('coordinator');
  });

  it('is a worker with run', () => {
    expect(parseRole('', 'bundle exec rspec', '')).toBe('worker');
  });

  it('is a worker with serve', () => {
    expect(parseRole(' ', '', 'rspec')).toBe('worker');
  });

  it('rejects list with run or serve', () => {
    const both = 'Set the list input for a coordinator, or the run or serve input for a worker, not both.';
    expect(() => parseRole('find spec', 'bundle exec rspec', '')).toThrow(new Error(both));
    expect(() => parseRole('find spec', '', 'rspec')).toThrow(new Error(both));
  });

  it('rejects none of list, run and serve', () => {
    expect(() => parseRole('', ' ', '')).toThrow(
      new Error('Set the list input for a coordinator, or the run or serve input for a worker.'),
    );
  });
});

describe('adaptersDirectory', () => {
  const root = new URL('../', import.meta.url);
  const adapters = fileURLToPath(new URL('worker/adapters', root));

  it('is next to the dist directory of the worker action', () => {
    expect(adaptersDirectory(new URL('worker/dist/index.mjs', root).href)).toBe(adapters);
  });

  it('is in worker for the action at the root of the repository', () => {
    expect(adaptersDirectory(new URL('dist/index.mjs', root).href)).toBe(adapters);
    expect(adaptersDirectory(pathToFileURL('/elsewhere/dist/index.mjs').href)).toBe('/elsewhere/worker/adapters');
  });
});

// The action at the root of the repository takes the inputs of both actions, so that it can be either.
describe('the root action', () => {
  type Input = { description: string; default?: string; required?: boolean };
  type Action = { inputs: Record<string, Input>; outputs: Record<string, unknown>; runs: Record<string, string> };
  const read = (path: string) => parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')) as Action;
  const root = read('action.yml');
  const actions = [read('coordinator/action.yml'), read('worker/action.yml')];

  it('has every input of the coordinator and the worker, with the same default, and no others', () => {
    for (const action of actions) {
      for (const [name, input] of Object.entries(action.inputs)) {
        // The root describes list, run and name for both roles, and so the settings that a worker gives for its queue,
        // which have no default there, as a worker tells one that is set from one that is not.
        const both = ['list', 'run', 'name', ...SETTINGS].includes(name);
        const settings = (SETTINGS as readonly string[]).includes(name);
        expect(root.inputs[name], name).toMatchObject({ description: both ? expect.any(String) : input.description });
        expect(root.inputs[name]?.default, name).toBe(settings ? undefined : input.default);
      }
    }
    const names = actions.flatMap((action) => Object.keys(action.inputs));
    expect(Object.keys(root.inputs).sort()).toEqual([...new Set(names)].sort());
  });

  it('requires no input, since which ones it needs depends on its role', () => {
    for (const [name, input] of Object.entries(root.inputs)) expect(input.required ?? false, name).toBe(false);
  });

  it('has the outputs of both and runs its own bundle', () => {
    const names = actions.flatMap((action) => Object.keys(action.outputs));
    expect(Object.keys(root.outputs).sort()).toEqual([...new Set(names)].sort());
    expect(root.runs).toEqual({ using: 'node24', main: 'dist/index.mjs' });
  });

  it('runs in the demo workflow as a worker, with what the worker action is given', () => {
    type Step = { uses?: string; with?: Record<string, string> };
    const demo = readFileSync(new URL('../.github/workflows/demo.yml', import.meta.url), 'utf8');
    const { steps } = (parse(demo) as { jobs: { worker: { steps: Step[] } } }).jobs.worker;
    const given = (uses: string) => steps.filter((step) => step.uses === uses).map((step) => step.with);
    expect(given('./')).toHaveLength(1);
    expect(given('./')).toEqual(given('./worker'));
  });
});

describe('parseStandby', () => {
  it('accepts none, and at most the number of workers when that is known', () => {
    expect(parseStandby('0', undefined)).toBe(0);
    expect(parseStandby('5', undefined)).toBe(5);
    expect(parseStandby('3', 3)).toBe(3);
    expect(() => parseStandby('4', 3)).toThrow('Input standby must be at most the number of workers, 3, not "4".');
    expect(() => parseStandby('one', 3)).toThrow('Input standby must be a whole number of at least 0, not "one".');
  });
});

describe('parseTimings', () => {
  it('reads the prefix of the timings, true for the default, or false to turn them off', () => {
    expect(parseTimings(' true ')).toBe('bored-ci-timings');
    expect(parseTimings('TRUE')).toBe('bored-ci-timings');
    expect(parseTimings(' ')).toBe('bored-ci-timings');
    expect(parseTimings(' unit.v2_timings ')).toBe('unit.v2_timings');
    expect(parseTimings('False')).toBeUndefined();
    for (const value of ['-timings', 'a:b', 'a/b']) {
      expect(() => parseTimings(value)).toThrow(
        `Input timings must be true, false, or a prefix that starts with a letter or digit and contain only letters, digits, ".", "_" and "-", not "${value}".`,
      );
    }
  });
});

describe('parseBatch', () => {
  it('parses auto and time, either with its largest batch, and fixed sizes', () => {
    expect(parseBatch(' auto ')).toEqual({ kind: 'auto', max: 10 });
    expect(parseBatch('auto:20')).toEqual({ kind: 'auto', max: 20 });
    expect(parseBatch('time')).toEqual({ kind: 'time', max: 10 });
    expect(parseBatch('time:30')).toEqual({ kind: 'time', max: 30 });
    expect(describeBatch({ kind: 'time', max: 30 })).toBe('time (up to 30)');
    expect(parseBatch('4')).toEqual({ kind: 'fixed', size: 4 });
  });

  it('parses the most seconds of an auto or time batch, with or without its largest batch', () => {
    expect(parseBatch('auto:120s')).toEqual({ kind: 'auto', max: 10, seconds: 120 });
    expect(parseBatch('time:20:60s')).toEqual({ kind: 'time', max: 20, seconds: 60 });
    expect(describeBatch({ kind: 'time', max: 20, seconds: 60 })).toBe('time (up to 20 and 60s)');
  });

  it('rejects anything else', () => {
    const values = ['', '0', 'auto:0', 'auto:', 'time:0', 'times', 'timed:30', '-1', '2.5'];
    for (const value of [...values, 'auto:0s', 'auto:60s:20', 'auto:20:', '4:60s', 'auto:1.5s', 'auto:60S']) {
      expect(() => parseBatch(value)).toThrow(
        `Input batch must be auto or time, either followed by the largest batch, such as auto:20, by the most seconds of a batch, such as auto:120s, or by both, such as auto:20:120s, or a whole number of at least 1, not "${value}".`,
      );
    }
  });
});

describe('parseName', () => {
  it('accepts names valid as key prefixes and artifact names', () => {
    expect(parseName(' bored-ci ')).toBe('bored-ci');
    expect(parseName('unit_tests.2')).toBe('unit_tests.2');
  });

  it.each(['', '-a', 'a b', 'a:b', 'a/b'])('rejects %j', (value) => {
    expect(() => parseName(value)).toThrow('Input name must start with a letter or digit');
  });
});

describe('parseOptionalName', () => {
  it('is undefined without a value, and names its input when the value is invalid', () => {
    expect(parseOptionalName(' ', 'queue')).toBeUndefined();
    expect(parseOptionalName(' windows ', 'queue')).toBe('windows');
    expect(() => parseOptionalName('a/b', 'queue')).toThrow('Input queue must start with a letter or digit');
  });
});

describe('listTasks', () => {
  it('returns non-blank lines, trimmed', async () => {
    expect(await listTasks("printf 'a\\n\\n  b  \\r\\nc'")).toEqual(['a', 'b', 'c']);
  });

  it('fails when the command fails, including in a pipeline', async () => {
    await expect(listTasks('false | cat')).rejects.toThrow('The list command exited with 1.');
  });

  it('fails when a signal kills the command', async () => {
    await expect(listTasks('kill -KILL $$')).rejects.toThrow('The list command exited with 128.');
  });
});

describe('runTasks', () => {
  it('passes tasks as arguments and in BORED_CI_TASKS', async () => {
    const check = 'check() { test "$BORED_CI_TASKS" = $\'a b\\nc\' && test "$#" -eq 2 && test "$1" = "a b"; }; check';
    expect(await runTasks(check, ['a b', 'c'])).toBe(true);
  });

  it('reports a failing command', async () => {
    expect(await runTasks('exit 3; echo', ['a'])).toBe(false);
  });

  it('gives what the command prints line by line, in its environment and with nothing to read', async () => {
    const lines: string[] = [];
    const command = 'echo "out $BORED_CI_PROCESS"; echo err >&2; printf "read %s." "$(cat)"; :';
    const env = processEnv(process.env, 2, 3);
    expect(await runTasks(command, ['a'], { env, output: (line) => lines.push(line) })).toBe(true);
    expect(lines.sort()).toEqual(['err', 'out 2', 'read .']);
    expect(await runTasks('echo broke; exit 1; :', ['a'], { output: (line) => lines.push(line) })).toBe(false);
    expect(lines).toContain('broke');
  });

  it('runs in an environment without taking its output', async () => {
    expect(await runTasks('test "$BORED_CI_PROCESS" = 1; :', ['a'], { env: processEnv(process.env, 1, 1) })).toBe(true);
  });
});

describe('waitForPing', () => {
  it('gives up when nothing answers', async () => {
    const client = connect({ host: '127.0.0.1', port: 1 });
    await expect(waitForPing(client, 200, 50)).rejects.toThrow('Valkey did not answer within 0s:');
    client.disconnect();
  });

  it('keeps asking until Valkey answers', async () => {
    const answers = [Promise.reject(new Error('Starting.')), Promise.resolve('LOADING'), Promise.resolve('PONG')];
    const client = { ping: () => answers.shift() } as unknown as Parameters<typeof waitForPing>[0];
    await expect(waitForPing(client, 5_000, 10)).resolves.toBeUndefined();
    expect(answers).toEqual([]);
  });

  it('closes the connection when the queue does not answer', async () => {
    await expect(connectValkey({ host: '127.0.0.1', port: 1 }, 'test', 200)).rejects.toThrow(
      'Valkey did not answer within 0s:',
    );
  });
});

describe('parseStore', () => {
  it('runs the pinned image of a kind', () => {
    expect(parseStore(' valkey ')).toEqual({ kind: STORES.valkey, image: 'valkey/valkey:9.2-alpine' });
  });

  it('runs another tag of the image', () => {
    expect(parseStore('valkey:8.1-alpine')).toEqual({ kind: STORES.valkey, image: 'valkey/valkey:8.1-alpine' });
  });

  it('runs another image, such as one from another registry', () => {
    for (const image of [
      'public.ecr.aws/valkey/valkey:9.2-alpine',
      'localhost:5000/valkey',
      'ghcr.io/valkey-io/valkey@sha256:0123abcd',
    ]) {
      expect(parseStore(` valkey=${image} `)).toEqual({ kind: STORES.valkey, image });
    }
  });

  it('rejects images that Docker would not accept', () => {
    for (const value of ['valkey=', 'valkey=--privileged', 'valkey=a b', 'valkey=a=b', 'valkey:9.2=valkey/valkey']) {
      expect(() => parseStore(value)).toThrow(
        `Input store must be a kind, kind:tag or kind=image, not "${value}"; the image is not valid.`,
      );
    }
    expect(() => parseStore('redis=redis:8')).toThrow('the kinds are valkey, memory.');
  });

  it('rejects other kinds', () => {
    for (const value of ['redis', '', 'toString', 'valkey/valkey:9.2']) {
      expect(() => parseStore(value)).toThrow(
        `Input store must be a kind, kind:tag or kind=image, not "${value}"; the kinds are valkey, memory.`,
      );
    }
  });

  it('runs no image for the store in the memory of the coordinator', () => {
    const { kind, image } = parseStore(' memory ');
    expect({ name: kind.name, image }).toEqual({ name: 'memory', image: undefined });
    for (const value of ['memory:1', 'memory=valkey/valkey']) {
      expect(() => parseStore(value)).toThrow(
        `Input store must be a kind, kind:tag or kind=image, not "${value}"; the memory store runs no image.`,
      );
    }
  });

  it('shares the queues and registries of a memory store by name, and none with another', async () => {
    const { kind } = parseStore('memory');
    const queue = await kind.connect(IN_PROCESS, 'one', 1);
    await queue.fill(['a'], { batching: { kind: 'fixed', size: 1 }, retries: 0 });
    expect((await (await kind.connect(IN_PROCESS, 'one', 1)).progress()).total).toBe(1);
    expect((await (await kind.connect(IN_PROCESS, 'two', 1)).progress()).total).toBe(0);
    const registry = await kind.registry(IN_PROCESS, 'id', 1);
    await registry.join('linux');
    expect(await (await kind.registry(IN_PROCESS, 'id', 1)).joined()).toEqual(['linux']);
    // Another coordinator in the process has a store of its own.
    const other = parseStore('memory').kind;
    expect((await (await other.connect(IN_PROCESS, 'one', 1)).progress()).total).toBe(0);
    expect(await (await findStore('memory').registry(IN_PROCESS, 'id', 1)).joined()).toEqual([]);
  });

  it('rejects tags that Docker would not accept', () => {
    for (const value of ['valkey:', 'valkey:-x', 'valkey:a:b', 'valkey:a/b']) {
      expect(() => parseStore(value)).toThrow(
        `Input store must be a kind, kind:tag or kind=image, not "${value}"; the tag is not valid.`,
      );
    }
  });
});

describe('findStore', () => {
  it('finds a store by name', () => {
    expect(findStore('valkey')).toBe(STORES.valkey);
  });

  it('rejects names it does not know', () => {
    expect(() => findStore('mongodb')).toThrow('bored-ci has no store named "mongodb"; the stores are valkey, memory.');
  });
});

describe('message', () => {
  it('reads errors and other values', () => {
    expect(message(new Error('Broken.'))).toBe('Broken.');
    expect(message('text')).toBe('text');
  });
});

describe('parsePort', () => {
  it('reads the first published port', () => {
    expect(parsePort('127.0.0.1:32768\n[::1]:32769')).toBe(32768);
  });

  it('rejects output without a port', () => {
    expect(() => parsePort('')).toThrow('Could not read the published port from "".');
  });
});

describe('endpoint', () => {
  const services = ['store'];
  const endpoint = (auth: string) => ({ store: 'valkey', protocol: 1, host: 'bore.pub', port: 41234, auth, services });

  it('parses an endpoint with how workers get through to it', () => {
    for (const auth of ['oidc', 'key', 'none']) {
      const text = `{"store":"valkey","host":"bore.pub","port":41234,"auth":"${auth}","services":["store"]}`;
      expect(parseEndpoint(text)).toEqual(endpoint(auth));
    }
  });

  it('parses the protocol that the coordinator speaks, which is 1 when it names none', () => {
    const text = (protocol?: string) => JSON.stringify({ ...endpoint('oidc'), protocol });
    expect(parseEndpoint(text()).protocol).toBe(1);
    expect(parseEndpoint(text('2')).protocol).toBe(2);
    for (const protocol of ['', 'x', '0', '1.5']) {
      expect(() => parseEndpoint(text(protocol))).toThrow('The endpoint artifact holds no endpoint');
    }
  });

  it('fails a worker whose coordinator speaks another protocol', () => {
    expect(() => checkProtocol({ protocol: PROTOCOL })).not.toThrow();
    expect(() => checkProtocol({ protocol: PROTOCOL + 1 })).toThrow(
      `The coordinator speaks protocol ${PROTOCOL + 1} of bored-ci, and this worker speaks protocol ${PROTOCOL}. Use the same version of bored-ci for the coordinator and its workers.`,
    );
  });

  it('parses whether the coordinator runs heartbeats that come apart from the other calls', () => {
    expect(parseEndpoint(JSON.stringify({ ...endpoint('none'), heartbeats: 'apart' })).beats).toBe(true);
    expect(parseEndpoint(JSON.stringify({ ...endpoint('none'), heartbeats: 'other' })).beats).toBeUndefined();
    expect(parseEndpoint(JSON.stringify(endpoint('none'))).beats).toBeUndefined();
  });

  it('parses the certificate that the gate speaks TLS with', () => {
    const cert = '-----BEGIN CERTIFICATE-----\nMIIBkTCB+wIJAKHBfpegPjMC\n-----END CERTIFICATE-----\n';
    const text = JSON.stringify({ ...endpoint('oidc'), cert });
    expect(parseEndpoint(text)).toEqual({ ...endpoint('oidc'), cert });
  });

  it('parses the commit, repository and ref that the coordinator publishes', () => {
    const text = JSON.stringify({
      ...endpoint('oidc'),
      sha: 'abc123',
      repository: 'dblock/bored-ci',
      ref: 'refs/heads/x',
    });
    expect(parseEndpoint(text)).toEqual({
      ...endpoint('oidc'),
      sha: 'abc123',
      repository: 'dblock/bored-ci',
      ref: 'refs/heads/x',
    });
  });

  it('names the commit, repository and ref of the run from the environment, when it has them', () => {
    expect(runFields({ GITHUB_SHA: 'abc', GITHUB_REPOSITORY: 'o/r', GITHUB_REF: 'refs/heads/x', OTHER: 'y' })).toEqual({
      sha: 'abc',
      repository: 'o/r',
      ref: 'refs/heads/x',
    });
    expect(runFields({ GITHUB_SHA: '', GITHUB_REF: undefined })).toEqual({});
  });

  it('fails with the error that the host published', () => {
    const parse = () => parseEndpoint('{"error":"bore exited with 1."}');
    expect(parse).toThrow(HostFailedError);
    expect(parse).toThrow('The host failed: bore exited with 1.');
  });

  it('rejects anything else', () => {
    for (const text of [
      '{"host":"bore.pub"}',
      '{"host":"bore.pub","port":41234}',
      '{"store":"valkey","host":"bore.pub","port":41234,"services":["store"]}',
      '{"store":"valkey","host":"bore.pub","port":41234,"auth":"password","services":["store"]}',
      '{"store":"valkey","host":"bore.pub","port":41234,"auth":"oidc"}',
      '{"host":"bore.pub","port":41234,"auth":"oidc","services":["store"]}',
      '{"store":"valkey","host":"bore.pub","port":41234,"auth":"oidc","services":["store"],"cert":42}',
      '{"store":"valkey","host":"bore.pub","port":41234,"auth":"oidc","services":["store"],"cert":"not a certificate"}',
    ]) {
      expect(() => parseEndpoint(text)).toThrow('The endpoint artifact holds no endpoint');
    }
  });
});

describe('connect', () => {
  it('retries a dropped connection every two seconds at most, and gives up after 30 attempts', () => {
    const client = connect({ host: '127.0.0.1', port: 1 });
    const retry = client.options.retryStrategy!;
    expect([1, 3, 4, 30, 31].map((times) => retry(times))).toEqual([500, 1_500, 2_000, 2_000, null]);
    client.disconnect();
  });
});

describe('git', () => {
  it('returns what git prints, or undefined when it prints nothing or fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'bored-ci-git-'));
    try {
      expect(await git(cwd, 'rev-parse', '--show-toplevel')).toBeUndefined();
      execFileSync('git', ['init', '--quiet', '--initial-branch', 'trunk'], { cwd });
      expect(await git(cwd, 'branch', '--show-current')).toBe('trunk');
      expect(await git(cwd, 'tag')).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('renderSummary', () => {
  it('shows the settings of a queue when given them', () => {
    const summary = { workers: [], results: {} };
    expect(renderSummary(summary, 0, undefined, 'linux', 'batch 4, retries 0')).toBe(
      '## bored-ci: linux\n\nRan 0 task(s) on 0 worker(s): 0 failed, 0 flaky.\n\nSettings: batch 4, retries 0.\n',
    );
    expect(renderSummary(summary, 0, undefined, 'linux')).not.toContain('Settings');
  });

  it('marks an optional worker', () => {
    const workers = [
      { id: '1', job: 'local', runner: 'laptop', status: 'passed', started: 0, tasks: ['a'], optional: true },
    ];
    const summary = { workers, results: { a: 'passed' } } as unknown as Parameters<typeof renderSummary>[0];
    expect(renderSummary(summary, 1)).toContain('| 1 | local | laptop | 1 | 0 |  | ✅ passed (optional) |');
    expect(renderText(summary, 1)).toContain('laptop (local): 1 task(s), 0 failed, passed (optional).');
  });

  it('shows the operating system that a worker says it runs on', () => {
    const workers = [{ id: '1', job: 'work', runner: 'laptop', status: 'passed', started: 0, tasks: [], os: 'macOS' }];
    const summary = { workers, results: {} } as unknown as Parameters<typeof renderSummary>[0];
    expect(renderSummary(summary, 0)).toContain('| 1 | work (macOS) | laptop |');
    expect(renderText(summary, 0)).toContain('laptop (work (macOS)): 0 task(s)');
  });

  it('shows a worker status that it does not know as it is', () => {
    const workers = [{ id: '1', job: 'worker', runner: 'r1', status: 'stopped', started: 0, tasks: ['a'] }];
    const summary = { workers, results: { a: 'passed' } } as unknown as Parameters<typeof renderSummary>[0];
    expect(renderSummary(summary, 1)).toContain('| 1 | worker | r1 | 1 | 0 |  | stopped |');
  });

  it('lists workers, failed and flaky tasks', () => {
    const markdown = renderSummary(
      {
        workers: [
          { id: '1', job: 'worker', runner: 'r1', status: 'passed', started: 0, finished: 75_000, tasks: ['a', 'b'] },
          { id: '2', job: 'worker', runner: 'r2', status: 'failed', started: 0, finished: 5_000, tasks: ['c'] },
          { id: '3', job: 'worker', runner: 'r3', status: 'lost', started: 0, tasks: [] },
        ],
        results: { a: 'passed', b: 'flaky', c: 'failed' },
      },
      3,
    );
    expect(markdown).toContain('Ran 3 task(s) on 3 worker(s): 1 failed, 1 flaky.');
    expect(markdown).toContain('| 1 | worker | r1 | 2 | 0 | 1m 15s | ✅ passed |');
    expect(markdown).toContain('| 2 | worker | r2 | 1 | 1 | 5s | ❌ failed |');
    expect(markdown).toContain('| 3 | worker | r3 | 0 | 0 |  | ⚠️ lost |');
    expect(markdown).toContain('### Failed\n\n- `c`');
    expect(markdown).toContain('### Flaky\n\n- `b`');
  });

  it('says how many processes each worker ran when one ran several', () => {
    const markdown = renderSummary(
      {
        workers: [
          { id: '1', job: 'worker', runner: 'r1', processes: 3, status: 'passed', started: 0, tasks: ['a'] },
          { id: '2', job: 'worker', runner: 'r2', status: 'passed', started: 0, tasks: [] },
        ],
        results: { a: 'passed' },
      },
      1,
    );
    expect(markdown).toContain('| Worker | Job | Runner | Processes | Tasks | Failed | Duration | Status |');
    expect(markdown).toContain('| --- | --- | --- | --- | --- | --- | --- | --- |');
    expect(markdown).toContain('| 1 | worker | r1 | 3 | 1 | 0 |  | ✅ passed |');
    expect(markdown).toContain('| 2 | worker | r2 | 1 | 0 | 0 |  | ✅ passed |');
  });

  it('says how to run each batch in which tasks failed again', () => {
    const batches = [
      { process: 1, tasks: ['a'], failed: [] },
      { process: 2, tasks: ['b'], failed: ['b'] },
      { process: 1, tasks: ['c'], failed: ['c'], seed: 5 },
    ];
    const markdown = renderSummary(
      {
        workers: [
          { id: '1', job: 'worker', runner: 'r1', processes: 2, status: 'failed', started: 0, tasks: [], batches },
          { id: '2', job: 'worker', runner: 'r2', status: 'failed', started: 0, tasks: [], batches: [batches[1]!] },
        ],
        results: { a: 'passed', b: 'failed', c: 'failed' },
      },
      3,
    );
    expect(markdown).toContain(
      '### Reproduce\n\nWorker 1, process 2:\n\n```sh\n# The batch, the tasks in order:\nb\n```\n\n' +
        'Worker 1, process 1:\n\n```sh\n# The batch, the tasks in order, with seed 5:\nc\n' +
        '# Everything that its process ran up to it, the tasks in order, with seed 5:\na c\n```\n\n' +
        'Worker 2:\n\n```sh\n# The batch, the tasks in order:\nb\n```\n',
    );
  });

  it('lists the overhead and the slowest tasks', () => {
    const tasks = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`t${index}`, index]));
    const markdown = renderSummary({ workers: [], results: {} }, 12, { overhead: 3.25, tasks });
    expect(markdown).toContain(
      '### Timings\n\nEach batch takes about 3.3s beyond its tasks; the slowest of 12 task(s) take:\n\n| Task | Estimate |\n| --- | --- |\n| `t11` | 11.0s |\n',
    );
    expect(markdown).toContain('| `t2` | 2.0s |\n');
    expect(markdown).not.toContain('`t1`');
  });

  it('omits empty sections', () => {
    expect(renderSummary({ workers: [], results: {} }, 0, undefined, 'Rubies linux')).toMatch(
      /^## bored-ci: Rubies linux\n/,
    );
    const markdown = renderSummary({ workers: [], results: {} }, 0);
    expect(markdown).toBe('## bored-ci\n\nRan 0 task(s) on 0 worker(s): 0 failed, 0 flaky.\n');
  });
});

describe('renderText', () => {
  it('lists workers, failed and flaky tasks', () => {
    const text = renderText(
      {
        workers: [
          { id: '1', job: 'worker', runner: 'r1', status: 'passed', started: 0, finished: 75_000, tasks: ['a', 'b'] },
          { id: '2', job: 'worker', runner: 'r2', status: 'running', started: 0, tasks: ['c'] },
        ],
        results: { a: 'passed', b: 'flaky', c: 'failed' },
      },
      3,
    );
    expect(text).toBe(
      'Ran 3 task(s) on 2 worker(s): 1 failed, 1 flaky.\n' +
        '  r1 (worker): 2 task(s), 0 failed in 1m 15s, passed.\n' +
        '  r2 (worker): 1 task(s), 1 failed, running.\n' +
        'Failed:\n  c\nFlaky:\n  b\n',
    );
  });

  it('says how to run each batch in which tasks failed again', () => {
    const batches = [{ process: 1, tasks: ['a b'], failed: ['a b'] }];
    const workers = [
      {
        id: '1',
        job: 'worker',
        runner: 'r1',
        status: 'failed',
        started: 0,
        tasks: [],
        batches,
        reproduction: { run: 'run' },
      },
    ];
    expect(renderText({ workers, results: {} } as Parameters<typeof renderText>[0], 1)).toContain(
      "Reproduce:\n  r1 (worker):\n    # The batch:\n    run 'a b'\n",
    );
  });

  it('says how many processes a worker ran when it ran several', () => {
    const workers = [{ id: '1', job: 'worker', runner: 'r1', processes: 2, status: 'running', started: 0, tasks: [] }];
    expect(renderText({ workers, results: {} } as Parameters<typeof renderText>[0], 0)).toContain(
      '  r1 (worker): 0 task(s) in 2 processes, 0 failed, running.\n',
    );
  });

  it('lists the overhead and the slowest tasks', () => {
    expect(renderText({ workers: [], results: {} }, 2, { overhead: 1, tasks: { a: 0.5, b: 12 } })).toBe(
      'Ran 2 task(s) on 0 worker(s): 0 failed, 0 flaky.\n' +
        'Each batch takes about 1.0s beyond its tasks; the slowest of 2 task(s) take:\n' +
        '  12.0s b\n  0.5s a\n',
    );
  });
});
