import { describe, expect, it, vi } from 'vitest';

// Loads the action at the root of the repository with inputs, and returns which action it ran and how it failed.
async function root(inputs: Record<string, string>) {
  const ran: string[] = [];
  const failures: string[] = [];
  vi.resetModules();
  vi.doMock('@actions/core', () => ({
    getInput: (name: string) => inputs[name] ?? '',
    setFailed: (line: string) => void failures.push(line),
  }));
  vi.doMock('../../src/main/coordinator.js', () => (ran.push('coordinator'), {}));
  vi.doMock('../../src/main/worker.js', () => (ran.push('worker'), {}));
  const { finished } = await import('../../src/main/index.js');
  await finished;
  return { ran, failures };
}

describe('the action at the root of the repository', () => {
  it('runs the coordinator when the list input is set', async () => {
    expect(await root({ list: 'files' })).toEqual({ ran: ['coordinator'], failures: [] });
  });

  it('runs a worker when the run or the serve input is set', async () => {
    expect(await root({ run: 'rspec' })).toEqual({ ran: ['worker'], failures: [] });
    expect(await root({ serve: 'rspec' })).toEqual({ ran: ['worker'], failures: [] });
  });

  it('fails without the inputs of either, or with those of both', async () => {
    expect(await root({})).toEqual({
      ran: [],
      failures: ['Set the list input for a coordinator, or the run or serve input for a worker.'],
    });
    expect(await root({ list: 'files', run: 'rspec' })).toEqual({
      ran: [],
      failures: ['Set the list input for a coordinator, or the run or serve input for a worker, not both.'],
    });
  });
});
