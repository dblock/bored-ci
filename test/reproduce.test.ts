import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { command, reproduce, reproductions, type BatchRun } from '../src/reproduce.js';

const bash = (line: string): string => execFileSync('bash', ['-c', line], { encoding: 'utf8' });

describe('command', () => {
  it('runs the run command with the tasks after it, quoting those that a shell would change', () => {
    expect(command({ run: 'bundle exec rspec' }, ['spec/a_spec.rb', 'spec/b_spec.rb[1:2]'])).toBe(
      "bundle exec rspec spec/a_spec.rb 'spec/b_spec.rb[1:2]'",
    );
    expect(bash(command({ run: 'printf "<%s>"' }, ['a b', "it's", 'x[1]', '$HOME'])!)).toBe("<a b><it's><x[1]><$HOME>");
  });

  it('gives the tasks in BORED_CI_TASKS to a run command that reads them there', () => {
    const line = command({ run: 'echo "$BORED_CI_TASKS"; echo' }, ['a b', "it's"])!;
    expect(line).toMatch(/^bash -eo pipefail -c '/);
    expect(bash(line)).toBe("a b\nit's\na b it's\n");
  });

  it("runs the runner's reproduce command with the seed, and the run command without one", () => {
    const how = { run: 'bundle exec rspec', reproduce: 'bundle exec rspec {tasks} --seed {seed}' };
    expect(command(how, ['a', 'b'], 42)).toBe('bundle exec rspec a b --seed 42');
    expect(command(how, ['a', 'b'])).toBe('bundle exec rspec a b');
  });

  it('has no command for a worker that has no run command', () => {
    expect(command({}, ['a'], 1)).toBeUndefined();
  });
});

describe('reproduce', () => {
  const batches: BatchRun[] = [
    { process: 1, tasks: ['a'], failed: [], seed: 7 },
    { process: 2, tasks: ['b'], failed: [], seed: 8 },
    { process: 1, tasks: ['c', 'd'], failed: ['d'], seed: 7 },
    { process: 2, tasks: ['e'], failed: ['e'] },
  ];

  it('runs the batch alone and after what its process ran before it', () => {
    const how = { run: 'run', reproduce: 'SEED={seed} run {tasks}' };
    expect(reproduce(how, batches, 2)).toEqual([
      '# The batch:',
      'SEED=7 run c d',
      '# Everything that its process ran up to it:',
      'SEED=7 run a c d',
    ]);
  });

  it('runs the first batch of a process only alone', () => {
    expect(reproduce({ run: 'run' }, batches, 1)).toEqual(['# The batch, with seed 8:', 'run b']);
  });

  it('says the seed of a command that cannot take it', () => {
    expect(reproduce({ run: 'run' }, batches, 2)).toEqual([
      '# The batch, with seed 7:',
      'run c d',
      '# Everything that its process ran up to it, with seed 7:',
      'run a c d',
    ]);
  });

  it('lists the tasks in order for a worker without a command', () => {
    expect(reproduce({}, batches, 2)).toEqual([
      '# The batch, the tasks in order, with seed 7:',
      'c d',
      '# Everything that its process ran up to it, the tasks in order, with seed 7:',
      'a c d',
    ]);
  });

  it('reproduces each batch in which tasks failed', () => {
    expect(reproductions({ run: 'run' }, batches)).toEqual([
      { process: 1, lines: reproduce({ run: 'run' }, batches, 2) },
      { process: 2, lines: reproduce({ run: 'run' }, batches, 3) },
    ]);
  });
});
