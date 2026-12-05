import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { report, type Job } from '../bench/workflow/report.js';

const time = (seconds: number): string => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
const ms = (seconds: number): number => Date.parse(time(seconds));

function job(
  name: string,
  step: string,
  created: number,
  started: number,
  action: number,
  done: number,
  end: number,
): Job {
  return {
    name,
    created_at: time(created),
    started_at: time(started),
    completed_at: time(end),
    steps: [
      { name: 'Build Actions', started_at: time(started), completed_at: time(action) },
      { name: step, started_at: time(action), completed_at: time(done) },
    ],
  };
}

describe('the report of the workflow benchmark', () => {
  const input = {
    jobs: [
      job('Workflow Coordinator', 'Coordinate', 0, 5, 20, 62, 65),
      job('Workflow Worker 1', 'Work', 1, 6, 22, 60, 61),
    ],
    results: {
      total: 20,
      workers: [
        {
          id: '1',
          job: 'worker',
          runner: 'runner-1',
          status: 'passed' as const,
          started: ms(32),
          finished: ms(59),
          tasks: [],
        },
        { id: '2', job: 'worker', runner: 'runner-2', status: 'running' as const, started: ms(34), tasks: [] },
      ],
      results: {},
      phases: [
        { name: 'list', started: ms(20), finished: ms(21) },
        { name: 'publish', started: ms(21), finished: ms(30) },
      ],
      busy: { '1': 21.5 },
    },
    taskSeconds: 2,
  };

  it('compares the wall time with the time of the tasks split evenly', () => {
    const text = report(input);
    expect(text).toContain('20 task(s) of 2s on 2 worker(s)');
    expect(text).toContain('| Wall time | 65.0s |');
    expect(text).toContain('| Tasks, split evenly | 20.0s |');
    expect(text).toContain('| Overhead | 45.0s |');
  });

  it('orders what happened since the first job was created', () => {
    const events = report(input)
      .split('### Jobs')[0]!
      .split('### Timeline')[1]!
      .split('\n')
      .filter((line) => line.startsWith('| ') && !line.startsWith('| Event') && !line.startsWith('| ---'));
    expect(events.slice(0, 3)).toEqual([
      '| Workflow Coordinator: job started | 5.0s |',
      '| Workflow Worker 1: job started | 6.0s |',
      '| Workflow Coordinator: action started | 20.0s |',
    ]);
    expect(events).toContain('| Coordinator: publish done | 30.0s |');
    expect(events).toContain('| Worker 1: registered | 32.0s |');
    expect(events.at(-1)).toBe('| Workflow Coordinator: job finished | 65.0s |');
  });

  it('splits jobs around the action, and workers into busy and idle time', () => {
    const text = report(input);
    expect(text).toContain('| Workflow Coordinator | 5.0s | 15.0s | 42.0s | 3.0s |');
    expect(text).toContain('| publish | 9.0s |');
    expect(text).toContain('| 1 | runner-1 | 2.0s | 27.0s | 21.5s | 5.5s | 0 |');
    // A worker that did not finish has no times.
    expect(text).toContain('| 2 | runner-2 | 4.0s |  |  |  | 0 |');
  });

  it('runs as a script, which needs the results', () => {
    expect(() => execFileSync(process.execPath, ['bench/workflow/report.ts'], { stdio: 'pipe' })).toThrow(
      /Usage: node bench\/workflow\/report.ts <results.json>/,
    );
  });
});
