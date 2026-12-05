import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listTasks } from '../../src/commands.js';
import { findRunner } from '../../src/runners.js';

// Whether pytest is on the PATH; locally these tests skip without it, but not in CI, where a missing pytest fails them.
function hasPytest(): boolean {
  try {
    execFileSync('pytest', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!process.env.CI && !hasPytest())('the pytest runner', () => {
  const { list } = findRunner('pytest');

  it('lists the test files and the single tests of a project', async () => {
    const cwd = 'test/fixtures/pytest';
    expect(await listTasks(list.files!, cwd)).toEqual(['tests/test_math.py']);
    expect(await listTasks(list.tests!, cwd)).toEqual([
      'tests/test_math.py::test_adds',
      'tests/test_math.py::test_is_positive[1]',
      'tests/test_math.py::test_is_positive[2]',
      'tests/test_math.py::TestStrings::test_upper',
    ]);
  }, 60_000);

  it('fails to list the single tests of a project that has none', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'bored-ci-pytest-'));
    await expect(listTasks(list.tests!, cwd)).rejects.toThrow('The list command exited with 1.');
  }, 60_000);
});
