// How long tasks take, learned from earlier runs, so that the coordinator can queue the slowest tasks first and size
// batches by their estimated time.

export interface Timings {
  // The seconds that a batch takes beyond its tasks, such as starting the test runner.
  overhead: number;
  // The estimated seconds of each task.
  tasks: Record<string, number>;
}

// A batch that a worker ran and reported, timed by the queue from taking it to reporting it.
export interface BatchTime {
  tasks: string[];
  seconds: number;
  // The id of the worker that ran it.
  worker?: string;
  // The seconds that the runner measured for each of its tasks, when it did, as serve adapters do.
  measured?: Record<string, number>;
}

function round(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// The names that a task is a part of: a test such as spec/user_spec.rb[1:2] or test/user_test.rb:test_name is part of
// the file before a [ or a :, which list: files:60s splits into its tests.
export function wholes(task: string): string[] {
  return [...task.matchAll(/[[:]/g)].map(({ index }) => task.slice(0, index));
}

// The estimates of the tasks that timings know, as themselves or in other parts, so that estimates carry over when a
// file starts or stops being split into its tests: a task without an estimate takes the sum of the estimates of its
// parts, or else an even share of the estimate of what it is a part of, among the tasks that are parts of it.
export function known(tasks: string[], timings: Timings): Record<string, number> {
  const parts = new Map<string, number>();
  for (const [task, seconds] of Object.entries(timings.tasks)) {
    for (const whole of wholes(task)) parts.set(whole, (parts.get(whole) ?? 0) + seconds);
  }
  const shares = new Map<string, number>();
  const whole = (task: string) => wholes(task).findLast((name) => name in timings.tasks && !(task in timings.tasks));
  for (const task of tasks) {
    const name = whole(task);
    if (name !== undefined) shares.set(name, (shares.get(name) ?? 0) + 1);
  }
  const found: Record<string, number> = {};
  for (const task of tasks) {
    const name = whole(task);
    const seconds =
      timings.tasks[task] ??
      parts.get(task) ??
      (name === undefined ? undefined : timings.tasks[name]! / shares.get(name)!);
    if (seconds !== undefined) found[task] = round(seconds);
  }
  return found;
}

// The estimate of each task, as known says, the median of those for tasks without one, or undefined when none of the
// tasks has an estimate, since then the timings say nothing about this list.
export function estimates(tasks: string[], timings: Timings): Record<string, number> | undefined {
  const found = known(tasks, timings);
  const fallback = median(Object.values(found));
  if (fallback === undefined) return undefined;
  return Object.fromEntries(tasks.map((task) => [task, found[task] ?? fallback]));
}

// The tasks, slowest first; tasks with the same estimate keep the order of the list.
export function slowestFirst(tasks: string[], estimated: Record<string, number>): string[] {
  return [...tasks].sort((a, b) => estimated[b]! - estimated[a]!);
}

// The seconds that each batch takes beyond its tasks: the intercept of the least-squares line through each batch's
// seconds against its size, at least 0 and at most the shortest batch. With fewer than two sizes of batch, the line is
// undefined, so the previous overhead stands.
export function fitOverhead(batches: BatchTime[], size: (batch: BatchTime) => number, previous: number): number {
  const xs = batches.map(size);
  if (new Set(xs).size < 2) return previous;
  const ys = batches.map((batch) => batch.seconds);
  const meanX = sum(xs) / xs.length;
  const meanY = sum(ys) / ys.length;
  const covariance = sum(xs.map((x, i) => (x - meanX) * (ys[i]! - meanY)));
  const variance = sum(xs.map((x) => (x - meanX) ** 2));
  const intercept = meanY - (covariance / variance) * meanX;
  return Math.min(Math.max(intercept, 0), Math.min(...ys));
}

// Learns timings from the batches of a run. The size of each task in a batch is what the runner measured for it, when
// it did, or else its earlier estimate, or else one; the overhead is fitted against the sum of a batch's sizes, then
// the rest of each batch's time is split across its tasks in proportion to their sizes. Each task's new estimate is the
// mean of what it took in this run, averaged with its earlier estimate, so that one slow run does not decide the order
// of the next. Only listed tasks are kept.
export function learn(batches: BatchTime[], listed: string[], previous?: Timings): Timings {
  const known = previous && estimates(listed, previous);
  // A task that the runner did not measure in a batch where it measured others takes the median of the others.
  const sizes = (batch: BatchTime): number[] => {
    const fallback = batch.measured && median(Object.values(batch.measured));
    return batch.tasks.map((task) =>
      fallback === undefined ? (known?.[task] ?? 1) : (batch.measured![task] ?? fallback),
    );
  };
  const overhead = fitOverhead(batches, (batch) => sum(sizes(batch)), previous?.overhead ?? 0);
  const measured = new Map<string, number[]>();
  for (const batch of batches) {
    const rest = Math.max(batch.seconds - overhead, 0);
    const weights = sizes(batch);
    const total = sum(weights);
    batch.tasks.forEach((task, i) => {
      const share = total > 0 ? (rest * weights[i]!) / total : rest / batch.tasks.length;
      measured.set(task, [...(measured.get(task) ?? []), share]);
    });
  }
  const tasks: Record<string, number> = {};
  for (const task of listed) {
    const times = measured.get(task);
    const now = times && sum(times) / times.length;
    const before = previous?.tasks[task];
    const value = now === undefined ? before : before === undefined ? now : (now + before) / 2;
    if (value !== undefined) tasks[task] = round(value);
  }
  return { overhead: round(overhead), tasks };
}

// Reads timings saved as JSON, rejecting anything else.
export function parseTimings(text: string): Timings {
  const value = JSON.parse(text) as Partial<Timings> | null;
  const valid =
    typeof value === 'object' &&
    value !== null &&
    typeof value.overhead === 'number' &&
    value.overhead >= 0 &&
    typeof value.tasks === 'object' &&
    value.tasks !== null &&
    Object.values(value.tasks).every((seconds) => typeof seconds === 'number' && seconds >= 0);
  if (!valid) throw new Error('The timings hold no overhead and estimates of tasks.');
  return { overhead: value.overhead!, tasks: value.tasks! };
}
