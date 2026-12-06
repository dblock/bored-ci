import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listTasks } from '../../src/commands.js';
import { findRunner } from '../../src/runners.js';
import { describeRunner, hasCommand } from './helpers.js';

const available = hasCommand('pytest');

describeRunner('pytest', {
  available,
  fixture: 'pytest',
  list: {
    files: ['tests/test_fail.py', 'tests/test_math.py'],
    tests: [
      'tests/test_fail.py::test_fails',
      'tests/test_math.py::test_adds',
      'tests/test_math.py::test_is_positive[1]',
      'tests/test_math.py::test_is_positive[2]',
      'tests/test_math.py::TestStrings::test_upper',
    ],
  },
  split: {
    files: ['tests/test_math.py'],
    tests: [
      'tests/test_math.py::test_adds',
      'tests/test_math.py::test_is_positive[1]',
      'tests/test_math.py::test_is_positive[2]',
      'tests/test_math.py::TestStrings::test_upper',
    ],
  },
  passes: ['tests/test_math.py::test_adds', 'tests/test_math.py::TestStrings::test_upper'],
  fails: ['tests/test_fail.py'],
});

describe.skipIf(!process.env.CI && !available)('the pytest runner', () => {
  it('fails to list the single tests of a project that has none', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'bored-ci-pytest-'));
    await expect(listTasks(findRunner('pytest').list.tests!, cwd)).rejects.toThrow('The list command exited with 1.');
  }, 60_000);
});
