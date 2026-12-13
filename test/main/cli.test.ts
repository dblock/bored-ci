import { afterEach, describe, expect, it, vi } from 'vitest';
import metadata from '../../package.json' with { type: 'json' };

const { argv } = process;

afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('the bored-ci command', () => {
  it('runs with the arguments of the process, and exits with its status', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    process.argv = ['node', 'bored-ci', '--version'];
    await import('../../src/main/cli.js');
    expect(out.mock.calls).toEqual([[`${metadata.version}\n`]]);
    expect(process.exitCode).toBe(0);
  });

  it('prints errors to standard error', async () => {
    vi.resetModules();
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.argv = ['node', 'bored-ci', 'no-such-command'];
    await import('../../src/main/cli.js');
    expect(err).toHaveBeenCalled();
    expect(process.exitCode).not.toBe(0);
  });
});
