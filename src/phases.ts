import type { BatchTime } from './timings.js';

// A part of the coordinator's work, such as listing the tasks or opening the tunnel, with when it started and
// finished, in milliseconds since the epoch.
export interface Phase {
  name: string;
  started: number;
  finished: number;
}

// Times phases: lap times consecutive ones, each from the end of the lap before it or from when the stopwatch started,
// and time times work that runs alongside others.
export class Stopwatch {
  readonly phases: Phase[] = [];
  private last: number;

  constructor(private readonly now: () => number = Date.now) {
    this.last = now();
  }

  lap(name: string): void {
    const finished = this.now();
    this.phases.push({ name, started: this.last, finished });
    this.last = finished;
  }

  async time<T>(name: string, work: Promise<T>): Promise<T> {
    const started = this.now();
    try {
      return await work;
    } finally {
      this.phases.push({ name, started, finished: this.now() });
    }
  }
}

// The seconds that each worker spent on batches, by its id, from taking each batch to reporting it.
export function busySeconds(batches: BatchTime[]): Record<string, number> {
  const busy: Record<string, number> = {};
  for (const { worker, seconds } of batches) {
    if (worker !== undefined) busy[worker] = Math.round(((busy[worker] ?? 0) + seconds) * 1000) / 1000;
  }
  return busy;
}

// Renders phases on one line, such as "list 0.4s, store 3.1s".
export function renderPhases(phases: Phase[]): string {
  return phases.map(({ name, started, finished }) => `${name} ${((finished - started) / 1000).toFixed(1)}s`).join(', ');
}
